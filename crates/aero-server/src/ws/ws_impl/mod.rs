//! WebSocket endpoint and protocol.
//!
//! Wire format is JSON; all frames are tagged with `type`. See the design spec
//! for the full message set. Non-browser clients should use an Authorization
//! bearer; browser clients retain the `?token=...` compatibility fallback
//! because the WebSocket constructor cannot set custom headers.
//!
//! ## Reconnect backfill protocol (ROADMAP 方向五)
//!
//! Current Web opts into `/ws?...&cursors=1&cursor_scope=cache`: verified
//! claims select the login session; bounded credential negotiation then selects
//! an independent volatile cache floor before any replay. Session-only clients
//! retain `cursor_scope=session` and its separate projection. Omitting the scope retains legacy participant/room floors; no floor
//! is copied between these namespaces. Effective rooms resume in full forward
//! pages, or receive the newest bounded seed when cursorless (older history
//! remains available through REST `before`). After `delivery_ready`, a client
//! may persist/send `delivery_ack`. Session mode requires this socket's barrier;
//! session/cache barriers also bind the original eligibility incarnation. This
//! is not hardware device authentication, persistent bodies or a mutation log.
//! A later `join_room` replays a newly accessible room behind the same live
//! queue gate and emits `delivery_room_ready` (capability `delivery_room_ready_v1`).
//! That scoped barrier adds only that room; it never replaces the initial set.
//!
//! Legacy clients can reconnect with `since=<message_id>` and replay each room
//! forward from that global id, oldest-first and capped per room. When both are
//! present, cursor mode wins and `since` remains a rolling-downgrade fallback
//! for an older server. Malformed cursors and replay failures never reject the
//! WebSocket upgrade.
use crate::hub::WsSender;
use crate::state::AppState;
use aero_auth::{Claims, TokenKind};
use aero_common::{
    metrics::{self, names},
    Error as AeroError,
};
use aero_common::{
    Block, CallEvent, CallId, CallKind, CallMode, CallSession, CanvasId, MembershipOp, MessageId,
    NotificationKind, ParticipantId, PinOp, PollId, PollOp, ReactionOp, RoomId, SessionId,
    SfuPublisherDescription, SfuSubscription, StreamEvent,
};
use axum::{
    extract::{
        rejection::QueryRejection,
        ws::{CloseFrame, Message, WebSocketUpgrade},
        ConnectInfo, Query, State,
    },
    http::HeaderMap,
    response::IntoResponse,
};
use credentials::{select_access_token, RedactedAccessToken};
use serde::{Deserialize, Serialize};
use std::{fmt, sync::Arc};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, instrument, warn};
use ulid::Ulid;

#[derive(Deserialize)]
pub struct WsParams {
    /// Legacy browser fallback. This is deliberately a redacting newtype rather
    /// than `String`, so query bearer material cannot leak through `Debug`.
    #[serde(default)]
    token: Option<RedactedAccessToken>,
    /// Optional reconnect cursor: the id of the last message the client already
    /// has. On connect the server backfills everything created after it across
    /// the participant's rooms before live events resume. See the module docs.
    #[serde(default)]
    since: Option<String>,
    /// When true, the reconnect backfill sends a room-level summary
    /// (participant count, message count, last-snippet) instead of every
    /// individual message. The client can request full details per room.
    /// Defaults to false (full per-message replay).
    #[serde(default)]
    summarize: Option<bool>,
    /// Opt-in per-room delivery-cursor backfill (ROADMAP 方向三·A). When truthy
    /// (`1`/`true`/`yes`), the server resumes each
    /// room from the selected persisted DELIVERY cursor (participant-shared
    /// unless `cursor_scope=session`) rather than a single global cursor.
    /// Cursor mode wins when both parameters
    /// are present, allowing a modern browser to keep `since` as a rolling-
    /// downgrade fallback for legacy servers. A free-form string (not
    /// `Option<bool>`) lets clients send `1` without 400-ing the upgrade.
    #[serde(default)]
    cursors: Option<String>,
    /// Opt-in login-session floors. The id is taken only from verified claims;
    /// absent retains the legacy participant/room protocol for older clients.
    #[serde(default)]
    cursor_scope: Option<delivery::CursorScopeParam>,
}

// Browser clients still present their access token in the WebSocket query
// string. Keep a redacted Debug implementation as defence in depth: even if
// this value is accidentally attached to a future trace/event, the bearer
// credential can never be formatted into logs.
impl fmt::Debug for WsParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WsParams")
            .field("token", &"[REDACTED]")
            .field("since", &self.since)
            .field("summarize", &self.summarize)
            .field("cursors", &self.cursors)
            .field("cursor_scope", &self.cursor_scope)
            .finish()
    }
}
mod wire;
pub(crate) use wire::{ClientFrame, DeliveryRoomBarrier, ServerFrame};

const WS_CAPABILITIES: &[&str] = &[
    "message_ack_v1",
    "delivery_cursor_v2",
    "delivery_room_ready_v1",
    "delivery_session_cursor_v1",
    "delivery_cache_cursor_v1",
    "call_sfu_v1",
    "call_sfu_v2",
];
const SESSION_RECHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(15);
const SERVER_SHUTDOWN_CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(1);

