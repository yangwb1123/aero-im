//! Bounded, private read of specific messages cached by the client.

use std::io::{self, Write};

use aero_auth::AuthUser;
use aero_common::{Error as AeroError, Message, MessageId, RoomId};
use aero_storage::message::MAX_REVALIDATE_MESSAGE_IDS;
use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde::{Deserialize, Serialize};

use crate::{error::ApiResult, routes::helpers::parse_room_id, state::AppState};

const MAX_REQUEST_BYTES: usize = 4 * 1024;
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

pub(super) fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/rooms/:id/messages/revalidate",
        post(revalidate).layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES)),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RevalidationRequest {
    ids: Vec<String>,
}

impl RevalidationRequest {
    fn parse(self) -> Result<Vec<MessageId>, AeroError> {
        if !(1..=MAX_REVALIDATE_MESSAGE_IDS).contains(&self.ids.len()) {
            return Err(AeroError::Invalid(format!(
                "provide 1–{MAX_REVALIDATE_MESSAGE_IDS} distinct message IDs"
            )));
        }
        self.ids
            .into_iter()
            .map(|raw| {
                raw.parse::<MessageId>()
                    .ok()
                    .filter(|id| id.to_string() == raw)
                    .ok_or_else(|| AeroError::Invalid("invalid canonical message ID".into()))
            })
            .collect()
    }
}

#[derive(Serialize)]
struct RevalidatedMessages {
    room_id: RoomId,
    messages: Vec<Message>,
}

async fn revalidate(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(raw_room): Path<String>,
    body: Result<Json<RevalidationRequest>, JsonRejection>,
) -> ApiResult<Response> {
    let room = parse_room_id(&raw_room)?;
    let request = match body {
        Ok(Json(request)) => request,
        Err(error) if error.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            return Ok(json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                br#"{"msg":"message revalidation request exceeds 4 KiB"}"#.to_vec(),
            ));
        }
        Err(_) => {
            return Err(AeroError::Invalid("invalid message revalidation body".into()).into())
        }
    };
    let ids = request.parse()?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    crate::ws_rate::check_ws_rate_room(&s, room).await?;
    let messages = s
        .messages
        .revalidate_visible(auth.participant_id, room, &ids)
        .await?;
    bounded_response(&RevalidatedMessages {
        room_id: room,
        messages,
    })
}

#[derive(Default)]
struct ResponseBuffer(Vec<u8>);

impl Write for ResponseBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let len = bytes.len().min(MAX_RESPONSE_BYTES - self.0.len());
        self.0.extend_from_slice(&bytes[..len]);
        Ok(len)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn bounded_response(body: &RevalidatedMessages) -> ApiResult<Response> {
    let mut buffer = ResponseBuffer::default();
    match serde_json::to_writer(&mut buffer, body) {
        Ok(()) => Ok(json_response(StatusCode::OK, buffer.0)),
        Err(error) if error.io_error_kind() == Some(io::ErrorKind::WriteZero) => Ok(json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            br#"{"msg":"message revalidation response exceeds 8 MiB"}"#.to_vec(),
        )),
        Err(error) => Err(AeroError::from(error).into()),
    }
}

fn json_response(status: StatusCode, bytes: Vec<u8>) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        bytes,
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use aero_common::ParticipantId;

    #[test]
    fn request_requires_canonical_ids_and_bounded_cardinality() {
        let raw = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
        assert_eq!(
            RevalidationRequest {
                ids: vec![raw.into()]
            }
            .parse()
            .unwrap(),
            vec![raw.parse().unwrap()]
        );
        for ids in [
            vec![],
            vec![raw.into(); MAX_REVALIDATE_MESSAGE_IDS + 1],
            vec![raw.to_lowercase()],
            vec![format!(" {raw}")],
        ] {
            assert!(RevalidationRequest { ids }.parse().is_err());
        }
        assert!(serde_json::from_value::<RevalidationRequest>(
            serde_json::json!({"ids": [raw], "room_id": raw})
        )
        .is_err());
    }

    #[tokio::test]
    async fn response_is_private_and_does_not_return_partial_oversize_payloads() {
        let room_id = RoomId::new();
        let mut body = RevalidatedMessages {
            room_id,
            messages: vec![],
        };
        let response = bounded_response(&body).unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        let bytes = axum::body::to_bytes(response.into_body(), MAX_RESPONSE_BYTES)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            serde_json::json!({"room_id": room_id, "messages": []})
        );

        body.messages.push(Message {
            id: MessageId::new(),
            room_id,
            sender_id: ParticipantId::new(),
            blocks: Vec::new(),
            reply_to: None,
            metadata: serde_json::Value::String("a".repeat(MAX_RESPONSE_BYTES)),
            created_at: time::OffsetDateTime::UNIX_EPOCH,
            edited_at: None,
            deleted_at: None,
            recalled_at: None,
            recalled_by: None,
            expires_at: None,
            version: 1,
        });
        let response = bounded_response(&body).unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            serde_json::json!({"msg": "message revalidation response exceeds 8 MiB"})
        );
    }
}
