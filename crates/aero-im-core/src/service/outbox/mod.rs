//! Durable room-event relay.
//!
//! Message creation stores an unstamped [`RoomEvent`](aero_common::RoomEvent)
//! beside the message in PostgreSQL. These methods claim committed rows, assign
//! one stable per-subject sequence, and publish with the row's stable event id as
//! the NATS de-duplication key.

use aero_common::{
    metrics::{self, names},
    Error, Message, MessageEnvelope, Result, RoomEvent,
};
use aero_storage::retry_cap;
use aero_storage::{event_outbox::EventOutboxKind, EventOutboxRepo, EventOutboxRow};
use anyhow::{anyhow, Context};
use time::{Duration, OffsetDateTime};
use tracing::{debug, error, warn};

use crate::service::ImService;

const OUTBOX_LEASE: Duration = Duration::seconds(30);

impl ImService {
    /// Claim and relay up to `limit` due message events.
    ///
    /// Publication failures are durably re-parked with exponential backoff and
    /// therefore do not fail the whole batch. A claim-query failure is returned
    /// so the supervising loop can surface database outages.
    pub async fn dispatch_event_outbox_batch(&self, limit: i64) -> Result<usize> {
        let repo = EventOutboxRepo::new(self.messages.pool.clone());
        let rows = repo
            .claim_due(OffsetDateTime::now_utc(), OUTBOX_LEASE, limit)
            .await
            .map_err(Error::from)?;
        let mut published = 0;
        for row in rows {
            if self.finish_claimed_outbox(&repo, row).await {
                published += 1;
            }
        }
        Ok(published)
    }

    /// Relay one known row immediately after its enclosing business transaction
    /// commits. Returning `false` is harmless: the background batch relay owns the
    /// durable retry path.
    pub async fn dispatch_event_outbox_id(&self, id: uuid::Uuid) -> Result<bool> {
        let repo = EventOutboxRepo::new(self.messages.pool.clone());
        let Some(row) = repo
            .claim_by_id(id, OffsetDateTime::now_utc(), OUTBOX_LEASE)
            .await
            .map_err(Error::from)?
        else {
            return Ok(false);
        };
        Ok(self.finish_claimed_outbox(&repo, row).await)
    }

    async fn finish_claimed_outbox(&self, repo: &EventOutboxRepo, row: EventOutboxRow) -> bool {
        let id = row.id;
        let event_id = row.event_id;
        let message_id = row.message_id;
        let attempts = row.attempts;
        match self.publish_claimed_outbox(repo, &row).await {
            Ok(()) => {
                debug!(%id, %event_id, %message_id, attempts, "room-event outbox event published");
                true
            }
            Err(error) => {
                // Keep the causal chain in the durable retry record. `Error`
                // often carries a useful transport cause beneath a stable
                // context (for example `nats: injected failure`); storing only
                // `Display` on the outer context makes retry diagnostics and
                // acceptance assertions indistinguishable from an unknown
                // failure.
                let error_text = format!("{error:#}");
                self.repark_failed_outbox(repo, &row, &error_text, error_text.clone())
                    .await
            }
        }
    }

