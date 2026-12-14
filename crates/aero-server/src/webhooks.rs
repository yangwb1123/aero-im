//! Incoming webhook HTTP surface and durable, HMAC-signed outgoing dispatcher.
//! Credential, request-shaping and persistence primitives live in `aero-storage`.

#[cfg(test)]
#[path = "webhooks/audit_tests.rs"]
mod audit_tests;
mod events;
mod http;
mod runtime;
use events::{event_correlation_id, event_kind};
pub use http::routes;
pub(crate) use http::{assert_webhook_url_safe, protected_json};
#[cfg(test)]
use http::{
    blocks_from_body, map_webhook_write_error, normalize_outgoing_events, normalize_webhook_label,
    IncomingBody, MAX_EVENT_KIND_CHARS, MAX_OUTGOING_EVENT_FILTERS, MAX_WEBHOOK_LABEL_CHARS,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use aero_common::metrics::{self, names};
#[cfg(test)]
use aero_common::Block;
use aero_common::{RoomEvent, RoomId};
use aero_storage::webhook::build_delivery_from_bytes;
#[cfg(test)]
use aero_storage::webhook::WebhookWriteError;
use aero_storage::{
    build_delivery, outcome_of, ConsumerEventReceiptRepo, OutgoingTarget, WebhookDelivery,
    WebhookDeliveryRepo, WebhookRepo, WebhookSender,
};
use futures::{stream, StreamExt as _};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

use crate::state::AppState;
use crate::task_shutdown::{self, NextOrCancelled};
use runtime::{DeliveryLimiter, DeliveryOutcome, DeliveryStage};

// ---------- Outgoing dispatcher ----------

/// Whether an HTTP status counts as a successful delivery (any 2xx). Pure.
#[must_use]
fn is_success(status: u16) -> bool {
    (200..300).contains(&status)
}

fn defer_deadline(now: i64, attempts: i32, not_before: Option<i64>) -> time::OffsetDateTime {
    let base = time::OffsetDateTime::from_unix_timestamp(now)
        .unwrap_or_else(|_| time::OffsetDateTime::now_utc());
    let retry_at = aero_storage::next_attempt_at(base, attempts.max(1));
    not_before
        .and_then(|timestamp| time::OffsetDateTime::from_unix_timestamp(timestamp).ok())
        .map_or(retry_at, |gate| retry_at.max(gate))
}

async fn release_claim(
    deliveries: &WebhookDeliveryRepo,
    delivery_id: aero_common::WebhookDeliveryId,
    claim_token: uuid::Uuid,
    reason: &str,
) -> bool {
    match deliveries.release_claim(delivery_id, claim_token).await {
        Ok(true) => true,
        Ok(false) => {
            warn!(
                delivery = %delivery_id,
                %claim_token,
                reason,
                "webhook delivery: release lost claim fence"
            );
            true
        }
        Err(error) => {
            warn!(
                ?error,
                delivery = %delivery_id,
                %claim_token,
                reason,
                "webhook delivery: failed to release untouched claim"
            );
            false
        }
    }
}

async fn defer_claim(
    deliveries: &WebhookDeliveryRepo,
    delivery_id: aero_common::WebhookDeliveryId,
    claim_token: uuid::Uuid,
    attempts: i32,
    now: i64,
    not_before: Option<i64>,
    reason: &str,
) -> bool {
    let deadline = defer_deadline(now, attempts, not_before);
    match deliveries
        .defer_claim(delivery_id, claim_token, deadline, reason)
        .await
    {
        Ok(true) => true,
        Ok(false) => {
            warn!(
                delivery = %delivery_id,
                %claim_token,
                reason,
                "webhook delivery: defer lost claim fence"
            );
            true
        }
        Err(error) => {
            warn!(
                ?error,
                delivery = %delivery_id,
                %claim_token,
                reason,
                "webhook delivery: failed to defer untouched claim"
            );
            false
        }
    }
}

async fn begin_attempt(
    deliveries: &WebhookDeliveryRepo,
    delivery_id: aero_common::WebhookDeliveryId,
    claim_token: uuid::Uuid,
) -> Option<i32> {
    match deliveries.begin_attempt(delivery_id, claim_token).await {
        Ok(Some(attempts)) => Some(attempts),
        Ok(None) => {
            warn!(
                delivery = %delivery_id,
                %claim_token,
                "webhook delivery: HTTP attempt suppressed after claim fence was lost"
            );
            None
        }
        Err(error) => {
            warn!(
                ?error,
                delivery = %delivery_id,
                %claim_token,
                "webhook delivery: failed to begin HTTP attempt"
            );
            None
        }
    }
}

async fn persist_delivery_result(
    deliveries: &WebhookDeliveryRepo,
    delivery_id: aero_common::WebhookDeliveryId,
    claim_token: uuid::Uuid,
    attempts: i32,
    result: &Result<aero_storage::DeliveryResponse, String>,
) {
    let stored = match result {
        Ok(response) if is_success(response.status) => {
            deliveries
                .mark_delivered(delivery_id, claim_token, i32::from(response.status))
                .await
        }
        Ok(response) => {
            deliveries
                .mark_failed_with_backoff(
                    delivery_id,
                    claim_token,
                    attempts,
                    Some(i32::from(response.status)),
                    &format!("HTTP {}", response.status),
                )
                .await
        }
        Err(error) => {
            deliveries
                .mark_failed_with_backoff(delivery_id, claim_token, attempts, None, error)
                .await
        }
    };
    match stored {
        Ok(true) => {}
        Ok(false) => warn!(
            delivery = %delivery_id,
            %claim_token,
            attempts,
            "webhook delivery: outcome dropped because claim fence was lost"
        ),
        Err(error) => {
            warn!(
            ?error,
                delivery = %delivery_id,
                %claim_token,
                attempts,
                "webhook delivery: outcome persistence failed; stale-pending recovery will retry"
            );
        }
    }
}

struct InitialDispatch<'a, S: WebhookSender + ?Sized> {
    repo: &'a WebhookRepo,
    deliveries: &'a WebhookDeliveryRepo,
    sender: &'a S,
    limiter: &'a DeliveryLimiter,
    cancel: &'a CancellationToken,
    body: &'a serde_json::Value,
    event_id: Option<&'a str>,
    room: RoomId,
    kind: &'static str,
    now: i64,
}

