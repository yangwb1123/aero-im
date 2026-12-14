//! Saved-items / bookmarks repository (personal save-for-later).
//!
//! Backs `migrations/0020_bookmarks.sql`. A user privately saves messages to
//! revisit later (Slack "Saved items"). Unlike pins (per-room, visible to every
//! member), a bookmark is per-user and the saved list crosses rooms. A saved
//! reference grants no access to its source. Reading and saving still require
//! current room access, while removing a private reference only requires ownership.

use aero_common::{
    Block, BookmarkCollectionId, Error, Message, MessageId, ParticipantId, RoomId,
    RECALLED_MESSAGE_PLACEHOLDER,
};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use time::OffsetDateTime;

/// A saved message record: the joined [`Message`] plus where it lives, the
/// owner's optional note, and when they saved it. The bookmarks-equivalent of
/// `PinnedMessage` (which this mirrors), but per-user and cross-room.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedMessage {
    /// The room the saved message belongs to (carried for access checks + UI).
    pub room_id: RoomId,
    /// The saved message (joined in on listing).
    pub message: Message,
    /// Optional free-text note the saver attached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(with = "time::serde::rfc3339")]
    pub saved_at: OffsetDateTime,
}

/// Largest number of saved items a single listing returns when the caller does
/// not specify (or over-specifies) a limit.
const DEFAULT_LIMIT: i64 = 100;
/// Hard ceiling on a saved-items page, keeping the cross-room scan bounded.
const MAX_LIMIT: i64 = 200;

#[derive(Clone)]
pub struct BookmarkRepo {
    pool: PgPool,
}

impl BookmarkRepo {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Save a currently available message while holding the effective room
    /// access fence. Re-saving keeps the original timestamp and note.
    /// Returns `true` if a new bookmark was created.
    pub async fn save(
        &self,
        participant: ParticipantId,
        message: MessageId,
        room: RoomId,
        note: Option<&str>,
    ) -> Result<bool, Error> {
        let unavailable = || Error::NotFound(format!("message {message}"));
        let mut tx = self.pool.begin().await?;
        crate::draft::lock_effective_room_access_in_tx(&mut tx, participant, room).await?;
        let expires_at = sqlx::query_scalar::<_, Option<OffsetDateTime>>(
            r"SELECT expires_at
                FROM messages
               WHERE id = $1 AND room_id = $2
                 AND deleted_at IS NULL AND recalled_at IS NULL
                 AND (expires_at IS NULL OR expires_at > clock_timestamp())
               FOR SHARE",
        )
        .bind(message.to_uuid())
        .bind(room.to_uuid())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(unavailable)?;
        let result = sqlx::query(
            r"INSERT INTO bookmarks (participant_id, message_id, room_id, note, created_at)
               VALUES ($1, $2, $3, $4, now())
               ON CONFLICT (participant_id, message_id) DO NOTHING",
        )
        .bind(participant.to_uuid())
        .bind(message.to_uuid())
        .bind(room.to_uuid())
        .bind(note)
        .execute(&mut *tx)
        .await?;
        // A conflicting bookmark write can wait while a wall-clock TTL elapses.
        if let Some(deadline) = expires_at {
            let still_available: bool = sqlx::query_scalar("SELECT clock_timestamp() < $1")
                .bind(deadline)
                .fetch_one(&mut *tx)
                .await?;
            if !still_available {
                return Err(unavailable());
            }
        }
        tx.commit().await?;
        Ok(result.rows_affected() > 0)
    }

