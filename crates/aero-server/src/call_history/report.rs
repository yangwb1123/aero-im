use std::str::FromStr;

use aero_auth::AuthUser;
use aero_common::{CallId, Error, RoomId};
use aero_storage::CallTranscriptRepo;
use axum::{
    extract::{Path, Query, State},
    http::header,
    response::IntoResponse,
    Json,
};

use crate::{error::ApiResult, state::AppState};

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReportQuery {
    after: Option<String>,
}

pub(super) async fn get_call_report(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((room, call)): Path<(String, String)>,
    Query(query): Query<ReportQuery>,
) -> ApiResult<impl IntoResponse> {
    let room = RoomId::from_str(&room).map_err(|_| Error::Invalid("room id".into()))?;
    let call = CallId::from_str(&call).map_err(|_| Error::Invalid("call id".into()))?;
    state
        .im
        .assert_room_access(auth.participant_id, room)
        .await?;
    let report = CallTranscriptRepo::new(state.pg.clone())
        .report_authorized(auth.participant_id, room, call, query.after.as_deref())
        .await?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(report)))
}
