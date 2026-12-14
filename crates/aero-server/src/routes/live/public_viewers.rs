//! Sampled, deduplicated viewer counts for public live watches.

use super::{parse_stream_id, AppState};
use aero_auth::AuthUser;
use aero_common::Error;
use axum::{
    extract::{Path, State},
    http::header,
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use std::time::Duration;
use ulid::Ulid;

use crate::error::ApiResult;

pub(super) fn routes() -> Router<AppState> {
    Router::new().route("/api/live/public-streams/:id/viewers", get(viewers))
}

#[derive(serde::Serialize)]
struct PublicViewSnapshot {
    stream_id: Ulid,
    status: String,
    viewers: Option<u64>,
}

async fn viewers(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(stream): Path<String>,
) -> ApiResult<impl IntoResponse> {
    let stream_id = parse_stream_id(&stream)?;
    let status = tokio::time::timeout(
        Duration::from_secs(2),
        state
            .live
            .public_stream_status(stream_id, auth.participant_id),
    )
    .await
    .map_err(|_| Error::Upstream("public viewer status unavailable".into()))??;
    let viewers = if status == "live" {
        let storage = state.stream_viewers.public_viewers();
        match tokio::time::timeout(Duration::from_secs(2), storage.sampled_count(stream_id)).await {
            Ok(Ok(sample)) => sample,
            _ => None,
        }
    } else {
        Some(0)
    };
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(PublicViewSnapshot {
            stream_id,
            status,
            viewers,
        }),
    ))
}
