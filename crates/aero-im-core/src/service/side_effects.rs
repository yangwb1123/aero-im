//! Durable message side-effect relay (notifications + AI jobs).
//!
//! Shares the retry terminality definition with the message event outbox
//! ([`aero_storage::retry_cap`]): a job dead-letters after
//! `aero_storage::retry_cap::MAX_ATTEMPTS` lease claims and is never claimed again.
//! The asymmetric loss shape is worth knowing when reading the dead-letter log —
//! `enqueue` uses `ON CONFLICT (message_id, mutation_version, kind) DO NOTHING`,
//! so a job is created once per mutation version and nothing re-creates it.

use aero_common::{
    metrics::{self, names},
    MessageId, Result,
};
use aero_storage::retry_cap;
use aero_storage::{AiJobKind, MessageSideEffectJob, MessageSideEffectKind, MessageSideEffectRepo};
use anyhow::{anyhow, Context};
use time::{Duration, OffsetDateTime};
use tracing::{debug, error, warn};

use crate::{moderation_text, service::ImService};

const SIDE_EFFECT_LEASE: Duration = Duration::seconds(30);

impl ImService {
    /// Claim and process up to `limit` durable message side effects.
    pub async fn dispatch_message_side_effect_batch(&self, limit: i64) -> Result<usize> {
        let repo = MessageSideEffectRepo::new(self.messages.pool.clone());
        let jobs = repo
            .claim_due(OffsetDateTime::now_utc(), SIDE_EFFECT_LEASE, limit)
            .await?;
        let mut completed = 0;
        for job in jobs {
            if self.finish_message_side_effect(&repo, job).await {
                completed += 1;
            }
        }
        Ok(completed)
    }

    /// Nudge and process unfinished work for one canonical message. Used by the
    /// post-commit fast path and sender-idempotency retries.
    pub async fn dispatch_message_side_effects_for(&self, message_id: MessageId) -> Result<usize> {
        let repo = MessageSideEffectRepo::new(self.messages.pool.clone());
        let now = OffsetDateTime::now_utc();
        repo.nudge_message(message_id, now, SIDE_EFFECT_LEASE)
            .await?;
        let jobs = repo
            .claim_for_message(message_id, now, SIDE_EFFECT_LEASE)
            .await?;
        let mut completed = 0;
        for job in jobs {
            if self.finish_message_side_effect(&repo, job).await {
                completed += 1;
            }
        }
        Ok(completed)
    }

    async fn finish_message_side_effect(
        &self,
        repo: &MessageSideEffectRepo,
        job: MessageSideEffectJob,
    ) -> bool {
        match self.process_message_side_effect(repo, &job).await {
            Ok(()) => {
                debug!(
                    job_id = %job.id,
                    message_id = %job.message_id,
                    kind = job.kind.as_str(),
                    attempts = job.attempts,
                    "message side effect completed"
                );
                true
            }
            Err(error) => {
                let error_text = format!("{error:#}");
                self.repark_failed_side_effect(repo, &job, &error_text, error_text.clone())
                    .await
            }
        }
    }

    /// Re-park a failed job, and shout if this failure exhausted the retry budget.
    ///
    /// Mirror of [`crate::service::outbox`]: re-parking is unconditional
    /// (`mark_failed` always re-dates, releases the lease and persists the cause),
    /// and only eligibility is bounded. `last_error` is logged exactly as
    /// persisted. The counter is a signal, not truth — see
    /// [`names::SIDE_EFFECT_JOB_DEAD_TOTAL`].
    async fn repark_failed_side_effect(
        &self,
        repo: &MessageSideEffectRepo,
        job: &MessageSideEffectJob,
        error_text: &str,
        log_error: String,
    ) -> bool {
        match repo
            .mark_failed(job.id, job.attempts, OffsetDateTime::now_utc(), error_text)
            .await
        {
            Err(mark_error) => warn!(
                ?mark_error,
                %log_error,
                job_id = %job.id,
                message_id = %job.message_id,
                kind = job.kind.as_str(),
                "message side effect failed and could not be re-parked"
            ),
            Ok(true) if retry_cap::is_terminal_attempt(job.attempts) => {
                metrics::inc_counter(names::SIDE_EFFECT_JOB_DEAD_TOTAL, 1);
                error!(
                    job_id = %job.id,
                    message_id = %job.message_id,
                    kind = job.kind.as_str(),
                    attempts = job.attempts,
                    last_error = %error_text,
                    "message side-effect job is DEAD after exhausting its retry budget; \
                     it will never be retried. Nothing re-enqueues this mutation version \
                     (ON CONFLICT DO NOTHING), so its notifications/push are lost. \
                     Diagnose with: SELECT * FROM message_side_effect_jobs WHERE \
                     completed_at IS NULL AND (dead_at IS NOT NULL OR attempts >= 12)"
                );
            }
            Ok(true) => warn!(
                %log_error,
                job_id = %job.id,
                message_id = %job.message_id,
                kind = job.kind.as_str(),
                "message side effect failed; retry scheduled"
            ),
            Ok(false) => debug!(
                %log_error,
                job_id = %job.id,
                message_id = %job.message_id,
                kind = job.kind.as_str(),
                "message side-effect failure belongs to a superseded lease"
            ),
        }
        false
    }

