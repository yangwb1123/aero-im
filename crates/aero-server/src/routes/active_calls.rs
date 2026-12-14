//! Active SFU discovery for a single authorized conversation.

use aero_auth::AuthUser;
use aero_common::{Error, RoomId};
use aero_storage::call::ActiveSfuCall;
use axum::{
    extract::{Path, State},
    http::header,
    response::IntoResponse,
    routing::get,
    Json, Router,
};

use crate::{error::ApiResult, state::AppState};

pub(super) fn routes() -> Router<AppState> {
    Router::new().route("/api/rooms/:id/calls/active", get(list_active_calls))
}

#[derive(serde::Serialize)]
struct ActiveCalls {
    room_id: RoomId,
    calls: Vec<ActiveSfuCall>,
}

async fn list_active_calls(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(room): Path<String>,
) -> ApiResult<impl IntoResponse> {
    let room = room.parse().map_err(|_| Error::Invalid("room id".into()))?;
    state
        .im
        .assert_room_access(auth.participant_id, room)
        .await?;
    let calls = state
        .calls
        .list_active_sfu_for_room(auth.participant_id, room)
        .await?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(ActiveCalls {
            room_id: room,
            calls,
        }),
    ))
}
