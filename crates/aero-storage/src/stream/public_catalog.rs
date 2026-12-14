use super::{stream_protocol_from_db, stream_status_from_db, StreamRepo};
use aero_common::{ParticipantId, RoomId, StreamProtocol, StreamStatus};
use serde::Serialize;
use time::OffsetDateTime;
use ulid::Ulid;
use uuid::Uuid;

/// Credential-free metadata for a stream that currently has no room.
#[derive(Serialize)]
pub struct UnboundStreamSummary {
    pub id: Ulid,
    pub owner_id: ParticipantId,
    pub room_id: Option<RoomId>,
    pub title: String,
    pub status: StreamStatus,
    pub hls_path: Option<String>,
    pub protocol: StreamProtocol,
    #[serde(with = "time::serde::rfc3339::option")]
    pub started_at: Option<OffsetDateTime>,
    #[serde(with = "time::serde::rfc3339::option")]
    pub ended_at: Option<OffsetDateTime>,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
}

#[derive(sqlx::FromRow)]
pub(super) struct UnboundStreamRow {
    id: Uuid,
    owner_id: Uuid,
    title: String,
    status: String,
    hls_path: Option<String>,
    protocol: String,
    started_at: Option<OffsetDateTime>,
    ended_at: Option<OffsetDateTime>,
    created_at: OffsetDateTime,
}

impl From<UnboundStreamRow> for UnboundStreamSummary {
    fn from(row: UnboundStreamRow) -> Self {
        Self {
            id: Ulid(row.id.as_u128()),
            owner_id: ParticipantId::from_uuid(row.owner_id),
            room_id: None,
            title: row.title,
            status: stream_status_from_db(&row.status),
            hls_path: row.hls_path,
            protocol: stream_protocol_from_db(&row.protocol),
            started_at: row.started_at,
            ended_at: row.ended_at,
            created_at: row.created_at,
        }
    }
}

impl StreamRepo {
    /// Read the latest 50 currently live streams with no room association.
    pub async fn list_public_live(&self) -> Result<Vec<UnboundStreamSummary>, sqlx::Error> {
        let rows = sqlx::query_as::<_, UnboundStreamRow>(
            "SELECT id, owner_id, title, status, hls_path, protocol, started_at, ended_at, created_at
               FROM streams
              WHERE status = 'live' AND room_id IS NULL
              ORDER BY started_at DESC NULLS LAST, id DESC
              LIMIT 50",
        )
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(UnboundStreamSummary::from).collect())
    }
}

#[cfg(test)]
mod tests;
