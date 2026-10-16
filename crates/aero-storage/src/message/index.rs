//! Primary content snapshots and commit-time fences for derived message indexes.
//!
//! Aggregate version alone is insufficient: a transcript or document fold may
//! change index input without incrementing it. Compare the original JSONB body
//! AND persisted FTS source as well. No locks are held across blob/provider I/O.

use aero_common::{EmbeddingSpace, Message, MessageId, EMBED_DIM};
use pgvector::Vector;
use sha2::{Digest, Sha256};

use super::{MessageRepo, MessageRow};

/// Opaque snapshot of one live message and its persisted index input.
#[derive(Debug, Clone)]
pub struct MessageIndexSnapshot {
    message: Message,
    raw_blocks: serde_json::Value,
    body_sha256: String,
    indexed_text: String,
    has_embedding: bool,
    embedding_space: Option<String>,
    embedding_version: Option<i32>,
    embedding_input_sha256: Option<String>,
    embedding_write_id: Option<uuid::Uuid>,
}

impl MessageIndexSnapshot {
    #[must_use]
    pub fn message(&self) -> &Message {
        &self.message
    }

    #[must_use]
    pub fn indexed_text(&self) -> &str {
        &self.indexed_text
    }

    /// Presence in THIS snapshot, not a second read of a possibly newer body.
    /// This is not proof of model-space compatibility for legacy vectors.
    #[must_use]
    pub const fn has_embedding(&self) -> bool {
        self.has_embedding
    }

    #[must_use]
    pub fn has_embedding_for_space(&self, space: &EmbeddingSpace) -> bool {
        self.embedding_space.as_deref() == Some(space.as_str()) && self.has_index_provenance()
    }

    #[must_use]
    pub fn has_index_provenance(&self) -> bool {
        self.has_embedding
            && self.embedding_space.is_some()
            && self.embedding_version == Some(self.message.version)
            && self.embedding_input_sha256.as_deref()
                == Some(text_fingerprint(&self.indexed_text).as_str())
            && self.embedding_write_id.is_some()
    }

    /// Bind an index intent to body/version/space, NOT a transient extractor
    /// result. Changed extraction on retry must hit the original paid guard.
    #[must_use]
    pub fn embedding_key(&self, space: &EmbeddingSpace) -> String {
        text_fingerprint(
            &serde_json::json!([
                "message-embedding-v1",
                self.message.id.to_string(),
                self.message.version,
                self.body_sha256,
                space.as_str()
            ])
            .to_string(),
        )
    }

    pub(crate) fn raw_blocks(&self) -> &serde_json::Value {
        &self.raw_blocks
    }

    #[must_use]
    pub fn body_sha256(&self) -> String {
        self.body_sha256.clone()
    }
}

#[derive(sqlx::FromRow)]
struct IndexRow {
    #[sqlx(flatten)]
    message: MessageRow,
    searchable_text: String,
    body_sha256: String,
    has_embedding: bool,
    embedding_space: Option<String>,
    embedding_version: Option<i32>,
    embedding_input_sha256: Option<String>,
    embedding_write_id: Option<uuid::Uuid>,
}

impl From<IndexRow> for MessageIndexSnapshot {
    fn from(row: IndexRow) -> Self {
        Self {
            raw_blocks: row.message.blocks.clone(),
            message: row.message.into(),
            indexed_text: row.searchable_text,
            body_sha256: row.body_sha256,
            has_embedding: row.has_embedding,
            embedding_space: row.embedding_space,
            embedding_version: row.embedding_version,
            embedding_input_sha256: row.embedding_input_sha256,
            embedding_write_id: row.embedding_write_id,
        }
    }
}

