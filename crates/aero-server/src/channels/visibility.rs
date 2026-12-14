use super::parse_room;
use crate::{error::ApiResult, state::AppState};
use aero_auth::AuthUser;
use axum::{
    extract::{Path, State},
    http::header,
    response::IntoResponse,
    Json,
};

/// Read only visibility for a channel's current managers.
pub(super) async fn get(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room): Path<String>,
) -> ApiResult<impl IntoResponse> {
    let room = parse_room(&room)?;
    s.im.assert_channel_access(auth.participant_id, room)
        .await?;
    let visibility = s.im.channel_visibility(auth.participant_id, room).await?;
    Ok((
        [
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        Json(visibility),
    ))
}
