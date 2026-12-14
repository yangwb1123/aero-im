use super::{row_to_model, Row, SavedSearch, SavedSearchRepo, COLUMNS, MAX_SAVED_SEARCH_LIST_PAGE};
use crate::workspace::members::effective_workspace_access_in_tx;
use aero_common::{Error, ParticipantId, SavedSearchId, WorkspaceId};
use serde::Serialize;
use sqlx::{Executor, FromRow, Postgres};

/// Owner/workspace page row with the persisted monitor setting.
#[derive(Debug, Serialize)]
pub struct SavedSearchWithMonitor {
    #[serde(flatten)]
    pub saved: SavedSearch,
    pub notify_new: bool,
}

#[derive(FromRow)]
struct MonitorRow {
    #[sqlx(flatten)]
    saved: Row,
    notify_new: bool,
}

impl SavedSearchRepo {
    /// List one bounded page, newest first. The caller provides authorization.
    /// An absent or foreign cursor yields an empty page.
    pub async fn list_for(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
        before: Option<SavedSearchId>,
        limit: i64,
    ) -> Result<Vec<SavedSearch>, sqlx::Error> {
        Ok(list_page(&self.pool, participant, workspace, before, limit)
            .await?
            .into_iter()
            .map(|row| row.saved)
            .collect())
    }

    /// Read the owner's page under primary-database effective workspace locks.
    /// Revocation and the owner/workspace-scoped page query have a shared fence.
    pub async fn list_for_authorized(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
        before: Option<SavedSearchId>,
        limit: i64,
    ) -> aero_common::Result<Vec<SavedSearchWithMonitor>> {
        let mut tx = self.pool.begin().await?;
        if !effective_workspace_access_in_tx(&mut tx, workspace, participant).await? {
            return Err(Error::Forbidden("not a workspace member".into()));
        }
        let page = list_page(&mut *tx, participant, workspace, before, limit).await?;
        tx.commit().await?;
        Ok(page)
    }
}

async fn list_page<'e>(
    executor: impl Executor<'e, Database = Postgres>,
    participant: ParticipantId,
    workspace: WorkspaceId,
    before: Option<SavedSearchId>,
    limit: i64,
) -> Result<Vec<SavedSearchWithMonitor>, sqlx::Error> {
    let sql = format!(
        "SELECT {COLUMNS}, notify_new
           FROM saved_searches saved
          WHERE saved.participant_id = $1
            AND saved.workspace_id = $2
            AND (
                $3::uuid IS NULL
                OR (saved.created_at, saved.id) < (
                    SELECT cursor.created_at, cursor.id
                      FROM saved_searches cursor
                     WHERE cursor.id = $3
                       AND cursor.participant_id = $1
                       AND cursor.workspace_id = $2
                )
            )
          ORDER BY saved.created_at DESC, saved.id DESC
          LIMIT $4"
    );
    let rows = sqlx::query_as::<_, MonitorRow>(&sql)
        .bind(participant.to_uuid())
        .bind(workspace.to_uuid())
        .bind(before.map(|id| id.to_uuid()))
        .bind(limit.clamp(1, MAX_SAVED_SEARCH_LIST_PAGE))
        .fetch_all(executor)
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| SavedSearchWithMonitor {
            saved: row_to_model(row.saved),
            notify_new: row.notify_new,
        })
        .collect())
}
