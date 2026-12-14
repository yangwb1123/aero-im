use super::*;
use aero_common::{CallId, CallKind, CallMode, Error, RoomKind, WorkspaceRole};
use std::time::Duration;

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn list_call_history_waits_for_and_observes_room_revocation() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect(&std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required"))
        .await
        .unwrap();
    let owner = ParticipantId::new();
    let reader = ParticipantId::new();
    for participant in [owner, reader] {
        sqlx::query("INSERT INTO participants (id,kind,display_name) VALUES ($1,'human','call history fixture')")
            .bind(participant.to_uuid())
            .execute(&pool)
            .await
            .unwrap();
    }
    let workspaces = crate::WorkspaceRepo::new(pool.clone());
    let workspace = workspaces
        .create(
            "Call history fixture".into(),
            format!("calls-{owner}"),
            owner,
        )
        .await
        .unwrap()
        .id;
    workspaces
        .add_member(workspace, reader, WorkspaceRole::Member)
        .await
        .unwrap();
    let rooms = crate::RoomRepo::new(pool.clone());
    let room = rooms
        .create_in_workspace(workspace, RoomKind::Group, Some("Calls".into()), owner)
        .await
        .unwrap()
        .id;
    rooms.add_member(room, reader).await.unwrap();
    let call_id = CallId::new();
    let repo = CallRepo::new(pool.clone());
    repo.start(call_id, room, owner, CallKind::Video, CallMode::Sfu, &[])
        .await
        .unwrap();
    assert_eq!(
        repo.list_for_room_authorized(reader, room, 50)
            .await
            .unwrap()[0]
            .id,
        call_id
    );

    let mut revoke = pool.begin().await.unwrap();
    sqlx::query("DELETE FROM room_members WHERE room_id = $1 AND participant_id = $2")
        .bind(room.to_uuid())
        .bind(reader.to_uuid())
        .execute(&mut *revoke)
        .await
        .unwrap();
    let mut waiting =
        tokio::spawn(async move { repo.list_for_room_authorized(reader, room, 50).await });
    assert!(
        tokio::time::timeout(Duration::from_millis(150), &mut waiting)
            .await
            .is_err()
    );
    revoke.commit().await.unwrap();
    let result = tokio::time::timeout(Duration::from_secs(3), waiting)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(result, Err(Error::Forbidden(_))));
}
