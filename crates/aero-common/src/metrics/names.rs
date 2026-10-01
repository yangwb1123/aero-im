//! Metric-name constants for the key signals ROADMAP 方向四 enumerates.
//!
//! Split out of `mod.rs` for file-size governance: the registry itself and the
//! name catalogue grow independently, and the registry file sits at the repo's
//! 1200-line HARD gate.
//!
//! Using constants keeps emit sites and dashboards in lockstep (no typo'd
//! series names). Names follow Prometheus conventions: `snake_case`, the
//! `aero_` namespace prefix, a unit suffix where applicable, and `_total` for
//! counters.

// --- Message throughput ---
/// Counter: messages accepted / fanned out.
pub const MESSAGES_SENT_TOTAL: &str = "aero_messages_sent_total";
/// Counter: messages edited (successful edits only).
pub const MESSAGES_EDITED_TOTAL: &str = "aero_messages_edited_total";
/// Counter: messages soft-deleted (successful deletes only).
pub const MESSAGES_DELETED_TOTAL: &str = "aero_messages_deleted_total";
/// Counter: messages recalled (撤回, successful recalls only).
pub const MESSAGES_RECALLED_TOTAL: &str = "aero_messages_recalled_total";
/// Counter: recall attempts rejected by the author recall window
/// (409 "recall window expired"). Emitted at the preflight — the single
/// choke point shared by REST and WS — so each rejected attempt counts
/// once (the tx-fence rejection at the exact boundary race is not counted;
/// storage emits no metrics).
pub const MESSAGES_RECALL_EXPIRED_TOTAL: &str = "aero_messages_recall_expired_total";
/// Histogram: end-to-end message-mutation latency in seconds, labeled by
/// `op` (`send` / `edit` / `delete`). Answers "messages per second" and
/// surfaces hot-path regressions in the IM core.
pub const MESSAGE_PROCESSING_DURATION_SECONDS: &str = "aero_message_processing_duration_seconds";

// --- WebSocket connections (gauge, up/down) ---
/// Gauge: currently-open WebSocket connections.
pub const WS_CONNECTIONS: &str = "aero_ws_connections";

// --- AI jobs ---
/// Histogram: AI job end-to-end latency in seconds.
pub const AI_JOB_DURATION_SECONDS: &str = "aero_ai_job_duration_seconds";
/// Counter: estimated AI spend in micro-USD (integer-friendly; divide by 1e6
/// for dollars). Stored as a counter so it is monotonic and rate-able.
pub const AI_COST_MICROS_TOTAL: &str = "aero_ai_cost_micros_total";
/// Gauge: AI job queue depth (pending jobs).
pub const AI_QUEUE_DEPTH: &str = "aero_ai_queue_depth";

// --- Database connection pool ---
/// Gauge: in-use DB pool connections.
pub const DB_POOL_IN_USE: &str = "aero_db_pool_in_use";
/// Gauge: configured DB pool size (max connections).
pub const DB_POOL_SIZE: &str = "aero_db_pool_size";

// --- Event bus (NATS publish errors + consumer backlog) ---
/// Counter: NATS publish errors (fan-out failures). Non-zero under sustained
/// NATS pressure; a spike indicates cluster messaging degradation.
pub const NATS_PUBLISH_ERRORS_TOTAL: &str = "aero_nats_publish_errors_total";
/// Gauge: undelivered messages pending in a durable consumer. Sampled every
/// 30 s. A growing value means the consumer is falling behind — alerts when
/// the AI worker is throttled or the WS fan-out can't keep up.
pub const NATS_CONSUMER_PENDING_MESSAGES: &str = "aero_nats_consumer_pending_messages";
/// Counter: bus messages dropped because their payload could not be decoded by
/// any known schema. These are acked (not nacked) so a permanently-malformed
/// payload can't redeliver forever; a non-zero value flags a producer/schema
/// mismatch and should alert.
pub const BUS_POISON_DROPPED_TOTAL: &str = "aero_bus_poison_dropped_total";
/// Gauge: AI jobs in `dead` status (exhausted retries). Non-zero means
/// moderation / summarisation is silently failing; alert at threshold > 0.
pub const AI_DEAD_LETTER_QUEUE_SIZE: &str = "aero_ai_dlq_size";

