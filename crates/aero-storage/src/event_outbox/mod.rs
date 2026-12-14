//! Transactional producer outbox for durable room events.
//!
//! Message creation writes the business row and one outbox row in the same
//! `PostgreSQL` transaction (see [`crate::MessageRepo::insert_outboxed`]);
//! collaborative canvas operations reuse the queue with their immutable op UUID
//! as the compatibility aggregate id. Relay workers claim committed rows with a
//! renewable lease, stamp a per-subject sequence exactly once, then publish
//! using the stable [`EventOutboxRow::event_id`] as the NATS message-id.
//!
//! # Bounded retry
//!
//! A publish failure re-parks the row unconditionally (`available_at`,
//! `claimed_at = NULL`, `last_error`), so the at-least-once contract is unchanged.
//! What is bounded is *eligibility*: after [`crate::retry_cap::MAX_ATTEMPTS`] lease
//! claims a row is dead and is never claimed again.
//!
//! > dead ⟺ `published_at IS NULL AND (dead_at IS NOT NULL OR attempts >= MAX_ATTEMPTS)`
//!
//! `dead_at` is written only by [`EventOutboxRepo::mark_failed`] (in the same
//! statement that re-parks, mirroring `AiJobRepo::fail`); `attempts` is a
//! lease-claim counter, so the disjunct is the liveness backstop for rows whose
//! budget went to abandoned leases rather than publish failures.
//!
//! The cap is inlined as a SQL **literal** below, not bound, so the partial indexes
//! in `migrations/0250` stay usable (`PostgreSQL` cannot prove `attempts < $n`
//! implies a partial-index predicate and loses them under a generic plan). The
//! single source of truth is [`crate::retry_cap::MAX_ATTEMPTS`].

use aero_common::{CallEvent, MessageId, RoomEvent, RoomId};

use crate::retry_cap;
use sqlx::{PgPool, Postgres, Transaction};
use time::{Duration, OffsetDateTime};
use uuid::Uuid;

const MAX_CLAIM: i64 = 500;
const MAX_LEASE_SECONDS: i64 = 86_400;
const BASE_BACKOFF_SECONDS: i64 = 1;
const MAX_BACKOFF_SECONDS: i64 = 300;
const MAX_ERROR_CHARS: usize = 2_048;

const COLUMNS: &str = "id, event_id, message_id, event_kind, aggregate_version, delivery_ordinal, \
                       subject, payload, traceparent, seq, attempts, available_at, claimed_at, \
                       published_at, last_error, created_at";

/// Durable room-event type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventOutboxKind {
    Message,
    Edited,
    Deleted,
    Notify,
    Reaction,
    CanvasOp,
    Recalled,
    CallControl,
}

impl EventOutboxKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Message => "message",
            Self::Edited => "edited",
            Self::Deleted => "deleted",
            Self::Notify => "notify",
            Self::Reaction => "reaction",
            Self::CanvasOp => "canvas_op",
            Self::Recalled => "recalled",
            Self::CallControl => "call_control",
        }
    }
}

impl TryFrom<&str> for EventOutboxKind {
    type Error = sqlx::Error;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        match value {
            "message" => Ok(Self::Message),
            "edited" => Ok(Self::Edited),
            "deleted" => Ok(Self::Deleted),
            "notify" => Ok(Self::Notify),
            "reaction" => Ok(Self::Reaction),
            "canvas_op" => Ok(Self::CanvasOp),
            "recalled" => Ok(Self::Recalled),
            "call_control" => Ok(Self::CallControl),
            other => Err(sqlx::Error::Decode(
                format!("unknown event_outbox event_kind {other:?}").into(),
            )),
        }
    }
}

