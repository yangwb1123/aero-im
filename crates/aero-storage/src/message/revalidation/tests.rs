use super::*;
use crate::message::recall_tests::Fixture;
use sqlx::postgres::PgPoolOptions;
use std::time::Duration;

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn revalidation_is_scoped_and_returns_current_versions_and_recall_markers() {
    std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required");
    let room = Fixture::create("revalidation").await;
    let foreign = Fixture::create("revalidation-foreign").await;
    room.enroll(room.author, "owner").await;
    foreign.enroll(foreign.author, "owner").await;
    let repo = MessageRepo::new(room.pool.clone());

    let visible = room.insert_message(room.author, "visible body").await;
    let recalled = room
        .insert_message(room.author, "recalled original body")
        .await;
    let deleted = room.insert_message(room.author, "deleted body").await;
    let expired = room.insert_message(room.author, "expired body").await;
    let foreign_message = foreign.insert_message(foreign.author, "foreign body").await;
    assert!(repo.soft_delete(deleted.id).await.unwrap());
    repo.recall_outboxed_authorized(recalled.id, room.author, time::Duration::ZERO, None)
        .await
        .unwrap()
        .unwrap();
    sqlx::query("UPDATE messages SET expires_at = now() - interval '1 second' WHERE id = $1")
        .bind(expired.id.to_uuid())
        .execute(&room.pool)
        .await
        .unwrap();

    let missing = MessageId::new();
    let ids = [
        foreign_message.id,
        recalled.id,
        deleted.id,
        visible.id,
        missing,
        expired.id,
    ];
    let rows = repo
        .revalidate_visible(room.author, room.room, &ids)
        .await
        .unwrap();
    assert_eq!(
        rows.iter().map(|message| message.id).collect::<Vec<_>>(),
        vec![recalled.id, visible.id]
    );
    assert_eq!(rows[0].searchable_text(), RECALLED_MESSAGE_PLACEHOLDER);
    assert!(rows[0].recalled_at.is_some() && rows[0].version > recalled.version);
    assert_eq!(rows[1].searchable_text(), "visible body");
    assert_eq!(rows[1].version, visible.version);
    assert!(repo
        .revalidate_visible(room.author, room.room, &[missing])
        .await
        .unwrap()
        .is_empty());
    assert!(matches!(
        repo.revalidate_visible(foreign.author, room.room, &ids)
            .await,
        Err(Error::Forbidden(_))
    ));
    assert!(matches!(
        repo.revalidate_visible(room.author, RoomId::new(), &ids)
            .await,
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        repo.revalidate_visible(room.author, room.room, &[visible.id, visible.id])
            .await,
        Err(Error::Invalid(_))
    ));
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn revalidation_waits_for_revocation_before_reading_any_messages() {
    let url = std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required");
    let room = Fixture::create("revalidation-revocation").await;
    room.enroll(room.author, "owner").await;
    let message = room
        .insert_message(room.author, "must remain private")
        .await;
    let reader_pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    let reader_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&reader_pool)
        .await
        .unwrap();
    let mut revocation = room.pool.begin().await.unwrap();
    let writer_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *revocation)
        .await
        .unwrap();
    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.room.to_uuid())
        .bind(room.author.to_uuid())
        .execute(&mut *revocation)
        .await
        .unwrap();
    let reader = MessageRepo::new(reader_pool);
    let actor = room.author;
    let target = room.room;
    let query = tokio::spawn(async move {
        reader
            .revalidate_visible(actor, target, &[message.id])
            .await
    });
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let blocked: bool = sqlx::query_scalar("SELECT $2 = ANY(pg_blocking_pids($1))")
                .bind(reader_pid)
                .bind(writer_pid)
                .fetch_one(&room.pool)
                .await
                .unwrap();
            if blocked {
                break;
            }
            assert!(
                !query.is_finished(),
                "read must wait for the room access change"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("revalidation must wait for the actual revocation transaction");
    revocation.commit().await.unwrap();
    assert!(matches!(query.await.unwrap(), Err(Error::Forbidden(_))));
}