async fn dispatch_target<S: WebhookSender + ?Sized>(
    context: &InitialDispatch<'_, S>,
    target: OutgoingTarget,
) -> bool {
    let mut delivery = build_delivery(&target.url, &target.secret, context.body, context.now);
    if let Some(traceparent) = aero_common::telemetry::current_traceparent() {
        delivery
            .headers
            .push(("traceparent".to_owned(), traceparent));
    }
    let retry_headers = delivery.retry_headers();
    let claim = match context
        .deliveries
        .record_attempt(target.id, context.event_id, &delivery.body, &retry_headers)
        .await
    {
        Ok(Some(claim)) => claim,
        Ok(None) => {
            runtime::record_outcome(DeliveryStage::Initial, DeliveryOutcome::Deduplicated);
            return true;
        }
        Err(error) => {
            runtime::record_outcome(DeliveryStage::Initial, DeliveryOutcome::RecordError);
            warn!(
                ?error,
                room = %context.room,
                kind = context.kind,
                hook = %target.id,
                "webhook dispatch: durable claim record failed"
            );
            return false;
        }
    };
    if target.breaker.is_open_at(context.now) {
        metrics::inc_counter(names::WEBHOOK_BREAKER_OPEN_SKIPS_TOTAL, 1);
        runtime::record_outcome(DeliveryStage::Initial, DeliveryOutcome::BreakerOpen);
        return defer_claim(
            context.deliveries,
            claim.id,
            claim.claim_token,
            0,
            context.now,
            target.breaker.open_until,
            "circuit breaker open",
        )
        .await;
    }
    let Some(permit) = context
        .limiter
        .acquire(&target.url, DeliveryStage::Initial, context.cancel)
        .await
    else {
        return release_claim(
            context.deliveries,
            claim.id,
            claim.claim_token,
            "shutdown while waiting for initial delivery permit",
        )
        .await;
    };
    let Some(attempts) = begin_attempt(context.deliveries, claim.id, claim.claim_token).await
    else {
        // A successor owns the durable row (or a transient DB failure left this
        // claim pending for stale recovery). In either case this worker must not
        // POST.
        return true;
    };
    let result = permit.deliver(context.sender, &delivery).await;
    persist_delivery_result(
        context.deliveries,
        claim.id,
        claim.claim_token,
        attempts,
        &result,
    )
    .await;
    if let Err(error) = context
        .repo
        .apply_breaker_outcome(target.id, outcome_of(&result), context.now)
        .await
    {
        warn!(?error, hook = %target.id, "webhook breaker: persist failed");
    }
    true
}

