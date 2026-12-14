//! Task creation and immutable-intent replay, committed in one transaction.

use aero_common::{MessageId, ParticipantId, RoomId, TaskId};

use super::{lock_task_access, source_message_is_visible_in_room, TaskRepo, TaskWriteError};
use crate::collaboration_create_receipt::{fingerprint, CreationReceipt};

/// Validated input for a new task. The server trims / bounds the title.
pub struct NewTask<'a> {
    pub room: RoomId,
    pub creator: ParticipantId,
    pub title: &'a str,
    pub assignee: Option<ParticipantId>,
    pub source_message: Option<MessageId>,
    pub due_at: Option<time::OffsetDateTime>,
}

impl TaskRepo {
    /// Returns `(id, newly_created)`. A keyed retry retains the original id even
    /// after edits or deletion, refuses changed input, and rechecks actor access.
    pub async fn create_idempotent(
        &self,
        task: NewTask<'_>,
        client_create_id: Option<uuid::Uuid>,
    ) -> Result<(TaskId, bool), TaskWriteError> {
        let mut tx = self.pool.begin().await?;
        let assignee_allowed =
            lock_task_access(&mut tx, task.room, task.creator, task.assignee).await?;
        let receipt = client_create_id
            .map(|key| {
                fingerprint(&(
                    task.title,
                    task.assignee,
                    task.source_message,
                    task.due_at.map(time::OffsetDateTime::unix_timestamp_nanos),
                ))
                .map(|fingerprint| CreationReceipt {
                    actor: task.creator,
                    room: task.room,
                    kind: "task",
                    key,
                    fingerprint,
                })
            })
            .transpose()?;
        if let Some(receipt) = &receipt {
            if let Some((id, matching)) = receipt.replay(&mut tx).await? {
                if !matching {
                    return Err(TaskWriteError::IdempotencyConflict);
                }
                tx.commit().await?;
                return Ok((TaskId::from_uuid(id), false));
            }
        }
        if !assignee_allowed {
            return Err(TaskWriteError::AssigneeNotMember);
        }
        if let Some(source) = task.source_message {
            if !source_message_is_visible_in_room(&mut tx, task.room, source).await? {
                return Err(TaskWriteError::SourceMessageNotInRoom);
            }
        }
        let id = TaskId::new();
        sqlx::query(
            r"INSERT INTO tasks
                  (id, room_id, creator_id, assignee_id, title, source_message_id, due_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(id.to_uuid())
        .bind(task.room.to_uuid())
        .bind(task.creator.to_uuid())
        .bind(task.assignee.map(|a| a.to_uuid()))
        .bind(task.title)
        .bind(task.source_message.map(|m| m.to_uuid()))
        .bind(task.due_at)
        .execute(&mut *tx)
        .await?;
        if let Some(receipt) = receipt {
            receipt.remember(&mut tx, id.to_uuid()).await?;
        }
        tx.commit().await?;
        Ok((id, true))
    }
}
