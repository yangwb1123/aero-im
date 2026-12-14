//! Current channel visibility and transaction-owned metadata changes.

use super::{
    authorize_channel_manager, lock_channel_aggregate, update_one, ChannelMetaPatch,
    RoomMembershipWriteError,
};
use crate::{audit::AuditRepo, RoomRepo};
use aero_common::{Error, ParticipantId, RoomId, WorkspaceId};
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Debug, Serialize)]
pub struct ChannelVisibility {
    pub workspace_id: WorkspaceId,
    pub room_id: RoomId,
    pub is_private: bool,
    pub is_archived: bool,
    pub topic: Option<String>,
}

#[derive(Debug, Default)]
pub struct ChannelMetaExpectation {
    pub is_private: Option<bool>,
    // The outer option distinguishes an omitted comparison from an unset topic.
    pub topic: Option<Option<String>>,
}

#[derive(Debug, Serialize)]
pub struct ChannelTopic {
    pub workspace_id: WorkspaceId,
    pub room_id: RoomId,
    pub topic: Option<String>,
}

impl RoomRepo {
    /// Read the topic available to current members of this exact channel.
    pub async fn channel_topic_authorized(
        &self,
        caller: ParticipantId,
        room: RoomId,
    ) -> Result<ChannelTopic, Error> {
        let mut tx = self.pool.begin().await?;
        crate::draft::lock_effective_room_access_in_tx(&mut tx, caller, room).await?;
        let (workspace_id, topic) = sqlx::query_as::<_, (uuid::Uuid, Option<String>)>(
            "SELECT workspace_id, topic FROM rooms WHERE id = $1 AND kind = 'channel'",
        )
        .bind(room.to_uuid())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Error::NotFound("channel".into()))?;
        tx.commit().await?;
        Ok(ChannelTopic {
            workspace_id: WorkspaceId::from_uuid(workspace_id),
            room_id: room,
            topic,
        })
    }

    /// Read visibility under the same manager guard used by metadata PATCH.
    pub async fn channel_visibility_authorized(
        &self,
        room_id: RoomId,
        caller: ParticipantId,
    ) -> Result<ChannelVisibility, RoomMembershipWriteError> {
        let mut tx = self.pool.begin().await?;
        let workspace_id = lock_channel_aggregate(&mut tx, room_id).await?;
        authorize_channel_manager(&mut tx, workspace_id, room_id, caller).await?;
        let (is_private, is_archived, topic) = sqlx::query_as::<_, (bool, bool, Option<String>)>(
            "SELECT is_private, is_archived, topic FROM rooms WHERE id = $1",
        )
        .bind(room_id.to_uuid())
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(ChannelVisibility {
            workspace_id,
            room_id,
            is_private,
            is_archived,
            topic,
        })
    }

    /// Apply all supplied metadata fields with one SQL UPDATE.
    pub async fn patch_channel_authorized(
        &self,
        room: RoomId,
        caller: ParticipantId,
        patch: ChannelMetaPatch,
    ) -> Result<(), RoomMembershipWriteError> {
        self.patch_channel_with_expectations(room, caller, patch, ChannelMetaExpectation::default())
            .await
            .map(|_| ())
    }

    /// Check the observed metadata before applying any update. The room,
    /// optional topic history and audit share one commit. Returns whether the
    /// topic changed, so a caller can send a refresh hint to members.
    pub async fn patch_channel_with_expectations(
        &self,
        room: RoomId,
        caller: ParticipantId,
        patch: ChannelMetaPatch,
        expected: ChannelMetaExpectation,
    ) -> Result<bool, RoomMembershipWriteError> {
        patch.validate()?;
        if expected.is_private.is_some() && patch.is_private.is_none() {
            return Err(RoomMembershipWriteError::InvalidInput(
                "expected_is_private requires is_private".into(),
            ));
        }
        if expected.topic.is_some() && patch.topic.is_none() {
            return Err(RoomMembershipWriteError::InvalidInput(
                "expected_topic requires topic".into(),
            ));
        }
        let mut tx = self.pool.begin().await?;
        let workspace = lock_channel_aggregate(&mut tx, room).await?;
        authorize_channel_manager(&mut tx, workspace, room, caller).await?;
        let (old_topic, old_description, old_visibility) =
            sqlx::query_as::<_, (Option<String>, Option<String>, bool)>(
                "SELECT topic, description, is_private FROM rooms WHERE id = $1",
            )
            .bind(room.to_uuid())
            .fetch_one(&mut *tx)
            .await?;
        if expected
            .is_private
            .is_some_and(|expected| expected != old_visibility)
        {
            return Err(RoomMembershipWriteError::VisibilityChanged);
        }
        if expected.topic.is_some_and(|expected| expected != old_topic) {
            return Err(RoomMembershipWriteError::TopicChanged);
        }
        let ChannelMetaPatch {
            topic,
            description,
            is_private,
        } = patch;
        let topic_value = topic.as_ref().and_then(Option::as_deref);
        let description_value = description.as_ref().and_then(Option::as_deref);
        update_one(
            &sqlx::query(
                r"UPDATE rooms
                      SET topic = CASE WHEN $2 THEN $3 ELSE topic END,
                          description = CASE WHEN $4 THEN $5 ELSE description END,
                          is_private = COALESCE($6, is_private)
                    WHERE id = $1 AND kind = 'channel'",
            )
            .bind(room.to_uuid())
            .bind(topic.is_some())
            .bind(topic_value)
            .bind(description.is_some())
            .bind(description_value)
            .bind(is_private)
            .execute(&mut *tx)
            .await?,
        )?;
        let topic_changed = topic.is_some() && old_topic.as_deref() != topic_value;
        if topic_changed {
            sqlx::query(
                r"INSERT INTO channel_topic_history
                       (room_id, changed_by, old_topic, new_topic, changed_at)
                   VALUES ($1, $2, $3, $4, clock_timestamp())",
            )
            .bind(room.to_uuid())
            .bind(caller.to_uuid())
            .bind(old_topic.as_deref())
            .bind(topic_value)
            .execute(&mut *tx)
            .await?;
        }

        let changed: Vec<_> = [
            topic
                .as_ref()
                .and_then(|new| metadata_change("topic", &old_topic, new)),
            description
                .as_ref()
                .and_then(|new| metadata_change("description", &old_description, new)),
            is_private
                .as_ref()
                .and_then(|new| metadata_change("visibility", &old_visibility, new)),
        ]
        .into_iter()
        .flatten()
        .collect();
        if !changed.is_empty() {
            let room = room.to_string();
            AuditRepo::append_in_tx(
                &mut tx,
                workspace,
                Some(caller),
                "channel.metadata_changed",
                Some(&room),
                json!({"room_id": room, "changed": changed}),
            )
            .await?;
        }
        tx.commit().await?;
        Ok(topic_changed)
    }
}

fn metadata_change<T: PartialEq + Serialize>(field: &str, old: &T, new: &T) -> Option<Value> {
    (old != new).then(|| json!({"field": field, "old": old, "new": new}))
}

#[cfg(test)]
mod tests;
