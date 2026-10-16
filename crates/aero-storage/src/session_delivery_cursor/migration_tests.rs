//! DDL rehearsal, separately from concurrent ACK drills. Requires a serial,
//! maintenance-like DB: idempotent SQL is not a live-writer rollout guarantee.
use super::{db_tests::Fixture, SessionDeliveryCursorRepo};

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL, no concurrent writers"]
async fn additive_migration_reapply_preserves_existing_session_progress() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 2, 0).await);
    assert!(f.advance(f.b, 0, 0).await);
    sqlx::raw_sql(include_str!(
        "../../../../migrations/0254_session_delivery_cursors.sql"
    ))
    .execute(&f.pool)
    .await
    .unwrap();
    let repo = SessionDeliveryCursorRepo::new(f.pool.clone());
    for (scope, expected) in [(f.a, 3), (f.b, 1)] {
        assert_eq!(
            repo.get(scope, f.room)
                .await
                .unwrap()
                .unwrap()
                .last_delivery_ordinal,
            expected
        );
    }
}
