//! Credential-safe registration/management; dispatcher transport is unchanged.
use crate::{error::ApiResult, state::AppState};
use aero_auth::AuthUser;
use aero_common::{Block, Error as AeroError, RoomId, WebhookId};
use aero_storage::webhook::WebhookWriteError;
use aero_storage::{generate_secret, generate_token, hash_token, WebhookRepo};
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use std::{collections::HashSet, str::FromStr};

/// Secret-bearing and sensitive metadata responses are not reusable HTTP caches.
/// A page above the byte budget is rejected, never silently truncated.
pub(crate) fn protected_json(value: serde_json::Value) -> ApiResult<Response> {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if serde_json::to_vec(&value).map_err(AeroError::from)?.len() > 1024 * 1024 {
        return Ok((
            StatusCode::PAYLOAD_TOO_LARGE,
            headers,
            Json(serde_json::json!({"msg":"webhook page exceeds 1 MiB; reduce limit"})),
        )
            .into_response());
    }
    Ok((headers, Json(value)).into_response())
}

// ---------- Router ----------

/// Mount webhook ingress and room-scoped management routes.
pub fn routes() -> Router<AppState> {
    Router::new()
        // Inbound: the token in the path IS the credential (no AuthUser).
        .route("/hooks/in/:token", post(incoming_post))
        // Management (AuthUser + room access).
        .route("/api/rooms/:id/webhooks", get(list_webhooks))
        .route("/api/rooms/:id/webhooks/incoming", post(create_incoming))
        .route("/api/rooms/:id/webhooks/outgoing", post(create_outgoing))
        .route(
            "/api/webhooks/incoming/:id",
            axum::routing::delete(revoke_incoming),
        )
        .route(
            "/api/webhooks/outgoing/:id",
            axum::routing::delete(revoke_outgoing),
        )
}

fn repo(s: &AppState) -> WebhookRepo {
    WebhookRepo::new(s.participants.pool().clone())
}

fn parse_room(s: &str) -> Result<RoomId, AeroError> {
    RoomId::from_str(s).map_err(|e| AeroError::Invalid(format!("room id: {e}")))
}

fn parse_webhook(s: &str) -> Result<WebhookId, AeroError> {
    WebhookId::from_str(s).map_err(|e| AeroError::Invalid(format!("webhook id: {e}")))
}

pub(super) const MAX_OUTGOING_EVENT_FILTERS: usize = 32;
pub(super) const MAX_EVENT_KIND_CHARS: usize = 64;
pub(super) const MAX_WEBHOOK_LABEL_CHARS: usize = 64;
const WEBHOOK_EVENT_KINDS: &[&str] = &[
    "message",
    "edited",
    "recalled",
    "deleted",
    "reaction",
    "read",
    "typing",
    "notify",
    "pin",
    "membership",
    "poll",
    "canvas_op",
    "message_seen",
    "interaction",
    "call",
];

pub(super) fn normalize_webhook_label(raw: Option<&str>) -> Result<Option<String>, AeroError> {
    let Some(label) = raw.map(str::trim).filter(|label| !label.is_empty()) else {
        return Ok(None);
    };
    if label.chars().count() > MAX_WEBHOOK_LABEL_CHARS || label.chars().any(char::is_control) {
        return Err(AeroError::Invalid(format!(
            "label exceeds {MAX_WEBHOOK_LABEL_CHARS} chars or contains controls"
        )));
    }
    Ok(Some(label.to_owned()))
}

pub(super) fn normalize_outgoing_events(raw: Option<&[String]>) -> Result<Vec<String>, AeroError> {
    let events = raw.unwrap_or_default();
    if events.len() > MAX_OUTGOING_EVENT_FILTERS {
        return Err(AeroError::Invalid(format!(
            "too many webhook events (max {MAX_OUTGOING_EVENT_FILTERS})"
        )));
    }

    let mut seen = HashSet::with_capacity(events.len());
    let mut normalized = Vec::with_capacity(events.len());
    for event in events {
        if event.chars().count() > MAX_EVENT_KIND_CHARS {
            return Err(AeroError::Invalid(format!(
                "webhook event kind too long (max {MAX_EVENT_KIND_CHARS} chars)"
            )));
        }
        let event = event.trim().to_ascii_lowercase();
        if !WEBHOOK_EVENT_KINDS.contains(&event.as_str()) {
            return Err(AeroError::Invalid(format!(
                "unknown webhook event kind `{event}`"
            )));
        }
        if seen.insert(event.clone()) {
            normalized.push(event);
        }
    }
    Ok(normalized)
}

