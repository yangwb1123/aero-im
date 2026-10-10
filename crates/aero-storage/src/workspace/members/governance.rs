//! Transaction-owned membership writes, including conflict checks and audit.

use super::{
    effective_workspace_access_in_tx, lock_workspace, locked_member_roles,
    map_member_storage_error, role_can_assign, role_can_invite, role_can_manage_member,
    role_can_remove, WorkspaceMemberWriteError, WorkspaceRepo,
};
use aero_common::{ParticipantId, WorkspaceId, WorkspaceRole};

impl WorkspaceRepo {
    /// Invite under the same workspace lock as the insert.
    pub async fn add_member_authorized(
        &self,
        workspace: WorkspaceId,
        caller: ParticipantId,
        participant: ParticipantId,
        role: WorkspaceRole,
    ) -> Result<bool, WorkspaceMemberWriteError> {
        if role == WorkspaceRole::Guest {
            return Err(WorkspaceMemberWriteError::InvalidGuestRole);
        }
        let mut tx = self.pool.begin().await?;
        crate::ownership::lock_membership_governance(&mut tx).await?;
        lock_workspace(&mut tx, workspace).await?;
        let caller_role = locked_member_roles(&mut tx, workspace, &[caller])
            .await?
            .into_iter()
            .find_map(|(id, role)| (id == caller).then_some(role))
            .ok_or(WorkspaceMemberWriteError::NotAuthorized)?;
        if !effective_workspace_access_in_tx(&mut tx, workspace, caller).await? {
            return Err(WorkspaceMemberWriteError::NotAuthorized);
        }
        if !role_can_invite(caller_role) || !role_can_assign(caller_role, role) {
            return Err(WorkspaceMemberWriteError::NotAuthorized);
        }
        let inserted = sqlx::query(
            r"INSERT INTO workspace_members (workspace_id, participant_id, role, joined_at)
               VALUES ($1, $2, $3, NOW())
               ON CONFLICT (workspace_id, participant_id) DO NOTHING",
        )
        .bind(workspace.to_uuid())
        .bind(participant.to_uuid())
        .bind(role.as_str())
        .execute(&mut *tx)
        .await?
        .rows_affected()
            > 0;
        tx.commit().await.map_err(map_member_storage_error)?;
        Ok(inserted)
    }

    /// Compatibility entry point for callers without an expected-role snapshot.
    pub async fn change_member_role_authorized(
        &self,
        workspace: WorkspaceId,
        caller: ParticipantId,
        participant: ParticipantId,
        role: WorkspaceRole,
    ) -> Result<WorkspaceRole, WorkspaceMemberWriteError> {
        self.change_member_role_if_unchanged(workspace, caller, participant, role, None)
            .await
    }

