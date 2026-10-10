use super::*;
use crate::webhook::{generate_secret, WebhookRepo};
use aero_common::{ParticipantId, RoomId, WebhookId, WorkspaceId};

pub(super) fn pool() -> PgPool {
    let url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://aero:aero_dev_pw@localhost:5432/aero".into());
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect_lazy(&url)
        .expect("connect_lazy never fails on a well-formed URL")
}

// A throwaway workspace + room + an outgoing webhook so the FK is satisfiable.
pub(super) async fn fixture(p: &PgPool) -> WebhookId {
    let actor = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', $2)")
        .bind(actor.to_uuid())
        .bind(format!("whd-actor-{actor}"))
        .execute(p)
        .await
        .expect("insert participant");
    let ws = WorkspaceId::new();
    let mut tx = p.begin().await.expect("begin workspace fixture");
    sqlx::query("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES ($1,$2,$3,$4, now())")
            .bind(ws.to_uuid())
            .bind("WHD Test WS")
            .bind(format!("whd-{ws}"))
            .bind(actor.to_uuid())
            .execute(&mut *tx)
            .await
            .expect("insert workspace");
    let room = RoomId::new();
    sqlx::query(
            "INSERT INTO rooms (id, kind, created_by, workspace_id, created_at) VALUES ($1,'group',$2,$3, now())",
        )
        .bind(room.to_uuid())
        .bind(actor.to_uuid())
        .bind(ws.to_uuid())
        .execute(&mut *tx)
        .await
        .expect("insert room");
    sqlx::query(
        "INSERT INTO workspace_members (workspace_id, participant_id, role)
             VALUES ($1, $2, 'owner')",
    )
    .bind(ws.to_uuid())
    .bind(actor.to_uuid())
    .execute(&mut *tx)
    .await
    .expect("join workspace");
    sqlx::query(
        "INSERT INTO room_members (room_id, participant_id, role)
             VALUES ($1, $2, 'owner')",
    )
    .bind(room.to_uuid())
    .bind(actor.to_uuid())
    .execute(&mut *tx)
    .await
    .expect("join room");
    tx.commit().await.expect("commit workspace fixture");
    WebhookRepo::new(p.clone())
        .create_outgoing(
            room,
            "https://hook.test",
            &generate_secret(),
            &[],
            Some("d"),
            actor,
        )
        .await
        .expect("create outgoing webhook")
}

pub(super) async fn record_claim(
    repo: &WebhookDeliveryRepo,
    hook: WebhookId,
    event_id: &str,
) -> WebhookDeliveryClaim {
    repo.record_attempt(hook, Some(event_id), b"{\"kind\":\"test\"}", &[])
        .await
        .unwrap()
        .expect("new delivery claim")
}

pub(super) async fn begin_new_claim(
    repo: &WebhookDeliveryRepo,
    claim: WebhookDeliveryClaim,
) -> i32 {
    repo.begin_attempt(claim.id, claim.claim_token)
        .await
        .unwrap()
        .expect("claim owns attempt")
}

pub(super) async fn begin_retry(repo: &WebhookDeliveryRepo, delivery: &WebhookDelivery) -> i32 {
    repo.begin_attempt(delivery.id, delivery.claim_token)
        .await
        .unwrap()
        .expect("retry claim owns attempt")
}

pub(super) async fn actor_for_hook(p: &PgPool, hook: WebhookId) -> ParticipantId {
    let actor = sqlx::query_scalar::<_, uuid::Uuid>(
        "SELECT created_by FROM outgoing_webhooks WHERE id = $1",
    )
    .bind(hook.to_uuid())
    .fetch_one(p)
    .await
    .expect("fixture webhook has an actor");
    ParticipantId::from_uuid(actor)
}

