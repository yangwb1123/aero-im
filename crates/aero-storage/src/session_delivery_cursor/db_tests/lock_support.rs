//! Test-only phase setup and bounded, PID-specific `PostgreSQL` wait observation.
use super::*;
use sqlx::{Postgres, Transaction};
use tokio::task::{JoinError, JoinHandle};

pub(super) type AckTask = JoinHandle<Result<DeliveryAdvance, sqlx::Error>>;

pub(super) struct Candidate {
    tx: Transaction<'static, Postgres>,
    pub(super) pid: i32,
}

impl Candidate {
    pub(super) async fn prepare(f: &Fixture, through_session: bool) -> Self {
        let mut tx = f.pool.begin().await.unwrap();
        let pid = backend_pid(&mut tx).await;
        // Exclude unrelated upstream governance queuing from the SHORT scope's
        // lifetime. These are real locks in the SAME candidate transaction, not
        // a warm-up tx. The production implementation repeats ALL checks.
        let allowed: bool = sqlx::query_scalar("SELECT aero_effective_room_access($1, $2)")
            .bind(f.room.to_uuid())
            .bind(f.actor.to_uuid())
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert!(allowed);
        assert_eq!(
            crate::delivery_eligibility::compare_locked(&mut tx, &f.eligibility, f.actor, f.room)
                .await
                .unwrap(),
            EligibilityStatus::Current
        );
        if through_session {
            let active: bool = sqlx::query_scalar(
                "SELECT true FROM auth_sessions WHERE id=$1 AND participant_id=$2
                 AND revoked_at IS NULL FOR UPDATE",
            )
            .bind(f.a.session_id.to_uuid())
            .bind(f.actor.to_uuid())
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            assert!(active);
        }
        Self { tx, pid }
    }

    pub(super) fn spawn(self, f: &Fixture, scope: SessionDeliveryScope, seq: i64) -> AckTask {
        let room = f.room;
        let (mid, ordinal) = f.messages[2];
        let expected = f.eligibility.clone();
        eprintln!(
            "ACK candidate actor={} session={} room={} pid={} deadline={:?}",
            f.actor.to_uuid(),
            scope.session_id.to_uuid(),
            room.to_uuid(),
            self.pid,
            scope.access_expires_at
        );
        tokio::spawn(async move {
            let result = SessionDeliveryCursorRepo::advance_in_transaction(
                self.tx, scope, &expected, room, mid, ordinal, seq,
            )
            .await;
            eprintln!("ACK result pid={} {result:?}", self.pid);
            result
        })
    }
}

pub(super) async fn backend_pid(tx: &mut Transaction<'_, Postgres>) -> i32 {
    sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut **tx)
        .await
        .unwrap()
}

#[derive(Debug, sqlx::FromRow)]
pub(super) struct LockSnapshot {
    pub(super) db_clock: time::OffsetDateTime,
    pub(super) activity: serde_json::Value,
    pub(super) paths: serde_json::Value,
}

impl LockSnapshot {
    pub(super) fn matches(&self, candidate: i32, blocker: i32, fragment: &str) -> bool {
        let target_wait = self.activity.as_array().unwrap().iter().any(|a| {
            a["pid"].as_i64() == Some(i64::from(candidate))
                && a["wait_event_type"] == "Lock"
                && a["query"].as_str().is_some_and(|q| q.contains(fragment))
        });
        target_wait
            && self.paths.as_array().unwrap().iter().any(|path| {
                let path = path.as_array().unwrap();
                path.first().and_then(serde_json::Value::as_i64) == Some(i64::from(candidate))
                    && path.last().and_then(serde_json::Value::as_i64) == Some(i64::from(blocker))
            })
    }
}

