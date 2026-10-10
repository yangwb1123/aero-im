//! Current membership and bounded roster routes; mutations reuse storage fences.
use super::{audit, caller_role, map_member_write_error, parse_participant_id, parse_workspace_id};
use crate::{error::ApiResult, state::AppState};
use aero_auth::AuthUser;
use aero_common::{Error as AeroError, Result as AeroResult, WorkspaceRole};
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    Json,
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MemberPageQuery {
    after: Option<String>,
    limit: Option<i64>,
}

fn page_limit(limit: Option<i64>) -> AeroResult<i64> {
    let limit = limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(AeroError::Invalid("member limit must be 1..=100".into()));
    }
    Ok(limit)
}

pub(super) async fn get_membership(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let workspace = parse_workspace_id(&id)?;
    caller_role(&s.workspaces, workspace, auth.participant_id).await?;
    let membership = s
        .workspaces
        .membership_authorized(workspace, auth.participant_id)
        .await?;
    Ok(Json(
        serde_json::to_value(membership).map_err(AeroError::from)?,
    ))
}

pub(super) async fn list_members(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<MemberPageQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let workspace = parse_workspace_id(&id)?;
    let after = q.after.as_deref().map(parse_participant_id).transpose()?;
    let limit = page_limit(q.limit)?;
    caller_role(&s.workspaces, workspace, auth.participant_id).await?;
    let members = s
        .workspaces
        .list_members_page_authorized(workspace, auth.participant_id, after, limit)
        .await?;
    Ok(Json(
        serde_json::to_value(members).map_err(AeroError::from)?,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AddMemberReq {
    participant_id: String,
    role: WorkspaceRole,
}

pub(super) async fn add_member(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<AddMemberReq>,
) -> ApiResult<StatusCode> {
    let workspace = parse_workspace_id(&id)?;
    let target = parse_participant_id(&req.participant_id)?;
    let inserted = s
        .workspaces
        .add_member_authorized(workspace, auth.participant_id, target, req.role)
        .await
        .map_err(map_member_write_error)?;
    audit(
        &s,
        workspace,
        auth.participant_id,
        "member.add",
        Some(&target.to_string()),
        serde_json::json!({ "role": req.role }),
    )
    .await;
    if inserted && req.role != WorkspaceRole::Guest {
        crate::default_channels::auto_join_defaults(&s, workspace, target).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChangeRoleReq {
    role: WorkspaceRole,
    expected_role: Option<WorkspaceRole>,
}

pub(super) async fn change_member_role(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((id, pid)): Path<(String, String)>,
    Json(req): Json<ChangeRoleReq>,
) -> ApiResult<StatusCode> {
    let workspace = parse_workspace_id(&id)?;
    let subject = parse_participant_id(&pid)?;
    s.workspaces
        .change_member_role_if_unchanged(
            workspace,
            auth.participant_id,
            subject,
            req.role,
            req.expected_role,
        )
        .await
        .map_err(map_member_write_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RemoveQuery {
    expected_role: Option<WorkspaceRole>,
}

pub(super) async fn remove_member(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((id, pid)): Path<(String, String)>,
    Query(q): Query<RemoveQuery>,
) -> ApiResult<StatusCode> {
    let workspace = parse_workspace_id(&id)?;
    let subject = parse_participant_id(&pid)?;
    s.workspaces
        .remove_member_if_unchanged(workspace, auth.participant_id, subject, q.expected_role)
        .await
        .map_err(map_member_write_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roster_limits_are_bounded_and_conflict_fields_are_explicit() {
        assert_eq!(page_limit(None).unwrap(), 50);
        assert_eq!(page_limit(Some(100)).unwrap(), 100);
        for limit in [0, -1, 101, i64::MAX] {
            assert!(page_limit(Some(limit)).is_err());
        }
        assert!(serde_json::from_value::<ChangeRoleReq>(
            serde_json::json!({ "role": "admin", "expected_role": "member" })
        )
        .is_ok());
        assert!(serde_json::from_value::<ChangeRoleReq>(
            serde_json::json!({ "role": "admin", "expectedRole": "member" })
        )
        .is_err());
        assert!(
            serde_json::from_value::<ChangeRoleReq>(serde_json::json!({ "role": "invalid" }))
                .is_err()
        );
    }
}
