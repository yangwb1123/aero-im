//! Real PG message/queue/usage drills with controlled local provider/blob seams.
//! No external provider, production DB, broad TRUNCATE or runtime-singleton edit.

use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

use aero_common::{BlobId, Block, FileKind, MessageId, ParticipantId, RoomKind, WorkspaceId};
use aero_storage::{
    AiJob, AiJobKind, AiJobRepo, AiUsageRepo, BlobStore, BlobStoreError, MessageRepo, NewMessage,
    ParticipantRepo, RoomRepo, UsageCharge, WorkspaceRepo,
};
use sqlx::PgPool;
use tokio::sync::Semaphore;

use crate::embed::{Embedder, EMBED_DIM};
use crate::error::Result;
use crate::service::AiService;
use crate::transcribe::StubTranscriber;
use crate::usage::{
    UsageContext, UsageEvent, UsageOutcome, UsagePersistOutcome, UsageReservation,
    UsageReserveOutcome, UsageSink,
};
use crate::worker::{AiWorker, JobProcessor};

mod space;

struct PgDrillSink(AiUsageRepo);

#[async_trait::async_trait]
impl UsageSink for PgDrillSink {
    async fn reserve(&self, event: UsageEvent) -> std::result::Result<UsageReserveOutcome, String> {
        let stored = self
            .0
            .reserve(
                &UsageCharge {
                    usage_id: event.usage_id,
                    workspace_id: event.workspace,
                    kind: event.kind,
                    cost_micros: i64::try_from(event.micros).map_err(|e| e.to_string())?,
                    outcome_kind: event.outcome_kind,
                },
                time::OffsetDateTime::now_utc(),
                time::Duration::minutes(5),
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(match stored {
            aero_storage::UsageReserveOutcome::Reserved(r) => {
                UsageReserveOutcome::Acquired(UsageReservation {
                    usage_id: r.usage_id,
                    token: r.reservation_token,
                })
            }
            aero_storage::UsageReserveOutcome::InFlight => UsageReserveOutcome::InFlight,
            aero_storage::UsageReserveOutcome::Finalized(outcome) => {
                UsageReserveOutcome::AlreadyFinalized(outcome.map(|o| UsageOutcome {
                    kind: o.kind,
                    payload: o.payload,
                }))
            }
            aero_storage::UsageReserveOutcome::Recovered => {
                UsageReserveOutcome::AlreadyFinalized(None)
            }
        })
    }
    async fn finalize(
        &self,
        r: UsageReservation,
        micros: u64,
        outcome: Option<UsageOutcome>,
    ) -> std::result::Result<UsagePersistOutcome, String> {
        let stored = outcome.map(|o| aero_storage::UsageOutcome {
            kind: o.kind,
            payload: o.payload,
        });
        let result = self
            .0
            .finalize(
                aero_storage::UsageReservation {
                    usage_id: r.usage_id,
                    reservation_token: r.token,
                },
                i64::try_from(micros).map_err(|e| e.to_string())?,
                stored.as_ref(),
                time::OffsetDateTime::now_utc(),
            )
            .await
            .map_err(|e| e.to_string())?;
        Ok(match result {
            aero_storage::UsageFinalizeOutcome::Finalized => UsagePersistOutcome::Inserted,
            aero_storage::UsageFinalizeOutcome::Duplicate => UsagePersistOutcome::Duplicate,
        })
    }
    async fn cancel(&self, r: UsageReservation) -> std::result::Result<bool, String> {
        self.0
            .cancel(
                aero_storage::UsageReservation {
                    usage_id: r.usage_id,
                    reservation_token: r.token,
                },
                time::OffsetDateTime::now_utc(),
            )
            .await
            .map_err(|e| e.to_string())
    }
}

struct PausedPaidEmbedder {
    calls: AtomicUsize,
    started: Semaphore,
    resume: Semaphore,
}

impl Default for PausedPaidEmbedder {
    fn default() -> Self {
        Self {
            calls: AtomicUsize::new(0),
            started: Semaphore::new(0),
            resume: Semaphore::new(0),
        }
    }
}

#[async_trait::async_trait]
impl Embedder for PausedPaidEmbedder {
    async fn embed_one(&self, text: &str) -> Result<Vec<f32>> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        self.started.add_permits(1);
        self.resume.acquire().await.unwrap().forget();
        Ok(vec![if text == "old body" { 0.5 } else { 0.25 }; EMBED_DIM])
    }
    fn dim(&self) -> usize {
        EMBED_DIM
    }
    fn model_id(&self) -> &'static str {
        "paused-paid-test"
    }
    fn is_paid_provider(&self) -> bool {
        true
    }
}

