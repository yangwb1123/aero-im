//! DDL idempotence on a drained disposable database, NOT live-writer rollout.
use super::*;
use crate::session_delivery_cursor::db_tests::Fixture;

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL; run serially without writers"]
async fn drained_epoch_ddl_reapply_preserves_stamps_and_session_floors() {
    let f = Fixture::new().await;
    f.repo()
        .advance(f.a, &f.eligibility, f.room, f.messages[0].0, 1, 0)
        .await
        .unwrap();
    for _ in 0..2 {
        sqlx::raw_sql(include_str!(
            "../../../../migrations/0255_delivery_eligibility_epochs.sql"
        ))
        .execute(&f.pool)
        .await
        .unwrap();
        assert_eq!(
            DeliveryEligibilityRepo::new(f.pool.clone())
                .capture(f.actor, f.room)
                .await
                .unwrap()
                .unwrap(),
            f.eligibility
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
    }
}
