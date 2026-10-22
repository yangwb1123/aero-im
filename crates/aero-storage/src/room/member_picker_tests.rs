use super::*;
use aero_common::{RoomKind, WorkspaceId};
use sqlx::{postgres::PgConnectOptions, PgPool};
use std::time::Duration;

struct Fixture {
    pool: PgPool,
    application: String,
    workspace: WorkspaceId,
    room: RoomId,
    owner: ParticipantId,
    actor: ParticipantId,
}

async fn fixture() -> Fixture {
    let application = format!("u07-picker-{}", uuid::Uuid::new_v4());
    // No fallback to a shared developer database. The caller supplies the fresh,
    // fully migrated exact-owner test database explicitly.
    let options = std::env::var("DATABASE_URL")
        .expect("requires disposable DATABASE_URL")
        .parse::<PgConnectOptions>()
        .unwrap()
        .application_name(&application);
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(6)
        .connect_lazy_with(options);
    let owner = ParticipantId::new();
    sqlx::query("INSERT INTO participants(id,kind,display_name) VALUES($1,'human','picker owner')")
        .bind(owner.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    let workspace = crate::WorkspaceRepo::new(pool.clone())
        .create("Picker fixture".into(), format!("picker-{owner}"), owner)
        .await
        .unwrap()
        .id;
    let room = RoomRepo::new(pool.clone())
        .create_in_workspace(
            workspace,
            RoomKind::Group,
            Some("picker room".into()),
            owner,
        )
        .await
        .unwrap()
        .id;
    let mut f = Fixture {
        pool,
        application,
        workspace,
        room,
        owner,
        actor: owner,
    };
    f.actor = member(&f, "human", true).await;
    f
}

async fn member(f: &Fixture, kind: &str, in_room: bool) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query("INSERT INTO participants(id,kind,display_name) VALUES($1,$2,'picker candidate')")
        .bind(id.to_uuid())
        .bind(kind)
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_members(workspace_id,participant_id,role) VALUES($1,$2,'member')",
    )
    .bind(f.workspace.to_uuid())
    .bind(id.to_uuid())
    .execute(&f.pool)
    .await
    .unwrap();
    if in_room {
        RoomRepo::new(f.pool.clone())
            .add_member(f.room, id)
            .await
            .unwrap();
    }
    id
}

async fn page(f: &Fixture) -> RoomMemberPage {
    RoomRepo::new(f.pool.clone())
        .member_picker_page(f.room, f.actor, None, 50)
        .await
        .unwrap()
}

