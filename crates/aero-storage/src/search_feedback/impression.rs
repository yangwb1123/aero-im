use super::{
    assert_effective_room_access, validate_feedback_query, SearchFeedbackRepo, SearchImpression,
    MAX_IMPRESSION_RESULTS,
};
use crate::workspace::members::effective_workspace_access_in_tx;
use aero_common::{Error, MessageId, ParticipantId, RoomId, WorkspaceId};
use sqlx::{Postgres, Transaction};
use std::collections::BTreeSet;
use uuid::Uuid;

#[derive(sqlx::FromRow)]
struct ResultScope {
    room_id: Option<Uuid>,
    workspace_id: Option<Uuid>,
    is_live: bool,
}

impl SearchFeedbackRepo {
    /// Persist the exact ordered results of a successful advanced search.
    pub async fn create_impression(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
        query_text: &str,
        results: &[MessageId],
    ) -> Result<SearchImpression, Error> {
        validate_result_count(results.len())?;
        let ids = results.iter().map(MessageId::to_uuid).collect::<Vec<_>>();
        self.write_impression(participant, workspace, query_text, &ids, None)
            .await?
            .ok_or_else(result_not_found)
    }

    /// Persist the candidate page under its original room and workspace
    /// boundaries. `None` means a previously authorized candidate changed its
    /// lifetime during the read, so the caller may recompute the same page.
    /// An authorization or canonical scope failure is an error.
    pub async fn create_page_impression(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
        query_text: &str,
        results: &[(MessageId, RoomId)],
    ) -> Result<Option<SearchImpression>, Error> {
        validate_result_count(results.len())?;
        let (ids, rooms): (Vec<_>, Vec<_>) = results
            .iter()
            .map(|(id, room)| (id.to_uuid(), room.to_uuid()))
            .unzip();
        self.write_impression(participant, workspace, query_text, &ids, Some(&rooms))
            .await
    }

    async fn write_impression(
        &self,
        participant: ParticipantId,
        workspace: WorkspaceId,
        query_text: &str,
        ids: &[Uuid],
        expected_rooms: Option<&[Uuid]>,
    ) -> Result<Option<SearchImpression>, Error> {
        validate_feedback_query(query_text)?;
        if ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
            return Err(Error::Invalid(
                "search impression contains duplicate results".into(),
            ));
        }

        let mut tx = self.pool.begin().await?;
        if !effective_workspace_access_in_tx(&mut tx, workspace, participant).await? {
            return Err(Error::Forbidden("workspace access denied".into()));
        }

        if !ids.is_empty() {
            let scope = result_scope(&mut tx, ids).await?;
            let room_ids = checked_rooms(&scope, workspace, expected_rooms)?;
            for room in room_ids.iter().copied().collect::<BTreeSet<_>>() {
                assert_effective_room_access(
                    &mut tx,
                    RoomId::from_uuid(room),
                    workspace,
                    participant,
                )
                .await?;
            }
            if scope.iter().any(|row| !row.is_live) {
                return Ok(None);
            }
            if !lock_live_results(&mut tx, workspace, ids, &room_ids).await? {
                // Check for canonical scope drift separately from a stale
                // lifetime. The locking query touches only the guarded rooms.
                checked_rooms(
                    &result_scope(&mut tx, ids).await?,
                    workspace,
                    Some(&room_ids),
                )?;
                return Ok(None);
            }
        }

        let inserted = sqlx::query_as::<_, (Uuid, time::OffsetDateTime)>(
            r"INSERT INTO search_impressions
                 (participant_id, workspace_id, query_text, result_ids)
               VALUES ($1, $2, $3, $4)
               RETURNING id, expires_at",
        )
        .bind(participant.to_uuid())
        .bind(workspace.to_uuid())
        .bind(query_text)
        .bind(ids)
        .fetch_one(&mut *tx)
        .await;
        let (id, expires_at) = match inserted {
            // The protected room and message locks are held. Only the
            // wall-clock TTL can now make the database's result check fail.
            Err(error)
                if error.as_database_error().is_some_and(|database| {
                    database.constraint() == Some("search_impressions_result_scope_chk")
                        && database.code().as_deref() == Some("23514")
                }) =>
            {
                return Ok(None)
            }
            other => other?,
        };
        tx.commit().await?;
        Ok(Some(SearchImpression { id, expires_at }))
    }
}

fn result_not_found() -> Error {
    Error::NotFound("search result not found".into())
}

fn validate_result_count(count: usize) -> Result<(), Error> {
    if count > MAX_IMPRESSION_RESULTS {
        return Err(Error::Invalid(format!(
            "search impression exceeds {MAX_IMPRESSION_RESULTS} results"
        )));
    }
    Ok(())
}

fn checked_rooms(
    scope: &[ResultScope],
    workspace: WorkspaceId,
    expected_rooms: Option<&[Uuid]>,
) -> Result<Vec<Uuid>, Error> {
    let expected_workspace = Some(workspace.to_uuid());
    scope
        .iter()
        .enumerate()
        .map(|(index, result)| {
            let expected = expected_rooms.and_then(|rooms| rooms.get(index)).copied();
            match result.room_id {
                Some(room)
                    if result.workspace_id == expected_workspace
                        && (expected.is_none() || expected == Some(room)) =>
                {
                    Ok(room)
                }
                None => expected.ok_or_else(result_not_found),
                Some(_) => Err(result_not_found()),
            }
        })
        .collect()
}

async fn result_scope(
    tx: &mut Transaction<'_, Postgres>,
    ids: &[Uuid],
) -> Result<Vec<ResultScope>, sqlx::Error> {
    sqlx::query_as(
        r"SELECT message.room_id, room.workspace_id,
                 (
                   message.id IS NOT NULL
                   AND message.deleted_at IS NULL
                   AND message.recalled_at IS NULL
                   AND (message.expires_at IS NULL OR message.expires_at > clock_timestamp())
                 ) AS is_live
            FROM unnest($1::uuid[]) WITH ORDINALITY AS listed(result_id, ordinal)
            LEFT JOIN messages message ON message.id = listed.result_id
            LEFT JOIN rooms room ON room.id = message.room_id
           ORDER BY listed.ordinal",
    )
    .bind(ids)
    .fetch_all(&mut **tx)
    .await
}

async fn lock_live_results(
    tx: &mut Transaction<'_, Postgres>,
    workspace: WorkspaceId,
    ids: &[Uuid],
    rooms: &[Uuid],
) -> Result<bool, sqlx::Error> {
    let locked = sqlx::query_scalar::<_, Uuid>(
        r"SELECT message.id
            FROM unnest($1::uuid[], $2::uuid[]) AS expected(id, room_id)
            JOIN messages message ON message.id = expected.id AND message.room_id = expected.room_id
            JOIN rooms room ON room.id = message.room_id
           WHERE room.workspace_id = $3
             AND message.deleted_at IS NULL
             AND message.recalled_at IS NULL
             AND (message.expires_at IS NULL OR message.expires_at > clock_timestamp())
           ORDER BY message.id
           FOR SHARE OF message, room",
    )
    .bind(ids)
    .bind(rooms)
    .bind(workspace.to_uuid())
    .fetch_all(&mut **tx)
    .await?;
    Ok(locked.len() == ids.len())
}