struct Fixture {
    pool: PgPool,
    workspace: WorkspaceId,
    actor: ParticipantId,
    message: MessageId,
    job: AiJob,
}

impl Fixture {
    async fn create(label: &str) -> Self {
        Self::create_in_bucket(label, true).await
    }
    async fn create_in_bucket(label: &str, workspace_job: bool) -> Self {
        let url = std::env::var("DATABASE_URL")
            .expect("DATABASE_URL must name a migrated THROWAWAY database");
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(8)
            .connect(&url)
            .await
            .unwrap();
        let actor = ParticipantRepo::new(pool.clone())
            .create_human(aero_storage::participant::NewHuman {
                email: format!("embed-{label}-{}@test.local", ParticipantId::new()),
                display_name: format!("Embedding {label}"),
                password_hash: "unused-test-hash".into(),
            })
            .await
            .unwrap()
            .id;
        let workspace = WorkspaceRepo::new(pool.clone())
            .create(
                format!("Embedding {label}"),
                format!("embed-{label}-{}", WorkspaceId::new()),
                actor,
            )
            .await
            .unwrap()
            .id;
        let room = RoomRepo::new(pool.clone())
            .create_in_workspace(
                workspace,
                RoomKind::Group,
                Some(format!("embed-{label}")),
                actor,
            )
            .await
            .unwrap()
            .id;
        let message = MessageRepo::new(pool.clone())
            .insert_outboxed(
                NewMessage {
                    room_id: room,
                    sender_id: actor,
                    blocks: vec![Block::text("old body")],
                    reply_to: None,
                    metadata: serde_json::Value::Null,
                    expires_at: None,
                },
                None,
                vec![],
                None,
            )
            .await
            .unwrap()
            .message()
            .id;
        let queue = AiJobRepo::new(pool.clone());
        let id = queue
            .enqueue(
                AiJobKind::Embed,
                Some(message.to_uuid()),
                workspace_job.then(|| workspace.to_uuid()),
                serde_json::json!({"room_id": room.to_string()}),
            )
            .await
            .unwrap();
        let claimed = queue.claim(1).await.unwrap();
        assert_eq!(
            claimed.len(),
            1,
            "run these drills serially on an otherwise idle disposable queue"
        );
        let job = claimed.into_iter().next().unwrap();
        assert_eq!(job.id, id);
        Self {
            pool,
            workspace,
            actor,
            message,
            job,
        }
    }
    fn service(&self, embedder: Arc<dyn Embedder + Send + Sync>) -> AiService {
        AiService::new(
            None,
            embedder,
            Arc::new(StubTranscriber),
            AiJobRepo::new(self.pool.clone()),
            MessageRepo::new(self.pool.clone()),
            RoomRepo::new(self.pool.clone()),
            None,
        )
        .with_usage_sink(Arc::new(PgDrillSink(AiUsageRepo::new(self.pool.clone()))))
    }
    fn usage_id(&self) -> uuid::Uuid {
        UsageContext::for_job(self.job.id, self.job.workspace_id)
            .operation_id("voyage_embed_document")
    }
    async fn usage_state(&self) -> (String, Option<String>, i64) {
        sqlx::query_as(
            "SELECT status, outcome_kind, cost_micros FROM ai_usage_outbox WHERE usage_id = $1",
        )
        .bind(self.usage_id())
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }
    async fn finish(&self, result: serde_json::Value) {
        AiJobRepo::new(self.pool.clone())
            .complete(self.job.id, result)
            .await
            .unwrap();
        let status: String = sqlx::query_scalar("SELECT status FROM ai_jobs WHERE id = $1")
            .bind(uuid::Uuid::from_u128(self.job.id.0))
            .fetch_one(&self.pool)
            .await
            .unwrap();
        assert_eq!(status, "done");
    }
    async fn cleanup(&self) {
        sqlx::query("DELETE FROM ai_jobs WHERE id = $1")
            .bind(uuid::Uuid::from_u128(self.job.id.0))
            .execute(&self.pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM ai_usage_outbox WHERE usage_id = $1")
            .bind(self.usage_id())
            .execute(&self.pool)
            .await
            .unwrap();
        let mut tx = self.pool.begin().await.unwrap();
        sqlx::query("SELECT aero_lock_all_membership_governance()")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE")
            .bind(self.workspace.to_uuid())
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        // rooms.workspace_id is RESTRICT, not cascading. Cleanup must remove
        // these fixture-owned rooms before deleting their workspace.
        sqlx::query("DELETE FROM rooms WHERE workspace_id = $1")
            .bind(self.workspace.to_uuid())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("DELETE FROM workspaces WHERE id = $1")
            .bind(self.workspace.to_uuid())
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("DELETE FROM participants WHERE id = $1")
            .bind(self.actor.to_uuid())
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
}

async fn await_started(semaphore: &Semaphore) {
    tokio::time::timeout(Duration::from_secs(5), semaphore.acquire())
        .await
        .unwrap()
        .unwrap()
        .forget();
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied; idle queue; run serially"]
async fn worker_paid_result_after_edit_is_accounted_but_never_installed_or_rebound() {
    let fixture = Fixture::create("paid-edit").await;
    let provider = Arc::new(PausedPaidEmbedder::default());
    let worker = AiWorker::new(Arc::new(fixture.service(provider.clone())));
    let running_worker = worker.clone();
    let job = fixture.job.clone();
    let running = tokio::spawn(async move { running_worker.process(job).await });
    await_started(&provider.started).await;
    assert_eq!(
        fixture.usage_state().await.0,
        "reserved",
        "reserve committed before provider entry"
    );
    let messages = MessageRepo::new(fixture.pool.clone());
    let edited = messages
        .edit_outboxed_system(
            fixture.message,
            vec![Block::text("new body")],
            1,
            None,
            None,
        )
        .await
        .unwrap()
        .unwrap();
    provider.resume.add_permits(1);
    let result = tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(result["updated"], false);
    assert!(!messages.has_embedding(fixture.message).await.unwrap());
    let (status, kind, micros) = fixture.usage_state().await;
    assert_eq!(status, "ready");
    assert_eq!(kind.as_deref(), Some("embedding_f32_v2"));
    assert!(
        micros > 0,
        "the provider did succeed, despite losing the index CAS"
    );
    let obsolete = worker.process(fixture.job.clone()).await.unwrap();
    assert_eq!(obsolete["skipped"], "duplicate_or_obsolete_intent");
    assert_eq!(
        provider.calls.load(Ordering::Relaxed),
        1,
        "retry cannot pay for changed content under the old job"
    );
    let mut versioned = fixture.job.clone();
    versioned.payload["message_version"] = serde_json::json!(1);
    assert_eq!(
        worker.process(versioned).await.unwrap()["skipped"],
        "obsolete_version"
    );
    assert_eq!(
        messages
            .get(fixture.message)
            .await
            .unwrap()
            .unwrap()
            .version,
        edited.message.version
    );
    fixture.finish(result).await;
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied; idle queue; run serially"]
async fn worker_paid_result_replays_after_cancelled_index_write_without_second_call() {
    let fixture = Fixture::create("paid-write-retry").await;
    let provider = Arc::new(PausedPaidEmbedder::default());
    let worker = AiWorker::new(Arc::new(fixture.service(provider.clone())));
    let running_worker = worker.clone();
    let job = fixture.job.clone();
    let running = tokio::spawn(async move { running_worker.process(job).await });
    await_started(&provider.started).await;
    let mut tx = fixture.pool.begin().await.unwrap();
    let locker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM messages WHERE id = $1 FOR UPDATE")
        .bind(fixture.message.to_uuid())
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    provider.resume.add_permits(1);
    let writer: i32 = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let writers: Vec<i32> = sqlx::query_scalar(
                "SELECT pid FROM pg_stat_activity WHERE wait_event_type = 'Lock'
                   AND $1 = ANY(pg_blocking_pids(pid))
                   AND query LIKE '%UPDATE messages SET embedding%'",
            )
            .bind(locker)
            .fetch_all(&fixture.pool)
            .await
            .unwrap();
            if let [writer] = writers.as_slice() {
                break *writer;
            }
            assert!(
                writers.len() <= 1,
                "only this fixture's single writer can be cancelled"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        fixture.usage_state().await.0,
        "ready",
        "result durably finalized before blocked vector write"
    );
    let cancelled: bool = sqlx::query_scalar("SELECT pg_cancel_backend($1)")
        .bind(writer)
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
    assert!(cancelled);
    assert!(tokio::time::timeout(Duration::from_secs(5), running)
        .await
        .unwrap()
        .unwrap()
        .is_err());
    tx.rollback().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), worker.process(fixture.job.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result["updated"], true);
    assert_eq!(provider.calls.load(Ordering::Relaxed), 1);
    assert!(MessageRepo::new(fixture.pool.clone())
        .has_embedding(fixture.message)
        .await
        .unwrap());
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_usage_outbox WHERE usage_id = $1")
        .bind(fixture.usage_id())
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
    assert_eq!(count, 1);
    fixture.finish(result).await;
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied; idle queue; run serially"]
async fn worker_rejects_job_tenant_mismatch_before_extraction_or_spend() {
    let fixture = Fixture::create("tenant-fence").await;
    let provider = Arc::new(PausedPaidEmbedder::default());
    let worker = AiWorker::new(Arc::new(fixture.service(provider.clone())));
    let mut foreign = fixture.job.clone();
    foreign.workspace_id = Some(uuid::Uuid::new_v4());
    let error = worker.process(foreign).await.unwrap_err();
    assert!(error.to_string().contains("workspace does not own target"));
    assert_eq!(provider.calls.load(Ordering::Relaxed), 0);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_usage_outbox WHERE usage_id = $1")
        .bind(fixture.usage_id())
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
    fixture.cleanup().await;
}

struct PausedBlobStore {
    started: Semaphore,
    resume: Semaphore,
}
#[async_trait::async_trait]
impl BlobStore for PausedBlobStore {
    async fn put(&self, _: BlobId, _: bytes::Bytes) -> std::result::Result<String, BlobStoreError> {
        unreachable!()
    }
    async fn get(&self, _: BlobId) -> std::result::Result<bytes::Bytes, BlobStoreError> {
        self.started.add_permits(1);
        self.resume.acquire().await.unwrap().forget();
        Ok(bytes::Bytes::from_static(b"old attachment contents"))
    }
    async fn delete(&self, _: BlobId) -> std::result::Result<(), BlobStoreError> {
        unreachable!()
    }
    fn key_for(&self, _: BlobId) -> String {
        unreachable!()
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied; idle queue; run serially"]
async fn worker_stale_extraction_stops_before_paid_embedding() {
    let fixture = Fixture::create("extract-edit").await;
    let provider = Arc::new(PausedPaidEmbedder::default());
    let store = Arc::new(PausedBlobStore {
        started: Semaphore::new(0),
        resume: Semaphore::new(0),
    });
    // Bounded owned byte fixture, not upload/UI or production object-store evidence.
    let blocks = serde_json::to_value(vec![Block::File {
        blob_id: BlobId::new(),
        kind: FileKind::Document,
        size: 23,
        name: "old.txt".into(),
    }])
    .unwrap();
    sqlx::query("UPDATE messages SET blocks = $1, searchable_text = 'old.txt' WHERE id = $2")
        .bind(blocks)
        .bind(fixture.message.to_uuid())
        .execute(&fixture.pool)
        .await
        .unwrap();
    let worker = AiWorker::new(Arc::new(
        fixture
            .service(provider.clone())
            .with_blob_store(store.clone()),
    ));
    let job = fixture.job.clone();
    let running = tokio::spawn(async move { worker.process(job).await });
    await_started(&store.started).await;
    let messages = MessageRepo::new(fixture.pool.clone());
    messages
        .edit_outboxed_system(
            fixture.message,
            vec![Block::text("new body")],
            1,
            None,
            None,
        )
        .await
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
    let fresh = messages
        .get_index_snapshot(fixture.message)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(fresh.indexed_text(), "new body");
    assert!(!fresh.has_embedding());
    let usage: i64 = sqlx::query_scalar("SELECT count(*) FROM ai_usage_outbox WHERE usage_id = $1")
        .bind(fixture.usage_id())
        .fetch_one(&fixture.pool)
        .await
        .unwrap();
    assert_eq!(usage, 0, "no reservation/spend for obsolete extraction");
    fixture.finish(result).await;
    fixture.cleanup().await;
}
