//! Explicitly ignored tests use a fresh, fully migrated D21-owned `PostgreSQL`.
use super::completion_fixture::*;
use super::*;
use aero_storage::ai_usage::{
    AiUsageRepo, UsageCharge, UsageFinalizeOutcome, UsageOutcome as StoredOutcome,
    UsageReservation as StoredReservation, UsageReserveOutcome as StoredReserveOutcome,
};
use time::{Duration, OffsetDateTime};

struct PgCompletionSink {
    repo: AiUsageRepo,
    fail_finalize: bool,
}

impl PgCompletionSink {
    fn new(pool: sqlx::PgPool) -> Self {
        Self {
            repo: AiUsageRepo::new(pool),
            fail_finalize: false,
        }
    }
}

#[async_trait::async_trait]
impl UsageSink for PgCompletionSink {
    async fn reserve(&self, event: UsageEvent) -> std::result::Result<UsageReserveOutcome, String> {
        let stored = self
            .repo
            .reserve(
                &UsageCharge {
                    usage_id: event.usage_id,
                    workspace_id: event.workspace,
                    kind: event.kind,
                    cost_micros: i64::try_from(event.micros).map_err(|error| error.to_string())?,
                    outcome_kind: event.outcome_kind,
                },
                OffsetDateTime::now_utc(),
                Duration::minutes(5),
            )
            .await
            .map_err(|error| error.to_string())?;
        Ok(match stored {
            StoredReserveOutcome::Reserved(value) => {
                UsageReserveOutcome::Acquired(UsageReservation {
                    usage_id: value.usage_id,
                    token: value.reservation_token,
                })
            }
            StoredReserveOutcome::InFlight => UsageReserveOutcome::InFlight,
            StoredReserveOutcome::Finalized(value) => {
                UsageReserveOutcome::AlreadyFinalized(value.map(|value| UsageOutcome {
                    kind: value.kind,
                    payload: value.payload,
                }))
            }
            StoredReserveOutcome::Recovered => UsageReserveOutcome::AlreadyFinalized(None),
        })
    }

    async fn finalize(
        &self,
        reservation: UsageReservation,
        actual_micros: u64,
        outcome: Option<UsageOutcome>,
    ) -> std::result::Result<UsagePersistOutcome, String> {
        if self.fail_finalize {
            return Err("D21 injected sink failure before finalize".into());
        }
        let stored = outcome.map(|value| StoredOutcome {
            kind: value.kind,
            payload: value.payload,
        });
        let result = self
            .repo
            .finalize(
                StoredReservation {
                    usage_id: reservation.usage_id,
                    reservation_token: reservation.token,
                },
                i64::try_from(actual_micros).map_err(|error| error.to_string())?,
                stored.as_ref(),
                OffsetDateTime::now_utc(),
            )
            .await
            .map_err(|error| error.to_string())?;
        Ok(match result {
            UsageFinalizeOutcome::Finalized => UsagePersistOutcome::Inserted,
            UsageFinalizeOutcome::Duplicate => UsagePersistOutcome::Duplicate,
        })
    }

    async fn cancel(&self, reservation: UsageReservation) -> std::result::Result<bool, String> {
        self.repo
            .cancel(
                StoredReservation {
                    usage_id: reservation.usage_id,
                    reservation_token: reservation.token,
                },
                OffsetDateTime::now_utc(),
            )
            .await
            .map_err(|error| error.to_string())
    }
}

async fn pg_pool() -> sqlx::PgPool {
    let url = std::env::var("DATABASE_URL").expect("explicit disposable DATABASE_URL required");
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect(&url)
        .await
        .unwrap();
    let identity: (String, String, bool) =
        sqlx::query_as("SELECT current_database(), current_user, pg_is_in_recovery()")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        identity,
        ("d21_completion".into(), "d21_owner".into(), false)
    );
    pool
}