async fn dispatch_event<S: WebhookSender + ?Sized>(
    repo: &WebhookRepo,
    deliveries: &WebhookDeliveryRepo,
    sender: &S,
    limiter: &DeliveryLimiter,
    cancel: &CancellationToken,
    event: &RoomEvent,
    now: i64,
) -> bool {
    if matches!(event, RoomEvent::ChannelTopicChanged { .. }) {
        return true;
    }
    let Some(room) = event.room_id() else {
        return true;
    };
    let kind = event_kind(event);
    let body = serde_json::to_value(event).unwrap_or(serde_json::Value::Null);
    let event_id = event_correlation_id(event);
    dispatch_named_event(
        repo,
        deliveries,
        sender,
        limiter,
        cancel,
        room,
        kind,
        &body,
        event_id.as_deref(),
        now,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_named_event<S: WebhookSender + ?Sized>(
    repo: &WebhookRepo,
    deliveries: &WebhookDeliveryRepo,
    sender: &S,
    limiter: &DeliveryLimiter,
    cancel: &CancellationToken,
    room: RoomId,
    kind: &'static str,
    body: &serde_json::Value,
    event_id: Option<&str>,
    now: i64,
) -> bool {
    let targets = tokio::select! {
        biased;
        () = cancel.cancelled() => return false,
        targets = repo.list_outgoing_for_room_event(room, kind) => targets,
    };
    let targets = match targets {
        Ok(targets) => targets,
        Err(error) => {
            warn!(?error, %room, kind, "webhook dispatch: target lookup failed");
            return false;
        }
    };
    let grouped = targets
        .into_iter()
        .map(|target| (target.url.clone(), target))
        .collect();
    let context = InitialDispatch {
        repo,
        deliveries,
        sender,
        limiter,
        cancel,
        body,
        event_id,
        room,
        kind,
        now,
    };
    let complete = AtomicBool::new(true);
    runtime::for_each_endpoint_bounded(limiter, grouped, |target| {
        let context = &context;
        let complete = &complete;
        async move {
            if !dispatch_target(context, target).await {
                complete.store(false, Ordering::Release);
            }
        }
    })
    .await;
    complete.load(Ordering::Acquire)
}

struct PreparedRetry {
    delivery: WebhookDelivery,
    target: OutgoingTarget,
}

async fn repark_unattempted(
    deliveries: &WebhookDeliveryRepo,
    delivery: &WebhookDelivery,
    now: i64,
    not_before: Option<i64>,
    reason: &str,
) {
    let _ = defer_claim(
        deliveries,
        delivery.id,
        delivery.claim_token,
        delivery.attempts,
        now,
        not_before,
        reason,
    )
    .await;
}

async fn prepare_redelivery(
    repo: &WebhookRepo,
    deliveries: &WebhookDeliveryRepo,
    delivery: WebhookDelivery,
    now: i64,
    cancel: &CancellationToken,
) -> Option<PreparedRetry> {
    if delivery.request_body.is_none() {
        runtime::record_outcome(DeliveryStage::Retry, DeliveryOutcome::RecordError);
        match deliveries
            .mark_dead(
                delivery.id,
                delivery.claim_token,
                None,
                "immutable request body is unavailable",
            )
            .await
        {
            Ok(true) => {}
            Ok(false) => warn!(
                delivery = %delivery.id,
                claim_token = %delivery.claim_token,
                "webhook retry: missing-body DLQ settlement lost claim fence"
            ),
            Err(error) => warn!(
                ?error,
                delivery = %delivery.id,
                "webhook retry: failed to park delivery without request body"
            ),
        }
        return None;
    }
    let target = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            runtime::record_outcome(DeliveryStage::Retry, DeliveryOutcome::Cancelled);
            let _ = release_claim(
                deliveries,
                delivery.id,
                delivery.claim_token,
                "shutdown before target lookup",
            )
            .await;
            return None;
        }
        target = repo.outgoing_target(delivery.webhook_id) => target,
    };
    let target = match target {
        Ok(Some(target)) => target,
        Ok(None) => {
            runtime::record_outcome(DeliveryStage::Retry, DeliveryOutcome::TargetUnavailable);
            // Revocation is terminal: repeatedly deferring this claimed row
            // would manufacture a permanent failed↔pending zombie because no
            // supported path makes the hook active again. A concurrent hard
            // delete cascades the delivery, in which case the token-fenced
            // update simply observes zero rows.
            match deliveries
                .mark_dead(
                    delivery.id,
                    delivery.claim_token,
                    None,
                    "hook revoked or deleted",
                )
                .await
            {
                Ok(true) => {}
                Ok(false) => warn!(
                    delivery = %delivery.id,
                    claim_token = %delivery.claim_token,
                    "webhook retry: terminal target settlement lost claim fence"
                ),
                Err(error) => warn!(
                    ?error,
                    delivery = %delivery.id,
                    "webhook retry: failed to park revoked target"
                ),
            }
            return None;
        }
        Err(error) => {
            runtime::record_outcome(DeliveryStage::Retry, DeliveryOutcome::TargetUnavailable);
            warn!(?error, hook = %delivery.webhook_id, "webhook retry: target lookup failed");
            repark_unattempted(deliveries, &delivery, now, None, "target lookup failed").await;
            return None;
        }
    };
    if target.breaker.is_open_at(now) {
        metrics::inc_counter(names::WEBHOOK_BREAKER_OPEN_SKIPS_TOTAL, 1);
        runtime::record_outcome(DeliveryStage::Retry, DeliveryOutcome::BreakerOpen);
        repark_unattempted(
            deliveries,
            &delivery,
            now,
            target.breaker.open_until,
            "circuit breaker open",
        )
        .await;
        return None;
    }
    Some(PreparedRetry { delivery, target })
}

