//! Actual lock waits + rollback clocks, using only this run's fresh PG.
use super::*;

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn ack_waiting_on_unchanged_session_lock_expires_without_advancing() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    advance(&f, a, 0).await;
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
    let mut c = a;
    c.session.access_expires_at = deadline(&f.pool).await;
    let r = repo(&f);
    let cert = f.eligibility.clone();
    let room = f.room;
    let (mid, ordinal) = f.messages[2];
    let task = tokio::spawn(async move { r.advance(c, &cert, room, mid, ordinal, 0).await });
    blocked(&f.pool, blocker, "FROM auth_sessions").await;
    expired(&f.pool, c.session.access_expires_at).await;
    lock.rollback().await.unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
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
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn revocation_while_ack_waits_purges_and_never_resurrects_cache_context() {
    let f = Fixture::new().await;
    let a = cache(&f).await;
    advance(&f, a, 0).await;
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
    let cert = f.eligibility.clone();
    let room = f.room;
    let (mid, ordinal) = f.messages[2];
    let task = tokio::spawn(async move { r.advance(a, &cert, room, mid, ordinal, 0).await });
    blocked(&f.pool, blocker, "FROM auth_sessions").await;
    lock.commit().await.unwrap();
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap(),
        DeliveryAdvance::InactiveSession
    );
    assert_eq!(count(&f, "delivery_cache_instances").await, 0);
    assert_eq!(count(&f, "cache_delivery_cursors").await, 0);
    assert!(repo(&f).resume(f.a, a.id(), SECRET).await.is_err());
}