pub(super) fn map_webhook_write_error(
    error: WebhookWriteError,
    not_found: &'static str,
) -> AeroError {
    match error {
        WebhookWriteError::NotFound => AeroError::NotFound(not_found.into()),
        WebhookWriteError::FixedMembership => AeroError::Invalid(
            "incoming webhooks are not supported for direct or group-DM rooms".into(),
        ),
        WebhookWriteError::Forbidden => {
            AeroError::Forbidden("webhook authorization changed before commit".into())
        }
        WebhookWriteError::IdempotencyConflict => {
            AeroError::Conflict("webhook creation key input changed".into())
        }
        WebhookWriteError::Storage(error) => AeroError::from(error),
    }
}

// ---------- Pure body parsing (unit-tested) ----------

/// The accepted inbound body: either `{ "text": "..." }` (rendered as a single
/// text block) or `{ "blocks": [...] }` (Aero blocks verbatim). `text` wins if
/// both are present.
#[derive(Deserialize)]
pub(super) struct IncomingBody {
    #[serde(default)]
    pub(super) text: Option<String>,
    #[serde(default)]
    pub(super) blocks: Option<Vec<Block>>,
}

/// Turn an inbound body into the `Vec<Block>` to post. Pure + total so the
/// text-vs-blocks precedence and the empty-input rejection are unit-tested
/// without a DB.
///
/// # Errors
/// [`AeroError::Invalid`] when neither a non-empty `text` nor a non-empty
/// `blocks` is supplied (there's nothing to post).
pub(super) fn blocks_from_body(body: IncomingBody) -> Result<Vec<Block>, AeroError> {
    if let Some(text) = body
        .text
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        return Ok(vec![Block::text(text)]);
    }
    match body.blocks {
        Some(blocks) if !blocks.is_empty() => Ok(blocks),
        _ => Err(AeroError::Invalid(
            "webhook body needs non-empty `text` or `blocks`".into(),
        )),
    }
}

// ---------- Inbound handler ----------

/// `POST /hooks/in/:token` — inbound message webhook. No `AuthUser`: the token is
/// the credential. Resolves the hook by `sha256(token)`; an unknown or revoked
/// token is a `404`. On success the body is posted into the bound room as the
/// hook's bot and `202 Accepted` is returned.
async fn incoming_post(
    State(s): State<AppState>,
    Path(token): Path<String>,
    Json(body): Json<IncomingBody>,
) -> ApiResult<StatusCode> {
    let r = repo(&s);
    let hook = r
        .find_incoming_by_token_hash(&hash_token(&token))
        .await
        .map_err(AeroError::from)?
        // Unknown token: 404 (same as revoked below) so a probe learns nothing.
        .ok_or_else(|| AeroError::NotFound("webhook".into()))?;
    if hook.revoked {
        return Err(AeroError::NotFound("webhook".into()).into());
    }
    let blocks = blocks_from_body(body)?;
    // The hook's bot was added to the room at creation, so send_message's
    // membership check passes.
    s.im.send_message(hook.bot_id, hook.room_id, blocks, None, None)
        .await?;
    Ok(StatusCode::ACCEPTED)
}

// ---------- Management handlers ----------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateIncomingReq {
    client_create_id: Option<uuid::Uuid>,
    #[serde(default)]
    label: Option<String>,
    /// Optional display name for the hook's bot participant.
    #[serde(default)]
    bot_name: Option<String>,
}

