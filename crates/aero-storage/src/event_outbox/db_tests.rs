//! `event_outbox` `#[ignore]`-gated database tests (`DATABASE_URL` required).
//!
//! Moved verbatim out of `event_outbox.rs`; every test here is `#[ignore]`d
//! because it needs a live migrated `PostgreSQL`, never CI.

use super::*;
use crate::message::{MessageRepo, NewMessage};
use crate::participant::NewHuman;
use crate::{ParticipantRepo, RoomRepo, WorkspaceRepo};
use aero_common::{Block, RoomKind, WorkspaceId, WorkspaceRole};

fn pool() -> PgPool {
    let url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://aero:aero_dev_pw@localhost:5432/aero".into());
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(8)
        .connect_lazy(&url)
        .expect("connect_lazy never fails for a well-formed URL")
}

async fn enroll_default(pool: &PgPool, participant: aero_common::ParticipantId) {
    WorkspaceRepo::new(pool.clone())
        .add_member(
            WorkspaceId::from_uuid(uuid::Uuid::nil()),
            participant,
            WorkspaceRole::Member,
        )
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires live Postgres with migrations applied"]
async fn lease_retry_sequence_publish_and_retention_lifecycle() {
    let pool = pool();
    let unique = Uuid::new_v4();
    let participant = ParticipantRepo::new(pool.clone())
        .create_human(NewHuman {
            email: format!("outbox-lifecycle-{unique}@example.test"),
            display_name: format!("outbox-lifecycle-{unique}"),
            password_hash: "test".into(),
        })
        .await
        .unwrap();
    enroll_default(&pool, participant.id).await;
    let room = RoomRepo::new(pool.clone())
        .create(
            RoomKind::Group,
            Some("outbox-lifecycle".into()),
            participant.id,
        )
        .await
        .unwrap();
    let inserted = MessageRepo::new(pool.clone())
        .insert_outboxed(
            NewMessage {
                room_id: room.id,
                sender_id: participant.id,
                blocks: vec![Block::text("lease-safe")],
                reply_to: None,
                metadata: serde_json::Value::Null,
                expires_at: None,
            },
            None,
            vec![participant.id],
            None,
        )
        .await
        .unwrap();
    let repo = EventOutboxRepo::new(pool.clone());
    let now = OffsetDateTime::now_utc();
    let lease = Duration::seconds(30);

    let first = repo
        .claim_by_id(inserted.outbox_id, now, lease)
        .await
        .unwrap()
        .expect("first claim");
    assert_eq!(first.attempts, 1);
    assert!(repo
        .claim_by_id(inserted.outbox_id, now + Duration::seconds(1), lease)
        .await
        .unwrap()
        .is_none());

    let reclaimed = repo
        .claim_by_id(inserted.outbox_id, now + Duration::seconds(31), lease)
        .await
        .unwrap()
        .expect("expired lease is reclaimable");
    assert_eq!(reclaimed.attempts, 2);
    assert_eq!(
        repo.assign_seq_if_absent(inserted.outbox_id, 41)
            .await
            .unwrap(),
        Some(41)
    );
    assert_eq!(
        repo.assign_seq_if_absent(inserted.outbox_id, 99)
            .await
            .unwrap(),
        Some(41)
    );

    assert!(!repo
        .mark_failed(
            inserted.outbox_id,
            first.attempts,
            now + Duration::seconds(31),
            "stale worker",
        )
        .await
        .unwrap());
    let failed_at = now + Duration::seconds(31);
    assert!(repo
        .mark_failed(
            inserted.outbox_id,
            reclaimed.attempts,
            failed_at,
            &"失".repeat(MAX_ERROR_CHARS + 10),
        )
        .await
        .unwrap());
    assert!(repo
        .claim_by_id(inserted.outbox_id, failed_at, lease)
        .await
        .unwrap()
        .is_none());

    let retry_at = failed_at + outbox_backoff_delay(reclaimed.attempts);
    let retried = repo
        .claim_by_id(inserted.outbox_id, retry_at, lease)
        .await
        .unwrap()
        .expect("backoff elapsed");
    assert_eq!(retried.id, inserted.outbox_id);
    assert_eq!(retried.attempts, 3);
    assert_eq!(retried.seq, Some(41));
    assert_eq!(
        retried
            .last_error
            .as_deref()
            .expect("failure retained")
            .chars()
            .count(),
        MAX_ERROR_CHARS
    );

    let published_at = retry_at + Duration::seconds(1);
    assert!(repo
        .mark_published(inserted.outbox_id, retried.attempts, published_at)
        .await
        .unwrap());
    assert!(repo
        .pending_for_message(inserted.message().id)
        .await
        .unwrap()
        .is_none());
    assert!(repo
        .claim_by_id(
            inserted.outbox_id,
            published_at + Duration::seconds(60),
            lease,
        )
        .await
        .unwrap()
        .is_none());
    assert!(!repo
        .mark_published(inserted.outbox_id, retried.attempts, published_at)
        .await
        .unwrap());
    assert!(
        repo.sweep_published_before(published_at + Duration::seconds(1))
            .await
            .unwrap()
            >= 1
    );
    assert!(repo
        .for_message(inserted.message().id)
        .await
        .unwrap()
        .is_none());

    sqlx::query("DELETE FROM messages WHERE room_id = $1")
        .bind(room.id.to_uuid())
        .execute(&pool)
        .await
        .ok();
    sqlx::query("DELETE FROM room_members WHERE room_id = $1")
        .bind(room.id.to_uuid())
        .execute(&pool)
        .await
        .ok();
    sqlx::query("DELETE FROM rooms WHERE id = $1")
        .bind(room.id.to_uuid())
        .execute(&pool)
        .await
        .ok();
    sqlx::query("DELETE FROM participants WHERE id = $1")
        .bind(participant.id.to_uuid())
        .execute(&pool)
        .await
        .ok();
}

#[tokio::test]
#[ignore = "requires live Postgres with migrations applied"]
async fn later_room_message_waits_for_retrying_earlier_ordinal() {
    let pool = pool();
    let unique = Uuid::new_v4();
    let participant = ParticipantRepo::new(pool.clone())
        .create_human(NewHuman {
            email: format!("outbox-order-{unique}@example.test"),
            display_name: format!("outbox-order-{unique}"),
            password_hash: "test".into(),
        })
        .await
        .unwrap();
    enroll_default(&pool, participant.id).await;
    let room = RoomRepo::new(pool.clone())
        .create(RoomKind::Group, Some("outbox-order".into()), participant.id)
        .await
        .unwrap();
    let messages = MessageRepo::new(pool.clone());
    let first = messages
        .insert_outboxed(
            NewMessage {
                room_id: room.id,
                sender_id: participant.id,
                blocks: vec![Block::text("first")],
                reply_to: None,
                metadata: serde_json::Value::Null,
                expires_at: None,
            },
            None,
            vec![participant.id],
            None,
        )
        .await
        .unwrap();
    let second = messages
        .insert_outboxed(
            NewMessage {
                room_id: room.id,
                sender_id: participant.id,
                blocks: vec![Block::text("second")],
                reply_to: None,
                metadata: serde_json::Value::Null,
                expires_at: None,
            },
            None,
            vec![participant.id],
            None,
        )
        .await
        .unwrap();

    let repo = EventOutboxRepo::new(pool);
    let now = OffsetDateTime::now_utc();
    let lease = Duration::seconds(30);
    assert!(
        repo.claim_by_id(second.outbox_id, now, lease)
            .await
            .unwrap()
            .is_none(),
        "a later ordinal cannot publish around an earlier pending message"
    );
    let first_claim = repo
        .claim_by_id(first.outbox_id, now, lease)
        .await
        .unwrap()
        .expect("earliest room ordinal is claimable");
    let first_ordinal = first_claim.delivery_ordinal.expect("creation ordinal");
    let second_row = repo
        .for_message(second.message().id)
        .await
        .unwrap()
        .expect("second outbox row");
    assert!(first_ordinal < second_row.delivery_ordinal.expect("second ordinal"));

    assert!(repo
        .mark_failed(first_claim.id, first_claim.attempts, now, "transient")
        .await
        .unwrap());
    let retry_at = now + outbox_backoff_delay(first_claim.attempts);
    assert!(
        repo.claim_by_id(second.outbox_id, retry_at, lease)
            .await
            .unwrap()
            .is_none(),
        "bounded retry has no terminal zombie state and keeps the prefix closed"
    );
    let retry = repo
        .claim_by_id(first.outbox_id, retry_at, lease)
        .await
        .unwrap()
        .expect("failed earliest row remains retryable");
    assert!(repo
        .mark_published(retry.id, retry.attempts, retry_at)
        .await
        .unwrap());
    assert!(
        repo.claim_by_id(second.outbox_id, retry_at + Duration::seconds(1), lease,)
            .await
            .unwrap()
            .is_some(),
        "publishing the earlier ordinal unblocks the next message"
    );
}

/// Shared fixture for the terminal-state tests: one human, one group room, and
/// `n` messages each written through `insert_outboxed` (so each gets a `message`
/// outbox row stamped with the room's `delivery_ordinal`).
struct TerminalFixture {
    message_ids: Vec<MessageId>,
    outbox_ids: Vec<Uuid>,
}

async fn terminal_fixture(pool: &PgPool, prefix: &str, n: usize) -> TerminalFixture {
    let unique = Uuid::new_v4();
    let participant = ParticipantRepo::new(pool.clone())
        .create_human(NewHuman {
            email: format!("{prefix}-{unique}@example.test"),
            display_name: format!("{prefix}-{unique}"),
            password_hash: "test".into(),
        })
        .await
        .unwrap();
    enroll_default(pool, participant.id).await;
    let room = RoomRepo::new(pool.clone())
        .create(RoomKind::Group, Some(prefix.into()), participant.id)
        .await
        .unwrap();
    let messages = MessageRepo::new(pool.clone());
    let mut outbox_ids = Vec::with_capacity(n);
    let mut message_ids = Vec::with_capacity(n);
    for i in 0..n {
        let inserted = messages
            .insert_outboxed(
                NewMessage {
                    room_id: room.id,
                    sender_id: participant.id,
                    blocks: vec![Block::text(format!("{prefix}-{i}"))],
                    reply_to: None,
                    metadata: serde_json::Value::Null,
                    expires_at: None,
                },
                None,
                vec![participant.id],
                None,
            )
            .await
            .unwrap();
        outbox_ids.push(inserted.outbox_id);
        message_ids.push(inserted.message().id);
    }
    TerminalFixture {
        message_ids,
        outbox_ids,
    }
}

async fn set_due(pool: &PgPool, id: Uuid) {
    sqlx::query("UPDATE event_outbox SET available_at = now() - interval '1 minute' WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
}

/// Drive one row to the cap through **real publish failures** and return its final
/// `attempts` / `dead_at`. `mark_failed` computes `available_at` itself, so the
/// driver only re-dates the row between rounds — the production path, unmodified.
async fn drive_row_to_cap(repo: &EventOutboxRepo, pool: &PgPool, id: Uuid) -> (i32, bool) {
    let now = OffsetDateTime::now_utc();
    let lease = Duration::seconds(30);
    for round in 1..=crate::retry_cap::MAX_ATTEMPTS {
        set_due(pool, id).await;
        let claimed = repo
            .claim_due(now, lease, 10)
            .await
            .unwrap()
            .into_iter()
            .find(|row| row.id == id)
            .expect("the row must be claimable while it is under the cap");
        assert_eq!(claimed.attempts, round, "round {round}");
        assert!(
            repo.mark_failed(id, claimed.attempts, now, "injected failure")
                .await
                .unwrap(),
            "a live lease must re-park"
        );
    }
    let (attempts, dead_at): (i32, Option<OffsetDateTime>) =
        sqlx::query_as("SELECT attempts, dead_at FROM event_outbox WHERE id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap();
    (attempts, dead_at.is_some())
}

/// P3 — a dead row stops blocking, at **both** fences: the per-message aggregate
/// chain and the room-wide `delivery_ordinal` chain. The second is the one that
/// used to freeze a room forever.
///
/// Restated as "becomes claimable", not "publishes": this crate has no relay and
/// nothing publishes here — the publish-side assertion is the im-core sibling test.
#[tokio::test]
#[ignore = "requires live Postgres with migrations applied"]
async fn dead_message_row_becomes_claimable_after_the_cap() {
    let pool = pool();
    let fixture = terminal_fixture(&pool, "outbox-dead-fence", 2).await;
    let repo = EventOutboxRepo::new(pool.clone());
    let (first, second) = (fixture.outbox_ids[0], fixture.outbox_ids[1]);

    let now = OffsetDateTime::now_utc();
    let lease = Duration::seconds(30);
    assert!(
        repo.claim_by_id(second, now, lease)
            .await
            .unwrap()
            .is_none(),
        "before the cap, the earlier ordinal still blocks the room"
    );

    let (attempts, dead) = drive_row_to_cap(&repo, &pool, first).await;
    assert_eq!(attempts, crate::retry_cap::MAX_ATTEMPTS);
    assert!(dead, "the cap must write the terminal marker");

    set_due(&pool, second).await;
    assert!(
        repo.claim_by_id(second, now, lease)
            .await
            .unwrap()
            .is_some(),
        "a terminal earlier ordinal must not freeze the room"
    );
    assert!(
        repo.claim_by_id(first, now, lease).await.unwrap().is_none(),
        "a dead row is never claimed again"
    );
}

/// P5 — an abandoned lease (a relay that dies between claim and finish) burns
/// budget without a publish attempt, which is exactly why `dead_at` exists:
/// the row becomes terminal via the `attempts >= cap` disjunct with
/// `dead_at IS NULL` — a shape `dead_at`-only terminality would have
/// misattributed to a publish failure.
///
/// Needs no raw SQL: `claim_due`'s lease predicate is `claimed_at <= now - lease`,
/// so re-claiming after lease expiry re-increments `attempts` while leaving
/// `available_at` due (a claim does not touch it).
#[tokio::test]
#[ignore = "requires live Postgres with migrations applied"]
async fn crash_loop_can_dead_letter_without_publishing() {
    let pool = pool();
    let fixture = terminal_fixture(&pool, "outbox-crash-loop", 1).await;
    let repo = EventOutboxRepo::new(pool.clone());
    let id = fixture.outbox_ids[0];

    let base = OffsetDateTime::now_utc();
    let lease = Duration::seconds(30);
    let mut claimed;
    // Each iteration re-claims the row after the lease has expired, without ever
    // calling `mark_failed` — a crashed relay.
    for n in 1..=crate::retry_cap::MAX_ATTEMPTS {
        let at = base + Duration::seconds(60 * i64::from(n));
        claimed = repo
            .claim_due(at, lease, 10)
            .await
            .unwrap()
            .into_iter()
            .filter(|row| row.id == id)
            .count();
        assert_eq!(claimed, 1, "re-claim {n}");
        let attempts: i32 = sqlx::query_scalar("SELECT attempts FROM event_outbox WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(attempts, n, "each lease claim spends one attempt");
    }

    let dead_at: Option<OffsetDateTime> =
        sqlx::query_scalar("SELECT dead_at FROM event_outbox WHERE id = $1")
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(
        dead_at.is_none(),
        "no mark_failed ever ran, so the authoritative marker must stay NULL"
    );
    assert!(
        repo.claim_by_id(id, base + lease * 2 * 100, lease)
            .await
            .unwrap()
            .is_none(),
        "a budget-exhausted row is not claimable"
    );

    // The operator ground-truth predicate still returns it, via its second
    // disjunct — the diagnosable "budget exhausted with no recorded failure" shape.
    let ground_truth: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM event_outbox
          WHERE published_at IS NULL AND (dead_at IS NOT NULL OR attempts >= $1)",
    )
    .bind(crate::retry_cap::MAX_ATTEMPTS)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(ground_truth >= 1, "the predicate must surface the row");
}

/// Seed `n` already-terminal `message` rows in a synthetic room. `offset` only
/// spreads their `created_at` so the partial index sees distinct entries.
async fn seed_dead_rows(pool: &PgPool, message_id: MessageId, n: usize, offset: i64) {
    for _ in 0..n {
        sqlx::query(
            "INSERT INTO event_outbox
                 (id, event_id, message_id, event_kind, aggregate_version, subject,
                  payload, attempts, available_at, created_at, dead_at)
             VALUES ($1, $1, $2, 'message', 1, $3, '{}'::jsonb, $4,
                     now() - interval '1 minute', now() + ($5::text || ' days')::interval,
                     now())",
        )
        .bind(Uuid::new_v4())
        .bind(message_id.to_uuid())
        .bind(format!("im.room.plan-{offset}"))
        .bind(crate::retry_cap::MAX_ATTEMPTS)
        .bind(offset)
        .execute(pool)
        .await
        .unwrap();
    }
}

/// `Heap Fetches` from an `EXPLAIN (ANALYZE, BUFFERS)` of the **shipped** claim
/// statement. Asserts the 0250 claimable index is the one used, so a partial-index
/// regression cannot pass silently.
async fn claim_heap_fetches(pool: &PgPool) -> Option<i64> {
    let sql = format!(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {}",
        EventOutboxRepo::claim_due_sql()
    );
    let plan: serde_json::Value = sqlx::query_scalar(&sql)
        .bind(OffsetDateTime::now_utc())
        .bind(OffsetDateTime::now_utc() - Duration::seconds(30))
        .bind(10i64)
        .fetch_one(pool)
        .await
        .unwrap();
    let text = serde_json::to_string(&plan).unwrap();
    assert!(
        text.contains("idx_event_outbox_claimable"),
        "the claim must use the 0250 claimable index, got:\n{text}"
    );
    find_field(&plan, "Heap Fetches").and_then(serde_json::Value::as_i64)
}

/// P6 — the shipped claim statement must not walk dead rows.
///
/// `EXPLAIN (ANALYZE, BUFFERS)` runs over `EventOutboxRepo::claim_due_sql()` — the
/// *same* string `claim_due` sends, not a hand-copied duplicate — so the measured
/// plan cannot drift from the shipped query. Run twice so shared buffers are warm
/// and `Heap Fetches` is stable before comparing N against 10·N dead rows.
#[tokio::test]
#[ignore = "requires live Postgres with migrations applied"]
async fn claim_plan_does_not_walk_dead_rows() {
    let pool = pool();
    let fixture = terminal_fixture(&pool, "outbox-plan", 1).await;
    let anchor = fixture.message_ids[0];

    // Warm the plan once, then measure.
    let _ = claim_heap_fetches(&pool).await;
    seed_dead_rows(&pool, anchor, 50, 1).await;
    let at_fifty = claim_heap_fetches(&pool).await;
    seed_dead_rows(&pool, anchor, 450, 2).await;
    let at_five_hundred = claim_heap_fetches(&pool).await;

    assert!(
        at_fifty.is_some() && at_five_hundred.is_some(),
        "EXPLAIN output must expose Heap Fetches"
    );
    assert_eq!(
        at_fifty, at_five_hundred,
        "9x more dead rows must not change the claim's heap traffic — dead rows are \\
         excluded by the partial index, so the 250 ms poll never re-walks them"
    );
}

/// Recursively find a numeric field in an `EXPLAIN (FORMAT JSON)` document.
fn find_field<'a>(value: &'a serde_json::Value, key: &str) -> Option<&'a serde_json::Value> {
    match value {
        serde_json::Value::Object(map) => map
            .get(key)
            .or_else(|| map.values().find_map(|v| find_field(v, key))),
        serde_json::Value::Array(items) => items.iter().find_map(|v| find_field(v, key)),
        _ => None,
    }
}
