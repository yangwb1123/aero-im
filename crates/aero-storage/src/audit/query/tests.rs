use super::*;
use crate::WorkspaceRepo;
use aero_common::{Error, WorkspaceRole};
use sqlx::PgPool;

async fn participant(pool: &PgPool) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', $2)")
        .bind(id.to_uuid())
        .bind(format!("audit-reader-{id}"))
        .execute(pool)
        .await
        .unwrap();
    id
}
async fn fixture() -> (
    PgPool,
    AuditRepo,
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
    let workspaces = WorkspaceRepo::new(pool.clone());
    let owner = participant(&pool).await;
    let admin = participant(&pool).await;
    let workspace = workspaces
        .create(
            format!("Audit {owner}"),
            format!("audit-reader-{owner}"),
            owner,
        )
        .await
        .unwrap()
        .id;
    workspaces
        .add_member_authorized(workspace, owner, admin, WorkspaceRole::Admin)
        .await
        .unwrap();
    (
        pool.clone(),
        AuditRepo::new(pool),
        workspaces,
        workspace,
        owner,
        admin,
    )
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn authorized_filters_compose_with_cursor_time_and_tenant_boundaries() {
    let (pool, repo, workspaces, workspace, owner, admin) = fixture().await;
    let foreign = workspaces
        .create(
            "Foreign audit".into(),
            format!("foreign-audit-{admin}"),
            admin,
        )
        .await
        .unwrap()
        .id;
    let target = "t' OR 1=1 --";
    for _ in 0..3 {
        repo.append(
            workspace,
            Some(owner),
            "reader.test",
            Some(target),
            serde_json::json!({"html":"<script>"}),
        )
        .await
        .unwrap();
    }
    repo.append(
        workspace,
        Some(admin),
        "reader.test",
        Some(target),
        serde_json::json!({}),
    )
    .await
    .unwrap();
    repo.append(
        workspace,
        None,
        "reader.test",
        Some(target),
        serde_json::json!({}),
    )
    .await
    .unwrap();
    repo.append(
        workspace,
        Some(owner),
        "reader.other",
        Some(target),
        serde_json::json!({}),
    )
    .await
    .unwrap();
    repo.append(
        foreign,
        Some(owner),
        "reader.test",
        Some(target),
        serde_json::json!({}),
    )
    .await
    .unwrap();
    let filter = AuditFilter {
        action: Some("reader.test".into()),
        actor: Some(owner),
        target: Some(target.into()),
        limit: Some(2),
        ..AuditFilter::default()
    };
    let first = repo
        .list_page_authorized(workspace, admin, &filter)
        .await
        .unwrap();
    assert_eq!(first.len(), 2);
    assert!(first[0].id > first[1].id);
    let next = repo
        .list_page_authorized(
            workspace,
            admin,
            &AuditFilter {
                before: Some(first[1].id),
                ..filter.clone()
            },
        )
        .await
        .unwrap();
    assert_eq!(next.len(), 1);
    assert!(next[0].id < first[1].id);
    assert!(first
        .iter()
        .chain(&next)
        .all(|event| event.workspace_id == workspace && event.actor_id == Some(owner)));
    let same_instant = repo
        .list_page_authorized(
            workspace,
            owner,
            &AuditFilter {
                since: Some(first[0].created_at),
                until: Some(first[0].created_at),
                ..filter.clone()
            },
        )
        .await
        .unwrap();
    assert_eq!(same_instant.len(), 1);
    assert_eq!(same_instant[0].id, first[0].id);
    assert!(repo
        .list_page_authorized(foreign, owner, &filter)
        .await
        .is_err());
    sqlx::query(
        "INSERT INTO audit_events (id, workspace_id, actor_id, action, detail, created_at)
                 SELECT gen_random_uuid(), $1, $2, 'budget.test', '{}'::jsonb, now()
                 FROM generate_series(1, 205)",
    )
    .bind(workspace.to_uuid())
    .bind(owner.to_uuid())
    .execute(&pool)
    .await
    .unwrap();
    let all = repo
        .list_page_authorized(
            workspace,
            admin,
            &AuditFilter {
                action: Some("budget.test".into()),
                limit: Some(9999),
                ..AuditFilter::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(all.len(), 200);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn audit_read_waits_for_demotion_and_does_not_reuse_preflight_authority() {
    let (pool, repo, workspaces, workspace, owner, admin) = fixture().await;
    assert_eq!(
        workspaces
            .effective_member_role(workspace, admin)
            .await
            .unwrap(),
        Some(WorkspaceRole::Admin)
    );
    let mut tx = pool.begin().await.unwrap();
    crate::ownership::lock_membership_governance(&mut tx)
        .await
        .unwrap();
    sqlx::query("UPDATE workspace_members SET role = 'member' WHERE workspace_id = $1 AND participant_id = $2")
        .bind(workspace.to_uuid()).bind(admin.to_uuid()).execute(&mut *tx).await.unwrap();
    let mut waiting = tokio::spawn(async move {
        repo.list_page_authorized(workspace, admin, &AuditFilter::default())
            .await
    });
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(100), &mut waiting)
            .await
            .is_err()
    );
    tx.commit().await.unwrap();
    assert!(matches!(
        waiting.await.unwrap().unwrap_err(),
        Error::Forbidden(_)
    ));
    assert_eq!(
        workspaces
            .effective_member_role(workspace, owner)
            .await
            .unwrap(),
        Some(WorkspaceRole::Owner)
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn inactive_admins_and_unsatisfied_2fa_cannot_read_or_export_a_trail() {
    let (pool, repo, _workspaces, workspace, owner, admin) = fixture().await;
    sqlx::query("INSERT INTO workspace_deactivations (workspace_id, participant_id, deactivated_by) VALUES ($1, $2, $3)")
        .bind(workspace.to_uuid()).bind(admin.to_uuid()).bind(owner.to_uuid()).execute(&pool).await.unwrap();
    assert!(matches!(
        repo.list_page_authorized(workspace, admin, &AuditFilter::default())
            .await
            .unwrap_err(),
        Error::Forbidden(_)
    ));
    sqlx::query(
        "DELETE FROM workspace_deactivations WHERE workspace_id = $1 AND participant_id = $2",
    )
    .bind(workspace.to_uuid())
    .bind(admin.to_uuid())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO totp_secrets (participant_id, secret, activated) VALUES ($1, 'test-audit-owner', true)")
        .bind(owner.to_uuid()).execute(&pool).await.unwrap();
    sqlx::query("UPDATE workspaces SET require_2fa = true WHERE id = $1")
        .bind(workspace.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    assert!(repo
        .list_page_authorized(workspace, admin, &AuditFilter::default())
        .await
        .is_err());
    assert!(repo
        .list_page_authorized(workspace, owner, &AuditFilter::default())
        .await
        .is_ok());
    sqlx::query("INSERT INTO totp_secrets (participant_id, secret, activated) VALUES ($1, 'test-audit-admin', true)")
        .bind(admin.to_uuid()).execute(&pool).await.unwrap();
    assert!(repo
        .list_page_authorized(workspace, admin, &AuditFilter::default())
        .await
        .is_ok());
    sqlx::query("UPDATE participants SET deleted_at = now() WHERE id = $1")
        .bind(admin.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    assert!(repo
        .list_page_authorized(workspace, admin, &AuditFilter::default())
        .await
        .is_err());
}