/// A failed delivery accrues attempts across the backoff schedule and lands at
/// `dead` once the cap is reached; a `requeue` then resets it back to `failed`
/// with `attempts = 0` and a due `next_attempt_at`.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_delivery_fails_to_dead_then_requeue_resets() {
    let p = pool();
    let repo = WebhookDeliveryRepo::new(p.clone());
    let hook = fixture(&p).await;

    // Recording reserves ownership but does not charge an HTTP call.
    let claim = record_claim(&repo, hook, "evt-1").await;
    let id = claim.id;
    let row = repo.get(id).await.unwrap().expect("row exists");
    assert_eq!(row.status, "pending");
    assert_eq!(row.attempts, 0);
    let mut claim_token = claim.claim_token;
    let mut attempts = begin_new_claim(&repo, claim).await;
    assert_eq!(attempts, 1);

    // Fail attempts 1..MAX-1 — each goes to `failed` with a future retry time,
    // then claim without charging and begin the next real HTTP call.
    while attempts < MAX_ATTEMPTS {
        assert!(repo
            .mark_failed_with_backoff(id, claim_token, attempts, Some(500), "boom")
            .await
            .unwrap());
        let r = repo.get(id).await.unwrap().unwrap();
        assert_eq!(r.status, "failed", "attempt {attempts} is retryable");
        assert!(
            r.next_attempt_at.is_some(),
            "retryable rows have a next time"
        );
        let far = OffsetDateTime::now_utc() + Duration::days(365 + i64::from(attempts));
        let retry = repo
            .claim_due(far, 10)
            .await
            .unwrap()
            .into_iter()
            .find(|delivery| delivery.id == id)
            .expect("due row is claimed");
        assert_eq!(
            retry.attempts, attempts,
            "claiming without HTTP does not charge the counter"
        );
        assert_ne!(retry.claim_token, claim_token, "every claim rotates token");
        claim_token = retry.claim_token;
        attempts = begin_retry(&repo, &retry).await;
    }

    // The cap'th failure parks it at `dead`.
    assert!(repo
        .mark_failed_with_backoff(id, claim_token, MAX_ATTEMPTS, Some(500), "final",)
        .await
        .unwrap());
    let dead = repo.get(id).await.unwrap().unwrap();
    assert_eq!(dead.status, "dead", "cap reached ⇒ dead");
    assert!(
        dead.next_attempt_at.is_none(),
        "dead rows carry no retry time"
    );
    assert_eq!(dead.last_error.as_deref(), Some("final"));

    // It surfaces in the DLQ listing for the hook.
    let dlq = repo.list_dead(hook, Some(10)).await.unwrap();
    assert!(dlq.iter().any(|d| d.id == id), "dead row is in the DLQ");

    // Requeue resets attempts to 0 and makes it due now (status back to failed).
    let dead_token = dead.claim_token;
    let actor = actor_for_hook(&p, hook).await;
    repo.requeue_authorized(id, actor)
        .await
        .expect("a dead row is requeued");
    let requeued = repo.get(id).await.unwrap().unwrap();
    assert_eq!(requeued.status, "failed");
    assert_eq!(requeued.attempts, 0, "attempts reset");
    assert_ne!(
        requeued.claim_token, dead_token,
        "admin requeue rotates the ownership generation"
    );
    assert!(requeued.last_error.is_none(), "error cleared");
    assert!(requeued.next_attempt_at.is_some(), "due now");

    // Idempotent: requeuing a non-dead row flips nothing.
    assert!(matches!(
        repo.requeue_authorized(id, actor).await,
        Err(aero_common::Error::NotFound(_))
    ));
}

/// A graceful-shutdown release returns an untouched retry claim to `failed`
/// without charging an HTTP attempt that never happened.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_delivery_release_claim_restores_retry_state() {
    let p = pool();
    let repo = WebhookDeliveryRepo::new(p.clone());
    let hook = fixture(&p).await;
    let initial = record_claim(&repo, hook, "evt-release").await;
    let id = initial.id;
    let attempts = begin_new_claim(&repo, initial).await;
    assert!(repo
        .mark_failed_with_backoff(id, initial.claim_token, attempts, None, "transient",)
        .await
        .unwrap());

    let far = OffsetDateTime::now_utc() + Duration::days(365);
    let claimed = repo.claim_due(far, 10).await.unwrap();
    let claimed = claimed
        .into_iter()
        .find(|delivery| delivery.id == id)
        .expect("failed row is claimed");
    assert_eq!(claimed.status, "pending");
    assert_eq!(claimed.attempts, 1);

    assert!(repo.release_claim(id, claimed.claim_token).await.unwrap());
    let released = repo.get(id).await.unwrap().expect("released row exists");
    assert_eq!(released.status, "failed");
    assert_eq!(released.attempts, 1, "unattempted retry is not charged");
    assert!(
        released.next_attempt_at.is_some(),
        "released row is due again"
    );
    assert!(
        !repo.release_claim(id, claimed.claim_token).await.unwrap(),
        "release is idempotent"
    );
}