async fn assert_one_settled_charge(
    pool: &sqlx::PgPool,
    context: UsageContext,
    operation: &str,
    expected: u64,
) {
    let id = context.operation_id(operation);
    let repo = AiUsageRepo::new(pool.clone());
    let claim = repo
        .claim_due(OffsetDateTime::now_utc(), Duration::minutes(1), 500)
        .await
        .unwrap()
        .into_iter()
        .find(|claim| claim.usage_id == id)
        .expect("ready charge");
    assert!(repo.settle(id, claim.claim_token).await.unwrap());
    let expected = i64::try_from(expected).unwrap();
    let rows: (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*), SUM(cost_micros)::bigint FROM ai_usage_ledger WHERE usage_id = $1",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(rows, (1, expected));
    let outbox: (i64, String) =
        sqlx::query_as("SELECT COUNT(*), MIN(status) FROM ai_usage_outbox WHERE usage_id = $1")
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(outbox, (1, "completed".into()));
    println!("D21 ledger_rows=1 outbox_rows=1 status=completed cost_micros={expected}");
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_input_binding_matrix() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let service = service_with_anthropic(client.clone())
        .with_usage_sink(Arc::new(PgCompletionSink::new(pool.clone())));
    // Keep this root AND operation fixed for every factor. Do not hash changed
    // input into a new UsageContext: that would hide a second paid invocation.
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let base = CompletionRequest::default();
    let first = base.call(&service, &client, context).await.unwrap();
    assert_eq!(base.call(&service, &client, context).await.unwrap(), first);
    let mut explicit_default = base.clone();
    explicit_default.model = Some("default-model");
    assert_eq!(
        explicit_default
            .call(&service, &client, context)
            .await
            .unwrap(),
        first
    );
    assert_eq!(provider.count(), 1);
    let wire = provider.request.lock().unwrap().clone().unwrap();
    assert_eq!(wire["model"], "default-model");
    assert_eq!(wire["max_tokens"], base.max_tokens);
    assert_eq!(
        wire["messages"],
        serde_json::to_value(&base.messages).unwrap()
    );
    println!("D21 same_input=ok explicit_default_equivalent=ok provider_calls=1");
    let mut accepted = Vec::new();
    for (factor, changed) in changed_inputs() {
        let rejected = changed.call(&service, &client, context).await.is_err();
        println!(
            "D21 factor={factor} rejected={rejected} provider_calls={}",
            provider.count()
        );
        if !rejected {
            accepted.push(factor);
        }
        assert_eq!(provider.count(), 1);
    }
    let changed_default = provider.client("other-default-model");
    let rejected = base
        .call(&service, &changed_default, context)
        .await
        .is_err();
    println!(
        "D21 factor=default_model rejected={rejected} provider_calls={}",
        provider.count()
    );
    if !rejected {
        accepted.push("default_model");
    }
    // An explicit override still wins when the client's default changes.
    assert_eq!(
        explicit_default
            .call(&service, &changed_default, context)
            .await
            .unwrap(),
        first
    );
    println!(
        "D21 changed_default_with_same_override_replays=true provider_calls={}",
        provider.count()
    );
    assert_eq!(provider.count(), 1);
    assert_one_settled_charge(
        &pool,
        context,
        OPERATION,
        CostModel::default().token_micros(100, 10),
    )
    .await;
    assert!(
        accepted.is_empty(),
        "same logical key incorrectly replayed changed inputs: {accepted:?}"
    );
    pool.close().await;
}

async fn assert_state(
    pool: &sqlx::PgPool,
    context: UsageContext,
    status: &str,
    cost: u64,
    outcome: bool,
) {
    let row: (String, i64, bool, bool) = sqlx::query_as(
        "SELECT status, cost_micros, reservation_token IS NOT NULL, outcome_json IS NOT NULL FROM ai_usage_outbox WHERE usage_id = $1"
    ).bind(context.operation_id(OPERATION)).fetch_one(pool).await.unwrap();
    assert_eq!(
        row,
        (
            status.into(),
            i64::try_from(cost).unwrap(),
            status == "reserved",
            outcome
        )
    );
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ai_usage_ledger WHERE usage_id = $1")
        .bind(context.operation_id(OPERATION))
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
    println!("D21 status={status} cost_micros={cost} replayable={outcome} ledger_rows=0");
}