    /// Hold current actor/subject roles through commit; reject stale UI snapshots.
    pub async fn change_member_role_if_unchanged(
        &self,
        workspace: WorkspaceId,
        caller: ParticipantId,
        participant: ParticipantId,
        role: WorkspaceRole,
        expected: Option<WorkspaceRole>,
    ) -> Result<WorkspaceRole, WorkspaceMemberWriteError> {
        if role == WorkspaceRole::Guest {
            return Err(WorkspaceMemberWriteError::InvalidGuestRole);
        }
        let mut tx = self.pool.begin().await?;
        crate::ownership::lock_membership_governance(&mut tx).await?;
        lock_workspace(&mut tx, workspace).await?;
        let roles = locked_member_roles(&mut tx, workspace, &[caller, participant]).await?;
        let caller_role = roles
            .iter()
            .find_map(|(id, role)| (*id == caller).then_some(*role))
            .ok_or(WorkspaceMemberWriteError::NotAuthorized)?;
        let previous = roles
            .iter()
            .find_map(|(id, role)| (*id == participant).then_some(*role))
            .ok_or(WorkspaceMemberWriteError::MemberNotFound)?;
        if !effective_workspace_access_in_tx(&mut tx, workspace, caller).await? {
            return Err(WorkspaceMemberWriteError::NotAuthorized);
        }
        if !role_can_assign(caller_role, role) || !role_can_manage_member(caller_role, previous) {
            return Err(WorkspaceMemberWriteError::NotAuthorized);
        }
        if expected.is_some_and(|snapshot| snapshot != previous) {
            return Err(WorkspaceMemberWriteError::RoleChanged);
        }
        if previous == role {
            tx.commit().await?;
            return Ok(previous);
        }
        if previous == WorkspaceRole::Owner && role != WorkspaceRole::Owner {
            let another_owner = sqlx::query_scalar::<_, bool>(
                r"SELECT EXISTS(SELECT 1 FROM workspace_members
                     WHERE workspace_id = $1 AND participant_id <> $2 AND role = 'owner')",
            )
            .bind(workspace.to_uuid())
            .bind(participant.to_uuid())
            .fetch_one(&mut *tx)
            .await?;
            if !another_owner {
                return Err(WorkspaceMemberWriteError::LastOwner);
            }
        }
        let changed = sqlx::query(
            "UPDATE workspace_members SET role = $3 WHERE workspace_id = $1 AND participant_id = $2",
        ).bind(workspace.to_uuid()).bind(participant.to_uuid()).bind(role.as_str())
            .execute(&mut *tx).await.map_err(map_member_storage_error)?;
        if changed.rows_affected() != 1 {
            return Err(WorkspaceMemberWriteError::MemberNotFound);
        }
        crate::AuditRepo::append_in_tx(
            &mut tx,
            workspace,
            Some(caller),
            "member.role_change",
            Some(&participant.to_string()),
            serde_json::json!({ "from": previous, "to": role }),
        )
        .await?;
        tx.commit().await.map_err(map_member_storage_error)?;
        Ok(previous)
    }

    /// Compatibility entry point; HTTP callers can supply an expected role.
    pub async fn remove_member_authorized(
        &self,
        workspace: WorkspaceId,
        caller: ParticipantId,
        participant: ParticipantId,
    ) -> Result<WorkspaceRole, WorkspaceMemberWriteError> {
        self.remove_member_if_unchanged(workspace, caller, participant, None)
            .await
    }

    /// Remove membership and room edges with current authority and atomic audit.
    pub async fn remove_member_if_unchanged(
        &self,
        workspace: WorkspaceId,
        caller: ParticipantId,
        participant: ParticipantId,
        expected: Option<WorkspaceRole>,
    ) -> Result<WorkspaceRole, WorkspaceMemberWriteError> {
        let mut tx = self.pool.begin().await?;
        crate::ownership::lock_membership_governance(&mut tx).await?;
        lock_workspace(&mut tx, workspace).await?;
        let roles = locked_member_roles(&mut tx, workspace, &[caller, participant]).await?;
        let caller_role = roles
            .iter()
            .find_map(|(id, role)| (*id == caller).then_some(*role))
            .ok_or(WorkspaceMemberWriteError::NotAuthorized)?;
        let previous = roles
            .iter()
            .find_map(|(id, role)| (*id == participant).then_some(*role))
            .ok_or(WorkspaceMemberWriteError::MemberNotFound)?;
        if !effective_workspace_access_in_tx(&mut tx, workspace, caller).await? {
            return Err(WorkspaceMemberWriteError::NotAuthorized);
        }
        if caller == participant {
            if previous == WorkspaceRole::Owner {
                return Err(WorkspaceMemberWriteError::OwnerCannotLeave);
            }
        } else if !role_can_remove(caller_role) || !role_can_manage_member(caller_role, previous) {
            return Err(WorkspaceMemberWriteError::NotAuthorized);
        }
        if expected.is_some_and(|snapshot| snapshot != previous) {
            return Err(WorkspaceMemberWriteError::RoleChanged);
        }
        sqlx::query(
            "DELETE FROM workspace_members WHERE workspace_id = $1 AND participant_id = $2",
        )
        .bind(workspace.to_uuid())
        .bind(participant.to_uuid())
        .execute(&mut *tx)
        .await
        .map_err(map_member_storage_error)?;
        sqlx::query(
            "DELETE FROM room_members WHERE participant_id = $2
               AND room_id IN (SELECT id FROM rooms WHERE workspace_id = $1)",
        )
        .bind(workspace.to_uuid())
        .bind(participant.to_uuid())
        .execute(&mut *tx)
        .await
        .map_err(map_member_storage_error)?;
        crate::AuditRepo::append_in_tx(
            &mut tx,
            workspace,
            Some(caller),
            "member.remove",
            Some(&participant.to_string()),
            serde_json::json!({ "was": previous, "self": caller == participant }),
        )
        .await?;
        tx.commit().await.map_err(map_member_storage_error)?;
        Ok(previous)
    }
}