fn server_shutdown_close_frame() -> Message {
    Message::Close(Some(CloseFrame {
        code: 1001,
        reason: std::borrow::Cow::Borrowed("server shutdown"),
    }))
}

pub(crate) fn access_participant(claims: &Claims) -> aero_common::Result<ParticipantId> {
    if claims.kind != TokenKind::Access {
        return Err(aero_common::Error::Unauthorized(
            "websocket requires an access token".into(),
        ));
    }
    if claims.session_id()?.is_none() {
        return Err(aero_common::Error::Unauthorized(
            "websocket access token is missing a session id".into(),
        ));
    }
    claims.participant_id()
}

fn invalid_ws_query_response() -> axum::response::Response {
    (
        axum::http::StatusCode::BAD_REQUEST,
        "invalid websocket query",
    )
        .into_response()
}

// `p` may contain the query bearer, while `headers` may contain Authorization,
// OIDC flow cookies, or proxy credentials. Do not let the generated span capture
// any handler argument.
#[instrument(name = "ws_handshake", skip_all)]
pub async fn handler(
    ws: WebSocketUpgrade,
    query: Result<Query<WsParams>, QueryRejection>,
    State(state): State<AppState>,
    connect_info: Option<ConnectInfo<std::net::SocketAddr>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    // Capture Query's rejection so its detailed serde error (which is allowed to
    // contain request data) is never rendered or logged by Axum.
    let Ok(Query(p)) = query else {
        return invalid_ws_query_response();
    };
    let access_token = match select_access_token(&headers, p.token) {
        Ok(token) => token,
        Err(error) => {
            warn!(reason = %error, "ws credential rejected");
            return (
                axum::http::StatusCode::UNAUTHORIZED,
                "invalid websocket credential",
            )
                .into_response();
        }
    };
    let Ok(claims) = state.auth.verify_access(access_token.expose()).await else {
        warn!("ws auth failed");
        return (axum::http::StatusCode::UNAUTHORIZED, "invalid token").into_response();
    };
    let pid: ParticipantId = match access_participant(&claims) {
        Ok(p) => p,
        Err(e) => {
            warn!(error = %e, "ws access-token check failed");
            return (axum::http::StatusCode::UNAUTHORIZED, "invalid access token").into_response();
        }
    };
    // `/ws` is global and bus fan-out can deliver events before a client sends a
    // room-scoped frame. Enforce the intersection of every restricted workspace
    // membership at the handshake, rather than relying on URL parsing or a later
    // `join_room` guard that would be too late to prevent passive data leakage.
    let client_ip = crate::rate_limit::client_ip(&headers, connect_info.map(|info| info.0));
    if let Err(error) =
        crate::ip_allowlist::assert_participant_network_access(&state, pid, client_ip).await
    {
        warn!(%pid, %client_ip, %error, "ws authorized-network check failed");
        return (
            axum::http::StatusCode::FORBIDDEN,
            "client IP is not authorized for this account's workspaces",
        )
            .into_response();
    }
    let session_id = match claims.session_id() {
        Ok(session_id) => session_id,
        Err(e) => {
            warn!(error = %e, "ws session-id check failed");
            return (axum::http::StatusCode::UNAUTHORIZED, "invalid access token").into_response();
        }
    };
    let access_exp = claims.exp;
    // Best-effort reconnect cursor: a garbage value is simply ignored (no
    // backfill) rather than rejecting the upgrade. See module-level protocol docs.
    let since = parse_resume_cursor(p.since.as_deref());
    let summarize = p.summarize.unwrap_or(false);
    let use_cursors = matches!(
        p.cursors.as_deref().map(str::trim),
        Some("1" | "true" | "yes" | "on")
    );
    let cursor_mode = if p.cursor_scope.is_some() {
        if !use_cursors {
            return invalid_ws_query_response();
        }
        match delivery::DeliveryScope::authenticated(pid, session_id, access_exp) {
            Ok(delivery::DeliveryScope::Session(session)) => Some(match p.cursor_scope {
                Some(delivery::CursorScopeParam::Cache) => {
                    delivery::DeliveryScope::CachePending(session)
                }
                _ => delivery::DeliveryScope::Session(session),
            }),
            Ok(_) => return invalid_ws_query_response(),
            Err(_) => {
                return (axum::http::StatusCode::UNAUTHORIZED, "invalid access token")
                    .into_response()
            }
        }
    } else {
        use_cursors.then_some(delivery::DeliveryScope::Participant)
    };
    ws.on_upgrade(move |socket| {
        run_socket(
            socket,
            state,
            pid,
            session_id,
            access_exp,
            since,
            summarize,
            cursor_mode,
        )
    })
}
/// Pick the authoritative cluster-wide count from the Redis result, falling back
/// to the process-local Hub value when Redis is unavailable so the reported
/// number is never worse than today's single-node behaviour.
///
/// This is the injectable seam for the ROADMAP 方向二 "Redis-global count"
/// requirement: the Watch/Unwatch and roster paths call Redis and feed the
/// result here, so the *direction* (prefer Redis) and the *fallback* (use local
/// on error) are unit-testable without a live Redis.
#[must_use]
pub(crate) fn authoritative_count(redis: anyhow::Result<u64>, local_fallback: u32) -> u32 {
    // `map_or` consumes the result by value (Ok ⇒ Redis count, saturating into
    // u32; Err ⇒ the process-local fallback).
    redis.map_or(local_fallback, |n| u32::try_from(n).unwrap_or(u32::MAX))
}
/// Cluster-wide viewer count for a stream: Redis global `count`, falling back to
/// the local Hub count if Redis errs.
async fn stream_viewer_count(state: &AppState, stream_id: Ulid) -> u32 {
    let local = state.hub.stream_viewer_count(stream_id);
    authoritative_count(state.stream_viewers.count(stream_id).await, local)
}
/// The set of call peers a freshly-joined participant must connect to, sourced
/// from the cluster-wide Redis roster (so peers on other nodes are included),
/// with `joiner` removed. On any Redis error, returns `local_fallback` (the
/// Hub's already-present set) so a single-node call still works.
async fn call_peers_excluding(
    state: &AppState,
    call_id: CallId,
    joiner: ParticipantId,
    local_fallback: Vec<ParticipantId>,
) -> Vec<ParticipantId> {
    match state.call_roster.roster(call_id).await {
        Ok(members) => members.into_iter().filter(|p| *p != joiner).collect(),
        Err(e) => {
            warn!(error = ?e, %call_id, "redis call-roster read failed; using local roster");
            local_fallback
        }
    }
}
/// Loose BCP-47 comparison on the primary subtag, so `en` and `en-US` are the
/// same language and the server skips a no-op translation.
pub(crate) fn same_lang(a: &str, b: &str) -> bool {
    let primary = |s: &str| s.split(['-', '_']).next().unwrap_or(s).to_ascii_lowercase();
    primary(a) == primary(b)
}

