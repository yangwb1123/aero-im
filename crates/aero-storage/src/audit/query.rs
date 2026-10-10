//! One AND-composed keyset query, with a transaction-owned admin read boundary.
use super::{clamp_limit, AuditEvent, AuditRepo};
use aero_common::{AuditId, ParticipantId, WorkspaceId};

#[derive(Debug, Clone, Default)]
pub struct AuditFilter {
    pub before: Option<AuditId>,
    pub action: Option<String>,
    pub actor: Option<ParticipantId>,
    pub target: Option<String>,
    pub since: Option<time::OffsetDateTime>,
    pub until: Option<time::OffsetDateTime>,
    pub limit: Option<i64>,
}

type AuditRow = (
    uuid::Uuid,
    uuid::Uuid,
    Option<uuid::Uuid>,
    String,
    Option<String>,
    serde_json::Value,
    time::OffsetDateTime,
);

async fn page_on<'e, E>(
    executor: E,
    workspace: WorkspaceId,
    filter: &AuditFilter,
) -> Result<Vec<AuditEvent>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let rows = sqlx::query_as::<_, AuditRow>(
        r"SELECT id, workspace_id, actor_id, action, target, detail, created_at
           FROM audit_events WHERE workspace_id = $1
            AND ($2::uuid IS NULL OR id < $2)
            AND ($3::text IS NULL OR action = $3)
            AND ($4::uuid IS NULL OR actor_id = $4)
            AND ($5::text IS NULL OR target = $5)
            AND ($6::timestamptz IS NULL OR created_at >= $6)
            AND ($7::timestamptz IS NULL OR created_at <= $7)
           ORDER BY id DESC LIMIT $8",
    )
    .bind(workspace.to_uuid())
    .bind(filter.before.map(|id| id.to_uuid()))
    .bind(filter.action.as_deref())
    .bind(filter.actor.map(|id| id.to_uuid()))
    .bind(filter.target.as_deref())
    .bind(filter.since)
    .bind(filter.until)
    .bind(clamp_limit(filter.limit))
    .fetch_all(executor)
    .await?;
    Ok(rows
        .into_iter()
        .map(
            |(id, ws, actor, action, target, detail, created_at)| AuditEvent {
                id: AuditId::from_uuid(id),
                workspace_id: WorkspaceId::from_uuid(ws),
                actor_id: actor.map(ParticipantId::from_uuid),
                action,
                target,
                detail,
                created_at,
            },
        )
        .collect())
}

impl AuditRepo {
    /// Current effective admin, then tenant/filter/cursor read in the same primary
    /// transaction. Both JSON and CSV routes must use this boundary.
    pub async fn list_page_authorized(
        &self,
        workspace: WorkspaceId,
        actor: ParticipantId,
        filter: &AuditFilter,
    ) -> aero_common::Result<Vec<AuditEvent>> {
        let mut tx = self.pool.begin().await?;
        crate::workspace::authz::assert_effective_admin_in_tx(&mut tx, workspace, actor).await?;
        let events = page_on(&mut *tx, workspace, filter).await?;
        tx.commit().await?;
        Ok(events)
    }

    /// Compatibility read for internal export/retention callers; HTTP uses the
    /// authorized variant. Existing default/max page size remains 200.
    pub async fn list_for_workspace(
        &self,
        workspace: WorkspaceId,
        before: Option<AuditId>,
        limit: Option<i64>,
    ) -> Result<Vec<AuditEvent>, sqlx::Error> {
        page_on(
            &self.pool,
            workspace,
            &AuditFilter {
                before,
                limit,
                ..AuditFilter::default()
            },
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_for_workspace_filtered(
        &self,
        workspace: WorkspaceId,
        action: Option<&str>,
        actor: Option<ParticipantId>,
        target: Option<&str>,
        since: Option<time::OffsetDateTime>,
        until: Option<time::OffsetDateTime>,
        limit: Option<i64>,
    ) -> Result<Vec<AuditEvent>, sqlx::Error> {
        page_on(
            &self.pool,
            workspace,
            &AuditFilter {
                action: action.map(str::to_owned),
                actor,
                target: target.map(str::to_owned),
                since,
                until,
                limit,
                ..AuditFilter::default()
            },
        )
        .await
    }
}

#[cfg(test)]
mod tests;