#[tokio::test]
async fn picker_invalid_limits_fail_before_database_io() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://invalid:1/unused")
        .unwrap();
    for limit in [i64::MIN, 0, 51, i64::MAX] {
        assert!(matches!(
            RoomRepo::new(pool.clone())
                .member_picker_page(RoomId::new(), ParticipantId::new(), None, limit)
                .await,
            Err(MemberPageError::InvalidLimit)
        ));
    }
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn picker_pages_are_bounded_minimal_exclusive_and_room_scoped() {
    let f = fixture().await;
    let repo = RoomRepo::new(f.pool.clone());
    for _ in 0..53 {
        member(&f, "human", true).await;
    }
    let outsider = member(&f, "human", false).await;
    sqlx::query("UPDATE participants SET display_name=$1, avatar_url='https://remote.invalid/image' WHERE id IN (SELECT participant_id FROM room_members WHERE room_id=$2)")
        .bind("\n\t界\"\\".repeat(100)).bind(f.room.to_uuid()).execute(&f.pool).await.unwrap();
    let first = repo
        .member_picker_page(f.room, f.actor, None, 50)
        .await
        .unwrap();
    assert_eq!(first.members.len(), 50);
    assert_eq!(first.next_after, first.members.last().map(|m| m.id));
    assert!(first
        .members
        .windows(2)
        .all(|w| w[0].id.to_uuid() < w[1].id.to_uuid()));
    let value = serde_json::to_value(&first).unwrap();
    assert!(serde_json::to_vec(&first).unwrap().len() <= 32 * 1024);
    assert!(value["members"].as_array().unwrap().iter().all(|m| {
        m.as_object().unwrap().len() == 2
            && m.get("id").is_some()
            && m.get("display_name").is_some()
    }));
    assert!(first
        .members
        .iter()
        .all(|m| m.display_name.chars().count() == 80));
    let second = repo
        .member_picker_page(f.room, f.actor, first.next_after, 50)
        .await
        .unwrap();
    assert_eq!(second.members.len(), 5);
    assert!(second.next_after.is_none());
    assert!(second
        .members
        .iter()
        .all(|m| !first.members.iter().any(|n| m.id == n.id)));
    assert!(first
        .members
        .iter()
        .chain(&second.members)
        .all(|m| m.id != outsider));
    let end = repo
        .member_picker_page(
            f.room,
            f.actor,
            Some(ParticipantId::from_uuid(uuid::Uuid::from_u128(u128::MAX))),
            1,
        )
        .await
        .unwrap();
    assert!(end.members.is_empty() && end.next_after.is_none());
    assert!(matches!(
        repo.member_picker_page(f.room, outsider, None, 1).await,
        Err(MemberPageError::Forbidden)
    ));
    let other = repo
        .create_in_workspace(f.workspace, RoomKind::Group, None, f.owner)
        .await
        .unwrap()
        .id;
    assert!(matches!(
        repo.member_picker_page(other, f.actor, first.next_after, 1)
            .await,
        Err(MemberPageError::Forbidden)
    ));
    assert!(matches!(
        repo.member_picker_page(RoomId::new(), f.actor, None, 1)
            .await,
        Err(MemberPageError::Forbidden)
    ));
    // The old method remains complete and unchanged, not silently truncated.
    assert_eq!(repo.members(f.room).await.unwrap().len(), 55);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn picker_filters_deleted_deactivated_workspace_removed_and_human_2fa() {
    let f = fixture().await;
    let deleted = member(&f, "human", true).await;
    let deactivated = member(&f, "human", true).await;
    let removed = member(&f, "human", true).await;
    let human = member(&f, "human", true).await;
    let bot = member(&f, "bot", true).await;
    let agent = member(&f, "agent", true).await;
    sqlx::query("UPDATE participants SET deleted_at=clock_timestamp() WHERE id=$1")
        .bind(deleted.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO workspace_deactivations(workspace_id,participant_id,deactivated_by) VALUES($1,$2,$3)")
        .bind(f.workspace.to_uuid()).bind(deactivated.to_uuid()).bind(f.owner.to_uuid()).execute(&f.pool).await.unwrap();
    sqlx::query("DELETE FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid())
        .bind(removed.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    for id in [f.owner, f.actor] {
        sqlx::query("INSERT INTO totp_secrets(participant_id,secret,activated) VALUES($1,'isolated-fixture',true)")
            .bind(id.to_uuid()).execute(&f.pool).await.unwrap();
    }
    sqlx::query("UPDATE workspaces SET require_2fa=true WHERE id=$1")
        .bind(f.workspace.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    let ids: Vec<_> = page(&f).await.members.into_iter().map(|m| m.id).collect();
    for id in [deleted, deactivated, removed, human] {
        assert!(!ids.contains(&id));
    }
    for id in [f.owner, f.actor, bot, agent] {
        assert!(ids.contains(&id));
    }
    sqlx::query("UPDATE totp_secrets SET activated=false WHERE participant_id=$1")
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        RoomRepo::new(f.pool.clone())
            .member_picker_page(f.room, f.actor, None, 50)
            .await,
        Err(MemberPageError::Forbidden)
    ));
}

async fn waiting(f: &Fixture) {
    for _ in 0..100 {
        let blocked: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND query LIKE 'SELECT aero_effective_room_access%')")
            .bind(&f.application).fetch_one(&f.pool).await.unwrap();
        if blocked {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("picker never reached the canonical authorization lock wait");
}

async fn revoke_while_waiting(mode: &str) {
    let f = fixture().await;
    if mode == "2fa" {
        sqlx::query("INSERT INTO totp_secrets(participant_id,secret,activated) VALUES($1,'isolated-fixture',true)")
            .bind(f.owner.to_uuid()).execute(&f.pool).await.unwrap();
    }
    let mut holder = f.pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE")
        .bind(f.workspace.to_uuid())
        .execute(&mut *holder)
        .await
        .unwrap();
    let repo = RoomRepo::new(f.pool.clone());
    let (room, actor) = (f.room, f.actor);
    let read = tokio::spawn(async move { repo.member_picker_page(room, actor, None, 30).await });
    waiting(&f).await;
    match mode {
        "room" => {
            sqlx::query("DELETE FROM room_members WHERE room_id=$1 AND participant_id=$2")
                .bind(room.to_uuid())
                .bind(actor.to_uuid())
                .execute(&mut *holder)
                .await
                .unwrap();
        }
        "deactivation" => {
            sqlx::query("INSERT INTO workspace_deactivations(workspace_id,participant_id,deactivated_by) VALUES($1,$2,$3)")
                .bind(f.workspace.to_uuid()).bind(actor.to_uuid()).bind(f.owner.to_uuid()).execute(&mut *holder).await.unwrap();
        }
        "2fa" => {
            sqlx::query("UPDATE workspaces SET require_2fa=true WHERE id=$1")
                .bind(f.workspace.to_uuid())
                .execute(&mut *holder)
                .await
                .unwrap();
        }
        _ => unreachable!(),
    }
    holder.commit().await.unwrap();
    assert!(matches!(
        tokio::time::timeout(Duration::from_secs(5), read)
            .await
            .unwrap()
            .unwrap(),
        Err(MemberPageError::Forbidden)
    ));
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn picker_room_revocation_during_read_wait_is_rechecked() {
    revoke_while_waiting("room").await;
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn picker_deactivation_during_read_wait_is_rechecked() {
    revoke_while_waiting("deactivation").await;
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn picker_required_2fa_during_read_wait_is_rechecked() {
    revoke_while_waiting("2fa").await;
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn picker_selection_is_not_assignment_authority_and_receipt_replay_is_unchanged() {
    let f = fixture().await;
    let assignee = member(&f, "human", true).await;
    assert!(page(&f).await.members.iter().any(|m| m.id == assignee));
    let tasks = crate::TaskRepo::new(f.pool.clone());
    let key = uuid::Uuid::new_v4();
    let input = || crate::task::NewTask {
        room: f.room,
        creator: f.actor,
        title: "picker receipt",
        assignee: Some(assignee),
        source_message: None,
        due_at: None,
    };
    let (original, created) = tasks.create_idempotent(input(), Some(key)).await.unwrap();
    assert!(created);
    RoomRepo::new(f.pool.clone())
        .remove_member(f.room, assignee)
        .await
        .unwrap();
    assert!(!page(&f).await.members.iter().any(|m| m.id == assignee));
    assert!(matches!(
        tasks
            .create_idempotent(input(), Some(uuid::Uuid::new_v4()))
            .await,
        Err(crate::TaskWriteError::AssigneeNotMember)
    ));
    assert_eq!(
        tasks.create_idempotent(input(), Some(key)).await.unwrap(),
        (original, false)
    );
    RoomRepo::new(f.pool.clone())
        .remove_member(f.room, f.actor)
        .await
        .unwrap();
    assert!(matches!(
        tasks.create_idempotent(input(), Some(key)).await,
        Err(crate::TaskWriteError::ActorNotMember)
    ));
}