/// Resolve and authorize an existing call using the persisted room before a WS
/// handler mutates any call/SFU/roster state. Errors are returned as ordinary
/// protocol frames so a rejected call claim does not tear down the socket.
async fn active_call_for_frame(
    state: &AppState,
    participant: ParticipantId,
    call_id: CallId,
    claimed_room: RoomId,
    required_mode: Option<CallMode>,
    tx: &mpsc::Sender<Message>,
) -> Option<CallSession> {
    match state
        .im
        .assert_active_call_access(participant, call_id, claimed_room, required_mode)
        .await
    {
        Ok(call) => Some(call),
        Err(error) => {
            let _ = tx.try_send(Message::Text(
                serde_json::to_string(&ServerFrame::Error {
                    code: error.code(),
                    msg: error.to_string(),
                })
                .unwrap_or_default(),
            ));
            None
        }
    }
}

/// Resolve the canonical active SFU call for a new joiner. Unlike
/// `active_call_for_frame`, this intentionally checks room access but not call
/// participation: successful orchestration creates that active participant leg
/// before any subsequent call mutation is relayed.
async fn joinable_call_for_frame(
    state: &AppState,
    participant: ParticipantId,
    call_id: CallId,
    claimed_room: RoomId,
    tx: &mpsc::Sender<Message>,
) -> Option<CallSession> {
    match state
        .im
        .assert_joinable_call_access(participant, call_id, claimed_room, CallMode::Sfu)
        .await
    {
        Ok(call) => Some(call),
        Err(error) => {
            let _ = tx.try_send(Message::Text(
                serde_json::to_string(&ServerFrame::Error {
                    code: error.code(),
                    msg: error.to_string(),
                })
                .unwrap_or_default(),
            ));
            None
        }
    }
}

/// Process spontaneous SFU media-session exits under the server's tracked
/// shutdown lifecycle. Public for the binary boot assembler; protocol details
/// remain in the private SFU WS module.
pub async fn run_sfu_lifecycle_events(
    state: AppState,
    events: mpsc::UnboundedReceiver<crate::sfu_media::SfuSessionEnded>,
    cancel: CancellationToken,
) {
    sfu::run_lifecycle_events(state, events, cancel).await;
}

mod ai_usage;
mod backfill;
mod bus;
mod credentials;
mod delivery;
mod frame;
#[cfg(test)]
#[path = "tests.rs"]
mod send_markdown_tests;
mod sfu;
mod socket;
#[cfg(test)]
#[path = "ws_params_security_tests.rs"]
mod ws_params_security_tests;

// `run_bus_listener` / `run_live_bus_listener` moved to `bus`; re-exported
// here so `crate::ws::ws_impl::run_bus_listener` (the boot path) still resolves.
#[cfg(test)]
pub(crate) use backfill::{
    backfill_room_ids, cursor_backfill_plan, initial_backfill_page, BACKFILL_PER_ROOM_LIMIT,
    INITIAL_BACKFILL_PER_ROOM_LIMIT,
};
pub(crate) use backfill::{parse_resume_cursor, truncation_cursor};
pub use bus::{run_bus_listener, run_live_bus_listener};
pub(crate) use frame::send_blocks_frame;
use socket::run_socket;
