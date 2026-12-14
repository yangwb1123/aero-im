use super::{row_to_model, validate_status, Row, Task, TaskRepo, COLUMNS};
use crate::collaboration_history::{RoomHistoryPage, RoomHistoryRequest};
use aero_common::{Error, ParticipantId, RoomId};
use sqlx::{Postgres, QueryBuilder};

impl TaskRepo {
    /// Read a room's tasks while holding current room access on the primary.
    pub async fn list_history(
        &self,
        actor: ParticipantId,
        room: RoomId,
        status: Option<&str>,
        page: &RoomHistoryRequest,
    ) -> aero_common::Result<RoomHistoryPage<Task>> {
        let mut tx = self.pool.begin().await?;
        crate::draft::lock_effective_room_access_in_tx(&mut tx, actor, room).await?;
        let mut query =
            QueryBuilder::<Postgres>::new(format!("SELECT {COLUMNS} FROM tasks WHERE room_id = "));
        query.push_bind(room.to_uuid());
        if let Some(status) = status.map(str::trim).filter(|value| !value.is_empty()) {
            if !validate_status(status) {
                return Err(Error::Invalid(format!("unknown status '{status}'")));
            }
            query.push(" AND status = ").push_bind(status);
        }
        page.append_keyset(&mut query);
        let rows = query.build_query_as::<Row>().fetch_all(&mut *tx).await?;
        tx.commit().await?;
        page.finish(room, rows.into_iter().map(row_to_model).collect(), |task| {
            (task.created_at, task.id.as_ulid())
        })
    }
}
