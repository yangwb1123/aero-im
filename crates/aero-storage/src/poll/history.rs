use super::{PollRepo, PollRow};
use crate::collaboration_history::{RoomHistoryPage, RoomHistoryRequest};
use aero_common::{ParticipantId, Poll, RoomId};
use sqlx::{Postgres, QueryBuilder};

impl PollRepo {
    /// Read a room's poll metadata while holding effective room access.
    pub async fn list_history(
        &self,
        actor: ParticipantId,
        room: RoomId,
        open_only: bool,
        page: &RoomHistoryRequest,
    ) -> aero_common::Result<RoomHistoryPage<Poll>> {
        let mut tx = self.pool.begin().await?;
        crate::draft::lock_effective_room_access_in_tx(&mut tx, actor, room).await?;
        let mut query = QueryBuilder::<Postgres>::new(
            "SELECT id, room_id, created_by, question, options, multi, anonymous, closed_at, created_at
               FROM polls WHERE room_id = ",
        );
        query.push_bind(room.to_uuid());
        if open_only {
            query.push(" AND closed_at IS NULL");
        }
        page.append_keyset(&mut query);
        let rows = query
            .build_query_as::<PollRow>()
            .fetch_all(&mut *tx)
            .await?;
        tx.commit().await?;
        page.finish(room, rows.into_iter().map(Poll::from).collect(), |poll| {
            (poll.created_at, poll.id.as_ulid())
        })
    }
}
