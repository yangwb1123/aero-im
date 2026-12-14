use super::*;
use aero_common::RoomKind;
use sqlx::PgPool;

async fn insert_stream(
    pool: &PgPool,
    id: Ulid,
    owner: ParticipantId,
    room: Option<RoomId>,
    status: &str,
    started_at: Option<OffsetDateTime>,
) {
    sqlx::query("INSERT INTO streams (id, owner_id, room_id, title, stream_key, status, protocol, started_at)
                 VALUES ($1, $2, $3, 'catalog fixture', $4, $5, 'rtmp', $6)")
        .bind(Uuid::from_u128(id.0))
        .bind(owner.to_uuid())
        .bind(room.map(|room| room.to_uuid()))
        .bind(format!("catalog-fixture-{id}"))
        .bind(status)
        .bind(started_at)
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires owned Postgres with all migrations"]
async fn public_catalog_is_capped_and_excludes_room_and_non_live_streams() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect(&std::env::var("DATABASE_URL").expect("owned DATABASE_URL required"))
        .await
        .unwrap();
    let owner = ParticipantId::new();
    sqlx::query(
        "INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', 'catalog fixture')",
    )
    .bind(owner.to_uuid())
    .execute(&pool)
    .await
    .unwrap();
    let workspace = crate::WorkspaceRepo::new(pool.clone())
        .create("Catalog fixture".into(), format!("catalog-{owner}"), owner)
        .await
        .unwrap()
        .id;
    let room = crate::RoomRepo::new(pool.clone())
        .create_in_workspace(
            workspace,
            RoomKind::Group,
            Some("Catalog room".into()),
            owner,
        )
        .await
        .unwrap()
        .id;

    let timestamp = time::macros::datetime!(2099-01-01 12:00:00 UTC);
    let newer = timestamp + time::Duration::microseconds(1);
    let older = timestamp - time::Duration::microseconds(1);
    let first = Ulid::new().0 & !0xffff;
    let tied: Vec<_> = (0..52).map(|index| Ulid(first + index)).collect();
    for id in &tied {
        insert_stream(&pool, *id, owner, None, "live", Some(timestamp)).await;
    }
    let latest = Ulid(first + 60);
    let no_timestamp = Ulid(first + 61);
    let room_stream = Ulid(first + 62);
    insert_stream(&pool, latest, owner, None, "live", Some(newer)).await;
    insert_stream(&pool, no_timestamp, owner, None, "live", None).await;
    insert_stream(&pool, room_stream, owner, Some(room), "live", Some(newer)).await;
    insert_stream(&pool, Ulid(first + 63), owner, None, "live", Some(older)).await;
    insert_stream(&pool, Ulid(first + 64), owner, None, "idle", Some(newer)).await;
    insert_stream(&pool, Ulid(first + 65), owner, None, "ended", Some(newer)).await;

    let repo = StreamRepo::new(pool);
    let results = repo.list_public_live().await.unwrap();
    let expected: Vec<_> = std::iter::once(latest)
        .chain(tied.into_iter().rev().take(49))
        .collect();
    assert_eq!(
        results.iter().map(|row| row.id).collect::<Vec<_>>(),
        expected
    );
    assert!(results
        .iter()
        .all(|row| row.room_id.is_none() && row.status == StreamStatus::Live));
    let entry = serde_json::to_value(&results[0]).unwrap();
    assert!(entry.get("room_id").is_some_and(serde_json::Value::is_null));
    assert!(entry.get("stream_key").is_none());
    assert_eq!(entry["started_at"], "2099-01-01T12:00:00.000001Z");

    let legacy = repo.list_live().await.unwrap();
    assert!(legacy.iter().any(|row| row.id == room_stream));
    assert!(legacy.iter().any(|row| row.id == no_timestamp));
}