/// One durable event waiting for (or recording) publication to NATS.
#[derive(Debug, Clone)]
pub struct EventOutboxRow {
    /// Queue-record identifier used by claim/complete operations.
    pub id: Uuid,
    /// Stable event identifier, suitable for the NATS `Nats-Msg-Id` header.
    pub event_id: Uuid,
    /// Aggregate identity. Message events store their message UUID; a canvas-op
    /// event stores its immutable operation UUID.
    pub message_id: MessageId,
    /// Mutation represented by this row.
    pub event_kind: EventOutboxKind,
    /// Strictly increasing version within this aggregate.
    pub aggregate_version: i64,
    /// Durable creation order within the room. Creation events are published in
    /// this order so delivery ACKs represent a cumulative prefix even when
    /// time-sortable message ids race across writers.
    pub delivery_ordinal: Option<i64>,
    pub subject: String,
    /// Unstamped serialized `RoomEvent`; `seq` and `traceparent` are separate
    /// columns and are applied only by the relay.
    pub payload: serde_json::Value,
    pub traceparent: Option<String>,
    /// Per-subject sequence assigned once by the relay and reused on retries.
    pub seq: Option<u64>,
    /// Number of successful lease claims, including the current claim.
    pub attempts: i32,
    pub available_at: OffsetDateTime,
    pub claimed_at: Option<OffsetDateTime>,
    pub published_at: Option<OffsetDateTime>,
    pub last_error: Option<String>,
    pub created_at: OffsetDateTime,
}

#[derive(Debug, sqlx::FromRow)]
struct DbRow {
    id: Uuid,
    event_id: Uuid,
    message_id: Uuid,
    event_kind: String,
    aggregate_version: i64,
    delivery_ordinal: Option<i64>,
    subject: String,
    payload: serde_json::Value,
    traceparent: Option<String>,
    seq: Option<i64>,
    attempts: i32,
    available_at: OffsetDateTime,
    claimed_at: Option<OffsetDateTime>,
    published_at: Option<OffsetDateTime>,
    last_error: Option<String>,
    created_at: OffsetDateTime,
}

impl TryFrom<DbRow> for EventOutboxRow {
    type Error = sqlx::Error;

    fn try_from(row: DbRow) -> Result<Self, Self::Error> {
        let seq = row
            .seq
            .map(u64::try_from)
            .transpose()
            .map_err(|error| sqlx::Error::Decode(Box::new(error)))?;
        Ok(Self {
            id: row.id,
            event_id: row.event_id,
            message_id: MessageId::from_uuid(row.message_id),
            event_kind: EventOutboxKind::try_from(row.event_kind.as_str())?,
            aggregate_version: row.aggregate_version,
            delivery_ordinal: row.delivery_ordinal,
            subject: row.subject,
            payload: row.payload,
            traceparent: row.traceparent,
            seq,
            attempts: row.attempts,
            available_at: row.available_at,
            claimed_at: row.claimed_at,
            published_at: row.published_at,
            last_error: row.last_error,
            created_at: row.created_at,
        })
    }
}

/// Transaction-scoped insert data built by the message repository.
pub(crate) struct NewEventOutbox {
    pub message_id: MessageId,
    pub event_kind: EventOutboxKind,
    pub subject: String,
    pub payload: serde_json::Value,
    pub traceparent: Option<String>,
}

/// PostgreSQL-backed outbox queue.
#[derive(Clone)]
pub struct EventOutboxRepo {
    pool: PgPool,
}

impl EventOutboxRepo {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Insert an event on the caller's transaction and return its queue id.
    ///
    /// This is crate-private so business callers cannot accidentally break the
    /// message + outbox atomicity contract by enqueuing after commit.
    pub(crate) async fn insert_in_tx(
        tx: &mut Transaction<'_, Postgres>,
        new: NewEventOutbox,
    ) -> Result<Uuid, sqlx::Error> {
        Self::insert_idempotent_in_tx(tx, new, Uuid::new_v4()).await
    }

    /// Append an event with a caller-stable event id.
    ///
    /// The caller must hold the relevant aggregate serialization lock (or be
    /// creating that aggregate) for the transaction. That makes `MAX + 1` a
    /// safe, gap-free aggregate-version allocator. Reusing `event_id` returns
    /// the original row and does not append another aggregate version.
    pub(crate) async fn insert_idempotent_in_tx(
        tx: &mut Transaction<'_, Postgres>,
        new: NewEventOutbox,
        event_id: Uuid,
    ) -> Result<Uuid, sqlx::Error> {
        let id = Uuid::new_v4();
        let row_id = sqlx::query_scalar::<_, Uuid>(
            r"INSERT INTO event_outbox
                  (id, event_id, message_id, event_kind, aggregate_version,
                   delivery_ordinal, subject, payload, traceparent)
               SELECT $1, $2, $3, $4,
                      COALESCE(MAX(aggregate_version), 0) + 1,
                      (SELECT delivery_ordinal FROM messages WHERE id = $3),
                      $5, $6, $7
                 FROM event_outbox
                WHERE message_id = $3
               ON CONFLICT (event_id) DO UPDATE
                   SET event_id = EXCLUDED.event_id
            RETURNING id",
        )
        .bind(id)
        .bind(event_id)
        .bind(new.message_id.to_uuid())
        .bind(new.event_kind.as_str())
        .bind(new.subject)
        .bind(new.payload)
        .bind(new.traceparent)
        .fetch_one(&mut **tx)
        .await?;
        Ok(row_id)
    }

