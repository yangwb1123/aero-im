//! Only the cutover artifact's final sync/parity section is executed here.
//! No FK rewrite, table exchange, rollback, or production cutover acceptance.
use super::{recall_tests::Fixture, MessageRepo};
use aero_common::EmbeddingSpace;

#[tokio::test]
#[ignore = "requires EMPTY fully migrated disposable PG; serial; no other test writers"]
async fn exact_final_sync_artifact_reconciles_content_then_space_proof() {
    let f = Fixture::create("artifact-index-sync").await;
    f.enroll(f.author, "owner").await;
    let repo = MessageRepo::new(f.pool.clone());
    let ns = EmbeddingSpace::new("test:a").unwrap();
    let msg = f.insert_message(f.author, "before shadow copy").await;
    let snap = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(repo
        .update_embedding_for_space(&snap, vec![0.5; 1024], &ns)
        .await
        .unwrap());
    sqlx::query("SELECT * FROM backfill_messages_partition(5000)")
        .execute(&f.pool)
        .await
        .unwrap();
    repo.edit_outboxed_system(
        msg.id,
        vec![aero_common::Block::text("after shadow copy")],
        1,
        None,
        None,
    )
    .await
    .unwrap()
    .unwrap();
    let snap = repo.get_index_snapshot(msg.id).await.unwrap().unwrap();
    assert!(repo
        .update_embedding_for_space(&snap, vec![0.75; 1024], &ns)
        .await
        .unwrap());
    let migration = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../migrations/0253_embedding_space_provenance.sql"
    ));
    sqlx::raw_sql(migration).execute(&f.pool).await.unwrap();
    assert!(
        repo.get_index_snapshot(msg.id)
            .await
            .unwrap()
            .unwrap()
            .has_embedding_for_space(&ns),
        "idempotent DDL must not relabel or discard a known publication"
    );
    let artifact = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/runbooks/messages-cutover.sql"
    ));
    let (_, section) = artifact
        .split_once("-- Full-column reconciliation")
        .unwrap();
    let (sql, _) = section
        .split_once("-- 2a) FREE THE CANONICAL INDEX NAMES")
        .unwrap();
    // Restore the opening comment removed by split_once.
    let sql = format!("-- Full-column reconciliation{sql}");
    let mut tx = f.pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE messages IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::raw_sql(&sql).execute(&mut *tx).await.unwrap();
    let copied: bool=sqlx::query_scalar("SELECT version=2 AND embedding_version=2 AND embedding_space='test:a' AND embedding_write_id IS NOT NULL FROM messages_partitioned WHERE id=$1")
        .bind(msg.id.to_uuid()).fetch_one(&mut *tx).await.unwrap();
    assert!(copied);
    tx.rollback().await.unwrap();
    f.cleanup().await;
}