    /// Remove a saved message. Returns `true` if a bookmark was removed.
    pub async fn unsave(
        &self,
        participant: ParticipantId,
        message: MessageId,
    ) -> Result<bool, sqlx::Error> {
        let result =
            sqlx::query(r"DELETE FROM bookmarks WHERE participant_id = $1 AND message_id = $2")
                .bind(participant.to_uuid())
                .bind(message.to_uuid())
                .execute(&self.pool)
                .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Whether a message is currently saved by a user.
    pub async fn is_saved(
        &self,
        participant: ParticipantId,
        message: MessageId,
    ) -> Result<bool, sqlx::Error> {
        let row = sqlx::query_as::<_, (i64,)>(
            r"SELECT COUNT(*) FROM bookmarks WHERE participant_id = $1 AND message_id = $2",
        )
        .bind(participant.to_uuid())
        .bind(message.to_uuid())
        .fetch_one(&self.pool)
        .await?;
        Ok(row.0 > 0)
    }

    /// List the owner's currently accessible saved messages across rooms,
    /// newest-saved first.
    pub async fn list(
        &self,
        participant: ParticipantId,
        limit: Option<i64>,
    ) -> Result<Vec<SavedMessage>, sqlx::Error> {
        self.list_in_collection(participant, None, limit).await
    }

    /// List a user's saved items, optionally restricted to one collection
    /// (folder). `collection = Some(id)` returns only items filed in that
    /// collection; `collection = None` includes unfiled items and all folders.
    /// Source and effective access are read in the same primary snapshot.
    /// `limit` defaults to [`DEFAULT_LIMIT`] and is clamped to `[1, MAX_LIMIT]`.
    ///
    /// # Errors
    /// Propagates any [`sqlx::Error`] from the query.
    pub async fn list_in_collection(
        &self,
        participant: ParticipantId,
        collection: Option<BookmarkCollectionId>,
        limit: Option<i64>,
    ) -> Result<Vec<SavedMessage>, sqlx::Error> {
        let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let rows = sqlx::query_as::<_, SavedRow>(
            r"SELECT
                 b.room_id, b.note, b.created_at AS saved_at,
                 m.id, m.sender_id, m.reply_to,
                 CASE WHEN m.recalled_at IS NULL THEN m.blocks ELSE '[]'::jsonb END AS blocks,
                 CASE WHEN m.recalled_at IS NULL THEN m.metadata ELSE 'null'::jsonb END AS metadata,
                 m.created_at, m.edited_at, m.deleted_at, m.recalled_at, m.recalled_by, m.expires_at, m.version
               FROM bookmarks b
               JOIN messages m ON m.id = b.message_id AND m.room_id = b.room_id
               JOIN rooms r ON r.id = m.room_id
               JOIN room_members member ON member.room_id = m.room_id AND member.participant_id = $1
               WHERE b.participant_id = $1
                 AND aero_participant_has_effective_workspace_access(r.workspace_id, $1)
                 AND m.deleted_at IS NULL
                 AND (m.expires_at IS NULL OR m.expires_at > statement_timestamp())
                 AND ($2::uuid IS NULL OR b.collection_id = $2)
               ORDER BY b.created_at DESC, b.message_id DESC
               LIMIT $3",
        )
        .bind(participant.to_uuid())
        .bind(collection.map(|c| c.to_uuid()))
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(rows.into_iter().map(SavedMessage::from).collect())
    }
}

#[derive(sqlx::FromRow)]
struct SavedRow {
    room_id: uuid::Uuid,
    note: Option<String>,
    saved_at: time::OffsetDateTime,
    id: uuid::Uuid,
    sender_id: uuid::Uuid,
    blocks: serde_json::Value,
    reply_to: Option<uuid::Uuid>,
    metadata: serde_json::Value,
    created_at: time::OffsetDateTime,
    edited_at: Option<time::OffsetDateTime>,
    deleted_at: Option<time::OffsetDateTime>,
    recalled_at: Option<time::OffsetDateTime>,
    recalled_by: Option<uuid::Uuid>,
    expires_at: Option<time::OffsetDateTime>,
    version: i32,
}

impl From<SavedRow> for SavedMessage {
    fn from(r: SavedRow) -> Self {
        let blocks = if r.recalled_at.is_some() {
            vec![Block::text(RECALLED_MESSAGE_PLACEHOLDER)]
        } else {
            serde_json::from_value(r.blocks).unwrap_or_default()
        };
        let room_id = RoomId::from_uuid(r.room_id);
        Self {
            room_id,
            message: Message {
                id: MessageId::from_uuid(r.id),
                room_id,
                sender_id: ParticipantId::from_uuid(r.sender_id),
                blocks,
                reply_to: r.reply_to.map(MessageId::from_uuid),
                metadata: r.metadata,
                created_at: r.created_at,
                edited_at: r.edited_at,
                deleted_at: r.deleted_at,
                recalled_at: r.recalled_at,
                recalled_by: r.recalled_by.map(ParticipantId::from_uuid),
                expires_at: r.expires_at,
                version: r.version,
            },
            note: r.note,
            saved_at: r.saved_at,
        }
    }
}

/// PG-gated integration tests (run with a live Postgres + applied migrations):
///
/// ```text
/// DATABASE_URL=postgres://aero:aero_dev_pw@localhost:5432/aero \
///   cargo test -p aero-storage --lib -- --ignored bookmark_
/// ```
#[cfg(test)]
pub(crate) mod db_tests {
    use super::*;
    use crate::{RoomRepo, WorkspaceRepo};
    use aero_common::{MessageId, ParticipantId, RoomId, RoomKind, WorkspaceRole};
    use std::time::Duration;

