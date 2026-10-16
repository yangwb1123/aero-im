//! Content-CAS drills. `DATABASE_URL` must point at a migrated throwaway DB.
//! Real SQL/row waits; provider timing is covered by the worker's separate drills.

use aero_common::{BlobId, Block};
use std::time::Duration;

use super::{recall_tests::Fixture, MessageRepo};

async fn fixture(label: &str) -> Fixture {
    std::env::var("DATABASE_URL").expect("DATABASE_URL must name a THROWAWAY database");
    let fixture = Fixture::create(label).await;
    fixture.enroll(fixture.author, "owner").await;
    fixture
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn natural_expiry_during_unchanged_lock_rollback_cannot_install_derived_input() {
    let f = fixture("natural-expiry-lock").await;
    let repo = MessageRepo::new(f.pool.clone());
    let msg = f.insert_message(f.author, "natural expiry body").await;
    sqlx::query(
        "UPDATE messages SET expires_at=clock_timestamp()+interval '2 seconds' WHERE id=$1",
    )
    .bind(msg.id.to_uuid())
    .execute(&f.pool)
    .await
    .unwrap();
    let snapshot = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    let jobs = crate::AiJobRepo::new(f.pool.clone());
    let job = jobs
        .enqueue(
            crate::AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            None,
            serde_json::json!({}),
        )
        .await
        .unwrap();
    let binding_snapshot = snapshot.clone();
    let mut tx = f.pool.begin().await.unwrap();
    let locker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM messages WHERE id=$1 FOR UPDATE")
        .bind(msg.id.to_uuid())
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let old = snapshot.clone();
    let vector_repo = repo.clone();
    let vector = tokio::spawn(async move {
        vector_repo
            .update_embedding_for_space(
                &old,
                vec![0.5; 1024],
                &aero_common::EmbeddingSpace::new("expiry:test").unwrap(),
            )
            .await
            .unwrap()
    });
    let folded_repo = repo.clone();
    let folded = tokio::spawn(async move {
        folded_repo
            .update_searchable_text(&snapshot, "late derived text")
            .await
            .unwrap()
    });
    let binder = tokio::spawn(async move {
        jobs.bind_embedding_intent(
            job,
            &binding_snapshot,
            &aero_common::EmbeddingSpace::new("expiry:test").unwrap(),
        )
        .await
        .unwrap()
    });
    await_index_waiters(&f.pool, locker).await;
    await_index_waiters_matching(&f.pool, locker, "SELECT id FROM messages WHERE id%", 1).await;
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let expired: bool = sqlx::query_scalar(
                "SELECT expires_at<=clock_timestamp() FROM messages WHERE id=$1",
            )
            .bind(msg.id.to_uuid())
            .fetch_one(&f.pool)
            .await
            .unwrap();
            if expired {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    // Locker NEVER updates a tuple. EPQ does not necessarily reevaluate WHERE.
    tx.rollback().await.unwrap();
    assert!(
        !vector.await.unwrap(),
        "time passing without a committed tuple update still fences the vector"
    );
    assert!(
        folded.await.unwrap().is_none(),
        "expired source must not be installed either"
    );
    assert!(
        !binder.await.unwrap(),
        "expired unchanged-row wait cannot bind paid work either"
    );
    f.cleanup().await;
}

async fn await_index_waiters(pool: &sqlx::PgPool, locker: i32) {
    await_index_waiters_matching(pool, locker, "%UPDATE messages%", 2).await;
}

async fn await_index_waiters_matching(
    pool: &sqlx::PgPool,
    locker: i32,
    pattern: &str,
    expected: i64,
) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            // PostgreSQL may queue writer #2 on writer #1's tuple lock. Both
            // must REALLY wait; follow the lock graph rooted at our transaction.
            let blocked: i64 = sqlx::query_scalar(
                "WITH RECURSIVE waiters(pid) AS (
                     SELECT pid FROM pg_stat_activity
                      WHERE $1 = ANY(pg_blocking_pids(pid))
                     UNION
                     SELECT a.pid FROM pg_stat_activity a JOIN waiters w
                       ON w.pid = ANY(pg_blocking_pids(a.pid))
                 )
                 SELECT count(*) FROM pg_stat_activity a JOIN waiters w USING (pid)
                  WHERE a.wait_event_type = 'Lock' AND a.query LIKE $2",
            )
            .bind(locker)
            .bind(pattern)
            .fetch_one(pool)
            .await
            .unwrap();
            if blocked == expected {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("all expected writers must actually be blocked on the fixture transaction");
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn edit_fences_old_embedding() {
    let fixture = fixture("embed-edit-fence").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    let message = fixture.insert_message(fixture.author, "old body").await;
    let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    let edited = repo
        .edit(message.id, vec![Block::text("new body")], message.version)
        .await
        .unwrap()
        .unwrap();
    assert!(
        !repo
            .update_embedding(&snapshot, vec![0.5; 1024])
            .await
            .unwrap(),
        "a provider result for the old body must not index the edited message"
    );
    assert!(!repo.has_embedding(message.id).await.unwrap());
    let fresh = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    assert!(repo
        .update_embedding(&fresh, vec![0.25; 1024])
        .await
        .unwrap());
    assert!(
        !repo
            .update_embedding(&snapshot, vec![0.75; 1024])
            .await
            .unwrap(),
        "old work must not replace a newer vector either"
    );
    let stored: pgvector::Vector =
        sqlx::query_scalar("SELECT embedding FROM messages WHERE id = $1")
            .bind(message.id.to_uuid())
            .fetch_one(&fixture.pool)
            .await
            .unwrap();
    assert_eq!(stored.to_vec(), vec![0.25; 1024]);
    assert_eq!(
        repo.get(message.id).await.unwrap().unwrap().version,
        edited.version
    );
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn edit_fences_old_attachment_text() {
    let fixture = fixture("fold-edit-fence").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    let message = fixture
        .insert_message(fixture.author, "old attachment name")
        .await;
    let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    repo.edit(message.id, vec![Block::text("new body")], message.version)
        .await
        .unwrap()
        .unwrap();
    assert!(
        repo.update_searchable_text(&snapshot, "old attachment contents")
            .await
            .unwrap()
            .is_none(),
        "an extractor result for the old attachment must not index its replacement"
    );
    let fresh = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    assert_eq!(fresh.indexed_text(), "new body");
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn folded_source_invalidates_vector_and_fences_pre_fold_results() {
    let fixture = fixture("fold-input-fence").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    let message = fixture.insert_message(fixture.author, "report.txt").await;
    let before = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    assert!(repo
        .update_embedding(&before, vec![0.5; 1024])
        .await
        .unwrap());
    let folded = repo
        .update_searchable_text(&before, "report.txt\ncontents")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        folded.message().version,
        message.version,
        "FTS fold is not a message edit"
    );
    assert!(
        !folded.has_embedding(),
        "source and vector invalidation commit together"
    );
    assert!(!repo
        .update_embedding(&before, vec![0.5; 1024])
        .await
        .unwrap());
    assert!(repo
        .update_searchable_text(&before, "other stale extraction")
        .await
        .unwrap()
        .is_none());
    assert!(repo
        .update_embedding(&folded, vec![0.25; 1024])
        .await
        .unwrap());
    let same = repo
        .update_searchable_text(&folded, folded.indexed_text())
        .await
        .unwrap()
        .unwrap();
    assert!(
        same.has_embedding(),
        "an unchanged fold preserves the current vector"
    );
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn same_version_body_change_also_fences_index_writes() {
    let fixture = fixture("same-version-body").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    let message = fixture.insert_message(fixture.author, "body").await;
    let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    // Isolate the JSONB predicate: deliberately leave version AND FTS unchanged.
    sqlx::query("UPDATE messages SET blocks = $1 WHERE id = $2")
        .bind(serde_json::json!([{"type": "text", "content": "replacement"}]))
        .bind(message.id.to_uuid())
        .execute(&fixture.pool)
        .await
        .unwrap();
    let fresh = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    assert_eq!(fresh.message().version, snapshot.message().version);
    assert_eq!(fresh.indexed_text(), snapshot.indexed_text());
    assert!(!repo
        .update_embedding(&snapshot, vec![0.5; 1024])
        .await
        .unwrap());
    assert!(repo
        .update_searchable_text(&snapshot, "stale contents")
        .await
        .unwrap()
        .is_none());
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn same_version_transcript_change_fences_old_index_input() {
    let fixture = fixture("transcript-input").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    let message = fixture
        .insert_message(fixture.author, "before transcript")
        .await;
    // Same bounded voice fixture as the recall drill: no attachment access.
    let blocks = serde_json::to_value(vec![Block::Voice {
        blob_id: BlobId::new(),
        duration_ms: 1000,
        transcript: None,
    }])
    .unwrap();
    sqlx::query("UPDATE messages SET blocks = $1 WHERE id = $2")
        .bind(blocks)
        .bind(message.id.to_uuid())
        .execute(&fixture.pool)
        .await
        .unwrap();
    let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    let changed = repo
        .update_voice_transcript(message.id, "new transcript")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        changed.version,
        snapshot.message().version,
        "the legacy transcript path does not bump the aggregate version"
    );
    assert!(!repo
        .update_embedding(&snapshot, vec![0.5; 1024])
        .await
        .unwrap());
    assert!(repo
        .update_searchable_text(&snapshot, "old voice index")
        .await
        .unwrap()
        .is_none());
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn expiry_and_delete_fence_index_snapshots() {
    let fixture = fixture("index-lifecycle").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    assert!(repo
        .get_index_snapshot(aero_common::MessageId::new())
        .await
        .unwrap()
        .is_none());
    for deleted in [false, true] {
        let message = fixture.insert_message(fixture.author, "live body").await;
        let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
        if deleted {
            assert!(repo.soft_delete(message.id).await.unwrap());
        } else {
            sqlx::query(
                "UPDATE messages SET expires_at = now() - interval '1 second' WHERE id = $1",
            )
            .bind(message.id.to_uuid())
            .execute(&fixture.pool)
            .await
            .unwrap();
        }
        assert!(repo.get_index_snapshot(message.id).await.unwrap().is_none());
        assert!(!repo
            .update_embedding(&snapshot, vec![0.5; 1024])
            .await
            .unwrap());
        assert!(repo
            .update_searchable_text(&snapshot, "late text")
            .await
            .unwrap()
            .is_none());
    }
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn concurrent_edit_and_embedding_converge_to_unembedded_new_body() {
    let fixture = fixture("concurrent-index").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    for _ in 0..8 {
        let message = fixture.insert_message(fixture.author, "old body").await;
        let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
        let (edited, indexed) = tokio::join!(
            repo.edit(message.id, vec![Block::text("new body")], message.version),
            repo.update_embedding(&snapshot, vec![0.5; 1024]),
        );
        assert!(edited.unwrap().is_some());
        let _ = indexed.unwrap(); // Either pre-edit commit or post-edit refusal.
        let fresh = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
        assert_eq!(fresh.indexed_text(), "new body");
        assert!(!fresh.has_embedding());
    }
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn waiting_index_writers_recheck_content_after_commit_or_rollback() {
    let fixture = fixture("waiting-index").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    for commit in [true, false] {
        let message = fixture.insert_message(fixture.author, "old body").await;
        let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
        let mut tx = fixture.pool.begin().await.unwrap();
        let locker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        // The same edit SET-clause as the repository, held before commit.
        sqlx::query(
            "UPDATE messages SET blocks = $1, searchable_text = 'new body',
                     version = version + 1, embedding = NULL WHERE id = $2",
        )
        .bind(serde_json::to_value(vec![Block::text("new body")]).unwrap())
        .bind(message.id.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
        let embed_repo = repo.clone();
        let embed_snapshot = snapshot.clone();
        let embedded = tokio::spawn(async move {
            embed_repo
                .update_embedding(&embed_snapshot, vec![0.5; 1024])
                .await
                .unwrap()
        });
        let fold_repo = repo.clone();
        let folded = tokio::spawn(async move {
            fold_repo
                .update_searchable_text(&snapshot, "old folded contents")
                .await
                .unwrap()
        });
        await_index_waiters(&fixture.pool, locker).await;
        if commit {
            tx.commit().await.unwrap();
        } else {
            tx.rollback().await.unwrap();
        }
        let embedded = embedded.await.unwrap();
        let folded = folded.await.unwrap();
        if commit {
            assert!(
                !embedded && folded.is_none(),
                "both stale predicates recheck after lock wait"
            );
            let fresh = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
            assert_eq!(fresh.indexed_text(), "new body");
            assert!(!fresh.has_embedding());
        } else {
            assert!(
                folded.is_some(),
                "rolled-back edit is not a new content generation"
            );
            // The fold itself fences an embedding that comes after it; an
            // earlier embedding is instead atomically invalidated by the fold.
            let _ = embedded;
            let fresh = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
            assert_eq!(fresh.indexed_text(), "old folded contents");
            assert!(!fresh.has_embedding());
        }
    }
    fixture.cleanup().await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL with migrations applied"]
async fn expiry_committed_during_row_wait_uses_actual_write_time_not_transaction_now() {
    let fixture = fixture("waiting-expiry").await;
    let repo = MessageRepo::new(fixture.pool.clone());
    let message = fixture.insert_message(fixture.author, "live body").await;
    let snapshot = repo.get_index_snapshot(message.id).await.unwrap().unwrap();
    let mut tx = fixture.pool.begin().await.unwrap();
    let locker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM messages WHERE id = $1 FOR UPDATE")
        .bind(message.id.to_uuid())
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let embed_repo = repo.clone();
    let embed_snapshot = snapshot.clone();
    let embedded = tokio::spawn(async move {
        embed_repo
            .update_embedding(&embed_snapshot, vec![0.5; 1024])
            .await
            .unwrap()
    });
    let fold_repo = repo.clone();
    let folded = tokio::spawn(async move {
        fold_repo
            .update_searchable_text(&snapshot, "late folded text")
            .await
            .unwrap()
    });
    await_index_waiters(&fixture.pool, locker).await;
    // The writers' transaction NOW() is already frozen BEFORE this deadline.
    // No body/source/version change: ONLY the commit-time expiry fence can refuse.
    sqlx::query("UPDATE messages SET expires_at = clock_timestamp() WHERE id = $1")
        .bind(message.id.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert!(!embedded.await.unwrap());
    assert!(folded.await.unwrap().is_none());
    assert!(repo.get_index_snapshot(message.id).await.unwrap().is_none());
    let (text, embedded): (String, bool) =
        sqlx::query_as("SELECT searchable_text, embedding IS NOT NULL FROM messages WHERE id = $1")
            .bind(message.id.to_uuid())
            .fetch_one(&fixture.pool)
            .await
            .unwrap();
    assert_eq!(text, "live body");
    assert!(!embedded);
    fixture.cleanup().await;
}
