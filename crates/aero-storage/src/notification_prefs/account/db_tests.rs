use super::*;
use crate::{ParticipantRepo, RoomRepo, ThreadMuteRepo, WorkspaceRepo};
use aero_common::{MessageId, RoomKind, WorkspaceRole};
async fn pool() -> sqlx::PgPool {
    sqlx::postgres::PgPoolOptions::new()
        .max_connections(6)
        .connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .unwrap()
}
async fn account(pool: &sqlx::PgPool) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id,kind,display_name) VALUES ($1,'human',$2)")
        .bind(id.to_uuid())
        .bind(format!("prefs-ui-{id}"))
        .execute(pool)
        .await
        .unwrap();
    id
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn account_windows_and_fixed_snooze_are_private_independent_and_replayable() {
    let pool = pool().await;
    let repo = NotificationPrefsRepo::new(pool.clone());
    let alice = account(&pool).await;
    let bob = account(&pool).await;
    assert_eq!(
        repo.account_preferences_authorized(alice).await.unwrap(),
        DndSnooze::default()
    );
    let until = time::OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .unwrap()
        + time::Duration::hours(1);
    repo.set_snooze_authorized(alice, Some(until))
        .await
        .unwrap();
    repo.set_dnd_authorized(alice, Some(0), Some(1440))
        .await
        .unwrap();
    let view = repo.account_preferences_authorized(alice).await.unwrap();
    assert_eq!(view.dnd, Some((0, 1440)));
    assert_eq!(view.snooze_until, Some(until));
    repo.set_snooze_authorized(alice, Some(until))
        .await
        .unwrap();
    assert_eq!(
        repo.account_preferences_authorized(alice)
            .await
            .unwrap()
            .snooze_until,
        Some(until)
    );
    assert_eq!(
        repo.account_preferences_authorized(bob).await.unwrap(),
        DndSnooze::default()
    );
    repo.set_dnd_authorized(alice, None, None).await.unwrap();
    assert_eq!(
        repo.account_preferences_authorized(alice)
            .await
            .unwrap()
            .snooze_until,
        Some(until)
    );
    repo.set_dnd_authorized(alice, Some(1320), Some(480))
        .await
        .unwrap();
    repo.set_snooze_authorized(alice, None).await.unwrap();
    assert_eq!(
        repo.account_preferences_authorized(alice)
            .await
            .unwrap()
            .dnd,
        Some((1320, 480))
    );
    assert!(matches!(
        repo.set_dnd_authorized(alice, Some(1440), Some(1440)).await,
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        repo.set_snooze_authorized(alice, Some(time::OffsetDateTime::UNIX_EPOCH))
            .await,
        Err(Error::Invalid(_))
    ));
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn account_preference_write_waits_for_erasure_and_cannot_recreate_pii() {
    let pool = pool().await;
    let actor = account(&pool).await;
    let repo = NotificationPrefsRepo::new(pool.clone());
    let mut tx = pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    sqlx::query("UPDATE participants SET deleted_at=now() WHERE id=$1")
        .bind(actor.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    let worker_repo = repo.clone();
    let mut pending = tokio::spawn(async move {
        worker_repo
            .set_dnd_authorized(actor, Some(0), Some(1440))
            .await
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut pending)
            .await
            .is_err()
    );
    tx.commit().await.unwrap();
    assert!(matches!(
        pending.await.unwrap(),
        Err(Error::Unauthorized(_))
    ));
    assert!(matches!(
        repo.account_preferences_authorized(actor).await,
        Err(Error::Unauthorized(_))
    ));
    assert!(matches!(
        repo.set_snooze_authorized(actor, None).await,
        Err(Error::Unauthorized(_))
    ));
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM dnd_settings WHERE participant_id=$1")
            .bind(actor.to_uuid())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(count, 0);
    let second = account(&pool).await;
    repo.set_dnd_authorized(second, Some(0), Some(1440))
        .await
        .unwrap();
    ParticipantRepo::new(pool.clone())
        .delete_participant(second)
        .await
        .unwrap();
    assert!(matches!(
        repo.set_dnd_authorized(second, None, None).await,
        Err(Error::Unauthorized(_))
    ));
}
#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn caller_private_room_and_thread_mutes_do_not_disclose_peers_and_recheck_roots() {
    let pool = pool().await;
    let owner = account(&pool).await;
    let peer = account(&pool).await;
    let workspaces = WorkspaceRepo::new(pool.clone());
    let workspace = workspaces
        .create("Prefs UI".into(), format!("prefs-{owner}"), owner)
        .await
        .unwrap()
        .id;
    workspaces
        .add_member_authorized(workspace, owner, peer, WorkspaceRole::Member)
        .await
        .unwrap();
    let room = RoomRepo::new(pool.clone())
        .create_in_workspace(workspace, RoomKind::Group, None, owner)
        .await
        .unwrap()
        .id;
    sqlx::query("INSERT INTO room_members (room_id,participant_id,role) VALUES ($1,$2,'member')")
        .bind(room.to_uuid())
        .bind(peer.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    let thread_id = MessageId::new();
    sqlx::query("INSERT INTO messages (id,room_id,sender_id,blocks) VALUES ($1,$2,$3,'[]'::jsonb)")
        .bind(thread_id.to_uuid())
        .bind(room.to_uuid())
        .bind(owner.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    let mutes = ThreadMuteRepo::new(pool.clone());
    let prefs = NotificationPrefsRepo::new(pool.clone());
    mutes.mute_authorized(peer, thread_id).await.unwrap();
    assert!(!mutes.is_muted_authorized(owner, thread_id).await.unwrap());
    assert!(mutes.is_muted_authorized(peer, thread_id).await.unwrap());
    prefs.set_level_authorized(peer, room, "all").await.unwrap();
    prefs.mute_authorized(peer, room).await.unwrap();
    assert_eq!(
        prefs.room_preference_authorized(peer, room).await.unwrap(),
        (Some("all".into()), true)
    );
    assert_eq!(
        prefs.room_preference_authorized(owner, room).await.unwrap(),
        (None, false)
    );
    sqlx::query("UPDATE messages SET recalled_at=now() WHERE id=$1")
        .bind(thread_id.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        mutes.is_muted_authorized(peer, thread_id).await,
        Err(Error::NotFound(_))
    ));
    workspaces
        .remove_member_authorized(workspace, owner, peer)
        .await
        .unwrap();
    assert!(matches!(
        prefs.room_preference_authorized(peer, room).await,
        Err(Error::Forbidden(_))
    ));
}
