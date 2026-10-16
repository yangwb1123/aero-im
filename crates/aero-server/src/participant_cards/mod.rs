//! Minimal identity details for the current Web. Authenticated directory-public
//! metadata like the existing participant/profile endpoints, not a tenant roster.
use aero_auth::AuthUser;
use aero_common::{Error as AeroError, ParticipantId};
use aero_storage::participant_card::{ParticipantCard, ParticipantCardRepo};
use axum::{
    extract::{Path, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::str::FromStr;

use crate::{error::ApiResult, state::AppState};

const MAX_CARD_BYTES: usize = 8192;

pub fn routes() -> Router<AppState> {
    Router::new().route("/api/participants/:id/card", get(get_card))
}

async fn get_card(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let target = ParticipantId::from_str(&id)
        .map_err(|error| AeroError::Invalid(format!("participant id: {error}")))?;
    let card = ParticipantCardRepo::new(s.pg.clone())
        .get_authorized(auth.participant_id, target)
        .await?;
    card_response(&card)
}

fn card_response(card: &ParticipantCard) -> ApiResult<Response> {
    let bytes = serde_json::to_vec(card).map_err(AeroError::from)?;
    let (status, bytes) = if bytes.len() > MAX_CARD_BYTES {
        (
            StatusCode::PAYLOAD_TOO_LARGE,
            br#"{"msg":"participant card exceeds 8 KiB"}"#.to_vec(),
        )
    } else {
        (StatusCode::OK, bytes)
    };
    Ok((
        status,
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "private, no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn card_response_is_private_and_rejects_oversized_evidence() {
        let mut card = ParticipantCard {
            participant_id: ParticipantId::new(),
            display_name: "Member".into(),
            kind: "human".into(),
            title: None,
            pronouns: None,
            timezone: None,
            phone: None,
            status_text: None,
            status_emoji: None,
            status_expires_at: None,
            updated_at: None,
        };
        let response = card_response(&card).unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        card.phone = Some("x".repeat(MAX_CARD_BYTES));
        assert_eq!(
            card_response(&card).unwrap().status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }
}