/// Breaker deferral is queue control, not an HTTP call: it keeps attempts at
/// zero and the row cannot be reclaimed before the breaker deadline.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_delivery_breaker_defer_preserves_attempts_and_deadline() {
    let p = pool();
    let repo = WebhookDeliveryRepo::new(p.clone());
    let hook = fixture(&p).await;
    let claim = record_claim(&repo, hook, "evt-breaker-defer").await;
    // Breaker deadlines are persisted as whole unix seconds.
    let deadline =
        OffsetDateTime::from_unix_timestamp(OffsetDateTime::now_utc().unix_timestamp() + 300)
            .unwrap();

    assert!(repo
        .defer_claim(
            claim.id,
            claim.claim_token,
            deadline,
            "circuit breaker open",
        )
        .await
        .unwrap());
    let deferred = repo.get(claim.id).await.unwrap().unwrap();
    assert_eq!(deferred.status, "failed");
    assert_eq!(deferred.attempts, 0);
    assert!(
        deferred.next_attempt_at.expect("defer deadline") >= deadline,
        "SQL deadline must never precede breaker.open_until"
    );
    assert!(
        repo.claim_due(deadline - Duration::seconds(1), 10)
            .await
            .unwrap()
            .iter()
            .all(|row| row.id != claim.id),
        "breaker-deferred row is not due early"
    );
    let reclaimed = repo
        .claim_due(deadline + Duration::seconds(1), 10)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.id == claim.id)
        .expect("row is due after breaker deadline");
    assert_eq!(reclaimed.attempts, 0, "defer did not consume a retry");
}

/// The counter advances exactly when each HTTP call begins: recording and
/// retry claiming remain at 0/1, then `begin_attempt` moves 0→1 and 1→2.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_delivery_attempts_count_only_begun_http_calls() {
    let p = pool();
    let repo = WebhookDeliveryRepo::new(p.clone());
    let hook = fixture(&p).await;
    let first = record_claim(&repo, hook, "evt-attempt-count").await;
    assert_eq!(repo.get(first.id).await.unwrap().unwrap().attempts, 0);

    let first_attempt = begin_new_claim(&repo, first).await;
    assert_eq!(first_attempt, 1);
    assert!(repo
        .mark_failed_with_backoff(
            first.id,
            first.claim_token,
            first_attempt,
            Some(503),
            "retry",
        )
        .await
        .unwrap());

    let second = repo
        .claim_due(OffsetDateTime::now_utc() + Duration::days(365), 10)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.id == first.id)
        .expect("failed row is claimed");
    assert_eq!(second.attempts, 1, "claim itself is not a call");
    assert_eq!(begin_retry(&repo, &second).await, 2);
    assert!(repo
        .mark_delivered(second.id, second.claim_token, 204)
        .await
        .unwrap());
}

