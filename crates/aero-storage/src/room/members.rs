//! Room membership read projections.
use super::RoomRepo;
use aero_common::{ParticipantId, RoomId};

impl RoomRepo {
    pub async fn members(&self, room: RoomId) -> Result<Vec<ParticipantId>, sqlx::Error> {
        let rows = sqlx::query_as::<_, (uuid::Uuid,)>(
            r"SELECT participant_id FROM room_members WHERE room_id=$1",
        )
        .bind(room.to_uuid())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(u,)| ParticipantId::from_uuid(u))
            .collect())
    }

    /// Current effective recipients for security-sensitive real-time delivery.
    ///
    /// Room membership alone is insufficient: workspace removal, administrative
    /// deactivation, and mandatory-2FA enrollment are all part of
    /// `ImService::assert_room_access`. Keeping those gates in this one SQL query
    /// prevents an already-connected socket from receiving content after access
    /// is revoked.
    pub async fn delivery_members(&self, room: RoomId) -> Result<Vec<ParticipantId>, sqlx::Error> {
        let rows = sqlx::query_scalar::<_, uuid::Uuid>(
            r"SELECT rm.participant_id
                FROM room_members rm
                JOIN rooms r
                  ON r.id = rm.room_id
                JOIN workspaces w
                  ON w.id = r.workspace_id
                JOIN workspace_members wm
                  ON wm.workspace_id = r.workspace_id
                 AND wm.participant_id = rm.participant_id
                JOIN participants participant
                  ON participant.id = rm.participant_id
                 AND participant.deleted_at IS NULL
                LEFT JOIN workspace_deactivations deactivated
                  ON deactivated.workspace_id = r.workspace_id
                 AND deactivated.participant_id = rm.participant_id
                LEFT JOIN totp_secrets totp
                  ON totp.participant_id = rm.participant_id
               WHERE rm.room_id = $1
                 AND deactivated.participant_id IS NULL
                 AND (
                     participant.kind <> 'human'
                     OR NOT w.require_2fa
                     OR COALESCE(totp.activated, false)
                 )
               ORDER BY rm.participant_id",
        )
        .bind(room.to_uuid())
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(ParticipantId::from_uuid).collect())
    }
}
