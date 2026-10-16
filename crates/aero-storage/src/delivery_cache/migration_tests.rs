//! DDL only in its own drained disposable DB, NEVER alongside active ACK tests.
use super::*;
use crate::{session_delivery_cursor::db_tests::Fixture, DeliveryAdvance};

#[tokio::test]
#[ignore = "requires exclusively owned fully migrated disposable PostgreSQL"]
async fn additive_cache_ddl_reapplication_preserves_data_only_with_writers_drained() {
    let f = Fixture::new().await;
    let repo = DeliveryCacheRepo::new(f.pool.clone());
    let secret = "ab".repeat(32);
    let cache = repo
        .register(f.a, uuid::Uuid::new_v4(), &secret)
        .await
        .unwrap();
    assert_eq!(
        repo.advance(cache, &f.eligibility, f.room, f.messages[0].0, 1, 0)
            .await
            .unwrap(),
        DeliveryAdvance::Advanced
    );
    for _ in 0..2 {
        sqlx::raw_sql(include_str!(
            "../../../../migrations/0256_delivery_cache_instances.sql"
        ))
        .execute(&f.pool)
        .await
        .unwrap();
        assert_eq!(
            repo.resume(f.a, cache.id(), &secret).await.unwrap().id(),
            cache.id()
        );
        assert_eq!(
            repo.get(cache, f.room)
                .await
                .unwrap()
                .unwrap()
                .last_delivery_ordinal,
            1
        );
    }
}