    fn pool() -> PgPool {
        let url = std::env::var("DATABASE_URL")
            .unwrap_or_else(|_| "postgres://aero:aero_dev_pw@localhost:5432/aero".into());
        sqlx::postgres::PgPoolOptions::new()
            .max_connections(4)
            .connect_lazy(&url)
            .expect("connect_lazy never fails on a well-formed URL")
    }

    async fn participant(p: &PgPool) -> ParticipantId {
        let actor = ParticipantId::new();
        sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', 'Saved items fixture')")
            .bind(actor.to_uuid())
            .execute(p)
            .await
            .unwrap();
        actor
    }

    pub(crate) async fn accessible_fixture(p: &PgPool) -> (RoomId, ParticipantId, ParticipantId) {
        let owner = participant(p).await;
        let actor = participant(p).await;
        let workspaces = WorkspaceRepo::new(p.clone());
        let workspace = workspaces
            .create(
                "Saved items".into(),
                format!("bookmark-scope-{owner}"),
                owner,
            )
            .await
            .unwrap()
            .id;
        let rooms = RoomRepo::new(p.clone());
        let room = rooms
            .create_in_workspace(
                workspace,
                RoomKind::Group,
                Some("Saved items room".into()),
                owner,
            )
            .await
            .unwrap()
            .id;
        workspaces
            .add_member_authorized(workspace, owner, actor, WorkspaceRole::Member)
            .await
            .unwrap();
        rooms.add_member(room, actor).await.unwrap();
        (room, actor, owner)
    }

    pub(crate) async fn source(p: &PgPool, room: RoomId, sender: ParticipantId) -> MessageId {
        let id = MessageId::new();
        sqlx::query(
            r#"INSERT INTO messages (id, room_id, sender_id, blocks, searchable_text, metadata)
              VALUES ($1, $2, $3, '[{"type":"text","content":"saved fixture original"}]',
                      'saved fixture original', '{"source_hint":"saved fixture original"}')"#,
        )
        .bind(id.to_uuid())
        .bind(room.to_uuid())
        .bind(sender.to_uuid())
        .execute(p)
        .await
        .unwrap();
        id
    }

    #[tokio::test]
    #[ignore = "requires live Postgres"]
    async fn personal_bookmarks_hide_expired_sources_and_redact_recalled_bodies() {
        let p = pool();
        let repo = BookmarkRepo::new(p.clone());
        let (room, actor, owner) = accessible_fixture(&p).await;
        let expired = source(&p, room, owner).await;
        let recalled = source(&p, room, owner).await;
        repo.save(actor, expired, room, None).await.unwrap();
        repo.save(actor, recalled, room, Some("owner's private note"))
            .await
            .unwrap();
        assert_eq!(
            repo.list_in_collection(actor, None, None)
                .await
                .unwrap()
                .len(),
            2
        );
        sqlx::query("UPDATE messages SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1")
            .bind(expired.to_uuid()).execute(&p).await.unwrap();
        // Preserve historical body/metadata in this isolated legacy row to
        // prove the bookmark projection renders its own recall placeholder.
        sqlx::query(
            "UPDATE messages SET recalled_at = clock_timestamp(), recalled_by = $2 WHERE id = $1",
        )
        .bind(recalled.to_uuid())
        .bind(owner.to_uuid())
        .execute(&p)
        .await
        .unwrap();
        let visible = repo.list_in_collection(actor, None, None).await.unwrap();
        assert_eq!(visible.len(), 1, "the unswept expired item is hidden");
        assert_eq!(visible[0].message.id, recalled);
        assert_eq!(visible[0].note.as_deref(), Some("owner's private note"));
        let projection = serde_json::to_string(&visible[0]).unwrap();
        assert!(projection.contains(aero_common::RECALLED_MESSAGE_PLACEHOLDER));
        assert!(!projection.contains("saved fixture original"));
    }

