//! One bounded, primary transaction for room management summaries.
use super::{IncomingHookSummary, OutgoingHookSummary, WebhookRepo, WebhookWriteError};
use aero_common::{ParticipantId, RoomId, WorkspaceId};
use serde::Serialize;
type IncomingRow = (
    uuid::Uuid,
    uuid::Uuid,
    Option<String>,
    bool,
    time::OffsetDateTime,
);
type OutgoingRow = (
    uuid::Uuid,
    String,
    Vec<String>,
    Option<String>,
    bool,
    time::OffsetDateTime,
);

#[derive(Serialize)]
pub struct HookPage {
    pub workspace_id: WorkspaceId,
    pub room_id: RoomId,
    pub incoming: Vec<IncomingHookSummary>,
    pub outgoing: Vec<OutgoingHookSummary>,
}

impl WebhookRepo {
    /// Cursor IDs are exclusive and independent for each direction. Credentials
    /// never enter this projection. Read-only canonical locks need no upgrade.
    pub async fn list_page_authorized(
        &self,
        room: RoomId,
        actor: ParticipantId,
        incoming_before: Option<aero_common::WebhookId>,
        outgoing_before: Option<aero_common::WebhookId>,
        limit: i64,
    ) -> Result<HookPage, WebhookWriteError> {
        let mut tx = self.pool.begin().await?;
        let workspace =
            sqlx::query_scalar::<_, uuid::Uuid>("SELECT workspace_id FROM rooms WHERE id = $1")
                .bind(room.to_uuid())
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(WebhookWriteError::NotFound)?;
        let access: bool = sqlx::query_scalar("SELECT aero_effective_room_access($1, $2, $3)")
            .bind(room.to_uuid())
            .bind(actor.to_uuid())
            .bind(workspace)
            .fetch_one(&mut *tx)
            .await?;
        if !access {
            return Err(WebhookWriteError::Forbidden);
        }
        let limit = limit.clamp(1, 100);
        let incoming = sqlx::query_as::<_, IncomingRow>(
            "SELECT id, bot_id, label, revoked_at IS NOT NULL, created_at FROM incoming_webhooks
             WHERE room_id = $1 AND ($2::uuid IS NULL OR id < $2) ORDER BY id DESC LIMIT $3",
        )
        .bind(room.to_uuid())
        .bind(incoming_before.map(|id| id.to_uuid()))
        .bind(limit)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(
            |(id, bot, label, revoked, created_at)| IncomingHookSummary {
                id: aero_common::WebhookId::from_uuid(id),
                room_id: room,
                bot_id: ParticipantId::from_uuid(bot),
                label,
                revoked,
                created_at,
            },
        )
        .collect();
        let outgoing = sqlx::query_as::<_, OutgoingRow>(
            "SELECT id, url, events, label, revoked_at IS NOT NULL, created_at FROM outgoing_webhooks
             WHERE room_id = $1 AND ($2::uuid IS NULL OR id < $2) ORDER BY id DESC LIMIT $3")
            .bind(room.to_uuid()).bind(outgoing_before.map(|id| id.to_uuid())).bind(limit).fetch_all(&mut *tx).await?
            .into_iter().map(|(id, url, events, label, revoked, created_at)| OutgoingHookSummary {
                id: aero_common::WebhookId::from_uuid(id), room_id: room, url, events, label, revoked, created_at,
            }).collect();
        tx.commit().await?;
        Ok(HookPage {
            workspace_id: WorkspaceId::from_uuid(workspace),
            room_id: room,
            incoming,
            outgoing,
        })
    }
}
