use super::{
    effective_membership, is_channel_member, lock_channel_in_workspace, lock_workspace,
    JoinRequest, JoinRequestRepo, JoinRequestWriteError, Row, COLUMNS,
};
use aero_common::{JoinRequestId, ParticipantId, RoomId, WorkspaceId};
use serde::Serialize;
use sqlx::{Postgres, Transaction};
use time::OffsetDateTime;

/// The caller's own request status and current room membership.
#[derive(Debug, Serialize)]
pub struct ApplicantStatus {
    pub workspace_id: WorkspaceId,
    pub room_id: RoomId,
    pub is_member: bool,
    pub request: Option<ApplicantRequest>,
}

/// Applicant projection. The decision maker and all other requests are private.
#[derive(Debug, Serialize)]
pub struct ApplicantRequest {
    pub id: JoinRequestId,
    pub status: String,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339::option")]
    pub decided_at: Option<OffsetDateTime>,
}

impl From<JoinRequest> for ApplicantRequest {
    fn from(row: JoinRequest) -> Self {
        Self {
            id: row.id,
            status: row.status,
            created_at: row.created_at,
            decided_at: row.decided_at,
        }
    }
}

impl JoinRequestRepo {
    /// Read the applicant's state for a known channel in the selected workspace.
    ///
    /// # Errors
    /// Returns a storage error, missing channel or lost workspace access.
    pub async fn applicant_status(
        &self,
        workspace: WorkspaceId,
        room: RoomId,
        requester: ParticipantId,
    ) -> Result<ApplicantStatus, JoinRequestWriteError> {
        let mut tx = self.pool.begin().await?;
        let status = read_applicant_status(&mut tx, workspace, room, requester).await?;
        tx.commit().await?;
        Ok(status)
    }

    /// Open an application only if it still follows the applicant's observed
    /// terminal request (or no request). An outdated intent returns current
    /// state without creating a new application, even after a rapid decision.
    ///
    /// # Errors
    /// Returns a storage error, missing channel or lost workspace access.
    pub async fn submit_applicant_request(
        &self,
        workspace: WorkspaceId,
        room: RoomId,
        requester: ParticipantId,
        previous_request_id: Option<JoinRequestId>,
    ) -> Result<ApplicantStatus, JoinRequestWriteError> {
        let mut tx = self.pool.begin().await?;
        let mut status = read_applicant_status(&mut tx, workspace, room, requester).await?;
        let previous = status.request.as_ref();
        if !status.is_member
            && previous.map(|row| row.id) == previous_request_id
            && !previous.is_some_and(|row| row.status == "pending")
        {
            status.request = Some(insert_pending(&mut tx, room, requester).await?.into());
        }
        tx.commit().await?;
        Ok(status)
    }
}

async fn read_applicant_status(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: WorkspaceId,
    room_id: RoomId,
    requester: ParticipantId,
) -> Result<ApplicantStatus, JoinRequestWriteError> {
    // Applicant operations only read memberships and write their own request
    // rows. Approval takes the global governance fence before changing room
    // membership, and acquires workspace locks before reaching channel rows.
    let workspace = workspace_id.to_uuid();
    lock_workspace(tx, workspace)
        .await
        .map_err(|error| match error {
            JoinRequestWriteError::NotFound => JoinRequestWriteError::RequesterNotMember,
            other => other,
        })?;
    let membership = effective_membership(tx, workspace, requester)
        .await?
        .ok_or(JoinRequestWriteError::RequesterNotMember)?;
    lock_channel_in_workspace(
        tx,
        workspace,
        room_id,
        membership.guest.then_some(requester),
    )
    .await?;
    let is_member = is_channel_member(tx, room_id, requester).await?;
    if membership.guest && !is_member {
        return Err(JoinRequestWriteError::NotFound);
    }
    let sql = format!(
        "SELECT {COLUMNS} FROM channel_join_requests
          WHERE room_id = $1 AND requester_id = $2
          ORDER BY (status = 'pending') DESC, created_at DESC, id DESC LIMIT 1"
    );
    let request = sqlx::query_as::<_, Row>(&sql)
        .bind(room_id.to_uuid())
        .bind(requester.to_uuid())
        .fetch_optional(&mut **tx)
        .await?
        .map(super::row_to_model)
        .map(ApplicantRequest::from);
    Ok(ApplicantStatus {
        workspace_id,
        room_id,
        is_member,
        request,
    })
}

// PostgreSQL now() reflects transaction start, which can precede requests
// committed while this transaction waits for governance. Preserve the latest
// request ordering even if the wall clock has moved back since a prior write.
pub(super) async fn insert_pending(
    tx: &mut Transaction<'_, Postgres>,
    room: RoomId,
    requester: ParticipantId,
) -> Result<JoinRequest, sqlx::Error> {
    let sql = format!(
        "INSERT INTO channel_join_requests (id, room_id, requester_id, created_at)
         VALUES ($1, $2, $3, GREATEST(clock_timestamp(), (
             SELECT MAX(created_at) + interval '1 microsecond' FROM channel_join_requests
              WHERE room_id = $2 AND requester_id = $3)))
         ON CONFLICT (room_id, requester_id) WHERE status = 'pending'
         DO UPDATE SET requester_id = EXCLUDED.requester_id
         RETURNING {COLUMNS}"
    );
    let stored = sqlx::query_as::<_, Row>(&sql)
        .bind(JoinRequestId::new().to_uuid())
        .bind(room.to_uuid())
        .bind(requester.to_uuid())
        .fetch_one(&mut **tx)
        .await?;
    Ok(super::row_to_model(stored))
}
