//! Public channel discovery and its effective workspace read boundary.

use super::RoomRepo;
use crate::workspace::members::effective_workspace_access_in_tx;
use aero_common::{Error, ParticipantId, Room, RoomId, RoomKind, WorkspaceId};
use sqlx::{Executor, Postgres};

impl RoomRepo {
    /// Public, non-archived channels, newest first. The caller owns authorization.
    /// Requests acting for a workspace member use [`Self::list_public_channels_authorized`].
    pub async fn list_public_channels(
        &self,
        workspace: WorkspaceId,
        q: Option<&str>,
    ) -> Result<Vec<Room>, sqlx::Error> {
        public_channels(&self.pool, workspace, q, None, None).await
    }

    /// Read the directory under effective workspace authorization on the primary.
    /// Keep the workspace membership, account and policy locks through the query.
    /// Single-channel guests see only public channels they already belong to.
    pub async fn list_public_channels_authorized(
        &self,
        actor: ParticipantId,
        workspace: WorkspaceId,
        q: Option<&str>,
        limit: Option<u32>,
    ) -> aero_common::Result<Vec<Room>> {
        let mut tx = self.pool.begin().await?;
        if !effective_workspace_access_in_tx(&mut tx, workspace, actor).await? {
            return Err(Error::Forbidden(format!(
                "{actor} may not access workspace {workspace}"
            )));
        }
        let rooms = public_channels(&mut *tx, workspace, q, limit, Some(actor)).await?;
        tx.commit().await?;
        Ok(rooms)
    }
}

async fn public_channels<'e>(
    executor: impl Executor<'e, Database = Postgres>,
    workspace: WorkspaceId,
    q: Option<&str>,
    limit: Option<u32>,
    actor: Option<ParticipantId>,
) -> Result<Vec<Room>, sqlx::Error> {
    let rows = sqlx::query_as::<_, (uuid::Uuid, Option<String>, uuid::Uuid, time::OffsetDateTime)>(
        r"SELECT id, name, created_by, created_at
           FROM rooms
          WHERE workspace_id = $1 AND kind = 'channel'
            AND is_private = false AND is_archived = false
            AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%')
            AND ($4::uuid IS NULL OR EXISTS (
                SELECT 1 FROM workspace_members membership
                 WHERE membership.workspace_id = $1 AND membership.participant_id = $4
                   AND ((membership.role <> 'guest' AND NOT membership.is_guest) OR EXISTS (
                       SELECT 1 FROM room_members
                        WHERE room_id = rooms.id AND participant_id = $4
                   ))
            ))
          ORDER BY created_at DESC, id DESC
          LIMIT $3",
    )
    .bind(workspace.to_uuid())
    .bind(q)
    .bind(limit.map(i64::from))
    .bind(actor.as_ref().map(ParticipantId::to_uuid))
    .fetch_all(executor)
    .await?;

    Ok(rows
        .into_iter()
        .map(|(id, name, by, at)| Room {
            id: RoomId::from_uuid(id),
            workspace_id: workspace,
            kind: RoomKind::Channel,
            name,
            created_by: ParticipantId::from_uuid(by),
            created_at: at,
        })
        .collect())
}