async fn recover_and_settle(pool: &sqlx::PgPool, context: UsageContext) {
    let repo = AiUsageRepo::new(pool.clone());
    // The repository's explicit time argument advances only this assertion;
    // no database clock, TTL, lease, or production setting is modified.
    let future = OffsetDateTime::now_utc() + Duration::minutes(6);
    let recovered = repo
        .recover_expired_reservations(future, 500)
        .await
        .unwrap();
    assert!(recovered
        .iter()
        .any(|row| row.usage_id == context.operation_id(OPERATION)));
    let claim = repo
        .claim_due(future, Duration::minutes(1), 500)
        .await
        .unwrap()
        .into_iter()
        .find(|row| row.usage_id == context.operation_id(OPERATION))
        .unwrap();
    assert!(repo
        .settle(claim.usage_id, claim.claim_token)
        .await
        .unwrap());
    let ledger: (i64, i64) = sqlx::query_as(
        "SELECT COUNT(*), SUM(cost_micros)::bigint FROM ai_usage_ledger WHERE usage_id = $1",
    )
    .bind(context.operation_id(OPERATION))
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(ledger, (1, i64::try_from(ESTIMATE).unwrap()));
    println!("D21 recovered_conservatively=true ledger_rows=1 cost_micros={ESTIMATE}");
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_legacy_and_malformed_results_fail_closed_without_http() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let sink = Arc::new(PgCompletionSink::new(pool.clone()));
    let service = service_with_anthropic(client.clone()).with_usage_sink(sink.clone());
    let mut cases = super::completion_replay::invalid_bindings();
    cases.push(("legacy_missing_binding", serde_json::Value::Null));
    let cost = CostModel::default().token_micros(100, 10);
    for (factor, binding) in cases {
        let context = UsageContext::for_job(ulid::Ulid::new(), None);
        let UsageReserveOutcome::Acquired(reservation) = sink
            .reserve(UsageEvent {
                usage_id: context.operation_id(OPERATION),
                workspace: None,
                kind: KIND.into(),
                micros: ESTIMATE,
                outcome_kind: Some(COMPLETION_OUTCOME.into()),
            })
            .await
            .unwrap()
        else {
            panic!("seed reservation");
        };
        let mut payload = serde_json::json!({
            "text":"legacy synthetic result", "usage":{"input_tokens":100,"output_tokens":10}
        });
        if factor != "legacy_missing_binding" {
            payload["input"] = binding;
        }
        sink.finalize(
            reservation,
            cost,
            Some(UsageOutcome {
                kind: COMPLETION_OUTCOME.into(),
                payload,
            }),
        )
        .await
        .unwrap();
        assert!(
            CompletionRequest::default()
                .call(&service, &client, context)
                .await
                .is_err(),
            "reject {factor}"
        );
        assert_eq!(provider.count(), 0);
        assert_one_settled_charge(&pool, context, OPERATION, cost).await;
        println!("D21 invalid_saved_binding={factor} rejected=true provider_calls=0");
    }
    pool.close().await;
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_reserves_before_http_and_blocks_concurrent_callers() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Success, true).await;
    let client = provider.client("default-model");
    let service = Arc::new(
        service_with_anthropic(client.clone())
            .with_usage_sink(Arc::new(PgCompletionSink::new(pool.clone()))),
    );
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let (svc, http) = (service.clone(), client.clone());
    let task = tokio::spawn(async move {
        CompletionRequest::default()
            .call(&svc, &http, context)
            .await
    });
    provider.wait_for_call().await;
    assert_state(&pool, context, "reserved", ESTIMATE, false).await;
    let request = CompletionRequest::default();
    assert!(request
        .call(&service, &client, context)
        .await
        .unwrap_err()
        .to_string()
        .contains("already active"));
    assert!(changed_inputs()[0]
        .1
        .call(&service, &client, context)
        .await
        .is_err());
    assert_eq!(provider.count(), 1);
    provider.release();
    let first = task.await.unwrap().unwrap();
    assert_one_settled_charge(
        &pool,
        context,
        OPERATION,
        CostModel::default().token_micros(100, 10),
    )
    .await;
    assert_eq!(
        request.call(&service, &client, context).await.unwrap(),
        first
    );
    assert_eq!(provider.count(), 1);
    println!("D21 concurrent_blocked=true completed_replay=true provider_calls=1");
    pool.close().await;
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_definitive_rejection_cancels_and_same_id_retry_finalizes() {
    let pool = pg_pool().await;
    let rejected = CompletionProvider::start(ResponseMode::Rejected, false).await;
    let client = rejected.client("default-model");
    let service = service_with_anthropic(client.clone())
        .with_usage_sink(Arc::new(PgCompletionSink::new(pool.clone())));
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let request = CompletionRequest::default();
    assert!(matches!(
        request.call(&service, &client, context).await,
        Err(AiError::Anthropic { status: 400, .. })
    ));
    assert_state(&pool, context, "cancelled", ESTIMATE, false).await;
    assert_eq!(rejected.count(), 1);
    let successful = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = successful.client("default-model");
    request.call(&service, &client, context).await.unwrap();
    assert_one_settled_charge(
        &pool,
        context,
        OPERATION,
        CostModel::default().token_micros(100, 10),
    )
    .await;
    assert_eq!(successful.count(), 1);
    println!(
        "D21 definitive_rejection_cancelled=true same_id_retry=true http_calls=2 billed_rows=1"
    );
    pool.close().await;
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_ambiguous_response_retains_estimate_without_repaying() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Ambiguous, false).await;
    let client = provider.client("default-model");
    let service = service_with_anthropic(client.clone())
        .with_usage_sink(Arc::new(PgCompletionSink::new(pool.clone())));
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let request = CompletionRequest::default();
    assert!(request
        .call(&service, &client, context)
        .await
        .unwrap_err()
        .to_string()
        .contains("outcome is ambiguous"));
    assert_state(&pool, context, "reserved", ESTIMATE, false).await;
    assert!(request.call(&service, &client, context).await.is_err());
    recover_and_settle(&pool, context).await;
    assert!(request
        .call(&service, &client, context)
        .await
        .unwrap_err()
        .to_string()
        .contains("without a replayable result"));
    assert_eq!(provider.count(), 1);
    println!("D21 ambiguous_result_refuses_repay=true provider_calls=1");
    pool.close().await;
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_cancelled_after_http_keeps_conservative_reservation() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Success, true).await;
    let client = provider.client("default-model");
    let service = Arc::new(
        service_with_anthropic(client.clone())
            .with_usage_sink(Arc::new(PgCompletionSink::new(pool.clone()))),
    );
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let (svc, http) = (service.clone(), client.clone());
    let task = tokio::spawn(async move {
        CompletionRequest::default()
            .call(&svc, &http, context)
            .await
    });
    provider.wait_for_call().await;
    assert_state(&pool, context, "reserved", ESTIMATE, false).await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    provider.release();
    assert!(CompletionRequest::default()
        .call(&service, &client, context)
        .await
        .is_err());
    assert_state(&pool, context, "reserved", ESTIMATE, false).await;
    recover_and_settle(&pool, context).await;
    assert!(CompletionRequest::default()
        .call(&service, &client, context)
        .await
        .is_err());
    assert_eq!(provider.count(), 1);
    println!(
        "D21 cancellation_after_complete_http_request=true no_second_call=true provider_calls=1"
    );
    pool.close().await;
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_finalize_failure_keeps_real_reservation() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let mut sink = PgCompletionSink::new(pool.clone());
    sink.fail_finalize = true;
    let service = service_with_anthropic(client.clone()).with_usage_sink(Arc::new(sink));
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let request = CompletionRequest::default();
    assert!(request
        .call(&service, &client, context)
        .await
        .unwrap_err()
        .to_string()
        .contains("injected sink failure before finalize"));
    assert_state(&pool, context, "reserved", ESTIMATE, false).await;
    assert!(request.call(&service, &client, context).await.is_err());
    recover_and_settle(&pool, context).await;
    assert_eq!(provider.count(), 1);
    println!("D21 injected_finalize_failure_retained=true provider_calls=1");
    pool.close().await;
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_closed_pool_reserve_failure_never_calls_http() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let service = service_with_anthropic(client.clone())
        .with_usage_sink(Arc::new(PgCompletionSink::new(pool.clone())));
    pool.close().await;
    assert!(CompletionRequest::default()
        .call(&service, &client, UsageContext::new(None))
        .await
        .is_err());
    assert_eq!(provider.count(), 0);
    println!("D21 actual_closed_pg_pool_reserve_failure=true provider_calls=0");
}

#[tokio::test]
#[ignore = "requires D21-owned fresh fully migrated Postgres"]
async fn pg_completion_public_summary_automatically_uses_input_binding() {
    let pool = pg_pool().await;
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let service = service_with_anthropic(client.clone())
        .with_usage_sink(Arc::new(PgCompletionSink::new(pool.clone())));
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let first = service
        .summarize_text_with_usage_context("synthetic recap", context)
        .await
        .unwrap();
    assert_eq!(
        first,
        service
            .summarize_text_with_usage_context("synthetic recap", context)
            .await
            .unwrap()
    );
    assert!(service
        .summarize_text_with_usage_context("changed synthetic recap", context)
        .await
        .unwrap_err()
        .to_string()
        .contains("completion input changed"));
    assert_one_settled_charge(
        &pool,
        context,
        "anthropic_recap",
        CostModel::default().token_micros(100, 10),
    )
    .await;
    assert_eq!(provider.count(), 1);
    println!("D21 public_summary_same_replays=true changed_rejected=true provider_calls=1");
    pool.close().await;
}
