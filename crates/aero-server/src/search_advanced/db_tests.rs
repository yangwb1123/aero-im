use super::*;
use aero_common::RoomKind;
use aero_storage::{MessageRepo, NewMessage, RoomRepo, WorkspaceRepo};
use std::time::Duration;

#[tokio::test]
#[ignore = "requires live Postgres"]
async fn advanced_search_recomputes_the_page_when_a_locked_candidate_expires() {
    let database = std::env::var("DATABASE_URL").expect("isolated database");
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(5)
        .connect(&database)
        .await
        .unwrap();
    let actor = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', 'Advanced search proof')")
        .bind(actor.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    let workspace = WorkspaceRepo::new(pool.clone())
        .create(
            "Advanced search proof".into(),
            format!("advanced-search-{actor}"),
            actor,
        )
        .await
        .unwrap()
        .id;
    let room = RoomRepo::new(pool.clone())
        .create_in_workspace(workspace, RoomKind::Group, Some("Proof room".into()), actor)
        .await
        .unwrap()
        .id;
    let messages = MessageRepo::new(pool.clone());
    let insert = |text: &str| {
        messages.insert(NewMessage {
            room_id: room,
            sender_id: actor,
            blocks: vec![aero_common::Block::text(text)],
            reply_to: None,
            metadata: serde_json::Value::Null,
            expires_at: None,
        })
    };
    let valid = insert("visible").await.unwrap().id;
    let expiring = insert("soon past its TTL").await.unwrap().id;
    let mut expiration = pool.begin().await.unwrap();
    let writer = sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
        .fetch_one(&mut *expiration)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE messages SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1",
    )
    .bind(expiring.to_uuid())
    .execute(&mut *expiration)
    .await
    .unwrap();

    let search_pool = pool.clone();
    let request = tokio::spawn(async move {
        let query = format!("in:{room}");
        proved_page(
            &AdvancedSearchRepo::new(search_pool.clone()),
            &SearchFeedbackRepo::new(search_pool),
            (actor, workspace),
            (&query, &parse_search_query(&query)),
            2,
            None,
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (
                 SELECT 1 FROM pg_stat_activity
                  WHERE query LIKE '%AS expected(id, room_id)%'
                    AND $1 = ANY(pg_blocking_pids(pid))
             )",
        )
        .bind(writer)
        .fetch_one(&pool)
        .await
        .unwrap()
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("first proof reached the candidate lock before the expiry committed");
    expiration.commit().await.unwrap();

    let (hits, next, impression) = request.await.unwrap().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].message.id, valid);
    assert!(next.is_none());
    let snapshots = sqlx::query_as::<_, (uuid::Uuid, Vec<uuid::Uuid>)>(
        "SELECT id, result_ids FROM search_impressions WHERE workspace_id = $1 AND participant_id = $2",
    )
    .bind(workspace.to_uuid())
    .bind(actor.to_uuid())
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(snapshots, vec![(impression.id, vec![valid.to_uuid()])]);
}
