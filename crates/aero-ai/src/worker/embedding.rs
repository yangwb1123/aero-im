//! Embed jobs use one primary content snapshot across extraction/provider I/O.

use aero_common::MessageId;
use aero_storage::AiJob;

use super::{should_skip_embed, AiWorker};
use crate::error::{AiError, Result};
use crate::usage::UsageContext;

#[cfg(test)]
mod tests;

impl AiWorker {
    pub(super) async fn handle_embed(&self, job: &AiJob) -> Result<serde_json::Value> {
        let target = job
            .target_id
            .ok_or_else(|| AiError::Invalid("embed job missing target_id".into()))?;
        let id = MessageId::from_uuid(target);
        let Some(mut snapshot) = self.svc.messages().get_index_snapshot(id).await? else {
            return Ok(serde_json::json!({"skipped": "missing_or_terminal", "updated": false}));
        };
        let msg = snapshot.message().clone();
        if let Some(version) = job.payload.get("message_version") {
            if version.as_i64() != Some(i64::from(msg.version)) {
                return Ok(serde_json::json!({"skipped": "obsolete_version", "updated": false}));
            }
        }
        let workspace = self
            .svc
            .rooms()
            .room_workspace(msg.room_id)
            .await?
            .map(|value| value.to_uuid());
        if job.workspace_id.is_some() && job.workspace_id != workspace {
            return Err(AiError::Invalid(
                "embed job workspace does not own target".into(),
            ));
        }
        let space = self.svc.embedding_space()?;
        if let Some(saved) = job.payload.get("embedding_space") {
            if saved.as_str() != Some(space.as_str()) {
                return Ok(serde_json::json!({"skipped": "obsolete_space", "updated": false}));
            }
        }
        if let Some(saved) = job.payload.get("embedding_body_sha256") {
            if saved.as_str() != Some(snapshot.body_sha256().as_str()) {
                return Ok(serde_json::json!({"skipped": "obsolete_content", "updated": false}));
            }
        }
        let text = msg.searchable_text();
        // An empty historical FTS source does not imply an empty current body.
        // Rebuild it below through the existing content CAS before deciding
        // whether the persisted provider input is empty.
        if should_skip_embed(&text) {
            return Ok(serde_json::json!({"skipped": "empty", "updated": false}));
        }
        if snapshot.has_embedding_for_space(&space) {
            return Ok(serde_json::json!({"skipped": "already_embedded", "updated": false}));
        }
        if !self
            .svc
            .ai_jobs()
            .bind_embedding_intent(job.id, &snapshot, &space)
            .await?
        {
            return Ok(
                serde_json::json!({"skipped": "duplicate_or_obsolete_intent", "updated": false}),
            );
        }

        // Only a prepared input or a labelled publication can attest persisted
        // folds. An unknown historical FTS source may be from the OLD body.
        let prepared = self.svc.ai_jobs().embedding_source(job.id).await?;
        let trusted_source = snapshot.has_index_provenance()
            || prepared.as_deref()
                == Some(
                    aero_storage::message::index::text_fingerprint(snapshot.indexed_text())
                        .as_str(),
                );
        let desired = match self.svc.extract_attachment_text(&msg).await {
            Some(doc) => Some(crate::service::fold_searchable_with_document(&text, &doc)),
            None if !trusted_source => Some(text),
            None => None,
        };
        // Extraction remains fail-open, but no historical wrong FTS input gets
        // certified under today's body/version. DB failure stops before spend.
        if let Some(folded) = desired {
            if folded != snapshot.indexed_text() {
                let Some(updated) = self
                    .svc
                    .messages()
                    .update_searchable_text(&snapshot, &folded)
                    .await?
                else {
                    return Ok(serde_json::json!({"skipped": "content_changed", "updated": false}));
                };
                snapshot = updated;
            }
        }
        if should_skip_embed(snapshot.indexed_text()) {
            return Ok(serde_json::json!({"skipped": "empty", "updated": false}));
        }
        if !self
            .svc
            .ai_jobs()
            .prepare_embedding_source(job.id, &snapshot, &space)
            .await?
        {
            return Ok(serde_json::json!({"skipped": "source_changed", "updated": false}));
        }
        // Preserve the original legacy/global billing bucket for jobs whose
        // tenant was unresolved at enqueue; their admission budget is global too.
        let usage_context = UsageContext::for_job(job.id, job.workspace_id);
        let embedding = self
            .svc
            .embed_text_with_context(
                snapshot.indexed_text(),
                usage_context,
                "voyage_embed_document",
            )
            .await?;
        let dim = embedding.len();
        let updated = self
            .svc
            .messages()
            .update_embedding_for_space(&snapshot, embedding, &space)
            .await?;
        Ok(serde_json::json!({
            "dim": dim,
            "model": self.svc.embedder().model_id(),
            "space": space.as_str(),
            "source_version": msg.version,
            "updated": updated,
            "paid_provider": self.svc.embedder().is_paid_provider(),
            "usage_accounted": true,
        }))
    }
}