/// A delivered attempt is terminal and never surfaces for retry.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_delivery_delivered_is_terminal() {
    let p = pool();
    let repo = WebhookDeliveryRepo::new(p.clone());
    let hook = fixture(&p).await;

    let claim = repo
        .record_attempt(hook, None, b"{\"kind\":\"test\"}", &[])
        .await
        .unwrap()
        .expect("null event_id always claims");
    let id = claim.id;
    assert_eq!(begin_new_claim(&repo, claim).await, 1);
    assert!(repo
        .mark_delivered(id, claim.claim_token, 200)
        .await
        .unwrap());
    let row = repo.get(id).await.unwrap().unwrap();
    assert_eq!(row.status, "delivered");
    assert_eq!(row.last_status_code, Some(200));
    assert!(row.next_attempt_at.is_none());

    // It is not in the DLQ and not claimed by the retry loop.
    assert!(repo
        .list_dead(hook, None)
        .await
        .unwrap()
        .iter()
        .all(|d| d.id != id));
    let far = OffsetDateTime::now_utc() + Duration::days(365);
    assert!(repo
        .claim_due(far, 10)
        .await
        .unwrap()
        .iter()
        .all(|d| d.id != id));
}

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn webhook_delivery_request_is_immutable() {
    let p = pool();
    let repo = WebhookDeliveryRepo::new(p.clone());
    let hook = fixture(&p).await;
    let claim = repo
        .record_attempt(
            hook,
            Some("evt-immutable"),
            b"{\"body\":\"original\"}",
            &[("Content-Type".to_owned(), "application/json".to_owned())],
        )
        .await
        .unwrap()
        .expect("first attempt claims");
    let id = claim.id;

    let error = sqlx::query(
        r"UPDATE webhook_delivery_log
                  SET request_body = $2
                WHERE id = $1",
    )
    .bind(id.to_uuid())
    .bind(b"{\"body\":\"changed\"}".as_slice())
    .execute(&p)
    .await
    .expect_err("request body mutation must be rejected");
    assert_eq!(
        error
            .as_database_error()
            .and_then(sqlx::error::DatabaseError::code)
            .as_deref(),
        Some("23514")
    );

    let stored = repo.get(id).await.unwrap().unwrap();
    assert_eq!(
        stored.request_body.as_deref(),
        Some(b"{\"body\":\"original\"}".as_slice())
    );
}

/// `JetStream` redelivery (or a client retry) of the SAME event to the SAME
/// endpoint must NOT trigger a second external POST: `record_attempt` claims
/// `(webhook_id, event_id)` once (Some), and a redelivery is deduped (None) so
/// the dispatcher skips it. NULL `event_id` (no correlation id) is never deduped.
/// Guards migration 0150's partial unique index + the ON CONFLICT claim.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn record_attempt_is_idempotent_per_event() {
    let p = pool();
    let repo = WebhookDeliveryRepo::new(p.clone());
    let hook = fixture(&p).await;

    let first = repo
        .record_attempt(
            hook,
            Some("evt-dup"),
            b"{\"kind\":\"test\"}",
            &[("Content-Type".to_owned(), "application/json".to_owned())],
        )
        .await
        .unwrap();
    assert!(first.is_some(), "first delivery of an event claims");
    let second = repo
        .record_attempt(hook, Some("evt-dup"), b"{\"kind\":\"changed\"}", &[])
        .await
        .unwrap();
    assert!(
        second.is_none(),
        "redelivery of the same event must NOT claim again (no duplicate POST)"
    );
    let stored = repo.get(first.unwrap().id).await.unwrap().unwrap();
    assert_eq!(
        stored.request_body.as_deref(),
        Some(b"{\"kind\":\"test\"}".as_slice()),
        "a dedupe conflict must never replace the immutable original body"
    );
    assert_eq!(
        stored.request_headers,
        vec![("Content-Type".to_owned(), "application/json".to_owned())]
    );
    let other = repo
        .record_attempt(hook, Some("evt-other"), b"{\"kind\":\"test\"}", &[])
        .await
        .unwrap();
    assert!(
        other.is_some(),
        "a different event for the same hook still claims"
    );
    // NULL event_id carries no correlation id → never deduped.
    let n1 = repo
        .record_attempt(hook, None, b"{\"kind\":\"test\"}", &[])
        .await
        .unwrap();
    let n2 = repo
        .record_attempt(hook, None, b"{\"kind\":\"test\"}", &[])
        .await
        .unwrap();
    assert!(
        n1.is_some() && n2.is_some(),
        "null event_id always claims (no dedup)"
    );
}
