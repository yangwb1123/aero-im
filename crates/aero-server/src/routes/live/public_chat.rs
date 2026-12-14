//! The current Web's public-only chat surface.

use super::{parse_stream_id, AppState};
use aero_auth::AuthUser;
use aero_common::{Error, Result};
use aero_storage::live::public_chat::{PublicChatPostError, MAX_PUBLIC_CHAT_PAGE};
use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::json;
use uuid::Uuid;

use crate::error::ApiResult;

const CHAT_REQUEST_BYTES: usize = 4096;
const NO_STORE: [(header::HeaderName, &str); 1] = [(header::CACHE_CONTROL, "private, no-store")];

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/live/public-streams/:id/chat",
            get(read_public_chat)
                .post(post_public_chat)
                .layer(DefaultBodyLimit::max(CHAT_REQUEST_BYTES)),
        )
        .route(
            "/api/live/public-streams/:id/chat/history",
            get(read_public_chat_history),
        )
}

#[derive(Deserialize)]
struct PublicChatQuery {
    after: Option<String>,
    limit: Option<i64>,
}

fn parse_after(value: &str) -> Result<i64> {
    canonical_ordinal(value, 0)
        .ok_or_else(|| Error::Invalid("after must be a canonical nonnegative chat ordinal".into()))
}

fn parse_before(value: &str) -> Result<i64> {
    canonical_ordinal(value, 1)
        .ok_or_else(|| Error::Invalid("before must be a canonical positive chat ordinal".into()))
}

fn canonical_ordinal(value: &str, minimum: i64) -> Option<i64> {
    let ordinal: i64 = value.parse().ok()?;
    (ordinal >= minimum && ordinal.to_string() == value).then_some(ordinal)
}

fn page_limit(value: Option<i64>) -> Result<i64> {
    let limit = value.unwrap_or(MAX_PUBLIC_CHAT_PAGE);
    if !(1..=MAX_PUBLIC_CHAT_PAGE).contains(&limit) {
        return Err(Error::Invalid(format!(
            "limit must be between 1 and {MAX_PUBLIC_CHAT_PAGE}"
        )));
    }
    Ok(limit)
}

async fn read_public_chat(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(stream): Path<String>,
    Query(query): Query<PublicChatQuery>,
) -> ApiResult<impl IntoResponse> {
    let stream = parse_stream_id(&stream)?;
    let after = query.after.as_deref().map(parse_after).transpose()?;
    let page = state
        .live
        .public_chat_page(stream, auth.participant_id, after, page_limit(query.limit)?)
        .await?;
    Ok((NO_STORE, Json(page)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PublicChatHistoryQuery {
    before: String,
    limit: Option<i64>,
}

async fn read_public_chat_history(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(stream): Path<String>,
    Query(query): Query<PublicChatHistoryQuery>,
) -> ApiResult<impl IntoResponse> {
    let page = state
        .live
        .public_chat_history(
            parse_stream_id(&stream)?,
            auth.participant_id,
            parse_before(&query.before)?,
            page_limit(query.limit)?,
        )
        .await?;
    Ok((NO_STORE, Json(page)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PublicChatPost {
    request_id: Uuid,
    body: String,
}

async fn post_public_chat(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(stream): Path<String>,
    Json(post): Json<PublicChatPost>,
) -> ApiResult<Response> {
    let stream = parse_stream_id(&stream)?;
    let result = state
        .live
        .post_public_chat(stream, auth.participant_id, post.request_id, &post.body)
        .await;
    match result {
        Ok(receipt) => Ok((NO_STORE, Json(receipt)).into_response()),
        Err(
            error @ PublicChatPostError::SlowMode {
                retry_after_secs, ..
            },
        ) => Ok((
            StatusCode::FORBIDDEN,
            NO_STORE,
            Json(json!({
                "code": "forbidden",
                "msg": error.to_string(),
                "reason": "slow_mode",
                "retry_after_secs": retry_after_secs,
            })),
        )
            .into_response()),
        Err(PublicChatPostError::Other(error)) => Err(error.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::{parse_after, parse_before};

    #[test]
    fn public_chat_cursor_preserves_exact_decimal_ordinals() {
        assert_eq!(parse_after("0").unwrap(), 0);
        assert_eq!(
            parse_after("9007199254740993").unwrap(),
            9_007_199_254_740_993
        );
        for invalid in ["", "-2", "+2", "01", " 7", "1.2", "9223372036854775808"] {
            assert!(parse_after(invalid).is_err());
            assert!(parse_before(invalid).is_err());
        }
        assert!(parse_before("0").is_err());
        assert_eq!(
            parse_before("9007199254740993").unwrap(),
            9_007_199_254_740_993
        );
        assert_eq!(parse_before("9223372036854775807").unwrap(), i64::MAX);
    }
}
