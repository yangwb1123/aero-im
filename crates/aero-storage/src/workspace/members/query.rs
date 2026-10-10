//! Bounded, current-authority roster reads on the primary database.

use super::{effective_workspace_access_in_tx, WorkspaceRepo};
use aero_common::{Error, ParticipantId, Result, WorkspaceId, WorkspaceMember, WorkspaceRole};
use serde::Serialize;

#[derive(Debug, Serialize)]
pub struct WorkspaceRosterMember {
    #[serde(flatten)]
    pub membership: WorkspaceMember,
    pub display_name: String,
    pub kind: String,
    /// A snapshot, not a substitute for actor authorization at commit.
    pub effective_access: bool,
}

async fn current_membership(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    workspace: WorkspaceId,
    actor: ParticipantId,
) -> Result<WorkspaceMember> {
    let exists =
        sqlx::query_scalar::<_, bool>("SELECT true FROM workspaces WHERE id = $1 FOR SHARE")
            .bind(workspace.to_uuid())
            .fetch_optional(&mut **tx)
            .await?
            .is_some();
    if !exists {
        return Err(Error::NotFound("workspace".into()));
    }
    // Take UPDATE upfront: the canonical SQL access helper takes the same lock,
    // avoiding simultaneous SHARE -> UPDATE upgrades by parallel roster reads.
    let (role, joined_at) = sqlx::query_as::<_, (String, time::OffsetDateTime)>(
        "SELECT role, joined_at FROM workspace_members
           WHERE workspace_id = $1 AND participant_id = $2 FOR UPDATE",
    )
    .bind(workspace.to_uuid())
    .bind(actor.to_uuid())
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| Error::Forbidden("current workspace membership required".into()))?;
    if !effective_workspace_access_in_tx(tx, workspace, actor).await? {
        return Err(Error::Forbidden(
            "current workspace membership required".into(),
        ));
    }
    Ok(WorkspaceMember {
        workspace_id: workspace,
        participant_id: actor,
        joined_at,
        role: WorkspaceRole::from_db_str(&role)
            .ok_or_else(|| Error::Forbidden("invalid workspace membership".into()))?,
    })
}

impl WorkspaceRepo {
    /// Caller-private effective membership. Does not infer a role from creator
    /// metadata or from whichever roster page happens to contain the actor.
    pub async fn membership_authorized(
        &self,
        workspace: WorkspaceId,
        actor: ParticipantId,
    ) -> Result<WorkspaceMember> {
        let mut tx = self.pool.begin().await?;
        let member = current_membership(&mut tx, workspace, actor).await?;
        tx.commit().await?;
        Ok(member)
    }

    /// Exclusive participant-id keyset; ordering does not change with roles.
    pub async fn list_members_page_authorized(
        &self,
        workspace: WorkspaceId,
        actor: ParticipantId,
        after: Option<ParticipantId>,
        limit: i64,
    ) -> Result<Vec<WorkspaceRosterMember>> {
        let mut tx = self.pool.begin().await?;
        current_membership(&mut tx, workspace, actor).await?;
        let rows = sqlx::query_as::<
            _,
            (
                uuid::Uuid,
                String,
                time::OffsetDateTime,
                String,
                String,
                bool,
            ),
        >(
            "SELECT m.participant_id, m.role, m.joined_at, p.display_name, p.kind,
                    aero_participant_has_effective_workspace_access($1, m.participant_id)
               FROM workspace_members m JOIN participants p ON p.id = m.participant_id
              WHERE m.workspace_id = $1 AND ($2::uuid IS NULL OR m.participant_id > $2)
              ORDER BY m.participant_id ASC LIMIT $3",
        )
        .bind(workspace.to_uuid())
        .bind(after.map(|id| id.to_uuid()))
        .bind(limit.clamp(1, 100))
        .fetch_all(&mut *tx)
        .await?;
        let members = rows
            .into_iter()
            .map(
                |(id, role, joined_at, display_name, kind, effective_access)| {
                    let role = WorkspaceRole::from_db_str(&role).ok_or_else(|| {
                        Error::from(sqlx::Error::Decode("invalid workspace role".into()))
                    })?;
                    Ok(WorkspaceRosterMember {
                        membership: WorkspaceMember {
                            workspace_id: workspace,
                            participant_id: ParticipantId::from_uuid(id),
                            role,
                            joined_at,
                        },
                        display_name,
                        kind,
                        effective_access,
                    })
                },
            )
            .collect::<Result<Vec<_>>>()?;
        tx.commit().await?;
        Ok(members)
    }
}

#[cfg(test)]
mod tests;
