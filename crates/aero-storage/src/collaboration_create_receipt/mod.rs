//! Transaction-local replay fencing for task/poll and webhook intents.
//! The legacy table/module name is kept for compatibility; receipts hold IDs
//! and fingerprints only, never hook tokens, secrets or delivery payloads.
//! Not an outbox: no external work or separately committed processing state.

use aero_common::{ParticipantId, RoomId};
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Transaction};

pub(crate) fn fingerprint(value: &impl serde::Serialize) -> Result<String, sqlx::Error> {
    let bytes = serde_json::to_vec(value).map_err(|e| sqlx::Error::Protocol(e.to_string()))?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

/// The caller must fence its domain's current authority before consulting this
/// receipt (effective room access, or effective workspace admin for DLQ requeue).
/// A deleted resource keeps its id; a retry must never recreate it.
pub(crate) struct CreationReceipt {
    pub actor: ParticipantId,
    pub room: RoomId,
    pub kind: &'static str,
    pub key: uuid::Uuid,
    pub fingerprint: String,
}

impl CreationReceipt {
    /// Serialize this exact intent, then return (id, matching original payload).
    pub(crate) async fn replay(
        &self,
        tx: &mut Transaction<'_, Postgres>,
    ) -> Result<Option<(uuid::Uuid, bool)>, sqlx::Error> {
        let lock = format!(
            "aero:collaboration-create:{}:{}:{}:{}",
            self.actor.to_uuid(),
            self.room.to_uuid(),
            self.kind,
            self.key
        );
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 251))")
            .bind(lock)
            .execute(&mut **tx)
            .await?;
        let row = sqlx::query_as::<_, (uuid::Uuid, String)>(
            r"SELECT resource_id, request_fingerprint
                FROM collaboration_create_receipts
               WHERE participant_id = $1 AND room_id = $2
                 AND resource_kind = $3 AND client_create_id = $4",
        )
        .bind(self.actor.to_uuid())
        .bind(self.room.to_uuid())
        .bind(self.kind)
        .bind(self.key)
        .fetch_optional(&mut **tx)
        .await?;
        Ok(row.map(|(id, fingerprint)| (id, fingerprint == self.fingerprint)))
    }

    pub(crate) async fn remember(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        resource: uuid::Uuid,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            r"INSERT INTO collaboration_create_receipts
                  (participant_id, room_id, resource_kind, client_create_id,
                   request_fingerprint, resource_id)
               VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(self.actor.to_uuid())
        .bind(self.room.to_uuid())
        .bind(self.kind)
        .bind(self.key)
        .bind(&self.fingerprint)
        .bind(resource)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
