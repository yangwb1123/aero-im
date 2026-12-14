use super::{parse_stream_id, settings_repo, ApiResult, AppState, AuthUser, StreamChatSettings};
use axum::{
    extract::{DefaultBodyLimit, Path, State},
    http::header,
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use serde::{Deserialize, Serialize};
use ulid::Ulid;

const NO_STORE: [(header::HeaderName, &str); 1] = [(header::CACHE_CONTROL, "private, no-store")];

pub(super) fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/live/my-streams/:id/chat-settings",
        get(get_settings)
            .put(set_slow_mode)
            .layer(DefaultBodyLimit::max(1024)),
    )
}

#[derive(Serialize)]
struct PublicCreatorSettings {
    stream_id: Ulid,
    #[serde(flatten)]
    settings: StreamChatSettings,
}

async fn get_settings(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<impl IntoResponse> {
    let stream_id = parse_stream_id(&id)?;
    let settings = settings_repo(&state)
        .get_public_creator_settings(auth.participant_id, stream_id)
        .await?;
    Ok((
        NO_STORE,
        Json(PublicCreatorSettings {
            stream_id,
            settings,
        }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SlowModeRequest {
    slow_mode_secs: i32,
    expected_slow_mode_secs: i32,
}

async fn set_slow_mode(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(input): Json<SlowModeRequest>,
) -> ApiResult<impl IntoResponse> {
    let stream_id = parse_stream_id(&id)?;
    let settings = settings_repo(&state)
        .set_public_creator_slow_mode(
            auth.participant_id,
            stream_id,
            input.expected_slow_mode_secs,
            input.slow_mode_secs,
        )
        .await?;
    Ok((
        NO_STORE,
        Json(PublicCreatorSettings {
            stream_id,
            settings,
        }),
    ))
}
