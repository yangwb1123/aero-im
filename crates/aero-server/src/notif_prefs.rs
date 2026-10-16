//! Notification-preferences HTTP surface: per-channel mute + per-user
//! Do-Not-Disturb (DND).
//!
//! These preferences are consulted by `ImService::dispatch_notifications` (the
//! suppression seam) before a mention/reply notification is persisted or pushed,
//! so a muted room or an active DND window silences the recipient. Thin handlers
//! over [`NotificationPrefsRepo`](aero_storage::NotificationPrefsRepo); mounted
//! via [`routes`] and `.merge`d into the gateway router, mirroring
//! [`crate::collab`].

use std::str::FromStr;

use aero_auth::AuthUser;
use aero_common::{Error as AeroError, RoomId};
use aero_storage::NotificationPrefsRepo;
use axum::{
    extract::{Path, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;

use crate::error::ApiResult;
use crate::state::AppState;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/rooms/:id/mute", post(mute_room).delete(unmute_room))
        .route(
            "/api/rooms/:id/notification-level",
            axum::routing::put(set_notification_level).get(get_notification_level),
        )
        .route("/api/notifications/prefs", get(get_prefs))
        .route(
            "/api/notifications/prefs/dnd",
            get(get_account_prefs).put(set_dnd),
        )
}

/// The three permitted per-room notification levels (the DB CHECK enforces the
/// same set). Validated at the edge so a bad value is a clean `400` rather than a
/// constraint violation surfaced as a `500`.
const NOTIFICATION_LEVELS: [&str; 3] = ["all", "mentions", "none"];
#[cfg(test)]
mod tests;

fn repo(s: &AppState) -> NotificationPrefsRepo {
    NotificationPrefsRepo::new(s.pg.clone())
}

pub(crate) fn preference_json(value: serde_json::Value) -> Response {
    (
        [
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        Json(value),
    )
        .into_response()
}

fn parse_room(s: &str) -> Result<RoomId, AeroError> {
    RoomId::from_str(s).map_err(|e| AeroError::Invalid(format!("room id: {e}")))
}

/// `POST /api/rooms/:id/mute` — silence mention/reply notifications from a room
/// the caller belongs to. Idempotent.
async fn mute_room(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    repo(&s).mute_authorized(auth.participant_id, room).await?;
    Ok(preference_json(
        serde_json::json!({ "participant_id": auth.participant_id, "room_id": room, "muted": true }),
    ))
}

/// `DELETE /api/rooms/:id/mute` — un-silence a room.
async fn unmute_room(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    let removed = repo(&s)
        .unmute_authorized(auth.participant_id, room)
        .await?;
    Ok(preference_json(
        serde_json::json!({ "participant_id": auth.participant_id, "room_id": room, "muted": false, "removed": removed }),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LevelReq {
    /// One of `all` / `mentions` / `none`.
    level: String,
}

/// `PUT /api/rooms/:id/notification-level` — set the caller's per-room
/// notification level (`all` | `mentions` | `none`) for a room they belong to.
/// `all` preserves existing candidates, `mentions` preserves mention-class
/// candidates, `none` drops them. It does not widen fan-out to every message.
/// Room-access gated like [`mute_room`]. An unrecognized level is a `400`.
async fn set_notification_level(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
    Json(req): Json<LevelReq>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    let level = req.level.trim().to_ascii_lowercase();
    if !NOTIFICATION_LEVELS.contains(&level.as_str()) {
        return Err(AeroError::Invalid("level must be one of: all, mentions, none".into()).into());
    }
    s.im.assert_room_access(auth.participant_id, room).await?;
    repo(&s)
        .set_level_authorized(auth.participant_id, room, &level)
        .await?;
    Ok(preference_json(
        serde_json::json!({ "participant_id": auth.participant_id, "room_id": room, "level": level }),
    ))
}

/// `GET /api/rooms/:id/notification-level` — the caller's effective per-room
/// notification level for a room they belong to. Returns the explicit level if
/// set, else the mute-derived default (`none` when the room is muted, else
/// `all`). Room-access gated like [`mute_room`].
async fn get_notification_level(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    let r = repo(&s);
    let (explicit, muted) = r
        .room_preference_authorized(auth.participant_id, room)
        .await?;
    // This is the configured level, not a guarantee of delivery. Independent
    // room/workspace/thread mute and DND/snooze may still suppress it.
    let effective = match explicit.as_deref() {
        Some(l) => l.to_owned(),
        None if muted => "none".to_owned(),
        None => "all".to_owned(),
    };
    Ok(preference_json(serde_json::json!({
        "participant_id": auth.participant_id, "room_id": room,
        "level": effective, "explicit": explicit, "muted": muted,
    })))
}

/// Constant-size, caller-private daily DND + absolute snooze snapshot. The
/// current UI deliberately does not fetch the legacy full muted-room inventory.
async fn get_account_prefs(State(s): State<AppState>, auth: AuthUser) -> ApiResult<Response> {
    let prefs = repo(&s)
        .account_preferences_authorized(auth.participant_id)
        .await?;
    Ok(preference_json(serde_json::json!({
        "participant_id": auth.participant_id,
        "dnd": prefs.dnd.map(|(start,end)| serde_json::json!({"start_minute":start,"end_minute":end})),
        "snooze_until": prefs.snooze_until.map(|until| until.format(&time::format_description::well_known::Rfc3339)).transpose().map_err(|error| AeroError::Invalid(error.to_string()))?,
    })))
}

/// `GET /api/notifications/prefs` — the caller's muted rooms + DND window.
async fn get_prefs(
    State(s): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<serde_json::Value>> {
    let r = repo(&s);
    let muted = r.muted_rooms_accessible(auth.participant_id).await?;
    let dnd = r.get_dnd(auth.participant_id).await?;
    Ok(Json(serde_json::json!({
        "muted_rooms": muted,
        "dnd": dnd.map(|(start, end)| serde_json::json!({
            "start_minute": start,
            "end_minute": end,
        })),
    })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DndReq {
    /// Start 0..1439; end 0..1440, where 1440 denotes 24:00 UTC.
    /// Both null/absent clears only recurring DND.
    #[serde(default)]
    start_minute: Option<i32>,
    #[serde(default)]
    end_minute: Option<i32>,
}

/// `PUT /api/notifications/prefs/dnd` — set or clear the caller's daily DND
/// window (minutes-of-day, UTC). Both bounds required to arm; omit/null to clear.
/// A window where start > end is treated as overnight (wraps past midnight).
async fn set_dnd(
    State(s): State<AppState>,
    auth: AuthUser,
    Json(req): Json<DndReq>,
) -> ApiResult<Response> {
    repo(&s)
        .set_dnd_authorized(auth.participant_id, req.start_minute, req.end_minute)
        .await?;
    Ok(preference_json(serde_json::json!({
        "participant_id": auth.participant_id,
        "dnd": req.start_minute.zip(req.end_minute).map(|(start, end)| serde_json::json!({
            "start_minute": start, "end_minute": end,
        })),
    })))
}
