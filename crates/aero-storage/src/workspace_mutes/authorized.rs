//! Caller-private preference writes; mute requires current effective membership.
use super::WorkspaceMuteRepo;
use aero_common::{Error, ParticipantId, WorkspaceId};
use sqlx::{Postgres, Transaction};

async fn lock_live_account(
    tx: &mut Transaction<'_, Postgres>,
    participant: ParticipantId,
) -> Result<(), Error> {
    let live = sqlx::query_scalar::<_, bool>(
        "SELECT deleted_at IS NULL FROM participants WHERE id = $1 FOR SHARE",
    )
    .bind(participant.to_uuid())
    .fetch_optional(&mut **tx)
    .await?
    .unwrap_or(false);
    if !live {
        return Err(Error::Unauthorized("active account required".into()));
    }
    Ok(())
}

impl WorkspaceMuteRepo {
    /// Recheck effective membership in the same transaction as the insert.
    /// Governance precedes explicit workspace/member/account locks, including
    /// when waiting for removal, deactivation or mandatory-2FA changes.
    pub async fn mute_authorized(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
    ) -> Result<(), Error> {
        let mut tx = self.pg.begin().await?;
        crate::ownership::lock_membership_governance(&mut tx).await?;
        let exists =
            sqlx::query_scalar::<_, bool>("SELECT true FROM workspaces WHERE id = $1 FOR UPDATE")
                .bind(workspace.to_uuid())
                .fetch_optional(&mut *tx)
                .await?
                .unwrap_or(false);
        if !exists
            || !crate::workspace::members::effective_workspace_access_in_tx(
                &mut tx,
                workspace,
                participant,
            )
            .await?
        {
            return Err(Error::Forbidden(
                "current workspace membership required".into(),
            ));
        }
        sqlx::query(
            "INSERT INTO workspace_mutes (participant_id, workspace_id, created_at)
             VALUES ($1, $2, now()) ON CONFLICT (participant_id, workspace_id) DO NOTHING",
        )
        .bind(participant.to_uuid())
        .bind(workspace.to_uuid())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Preserve existing semantics: a live caller may clear their own obsolete
    /// preference even after leaving the workspace. No new membership is added.
    pub async fn unmute_authorized(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
    ) -> Result<(), Error> {
        let mut tx = self.pg.begin().await?;
        lock_live_account(&mut tx, participant).await?;
        sqlx::query("DELETE FROM workspace_mutes WHERE participant_id = $1 AND workspace_id = $2")
            .bind(participant.to_uuid())
            .bind(workspace.to_uuid())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Constant-size, caller-private status, not proof of workspace access.
    pub async fn status_authorized(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
    ) -> Result<bool, Error> {
        let mut tx = self.pg.begin().await?;
        lock_live_account(&mut tx, participant).await?;
        let muted = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM workspace_mutes
             WHERE participant_id = $1 AND workspace_id = $2)",
        )
        .bind(participant.to_uuid())
        .bind(workspace.to_uuid())
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(muted)
    }
}
