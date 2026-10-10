//! Tenant-scoped audit trail: transactional append, bounded reads and export.
//! Backs `migrations/0007_audit.sql`; IDs remain ULIDs stored as UUIDs.

use aero_common::{AuditId, ParticipantId, WorkspaceId};
use serde::Serialize;
use sqlx::{PgPool, Postgres, Transaction};

mod csv;
mod query;
pub use csv::{csv_escape, events_to_csv, sign_csv, AUDIT_CSV_HEADER};
pub use query::AuditFilter;

/// One recorded administrative action. Detail is evidence, not executable UI.
#[derive(Debug, Clone, Serialize)]
pub struct AuditEvent {
    pub id: AuditId,
    pub workspace_id: WorkspaceId,
    pub actor_id: Option<ParticipantId>,
    pub action: String,
    pub target: Option<String>,
    pub detail: serde_json::Value,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: time::OffsetDateTime,
}

const MAX_PAGE: i64 = 200;
fn clamp_limit(requested: Option<i64>) -> i64 {
    match requested {
        Some(n) if n >= 1 => n.min(MAX_PAGE),
        _ => MAX_PAGE,
    }
}

#[derive(Clone)]
pub struct AuditRepo {
    pool: PgPool,
}

impl AuditRepo {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Retention must preserve workspaces under active legal hold.
    pub async fn sweep_before(&self, cutoff: time::OffsetDateTime) -> Result<u64, sqlx::Error> {
        let res = sqlx::query(
            r"DELETE FROM audit_events ae WHERE ae.created_at < $1
                AND NOT EXISTS (SELECT 1 FROM legal_holds lh
                    WHERE lh.active AND lh.workspace_id = ae.workspace_id)",
        )
        .bind(cutoff)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }

    /// Maintain daily partitions via the existing legal-hold-aware SQL helper.
    pub async fn ensure_partitions(&self, keep_days: i32, ahead: i32) -> Result<(), sqlx::Error> {
        sqlx::query("SELECT ensure_audit_event_partitions($1, $2)")
            .bind(keep_days)
            .bind(ahead)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub async fn append(
        &self,
        workspace: WorkspaceId,
        actor: Option<ParticipantId>,
        action: &str,
        target: Option<&str>,
        detail: serde_json::Value,
    ) -> Result<AuditId, sqlx::Error> {
        Self::append_on(&self.pool, workspace, actor, action, target, detail).await
    }

    /// Commits or rolls back with the caller's mutation; no post-commit spawn.
    pub async fn append_in_tx(
        tx: &mut Transaction<'_, Postgres>,
        workspace: WorkspaceId,
        actor: Option<ParticipantId>,
        action: &str,
        target: Option<&str>,
        detail: serde_json::Value,
    ) -> Result<AuditId, sqlx::Error> {
        Self::append_on(&mut **tx, workspace, actor, action, target, detail).await
    }

    async fn append_on<'e, E>(
        executor: E,
        workspace: WorkspaceId,
        actor: Option<ParticipantId>,
        action: &str,
        target: Option<&str>,
        detail: serde_json::Value,
    ) -> Result<AuditId, sqlx::Error>
    where
        E: sqlx::Executor<'e, Database = Postgres>,
    {
        let id = AuditId::new();
        let created_at = time::OffsetDateTime::now_utc();
        sqlx::query(
            r"INSERT INTO audit_events (id, workspace_id, actor_id, action, target, detail, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7)",
        ).bind(id.to_uuid()).bind(workspace.to_uuid()).bind(actor.map(|p| p.to_uuid()))
            .bind(action).bind(target).bind(sqlx::types::Json(detail)).bind(created_at)
            .execute(executor).await?;
        Ok(id)
    }
}

#[cfg(test)]
mod db_tests;
#[cfg(test)]
mod tests;
