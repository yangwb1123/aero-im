use super::{map_write_error, parse_room, private_json, repo};
use crate::{error::ApiResult, state::AppState};
use aero_auth::AuthUser;
use aero_common::{Error as AeroError, JoinRequestId, RoomId, WorkspaceId};
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, State},
    response::Response,
    routing::get,
    Json, Router,
};
use serde::Deserialize;

pub(super) fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/workspaces/:workspace_id/channel-join-requests/:room_id",
        get(get_status)
            .post(submit)
            .layer(DefaultBodyLimit::max(8192)),
    )
}

fn scoped_ids(workspace: &str, room: &str) -> Result<(WorkspaceId, RoomId), AeroError> {
    let workspace = workspace
        .trim()
        .parse()
        .map_err(|error| AeroError::Invalid(format!("workspace id: {error}")))?;
    Ok((workspace, parse_room(room)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Submission {
    // Explicit null asserts that the client observed no prior request.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    previous_request_id: Option<JoinRequestId>,
}

async fn get_status(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((workspace, room)): Path<(String, String)>,
) -> ApiResult<Response> {
    let (workspace, room) = scoped_ids(&workspace, &room)?;
    let status = repo(&s)
        .applicant_status(workspace, room, auth.participant_id)
        .await
        .map_err(map_write_error)?;
    Ok(private_json(
        serde_json::to_value(status).map_err(AeroError::from)?,
    ))
}

async fn submit(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((workspace, room)): Path<(String, String)>,
    body: Result<Json<Submission>, JsonRejection>,
) -> ApiResult<Response> {
    let (workspace, room) = scoped_ids(&workspace, &room)?;
    let Json(submission) =
        body.map_err(|_| AeroError::Invalid("invalid join-request body".into()))?;
    let status = repo(&s)
        .submit_applicant_request(
            workspace,
            room,
            auth.participant_id,
            submission.previous_request_id,
        )
        .await
        .map_err(map_write_error)?;
    Ok(private_json(
        serde_json::to_value(status).map_err(AeroError::from)?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json};

    #[test]
    fn applicant_submission_requires_observed_version() {
        assert!(from_value::<Submission>(json!({})).is_err());
        assert!(from_value::<Submission>(json!({"previous_request_id": "bad"})).is_err());
        assert!(from_value::<Submission>(
            json!({"previous_request_id": null, "requester_id": "forged"})
        )
        .is_err());
        assert!(
            from_value::<Submission>(json!({"previous_request_id": null}))
                .unwrap()
                .previous_request_id
                .is_none()
        );
        let id = JoinRequestId::new();
        assert_eq!(
            from_value::<Submission>(json!({"previous_request_id": id}))
                .unwrap()
                .previous_request_id,
            Some(id)
        );
    }
}
