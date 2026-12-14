use super::{
    insert_stream, public_catalog::UnboundStreamRow, rotate_stream_key, stream_protocol_db_value,
    stream_status_from_db, NewStream, StreamRepo, UnboundStreamSummary,
};
use aero_common::{ParticipantId, StreamProtocol, StreamStatus};
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Transaction};
use ulid::Ulid;
use uuid::Uuid;

#[derive(thiserror::Error, Debug)]
pub enum CreatorStreamError {
    #[error(transparent)]
    Database(#[from] sqlx::Error),
    #[error("active stream owner required")]
    InactiveOwner,
    #[error("idempotency key already used with a different stream title or protocol")]
    IdempotencyConflict,
}

pub struct CreatedOwnerStream {
    pub id: Ulid,
    pub title: String,
    pub status: StreamStatus,
    pub protocol: StreamProtocol,
    /// Available only to the request that inserted the stream.
    pub stream_key: Option<String>,
}

#[derive(sqlx::FromRow)]
struct CreationReceipt {
    id: Uuid,
    status: String,
    creator_request_fingerprint: Vec<u8>,
}

impl StreamRepo {
    pub async fn list_owner_unbound(
        &self,
        owner: ParticipantId,
    ) -> Result<Vec<UnboundStreamSummary>, sqlx::Error> {
        let rows = sqlx::query_as::<_, UnboundStreamRow>(
            "SELECT id, owner_id, title, status, hls_path, protocol, started_at, ended_at, created_at
               FROM streams
              WHERE owner_id = $1 AND room_id IS NULL
                AND EXISTS (SELECT 1 FROM participants WHERE id = $1 AND deleted_at IS NULL)
              ORDER BY created_at DESC, id DESC
              LIMIT 50",
        )
        .bind(owner.to_uuid())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(UnboundStreamSummary::from).collect())
    }

    /// The creator request, stream, and fresh credential commit together. An
    /// authentic replay reads the current row without selecting the credential.
    pub async fn create_owner_unbound(
        &self,
        owner: ParticipantId,
        request_id: Uuid,
        title: String,
        protocol: StreamProtocol,
    ) -> Result<CreatedOwnerStream, CreatorStreamError> {
        let mut tx = self.pool.begin().await?;
        lock_active_creator(&mut tx, owner).await?;
        let fingerprint = creator_fingerprint(&title, protocol);
        let existing = sqlx::query_as::<_, CreationReceipt>(
            "SELECT id, status, creator_request_fingerprint
               FROM streams
              WHERE owner_id = $1 AND creator_request_id = $2 AND room_id IS NULL",
        )
        .bind(owner.to_uuid())
        .bind(request_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(existing) = existing {
            if existing.creator_request_fingerprint != fingerprint {
                return Err(CreatorStreamError::IdempotencyConflict);
            }
            tx.commit().await?;
            return Ok(CreatedOwnerStream {
                id: Ulid(existing.id.as_u128()),
                title,
                status: stream_status_from_db(&existing.status),
                protocol,
                stream_key: None,
            });
        }
        let created = insert_stream(
            &mut tx,
            NewStream {
                owner_id: owner,
                room_id: None,
                title,
                protocol,
                stream_key: None,
            },
            Some((request_id, fingerprint)),
        )
        .await?;
        tx.commit().await?;
        Ok(CreatedOwnerStream {
            id: created.id,
            title: created.title,
            status: created.status,
            protocol: created.protocol,
            stream_key: Some(created.stream_key),
        })
    }

    /// Rotate only a currently unbound stream owned by the active caller.
    pub async fn rotate_owner_unbound_key(
        &self,
        owner: ParticipantId,
        id: Ulid,
    ) -> Result<Option<(String, StreamProtocol)>, CreatorStreamError> {
        let mut tx = self.pool.begin().await?;
        lock_active_creator(&mut tx, owner).await?;
        let rotated = rotate_stream_key(&mut *tx, id, owner, true).await?;
        tx.commit().await?;
        Ok(rotated)
    }
}

async fn lock_active_creator(
    tx: &mut Transaction<'_, Postgres>,
    owner: ParticipantId,
) -> Result<(), CreatorStreamError> {
    let active = sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM participants WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(owner.to_uuid())
    .fetch_optional(&mut **tx)
    .await?;
    active.map(|_| ()).ok_or(CreatorStreamError::InactiveOwner)
}

fn creator_fingerprint(title: &str, protocol: StreamProtocol) -> Vec<u8> {
    let mut digest = Sha256::new();
    digest.update(stream_protocol_db_value(protocol));
    digest.update(b"\0");
    digest.update(title);
    digest.finalize().to_vec()
}

#[cfg(test)]
mod tests;
