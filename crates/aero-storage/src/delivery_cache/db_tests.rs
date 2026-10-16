//! Real ignored PG tests; no mocked credentials/session/eligibility/locks.
use super::*;
use crate::session_delivery_cursor::db_tests::Fixture;
use crate::{DeliveryAdvance, DeliveryCursorRepo, DeliveryEligibilityRepo, ParticipantRepo};
use std::time::Duration;
#[path = "lock_tests.rs"]
mod locks;

const SECRET: &str = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
const OTHER: &str = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
fn repo(f: &Fixture) -> DeliveryCacheRepo {
    DeliveryCacheRepo::new(f.pool.clone())
}
async fn cache(f: &Fixture) -> DeliveryCacheContext {
    repo(f)
        .register(f.a, uuid::Uuid::new_v4(), SECRET)
        .await
        .unwrap()
}
async fn advance(f: &Fixture, c: DeliveryCacheContext, i: usize) -> DeliveryAdvance {
    repo(f)
        .advance(
            c,
            &f.eligibility,
            f.room,
            f.messages[i].0,
            f.messages[i].1,
            0,
        )
        .await
        .unwrap()
}
async fn count(f: &Fixture, table: &str) -> i64 {
    assert!(matches!(
        table,
        "delivery_cache_instances" | "cache_delivery_cursors"
    ));
    sqlx::query_scalar(&format!(
        "SELECT count(*) FROM {table} WHERE participant_id=$1"
    ))
    .bind(f.actor.to_uuid())
    .fetch_one(&f.pool)
    .await
    .unwrap()
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn same_session_caches_are_independent_and_never_import_old_floors() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    let b = cache(&f).await;
    f.repo()
        .advance(f.a, &f.eligibility, f.room, f.messages[2].0, 3, 0)
        .await
        .unwrap();
    DeliveryCursorRepo::new(f.pool.clone())
        .advance(f.actor, f.room, f.messages[2].0, 3, 0)
        .await
        .unwrap();
    assert!(repo(&f).cursors_for(a).await.unwrap().is_empty());
    assert_eq!(advance(&f, a, 0).await, DeliveryAdvance::Advanced);
    assert_eq!(advance(&f, b, 2).await, DeliveryAdvance::Advanced);
    assert_eq!(
        repo(&f)
            .get(a, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        1
    );
    assert_eq!(
        repo(&f)
            .get(b, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        3
    );
    assert_eq!(
        f.repo()
            .get(f.a, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        3
    );
    assert_eq!(
        repo(&f)
            .advance(a, &f.eligibility, f.room, f.messages[0].0, 3, 0)
            .await
            .unwrap(),
        DeliveryAdvance::NoChange
    );
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn concurrent_registration_unknown_response_replays_original_operation_and_secret() {
    let f = Fixture::new().await;
    let operation = uuid::Uuid::new_v4();
    let left_repo = repo(&f);
    let right_repo = repo(&f);
    let (a, b) = tokio::join!(
        left_repo.register(f.a, operation, SECRET),
        right_repo.register(f.a, operation, SECRET)
    );
    let a = a.unwrap();
    assert_eq!(a.id(), b.unwrap().id());
    let retry = repo(&f).register(f.a, operation, SECRET).await.unwrap();
    assert_eq!(a.id(), retry.id());
    assert_eq!(count(&f, "delivery_cache_instances").await, 1);
    assert!(repo(&f).register(f.a, operation, OTHER).await.is_err());
    assert_eq!(
        repo(&f).resume(f.a, a.id(), SECRET).await.unwrap().id(),
        a.id()
    );
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn cache_id_registration_key_wrong_secret_or_session_never_authenticate() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    for secret in ["", "not a secret", OTHER] {
        assert!(repo(&f).resume(f.a, a.id(), secret).await.is_err());
    }
    assert!(repo(&f).resume(f.b, a.id(), SECRET).await.is_err());
    assert!(repo(&f)
        .resume(f.a, uuid::Uuid::new_v4(), SECRET)
        .await
        .is_err());
    let error=sqlx::query("INSERT INTO cache_delivery_cursors(participant_id,session_id,cache_id,room_id,last_delivered_message_id,last_delivery_ordinal) VALUES($1,$2,$3,$4,$5,1)")
        .bind(f.actor.to_uuid()).bind(f.b.session_id.to_uuid()).bind(a.id()).bind(f.room.to_uuid()).bind(f.messages[0].0.to_uuid()).execute(&f.pool).await.unwrap_err();
    assert!(matches!(error,sqlx::Error::Database(ref db) if db.is_foreign_key_violation()));
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn revocation_and_gdpr_erase_both_cache_tables_without_resurrection() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    assert_eq!(advance(&f, a, 0).await, DeliveryAdvance::Advanced);
    sqlx::query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1")
        .bind(f.a.session_id.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(count(&f, "delivery_cache_instances").await, 0);
    assert_eq!(count(&f, "cache_delivery_cursors").await, 0);
    assert_eq!(advance(&f, a, 2).await, DeliveryAdvance::InactiveSession);
    assert!(repo(&f)
        .register(f.a, uuid::Uuid::new_v4(), SECRET)
        .await
        .is_err());
    let b = repo(&f)
        .register(f.b, uuid::Uuid::new_v4(), SECRET)
        .await
        .unwrap();
    assert_eq!(advance(&f, b, 0).await, DeliveryAdvance::Advanced);
    assert!(ParticipantRepo::new(f.pool.clone())
        .delete_participant(f.actor)
        .await
        .unwrap());
    assert_eq!(count(&f, "delivery_cache_instances").await, 0);
    assert_eq!(count(&f, "cache_delivery_cursors").await, 0);
    assert_eq!(advance(&f, b, 2).await, DeliveryAdvance::AccessDenied);
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn room_clear_clears_all_projections_but_retains_other_cache_credentials() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    let b = cache(&f).await;
    advance(&f, a, 0).await;
    advance(&f, b, 2).await;
    assert_eq!(
        DeliveryCursorRepo::new(f.pool.clone())
            .clear_room(f.room)
            .await
            .unwrap(),
        2
    );
    assert_eq!(count(&f, "cache_delivery_cursors").await, 0);
    assert_eq!(
        repo(&f).resume(f.a, a.id(), SECRET).await.unwrap().id(),
        a.id()
    );
    assert_eq!(count(&f, "delivery_cache_instances").await, 2);
    sqlx::query("DELETE FROM auth_sessions WHERE id=$1")
        .bind(f.a.session_id.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(count(&f, "delivery_cache_instances").await, 0);
    assert!(repo(&f).resume(f.a, a.id(), SECRET).await.is_err());
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn original_eligibility_aba_is_required_in_cache_mode_too() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    advance(&f, a, 0).await;
    sqlx::query("DELETE FROM room_members WHERE room_id=$1 AND participant_id=$2")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO room_members(room_id,participant_id,role) VALUES($1,$2,'member')")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(advance(&f, a, 2).await, DeliveryAdvance::StaleEligibility);
    assert_eq!(
        repo(&f)
            .get(a, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        1
    );
    let fresh = DeliveryEligibilityRepo::new(f.pool.clone())
        .capture(f.actor, f.room)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        repo(&f)
            .advance(a, &fresh, f.room, f.messages[2].0, 3, 0)
            .await
            .unwrap(),
        DeliveryAdvance::Advanced
    );
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn registration_512_bound_is_serialized_and_idempotent_retry_survives_full_quota() {
    let f = Fixture::new().await;
    let operation = uuid::Uuid::new_v4();
    let a = repo(&f).register(f.a, operation, SECRET).await.unwrap();
    sqlx::query("INSERT INTO delivery_cache_instances(id,participant_id,session_id,registration_operation,credential_sha256) SELECT gen_random_uuid(),$1,$2,gen_random_uuid(),$3 FROM generate_series(1,510)")
        .bind(f.actor.to_uuid()).bind(f.a.session_id.to_uuid()).bind(credential_hash(SECRET).unwrap()).execute(&f.pool).await.unwrap();
    let left_repo = repo(&f);
    let right_repo = repo(&f);
    let (b, c) = tokio::join!(
        left_repo.register(f.a, uuid::Uuid::new_v4(), SECRET),
        right_repo.register(f.a, uuid::Uuid::new_v4(), SECRET)
    );
    assert_ne!(b.is_ok(), c.is_ok());
    assert_eq!(count(&f, "delivery_cache_instances").await, 512);
    assert_eq!(
        repo(&f)
            .register(f.a, operation, SECRET)
            .await
            .unwrap()
            .id(),
        a.id()
    );
    assert!(repo(&f)
        .register(f.b, uuid::Uuid::new_v4(), SECRET)
        .await
        .is_ok());
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn cursor_512_bound_is_cumulative_across_caches_and_existing_rows_still_advance() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    let b = cache(&f).await;
    let c = cache(&f).await;
    advance(&f, a, 0).await;
    // Near quota, simultaneous NEW rows in different caches contend on the
    // same session lock; exactly one may consume the final cumulative slot.
    let rooms: Vec<uuid::Uuid>=sqlx::query_scalar("INSERT INTO rooms(id,kind,created_by,workspace_id) SELECT gen_random_uuid(),'group',$1,$2 FROM generate_series(1,510) RETURNING id")
        .bind(f.owner.to_uuid()).bind(f.workspace.to_uuid()).fetch_all(&f.pool).await.unwrap();
    sqlx::query("INSERT INTO cache_delivery_cursors(participant_id,session_id,cache_id,room_id,last_delivered_message_id,last_delivery_ordinal) SELECT $1,$2,$3,id,$4,1 FROM rooms WHERE id=ANY($5)")
        .bind(f.actor.to_uuid()).bind(f.a.session_id.to_uuid()).bind(a.id()).bind(f.messages[0].0.to_uuid()).bind(rooms).execute(&f.pool).await.unwrap();
    let left_repo = repo(&f);
    let right_repo = repo(&f);
    let (left, right) = tokio::join!(
        left_repo.advance(b, &f.eligibility, f.room, f.messages[2].0, 3, 0),
        right_repo.advance(c, &f.eligibility, f.room, f.messages[2].0, 3, 0)
    );
    let error = match (left, right) {
        (Ok(DeliveryAdvance::Advanced), Err(error))
        | (Err(error), Ok(DeliveryAdvance::Advanced)) => error,
        other => panic!("exactly one new cache cursor must win: {other:?}"),
    };
    assert!(
        matches!(error,sqlx::Error::Protocol(text) if text=="delivery cache cursor limit reached")
    );
    assert_eq!(count(&f, "cache_delivery_cursors").await, 512);
    assert_eq!(advance(&f, a, 2).await, DeliveryAdvance::Advanced);
}

async fn blocked(pool: &PgPool, blocker: i32, fragment: &str) {
    for _ in 0..200 {
        let yes: bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE $2)")
            .bind(blocker).bind(format!("%{fragment}%")).fetch_one(pool).await.unwrap();
        if yes {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("actual blocking graph missing: {fragment}")
}
async fn deadline(pool: &PgPool) -> time::OffsetDateTime {
    sqlx::query_scalar("SELECT clock_timestamp()+interval '2 seconds'")
        .fetch_one(pool)
        .await
        .unwrap()
}
async fn expired(pool: &PgPool, at: time::OffsetDateTime) {
    loop {
        let yes: bool = sqlx::query_scalar("SELECT clock_timestamp()>$1")
            .bind(at)
            .fetch_one(pool)
            .await
            .unwrap();
        if yes {
            return;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn unchanged_session_lock_wait_then_expiry_refuses_registration() {
    let f = Fixture::new().await;
    let mut lock = f.pool.begin().await.unwrap();
    let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM auth_sessions WHERE id=$1 FOR UPDATE")
        .bind(f.a.session_id.to_uuid())
        .execute(&mut *lock)
        .await
        .unwrap();
    let scope = SessionDeliveryScope {
        access_expires_at: deadline(&f.pool).await,
        ..f.a
    };
    let r = repo(&f);
    let task = tokio::spawn(async move { r.register(scope, uuid::Uuid::new_v4(), SECRET).await });
    blocked(&f.pool, blocker, "FROM auth_sessions").await;
    expired(&f.pool, scope.access_expires_at).await;
    lock.rollback().await.unwrap();
    assert!(task.await.unwrap().is_err());
    assert_eq!(count(&f, "delivery_cache_instances").await, 0);
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn unchanged_cache_lock_wait_and_cursor_write_wait_check_actual_db_clock() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    advance(&f, a, 0).await;
    for (table, fragment) in [
        ("delivery_cache_instances", "FROM delivery_cache_instances"),
        (
            "cache_delivery_cursors",
            "INSERT INTO cache_delivery_cursors",
        ),
    ] {
        let mut lock = f.pool.begin().await.unwrap();
        let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *lock)
            .await
            .unwrap();
        let query = if table == "delivery_cache_instances" {
            "SELECT id FROM delivery_cache_instances WHERE id=$1 FOR UPDATE"
        } else {
            "SELECT cache_id FROM cache_delivery_cursors WHERE cache_id=$1 FOR UPDATE"
        };
        sqlx::query(query)
            .bind(a.id())
            .execute(&mut *lock)
            .await
            .unwrap();
        let mut c = a;
        c.session.access_expires_at = deadline(&f.pool).await;
        let r = repo(&f);
        let cert = f.eligibility.clone();
        let room = f.room;
        let (mid, ordinal) = f.messages[2];
        let task = tokio::spawn(async move { r.advance(c, &cert, room, mid, ordinal, 0).await });
        blocked(&f.pool, blocker, fragment).await;
        expired(&f.pool, c.session.access_expires_at).await;
        lock.rollback().await.unwrap();
        assert_eq!(
            task.await.unwrap().unwrap(),
            DeliveryAdvance::InactiveSession
        );
        assert_eq!(
            repo(&f)
                .get(a, f.room)
                .await
                .unwrap()
                .unwrap()
                .last_delivery_ordinal,
            1
        );
    }
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn blacklist_and_revocation_while_waiting_cannot_resume_or_recreate_cache() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    let mut lock = f.pool.begin().await.unwrap();
    let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock)
        .await
        .unwrap();
    sqlx::query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1")
        .bind(f.a.session_id.to_uuid())
        .execute(&mut *lock)
        .await
        .unwrap();
    let r = repo(&f);
    let scope = f.a;
    let task = tokio::spawn(async move { r.resume(scope, a.id(), SECRET).await });
    blocked(&f.pool, blocker, "FROM auth_sessions").await;
    lock.commit().await.unwrap();
    assert!(task.await.unwrap().is_err());
    let b = repo(&f)
        .register(f.b, uuid::Uuid::new_v4(), SECRET)
        .await
        .unwrap();
    assert_eq!(advance(&f, b, 0).await, DeliveryAdvance::Advanced);
    sqlx::query("INSERT INTO revoked_tokens(token_hash,participant_id) SELECT token_hash,participant_id FROM auth_sessions WHERE id=$1")
        .bind(f.b.session_id.to_uuid()).execute(&f.pool).await.unwrap();
    assert!(repo(&f).resume(f.b, b.id(), SECRET).await.is_err());
    assert!(repo(&f).get(b, f.room).await.unwrap().is_none());
    assert_eq!(count(&f, "cache_delivery_cursors").await, 1);
    assert_eq!(advance(&f, b, 0).await, DeliveryAdvance::InactiveSession);
}
