use super::*;
use aero_common::RoomKind;
use sqlx::{postgres::PgPoolOptions, PgPool};
use std::time::Duration;

async fn test_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(5)
        .connect(&std::env::var("DATABASE_URL").expect("owned DATABASE_URL required"))
        .await
        .unwrap()
}

async fn participant(pool: &PgPool) -> ParticipantId {
    let actor = ParticipantId::new();
    sqlx::query(
        "INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', 'creator fixture')",
    )
    .bind(actor.to_uuid())
    .execute(pool)
    .await
    .unwrap();
    actor
}

#[tokio::test]
#[ignore = "requires owned Postgres with all migrations"]
async fn same_owner_intent_replays_current_state_without_revealing_a_credential() {
    let pool = test_pool().await;
    let owner = participant(&pool).await;
    let other = participant(&pool).await;
    let repo = StreamRepo::new(pool);
    let intent = Uuid::new_v4();
    let original_title = "Creator stream";
    let create =
        || repo.create_owner_unbound(owner, intent, original_title.into(), StreamProtocol::Rtmp);
    let (left, right) = tokio::join!(create(), create());
    let (left, right) = (left.unwrap(), right.unwrap());
    assert_eq!(left.id, right.id);
    assert_ne!(left.stream_key.is_some(), right.stream_key.is_some());
    assert_eq!(left.status, StreamStatus::Idle);

    repo.update_title(left.id, "Updated title").await.unwrap();
    repo.mark_ended(left.id).await.unwrap();
    let replay = create().await.unwrap();
    assert_eq!(replay.id, left.id);
    assert_eq!(replay.title, original_title);
    assert_eq!(replay.status, StreamStatus::Ended);
    assert!(replay.stream_key.is_none());
    for (title, protocol) in [
        ("Updated title", StreamProtocol::Rtmp),
        (original_title, StreamProtocol::Srt),
    ] {
        assert!(matches!(
            repo.create_owner_unbound(owner, intent, title.into(), protocol)
                .await,
            Err(CreatorStreamError::IdempotencyConflict)
        ));
    }

    let independent = repo
        .create_owner_unbound(other, intent, original_title.into(), StreamProtocol::Rtmp)
        .await
        .unwrap();
    assert_ne!(independent.id, left.id);
    assert!(independent.stream_key.is_some());
    let listed = repo.list_owner_unbound(owner).await.unwrap();
    assert_eq!(
        listed.iter().map(|row| row.id).collect::<Vec<_>>(),
        [left.id]
    );
    assert_eq!(listed[0].title, "Updated title");
    assert!(serde_json::to_value(&listed[0])
        .unwrap()
        .get("stream_key")
        .is_none());
}

#[tokio::test]
#[ignore = "requires owned Postgres with all migrations"]
async fn creator_rotation_obeys_current_scope_without_changing_legacy_rotation() {
    let pool = test_pool().await;
    let owner = participant(&pool).await;
    let outsider = participant(&pool).await;
    let workspaces = crate::WorkspaceRepo::new(pool.clone());
    let workspace = workspaces
        .create("Creator fixture".into(), format!("creator-{owner}"), owner)
        .await
        .unwrap()
        .id;
    let room = crate::RoomRepo::new(pool.clone())
        .create_in_workspace(workspace, RoomKind::Group, None, owner)
        .await
        .unwrap()
        .id;
    let repo = StreamRepo::new(pool);
    let local = repo
        .create_owner_unbound(
            owner,
            Uuid::new_v4(),
            "Standalone".into(),
            StreamProtocol::Srt,
        )
        .await
        .unwrap();
    let associated = repo
        .create(NewStream {
            owner_id: owner,
            room_id: Some(room),
            title: "Associated".into(),
            protocol: StreamProtocol::Whip,
            stream_key: None,
        })
        .await
        .unwrap();
    assert_eq!(
        repo.list_owner_unbound(owner)
            .await
            .unwrap()
            .iter()
            .map(|row| row.id)
            .collect::<Vec<_>>(),
        [local.id]
    );

    assert!(repo
        .rotate_owner_unbound_key(outsider, local.id)
        .await
        .unwrap()
        .is_none());
    assert!(repo
        .rotate_owner_unbound_key(owner, associated.id)
        .await
        .unwrap()
        .is_none());
    let (replacement, protocol) = repo
        .rotate_owner_unbound_key(owner, local.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(protocol, StreamProtocol::Srt);
    assert!(local.stream_key.as_deref() != Some(replacement.as_str()));
    assert!(repo
        .rotate_key(associated.id, owner)
        .await
        .unwrap()
        .is_some());
}

#[tokio::test]
#[ignore = "requires owned Postgres with all migrations"]
async fn creator_writes_wait_for_and_observe_account_retirement() {
    let pool = test_pool().await;
    let owner = participant(&pool).await;
    let repo = StreamRepo::new(pool.clone());
    let initial = repo
        .create_owner_unbound(
            owner,
            Uuid::new_v4(),
            "Initial".into(),
            StreamProtocol::Whip,
        )
        .await
        .unwrap();
    let mut retirement = pool.begin().await.unwrap();
    sqlx::query("UPDATE participants SET deleted_at = now() WHERE id = $1")
        .bind(owner.to_uuid())
        .execute(&mut *retirement)
        .await
        .unwrap();
    let mut waiting = tokio::spawn(async move {
        repo.create_owner_unbound(owner, Uuid::new_v4(), "Late".into(), StreamProtocol::Whip)
            .await
    });
    assert!(
        tokio::time::timeout(Duration::from_millis(150), &mut waiting)
            .await
            .is_err()
    );
    retirement.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(3), waiting)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(result, Err(CreatorStreamError::InactiveOwner)));
    let repo = StreamRepo::new(pool);
    assert!(repo.list_owner_unbound(owner).await.unwrap().is_empty());
    assert!(matches!(
        repo.rotate_owner_unbound_key(owner, initial.id).await,
        Err(CreatorStreamError::InactiveOwner)
    ));
}

#[tokio::test]
#[ignore = "requires owned Postgres with all migrations"]
async fn owner_history_caps_results_and_uses_id_to_order_equal_times() {
    let pool = test_pool().await;
    let owner = participant(&pool).await;
    let ids: Vec<_> = (0..52).map(|_| Uuid::new_v4()).collect();
    sqlx::query("INSERT INTO streams (id, owner_id, title, stream_key, protocol, created_at)
                 SELECT id, $1, 'owner historical fixture', 'catalog-fixture-' || id::text, 'rtmp', $2
                   FROM unnest($3::uuid[]) AS rows(id)")
        .bind(owner.to_uuid())
        .bind(time::macros::datetime!(2026-01-01 12:00:00 UTC))
        .bind(&ids)
        .execute(&pool)
        .await
        .unwrap();
    let mut sorted = ids;
    sorted.sort_unstable();
    let expected: Vec<_> = sorted
        .into_iter()
        .rev()
        .take(50)
        .map(|id| Ulid(id.as_u128()))
        .collect();
    let streams = StreamRepo::new(pool)
        .list_owner_unbound(owner)
        .await
        .unwrap();
    assert_eq!(
        streams.iter().map(|row| row.id).collect::<Vec<_>>(),
        expected
    );
}