pub(super) async fn snapshot(pool: &PgPool, candidate: i32) -> LockSnapshot {
    sqlx::query_as(
        r"WITH RECURSIVE activity AS MATERIALIZED (
            SELECT pid, state, wait_event_type, wait_event,
                   left(regexp_replace(query, chr(39)||'[^'||chr(39)||']*'||chr(39), '?', 'g'), 512) AS query,
                   pg_blocking_pids(pid) AS blockers
              FROM pg_stat_activity WHERE datname=current_database()
        ), paths AS (
            SELECT ARRAY[$1::int] AS path, $1::int AS pid
            UNION ALL
            SELECT p.path || b.pid, b.pid FROM paths p
              JOIN activity a ON a.pid=p.pid
              CROSS JOIN LATERAL unnest(a.blockers) b(pid)
             WHERE cardinality(p.path)<12 AND NOT b.pid=ANY(p.path)
        )
        SELECT clock_timestamp() AS db_clock,
               COALESCE((SELECT jsonb_agg(a ORDER BY pid) FROM
                   (SELECT * FROM activity WHERE pid IN (SELECT pid FROM paths)
                    ORDER BY pid LIMIT 64) a), '[]'::jsonb) AS activity,
               COALESCE((SELECT jsonb_agg(path) FROM
                   (SELECT path FROM paths WHERE cardinality(path)>1 LIMIT 64) p),
                   '[]'::jsonb) AS paths",
    )
    .bind(candidate)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[derive(Debug)]
pub(super) enum WaitOutcome<T> {
    Blocked(LockSnapshot),
    CompletedBeforeTarget {
        result: Result<T, JoinError>,
        snapshot: LockSnapshot,
    },
    TimedOut(LockSnapshot),
}

pub(super) async fn observe<T: std::fmt::Debug>(
    pool: &PgPool,
    candidate: i32,
    blocker: i32,
    fragment: &str,
    task: &mut JoinHandle<T>,
) -> WaitOutcome<T> {
    // Original budget, not an expiry/timeout increase. A completed task can
    // never stand in for the target INSERT wait, even if it rejected correctly.
    for _ in 0..150 {
        let state = snapshot(pool, candidate).await;
        if task.is_finished() {
            return WaitOutcome::CompletedBeforeTarget {
                result: task.await,
                snapshot: state,
            };
        }
        if state.matches(candidate, blocker, fragment) {
            return WaitOutcome::Blocked(state);
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    WaitOutcome::TimedOut(snapshot(pool, candidate).await)
}

pub(super) async fn require_blocked<T: std::fmt::Debug>(
    pool: &PgPool,
    candidate: i32,
    blocker: i32,
    fragment: &str,
    task: &mut JoinHandle<T>,
) -> LockSnapshot {
    let outcome = observe(pool, candidate, blocker, fragment, task).await;
    eprintln!("ACK wait candidate={candidate} blocker={blocker} phase={fragment}: {outcome:?}");
    match outcome {
        WaitOutcome::Blocked(state) => state,
        WaitOutcome::CompletedBeforeTarget { result, snapshot } => {
            panic!("ACK completed before controlled {fragment} wait: {result:?}; {snapshot:?}")
        }
        WaitOutcome::TimedOut(state) => {
            task.abort();
            let result = task.await;
            panic!("ACK did not block on controlled {fragment}: {state:?}; aborted={result:?}")
        }
    }
}

pub(super) async fn still_blocked(
    pool: &PgPool,
    candidate: i32,
    blocker: i32,
    fragment: &str,
    task: &AckTask,
    expires_at: time::OffsetDateTime,
) {
    let state = snapshot(pool, candidate).await;
    eprintln!("ACK expired wait candidate={candidate} blocker={blocker}: {state:?}");
    assert!(state.db_clock > expires_at);
    assert!(
        !task.is_finished(),
        "ACK ended while controlled locker held"
    );
    assert!(state.matches(candidate, blocker, fragment));
}

#[derive(Debug, PartialEq, Eq, sqlx::FromRow)]
pub(super) struct Floor {
    message: uuid::Uuid,
    ordinal: i64,
    seq: i64,
    updated_at: time::OffsetDateTime,
}

pub(super) async fn floor(f: &Fixture) -> Option<Floor> {
    sqlx::query_as(
        "SELECT last_delivered_message_id AS message, last_delivery_ordinal AS ordinal,
                last_seq AS seq, updated_at FROM session_delivery_cursors
          WHERE participant_id=$1 AND session_id=$2 AND room_id=$3",
    )
    .bind(f.actor.to_uuid())
    .bind(f.a.session_id.to_uuid())
    .bind(f.room.to_uuid())
    .fetch_optional(&f.pool)
    .await
    .unwrap()
}

pub(super) async fn finish(task: AckTask) -> DeliveryAdvance {
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}