    async fn process_message_side_effect(
        &self,
        repo: &MessageSideEffectRepo,
        job: &MessageSideEffectJob,
    ) -> anyhow::Result<()> {
        let now = OffsetDateTime::now_utc();
        let current = self
            .messages
            .get(job.message_id)
            .await
            .context("load side-effect message")?;
        let Some(message) = current.filter(|message| {
            message.deleted_at.is_none()
                && message
                    .expires_at
                    .map_or(true, |expires_at| expires_at > now)
        }) else {
            complete_claim(repo, job, now).await?;
            return Ok(());
        };

        match job.kind {
            MessageSideEffectKind::Notifications => {
                // Notifications intentionally follow the current message if an
                // edit landed before this creation-time job ran. Membership is
                // also re-read now, never taken from the original send snapshot.
                let members = self
                    .rooms
                    .members(message.room_id)
                    .await
                    .context("resolve current notification members")?;
                self.dispatch_notifications(&message, &members, (job.id, job.attempts))
                    .await
                    .map_err(|error| anyhow!(error))?;
            }
            MessageSideEffectKind::Embed | MessageSideEffectKind::Moderate => {
                // An edit transaction appends fresh AI jobs. Older versions can
                // complete without spending on stale text.
                if message.version != job.mutation_version {
                    complete_claim(repo, job, now).await?;
                    return Ok(());
                }
                let text = moderation_text(&message.blocks);
                if text.is_empty() {
                    complete_claim(repo, job, now).await?;
                    return Ok(());
                }
                let workspace = self
                    .rooms
                    .room_workspace(message.room_id)
                    .await
                    .context("resolve side-effect workspace")?
                    .map(|workspace| workspace.to_uuid());
                let (kind, payload) = match job.kind {
                    MessageSideEffectKind::Embed => (
                        AiJobKind::Embed,
                        serde_json::json!({
                            "room_id": message.room_id.to_string(),
                            "message_version": message.version,
                        }),
                    ),
                    MessageSideEffectKind::Moderate => {
                        (AiJobKind::Moderate, serde_json::json!({"text": text}))
                    }
                    MessageSideEffectKind::Notifications => unreachable!(),
                };
                let completed = repo
                    .complete_with_ai_job(
                        job.id,
                        job.attempts,
                        kind,
                        message.id,
                        workspace,
                        payload,
                        OffsetDateTime::now_utc(),
                    )
                    .await
                    .context("atomically enqueue AI job")?;
                if !completed {
                    return Err(anyhow!("message side-effect lease was superseded"));
                }
            }
        }
        Ok(())
    }
}

async fn complete_claim(
    repo: &MessageSideEffectRepo,
    job: &MessageSideEffectJob,
    now: OffsetDateTime,
) -> anyhow::Result<()> {
    if repo
        .complete(job.id, job.attempts, now)
        .await
        .context("complete message side effect")?
    {
        Ok(())
    } else {
        Err(anyhow!("message side-effect lease was superseded"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_is_longer_than_the_short_poll_interval() {
        assert!(SIDE_EFFECT_LEASE >= Duration::seconds(10));
    }
}
