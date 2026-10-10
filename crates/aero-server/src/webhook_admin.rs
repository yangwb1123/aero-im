//! Workspace-admin delivery summaries, DLQ and fenced manual requeue.
//! Resolve the real hook/room/workspace and recheck current effective authority
//! in storage. Membership absence is opaque 404; insufficient effective role 403.
//! Immutable body/headers and worker claim tokens never enter the UI projection.
use crate::{error::ApiResult, state::AppState, webhooks::protected_json};
use aero_auth::AuthUser;
use aero_common::{Error as AeroError, WebhookDeliveryId, WebhookId};
use aero_storage::WebhookDeliveryRepo;
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::Response,
    routing::{get, post},
    Router,
};
use serde::Deserialize;
use std::str::FromStr;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/webhooks/:id/deliveries", get(list_deliveries))
        .route("/api/webhooks/:id/deliveries/dead", get(list_dead))
        .route("/api/webhook-deliveries/:id/requeue", post(requeue))
}
fn parse_webhook(s: &str) -> Result<WebhookId, AeroError> {
    WebhookId::from_str(s.trim())
        .map_err(|error| AeroError::Invalid(format!("webhook id: {error}")))
}
fn parse_delivery(s: &str) -> Result<WebhookDeliveryId, AeroError> {
    WebhookDeliveryId::from_str(s.trim())
        .map_err(|error| AeroError::Invalid(format!("delivery id: {error}")))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LimitQuery {
    limit: Option<i64>,
    before: Option<WebhookDeliveryId>,
}
impl LimitQuery {
    fn limit(&self) -> Result<i64, AeroError> {
        let limit = self.limit.unwrap_or(200);
        if !(1..=200).contains(&limit) {
            return Err(AeroError::Invalid("delivery limit must be 1..=200".into()));
        }
        Ok(limit)
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequeueQuery {
    client_requeue_id: Option<uuid::Uuid>,
}

async fn list_deliveries(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<LimitQuery>,
) -> ApiResult<Response> {
    let webhook = parse_webhook(&id)?;
    let rows = WebhookDeliveryRepo::new(s.pg.clone())
        .list_page_authorized(webhook, auth.participant_id, q.before, false, q.limit()?)
        .await?;
    protected_json(serde_json::json!({"deliveries":rows}))
}
async fn list_dead(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<LimitQuery>,
) -> ApiResult<Response> {
    let webhook = parse_webhook(&id)?;
    let rows = WebhookDeliveryRepo::new(s.pg.clone())
        .list_page_authorized(webhook, auth.participant_id, q.before, true, q.limit()?)
        .await?;
    protected_json(serde_json::json!({"dead":rows}))
}
/// New callers fix a UUID before the request; replay never requeues another
/// generation even if the worker already failed/dead-lettered the first retry.
/// Current authority and active-hook fences apply BEFORE consulting the receipt.
/// Legacy callers may omit the key and keep the original dead-only transition.
async fn requeue(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<RequeueQuery>,
) -> ApiResult<StatusCode> {
    let delivery = parse_delivery(&id)?;
    WebhookDeliveryRepo::new(s.pg.clone())
        .requeue_idempotent(delivery, auth.participant_id, q.client_requeue_id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pagination_and_requeue_reject_unknown_keys_and_invalid_identifiers() {
        assert!(serde_json::from_value::<LimitQuery>(serde_json::json!({"before":"bad"})).is_err());
        assert!(serde_json::from_value::<RequeueQuery>(
            serde_json::json!({"client_requeue_id":"bad"})
        )
        .is_err());
        assert!(serde_json::from_value::<RequeueQuery>(
            serde_json::json!({"client_requue_id":uuid::Uuid::new_v4()})
        )
        .is_err());
        assert!(LimitQuery {
            limit: Some(201),
            before: None
        }
        .limit()
        .is_err());
        assert_eq!(
            LimitQuery {
                limit: None,
                before: None
            }
            .limit()
            .unwrap(),
            200
        );
    }
}
