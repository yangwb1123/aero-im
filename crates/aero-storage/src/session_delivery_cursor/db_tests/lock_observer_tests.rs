//! Observer regressions use real locks; early rejection is NOT an INSERT wait.
use super::lock_support::{observe, WaitOutcome};
use super::*;
use sqlx::{Postgres, Transaction};
use tokio::task::JoinHandle;

const CURSOR_SELECT: &str =
    "SELECT room_id FROM session_delivery_cursors WHERE session_id=$1 FOR UPDATE";
const CURSOR_INSERT: &str = "INSERT INTO session_delivery_cursors";

async fn cursor_locker(f: &Fixture) -> (Transaction<'static, Postgres>, i32) {
    let mut tx = f.pool.begin().await.unwrap();
    let pid = backend_pid(&mut tx).await;
    sqlx::query(CURSOR_SELECT)
        .bind(f.a.session_id.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    (tx, pid)
}

async fn cursor_waiter(f: &Fixture) -> (i32, JoinHandle<Result<(), sqlx::Error>>) {
    let mut tx = f.pool.begin().await.unwrap();
    let pid = backend_pid(&mut tx).await;
    let session = f.a.session_id;
    let task = tokio::spawn(async move {
        sqlx::query(CURSOR_SELECT)
            .bind(session.to_uuid())
            .execute(&mut *tx)
            .await?;
        tx.rollback().await
    });
    (pid, task)
}

async fn finish_waiter(task: JoinHandle<Result<(), sqlx::Error>>) {
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn observer_binds_direct_wait_to_candidate_pid_and_sql_phase() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    let (lock, blocker) = cursor_locker(&f).await;
    let (pid, mut task) = cursor_waiter(&f).await;
    let state = require_blocked(&f.pool, pid, blocker, CURSOR_SELECT, &mut task).await;
    assert!(state
        .paths
        .as_array()
        .unwrap()
        .iter()
        .any(|p| p == &serde_json::json!([pid, blocker])));
    assert!(
        !state.matches(blocker, pid, CURSOR_SELECT),
        "another PID cannot grant this wait"
    );
    assert!(
        !state.matches(pid, blocker, CURSOR_INSERT),
        "SELECT cannot certify INSERT"
    );
    lock.rollback().await.unwrap();
    finish_waiter(task).await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn observer_follows_indirect_tuple_transaction_lock_queue() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    let (lock, root) = cursor_locker(&f).await;
    let (middle, mut first) = cursor_waiter(&f).await;
    require_blocked(&f.pool, middle, root, CURSOR_SELECT, &mut first).await;
    // PostgreSQL's first waiter holds the tuple lock while waiting for the
    // root transaction; the second waiter queues behind that first waiter.
    let (leaf, mut second) = cursor_waiter(&f).await;
    let state = require_blocked(&f.pool, leaf, root, CURSOR_SELECT, &mut second).await;
    let leaf_activity = state
        .activity
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["pid"].as_i64() == Some(i64::from(leaf)))
        .unwrap();
    assert!(
        !leaf_activity["blockers"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!(root)),
        "must exercise an INDIRECT root, not just repeat the direct-wait test"
    );
    assert!(state
        .paths
        .as_array()
        .unwrap()
        .contains(&serde_json::json!([leaf, middle, root])));
    lock.rollback().await.unwrap();
    finish_waiter(first).await;
    finish_waiter(second).await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn observer_reports_early_sql_error_instead_of_certifying_a_wait() {
    let f = Fixture::new().await;
    let mut tx = f.pool.begin().await.unwrap();
    let pid = backend_pid(&mut tx).await;
    let mut task = tokio::spawn(async move { sqlx::query("SELECT 1 / 0").execute(&mut *tx).await });
    let outcome = observe(&f.pool, pid, pid, CURSOR_INSERT, &mut task).await;
    eprintln!("observer early SQL outcome: {outcome:?}");
    match outcome {
        WaitOutcome::CompletedBeforeTarget {
            result: Ok(Err(sqlx::Error::Database(error))),
            ..
        } => {
            assert_eq!(error.code().as_deref(), Some("22012"));
        }
        other => panic!("early SQL error must remain visible, never a wait: {other:?}"),
    }
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn public_advance_upstream_expiry_is_completed_before_insert_and_preserves_floor() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    let before = floor(&f).await;
    // The public method owns begin(), so give it a dedicated one-connection
    // pool to identify its backend without adding a production hook.
    let candidate_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*f.pool.connect_options()).clone())
        .await
        .unwrap();
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&candidate_pool)
        .await
        .unwrap();
    let mut governance = f.pool.begin().await.unwrap();
    // Real canonical writer entry, BEFORE child rows, not a new lock order.
    crate::ownership::lock_membership_governance(&mut governance)
        .await
        .unwrap();
    let blocker = backend_pid(&mut governance).await;
    let scope = SessionDeliveryScope {
        access_expires_at: deadline(&f.pool).await,
        ..f.a
    };
    let repo = SessionDeliveryCursorRepo::new(candidate_pool.clone());
    let room = f.room;
    let (mid, ordinal) = f.messages[2];
    let expected = f.eligibility.clone();
    eprintln!(
        "public ACK actor={} session={} pid={pid} deadline={:?}",
        f.actor.to_uuid(),
        f.a.session_id.to_uuid(),
        scope.access_expires_at
    );
    let mut task = tokio::spawn(async move {
        let result = repo.advance(scope, &expected, room, mid, ordinal, 99).await;
        eprintln!("public ACK result pid={pid}: {result:?}");
        result
    });
    let canonical = "SELECT aero_effective_room_access";
    let state = require_blocked(&f.pool, pid, blocker, canonical, &mut task).await;
    assert!(state.db_clock < scope.access_expires_at);
    assert!(!state.matches(pid, blocker, CURSOR_INSERT));
    expire(&f.pool, scope.access_expires_at).await;
    still_blocked(
        &f.pool,
        pid,
        blocker,
        canonical,
        &task,
        scope.access_expires_at,
    )
    .await;
    assert_eq!(floor(&f).await, before);
    governance.rollback().await.unwrap();
    let outcome = observe(&f.pool, pid, blocker, CURSOR_INSERT, &mut task).await;
    eprintln!("public upstream expiry observation: {outcome:?}");
    match outcome {
        WaitOutcome::CompletedBeforeTarget {
            result: Ok(Ok(DeliveryAdvance::InactiveSession)),
            snapshot,
        } => {
            assert!(snapshot.db_clock > scope.access_expires_at);
            assert!(!snapshot.matches(pid, blocker, CURSOR_INSERT));
        }
        other => panic!("upstream expiry is not proof of an INSERT wait: {other:?}"),
    }
    assert_eq!(
        floor(&f).await,
        before,
        "early rejection must not change ANY floor field"
    );
    assert_eq!(
        f.repo()
            .get(f.a, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        1
    );
    assert!(
        f.advance(f.a, 2, 99).await,
        "valid public scope must still advance"
    );
    candidate_pool.close().await;
}