fn rebuild_retry_delivery(prepared: &PreparedRetry, now: i64) -> Option<aero_storage::Delivery> {
    let body = prepared.delivery.request_body.as_deref()?;
    Some(build_delivery_from_bytes(
        &prepared.target.url,
        &prepared.target.secret,
        body,
        &prepared.delivery.request_headers,
        now,
    ))
}

async fn redeliver_prepared<S: WebhookSender + ?Sized>(
    repo: &WebhookRepo,
    deliveries: &WebhookDeliveryRepo,
    sender: &S,
    limiter: &DeliveryLimiter,
    cancel: &CancellationToken,
    prepared: PreparedRetry,
    now: i64,
) {
    let Some(built) = rebuild_retry_delivery(&prepared, now) else {
        match deliveries
            .mark_dead(
                prepared.delivery.id,
                prepared.delivery.claim_token,
                None,
                "immutable request body unavailable",
            )
            .await
        {
            Ok(true) => {}
            Ok(false) => warn!(
                delivery = %prepared.delivery.id,
                claim_token = %prepared.delivery.claim_token,
                "webhook retry: corrupt-row DLQ settlement lost claim fence"
            ),
            Err(error) => warn!(
                ?error,
                delivery = %prepared.delivery.id,
                "webhook retry: failed to park corrupt row"
            ),
        }
        return;
    };
    let Some(permit) = limiter
        .acquire(&prepared.target.url, DeliveryStage::Retry, cancel)
        .await
    else {
        let _ = release_claim(
            deliveries,
            prepared.delivery.id,
            prepared.delivery.claim_token,
            "shutdown while waiting for delivery permit",
        )
        .await;
        return;
    };
    let Some(attempts) = begin_attempt(
        deliveries,
        prepared.delivery.id,
        prepared.delivery.claim_token,
    )
    .await
    else {
        return;
    };
    let result = permit.deliver(sender, &built).await;
    persist_delivery_result(
        deliveries,
        prepared.delivery.id,
        prepared.delivery.claim_token,
        attempts,
        &result,
    )
    .await;
    if let Err(error) = repo
        .apply_breaker_outcome(prepared.target.id, outcome_of(&result), now)
        .await
    {
        warn!(
            ?error,
            hook = %prepared.target.id,
            "webhook breaker: persist failed"
        );
    }
}

async fn process_retry_batch<S: WebhookSender + ?Sized>(
    repo: &WebhookRepo,
    deliveries: &WebhookDeliveryRepo,
    sender: &S,
    limiter: &DeliveryLimiter,
    cancel: &CancellationToken,
    due: Vec<WebhookDelivery>,
    now: i64,
) {
    let prepared: Vec<_> = stream::iter(due)
        .map(|delivery| prepare_redelivery(repo, deliveries, delivery, now, cancel))
        .buffer_unordered(limiter.global_limit())
        .filter_map(|prepared| async move { prepared })
        .collect()
        .await;
    let grouped = prepared
        .into_iter()
        .map(|prepared| (prepared.target.url.clone(), prepared))
        .collect();
    runtime::for_each_endpoint_bounded(limiter, grouped, |prepared| {
        redeliver_prepared(repo, deliveries, sender, limiter, cancel, prepared, now)
    })
    .await;
}

#[cfg(test)]
async fn settle_bus_delivery(
    subscription: Box<dyn aero_bus::Subscription + Send>,
    complete: bool,
) -> aero_bus::traits::BusResult<()> {
    if complete {
        subscription.ack().await
    } else {
        subscription.nack().await
    }
}

/// Run the durable `im.room.*` outgoing-webhook consumer.
pub async fn run_webhook_dispatcher(state: AppState) -> anyhow::Result<()> {
    run_webhook_dispatcher_until_cancelled(state, CancellationToken::new()).await
}