    /// Re-park a failed claim, and shout if this failure exhausted the retry budget.
    ///
    /// Re-parking itself is unconditional (`mark_failed` always re-dates the row,
    /// releases the lease and persists the cause) — that is what preserves
    /// at-least-once. What the cap changes is *eligibility*, so the only thing
    /// added here is the signal: once `attempts` reaches
    /// [`aero_storage::retry_cap::MAX_ATTEMPTS`], `mark_failed` has also written the
    /// terminal marker, and the row will never be claimed again.
    ///
    /// `last_error` is logged exactly as it was persisted, so the log line and the
    /// row cannot disagree. The counter is a *signal*, not the source of truth —
    /// it is in-process (resets on restart), it never sees a row whose budget went
    /// to abandoned leases or client-retry storms, and an operator re-arm followed
    /// by a re-death counts twice. Ground truth is the terminal predicate:
    ///
    /// ```sql
    /// SELECT * FROM event_outbox
    ///  WHERE published_at IS NULL AND (dead_at IS NOT NULL OR attempts >= 12);
    /// ```
    #[allow(clippy::too_many_arguments)]
    async fn repark_failed_outbox(
        &self,
        repo: &EventOutboxRepo,
        row: &EventOutboxRow,
        error_text: &str,
        log_error: String,
    ) -> bool {
        let now = OffsetDateTime::now_utc();
        match repo
            .mark_failed(row.id, row.attempts, now, error_text)
            .await
        {
            Err(mark_error) => warn!(
                error = ?mark_error,
                publish_error = %log_error,
                outbox_id = %row.id,
                event_id = %row.event_id,
                message_id = %row.message_id,
                attempts = row.attempts,
                "message outbox publish failed and claim could not be re-parked"
            ),
            Ok(true) if retry_cap::is_terminal_attempt(row.attempts) => {
                metrics::inc_counter(names::EVENT_OUTBOX_DEAD_TOTAL, 1);
                error!(
                    outbox_id = %row.id,
                    event_id = %row.event_id,
                    message_id = %row.message_id,
                    subject = %row.subject,
                    kind = row.event_kind.as_str(),
                    attempts = row.attempts,
                    last_error = %error_text,
                    "room-event outbox row is DEAD after exhausting its retry budget; \
                     it will never be claimed again. Later events in this room were \
                     blocked behind it until now. Diagnose with: SELECT * FROM \
                     event_outbox WHERE published_at IS NULL AND (dead_at IS NOT NULL \
                     OR attempts >= 12)"
                );
            }
            Ok(true) => warn!(
                error = %log_error,
                outbox_id = %row.id,
                event_id = %row.event_id,
                message_id = %row.message_id,
                attempts = row.attempts,
                "message outbox publish failed; retry scheduled"
            ),
            Ok(false) => debug!(
                error = %log_error,
                outbox_id = %row.id,
                event_id = %row.event_id,
                message_id = %row.message_id,
                attempts = row.attempts,
                "message outbox failure belongs to a superseded lease"
            ),
        }
        false
    }

    async fn publish_claimed_outbox(
        &self,
        repo: &EventOutboxRepo,
        row: &EventOutboxRow,
    ) -> anyhow::Result<()> {
        // Canvas operations use this mature room-event queue but are not message
        // aggregates. Their immutable, transaction-validated payload is already
        // canonical and must not be suppressed merely because the compatibility
        // `message_id` column contains the op id.
        let current = if row.event_kind == EventOutboxKind::CanvasOp {
            None
        } else {
            self.messages
                .get(row.message_id)
                .await
                .context("read current message before outbox publish")?
        };
        let Some(mut payload) =
            materialize_outbox_payload(row, current.as_ref(), OffsetDateTime::now_utc())
                .context("materialize current outbox payload")?
        else {
            let marked = repo
                .mark_published(row.id, row.attempts, OffsetDateTime::now_utc())
                .await
                .context("complete suppressed outbox event")?;
            if !marked {
                return Err(anyhow!("suppressed outbox event lease was superseded"));
            }
            debug!(
                outbox_id = %row.id,
                event_id = %row.event_id,
                message_id = %row.message_id,
                aggregate_version = row.aggregate_version,
                kind = row.event_kind.as_str(),
                "suppressed stale message outbox event"
            );
            return Ok(());
        };
        if row.event_kind == EventOutboxKind::Notify {
            let room_id = current
                .as_ref()
                .map(|message| message.room_id)
                .ok_or_else(|| anyhow!("notify outbox message disappeared"))?;
            let members = self
                .rooms
                .members(room_id)
                .await
                .context("revalidate notify recipients")?;
            let Some(filtered) =
                filter_notify_recipients(&payload, &members).context("filter notify recipients")?
            else {
                let marked = repo
                    .mark_published(row.id, row.attempts, OffsetDateTime::now_utc())
                    .await
                    .context("complete empty notify outbox event")?;
                if !marked {
                    return Err(anyhow!("empty notify outbox event lease was superseded"));
                }
                return Ok(());
            };
            payload = filtered;
        }

        let seq = match row.seq {
            Some(seq) => Some(seq),
            None => match self.seq.next_seq(&row.subject).await {
                Some(candidate) => Some(
                    repo.assign_seq_if_absent(row.id, candidate)
                        .await
                        .context("persist outbox event sequence")?
                        .ok_or_else(|| anyhow!("outbox row vanished before sequence assignment"))?,
                ),
                // Preserve the established fail-open sequence contract: Redis
                // unavailability may create a gap/unstamped event but never stalls
                // message delivery.
                None => None,
            },
        };

        let bytes = outbox_wire_bytes(
            &payload,
            row.event_id,
            row.aggregate_version,
            seq,
            row.traceparent.as_deref(),
        )
        .context("serialize outbox event")?;
        if let Err(error) = self
            .bus
            .publish_bytes_idempotent(&row.subject, bytes.into(), &row.event_id.to_string())
            .await
        {
            metrics::inc_counter(names::NATS_PUBLISH_ERRORS_TOTAL, 1);
            return Err(anyhow!(error).context("publish outbox event to NATS"));
        }

        let marked = repo
            .mark_published(row.id, row.attempts, OffsetDateTime::now_utc())
            .await
            .context("mark outbox event published")?;
        if !marked {
            return Err(anyhow!("published outbox row was no longer pending"));
        }
        Ok(())
    }
}

