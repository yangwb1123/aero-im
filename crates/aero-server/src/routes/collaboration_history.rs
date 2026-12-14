//! Room-scoped task and poll history pages alongside the legacy lists.

use aero_auth::AuthUser;
use aero_common::Error as AeroError;
use aero_storage::{
    collaboration_history::{RoomHistoryPage, RoomHistoryRequest},
    PollRepo, TaskRepo,
};
use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use serde::{Deserialize, Serialize};

use crate::{error::ApiResult, routes::helpers::parse_room_id, state::AppState};

const MAX_HISTORY_PAGE_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/rooms/:id/tasks/page", get(list_tasks))
        .route("/api/rooms/:id/polls/page", get(list_polls))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskQuery {
    limit: Option<u32>,
    before: Option<String>,
    status: Option<String>,
}

async fn list_tasks(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room): Path<String>,
    Query(query): Query<TaskQuery>,
) -> ApiResult<Response> {
    let room = parse_room_id(&room)?;
    let page = RoomHistoryRequest::parse(query.limit, query.before.as_deref())?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    crate::ws_rate::check_ws_rate_room(&s, room).await?;
    let result = TaskRepo::new(s.pg.clone())
        .list_history(auth.participant_id, room, query.status.as_deref(), &page)
        .await?;
    page_response(&result)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PollQuery {
    limit: Option<u32>,
    before: Option<String>,
    #[serde(default)]
    open: bool,
}

async fn list_polls(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room): Path<String>,
    Query(query): Query<PollQuery>,
) -> ApiResult<Response> {
    let room = parse_room_id(&room)?;
    let page = RoomHistoryRequest::parse(query.limit, query.before.as_deref())?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    crate::ws_rate::check_ws_rate_room(&s, room).await?;
    let result = PollRepo::new(s.pg.clone())
        .list_history(auth.participant_id, room, query.open, &page)
        .await?;
    page_response(&result)
}

fn page_response<T: Serialize>(page: &RoomHistoryPage<T>) -> ApiResult<Response> {
    let body = serde_json::to_vec(page).map_err(AeroError::from)?;
    let (status, body) = if body.len() > MAX_HISTORY_PAGE_BYTES {
        (
            StatusCode::PAYLOAD_TOO_LARGE,
            br#"{"msg":"room history page exceeds 2 MiB; request a smaller page"}"#.to_vec(),
        )
    } else {
        (StatusCode::OK, body)
    };
    Ok((
        status,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        body,
    )
        .into_response())
}
