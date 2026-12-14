//! Recheck a bounded set of messages the caller already holds.

use super::{MessageRepo, MessageRow};
use aero_common::{
    Block, Error, Message, MessageId, ParticipantId, RoomId, RECALLED_MESSAGE_PLACEHOLDER,
};
use std::collections::HashSet;

pub const MAX_REVALIDATE_MESSAGE_IDS: usize = 8;

impl MessageRepo {
    /// Return the currently visible rows for these exact IDs in request order.
    /// Authorization and reading the primary share one room access fence.
    pub async fn revalidate_visible(
        &self,
        participant: ParticipantId,
        room: RoomId,
        ids: &[MessageId],
    ) -> aero_common::Result<Vec<Message>> {
        if !(1..=MAX_REVALIDATE_MESSAGE_IDS).contains(&ids.len())
            || ids.iter().collect::<HashSet<_>>().len() != ids.len()
        {
            return Err(Error::Invalid(format!(
                "provide 1–{MAX_REVALIDATE_MESSAGE_IDS} distinct message IDs"
            )));
        }

        let mut tx = self.pool.begin().await?;
        crate::draft::lock_effective_room_access_in_tx(&mut tx, participant, room).await?;
        let ids: Vec<_> = ids.iter().map(MessageId::to_uuid).collect();
        let rows = sqlx::query_as::<_, MessageRow>(
            r"SELECT id, room_id, sender_id, blocks, reply_to, metadata, created_at,
                     edited_at, deleted_at, recalled_at, recalled_by, expires_at, version
                FROM messages
               WHERE room_id = $1 AND id = ANY($2)
                 AND deleted_at IS NULL
                 AND (expires_at IS NULL OR expires_at > statement_timestamp())
               ORDER BY array_position($2, id)",
        )
        .bind(room.to_uuid())
        .bind(ids)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows
            .into_iter()
            .map(|row| {
                let mut message = Message::from(row);
                if message.recalled_at.is_some() {
                    message.blocks = vec![Block::text(RECALLED_MESSAGE_PLACEHOLDER)];
                }
                message
            })
            .collect())
    }
}

#[cfg(test)]
mod tests;
