//! Stream categories & discovery HTTP API (Twitch-style browse-by-category/tag).
//!
//! Additive layer over the new [`aero_storage::StreamCategoryRepo`]. Viewers list
//! the category catalog and browse the **live** streams filed under a category;
//! the stream *owner* (`stream.owner_id == auth.participant_id`) files their
//! stream under a category and tags it. Nothing here touches the existing
//! `streams` table or its handlers — categories/tags live in disjoint
//! association tables keyed by the stream's uuid id.
//!
//! Discovery resolves a category by slug, asks the repo for the ids of the
//! currently-live streams under it (the repo applies the `status = 'live'`
//! predicate), then projects each stream into viewer metadata. Mounted via
//! [`routes`] in the main router.

use std::str::FromStr;

use aero_auth::AuthUser;
use aero_common::{
    Error as AeroError, ParticipantId, Result as AeroResult, RoomId, Stream, StreamProtocol,
    StreamStatus, WorkspaceId,
};
use aero_storage::{stream_category::StreamCategory, StreamCategoryRepo};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{delete, get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use ulid::Ulid;

use crate::error::ApiResult;
use crate::state::AppState;

/// The all-zero workspace used as the platform-admin anchor (mirrors routes.rs).
const DEFAULT_WORKSPACE: WorkspaceId = WorkspaceId(ulid::Ulid(0));

/// All stream-discovery routes, ready to `.merge` into the gateway router.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/live/categories",
            get(list_categories).post(admin_create_category),
        )
        .route("/api/live/categories/:slug/streams", get(category_streams))
        .route(
            "/api/streams/:id/category",
            post(assign_category).delete(clear_category),
        )
        .route("/api/streams/:id/tags", get(list_tags).post(add_tag))
        .route("/api/streams/:id/tags/:tag", delete(remove_tag))
}

/// Default number of live streams a category browse returns.
const CATEGORY_STREAM_LIMIT: i64 = 50;

/// Build a [`StreamCategoryRepo`] from shared state, over the shared pool.
fn repo(s: &AppState) -> StreamCategoryRepo {
    StreamCategoryRepo::new(s.pg.clone())
}

fn parse_stream_id(s: &str) -> AeroResult<Ulid> {
    Ulid::from_str(s.trim()).map_err(|e| AeroError::Invalid(format!("stream id: {e}")))
}

/// The streams table persists the stream's ULID id as a PG `uuid`; the discovery
/// tables key on that same uuid. Convert here so the repo stays uuid-typed.
fn stream_uuid(id: Ulid) -> uuid::Uuid {
    uuid::Uuid::from_u128(id.0)
}

/// Resolve a stream from the path and assert the caller owns it. Returns the
/// stream's uuid id (the association-table key) on success; `NotFound` /
/// `Forbidden` otherwise. Mirrors `crate::stream_mod::require_owner`.
async fn require_owner(
    s: &AppState,
    id_str: &str,
    caller: ParticipantId,
) -> AeroResult<uuid::Uuid> {
    let stream_id = parse_stream_id(id_str)?;
    let stream = s
        .streams
        .get(stream_id)
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound(format!("stream {stream_id}")))?;
    if stream.owner_id != caller {
        return Err(AeroError::Forbidden(
            "only the stream owner may set its category or tags".into(),
        ));
    }
    Ok(stream_uuid(stream_id))
}

/// `GET /api/live/categories` — the whole category catalog, ordered for display.
async fn list_categories(
    State(s): State<AppState>,
    _auth: AuthUser,
) -> ApiResult<Json<serde_json::Value>> {
    let cats = repo(&s).list_categories().await.map_err(AeroError::from)?;
    Ok(Json(serde_json::json!({ "categories": cats })))
}

#[derive(Deserialize)]
struct CreateCategoryReq {
    name: String,
    slug: String,
    #[serde(default)]
    sort: Option<i32>,
}

