//! Paid publication loss -> bound backfill -> original finalized replay.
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
