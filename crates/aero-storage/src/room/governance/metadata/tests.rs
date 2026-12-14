use super::*;
use crate::WorkspaceRepo;
use aero_common::{RoomKind, WorkspaceRole};
use sqlx::PgPool;

async fn participant(pool: &PgPool) -> ParticipantId {
    let participant = ParticipantId::new();
    sqlx::query(
        "INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', 'Visibility')",
    )
    .bind(participant.to_uuid())
    .execute(pool)
    .await
    .unwrap();
    participant
}

async fn fixture() -> (PgPool, RoomId, WorkspaceId, ParticipantId, ParticipantId) {
    let url = std::env::var("DATABASE_URL").expect("requires disposable DATABASE_URL");
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy(&url)
        .unwrap();
    let owner = participant(&pool).await;
    let member = participant(&pool).await;
    let workspaces = WorkspaceRepo::new(pool.clone());
    let workspace = workspaces
        .create("Visibility".into(), format!("visibility-{owner}"), owner)
        .await
        .unwrap()
        .id;
    workspaces
        .add_member(workspace, member, WorkspaceRole::Member)
        .await
        .unwrap();
    let rooms = RoomRepo::new(pool.clone());
    let room = rooms
        .create_in_workspace_authorized(
            workspace,
            RoomKind::Channel,
            Some("Visibility".into()),
            owner,
        )
        .await
        .unwrap()
        .id;
    rooms.add_member(room, member).await.unwrap();
    (pool, room, workspace, owner, member)
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn channel_visibility_guards_changes_and_audits_in_transaction() {
    let (pool, room, workspace, owner, member) = fixture().await;
    let rooms = RoomRepo::new(pool.clone());
    assert!(matches!(
        rooms.channel_visibility_authorized(room, member).await,
        Err(RoomMembershipWriteError::NotAuthorized)
    ));
    let snapshot = rooms
        .channel_visibility_authorized(room, owner)
        .await
        .unwrap();
    assert_eq!((snapshot.workspace_id, snapshot.room_id), (workspace, room));
    assert!(snapshot.is_private);
    assert!(!snapshot.is_archived);

    let publish = ChannelMetaPatch {
        is_private: Some(false),
        ..Default::default()
    };
    let (first, second) = tokio::join!(
        rooms.patch_channel_with_expectations(
            room,
            owner,
            publish.clone(),
            observed_visibility(true)
        ),
        rooms.patch_channel_with_expectations(room, owner, publish, observed_visibility(true)),
    );
    assert!(matches!(
        (first, second),
        (Ok(false), Err(RoomMembershipWriteError::VisibilityChanged))
            | (Err(RoomMembershipWriteError::VisibilityChanged), Ok(false))
    ));
    let audit = AuditRepo::new(pool.clone());
    let logs = audit
        .list_for_workspace(workspace, None, None)
        .await
        .unwrap();
    let log: Vec<_> = logs
        .iter()
        .filter(|entry| entry.action == "channel.metadata_changed")
        .collect();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].actor_id, Some(owner));
    assert_eq!(
        log[0].detail,
        json!({"room_id": room,
        "changed": [{"field": "visibility", "old": true, "new": false}]})
    );

    let constraint = format!(
        "deny_channel_visibility_audit_{}",
        uuid::Uuid::new_v4().simple()
    );
    sqlx::query(&format!(
        "ALTER TABLE audit_events ADD CONSTRAINT {constraint} CHECK \
         (action <> 'channel.metadata_changed' OR target IS DISTINCT FROM '{room}') NOT VALID"
    ))
    .execute(&pool)
    .await
    .unwrap();
    let blocked = rooms
        .patch_channel_with_expectations(
            room,
            owner,
            ChannelMetaPatch {
                is_private: Some(true),
                ..Default::default()
            },
            observed_visibility(false),
        )
        .await;
    sqlx::query(&format!(
        "ALTER TABLE audit_events DROP CONSTRAINT {constraint}"
    ))
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(
        blocked,
        Err(RoomMembershipWriteError::Storage(sqlx::Error::Database(_)))
    ));
    assert!(
        !rooms
            .channel_visibility_authorized(room, owner)
            .await
            .unwrap()
            .is_private
    );
}

fn observed_visibility(value: bool) -> ChannelMetaExpectation {
    ChannelMetaExpectation {
        is_private: Some(value),
        ..Default::default()
    }
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn channel_topic_checks_exact_baseline_and_current_room_access() {
    let (pool, room, workspace, owner, member) = fixture().await;
    let rooms = RoomRepo::new(pool.clone());
    assert_eq!(
        rooms
            .channel_topic_authorized(member, room)
            .await
            .unwrap()
            .topic,
        None
    );
    assert!(matches!(
        rooms
            .channel_topic_authorized(participant(&pool).await, room)
            .await,
        Err(Error::Forbidden(_))
    ));
    let edit = |topic: &str| ChannelMetaPatch {
        topic: Some(Some(topic.into())),
        ..Default::default()
    };
    let unset = || ChannelMetaExpectation {
        topic: Some(None),
        ..Default::default()
    };
    let (first, second) = tokio::join!(
        rooms.patch_channel_with_expectations(room, owner, edit("first"), unset()),
        rooms.patch_channel_with_expectations(room, owner, edit("second"), unset()),
    );
    let chosen = match (first, second) {
        (Ok(true), Err(RoomMembershipWriteError::TopicChanged)) => "first",
        (Err(RoomMembershipWriteError::TopicChanged), Ok(true)) => "second",
        outcome => panic!("expected a single committed topic; got {outcome:?}"),
    };
    let snapshot = rooms.channel_topic_authorized(member, room).await.unwrap();
    assert_eq!((snapshot.workspace_id, snapshot.room_id), (workspace, room));
    assert_eq!(snapshot.topic.as_deref(), Some(chosen));
    assert!(matches!(
        rooms
            .patch_channel_with_expectations(room, member, edit("no authority"), unset())
            .await,
        Err(RoomMembershipWriteError::NotAuthorized)
    ));
    let unexpectedly_repeated: i64 =
        sqlx::query_scalar("SELECT count(*) FROM channel_topic_history WHERE room_id = $1")
            .bind(room.to_uuid())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(unexpectedly_repeated, 1);
    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(member.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        rooms.channel_topic_authorized(member, room).await,
        Err(Error::Forbidden(_))
    ));
}