/// `POST /api/rooms/:id/webhooks/incoming` — create an inbound webhook. Mints a
/// dedicated bot participant (`kind='bot'`), adds it to the room (so its posts
/// pass the membership check), generates a one-time token, and returns
/// `{ id, token, url }`. The token is shown ONCE — only its hash is stored.
async fn create_incoming(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
    Json(req): Json<CreateIncomingReq>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;

    // Dedicated bot participant for this hook (mirrors `routes::create_agent`).
    let bot_name = match req.bot_name.as_deref() {
        Some(name) => crate::routes::agents::validate_bot_name(name)?,
        None => "Webhook".to_owned(),
    };
    let label = normalize_webhook_label(req.label.as_deref())?;
    let token = generate_token();
    let created = repo(&s)
        .create_incoming_idempotent(
            room,
            &bot_name,
            &hash_token(&token),
            label.as_deref(),
            auth.participant_id,
            req.client_create_id,
        )
        .await
        .map_err(|error| map_webhook_write_error(error, "room"))?;
    let (created, first) = created;
    if first {
        s.room_member_cache.invalidate(&room);
    }

    let url = format!(
        "{}/hooks/in/{}",
        s.public_base_url.trim_end_matches('/'),
        token
    );
    protected_json(serde_json::json!({
        "id": created.webhook_id, "room_id": room, "replayed": !first,
        "token": first.then_some(token), "url": first.then_some(url), "bot_id": created.bot_id,
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateOutgoingReq {
    client_create_id: Option<uuid::Uuid>,
    url: String,
    #[serde(default)]
    events: Option<Vec<String>>,
    #[serde(default)]
    label: Option<String>,
}

/// Registration-time SSRF check shared with bot subscriptions. Transport repeats
/// it at connect time and pins every validated address.
pub(crate) async fn assert_webhook_url_safe(url: &str) -> Result<(), AeroError> {
    aero_storage::webhook::validate_webhook_url(url)
        .await
        .map_err(AeroError::Invalid)
}

/// Register an outbound room webhook and return its signing secret once.
async fn create_outgoing(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
    Json(req): Json<CreateOutgoingReq>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;

    let url = req.url.trim();
    if url.len() > 2048 || !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(AeroError::Invalid("url must be http(s)".into()).into());
    }
    let events = normalize_outgoing_events(req.events.as_deref())?;
    let label = normalize_webhook_label(req.label.as_deref())?;
    let r = repo(&s);
    if let Some(key) = req.client_create_id {
        if let Some(id) = r
            .existing_outgoing_creation(
                room,
                url,
                &events,
                label.as_deref(),
                auth.participant_id,
                key,
            )
            .await
            .map_err(|error| map_webhook_write_error(error, "room"))?
        {
            return protected_json(
                serde_json::json!({"id":id,"room_id":room,"secret":null,"replayed":true}),
            );
        }
    }
    // Only a NEW registration resolves DNS; the transport still resolves and
    // pins every delivery. No external HTTP call takes place in this handler.
    assert_webhook_url_safe(url).await?;
    let secret = generate_secret();
    let (id, first) = r
        .create_outgoing_idempotent(
            room,
            url,
            &secret,
            &events,
            label.as_deref(),
            auth.participant_id,
            req.client_create_id,
        )
        .await
        .map_err(|error| map_webhook_write_error(error, "room"))?;
    protected_json(
        serde_json::json!({"id": id, "room_id":room, "secret": first.then_some(secret), "replayed":!first}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HookPageQuery {
    incoming_before: Option<WebhookId>,
    outgoing_before: Option<WebhookId>,
    limit: Option<i64>,
}

/// Bounded direction-specific keysets, keeping the original arrays plus actual
/// room/workspace identity. Canonical access is rechecked inside the read tx.
async fn list_webhooks(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
    Query(q): Query<HookPageQuery>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    let limit = q.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(AeroError::Invalid("webhook limit must be 1..=100".into()).into());
    }
    let page = repo(&s)
        .list_page_authorized(
            room,
            auth.participant_id,
            q.incoming_before,
            q.outgoing_before,
            limit,
        )
        .await
        .map_err(|error| map_webhook_write_error(error, "room"))?;
    protected_json(serde_json::to_value(page).map_err(AeroError::from)?)
}

/// `DELETE /api/webhooks/incoming/:id` — revoke an inbound webhook (idempotent).
///
/// Storage resolves the GLOBAL webhook id, locks its workspace/room/actor edges,
/// and revalidates authorization in the same transaction as cleanup. Unknown
/// ids are `404`; actors outside the owning room are `403`.
async fn revoke_incoming(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<StatusCode> {
    let id = parse_webhook(&id_str)?;
    let (room, _bot) = repo(&s)
        .revoke_incoming_and_cleanup(id, auth.participant_id)
        .await
        .map_err(|error| map_webhook_write_error(error, "webhook"))?;
    s.room_member_cache.invalidate(&room);
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/webhooks/outgoing/:id` — revoke an outbound webhook (idempotent).
///
/// Same atomic authorization as [`revoke_incoming`]: the global id is resolved
/// and tenant-contained under locks in the storage transaction.
async fn revoke_outgoing(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<StatusCode> {
    let id = parse_webhook(&id_str)?;
    repo(&s)
        .revoke_outgoing(id, auth.participant_id)
        .await
        .map_err(|error| map_webhook_write_error(error, "webhook"))?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn registration_inputs_reject_misspelled_keys_and_support_recalled_events() {
        assert!(serde_json::from_value::<CreateIncomingReq>(
            serde_json::json!({"client_createid":uuid::Uuid::new_v4()})
        )
        .is_err());
        assert!(serde_json::from_value::<CreateOutgoingReq>(
            serde_json::json!({"url":"https://example.test", "event":["message"]})
        )
        .is_err());
        assert!(serde_json::from_value::<HookPageQuery>(
            serde_json::json!({"incoming_before":"bad"})
        )
        .is_err());
        assert!(normalize_webhook_label(Some("a\nb")).is_err());
        assert_eq!(
            normalize_outgoing_events(Some(&["recalled".into()])).unwrap(),
            ["recalled"]
        );
        assert_eq!(
            map_webhook_write_error(WebhookWriteError::IdempotencyConflict, "room").status_code(),
            409
        );
    }
    #[test]
    fn credential_and_metadata_responses_are_private_and_byte_bounded() {
        let response = protected_json(serde_json::json!({"token":"test"})).unwrap();
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        assert_eq!(
            protected_json(serde_json::json!({"value":"x".repeat(1024 * 1024)}))
                .unwrap()
                .status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }
}
