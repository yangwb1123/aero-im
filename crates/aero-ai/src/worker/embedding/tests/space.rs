//! Paid publication loss, historical empty-source repair and stable replay.
use super::*;

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn bound_backfill_reuses_paid_result_after_competing_space_publication() {
    let f = Fixture::create("space-repair").await;
    let provider = Arc::new(PausedPaidEmbedder::default());
    let service = Arc::new(f.service(provider.clone()));
    let ns = service.embedding_space().unwrap();
    let worker = AiWorker::new(service);
    let other_worker = worker.clone();
    let job = f.job.clone();
    let running = tokio::spawn(async move { other_worker.process(job).await });
    await_started(&provider.started).await;
    let repo = MessageRepo::new(f.pool.clone());
    let snap = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    assert!(
        tokio::time::timeout(
            Duration::from_secs(5),
            repo.update_embedding_for_space(
                &snap,
                vec![0.75; EMBED_DIM],
                &aero_common::EmbeddingSpace::new("other-provider:model").unwrap()
            )
        )
        .await
        .unwrap()
        .unwrap(),
        "binding cannot hold a message lock across provider I/O"
    );
    provider.resume.add_permits(1);
    let result = tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(result["updated"], false);
    assert_eq!(f.usage_state().await.0, "ready");
    let jobs = AiJobRepo::new(f.pool.clone());
    jobs.complete(f.job.id, result).await.unwrap();
    let snap = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    assert!(!snap.has_embedding_for_space(&ns));
    assert_eq!(
        jobs.enqueue_embedding_index(
            &snap,
            &ns,
            Some(f.workspace.to_uuid()),
            false,
            crate::worker::MAX_ATTEMPTS
        )
        .await
        .unwrap(),
        Some(f.job.id)
    );
    let claimed = jobs.claim(1).await.unwrap();
    assert_eq!(claimed.len(), 1);
    assert_eq!(claimed[0].id, f.job.id);
    let repaired = tokio::time::timeout(Duration::from_secs(5), worker.process(claimed[0].clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(repaired["updated"], true);
    assert_eq!(
        provider.calls.load(Ordering::Relaxed),
        1,
        "backfill must not mint a second paid operation"
    );
    assert!(repo
        .get_index_snapshot(f.message)
        .await
        .unwrap()
        .unwrap()
        .has_embedding_for_space(&ns));
    f.finish(repaired).await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn unknown_historical_source_is_rebuilt_before_certifying_current_body() {
    let f = Fixture::create("legacy-source-repair").await;
    sqlx::query(
        "UPDATE messages SET searchable_text='stale unrelated historical body' WHERE id=$1",
    )
    .bind(f.message.to_uuid())
    .execute(&f.pool)
    .await
    .unwrap();
    let provider = Arc::new(PausedPaidEmbedder::default());
    let worker = AiWorker::new(Arc::new(f.service(provider.clone())));
    let job = f.job.clone();
    let running = tokio::spawn(async move { worker.process(job).await });
    await_started(&provider.started).await;
    let repo = MessageRepo::new(f.pool.clone());
    let repaired = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    assert_eq!(
        repaired.indexed_text(),
        repaired.message().searchable_text()
    );
    assert_eq!(repaired.indexed_text(), "old body");
    provider.resume.add_permits(1);
    let result = tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(result["updated"], true);
    assert_eq!(provider.calls.load(Ordering::Relaxed), 1);
    f.finish(result).await;
    f.cleanup().await;
}

async fn rebuild_empty_source(workspace_job: bool) {
    let f = Fixture::create_in_bucket("empty-source", workspace_job).await;
    sqlx::query("UPDATE messages SET searchable_text='' WHERE id=$1")
        .bind(f.message.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    let repo = MessageRepo::new(f.pool.clone());
    let before = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    assert_eq!(before.message().searchable_text(), "old body");
    assert!(before.indexed_text().is_empty());
    assert!(!before.has_index_provenance());
    let provider = Arc::new(PausedPaidEmbedder::default());
    // Pre-release: old code must fail on its explicit `empty` result, not on a
    // provider handshake timeout. Both versions see exactly the same fixture.
    provider.resume.add_permits(1);
    let service = Arc::new(f.service(provider.clone()));
    let space = service.embedding_space().unwrap();
    let worker = AiWorker::new(service);
    let result = tokio::time::timeout(Duration::from_secs(5), worker.process(f.job.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["updated"], true, "nonempty current body: {result}");
    assert_eq!(provider.calls.load(Ordering::Relaxed), 1);
    let after = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    assert_eq!(after.indexed_text(), before.message().searchable_text());
    assert_eq!(after.message().version, before.message().version);
    assert_eq!(after.body_sha256(), before.body_sha256());
    assert!(after.has_embedding_for_space(&space));
    let stored: (
        uuid::Uuid,
        Option<uuid::Uuid>,
        i32,
        String,
        serde_json::Value,
    ) = sqlx::query_as(
        "SELECT id,workspace_id,attempts,embedding_key,payload FROM ai_jobs WHERE target_id=$1",
    )
    .bind(f.message.to_uuid())
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(stored.0, uuid::Uuid::from_u128(f.job.id.0));
    assert_eq!(stored.1, f.job.workspace_id);
    assert_eq!(stored.2, f.job.attempts);
    assert_eq!(stored.3, before.embedding_key(&space));
    assert_eq!(
        stored.4["embedding_source_sha256"],
        aero_storage::message::index::text_fingerprint(after.indexed_text())
    );
    let usage: (i64, Option<uuid::Uuid>, String, String) = sqlx::query_as(
        "SELECT count(*) OVER (),workspace_id,status,outcome_kind FROM ai_usage_outbox WHERE usage_id=$1",
    )
    .bind(f.usage_id())
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(
        usage,
        (
            1,
            f.job.workspace_id,
            "ready".into(),
            "embedding_f32_v2".into()
        )
    );
    // A done, currently published intent is not a new paid operation either.
    f.finish(result).await;
    assert_eq!(
        worker.process(f.job.clone()).await.unwrap()["skipped"],
        "already_embedded"
    );
    assert_eq!(provider.calls.load(Ordering::Relaxed), 1);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn empty_source_current_body_rebuild_preserves_workspace_bucket() {
    rebuild_empty_source(true).await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn empty_source_current_body_rebuild_preserves_global_bucket() {
    rebuild_empty_source(false).await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn empty_source_truly_empty_body_has_no_provider_or_usage() {
    let f = Fixture::create("empty-source-control").await;
    sqlx::query("UPDATE messages SET blocks=$2,searchable_text='' WHERE id=$1")
        .bind(f.message.to_uuid())
        .bind(serde_json::to_value(vec![Block::text(" \n\t ")]).unwrap())
        .execute(&f.pool)
        .await
        .unwrap();
    let provider = Arc::new(PausedPaidEmbedder::default());
    let worker = AiWorker::new(Arc::new(f.service(provider.clone())));
    let result = tokio::time::timeout(Duration::from_secs(5), worker.process(f.job.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["skipped"], "empty");
    assert_eq!(result["updated"], false);
    assert_eq!(provider.calls.load(Ordering::Relaxed), 0);
    let usage: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_usage_outbox WHERE usage_id=$1")
        .bind(f.usage_id())
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(usage, 0);
    let bound: bool =
        sqlx::query_scalar("SELECT embedding_key IS NOT NULL FROM ai_jobs WHERE id=$1")
            .bind(uuid::Uuid::from_u128(f.job.id.0))
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert!(!bound);
    f.finish(result).await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn empty_source_cancelled_install_replays_original_paid_result() {
    let f = Fixture::create("empty-source-write-replay").await;
    sqlx::query("UPDATE messages SET searchable_text='' WHERE id=$1")
        .bind(f.message.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    let provider = Arc::new(PausedPaidEmbedder::default());
    let service = Arc::new(f.service(provider.clone()));
    let space = service.embedding_space().unwrap();
    let worker = AiWorker::new(service);
    let runner = worker.clone();
    let job = f.job.clone();
    let running = tokio::spawn(async move { runner.process(job).await });
    await_started(&provider.started).await;
    let repo = MessageRepo::new(f.pool.clone());
    assert_eq!(
        repo.get_index_snapshot(f.message)
            .await
            .unwrap()
            .unwrap()
            .indexed_text(),
        "old body"
    );
    assert_eq!(f.usage_state().await.0, "reserved");
    let mut tx = f.pool.begin().await.unwrap();
    let locker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM messages WHERE id=$1 FOR UPDATE")
        .bind(f.message.to_uuid())
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    provider.resume.add_permits(1);
    let writer: i32 = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let writers: Vec<i32> = sqlx::query_scalar(
                "SELECT pid FROM pg_stat_activity WHERE datname=current_database()
                 AND usename=current_user AND wait_event_type='Lock'
                 AND $1=ANY(pg_blocking_pids(pid))
                 AND query LIKE '%UPDATE messages SET embedding%'",
            )
            .bind(locker)
            .fetch_all(&f.pool)
            .await
            .unwrap();
            if let [writer] = writers.as_slice() {
                break *writer;
            }
            assert!(
                writers.len() <= 1,
                "cancel only this fixture's exact writer"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let saved: serde_json::Value = sqlx::query_scalar(
        "SELECT outcome_json FROM ai_usage_outbox WHERE usage_id=$1 AND status='ready'",
    )
    .bind(f.usage_id())
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(
        saved["input"]["text_sha256"],
        aero_storage::message::index::text_fingerprint("old body")
    );
    // Prove the observed owned writer remains blocked, rather than cancelling
    // on a scheduling guess. No lock spans provider I/O: we took it afterwards.
    tokio::time::sleep(Duration::from_secs(2)).await;
    let still_waiting: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1
         AND datname=current_database() AND usename=current_user AND wait_event_type='Lock'
         AND $2=ANY(pg_blocking_pids(pid)) AND query LIKE '%UPDATE messages SET embedding%')",
    )
    .bind(writer)
    .bind(locker)
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert!(still_waiting);
    assert!(!running.is_finished());
    assert_eq!(f.usage_state().await.0, "ready");
    let cancelled: bool = sqlx::query_scalar("SELECT pg_cancel_backend($1)")
        .bind(writer)
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert!(cancelled);
    assert!(tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .is_err());
    tx.rollback().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), worker.process(f.job.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["updated"], true);
    assert_eq!(provider.calls.load(Ordering::Relaxed), 1);
    assert!(repo
        .get_index_snapshot(f.message)
        .await
        .unwrap()
        .unwrap()
        .has_embedding_for_space(&space));
    let replayed: (i64, serde_json::Value) = sqlx::query_as(
        "SELECT count(*) OVER (),outcome_json FROM ai_usage_outbox WHERE usage_id=$1",
    )
    .bind(f.usage_id())
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(replayed, (1, saved));
    let jobs: (i64, uuid::Uuid, i32) =
        sqlx::query_as("SELECT count(*) OVER (),id,attempts FROM ai_jobs WHERE target_id=$1")
            .bind(f.message.to_uuid())
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert_eq!(jobs, (1, uuid::Uuid::from_u128(f.job.id.0), f.job.attempts));
    f.finish(result).await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn empty_source_concurrent_edit_during_extraction_stops_before_spend() {
    let f = Fixture::create("empty-source-extract-edit").await;
    sqlx::query("UPDATE messages SET blocks=$2,searchable_text='' WHERE id=$1")
        .bind(f.message.to_uuid())
        .bind(
            serde_json::to_value(vec![Block::File {
                blob_id: BlobId::new(),
                kind: FileKind::Document,
                size: 23,
                name: "old.txt".into(),
            }])
            .unwrap(),
        )
        .execute(&f.pool)
        .await
        .unwrap();
    let provider = Arc::new(PausedPaidEmbedder::default());
    provider.resume.add_permits(1);
    let store = Arc::new(PausedBlobStore {
        started: Semaphore::new(0),
        resume: Semaphore::new(0),
    });
    let worker = AiWorker::new(Arc::new(
        f.service(provider.clone()).with_blob_store(store.clone()),
    ));
    let job = f.job.clone();
    let running = tokio::spawn(async move { worker.process(job).await });
    await_started(&store.started).await;
    let repo = MessageRepo::new(f.pool.clone());
    tokio::time::timeout(
        Duration::from_secs(5),
        repo.edit_outboxed_system(f.message, vec![Block::text("new body")], 1, None, None),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    store.resume.add_permits(1);
    let result = tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(result["skipped"], "content_changed");
    assert_eq!(provider.calls.load(Ordering::Relaxed), 0);
    let snapshot = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    assert_eq!(snapshot.indexed_text(), "new body");
    assert!(!snapshot.has_embedding());
    let usage: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_usage_outbox WHERE usage_id=$1")
        .bind(f.usage_id())
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(usage, 0);
    f.finish(result).await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn empty_source_mismatched_prepared_fold_cannot_authorize_paid_input() {
    let f = Fixture::create("empty-source-prepared-mismatch").await;
    let provider = Arc::new(PausedPaidEmbedder::default());
    provider.resume.add_permits(1);
    let service = Arc::new(f.service(provider.clone()));
    let space = service.embedding_space().unwrap();
    let repo = MessageRepo::new(f.pool.clone());
    let jobs = AiJobRepo::new(f.pool.clone());
    let original = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    let folded = repo
        .update_searchable_text(&original, "old body verified document fold")
        .await
        .unwrap()
        .unwrap();
    assert!(jobs
        .bind_embedding_intent(f.job.id, &folded, &space)
        .await
        .unwrap());
    assert!(jobs
        .prepare_embedding_source(f.job.id, &folded, &space)
        .await
        .unwrap());
    sqlx::query("UPDATE messages SET searchable_text='' WHERE id=$1")
        .bind(f.message.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    let worker = AiWorker::new(service);
    let result = tokio::time::timeout(Duration::from_secs(5), worker.process(f.job.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["skipped"], "source_changed");
    assert_eq!(provider.calls.load(Ordering::Relaxed), 0);
    assert_eq!(
        jobs.embedding_source(f.job.id).await.unwrap(),
        Some(aero_storage::message::index::text_fingerprint(
            folded.indexed_text()
        ))
    );
    let fresh = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    assert_eq!(fresh.indexed_text(), "old body");
    assert!(!fresh.has_embedding());
    let usage: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_usage_outbox WHERE usage_id=$1")
        .bind(f.usage_id())
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(usage, 0);
    f.finish(result).await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn empty_source_paid_anchors_refuse_incompatible_and_ambiguous_repayment() {
    for state in ["changed-input", "legacy-schema", "active", "expired"] {
        let f = Fixture::create("empty-source-paid-anchor").await;
        let provider = Arc::new(PausedPaidEmbedder::default());
        provider.resume.add_permits(1);
        let service = Arc::new(f.service(provider.clone()));
        let context = UsageContext::for_job(f.job.id, f.job.workspace_id);
        let expected_error = if state == "changed-input" {
            service
                .embed_text_with_context("historical other input", context, "voyage_embed_document")
                .await
                .unwrap();
            "embedding input changed"
        } else {
            let repo = AiUsageRepo::new(f.pool.clone());
            let now = time::OffsetDateTime::now_utc();
            let at = if state == "expired" {
                now - time::Duration::minutes(10)
            } else {
                now
            };
            let charge = UsageCharge {
                usage_id: f.usage_id(),
                workspace_id: f.job.workspace_id,
                kind: "embed".into(),
                cost_micros: 1_000,
                outcome_kind: Some(
                    if state == "legacy-schema" {
                        "embedding_f32_v1"
                    } else {
                        "embedding_f32_v2"
                    }
                    .into(),
                ),
            };
            let aero_storage::UsageReserveOutcome::Reserved(reservation) = repo
                .reserve(&charge, at, time::Duration::minutes(5))
                .await
                .unwrap()
            else {
                panic!("original operation must reserve once")
            };
            match state {
                "legacy-schema" => {
                    repo.finalize(
                        reservation,
                        1_000,
                        Some(&aero_storage::UsageOutcome {
                            kind: "embedding_f32_v1".into(),
                            payload: serde_json::json!({"values": vec![0.5; EMBED_DIM]}),
                        }),
                        now,
                    )
                    .await
                    .unwrap();
                    "reused with a different payload"
                }
                "active" => "reservation is already active",
                "expired" => "finalized without a replayable result",
                _ => unreachable!(),
            }
        };
        let calls = provider.calls.load(Ordering::Relaxed);
        sqlx::query("UPDATE messages SET searchable_text='' WHERE id=$1")
            .bind(f.message.to_uuid())
            .execute(&f.pool)
            .await
            .unwrap();
        let worker = AiWorker::new(service);
        for _ in 0..2 {
            let error = tokio::time::timeout(Duration::from_secs(5), worker.process(f.job.clone()))
                .await
                .unwrap()
                .unwrap_err();
            assert!(
                error.to_string().contains(expected_error),
                "{state}: {error}"
            );
            assert_eq!(provider.calls.load(Ordering::Relaxed), calls);
        }
        let usage: (i64, uuid::Uuid, Option<uuid::Uuid>, String) = sqlx::query_as(
            "SELECT count(*) OVER (),usage_id,workspace_id,status FROM ai_usage_outbox WHERE usage_id=$1",
        ).bind(f.usage_id()).fetch_one(&f.pool).await.unwrap();
        assert_eq!(
            (usage.0, usage.1, usage.2),
            (1, f.usage_id(), f.job.workspace_id)
        );
        assert_eq!(
            usage.3,
            if state == "active" {
                "reserved"
            } else {
                "ready"
            }
        );
        let job: (i64, uuid::Uuid) =
            sqlx::query_as("SELECT count(*) OVER (),id FROM ai_jobs WHERE target_id=$1")
                .bind(f.message.to_uuid())
                .fetch_one(&f.pool)
                .await
                .unwrap();
        assert_eq!(job, (1, uuid::Uuid::from_u128(f.job.id.0)));
        assert!(!MessageRepo::new(f.pool.clone())
            .has_embedding(f.message)
            .await
            .unwrap());
        f.cleanup().await;
    }
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; idle queue; serial"]
async fn prepared_fold_survives_unavailable_extraction_without_changing_paid_input() {
    let f = Fixture::create("prepared-source-replay").await;
    let provider = Arc::new(PausedPaidEmbedder::default());
    let service = Arc::new(f.service(provider.clone()));
    let ns = service.embedding_space().unwrap();
    let repo = MessageRepo::new(f.pool.clone());
    let jobs = AiJobRepo::new(f.pool.clone());
    let initial = repo.get_index_snapshot(f.message).await.unwrap().unwrap();
    let folded = repo
        .update_searchable_text(&initial, "old body verified document fold")
        .await
        .unwrap()
        .unwrap();
    assert!(jobs
        .bind_embedding_intent(f.job.id, &folded, &ns)
        .await
        .unwrap());
    assert!(jobs
        .prepare_embedding_source(f.job.id, &folded, &ns)
        .await
        .unwrap());
    let worker = AiWorker::new(service);
    let job = f.job.clone();
    let running = tokio::spawn(async move { worker.process(job).await });
    await_started(&provider.started).await;
    assert_eq!(
        repo.get_index_snapshot(f.message)
            .await
            .unwrap()
            .unwrap()
            .indexed_text(),
        folded.indexed_text()
    );
    provider.resume.add_permits(1);
    let result = tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(result["updated"], true);
    assert_eq!(provider.calls.load(Ordering::Relaxed), 1);
    f.finish(result).await;
    f.cleanup().await;
}
