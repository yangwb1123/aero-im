//! Index intent anchors reuse the FIRST job/usage identity, including after
//! success, ambiguous paid results and terminal queue sweeps. No locks cross I/O.
use aero_common::EmbeddingSpace;
use sqlx::{Postgres, Transaction};
use ulid::Ulid;

use super::AiJobRepo;
use crate::message::index::MessageIndexSnapshot;

async fn lock_current(
    tx: &mut Transaction<'_, Postgres>,
    snapshot: &MessageIndexSnapshot,
) -> Result<bool, sqlx::Error> {
    // Message -> per-target advisory -> job. Never acquire a message lock after
    // an ai_jobs row lock (GDPR/lifecycle purge takes message -> job as well).
    let live = sqlx::query_scalar::<_, uuid::Uuid>(
        r#"SELECT id FROM messages WHERE id = $1 AND version = $2 AND blocks = $3
            AND searchable_text COLLATE "C" = $4 COLLATE "C"
            AND room_id = $5 AND deleted_at IS NULL AND recalled_at IS NULL
            AND (expires_at IS NULL OR expires_at > clock_timestamp()) FOR SHARE"#,
    )
    .bind(snapshot.message().id.to_uuid())
    .bind(snapshot.message().version)
    .bind(snapshot.raw_blocks())
    .bind(snapshot.indexed_text())
    .bind(snapshot.message().room_id.to_uuid())
    .fetch_optional(&mut **tx)
    .await?;
    if live.is_none() {
        return Ok(false);
    }
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 253))")
        .bind(format!("aero:embedding-intent:{}", snapshot.message().id))
        .execute(&mut **tx)
        .await?;
    // FOR SHARE may have waited on an UNCHANGED tuple, and the advisory lock
    // can wait too. Recheck real DB time after BOTH waits, while holding the row.
    sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE id=$1 AND deleted_at IS NULL AND recalled_at IS NULL AND (expires_at IS NULL OR expires_at>clock_timestamp()))",
    ).bind(snapshot.message().id.to_uuid()).fetch_one(&mut **tx).await
}

impl AiJobRepo {
    /// False = obsolete/duplicate intent, NOT permission to invent a new paid
    /// operation. An existing job keeps its original workspace billing bucket.
    pub async fn bind_embedding_intent(
        &self,
        job: Ulid,
        snapshot: &MessageIndexSnapshot,
        space: &EmbeddingSpace,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !lock_current(&mut tx, snapshot).await? {
            return Ok(false);
        }
        let key = snapshot.embedding_key(space);
        let owner =
            sqlx::query_scalar::<_, uuid::Uuid>("SELECT id FROM ai_jobs WHERE embedding_key = $1")
                .bind(&key)
                .fetch_optional(&mut *tx)
                .await?;
        if let Some(owner) = owner {
            let matches = owner == uuid::Uuid::from_u128(job.0);
            tx.commit().await?;
            return Ok(matches);
        }
        let result = sqlx::query(
            "UPDATE ai_jobs SET embedding_key = $2, payload = payload || $3
              WHERE id = $1 AND kind = 'embed' AND target_id = $4 AND embedding_key IS NULL",
        ).bind(uuid::Uuid::from_u128(job.0)).bind(&key)
            .bind(serde_json::json!({"embedding_space": space.as_str(), "embedding_body_sha256": snapshot.body_sha256(), "message_version": snapshot.message().version}))
            .bind(snapshot.message().id.to_uuid()).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(result.rows_affected() == 1)
    }

    /// Exact prepared source, not a claim that any unlabelled historical FTS
    /// text was derived from today's body. Query after binding, before blob I/O.
    pub async fn embedding_source(&self, job: Ulid) -> Result<Option<String>, sqlx::Error> {
        Ok(sqlx::query_scalar::<_, Option<String>>(
            "SELECT payload->>'embedding_source_sha256' FROM ai_jobs WHERE id=$1 AND embedding_key IS NOT NULL",
        ).bind(uuid::Uuid::from_u128(job.0)).fetch_optional(&self.pool).await?.flatten())
    }

    /// Freeze the first prepared input under the original operation BEFORE paid
    /// I/O; mismatch/terminal rows cannot authorize a different provider input.
    pub async fn prepare_embedding_source(
        &self,
        job: Ulid,
        snapshot: &MessageIndexSnapshot,
        space: &EmbeddingSpace,
    ) -> Result<bool, sqlx::Error> {
        let mut tx = self.pool.begin().await?;
        if !lock_current(&mut tx, snapshot).await? {
            return Ok(false);
        }
        let digest = crate::message::index::text_fingerprint(snapshot.indexed_text());
        let result = sqlx::query(
            "UPDATE ai_jobs SET payload=payload || jsonb_build_object('embedding_source_sha256',$3::text)
                WHERE id=$1 AND embedding_key=$2
                AND (payload->>'embedding_source_sha256' IS NULL OR payload->>'embedding_source_sha256'=$3)",
        ).bind(uuid::Uuid::from_u128(job.0)).bind(snapshot.embedding_key(space)).bind(digest)
            .execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(result.rows_affected() == 1)
    }