    /// Serialize and append one room event on the caller's message transaction.
    pub(crate) async fn insert_room_event_in_tx(
        tx: &mut Transaction<'_, Postgres>,
        message_id: MessageId,
        room_id: RoomId,
        event_kind: EventOutboxKind,
        event: &RoomEvent,
        traceparent: Option<String>,
        event_id: Option<Uuid>,
    ) -> Result<Uuid, sqlx::Error> {
        let payload =
            serde_json::to_value(event).map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
        let new = NewEventOutbox {
            message_id,
            event_kind,
            subject: format!("im.room.{room_id}"),
            payload,
            traceparent,
        };
        match event_id {
            Some(event_id) => Self::insert_idempotent_in_tx(tx, new, event_id).await,
            None => Self::insert_in_tx(tx, new).await,
        }
    }

    /// The group aggregate holds the durable version counter under its call
    /// row lock. Its namespace is independent of message delivery ordinals.
    pub(crate) async fn insert_call_control_in_tx(
        tx: &mut Transaction<'_, Postgres>,
        aggregate: Uuid,
        version: i64,
        room: RoomId,
        event: CallEvent,
    ) -> Result<(), sqlx::Error> {
        let payload = serde_json::to_value(RoomEvent::Call(event))
            .map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
        sqlx::query(
            "INSERT INTO event_outbox (id, event_id, message_id, aggregate_version, event_kind, subject, payload)
             VALUES ($1, $2, $3, $4, 'call_control', $5, $6)",
        )
        .bind(Uuid::new_v4())
        .bind(Uuid::new_v4())
        .bind(aggregate)
        .bind(version)
        .bind(format!("im.room.{room}"))
        .bind(payload)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    /// Return the retained outbox row for a canonical message, regardless of
    /// whether it has already been published.
    pub async fn for_message(
        &self,
        message_id: MessageId,
    ) -> Result<Option<EventOutboxRow>, sqlx::Error> {
        let sql = format!(
            "SELECT {COLUMNS}
               FROM event_outbox
              WHERE message_id = $1
              ORDER BY aggregate_version
              LIMIT 1"
        );
        let row = sqlx::query_as::<_, DbRow>(&sql)
            .bind(message_id.to_uuid())
            .fetch_optional(&self.pool)
            .await?;
        row.map(TryInto::try_into).transpose()
    }

    /// Return the not-yet-published outbox row for a canonical message.
    pub async fn pending_for_message(
        &self,
        message_id: MessageId,
    ) -> Result<Option<EventOutboxRow>, sqlx::Error> {
        let sql = format!(
            "SELECT {COLUMNS}
               FROM event_outbox
              WHERE message_id = $1 AND published_at IS NULL
              ORDER BY aggregate_version
              LIMIT 1"
        );
        let row = sqlx::query_as::<_, DbRow>(&sql)
            .bind(message_id.to_uuid())
            .fetch_optional(&self.pool)
            .await?;
        row.map(TryInto::try_into).transpose()
    }

    /// Claim up to `limit` due rows.
    ///
    /// A claim increments `attempts` and owns the row until `lease` expires.
    /// Crashed workers therefore leave no permanent `processing` state:
    /// another relay can reclaim the row after the lease. `SKIP LOCKED` keeps
    /// concurrent relays from waiting on or returning the same row.
    pub async fn claim_due(
        &self,
        now: OffsetDateTime,
        lease: Duration,
        limit: i64,
    ) -> Result<Vec<EventOutboxRow>, sqlx::Error> {
        let stale_before = lease_stale_before(now, lease);
        let limit = limit.clamp(1, MAX_CLAIM);
        let rows = sqlx::query_as::<_, DbRow>(&Self::claim_due_sql())
            .bind(now)
            .bind(stale_before)
            .bind(limit)
            .fetch_all(&self.pool)
            .await?;
        rows.into_iter().map(TryInto::try_into).collect()
    }

    /// Claim one known row for the post-commit fast path.
    ///
    /// Returns `None` when the row is not due, its live lease belongs to
    /// another worker, it was already published, or it does not exist.
    pub async fn claim_by_id(
        &self,
        id: Uuid,
        now: OffsetDateTime,
        lease: Duration,
    ) -> Result<Option<EventOutboxRow>, sqlx::Error> {
        let stale_before = lease_stale_before(now, lease);
        let sql = Self::claim_by_id_sql();
        let row = sqlx::query_as::<_, DbRow>(&sql)
            .bind(id)
            .bind(now)
            .bind(stale_before)
            .fetch_optional(&self.pool)
            .await?;
        row.map(TryInto::try_into).transpose()
    }

    /// Highest appended aggregate version for one message.
    pub async fn latest_aggregate_version(
        &self,
        message_id: MessageId,
    ) -> Result<Option<i64>, sqlx::Error> {
        sqlx::query_scalar("SELECT MAX(aggregate_version) FROM event_outbox WHERE message_id = $1")
            .bind(message_id.to_uuid())
            .fetch_one(&self.pool)
            .await
    }

    /// The exact `claim_due` statement.
    ///
    /// A function rather than a `const` because the cap is interpolated as a SQL
    /// literal (see [`crate::retry_cap::MAX_ATTEMPTS_SQL`]), which keeps the partial
    /// indexes in `migrations/0250` usable. Exposed so the plan-shape test can
    /// `EXPLAIN` the *shipped* statement instead of a hand-copied duplicate.
    pub(crate) fn claim_due_sql() -> String {
        format!(
            r"WITH claimable AS (
                  SELECT candidate.id AS claimed_id
                    FROM event_outbox AS candidate
                   WHERE candidate.published_at IS NULL
                     AND candidate.available_at <= $1
                     AND (candidate.claimed_at IS NULL OR candidate.claimed_at <= $2)
                     AND {CAP}
                     AND NOT EXISTS (
                           SELECT 1
                             FROM event_outbox AS earlier
                            WHERE earlier.message_id = candidate.message_id
                              AND earlier.aggregate_version < candidate.aggregate_version
                              AND earlier.published_at IS NULL
                              AND {CAP}
                     )
                     AND (
                           candidate.event_kind <> 'message'
                           OR candidate.delivery_ordinal IS NULL
                           OR NOT EXISTS (
                               SELECT 1
                                 FROM event_outbox AS earlier_message
                                WHERE earlier_message.subject = candidate.subject
                                  AND earlier_message.event_kind = 'message'
                                  AND earlier_message.delivery_ordinal <
                                      candidate.delivery_ordinal
                                  AND earlier_message.published_at IS NULL
                                  AND {CAP}
                           )
                     )
                   ORDER BY candidate.available_at ASC,
                            candidate.created_at ASC,
                            candidate.id ASC
                   FOR UPDATE SKIP LOCKED
                   LIMIT $3
              )
              UPDATE event_outbox AS outbox
                SET claimed_at = $1,
                     attempts = outbox.attempts + 1
                FROM claimable
               WHERE outbox.id = claimable.claimed_id
           RETURNING {COLUMNS}",
            CAP = crate::retry_cap::cap_claimable(),
        )
    }

