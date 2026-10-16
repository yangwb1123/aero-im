//! Existing summary handler; queue/budget/accounting behavior is unchanged.

use aero_storage::AiJob;

use super::{attach_usage, parse_room_id, AiWorker, SummarizePayload};
use crate::error::Result;

impl AiWorker {
    pub(super) async fn handle_summarize(&self, job: &AiJob) -> Result<serde_json::Value> {
        let p: SummarizePayload = serde_json::from_value(job.payload.clone())?;
        let room = parse_room_id(&p.room_id)?;
        let last_n = p.last_n.unwrap_or(50);
        let usage_context = crate::usage::UsageContext::for_job(job.id, job.workspace_id);
        let (summary, usage) = self
            .svc
            .summarize_room_with_usage_context(room, last_n, usage_context)
            .await?;
        let mut result = serde_json::json!({
            "summary": summary,
            "anthropic": self.svc.has_anthropic(),
            "last_n": last_n,
            "usage_accounted": true,
        });
        attach_usage(&mut result, usage);
        Ok(result)
    }
}
