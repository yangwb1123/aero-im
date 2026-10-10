//! Bounded, primary-only, effective-administrator invitation listings.
use super::{
    row_into_invitation, Error, Invitation, InvitationId, InvitationRepo, InvitationRow,
    ParticipantId, WorkspaceId, SELECT_COLS,
};

impl InvitationRepo {
    /// The newest bounded page. Tokens and token hashes are never selected.
    pub async fn list_for_workspace_authorized(
        &self,
        workspace: WorkspaceId,
        actor: ParticipantId,
    ) -> Result<Vec<Invitation>, Error> {
        self.list_page_authorized(workspace, actor, None, 100).await
    }

    /// Exclusive ULID cursor, matching `ORDER BY id DESC`. Revocation does not
    /// change ordering; actor authority is fenced through the whole read.
    pub async fn list_page_authorized(
        &self,
        workspace: WorkspaceId,
        actor: ParticipantId,
        before: Option<InvitationId>,
        limit: i64,
    ) -> Result<Vec<Invitation>, Error> {
        let mut tx = self.pool.begin().await?;
        crate::workspace::authz::assert_effective_admin_in_tx(&mut tx, workspace, actor).await?;
        let rows = sqlx::query_as::<_, InvitationRow>(&format!(
            "SELECT {SELECT_COLS} FROM invitations WHERE workspace_id = $1 \
             AND ($2::uuid IS NULL OR id < $2) ORDER BY id DESC LIMIT $3"
        ))
        .bind(workspace.to_uuid())
        .bind(before.map(|id| id.to_uuid()))
        .bind(limit.clamp(1, 100))
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows.into_iter().map(row_into_invitation).collect())
    }
}