/// `POST /api/live/categories` — admin creates a new stream category.
/// Requires the caller to be an admin/owner of the default workspace.
async fn admin_create_category(
    State(s): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateCategoryReq>,
) -> ApiResult<(StatusCode, Json<serde_json::Value>)> {
    // Platform-admin gate.
    let role = s
        .workspaces
        .effective_member_role(DEFAULT_WORKSPACE, auth.participant_id)
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::Forbidden("platform admin required".into()))?;
    if !role.can_administer() {
        return Err(AeroError::Forbidden("platform admin required".into()).into());
    }
    let sort = req.sort.unwrap_or(100);
    let cat = repo(&s)
        .create_category(req.name.trim(), req.slug.trim(), sort)
        .await
        .map_err(AeroError::from)?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({ "category": cat })),
    ))
}

#[derive(Serialize)]
struct CategoryStreams {
    category: StreamCategory,
    streams: Vec<CategoryStream>,
}

/// Category browsing has an established wire format with RFC 3339 timestamps
/// and omitted optional location fields. Project viewer metadata explicitly so
/// the ingest credential never enters this response.
#[derive(Serialize)]
struct CategoryStream {
    id: Ulid,
    owner_id: ParticipantId,
    #[serde(skip_serializing_if = "Option::is_none")]
    room_id: Option<RoomId>,
    title: String,
    status: StreamStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    hls_path: Option<String>,
    protocol: StreamProtocol,
    #[serde(with = "time::serde::rfc3339::option")]
    started_at: Option<OffsetDateTime>,
    #[serde(with = "time::serde::rfc3339::option")]
    ended_at: Option<OffsetDateTime>,
    #[serde(with = "time::serde::rfc3339")]
    created_at: OffsetDateTime,
}

impl From<Stream> for CategoryStream {
    fn from(stream: Stream) -> Self {
        Self {
            id: stream.id,
            owner_id: stream.owner_id,
            room_id: stream.room_id,
            title: stream.title,
            status: stream.status,
            hls_path: stream.hls_path,
            protocol: stream.protocol,
            started_at: stream.started_at,
            ended_at: stream.ended_at,
            created_at: stream.created_at,
        }
    }
}

/// `GET /api/live/categories/:slug/streams` — viewer metadata for the live
/// streams filed under the category. `404` if the slug is unknown.
async fn category_streams(
    State(s): State<AppState>,
    _auth: AuthUser,
    Path(slug): Path<String>,
) -> ApiResult<Json<CategoryStreams>> {
    let cat = repo(&s)
        .category_by_slug(slug.trim())
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound(format!("category {slug}")))?;
    let ids = repo(&s)
        .streams_in_category(cat.id, CATEGORY_STREAM_LIMIT)
        .await
        .map_err(AeroError::from)?;
    let mut streams = Vec::with_capacity(ids.len());
    for raw in ids {
        if let Some(stream) = s
            .streams
            .get(Ulid(raw.as_u128()))
            .await
            .map_err(AeroError::from)?
        {
            streams.push(CategoryStream::from(stream));
        }
    }
    Ok(Json(CategoryStreams {
        category: cat,
        streams,
    }))
}

#[derive(Deserialize)]
struct AssignCategoryReq {
    /// Slug of the category to file the stream under.
    slug: String,
}

/// `POST /api/streams/:id/category` — owner files their stream under a category
/// (upserts: a stream has at most one category). `404` if the slug is unknown.
async fn assign_category(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
    Json(req): Json<AssignCategoryReq>,
) -> ApiResult<Json<serde_json::Value>> {
    let stream = require_owner(&s, &id_str, auth.participant_id).await?;
    let cat = repo(&s)
        .category_by_slug(req.slug.trim())
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound(format!("category {}", req.slug)))?;
    repo(&s)
        .assign(stream, cat.id)
        .await
        .map_err(AeroError::from)?;
    Ok(Json(
        serde_json::json!({ "assigned": true, "category": cat }),
    ))
}

/// `DELETE /api/streams/:id/category` — owner clears the stream's category
/// (idempotent).
async fn clear_category(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let stream = require_owner(&s, &id_str, auth.participant_id).await?;
    repo(&s)
        .clear_assignment(stream)
        .await
        .map_err(AeroError::from)?;
    Ok(Json(serde_json::json!({ "assigned": false })))
}

#[derive(Deserialize)]
struct AddTagReq {
    /// The tag to attach to the stream.
    tag: String,
}