// --- Audit governance outbox (B5-1 relay feedback loop) ---
/// Gauge: audit-governance outbox rows in status 0 (pending/enqueued).
pub const AUDIT_OUTBOX_PENDING: &str = "aero_audit_outbox_pending";
/// Gauge: audit-governance outbox rows in status 1 (claimed, lease held).
pub const AUDIT_OUTBOX_CLAIMED: &str = "aero_audit_outbox_claimed";
/// Gauge: audit-governance outbox rows in status 2 (delivered).
pub const AUDIT_OUTBOX_DELIVERED: &str = "aero_audit_outbox_delivered";
/// Gauge: audit-governance outbox rows in status 3 (dead, terminal).
pub const AUDIT_OUTBOX_DEAD: &str = "aero_audit_outbox_dead";
/// Gauge: age in seconds of the oldest status-0 pending row.
pub const AUDIT_OUTBOX_OLDEST_PENDING_SECS: &str = "aero_audit_outbox_oldest_pending_secs";
/// Counter: outgoing-webhook deliveries skipped because the endpoint's circuit
/// breaker was open (the endpoint has been failing). A sustained non-zero rate
/// means a chronically-down receiver — the breaker is shielding us from
/// hammering it (ROADMAP5 方向一).
pub const WEBHOOK_BREAKER_OPEN_SKIPS_TOTAL: &str = "aero_webhook_breaker_open_skips_total";
/// Gauge: outgoing webhook jobs currently waiting for a concurrency permit,
/// labeled by the bounded `stage` set (`initial` / `retry`).
pub const WEBHOOK_DELIVERY_QUEUE_DEPTH: &str = "aero_webhook_delivery_queue_depth";
/// Gauge: outgoing webhook HTTP requests currently in flight, labeled by the
/// bounded `stage` set (`initial` / `retry`).
pub const WEBHOOK_DELIVERY_IN_FLIGHT: &str = "aero_webhook_delivery_in_flight";
/// Histogram: outgoing webhook HTTP round-trip duration in seconds, labeled
/// by the bounded `stage` set (`initial` / `retry`).
pub const WEBHOOK_DELIVERY_DURATION_SECONDS: &str = "aero_webhook_delivery_duration_seconds";
/// Counter: outgoing webhook processing outcomes, labeled only by bounded
/// `stage` and `outcome` vocabularies.
pub const WEBHOOK_DELIVERY_OUTCOMES_TOTAL: &str = "aero_webhook_delivery_outcomes_total";

// --- Audit governance (B5-1 auth slice, D10) ---
/// Counter: fail-open audit-pair write failures in the auth slice, labeled by
/// the bounded `category` set ({contract, binding, database}). SQLSTATE is the
/// classification key (P0001 → binding; 23514/23503/23505 → contract;
/// 40P01/40001/55P03/other → database; the Rust contract pre-check also
/// counts contract). Emitted from the shared pair-write path in aero-storage
/// (its first metric — deliberate exception, connector design §2.8). Naming
/// note (D-N3): the literal LACKS the `aero_` namespace prefix this module's
/// doc prescribes — kept verbatim per the governing design (both B5-1
/// designs agree); flagged for the connector design review, do not silently
/// "fix".
pub const AUDIT_AUTH_WRITE_FAILURES_TOTAL: &str = "audit_auth_write_failures_total";
/// Gauge: rows in `audit_governance_failed_pairs` (the DLQ for fail-open
/// audit pairs). Non-zero means a lost pair awaiting ops replay — alert at
/// threshold > 0. Sampled every 30 s in `bin/boot/metrics_tasks.rs`.
pub const AUDIT_GOVERNANCE_FAILED_PAIRS: &str = "aero_audit_governance_failed_pairs";

// --- Live media ingest ---
/// Gauge: active WHIP ingest sessions (WebRTC streams currently being ingested).
/// Updated every 15 s alongside the DB pool gauges.
pub const LIVE_WHIP_SESSIONS: &str = "aero_live_whip_sessions";

// --- HTTP (RED metrics, labeled by route + status) ---
/// Counter: HTTP requests, labeled `route` + `status`.
pub const HTTP_REQUESTS_TOTAL: &str = "aero_http_requests_total";
/// Histogram: HTTP request duration in seconds, labeled `route` (+ `status`).
pub const HTTP_REQUEST_DURATION_SECONDS: &str = "aero_http_request_duration_seconds";

// --- Message event outbox / side-effect dead letters (retry budget spent) ---
/// Counter: `event_outbox` rows that exhausted
/// `aero_storage::retry_cap::MAX_ATTEMPTS` lease claims and are now terminal
/// (`dead_at` set). In-process, so it resets on restart. **Not the source of
/// truth**: it misses rows whose budget went to abandoned leases or client retry
/// storms (no `mark_failed` ever runs), and double-counts an operator re-arm.
/// Ground truth is the `dead_at`/`attempts` SQL predicate in the operator runbook.
pub const EVENT_OUTBOX_DEAD_TOTAL: &str = "aero_event_outbox_dead_total";
/// Counter: `message_side_effect_jobs` rows that exhausted the same shared budget
/// and are now terminal. Same caveats as [`EVENT_OUTBOX_DEAD_TOTAL`].
pub const SIDE_EFFECT_JOB_DEAD_TOTAL: &str = "aero_message_side_effect_dead_total";
