use super::{CallRepo, CallRow, CallSession, ParticipantId, RoomId};
use sqlx::{Executor, Postgres};

impl CallRepo {
    pub async fn list_for_room(
        &self,
        room: RoomId,
        limit: i64,
    ) -> Result<Vec<CallSession>, sqlx::Error> {
        list_calls(&self.pool, room, limit).await
    }

    /// Read the latest call records with current room access held on the primary.
    pub async fn list_for_room_authorized(
        &self,
        actor: ParticipantId,
        room: RoomId,
        limit: i64,
    ) -> aero_common::Result<Vec<CallSession>> {
        let mut tx = self.pool.begin().await?;
        crate::draft::lock_effective_room_access_in_tx(&mut tx, actor, room).await?;
        let calls = list_calls(&mut *tx, room, limit).await?;
        tx.commit().await?;
        Ok(calls)
    }
}

async fn list_calls<'e>(
    executor: impl Executor<'e, Database = Postgres>,
    room: RoomId,
    limit: i64,
) -> Result<Vec<CallSession>, sqlx::Error> {
    let rows = sqlx::query_as::<_, CallRow>(
        "SELECT id, room_id, initiator, kind, mode, started_at, ended_at, end_reason
           FROM call_sessions WHERE room_id = $1
           ORDER BY started_at DESC, id DESC
           LIMIT $2",
    )
    .bind(room.to_uuid())
    .bind(limit.clamp(1, 200))
    .fetch_all(executor)
    .await?;
    Ok(rows.into_iter().map(CallSession::from).collect())
}

#[cfg(test)]
mod tests;
