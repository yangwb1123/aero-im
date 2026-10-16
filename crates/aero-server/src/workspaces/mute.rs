//! Personal workspace-wide mute (existing notification semantics).
use crate::{error::ApiResult, state::AppState};
use aero_auth::AuthUser;
use aero_common::{Error as AeroError, WorkspaceId};
use aero_storage::{WorkspaceMuteRepo, WorkspaceRepo};
use axum::{
    extract::{Path, State},
    response::Response,
};
use std::str::FromStr;

fn workspace_mute_repo(s: &AppState) -> WorkspaceMuteRepo {
    WorkspaceMuteRepo::new(s.pg.clone())
}

fn parse_workspace_for_mute(s: &str) -> Result<WorkspaceId, AeroError> {
    WorkspaceId::from_str(s).map_err(|e| AeroError::Invalid(format!("workspace id: {e}")))
}

/// Suppress notifications from every channel; caller must be effective member.
pub(super) async fn mute_workspace(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<Response> {
    let workspace = parse_workspace_for_mute(&id_str)?;
    let ws_repo = WorkspaceRepo::new(s.pg.clone());
    if ws_repo
        .effective_member_role(workspace, auth.participant_id)
        .await
        .map_err(AeroError::from)?
        .is_none()
    {
        return Err(AeroError::Forbidden(format!(
            "{} is not a member of workspace {}",
            auth.participant_id, workspace
        ))
        .into());
    }
    workspace_mute_repo(&s)
        .mute_authorized(auth.participant_id, workspace)
        .await?;
    Ok(crate::notif_prefs::preference_json(
        serde_json::json!({ "participant_id": auth.participant_id, "workspace_id": workspace, "muted": true }),
    ))
}

/// Unmuting is caller-private and a no-op if already unmuted.
pub(super) async fn unmute_workspace(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<Response> {
    let workspace = parse_workspace_for_mute(&id_str)?;
    workspace_mute_repo(&s)
        .unmute_authorized(auth.participant_id, workspace)
        .await?;
    Ok(crate::notif_prefs::preference_json(
        serde_json::json!({ "participant_id": auth.participant_id, "workspace_id": workspace, "muted": false }),
    ))
}

pub(super) async fn workspace_mute_status(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<Response> {
    let workspace = parse_workspace_for_mute(&id_str)?;
    let muted = workspace_mute_repo(&s)
        .status_authorized(auth.participant_id, workspace)
        .await?;
    Ok(crate::notif_prefs::preference_json(
        serde_json::json!({ "participant_id": auth.participant_id, "workspace_id": workspace, "muted": muted }),
    ))
}