    /// The exact `claim_by_id` statement. Same bounds as [`Self::claim_due_sql`];
    /// only the row selector and the bind numbering differ.
    pub(crate) fn claim_by_id_sql() -> String {
        format!(
            r"WITH claimable AS (
                  SELECT candidate.id AS claimed_id
                    FROM event_outbox AS candidate
                   WHERE candidate.id = $1
                     AND candidate.published_at IS NULL
                     AND candidate.available_at <= $2
                     AND (candidate.claimed_at IS NULL OR candidate.claimed_at <= $3)
                     AND {CAP}
                     AND NOT EXISTS (
                           SELECT 1
                             FROM event_outbox AS earlier
                            WHERE earlier.message_id = candidate.message_id
                              AND earlier.aggregate_version < candidate.aggregate_version
                              AND earlier.published_at IS NULL
                              AND {CAP}
                     )
                     AND (
                           candidate.event_kind <> 'message'
                           OR candidate.delivery_ordinal IS NULL
                           OR NOT EXISTS (
                               SELECT 1
                                 FROM event_outbox AS earlier_message
                                WHERE earlier_message.subject = candidate.subject
                                  AND earlier_message.event_kind = 'message'
                                  AND earlier_message.delivery_ordinal <
                                      candidate.delivery_ordinal
                                  AND earlier_message.published_at IS NULL
                                  AND {CAP}
                           )
                     )
                   FOR UPDATE SKIP LOCKED
              )
              UPDATE event_outbox AS outbox
                SET claimed_at = $2,
                     attempts = outbox.attempts + 1
                FROM claimable
               WHERE outbox.id = claimable.claimed_id
           RETURNING {COLUMNS}",
            CAP = crate::retry_cap::cap_claimable(),
        )
    }

    /// Store a per-subject sequence only when the row does not already have one.
    ///
    /// Concurrent callers all receive the same persisted value. A published or
    /// missing row returns `None`.
    pub async fn assign_seq_if_absent(
        &self,
        id: Uuid,
        seq: u64,
    ) -> Result<Option<u64>, sqlx::Error> {
        let seq = i64::try_from(seq).map_err(|error| sqlx::Error::Encode(Box::new(error)))?;
        let stored = sqlx::query_scalar::<_, i64>(
            r"UPDATE event_outbox
                  SET seq = COALESCE(seq, $2)
                WHERE id = $1 AND published_at IS NULL
            RETURNING seq",
        )
        .bind(id)
        .bind(seq)
        .fetch_optional(&self.pool)
        .await?;
        stored
            .map(u64::try_from)
            .transpose()
            .map_err(|error| sqlx::Error::Decode(Box::new(error)))
    }

    /// Mark a row published. Repeating completion is a harmless no-op.
    pub async fn mark_published(
        &self,
        id: Uuid,
        attempts: i32,
        published_at: OffsetDateTime,
    ) -> Result<bool, sqlx::Error> {
        let result = sqlx::query(
            r"UPDATE event_outbox
                  SET published_at = $3,
                      claimed_at = NULL,
                      last_error = NULL
                WHERE id = $1
                  AND attempts = $2
                  AND claimed_at IS NOT NULL
                  AND published_at IS NULL",
        )
        .bind(id)
        .bind(attempts)
        .bind(published_at)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Release a failed claim and schedule it with bounded exponential backoff.
    ///
    /// `attempts` is a fencing value from the claimed row. If its lease expired
    /// and another worker reclaimed it in the meantime, this stale failure
    /// cannot release or overwrite the newer claim.
    ///
    /// **Re-parking is unconditional** — `available_at`, `claimed_at = NULL` and
    /// `last_error` are written on every non-success path, which is what preserves
    /// the at-least-once contract. What is *bounded* is eligibility: the statement
    /// also writes the terminal marker `dead_at` when this failure exhausted the
    /// budget, in the same statement, mirroring `AiJobRepo::fail`. Writing it here
    /// (rather than deriving it from `attempts` alone) is what makes terminality
    /// immune to `attempts` being a lease-claim counter: this runs exactly once per
    /// *real* publish failure.
    pub async fn mark_failed(
        &self,
        id: Uuid,
        attempts: i32,
        now: OffsetDateTime,
        error: &str,
    ) -> Result<bool, sqlx::Error> {
        let available_at = now + outbox_backoff_delay(attempts);
        let error = truncate_error(error);
        let result = sqlx::query(
            r"UPDATE event_outbox
                  SET available_at = $3,
                      claimed_at = NULL,
                      last_error = $4,
                      dead_at = CASE WHEN $2 >= $5 THEN NOW() ELSE NULL END
                WHERE id = $1
                  AND attempts = $2
                  AND claimed_at IS NOT NULL
                  AND published_at IS NULL",
        )
        .bind(id)
        .bind(attempts)
        .bind(available_at)
        .bind(error)
        // `$5` is the shared cap; `NOW()` (transaction time, i.e. this failure)
        // rather than `$3` (the re-dated `available_at`, which is up to the
        // backoff ceiling in the *future*) is what stamps the terminal marker, so
        // the operator's `COALESCE(dead_at, created_at)` sweep age is real.
        .bind(retry_cap::MAX_ATTEMPTS)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    /// Clear the terminal marker on one dead row so the relay retries it.
    ///
    /// Returns `rows_affected`, so callers can tell "no such dead row" from
    /// "re-armed". Both predicates are load-bearing:
    ///
    /// * `dead_at IS NOT NULL` makes the re-arm unambiguous. Without it, the
    ///   tempting operator SQL `WHERE id = $1 AND published_at IS NULL` matches
    ///   *every* pending row once widened, resetting healthy in-flight work.
    /// * `claimed_at IS NULL` prevents stealing a live lease. A claimed-but-
    ///   unfinished row has its budget already spent by an in-flight worker;
    ///   resetting `attempts` under it invalidates that worker's `attempts = $2`
    ///   fence, so its `mark_published` matches 0 rows and the row stays
    ///   unpublished *while the message is already on the bus*.
    ///
    /// Re-arming re-closes the room-wide `delivery_ordinal` fence until the row
    /// publishes, so fix the cause first: the blast radius is one room, and every
    /// new message row in it stalls meanwhile.
    pub async fn rearm_dead(&self, id: Uuid) -> Result<u64, sqlx::Error> {
        let result = sqlx::query(
            r"UPDATE event_outbox
                  SET dead_at = NULL,
                      attempts = 0,
                      claimed_at = NULL,
                      available_at = NOW()
                WHERE id = $1
                  AND dead_at IS NOT NULL
                  AND claimed_at IS NULL",
        )
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    /// Delete published audit rows older than `cutoff`; pending rows are never
    /// touched.
    pub async fn sweep_published_before(&self, cutoff: OffsetDateTime) -> Result<u64, sqlx::Error> {
        let result = sqlx::query(
            "DELETE FROM event_outbox WHERE published_at IS NOT NULL AND published_at < $1",
        )
        .bind(cutoff)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }

    /// Delete dead rows terminalised before `cutoff`.
    ///
    /// Mirrors `AiJobRepo::sweep_terminal_before`. Before `migrations/0250` every
    /// unpublished row was either progressing toward publication (→ swept) or
    /// actively retrying, so there was no quiescent terminal state in this table
    /// and nothing reclaimed it. Both legs of the terminal predicate are matched:
    /// a row that exhausted its budget on abandoned leases carries no `dead_at`
    /// but is still terminal, and retaining it forever would be the new leak.
    pub async fn sweep_dead_before(&self, cutoff: OffsetDateTime) -> Result<u64, sqlx::Error> {
        let result = sqlx::query(
            "DELETE FROM event_outbox
              WHERE published_at IS NULL
                AND (dead_at IS NOT NULL OR dead_at IS NULL AND attempts >= $2)
                AND COALESCE(dead_at, created_at) < $1",
        )
        .bind(cutoff)
        .bind(retry_cap::MAX_ATTEMPTS)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }
}

/// Retry delay for a claimed row. Attempt one waits one second, then doubles to
/// a five-minute ceiling.
#[must_use]
pub fn outbox_backoff_delay(attempts: i32) -> Duration {
    let shift = u32::try_from(attempts.saturating_sub(1).clamp(0, 62)).unwrap_or(0);
    let raw = BASE_BACKOFF_SECONDS.saturating_mul(1_i64.checked_shl(shift).unwrap_or(i64::MAX));
    Duration::seconds(raw.min(MAX_BACKOFF_SECONDS))
}

fn lease_stale_before(now: OffsetDateTime, lease: Duration) -> OffsetDateTime {
    let seconds = lease.whole_seconds().clamp(1, MAX_LEASE_SECONDS);
    now - Duration::seconds(seconds)
}

fn truncate_error(error: &str) -> String {
    error.chars().take(MAX_ERROR_CHARS).collect()
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod db_tests;
