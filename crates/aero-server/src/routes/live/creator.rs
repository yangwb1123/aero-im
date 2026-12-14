use super::parse_stream_id;
use aero_auth::AuthUser;
use aero_common::{Error as AeroError, StreamProtocol, StreamStatus};
use aero_storage::stream::{CreatorStreamError, UnboundStreamSummary};
use axum::{
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use ulid::Ulid;
use uuid::Uuid;

use crate::{error::ApiResult, state::AppState};

const NO_STORE: [(header::HeaderName, &str); 1] = [(header::CACHE_CONTROL, "private, no-store")];

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/live/my-streams",
            get(list_my_streams).post(create_my_stream),
        )
        .route(
            "/api/live/my-streams/:id/rotate-key",
            post(rotate_my_stream_key),
        )
}

#[derive(Serialize)]
struct MyStreams {
    streams: Vec<UnboundStreamSummary>,
}

async fn list_my_streams(
    State(state): State<AppState>,
    auth: AuthUser,
) -> ApiResult<impl IntoResponse> {
    let streams = state
        .streams
        .list_owner_unbound(auth.participant_id)
        .await
        .map_err(AeroError::from)?;
    Ok((NO_STORE, Json(MyStreams { streams })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateMyStream {
    title: String,
    protocol: StreamProtocol,
}

#[derive(Serialize)]
struct CreateMyStreamReceipt {
    id: Ulid,
    title: String,
    protocol: StreamProtocol,
    status: StreamStatus,
    stream_key: Option<String>,
    ingest_url: Option<String>,
}

fn required_idempotency_key(headers: &HeaderMap) -> aero_common::Result<Uuid> {
    let invalid = || AeroError::Invalid("Idempotency-Key must be a UUID".into());
    let key = headers
        .get("idempotency-key")
        .ok_or_else(invalid)?
        .to_str()
        .map_err(|_| invalid())?;
    Uuid::parse_str(key.trim()).map_err(|_| invalid())
}

fn creator_error(error: CreatorStreamError) -> AeroError {
    match error {
        CreatorStreamError::Database(error) => AeroError::from(error),
        CreatorStreamError::InactiveOwner => AeroError::Forbidden(error.to_string()),
        CreatorStreamError::IdempotencyConflict => AeroError::Conflict(error.to_string()),
    }
}

async fn create_my_stream(
    State(state): State<AppState>,
    auth: AuthUser,
    headers: HeaderMap,
    Json(input): Json<CreateMyStream>,
) -> ApiResult<impl IntoResponse> {
    let request_id = required_idempotency_key(&headers)?;
    let title = crate::stream_meta::validate_title(&input.title)?;
    if title.contains('\0') {
        return Err(AeroError::Invalid("title must not contain a null character".into()).into());
    }
    let result = state
        .streams
        .create_owner_unbound(auth.participant_id, request_id, title, input.protocol)
        .await
        .map_err(creator_error)?;
    let ingest_url = result
        .stream_key
        .as_deref()
        .map(|key| state.live_ingest_urls.for_stream(result.protocol, key));
    let status = if ingest_url.is_some() {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        NO_STORE,
        Json(CreateMyStreamReceipt {
            id: result.id,
            title: result.title,
            protocol: result.protocol,
            status: result.status,
            stream_key: result.stream_key,
            ingest_url,
        }),
    ))
}

#[derive(Serialize)]
struct RotatedStreamKey {
    stream_key: String,
    ingest_url: String,
}

async fn rotate_my_stream_key(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<impl IntoResponse> {
    let stream = parse_stream_id(&id)?;
    let (stream_key, protocol) = state
        .streams
        .rotate_owner_unbound_key(auth.participant_id, stream)
        .await
        .map_err(creator_error)?
        .ok_or_else(|| AeroError::NotFound("stream".into()))?;
    let ingest_url = state.live_ingest_urls.for_stream(protocol, &stream_key);
    Ok((
        NO_STORE,
        Json(RotatedStreamKey {
            stream_key,
            ingest_url,
        }),
    ))
}
