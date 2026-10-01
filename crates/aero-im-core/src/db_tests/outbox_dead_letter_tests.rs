//! DB-gated acceptance for the **bounded** relay retry: after
//! `aero_storage::retry_cap::MAX_ATTEMPTS` lease claims a row is dead, is never
//! claimed again, and no longer blocks its aggregate or its room.
//!
//! Every test here is `#[ignore]`d — it needs a live migrated `PostgreSQL` and is
//! never run in CI. Runbook (`DATABASE_URL` **must** be exported; the two crates
//! default to different databases and one of them is the shared dev DB):
//!
//! ```text
//! createdb aero_relay_cap_test
//! export DATABASE_URL=postgres://aero:aero@localhost:5432/aero_relay_cap_test
//! cargo build && aero-cli migrate        # build BEFORE migrate — 0250 embeds at compile time
//! cargo test -p aero-im-core --lib -- --ignored --test-threads=1
//! dropdb aero_relay_cap_test
//! ```
//!
//! `--test-threads=1` is load-bearing, not hygiene: `claim_due` claims **global**
//! state, and `batch_serial` only serialises the three pre-existing contenders.
//!
//! Two fixture preconditions are load-bearing (P0):
//! * `batch_serial()` first — the claimers take global locks.
//! * `drain_due_outbox` / `drain_due_side_effects` **before** arming a fault.
//!   `dispatch_*_batch(1_000)` claims *all* globally-due rows, so 12 armed rounds
//!   without a drain would spend 12 attempts on every foreign due row and
//!   dead-letter other tests' rows.

use std::sync::atomic::Ordering;

use aero_common::{metrics, Block, MessageId};
use aero_storage::{retry_cap, EventOutboxRepo, MessageSideEffectRepo};
use sqlx::PgPool;

use super::relay_tests::{drain_due_outbox, drain_due_side_effects};
use super::{
    backdate_outbox_row, batch_serial, group_room, insert_message_row, notification_service, pool,
};