/// Rebuild a delayed event from current durable state, or suppress it when a
/// newer mutation made the original event obsolete.
fn materialize_outbox_payload(
    row: &EventOutboxRow,
    current: Option<&Message>,
    now: OffsetDateTime,
) -> serde_json::Result<Option<serde_json::Value>> {
    let current_live = current.filter(|message| {
        message.deleted_at.is_none()
            && message
                .expires_at
                .map_or(true, |expires_at| expires_at > now)
    });
    match row.event_kind {
        EventOutboxKind::Message => {
            let Some(message) = current_live else {
                return Ok(None);
            };
            let original: RoomEvent = serde_json::from_value(row.payload.clone())?;
            let client_message_id = match original {
                RoomEvent::Message(envelope) => envelope.client_message_id,
                _ => None,
            };
            serde_json::to_value(RoomEvent::Message(MessageEnvelope {
                message: message.clone(),
                delivery_ordinal: row.delivery_ordinal,
                client_message_id,
                // Current membership is resolved by the consumer. Persisting a
                // send-time snapshot could leak a delayed event to a departed
                // member after a long broker outage.
                recipients: Vec::new(),
            }))
            .map(Some)
        }
        EventOutboxKind::Edited => {
            let Some(message) = current_live else {
                return Ok(None);
            };
            let original: RoomEvent = serde_json::from_value(row.payload.clone())?;
            let original_version = match original {
                RoomEvent::Edited(message) => message.version,
                _ => return Ok(None),
            };
            if message.version > original_version {
                return Ok(None);
            }
            serde_json::to_value(RoomEvent::Edited(message.clone())).map(Some)
        }
        EventOutboxKind::Deleted | EventOutboxKind::CanvasOp => Ok(Some(row.payload.clone())),
        EventOutboxKind::Notify | EventOutboxKind::Reaction => {
            Ok(current_live.map(|_| row.payload.clone()))
        }
        EventOutboxKind::Recalled => {
            // Mirror the Edited semantics: a delayed recall event is suppressed
            // when a later mutation (delete, or any post-recall version bump)
            // already superseded it, or when the message is no longer live.
            let Some(message) = current_live else {
                return Ok(None);
            };
            let original: RoomEvent = serde_json::from_value(row.payload.clone())?;
            let original_version = match original {
                RoomEvent::Recalled(message) => message.version,
                _ => return Ok(None),
            };
            if message.version > original_version {
                return Ok(None);
            }
            serde_json::to_value(RoomEvent::Recalled(message.clone())).map(Some)
        }
    }
}

fn filter_notify_recipients(
    payload: &serde_json::Value,
    current_members: &[aero_common::ParticipantId],
) -> serde_json::Result<Option<serde_json::Value>> {
    let event: RoomEvent = serde_json::from_value(payload.clone())?;
    let RoomEvent::NotifyBatch {
        room_id,
        message_id,
        by,
        delivery_id,
        mut recipients,
    } = event
    else {
        return Ok(None);
    };
    let members = current_members
        .iter()
        .copied()
        .collect::<std::collections::HashSet<_>>();
    recipients.retain(|target| members.contains(&target.participant));
    if recipients.is_empty() {
        return Ok(None);
    }
    serde_json::to_value(RoomEvent::NotifyBatch {
        room_id,
        message_id,
        by,
        delivery_id,
        recipients,
    })
    .map(Some)
}

fn outbox_wire_bytes(
    payload: &serde_json::Value,
    event_id: uuid::Uuid,
    aggregate_version: i64,
    seq: Option<u64>,
    traceparent: Option<&str>,
) -> serde_json::Result<Vec<u8>> {
    let mut value = payload.clone();
    if let serde_json::Value::Object(object) = &mut value {
        object.insert(
            "event_id".into(),
            serde_json::Value::String(event_id.to_string()),
        );
        object.insert(
            "aggregate_version".into(),
            serde_json::Value::Number(aggregate_version.into()),
        );
    }
    aero_bus::stamp_seq(&mut value, seq);
    aero_bus::stamp_traceparent(&mut value, traceparent);
    serde_json::to_vec(&value)
}

#[cfg(test)]
mod tests;