/// Validate + normalize a tag: trimmed, non-empty, length-bounded, lowercased.
fn normalize_tag(raw: &str) -> AeroResult<String> {
    let tag = raw.trim().to_lowercase();
    if tag.is_empty() {
        return Err(AeroError::Invalid("tag must not be empty".into()));
    }
    if tag.len() > 64 {
        return Err(AeroError::Invalid("tag too long".into()));
    }
    Ok(tag)
}

/// `POST /api/streams/:id/tags` — owner adds a tag to their stream (idempotent).
async fn add_tag(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
    Json(req): Json<AddTagReq>,
) -> ApiResult<Json<serde_json::Value>> {
    let stream = require_owner(&s, &id_str, auth.participant_id).await?;
    let tag = normalize_tag(&req.tag)?;
    repo(&s)
        .add_tag(stream, &tag)
        .await
        .map_err(AeroError::from)?;
    let tags = repo(&s).tags_for(stream).await.map_err(AeroError::from)?;
    Ok(Json(serde_json::json!({ "tags": tags })))
}

/// `GET /api/streams/:id/tags` — list a stream's tags. No ownership check: tags
/// are public discovery metadata on a stream.
async fn list_tags(
    State(s): State<AppState>,
    _auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let stream = stream_uuid(parse_stream_id(&id_str)?);
    let tags = repo(&s).tags_for(stream).await.map_err(AeroError::from)?;
    Ok(Json(serde_json::json!({ "tags": tags })))
}

/// `DELETE /api/streams/:id/tags/:tag` — owner removes a tag. `404` if the tag
/// wasn't set on the stream.
async fn remove_tag(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((id_str, tag)): Path<(String, String)>,
) -> ApiResult<Json<serde_json::Value>> {
    let stream = require_owner(&s, &id_str, auth.participant_id).await?;
    let tag = normalize_tag(&tag)?;
    let removed = repo(&s)
        .remove_tag(stream, &tag)
        .await
        .map_err(AeroError::from)?;
    if !removed {
        return Err(AeroError::NotFound(format!("tag {tag}")).into());
    }
    Ok(Json(serde_json::json!({ "removed": true, "tag": tag })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aero_common::StreamCategoryId;

    #[test]
    fn category_browse_serializes_viewer_metadata_without_ingest_credentials() {
        let marker = "sentinel-ingest-credential";
        let category = StreamCategory {
            id: StreamCategoryId::new(),
            name: "Music".into(),
            slug: "music".into(),
            sort: 1,
        };
        let room = RoomId::new();
        let owner = ParticipantId::new();
        let stream = Stream {
            id: Ulid::new(),
            owner_id: owner,
            room_id: Some(room),
            title: "Concert".into(),
            stream_key: marker.to_owned(),
            status: StreamStatus::Live,
            hls_path: Some("/hls/concert/index.m3u8".into()),
            protocol: StreamProtocol::Whip,
            started_at: Some(OffsetDateTime::UNIX_EPOCH),
            ended_at: None,
            created_at: OffsetDateTime::UNIX_EPOCH,
        };
        let no_room = Stream {
            room_id: None,
            hls_path: None,
            ..stream.clone()
        };
        let response = CategoryStreams {
            category,
            streams: vec![stream.into(), no_room.into()],
        };
        let body = serde_json::to_string(&response).unwrap();
        assert!(!body.contains(marker));
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["category"]["slug"], "music");
        let streams = body["streams"].as_array().unwrap();
        assert_eq!(streams.len(), 2);
        assert!(streams.iter().all(|item| item.get("stream_key").is_none()));
        assert_eq!(streams[0]["title"], "Concert");
        assert_eq!(streams[0]["room_id"], room.to_string());
        assert_eq!(streams[0]["owner_id"], owner.to_string());
        assert_eq!(streams[0]["hls_path"], "/hls/concert/index.m3u8");
        assert_eq!(streams[0]["protocol"], "whip");
        assert_eq!(streams[0]["status"], "live");
        assert_eq!(streams[0]["started_at"], "1970-01-01T00:00:00Z");
        assert_eq!(streams[0]["created_at"], "1970-01-01T00:00:00Z");
        assert!(streams[0]["ended_at"].is_null());
        assert!(streams[1].get("room_id").is_none());
        assert!(streams[1].get("hls_path").is_none());
    }
}
