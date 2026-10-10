//! Poll creation with actor/room-scoped immutable intent receipts.

use aero_common::{ParticipantId, PollId, RoomId};

use super::{lock_effective_room_access, CreatePollError, PollRepo};
use crate::collaboration_create_receipt::{fingerprint, CreationReceipt};

/// Validated input for a new poll.
pub struct NewPoll<'a> {
    pub room: RoomId,
    pub created_by: ParticipantId,
    pub question: &'a str,
    pub options: &'a [String],
    pub multi: bool,
    pub anonymous: bool,
}

impl PollRepo {
    /// Returns `(id, newly_created)`. Retries cannot create a second poll,
    /// change the original payload, or bypass current effective room access.
    pub async fn create_idempotent(
        &self,
        poll: NewPoll<'_>,
        client_create_id: Option<uuid::Uuid>,
    ) -> Result<(PollId, bool), CreatePollError> {
        let mut tx = self.pool.begin().await?;
        if !lock_effective_room_access(&mut tx, poll.room, poll.created_by).await? {
            let exists = sqlx::query_scalar::<_, bool>("SELECT true FROM rooms WHERE id = $1")
                .bind(poll.room.to_uuid())
                .fetch_optional(&mut *tx)
                .await?
                .is_some();
            return if exists {
                Err(CreatePollError::Forbidden)
            } else {
                Err(CreatePollError::NotFound)
            };
        }
        let receipt = client_create_id
            .map(|key| {
                fingerprint(&(poll.question, poll.options, poll.multi, poll.anonymous)).map(
                    |fingerprint| CreationReceipt {
                        actor: poll.created_by,
                        room: poll.room,
                        kind: "poll",
                        key,
                        fingerprint,
                    },
                )
            })
            .transpose()?;
        if let Some(receipt) = &receipt {
            if let Some((id, matching)) = receipt.replay(&mut tx).await? {
                if !matching {
                    return Err(CreatePollError::IdempotencyConflict);
                }
                tx.commit().await?;
                return Ok((PollId::from_uuid(id), false));
            }
        }
        let id = PollId::new();
        sqlx::query(
            r"INSERT INTO polls (id, room_id, created_by, question, options, multi, anonymous, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, now())",
        )
        .bind(id.to_uuid())
        .bind(poll.room.to_uuid())
        .bind(poll.created_by.to_uuid())
        .bind(poll.question)
        .bind(sqlx::types::Json(poll.options))
        .bind(poll.multi)
        .bind(poll.anonymous)
        .execute(&mut *tx)
        .await?;
        if let Some(receipt) = receipt {
            receipt.remember(&mut tx, id.to_uuid()).await?;
        }
        tx.commit().await?;
        Ok((id, true))
    }
}
