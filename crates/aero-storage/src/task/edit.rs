//! Authorized updates and deletions of existing task rows.

use aero_common::{ParticipantId, RoomId, TaskId};
use time::OffsetDateTime;

use super::{lock_task_access, row_to_model, Row, Task, TaskRepo, TaskWriteError, COLUMNS};

/// A nullable value can be left untouched, set, or explicitly cleared.
#[derive(Clone, Copy, Default)]
pub enum TaskField<T> {
    #[default]
    Keep,
    Set(T),
    Clear,
}

impl<T: Copy> TaskField<T> {
    fn changed(&self) -> bool {
        !matches!(self, Self::Keep)
    }

    fn value(&self) -> Option<T> {
        match self {
            Self::Keep | Self::Clear => None,
            Self::Set(value) => Some(*value),
        }
    }
}

#[derive(Default)]
pub struct TaskPatch<'a> {
    pub title: Option<&'a str>,
    pub assignee: TaskField<ParticipantId>,
    pub due_at: TaskField<OffsetDateTime>,
    pub status: Option<&'a str>,
    pub expected_updated_at: Option<OffsetDateTime>,
}

impl TaskRepo {
    /// Keep the unconditioned partial update used by existing callers.
    pub async fn update(
        &self,
        id: TaskId,
        actor: ParticipantId,
        title: Option<&str>,
        assignee: Option<ParticipantId>,
        due_at: Option<OffsetDateTime>,
        status: Option<&str>,
    ) -> Result<bool, TaskWriteError> {
        let room = self.resolve_task_room(id).await?;
        self.patch(
            id,
            room,
            actor,
            TaskPatch {
                title,
                assignee: assignee.map_or(TaskField::Keep, TaskField::Set),
                due_at: due_at.map_or(TaskField::Keep, TaskField::Set),
                status,
                expected_updated_at: None,
            },
        )
        .await?;
        Ok(true)
    }

    /// Authorize the actor and assignee, compare the current row, and return
    /// the exact row committed by this update.
    pub async fn patch(
        &self,
        id: TaskId,
        room: RoomId,
        actor: ParticipantId,
        patch: TaskPatch<'_>,
    ) -> Result<Task, TaskWriteError> {
        let mut tx = self.pool.begin().await?;
        let assignee = patch.assignee.value();
        let assignee_allowed = lock_task_access(&mut tx, room, actor, assignee).await?;
        let current = sqlx::query_as::<_, Row>(&format!(
            "SELECT {COLUMNS} FROM tasks WHERE id = $1 AND room_id = $2 FOR UPDATE"
        ))
        .bind(id.to_uuid())
        .bind(room.to_uuid())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(TaskWriteError::NotFound)?;
        if patch
            .expected_updated_at
            .is_some_and(|expected| expected != current.updated_at)
        {
            return Err(TaskWriteError::EditConflict);
        }
        if !assignee_allowed {
            return Err(TaskWriteError::AssigneeNotMember);
        }
        if patch.title.is_none()
            && patch.status.is_none()
            && !patch.assignee.changed()
            && !patch.due_at.changed()
        {
            tx.commit().await?;
            return Ok(row_to_model(current));
        }

        let row = sqlx::query_as::<_, Row>(&format!(
            "UPDATE tasks
                SET title = COALESCE($2, title),
                    assignee_id = CASE WHEN $3 THEN $4 ELSE assignee_id END,
                    due_at = CASE WHEN $5 THEN $6 ELSE due_at END,
                    status = COALESCE($7, status),
                    updated_at = GREATEST(clock_timestamp(), updated_at + INTERVAL '1 microsecond')
              WHERE id = $1
              RETURNING {COLUMNS}"
        ))
        .bind(id.to_uuid())
        .bind(patch.title)
        .bind(patch.assignee.changed())
        .bind(assignee.map(|participant| participant.to_uuid()))
        .bind(patch.due_at.changed())
        .bind(patch.due_at.value())
        .bind(patch.status)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(row_to_model(row))
    }

    /// Delete under the same authorization-before-task lock order as edits.
    pub async fn delete(&self, id: TaskId, actor: ParticipantId) -> Result<bool, TaskWriteError> {
        let room = self.resolve_task_room(id).await?;
        let mut tx = self.pool.begin().await?;
        lock_task_access(&mut tx, room, actor, None).await?;
        let result = sqlx::query("DELETE FROM tasks WHERE id = $1 AND room_id = $2")
            .bind(id.to_uuid())
            .bind(room.to_uuid())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(result.rows_affected() > 0)
    }

    async fn resolve_task_room(&self, id: TaskId) -> Result<RoomId, TaskWriteError> {
        sqlx::query_scalar::<_, uuid::Uuid>("SELECT room_id FROM tasks WHERE id = $1")
            .bind(id.to_uuid())
            .fetch_optional(&self.pool)
            .await?
            .map(RoomId::from_uuid)
            .ok_or(TaskWriteError::NotFound)
    }
}
