use super::*;
use crate::{RoomRepo, WorkspaceMemberWriteError};
use sqlx::PgPool;

async fn fixture() -> (
    PgPool,
    WorkspaceRepo,
    WorkspaceId,
    ParticipantId,
    ParticipantId,
) {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(6)
        .connect(&std::env::var("DATABASE_URL").expect("DATABASE_URL"))
        .await
        .unwrap();
    let repo = WorkspaceRepo::new(pool.clone());
    let owner = participant(&pool).await;
    let member = participant(&pool).await;
    let workspace = repo
        .create(format!("Roster {owner}"), format!("roster-{owner}"), owner)
        .await
        .unwrap()
        .id;
    repo.add_member_authorized(workspace, owner, member, WorkspaceRole::Member)
        .await
        .unwrap();
    (pool, repo, workspace, owner, member)
}

async fn participant(pool: &PgPool) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', $2)")
        .bind(id.to_uuid())
        .bind(format!("roster-{id}"))
        .execute(pool)
        .await
        .unwrap();
    id
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn roster_pages_are_bounded_scoped_and_current_membership_is_independent_of_page() {
    let (pool, repo, workspace, owner, member) = fixture().await;
    let third = participant(&pool).await;
    repo.add_member_authorized(workspace, owner, third, WorkspaceRole::Admin)
        .await
        .unwrap();
    let first = repo
        .list_members_page_authorized(workspace, member, None, 2)
        .await
        .unwrap();
    assert_eq!(first.len(), 2);
    assert!(first[0].membership.participant_id < first[1].membership.participant_id);
    let second = repo
        .list_members_page_authorized(
            workspace,
            member,
            Some(first[1].membership.participant_id),
            2,
        )
        .await
        .unwrap();
    assert_eq!(second.len(), 1);
    assert!(second[0].membership.participant_id > first[1].membership.participant_id);
    assert!(first
        .iter()
        .chain(&second)
        .all(|row| row.membership.workspace_id == workspace && row.effective_access));
    assert_eq!(
        repo.membership_authorized(workspace, owner)
            .await
            .unwrap()
            .role,
        WorkspaceRole::Owner
    );
    assert_eq!(
        repo.list_members_page_authorized(workspace, member, None, 0)
            .await
            .unwrap()
            .len(),
        1
    );
    let outside = repo
        .create(
            format!("Outside {third}"),
            format!("outside-{third}"),
            third,
        )
        .await
        .unwrap()
        .id;
    assert!(repo
        .list_members_page_authorized(outside, member, None, 50)
        .await
        .is_err());
    repo.remove_member_authorized(workspace, owner, member)
        .await
        .unwrap();
    assert!(repo.membership_authorized(workspace, member).await.is_err());
    assert!(repo
        .list_members_page_authorized(workspace, member, None, 50)
        .await
        .is_err());
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn role_conflicts_preserve_owner_authority_and_membership_audit_is_atomic() {
    let (pool, repo, workspace, owner, member) = fixture().await;
    let room = RoomRepo::new(pool.clone())
        .create_in_workspace(
            workspace,
            aero_common::RoomKind::Channel,
            Some("Roster room".into()),
            owner,
        )
        .await
        .unwrap();
    RoomRepo::new(pool.clone())
        .add_member(room.id, member)
        .await
        .unwrap();
    assert!(matches!(
        repo.change_member_role_if_unchanged(
            workspace,
            owner,
            owner,
            WorkspaceRole::Member,
            Some(WorkspaceRole::Owner)
        )
        .await
        .unwrap_err(),
        WorkspaceMemberWriteError::LastOwner
    ));
    repo.change_member_role_if_unchanged(
        workspace,
        owner,
        member,
        WorkspaceRole::Admin,
        Some(WorkspaceRole::Member),
    )
    .await
    .unwrap();
    assert!(matches!(
        repo.change_member_role_if_unchanged(
            workspace,
            owner,
            member,
            WorkspaceRole::Member,
            Some(WorkspaceRole::Member)
        )
        .await
        .unwrap_err(),
        WorkspaceMemberWriteError::RoleChanged
    ));
    assert!(matches!(
        repo.remove_member_if_unchanged(workspace, owner, member, Some(WorkspaceRole::Member))
            .await
            .unwrap_err(),
        WorkspaceMemberWriteError::RoleChanged
    ));
    assert!(matches!(
        repo.change_member_role_authorized(workspace, member, owner, WorkspaceRole::Member)
            .await
            .unwrap_err(),
        WorkspaceMemberWriteError::NotAuthorized
    ));
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM audit_events WHERE workspace_id = $1 AND action = 'member.role_change'")
        .bind(workspace.to_uuid()).fetch_one(&pool).await.unwrap();
    assert_eq!(count, 1);
    repo.remove_member_if_unchanged(workspace, owner, member, Some(WorkspaceRole::Admin))
        .await
        .unwrap();
    assert!(!RoomRepo::new(pool.clone())
        .is_member(room.id, member)
        .await
        .unwrap());
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_events WHERE workspace_id = $1 AND action = 'member.remove'",
    )
    .bind(workspace.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn membership_audit_failure_rolls_back_role_and_removal() {
    let (pool, repo, workspace, owner, member) = fixture().await;
    // Fault injection is confined to this test's workspace; no shared dev DB.
    let suffix = workspace.to_string().to_ascii_lowercase();
    sqlx::query(&format!("CREATE FUNCTION fail_roster_{suffix}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.workspace_id = '{}'::uuid AND NEW.action IN ('member.role_change', 'member.remove') THEN RAISE EXCEPTION 'injected membership audit failure'; END IF; RETURN NEW; END $$", workspace.to_uuid()))
        .execute(&pool).await.unwrap();
    sqlx::query(&format!("CREATE TRIGGER fail_roster_{suffix} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_roster_{suffix}()"))
        .execute(&pool).await.unwrap();
    assert!(repo
        .change_member_role_authorized(workspace, owner, member, WorkspaceRole::Admin)
        .await
        .is_err());
    assert_eq!(
        repo.member_role(workspace, member).await.unwrap(),
        Some(WorkspaceRole::Member)
    );
    assert!(repo
        .remove_member_authorized(workspace, owner, member)
        .await
        .is_err());
    assert_eq!(
        repo.member_role(workspace, member).await.unwrap(),
        Some(WorkspaceRole::Member)
    );
    sqlx::query(&format!(
        "DROP TRIGGER fail_roster_{suffix} ON audit_events"
    ))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(&format!("DROP FUNCTION fail_roster_{suffix}()"))
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn parallel_same_actor_reads_and_self_leave_preserve_current_authority_and_audit() {
    let (pool, repo, workspace, _owner, member) = fixture().await;
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        let (membership, page) = tokio::join!(
            repo.membership_authorized(workspace, member),
            repo.list_members_page_authorized(workspace, member, None, 50)
        );
        assert_eq!(membership.unwrap().role, WorkspaceRole::Member);
        assert_eq!(page.unwrap().len(), 2);
    })
    .await
    .expect("parallel reads must not deadlock on lock upgrades");
    repo.remove_member_if_unchanged(workspace, member, member, Some(WorkspaceRole::Member))
        .await
        .unwrap();
    assert!(repo.membership_authorized(workspace, member).await.is_err());
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_events WHERE workspace_id = $1 AND actor_id = $2
           AND action = 'member.remove' AND detail->>'self' = 'true'",
    )
    .bind(workspace.to_uuid())
    .bind(member.to_uuid())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn roster_read_waits_for_revocation_and_rechecks_account_and_2fa() {
    let (pool, repo, workspace, owner, member) = fixture().await;
    let mut tx = pool.begin().await.unwrap();
    // Match production entry order before taking the test's target-row lock;
    // DELETE's statement trigger cannot retroactively precede this SELECT.
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM workspaces WHERE id = $1 FOR UPDATE")
        .bind(workspace.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workspace_members WHERE workspace_id = $1 AND participant_id = $2")
        .bind(workspace.to_uuid())
        .bind(member.to_uuid())
        .execute(&mut *tx)
        .await
        .unwrap();
    let reader = repo.clone();
    let mut waiting = tokio::spawn(async move {
        reader
            .list_members_page_authorized(workspace, member, None, 50)
            .await
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    tx.commit().await.unwrap();
    assert!(waiting.await.unwrap().is_err());
    repo.add_member_authorized(workspace, owner, member, WorkspaceRole::Member)
        .await
        .unwrap();
    sqlx::query("INSERT INTO workspace_deactivations (workspace_id, participant_id, deactivated_by) VALUES ($1, $2, $3)")
        .bind(workspace.to_uuid()).bind(member.to_uuid()).bind(owner.to_uuid()).execute(&pool).await.unwrap();
    assert!(repo.membership_authorized(workspace, member).await.is_err());
    sqlx::query(
        "DELETE FROM workspace_deactivations WHERE workspace_id = $1 AND participant_id = $2",
    )
    .bind(workspace.to_uuid())
    .bind(member.to_uuid())
    .execute(&pool)
    .await
    .unwrap();
    // Enroll the effective owner before enabling a mandatory-2FA workspace.
    sqlx::query("INSERT INTO totp_secrets (participant_id, secret, activated) VALUES ($1, 'test-secret', true)")
        .bind(owner.to_uuid()).execute(&pool).await.unwrap();
    sqlx::query("UPDATE workspaces SET require_2fa = true WHERE id = $1")
        .bind(workspace.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    assert!(repo.membership_authorized(workspace, member).await.is_err());
    let page = repo
        .list_members_page_authorized(workspace, owner, None, 50)
        .await
        .unwrap();
    assert!(
        !page
            .iter()
            .find(|row| row.membership.participant_id == member)
            .unwrap()
            .effective_access
    );
}