    /// After ordinary terminal retention, keep only the minimal operation anchor
    /// while its message exists. Arbitrary legacy payload/result/errors do not
    /// acquire indefinite retention just because an index intent was bound.
    pub(super) async fn compact_embedding_anchors(
        &self,
        cutoff: time::OffsetDateTime,
    ) -> Result<(), sqlx::Error> {
        sqlx::query(
            "UPDATE ai_jobs SET payload=jsonb_strip_nulls(jsonb_build_object(
                'room_id',payload->'room_id', 'message_version',payload->'message_version',
                'embedding_space',payload->'embedding_space', 'embedding_body_sha256',payload->'embedding_body_sha256',
                'embedding_source_sha256',payload->'embedding_source_sha256', 'anchor_compacted',true)),
                result=NULL, error=NULL
              WHERE id IN (SELECT id FROM ai_jobs
                WHERE embedding_key IS NOT NULL AND status IN ('done','failed','dead')
                AND COALESCE(finished_at,scheduled_at)<$1
                AND (payload->>'anchor_compacted' IS DISTINCT FROM 'true' OR result IS NOT NULL OR error IS NOT NULL)
                ORDER BY COALESCE(finished_at,scheduled_at),id LIMIT 500 FOR UPDATE SKIP LOCKED)",
        ).bind(cutoff).execute(&self.pool).await?;
        Ok(())
    }

    /// Bounded backfill: requeue the original completed job (replayable outcome),
    /// never replace a dead/failed/ambiguous identity with a fresh reservation.
    /// Legacy unbound jobs matching this version are adopted conservatively;
    /// incompatible v1/model/input outcomes then fail closed in paid accounting.
    pub async fn enqueue_embedding_index(
        &self,
        snapshot: &MessageIndexSnapshot,
        space: &EmbeddingSpace,
        workspace: Option<uuid::Uuid>,
        authorize_new_intent: bool,
        max_attempts: i32,
    ) -> Result<Option<Ulid>, sqlx::Error> {
        if snapshot.has_embedding_for_space(space) || snapshot.indexed_text().is_empty() {
            return Ok(None);
        }
        let mut tx = self.pool.begin().await?;
        if !lock_current(&mut tx, snapshot).await? {
            return Ok(None);
        }
        let target = snapshot.message().id.to_uuid();
        let busy = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM ai_jobs WHERE kind='embed' AND target_id=$1 AND status IN ('queued','running'))",
        ).bind(target).fetch_one(&mut *tx).await?;
        if busy {
            return Ok(None);
        }
        let key = snapshot.embedding_key(space);
        let owner = sqlx::query_as::<_, (uuid::Uuid, String, i32)>(
            r#"SELECT id, status, attempts FROM ai_jobs
                WHERE embedding_key = $1 OR (
                    kind = 'embed' AND target_id = $2 AND embedding_key IS NULL
                    AND (payload->'message_version' IS NULL OR payload->'message_version' = to_jsonb($3::integer))
                    AND (payload->>'embedding_space' IS NULL OR (payload->>'embedding_space') COLLATE "C" = $4 COLLATE "C")
                    AND (payload->>'embedding_body_sha256' IS NULL OR payload->>'embedding_body_sha256' = $5))
                ORDER BY (embedding_key = $1) DESC NULLS LAST, scheduled_at, id
                LIMIT 1 FOR UPDATE"#,
        ).bind(&key).bind(target).bind(snapshot.message().version).bind(space.as_str())
            .bind(snapshot.body_sha256()).fetch_optional(&mut *tx).await?;
        let binding = serde_json::json!({"embedding_space": space.as_str(), "embedding_body_sha256": snapshot.body_sha256(), "message_version": snapshot.message().version});
        let id = if let Some((id, status, attempts)) = owner {
            // Even a dead legacy anchor must be bound, so the next scan cannot
            // bypass it by generating a new job. Preserve attempts/workspace.
            sqlx::query("UPDATE ai_jobs SET embedding_key=$2, payload=payload || $3 WHERE id=$1")
                .bind(id)
                .bind(&key)
                .bind(&binding)
                .execute(&mut *tx)
                .await?;
            if status != "done" || attempts >= max_attempts.max(1) {
                tx.commit().await?;
                return Ok(None);
            }
            sqlx::query("UPDATE ai_jobs SET status='queued', scheduled_at=now(), started_at=NULL, finished_at=NULL WHERE id=$1")
                .bind(id).execute(&mut *tx).await?;
            Ulid::from(id.as_u128())
        } else {
            if !authorize_new_intent {
                tx.commit().await?;
                return Ok(None);
            }
            let id = Ulid::new();
            let payload = serde_json::json!({
                "room_id": snapshot.message().room_id.to_string(), "backfill": true,
                "message_version": snapshot.message().version,
                "embedding_space": space.as_str(), "embedding_body_sha256": snapshot.body_sha256()
            });
            sqlx::query("INSERT INTO ai_jobs(id,kind,target_id,workspace_id,status,payload,priority,embedding_key) VALUES($1,'embed',$2,$3,'queued',$4,$5,$6)")
                .bind(uuid::Uuid::from_u128(id.0)).bind(target).bind(workspace).bind(payload)
                .bind(super::priority_for(super::AiJobKind::Embed)).bind(&key).execute(&mut *tx).await?;
            id
        };
        tx.commit().await?;
        Ok(Some(id))
    }
}