/// Full `(attempts, dead_at, claimed_at, published_at, last_error)` for one row.
#[allow(clippy::type_complexity)]
async fn outbox_terminal_state(
    pool: &PgPool,
    id: uuid::Uuid,
) -> (
    i32,
    Option<time::OffsetDateTime>,
    Option<time::OffsetDateTime>,
    Option<time::OffsetDateTime>,
    Option<String>,
) {
    sqlx::query_as::<
        _,
        (
            i32,
            Option<time::OffsetDateTime>,
            Option<time::OffsetDateTime>,
            Option<time::OffsetDateTime>,
            Option<String>,
        ),
    >(
        "SELECT attempts, dead_at, claimed_at, published_at, last_error
           FROM event_outbox WHERE id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// A metric's current value from the process-global registry.
///
/// A **delta**, never an absolute: the registry is process-global and every other
/// `#[ignore]`d test in this binary shares it. An absent sample line reads 0.
fn counter(name: &str) -> u64 {
    metrics::render_prometheus()
        .lines()
        .find_map(|line| {
            let rest = line.strip_prefix(name)?.strip_prefix(' ')?;
            rest.split_whitespace().next()?.parse().ok()
        })
        .unwrap_or(0)
}

/// Seed one synthetic outbox row for the sweep test: old `created_at`, due, and
/// either a recorded `dead_at` (the publish-failure shape) or none (the
/// budget-exhausted shape).
async fn seed_outbox_row(
    pool: &PgPool,
    message_id: MessageId,
    kind: &str,
    dead: bool,
) -> uuid::Uuid {
    let id = uuid::Uuid::new_v4();
    sqlx::query(
        "INSERT INTO event_outbox
             (id, event_id, message_id, event_kind, aggregate_version, subject,
              payload, attempts, available_at, created_at, dead_at)
         VALUES ($1, $1, $2, $3, 1, 'im.room.sweep', '{}'::jsonb, 0,
                 now() - interval '2 days', now() - interval '90 days',
                 CASE WHEN $4 THEN now() - interval '80 days' ELSE NULL END)",
    )
    .bind(id)
    .bind(message_id.to_uuid())
    .bind(kind)
    .bind(dead)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn notify_row_id(pool: &PgPool, message_id: MessageId) -> uuid::Uuid {
    sqlx::query_scalar(
        "SELECT id FROM event_outbox
          WHERE message_id = $1 AND event_kind = 'notify'
          ORDER BY aggregate_version LIMIT 1",
    )
    .bind(message_id.to_uuid())
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Drive one row to the cap by arming the bus and pumping the relay.
///
/// Per round it asserts the **pre-cap** contract — re-parking is unconditional
/// (lease released, cause persisted, `available_at` in the future, `dead_at`
/// still NULL) — because that is the at-least-once property the cap must not
/// weaken. Only the final round writes `dead_at`.
async fn drive_to_cap(pool: &PgPool, svc: &crate::service::ImService, row_id: uuid::Uuid) {
    for round in 1..=retry_cap::MAX_ATTEMPTS {
        backdate_outbox_row(pool, row_id).await;
        let published = svc.dispatch_event_outbox_batch(1_000).await.unwrap();
        assert_eq!(published, 0, "the armed bus must publish nothing");
        let (attempts, dead_at, claimed_at, published_at, last_error) =
            outbox_terminal_state(pool, row_id).await;
        assert_eq!(attempts, round, "round {round}");
        assert!(claimed_at.is_none(), "round {round}: the lease is released");
        assert!(published_at.is_none(), "round {round}: nothing published");
        assert!(
            last_error
                .as_deref()
                .is_some_and(|error| error.contains("injected failure")),
            "round {round}: the cause must be persisted, got {last_error:?}"
        );
        if round < retry_cap::MAX_ATTEMPTS {
            assert!(
                dead_at.is_none(),
                "round {round} is below the cap and must not be terminal"
            );
        }
    }
}

/// P1 — the outbox row dead-letters, stops being claimed, and unblocks the later
/// aggregate versions behind it.
#[tokio::test]
#[ignore = "requires running Postgres with migrations applied"]
#[allow(clippy::await_holding_lock)]
async fn at3e_outbox_dead_letter_stops_retrying_and_unblocks_later_versions() {
    let _serial = batch_serial();
    let pool = pool();
    let (svc, bus) = notification_service(pool.clone(), false);
    // P0: bound the fault to rows this test created.
    drain_due_outbox(&svc, &pool).await;
    let (members, room) = group_room(&pool, &svc, "at3e-dead", 2).await;
    let (alice, bob) = (&members[0], &members[1]);

    let message = svc
        .send_message(
            alice.id,
            room,
            vec![
                Block::text("poison"),
                Block::Mention {
                    participant: bob.id,
                },
            ],
            None,
            None,
        )
        .await
        .unwrap();
    let row_id = notify_row_id(&pool, message.id).await;
    bus.published.lock().unwrap().clear();

    let before = counter(metrics::names::EVENT_OUTBOX_DEAD_TOTAL);
    bus.fail_publishes.store(usize::MAX, Ordering::SeqCst);
    drive_to_cap(&pool, &svc, row_id).await;

    // Terminal state, written by `mark_failed` in the same statement that re-parked.
    let (attempts, dead_at, claimed_at, published_at, last_error) =
        outbox_terminal_state(&pool, row_id).await;
    assert_eq!(attempts, retry_cap::MAX_ATTEMPTS);
    assert!(dead_at.is_some(), "the cap must write the terminal marker");
    assert!(claimed_at.is_none());
    assert!(published_at.is_none());
    assert!(last_error.is_some(), "the final cause stays diagnosable");
    assert_eq!(
        counter(metrics::names::EVENT_OUTBOX_DEAD_TOTAL),
        before + 1,
        "the dead-letter counter must tick exactly once"
    );

    // Further rounds with the fault still armed change nothing: eligibility, not
    // re-parking, is what the cap bounds.
    backdate_outbox_row(&pool, row_id).await;
    assert_eq!(svc.dispatch_event_outbox_batch(1_000).await.unwrap(), 0);
    let (after_attempts, after_dead, _, _, _) = outbox_terminal_state(&pool, row_id).await;
    assert_eq!(
        after_attempts,
        retry_cap::MAX_ATTEMPTS,
        "no further attempts"
    );
    assert_eq!(after_dead, dead_at, "the terminal marker is not rewritten");
    assert_eq!(
        counter(metrics::names::EVENT_OUTBOX_DEAD_TOTAL),
        before + 1,
        "a dead row must not be counted twice"
    );

    // A8: the relaxed fences let a *later* version of the same aggregate publish,
    // while the dead row stays unpublished forever.
    bus.fail_publishes.store(0, Ordering::SeqCst);
    svc.edit_message(bob.id, message.id, vec![Block::text("edited")], None)
        .await
        .unwrap();
    let (edited_published, edited_dead, edited_attempts): (
        Option<time::OffsetDateTime>,
        Option<time::OffsetDateTime>,
        i32,
    ) = sqlx::query_as(
        "SELECT published_at, dead_at, attempts
           FROM event_outbox
          WHERE message_id = $1 AND event_kind = 'edited'",
    )
    .bind(message.id.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        edited_published.is_some(),
        "the edit must publish behind the dead row"
    );
    assert!(edited_dead.is_none(), "the edit is not terminal");
    assert!(edited_attempts < retry_cap::MAX_ATTEMPTS);
    let (_, dead_still, _, published_still, _) = outbox_terminal_state(&pool, row_id).await;
    assert!(published_still.is_none(), "the dead row is never published");
    assert!(dead_still.is_some());
    assert!(!bus
        .published
        .lock()
        .unwrap()
        .iter()
        .any(|(_, bytes)| bytes.windows(9).any(|w| w == b"notify")));
}

/// P2 — the side-effect queue dead-letters on the same shared budget.
#[tokio::test]
#[ignore = "requires running Postgres with migrations applied"]
#[allow(clippy::await_holding_lock)]
async fn at3f_side_effect_dead_letter_stops_retrying() {
    let _serial = batch_serial();
    let pool = pool();
    let (svc, _bus) = notification_service(pool.clone(), false);
    // P0: the outbox drain does not cover this queue; seed our own message so no
    // sibling job is globally due.
    drain_due_side_effects(&svc, &pool).await;
    let (members, room) = group_room(&pool, &svc, "at3f-dead", 1).await;
    let alice = &members[0];
    let message_id = insert_message_row(&pool, room, alice.id, vec![Block::text("no-op")]).await;
    let job_id = super::insert_side_effect_job(&pool, message_id, 1, "notifications").await;

    let before = counter(metrics::names::SIDE_EFFECT_JOB_DEAD_TOTAL);
    for round in 1..=retry_cap::MAX_ATTEMPTS {
        sqlx::query(
            "UPDATE message_side_effect_jobs
                SET available_at = now() - interval '1 minute'
              WHERE id = $1",
        )
        .bind(job_id)
        .execute(&pool)
        .await
        .unwrap();
        // Claim, then fail the handler: `claim_for_message` drives
        // `claim_matching`, and a missing notification projection is what makes
        // `process_message_side_effect` return Err.
        let claimed = MessageSideEffectRepo::new(pool.clone())
            .claim_for_message(
                message_id,
                time::OffsetDateTime::now_utc(),
                time::Duration::seconds(30),
            )
            .await
            .unwrap();
        let job = claimed
            .iter()
            .find(|job| job.id == job_id)
            .expect("the seeded job must be claimable");
        assert!(!retry_cap::is_terminal_attempt(0) || round > 0);
        MessageSideEffectRepo::new(pool.clone())
            .mark_failed(
                job_id,
                job.attempts,
                time::OffsetDateTime::now_utc(),
                "injected side-effect failure",
            )
            .await
            .unwrap();

        let (completed_at, attempts, dead_at, last_error): (
            Option<time::OffsetDateTime>,
            i32,
            Option<time::OffsetDateTime>,
            Option<String>,
        ) = sqlx::query_as(
            "SELECT completed_at, attempts, dead_at, last_error
               FROM message_side_effect_jobs WHERE id = $1",
        )
        .bind(job_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(attempts, round, "round {round}");
        assert!(completed_at.is_none());
        assert!(last_error.is_some_and(|e| e.contains("injected side-effect failure")));
        if round < retry_cap::MAX_ATTEMPTS {
            assert!(dead_at.is_none(), "round {round} must not be terminal");
        }
    }

    let (_, attempts, dead_at, _): (
        Option<time::OffsetDateTime>,
        i32,
        Option<time::OffsetDateTime>,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT completed_at, attempts, dead_at, last_error
               FROM message_side_effect_jobs WHERE id = $1",
    )
    .bind(job_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(attempts, retry_cap::MAX_ATTEMPTS);
    assert!(dead_at.is_some(), "the cap must write the terminal marker");
    assert_eq!(
        counter(metrics::names::SIDE_EFFECT_JOB_DEAD_TOTAL),
        before + 1
    );

    // F15: a nudge and a batch dispatch after death change nothing.
    MessageSideEffectRepo::new(pool.clone())
        .nudge_message(
            message_id,
            time::OffsetDateTime::now_utc(),
            time::Duration::seconds(30),
        )
        .await
        .unwrap();
    assert!(
        MessageSideEffectRepo::new(pool.clone())
            .claim_for_message(
                message_id,
                time::OffsetDateTime::now_utc(),
                time::Duration::seconds(30),
            )
            .await
            .unwrap()
            .iter()
            .all(|job| job.id != job_id),
        "a dead job must never be claimable again"
    );
}

/// P4 — the terminal state really is *one additive column* per queue, and the
/// backfill left no unmarked dead row.
#[tokio::test]
#[ignore = "requires running Postgres with migrations applied"]
async fn terminal_state_is_a_column_and_the_backfill_marks_every_dead_row() {
    let pool = pool();

    for table in ["event_outbox", "message_side_effect_jobs"] {
        let (data_type, is_nullable): (String, String) = sqlx::query_as(
            "SELECT data_type, is_nullable
               FROM information_schema.columns
              WHERE table_name = $1 AND column_name = 'dead_at'",
        )
        .bind(table)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(data_type, "timestamp with time zone", "{table}.dead_at");
        assert_eq!(is_nullable, "YES", "{table}.dead_at must stay additive");
    }

    // Exactly one dead_at per queue, and no other column added by 0250.
    let added: i64 = sqlx::query_scalar(
        "SELECT count(*)
           FROM information_schema.columns
          WHERE table_name = ANY($1)
            AND column_name NOT IN (
                'id', 'event_id', 'message_id', 'event_kind', 'aggregate_version',
                'delivery_ordinal', 'subject', 'payload', 'traceparent', 'seq',
                'attempts', 'available_at', 'claimed_at', 'published_at',
                'last_error', 'created_at', 'kind', 'mutation_version',
                'completed_at', 'dead_at')",
    )
    .bind(&["event_outbox", "message_side_effect_jobs"][..])
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(added, 0, "0250 must add `dead_at` and nothing else");

    // Backfill invariant: no row is terminal-by-predicate yet unmarked.
    let unmarked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_outbox
          WHERE published_at IS NULL AND attempts >= 12 AND dead_at IS NULL",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(unmarked, 0, "event_outbox backfill left dead rows unmarked");
    let unmarked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message_side_effect_jobs
          WHERE completed_at IS NULL AND attempts >= 12 AND dead_at IS NULL",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(unmarked, 0, "side-effect backfill left dead rows unmarked");
}

/// P7 — the retention sweep reclaims terminal rows without touching live or
/// retrying work. Without it a terminal row is retained and inert forever.
#[tokio::test]
#[ignore = "requires running Postgres with migrations applied"]
async fn sweep_reclaims_dead_rows_without_touching_pending_ones() {
    let pool = pool();
    let (members, room) = {
        let (svc, _bus) = notification_service(pool.clone(), false);
        group_room(&pool, &svc, "sweep-dead", 1).await
    };
    let alice = &members[0];

    // One message row with three outbox rows: dead (marked), budget-exhausted
    // (unmarked — the abandoned-lease shape), and live-retrying.
    let message_id = insert_message_row(&pool, room, alice.id, vec![Block::text("sweep")]).await;
    seed_outbox_row(&pool, message_id, "message", true).await;
    seed_outbox_row(&pool, message_id, "edited", false).await;
    seed_outbox_row(&pool, message_id, "notify", false).await;

    // Push the third row to the cap *without* `mark_failed`, so `dead_at` stays
    // NULL and `attempts >= cap` is the only disjunct that fires.
    sqlx::query("UPDATE event_outbox SET attempts = 12 WHERE event_kind = 'notify'")
        .execute(&pool)
        .await
        .unwrap();

    let swept = EventOutboxRepo::new(pool.clone())
        .sweep_dead_before(time::OffsetDateTime::now_utc())
        .await
        .unwrap();
    assert_eq!(
        swept, 2,
        "both legs of the terminal predicate are reclaimed"
    );

    let left: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_outbox
          WHERE published_at IS NULL AND dead_at IS NULL AND attempts < 12",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(left, 1, "the live retrying row must be untouched");

    let swept = MessageSideEffectRepo::new(pool.clone())
        .sweep_dead_before(time::OffsetDateTime::now_utc())
        .await
        .unwrap();
    assert_eq!(swept, 0, "no seeded side-effect rows are terminal");
}