/// Digest of EXACT provider input bytes; never store the input text in usage
/// replay metadata. This fingerprint does not grant access or authenticate data.
#[must_use]
pub fn text_fingerprint(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

impl MessageRepo {
    /// Primary read: capture body, version, FTS source and vector presence in ONE
    /// statement. Terminal/expired rows cannot start new indexing work.
    pub async fn get_index_snapshot(
        &self,
        id: MessageId,
    ) -> Result<Option<MessageIndexSnapshot>, sqlx::Error> {
        let row = sqlx::query_as::<_, IndexRow>(
            r"SELECT id, room_id, sender_id, blocks, reply_to, metadata,
                     created_at, edited_at, deleted_at, recalled_at, recalled_by,
                     expires_at, version, searchable_text,
                     embedding IS NOT NULL AS has_embedding,
                     embedding_space, embedding_version, embedding_input_sha256, embedding_write_id,
                     encode(sha256(convert_to(blocks::text, 'UTF8')), 'hex') AS body_sha256
                FROM messages
               WHERE id = $1 AND deleted_at IS NULL AND recalled_at IS NULL
                 AND (expires_at IS NULL OR expires_at > now())",
        )
        .bind(id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(Into::into))
    }

    /// Legacy vector presence inspection. The worker uses the atomic snapshot
    /// instead; neither read identifies the model space of an existing vector.
    pub async fn has_embedding(&self, id: MessageId) -> Result<bool, sqlx::Error> {
        let present = sqlx::query_scalar::<_, bool>(
            "SELECT embedding IS NOT NULL FROM messages WHERE id = $1",
        )
        .bind(id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(present.unwrap_or(false))
    }

    /// Install a vector ONLY for the content snapshot that produced it.
    /// `PostgreSQL` re-evaluates all predicates after waiting on a concurrent row
    /// writer. A stale/terminal/expired snapshot returns false, without touching
    /// message version, outbox, or the newer vector.
    pub async fn update_embedding(
        &self,
        snapshot: &MessageIndexSnapshot,
        embedding: Vec<f32>,
    ) -> Result<bool, sqlx::Error> {
        // Compatibility for callers without a declared space: store UNLABELLED,
        // never certify this vector for semantic search. Production uses below.
        self.install_embedding(snapshot, embedding, None).await
    }

    pub async fn update_embedding_for_space(
        &self,
        snapshot: &MessageIndexSnapshot,
        embedding: Vec<f32>,
        space: &EmbeddingSpace,
    ) -> Result<bool, sqlx::Error> {
        self.install_embedding(snapshot, embedding, Some(space))
            .await
    }

    async fn install_embedding(
        &self,
        snapshot: &MessageIndexSnapshot,
        embedding: Vec<f32>,
        space: Option<&EmbeddingSpace>,
    ) -> Result<bool, sqlx::Error> {
        if embedding.len() != EMBED_DIM || !embedding.iter().all(|v| v.is_finite()) {
            return Err(sqlx::Error::Protocol(
                "invalid document embedding dimension or values".into(),
            ));
        }
        let result = sqlx::query(
            r#"UPDATE messages SET embedding = $1, embedding_space = $6,
                    embedding_version = CASE WHEN $6::text IS NULL THEN NULL ELSE $3 END,
                    embedding_input_sha256 = CASE WHEN $6::text IS NULL THEN NULL ELSE $7 END,
                    embedding_write_id = CASE WHEN $6::text IS NULL THEN NULL ELSE $9 END
               WHERE id = $2 AND version = $3 AND blocks = $4
                 AND searchable_text COLLATE "C" = $5 COLLATE "C"
                 AND embedding_write_id IS NOT DISTINCT FROM $8
                 AND room_id = $10 AND deleted_at IS NULL AND recalled_at IS NULL
                 AND (expires_at IS NULL OR expires_at > clock_timestamp())"#,
        )
        .bind(Vector::from(embedding))
        .bind(snapshot.message.id.to_uuid())
        .bind(snapshot.message.version)
        .bind(&snapshot.raw_blocks)
        .bind(&snapshot.indexed_text)
        .bind(space.map(EmbeddingSpace::as_str))
        .bind(text_fingerprint(&snapshot.indexed_text))
        .bind(snapshot.embedding_write_id)
        .bind(uuid::Uuid::new_v4())
        .bind(snapshot.message.room_id.to_uuid())
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Fold attachment text using the same content fence. A changed FTS source
    /// INVALIDATES the old vector in the same statement. Return the post-write
    /// snapshot so the provider result is fenced against the folded input too.
    /// None means obsolete work, not permission to continue paying/indexing.
    pub async fn update_searchable_text(
        &self,
        snapshot: &MessageIndexSnapshot,
        searchable_text: &str,
    ) -> Result<Option<MessageIndexSnapshot>, sqlx::Error> {
        let row = sqlx::query_as::<_, IndexRow>(
            r#"UPDATE messages
                 SET searchable_text = $1,
                     embedding = CASE WHEN searchable_text COLLATE "C" IS DISTINCT FROM $1 COLLATE "C"
                                      THEN NULL ELSE embedding END
               WHERE id = $2 AND version = $3 AND blocks = $4
                 AND searchable_text COLLATE "C" = $5 COLLATE "C"
                 AND room_id = $6 AND deleted_at IS NULL AND recalled_at IS NULL
                 AND (expires_at IS NULL OR expires_at > clock_timestamp())
            RETURNING id, room_id, sender_id, blocks, reply_to, metadata,
                      created_at, edited_at, deleted_at, recalled_at, recalled_by,
                      expires_at, version, searchable_text,
                      embedding IS NOT NULL AS has_embedding,
                      embedding_space, embedding_version, embedding_input_sha256, embedding_write_id,
                      encode(sha256(convert_to(blocks::text, 'UTF8')), 'hex') AS body_sha256"#,
        )
        .bind(searchable_text)
        .bind(snapshot.message.id.to_uuid())
        .bind(snapshot.message.version)
        .bind(&snapshot.raw_blocks)
        .bind(&snapshot.indexed_text)
        .bind(snapshot.message.room_id.to_uuid())
        .fetch_optional(&self.pool)
        .await?;
        Ok(row.map(Into::into))
    }
}

#[cfg(test)]
mod tests {
    use super::text_fingerprint;

    #[test]
    fn fingerprint_uses_exact_utf8_bytes_and_sha256() {
        assert_eq!(
            text_fingerprint(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_ne!(text_fingerprint("input"), text_fingerprint("input "));
        assert_ne!(text_fingerprint("é"), text_fingerprint("e\u{301}"));
    }
}
