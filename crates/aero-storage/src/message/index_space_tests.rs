//! Real PG namespace, lifecycle, shadow and durable-intent tests. Local vectors
//! only: these do not certify an external provider's model/quality/bill.
use super::{recall_tests::Fixture, MessageRepo};
use crate::{AiJobKind, AiJobRepo};
use aero_common::{EmbeddingSpace, QueryEmbedding};
use pgvector::Vector;

fn vector() -> Vec<f32> {
    let mut v = vec![0.0; 1024];
    v[0] = 1.0;
    v
}
fn space(s: &str) -> EmbeddingSpace {
    EmbeddingSpace::new(s).unwrap()
}
fn query(s: &str) -> QueryEmbedding {
    QueryEmbedding::new(space(s), vector()).unwrap()
}
async fn fixture(label: &str) -> Fixture {
    let f = Fixture::create(label).await;
    f.enroll(f.author, "owner").await;
    f
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn untagged_vectors_are_not_semantic_candidates() {
    let f = fixture("unknown-space").await;
    let msg = f
        .insert_message(f.author, "legacy vector has no known model")
        .await;
    sqlx::query("UPDATE messages SET embedding = $2 WHERE id = $1")
        .bind(msg.id.to_uuid())
        .bind(Vector::from(vector()))
        .execute(&f.pool)
        .await
        .unwrap();
    let repo = MessageRepo::new(f.pool.clone());
    assert!(
        repo.search_vector(f.room, query("test:a"), 10)
            .await
            .unwrap()
            .is_empty(),
        "dimension alone cannot certify a legacy vector's model space"
    );
    assert!(repo
        .search_vector_workspace(f.author, f.workspace, query("test:a"), 10)
        .await
        .unwrap()
        .is_empty());
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn equal_dimensions_do_not_mix_spaces_in_room_or_workspace() {
    let f = fixture("two-spaces").await;
    let foreign = fixture("foreign-space").await;
    let repo = MessageRepo::new(f.pool.clone());
    let a = f.insert_message(f.author, "namespace a").await;
    let b = f.insert_message(f.author, "namespace b").await;
    let other = foreign
        .insert_message(foreign.author, "foreign namespace a")
        .await;
    for (id, ns) in [(a.id, "test:a"), (b.id, "test:b"), (other.id, "test:a")] {
        let snap = repo.get_index_snapshot(id).await.unwrap().unwrap();
        assert!(repo
            .update_embedding_for_space(&snap, vector(), &space(ns))
            .await
            .unwrap());
    }
    for (ns, expected) in [("test:a", a.id), ("test:b", b.id)] {
        let hits = repo.search_vector(f.room, query(ns), 100).await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].message.id, expected);
        let hits = repo
            .search_vector_workspace(f.author, f.workspace, query(ns), 100)
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].message.id, expected);
        assert!(repo
            .search_vector_workspace(f.author, foreign.workspace, query(ns), 100)
            .await
            .unwrap()
            .is_empty());
    }
    assert!(repo
        .search_vector(f.room, query("TEST:A"), 100)
        .await
        .unwrap()
        .is_empty());
    foreign.cleanup().await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn stale_space_writer_cannot_overwrite_new_publication() {
    let f = fixture("space-cas").await;
    let repo = MessageRepo::new(f.pool.clone());
    let msg = f.insert_message(f.author, "space publication fence").await;
    let initial = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(repo
        .update_embedding_for_space(&initial, vector(), &space("test:a"))
        .await
        .unwrap());
    assert!(!repo
        .update_embedding_for_space(&initial, vector(), &space("test:b"))
        .await
        .unwrap());
    let fresh = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(fresh.has_embedding_for_space(&space("test:a")));
    assert!(!fresh.has_embedding_for_space(&space("test:b")));
    assert!(repo
        .update_embedding_for_space(&fresh, vector(), &space("test:b"))
        .await
        .unwrap());
    assert!(repo
        .search_vector(f.room, query("test:a"), 10)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(
        repo.search_vector(f.room, query("test:b"), 10)
            .await
            .unwrap()
            .len(),
        1
    );
    // Legacy writer is not allowed to inherit a new worker's declaration.
    sqlx::query("UPDATE messages SET embedding=$2 WHERE id=$1")
        .bind(msg.id.to_uuid())
        .bind(Vector::from(vec![0.5; 1024]))
        .execute(&f.pool)
        .await
        .unwrap();
    let fresh = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(fresh.has_embedding());
    assert!(!fresh.has_embedding_for_space(&space("test:b")));
    assert!(repo
        .search_vector(f.room, query("test:b"), 10)
        .await
        .unwrap()
        .is_empty());
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn source_change_clears_space_proof_without_bumping_version() {
    let f = fixture("source-proof").await;
    let repo = MessageRepo::new(f.pool.clone());
    let msg = f.insert_message(f.author, "current body").await;
    let initial = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(repo
        .update_embedding_for_space(&initial, vector(), &space("test:a"))
        .await
        .unwrap());
    let fresh = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    let same = repo
        .update_searchable_text(&fresh, fresh.indexed_text())
        .await
        .unwrap()
        .unwrap();
    assert!(same.has_embedding_for_space(&space("test:a")));
    let jobs = AiJobRepo::new(f.pool.clone());
    let job = jobs
        .enqueue(
            AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            None,
            serde_json::json!({"message_version":msg.version}),
        )
        .await
        .unwrap();
    assert!(jobs
        .bind_embedding_intent(job, &same, &space("test:a"))
        .await
        .unwrap());
    assert!(jobs
        .prepare_embedding_source(job, &same, &space("test:a"))
        .await
        .unwrap());
    let folded = repo
        .update_searchable_text(&same, "current body extracted document")
        .await
        .unwrap()
        .unwrap();
    assert!(
        !jobs
            .prepare_embedding_source(job, &folded, &space("test:a"))
            .await
            .unwrap(),
        "preparing cannot retarget an original input after a fold change"
    );
    assert!(!folded.has_embedding());
    assert!(!folded.has_embedding_for_space(&space("test:a")));
    assert_eq!(folded.message().version, msg.version);
    assert!(!repo
        .update_embedding_for_space(&fresh, vector(), &space("test:a"))
        .await
        .unwrap());
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn partition_backfill_preserves_space_proof_and_write_fence() {
    let f = fixture("space-shadow").await;
    let repo = MessageRepo::new(f.pool.clone());
    let msg = f.insert_message(f.author, "shadow provenance").await;
    let initial = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(repo
        .update_embedding_for_space(&initial, vector(), &space("test:a"))
        .await
        .unwrap());
    sqlx::query("SELECT * FROM backfill_messages_partition(5000)")
        .execute(&f.pool)
        .await
        .unwrap();
    let equal: bool = sqlx::query_scalar(
        "SELECT ROW(s.embedding_space,s.embedding_version,s.embedding_input_sha256,s.embedding_write_id) IS NOT DISTINCT FROM ROW(m.embedding_space,m.embedding_version,m.embedding_input_sha256,m.embedding_write_id) FROM messages m JOIN messages_partitioned s ON s.id=m.id AND s.created_at=m.created_at WHERE m.id=$1",
    ).bind(msg.id.to_uuid()).fetch_one(&f.pool).await.unwrap();
    assert!(equal);
    let jobs = AiJobRepo::new(f.pool.clone());
    let job = jobs
        .enqueue(
            AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            None,
            serde_json::json!({}),
        )
        .await
        .unwrap();
    assert!(jobs
        .bind_embedding_intent(job, &initial, &space("test:a"))
        .await
        .unwrap());
    assert!(jobs
        .prepare_embedding_source(job, &initial, &space("test:a"))
        .await
        .unwrap());
    sqlx::query("UPDATE messages_partitioned SET deleted_at=clock_timestamp(),blocks='[]'::jsonb WHERE id=$1")
        .bind(msg.id.to_uuid()).execute(&f.pool).await.unwrap();
    assert!(
        jobs.embedding_source(job).await.unwrap().is_some(),
        "shadow changes must not purge live billing anchors"
    );
    // Same two-pass shape as the cutover artifact; do NOT exchange tables here.
    sqlx::query("UPDATE messages_partitioned s SET blocks=m.blocks,searchable_text=m.searchable_text,deleted_at=m.deleted_at,embedding=m.embedding,embedding_space=m.embedding_space,embedding_version=m.embedding_version,embedding_input_sha256=m.embedding_input_sha256,embedding_write_id=m.embedding_write_id FROM messages m WHERE s.id=m.id AND s.created_at=m.created_at AND m.id=$1")
        .bind(msg.id.to_uuid()).execute(&f.pool).await.unwrap();
    let invalidated: bool =
        sqlx::query_scalar("SELECT embedding IS NULL FROM messages_partitioned WHERE id=$1")
            .bind(msg.id.to_uuid())
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert!(
        invalidated,
        "body reconciliation must not inherit stale proof"
    );
    sqlx::query("UPDATE messages_partitioned s SET embedding=m.embedding,embedding_space=m.embedding_space,embedding_version=m.embedding_version,embedding_input_sha256=m.embedding_input_sha256,embedding_write_id=m.embedding_write_id FROM messages m WHERE s.id=m.id AND s.created_at=m.created_at AND m.id=$1")
        .bind(msg.id.to_uuid()).execute(&f.pool).await.unwrap();
    let equal: bool=sqlx::query_scalar("SELECT s.embedding IS NOT DISTINCT FROM m.embedding AND s.embedding_space IS NOT DISTINCT FROM m.embedding_space AND s.embedding_write_id IS NOT DISTINCT FROM m.embedding_write_id FROM messages m JOIN messages_partitioned s ON m.id=s.id AND m.created_at=s.created_at WHERE m.id=$1")
        .bind(msg.id.to_uuid()).fetch_one(&f.pool).await.unwrap();
    assert!(equal);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn concurrent_jobs_bind_only_one_original_usage_identity() {
    let f = fixture("intent-owner").await;
    let repo = MessageRepo::new(f.pool.clone());
    let jobs = AiJobRepo::new(f.pool.clone());
    let msg = f
        .insert_message(f.author, "one original paid operation")
        .await;
    let snap = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    let payload = serde_json::json!({"message_version":msg.version});
    let j1 = jobs
        .enqueue(
            AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            None,
            payload.clone(),
        )
        .await
        .unwrap();
    let j2 = jobs
        .enqueue(
            AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            Some(f.workspace.to_uuid()),
            payload,
        )
        .await
        .unwrap();
    let ns = space("test:a");
    let (a, b) = tokio::join!(
        jobs.bind_embedding_intent(j1, &snap, &ns),
        jobs.bind_embedding_intent(j2, &snap, &ns)
    );
    assert_ne!(a.unwrap(), b.unwrap());
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ai_jobs WHERE target_id=$1 AND embedding_key IS NOT NULL",
    )
    .bind(msg.id.to_uuid())
    .fetch_one(&f.pool)
    .await
    .unwrap();
    assert_eq!(count, 1);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn backfill_reuses_completed_root_preserves_global_bucket_and_dead_limit() {
    let f = fixture("intent-repair").await;
    let repo = MessageRepo::new(f.pool.clone());
    let jobs = AiJobRepo::new(f.pool.clone());
    let ns = space("test:a");
    let msg = f
        .insert_message(f.author, "repair without a new paid key")
        .await;
    let snap = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(jobs
        .enqueue_embedding_index(&snap, &ns, Some(f.workspace.to_uuid()), false, 5)
        .await
        .unwrap()
        .is_none());
    let original = jobs
        .enqueue(
            AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            None,
            serde_json::json!({"message_version":msg.version}),
        )
        .await
        .unwrap();
    assert!(jobs
        .bind_embedding_intent(original, &snap, &ns)
        .await
        .unwrap());
    jobs.complete(
        original,
        serde_json::json!({"updated":false,"usage_accounted":true}),
    )
    .await
    .unwrap();
    assert_eq!(
        jobs.enqueue_embedding_index(&snap, &ns, Some(f.workspace.to_uuid()), false, 5)
            .await
            .unwrap(),
        Some(original)
    );
    let bucket: Option<uuid::Uuid> =
        sqlx::query_scalar("SELECT workspace_id FROM ai_jobs WHERE id=$1")
            .bind(uuid::Uuid::from_u128(original.0))
            .fetch_one(&f.pool)
            .await
            .unwrap();
    assert!(
        bucket.is_none(),
        "legacy global charge/admission bucket is not retargeted"
    );
    assert!(jobs
        .prepare_embedding_source(original, &snap, &ns)
        .await
        .unwrap());
    sqlx::query(r#"UPDATE ai_jobs SET status='dead', attempts=5, finished_at=now()-interval '60 days',payload=payload || '{"private_legacy_input":"old private source"}'::jsonb,result='{"text":"old private source"}'::jsonb,error='old provider text' WHERE id=$1"#)
        .bind(uuid::Uuid::from_u128(original.0)).execute(&f.pool).await.unwrap();
    assert!(jobs
        .enqueue_embedding_index(&snap, &ns, None, true, 5)
        .await
        .unwrap()
        .is_none());
    jobs.sweep_terminal_before(time::OffsetDateTime::now_utc() - time::Duration::days(50))
        .await
        .unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_jobs WHERE id=$1")
        .bind(uuid::Uuid::from_u128(original.0))
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(count, 1, "sweep must not erase the stable operation anchor");
    let clean: bool=sqlx::query_scalar("SELECT NOT(payload ? 'private_legacy_input') AND result IS NULL AND error IS NULL FROM ai_jobs WHERE id=$1")
        .bind(uuid::Uuid::from_u128(original.0)).fetch_one(&f.pool).await.unwrap();
    assert!(
        clean,
        "retained anchors must not pin arbitrary legacy plaintext"
    );
    assert_eq!(
        jobs.embedding_source(original).await.unwrap(),
        Some(super::index::text_fingerprint(snap.indexed_text()))
    );
    let scan = repo
        .list_without_embedding(&ns, true, 5, 500)
        .await
        .unwrap();
    assert!(
        !scan.iter().any(|m| m.id == msg.id),
        "dead anchors cannot starve later candidates"
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn recall_removes_body_derived_job_bindings_and_late_bind_is_refused() {
    let f = fixture("intent-purge").await;
    let repo = MessageRepo::new(f.pool.clone());
    let jobs = AiJobRepo::new(f.pool.clone());
    let ns = space("test:a");
    let msg = f.insert_message(f.author, "terminal intent body").await;
    let snap = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    let job = jobs
        .enqueue(
            AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            None,
            serde_json::json!({"message_version":msg.version}),
        )
        .await
        .unwrap();
    assert!(jobs.bind_embedding_intent(job, &snap, &ns).await.unwrap());
    assert!(jobs
        .prepare_embedding_source(job, &snap, &ns)
        .await
        .unwrap());
    repo.recall_outboxed_authorized(msg.id, f.author, time::Duration::ZERO, None)
        .await
        .unwrap()
        .unwrap();
    let clean: bool=sqlx::query_scalar("SELECT embedding_key IS NULL AND NOT(payload ? 'embedding_body_sha256') AND NOT(payload ? 'embedding_source_sha256') FROM ai_jobs WHERE id=$1")
        .bind(uuid::Uuid::from_u128(job.0)).fetch_one(&f.pool).await.unwrap();
    assert!(clean);
    assert!(!jobs.bind_embedding_intent(job, &snap, &ns).await.unwrap());
    f.cleanup().await;
}
