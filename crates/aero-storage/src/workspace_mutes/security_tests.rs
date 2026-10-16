use super::*;
use crate::{NotificationPrefsRepo, ParticipantRepo, WorkspaceRepo};
use aero_common::{Error, WorkspaceRole};
use std::time::Duration;

async fn participant(pool: &PgPool) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1,'human',$2)")
        .bind(id.to_uuid())
        .bind(format!("mute-{id}"))
        .execute(pool)
        .await
        .unwrap();
    id
}
async fn fixture() -> (PgPool, WorkspaceId, ParticipantId, ParticipantId) {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(6)
        .connect(&std::env::var("DATABASE_URL").unwrap())
        .await
        .unwrap();
    let owner = participant(&pool).await;
    let member = participant(&pool).await;
    let repo = WorkspaceRepo::new(pool.clone());
    let workspace = repo
        .create(format!("Mute {owner}"), format!("mute-{owner}"), owner)
        .await
        .unwrap()
        .id;
    repo.add_member_authorized(workspace, owner, member, WorkspaceRole::Member)
        .await
        .unwrap();
    (pool, workspace, owner, member)
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn workspace_mute_is_private_independent_and_cleanup_survives_leaving() {
    let (pool, workspace, owner, member) = fixture().await;
    let repo = WorkspaceMuteRepo::new(pool.clone());
    let prefs = NotificationPrefsRepo::new(pool.clone());
    let until = time::OffsetDateTime::now_utc() + time::Duration::hours(1);
    prefs
        .set_dnd_authorized(member, Some(0), Some(1440))
        .await
        .unwrap();
    prefs
        .set_snooze_authorized(member, Some(until))
        .await
        .unwrap();
    repo.mute_authorized(member, workspace).await.unwrap();
    let created: time::OffsetDateTime = sqlx::query_scalar(
        "SELECT created_at FROM workspace_mutes WHERE participant_id=$1 AND workspace_id=$2",
    )
    .bind(member.to_uuid())
    .bind(workspace.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    repo.mute_authorized(member, workspace).await.unwrap();
    let replayed: time::OffsetDateTime = sqlx::query_scalar(
        "SELECT created_at FROM workspace_mutes WHERE participant_id=$1 AND workspace_id=$2",
    )
    .bind(member.to_uuid())
    .bind(workspace.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(created, replayed);
    assert!(repo.status_authorized(member, workspace).await.unwrap());
    assert!(!repo.status_authorized(owner, workspace).await.unwrap());
    assert!(!repo
        .status_authorized(member, WorkspaceId::new())
        .await
        .unwrap());
    let stranger = participant(&pool).await;
    assert!(matches!(
        repo.mute_authorized(stranger, workspace).await,
        Err(Error::Forbidden(_))
    ));
    WorkspaceRepo::new(pool.clone())
        .remove_member_authorized(workspace, owner, member)
        .await
        .unwrap();
    assert!(matches!(
        repo.mute_authorized(member, workspace).await,
        Err(Error::Forbidden(_))
    ));
    assert!(
        repo.status_authorized(member, workspace).await.unwrap(),
        "own status is not proof of membership"
    );
    repo.unmute_authorized(member, workspace).await.unwrap();
    repo.unmute_authorized(member, workspace).await.unwrap();
    assert!(!repo.status_authorized(member, workspace).await.unwrap());
    let account = prefs.account_preferences_authorized(member).await.unwrap();
    assert_eq!(account.dnd, Some((0, 1440)));
    assert_eq!(
        account.snooze_until.unwrap().unix_timestamp(),
        until.unix_timestamp()
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn workspace_mute_waits_for_revocation_and_rechecks_deactivation_and_2fa() {
    let (pool, workspace, owner, member) = fixture().await;
    let workspaces = WorkspaceRepo::new(pool.clone());
    assert!(workspaces
        .effective_member_role(workspace, member)
        .await
        .unwrap()
        .is_some());
    let mut revoke = pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut revoke)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE")
        .bind(workspace.to_uuid())
        .execute(&mut *revoke)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2")
        .bind(workspace.to_uuid())
        .bind(member.to_uuid())
        .execute(&mut *revoke)
        .await
        .unwrap();
    let repo = WorkspaceMuteRepo::new(pool.clone());
    let mut waiting = tokio::spawn(async move { repo.mute_authorized(member, workspace).await });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    revoke.commit().await.unwrap();
    assert!(matches!(waiting.await.unwrap(), Err(Error::Forbidden(_))));
    let repo = WorkspaceMuteRepo::new(pool.clone());
    assert!(!repo.status_authorized(member, workspace).await.unwrap());
    workspaces
        .add_member_authorized(workspace, owner, member, WorkspaceRole::Member)
        .await
        .unwrap();
    sqlx::query("INSERT INTO workspace_deactivations (workspace_id,participant_id,deactivated_by) VALUES ($1,$2,$3)")
        .bind(workspace.to_uuid()).bind(member.to_uuid()).bind(owner.to_uuid()).execute(&pool).await.unwrap();
    assert!(matches!(
        repo.mute_authorized(member, workspace).await,
        Err(Error::Forbidden(_))
    ));
    sqlx::query("DELETE FROM workspace_deactivations WHERE workspace_id=$1 AND participant_id=$2")
        .bind(workspace.to_uuid())
        .bind(member.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    // Enroll the owner before requiring TOTP: do not defeat the effective-owner guard.
    sqlx::query(
        "INSERT INTO totp_secrets (participant_id,secret,activated) VALUES ($1,'fixture',true)",
    )
    .bind(owner.to_uuid())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE workspaces SET require_2fa=true WHERE id=$1")
        .bind(workspace.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    assert!(matches!(
        repo.mute_authorized(member, workspace).await,
        Err(Error::Forbidden(_))
    ));
    repo.mute_authorized(owner, workspace).await.unwrap();
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn erased_account_cannot_read_clear_or_recreate_workspace_preferences() {
    let (pool, workspace, owner, member) = fixture().await;
    let repo = WorkspaceMuteRepo::new(pool.clone());
    repo.mute_authorized(member, workspace).await.unwrap();
    let mut erasure = pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut erasure)
        .await
        .unwrap();
    sqlx::query("UPDATE participants SET deleted_at=now() WHERE id=$1")
        .bind(member.to_uuid())
        .execute(&mut *erasure)
        .await
        .unwrap();
    let reading = repo.clone();
    let mut waiting =
        tokio::spawn(async move { reading.status_authorized(member, workspace).await });
    assert!(
        tokio::time::timeout(Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    erasure.commit().await.unwrap();
    assert!(matches!(
        waiting.await.unwrap(),
        Err(Error::Unauthorized(_))
    ));
    assert!(matches!(
        repo.unmute_authorized(member, workspace).await,
        Err(Error::Unauthorized(_))
    ));
    assert!(repo.mute_authorized(member, workspace).await.is_err());
    // A real tombstone also clears the ledger, unlike the deliberately held raw lock above.
    let live = participant(&pool).await;
    WorkspaceRepo::new(pool.clone())
        .add_member_authorized(workspace, owner, live, WorkspaceRole::Member)
        .await
        .unwrap();
    repo.mute_authorized(live, workspace).await.unwrap();
    ParticipantRepo::new(pool.clone())
        .delete_participant(live)
        .await
        .unwrap();
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM workspace_mutes WHERE participant_id=$1")
            .bind(live.to_uuid())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(rows, 0);
}