    #[tokio::test]
    #[ignore = "requires live Postgres"]
    async fn personal_bookmarks_exclude_lost_room_access_but_allow_removing_own_item() {
        let p = pool();
        let repo = BookmarkRepo::new(p.clone());
        let (room, actor, owner) = accessible_fixture(&p).await;
        let message = source(&p, room, owner).await;
        assert!(repo.save(actor, message, room, None).await.unwrap());
        RoomRepo::new(p.clone())
            .remove_member(room, actor)
            .await
            .unwrap();
        assert!(repo
            .list_in_collection(actor, None, None)
            .await
            .unwrap()
            .is_empty());
        assert!(!repo.unsave(owner, message).await.unwrap());
        assert!(repo.unsave(actor, message).await.unwrap());
        assert!(!repo.unsave(actor, message).await.unwrap());
    }

    #[tokio::test]
    #[ignore = "requires live Postgres"]
    async fn personal_bookmark_write_waits_for_and_rejects_room_membership_removal() {
        let p = pool();
        let repo = BookmarkRepo::new(p.clone());
        let (room, actor, owner) = accessible_fixture(&p).await;
        let message = source(&p, room, owner).await;
        let mut revoke = p.begin().await.unwrap();
        let revoker = sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
            .fetch_one(&mut *revoke)
            .await
            .unwrap();
        sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
            .bind(room.to_uuid())
            .bind(actor.to_uuid())
            .execute(&mut *revoke)
            .await
            .unwrap();
        let attempt = tokio::spawn({
            let repo = repo.clone();
            async move { repo.save(actor, message, room, None).await }
        });
        let waited = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if attempt.is_finished() {
                    return false;
                }
                if sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS (
                         SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
                     )",
                )
                .bind(revoker)
                .fetch_one(&p)
                .await
                .unwrap()
                {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect(
            "bookmark mutation reaches the current membership boundary before revocation commits",
        );
        revoke.commit().await.unwrap();
        let result = attempt.await.unwrap();
        assert!(
            waited,
            "save completed without waiting for the effective membership check"
        );
        assert!(
            matches!(result, Err(Error::Forbidden(_))),
            "saving after revocation must fail"
        );
        assert!(!repo.is_saved(actor, message).await.unwrap());
    }

    async fn fixture(p: &PgPool) -> (RoomId, MessageId, ParticipantId) {
        let (room, actor, owner) = accessible_fixture(p).await;
        let message = source(p, room, owner).await;
        (room, message, actor)
    }

    #[tokio::test]
    #[ignore = "requires live Postgres"]
    async fn bookmark_save_then_list_then_unsave_roundtrip() {
        let p = pool();
        let repo = BookmarkRepo::new(p.clone());
        let (room, message, actor) = fixture(&p).await;

        assert!(
            repo.save(actor, message, room, Some("read later"))
                .await
                .unwrap(),
            "first save created"
        );
        assert!(
            !repo
                .save(actor, message, room, Some("ignored"))
                .await
                .unwrap(),
            "re-save is idempotent"
        );
        assert!(repo.is_saved(actor, message).await.unwrap());

        let saved = repo.list(actor, None).await.unwrap();
        assert_eq!(saved.len(), 1, "one saved item");
        assert_eq!(saved[0].message.id, message);
        assert_eq!(saved[0].room_id, room);
        assert_eq!(
            saved[0].note.as_deref(),
            Some("read later"),
            "original note kept"
        );
        assert!(
            !saved[0].message.blocks.is_empty(),
            "joined message content present"
        );

        assert!(
            repo.unsave(actor, message).await.unwrap(),
            "unsave removed it"
        );
        assert!(!repo.is_saved(actor, message).await.unwrap());
        assert!(repo.list(actor, None).await.unwrap().is_empty());
    }

    #[tokio::test]
    #[ignore = "requires live Postgres"]
    async fn bookmark_list_excludes_soft_deleted_message() {
        let p = pool();
        let repo = BookmarkRepo::new(p.clone());
        let (room, message, actor) = fixture(&p).await;

        // Retain a bookmark created before the message was soft-deleted.
        assert!(
            repo.save(actor, message, room, None).await.unwrap(),
            "save created"
        );
        assert!(repo.is_saved(actor, message).await.unwrap(), "row exists");

        sqlx::query("UPDATE messages SET deleted_at = clock_timestamp() WHERE id = $1")
            .bind(message.to_uuid())
            .execute(&p)
            .await
            .unwrap();
        assert!(matches!(
            repo.save(actor, message, room, None).await,
            Err(Error::NotFound(_))
        ));
        // Soft deletion removes the source from the listing but keeps the bookmark.
        assert!(
            repo.list(actor, None).await.unwrap().is_empty(),
            "soft-deleted message excluded from saved list"
        );
    }
}