/// Run the outgoing-webhook listener until `cancel` is triggered, finishing and
/// acknowledging any event already received before returning.
pub async fn run_webhook_dispatcher_until_cancelled(
    state: AppState,
    cancel: CancellationToken,
) -> anyhow::Result<()> {
    use aero_bus::EventBus;
    let bus: Arc<dyn EventBus> = state.bus.clone();
    let repo = WebhookRepo::new(state.participants.pool().clone());
    let deliveries = WebhookDeliveryRepo::new(state.pg.clone());
    let receipts = ConsumerEventReceiptRepo::new(state.pg.clone());
    let sender = aero_storage::ReqwestSender::new();
    let limiter = runtime::production_limiter();
    // Durable cursor resumes after reconnect; incomplete fanout is NAKed.
    loop {
        let subscribed = task_shutdown::subscribe_or_cancelled(
            &bus,
            "im.room.*",
            Some("aero-webhooks"),
            &cancel,
        )
        .await;
        let mut stream = match subscribed {
            None => return Ok(()),
            Some(Ok(s)) => s,
            Some(Err(e)) => {
                warn!(error = %e, "webhook dispatcher subscribe failed; retrying");
                if task_shutdown::delay_or_cancelled(std::time::Duration::from_secs(1), &cancel)
                    .await
                {
                    return Ok(());
                }
                continue;
            }
        };
        info!("webhook dispatcher started");
        loop {
            let sub = match task_shutdown::next_or_cancelled(&mut stream, &cancel).await {
                NextOrCancelled::Item(sub) => sub,
                NextOrCancelled::Ended => break,
                NextOrCancelled::Cancelled => return Ok(()),
            };
            let event = serde_json::from_slice::<RoomEvent>(sub.payload());
            let handler_repo = &repo;
            let handler_deliveries = &deliveries;
            let handler_sender = &sender;
            let handler_limiter = &limiter;
            let handler_cancel = &cancel;
            let settled = crate::consumer_event_receipt::process(
                &receipts,
                "aero-webhooks",
                sub,
                || async move {
                    // Only new messages are dispatched today.
                    if let Ok(event @ RoomEvent::Message(_)) = event {
                        let now = time::OffsetDateTime::now_utc().unix_timestamp();
                        if !dispatch_event(
                            handler_repo,
                            handler_deliveries,
                            handler_sender,
                            handler_limiter,
                            handler_cancel,
                            &event,
                            now,
                        )
                        .await
                        {
                            anyhow::bail!("outgoing webhook fanout incomplete");
                        }
                    }
                    Ok(())
                },
            )
            .await;
            if !settled
                && task_shutdown::delay_or_cancelled(std::time::Duration::from_secs(1), &cancel)
                    .await
            {
                return Ok(());
            }
        }
        if cancel.is_cancelled() {
            return Ok(());
        }
        warn!("webhook dispatcher subscription stream ended; resubscribing");
        if task_shutdown::delay_or_cancelled(std::time::Duration::from_secs(1), &cancel).await {
            return Ok(());
        }
    }
}

/// Poll, claim and retry due webhook deliveries with bounded concurrency.
pub async fn run_webhook_retry_loop(state: AppState, interval_secs: u64) {
    run_webhook_retry_loop_until_cancelled(state, interval_secs, CancellationToken::new()).await;
}

/// Retry failed outgoing-webhook deliveries until `cancel` is triggered.
pub async fn run_webhook_retry_loop_until_cancelled(
    state: AppState,
    interval_secs: u64,
    cancel: CancellationToken,
) {
    let repo = WebhookRepo::new(state.participants.pool().clone());
    let deliveries = WebhookDeliveryRepo::new(state.pg.clone());
    let sender = aero_storage::ReqwestSender::new();
    let limiter = runtime::production_limiter();
    let period = std::time::Duration::from_secs(interval_secs.max(1));
    info!(interval_secs, "webhook retry loop started");
    loop {
        if task_shutdown::delay_or_cancelled(period, &cancel).await {
            return;
        }
        let now = time::OffsetDateTime::now_utc();
        let due = match deliveries.claim_due(now, 50).await {
            Ok(d) => d,
            Err(e) => {
                warn!(error = ?e, "webhook retry: claim_due failed");
                continue;
            }
        };
        if due.is_empty() {
            continue;
        }
        let stamp = now.unix_timestamp();
        process_retry_batch(&repo, &deliveries, &sender, &limiter, &cancel, due, stamp).await;
        if cancel.is_cancelled() {
            return;
        }
    }
}

#[cfg(test)]
#[path = "webhooks/tests.rs"]
mod tests;
