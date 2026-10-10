//! Admin audit reads/export: one filter/cursor contract and current DB authority.
use super::{authorize_view_audit, caller_role, parse_participant_id, parse_workspace_id};
use crate::{error::ApiResult, state::AppState};
use aero_auth::AuthUser;
use aero_common::{AuditId, Error as AeroError, Result as AeroResult};
use aero_storage::audit::AuditFilter;
use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use std::str::FromStr;

const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AuditQuery {
    before: Option<String>,
    limit: Option<i64>,
    action: Option<String>,
    actor: Option<String>,
    target: Option<String>,
    after: Option<String>,
    until: Option<String>,
}

fn optional_text(value: Option<&str>, max_bytes: usize) -> AeroResult<Option<String>> {
    let value = value.map(str::trim).filter(|value| !value.is_empty());
    if value.is_some_and(|value| value.len() > max_bytes || value.chars().any(char::is_control)) {
        return Err(AeroError::Invalid(
            "audit filter text exceeds limit or contains controls".into(),
        ));
    }
    Ok(value.map(str::to_owned))
}

fn timestamp(value: &str) -> AeroResult<time::OffsetDateTime> {
    time::OffsetDateTime::parse(value.trim(), &time::format_description::well_known::Rfc3339)
        .map_err(|error| AeroError::Invalid(format!("timestamp: {error}")))
}

impl AuditQuery {
    fn filter(&self) -> AeroResult<AuditFilter> {
        // Preserve the old 200 default/max; the Solid client requests 50.
        let limit = self.limit.unwrap_or(200);
        if !(1..=200).contains(&limit) {
            return Err(AeroError::Invalid("audit limit must be 1..=200".into()));
        }
        let filter = AuditFilter {
            before: self
                .before
                .as_deref()
                .map(|value| {
                    AuditId::from_str(value)
                        .map_err(|error| AeroError::Invalid(format!("audit cursor: {error}")))
                })
                .transpose()?,
            action: optional_text(self.action.as_deref(), 128)?,
            actor: self
                .actor
                .as_deref()
                .map(parse_participant_id)
                .transpose()?,
            target: optional_text(self.target.as_deref(), 512)?,
            since: self.after.as_deref().map(timestamp).transpose()?,
            until: self.until.as_deref().map(timestamp).transpose()?,
            limit: Some(limit),
        };
        if matches!((filter.since, filter.until), (Some(after), Some(until)) if after > until) {
            return Err(AeroError::Invalid(
                "audit after must not exceed until".into(),
            ));
        }
        Ok(filter)
    }
}

fn private_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers
}

fn oversized() -> Response {
    (
        StatusCode::PAYLOAD_TOO_LARGE,
        private_headers(),
        Json(
            serde_json::json!({"msg": "audit page exceeds 2 MiB; narrow filters or reduce limit"}),
        ),
    )
        .into_response()
}

fn bounded_body(headers: HeaderMap, body: Vec<u8>) -> Response {
    if body.len() > MAX_RESPONSE_BYTES {
        oversized()
    } else {
        (headers, body).into_response()
    }
}

pub(super) async fn list_audit(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<AuditQuery>,
) -> ApiResult<Response> {
    let workspace = parse_workspace_id(&id)?;
    let filter = q.filter()?;
    let caller = caller_role(&s.workspaces, workspace, auth.participant_id).await?;
    authorize_view_audit(caller)?;
    let events = s
        .audit
        .list_page_authorized(workspace, auth.participant_id, &filter)
        .await?;
    let body = serde_json::to_vec(&events).map_err(AeroError::from)?;
    let mut headers = private_headers();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    Ok(bounded_body(headers, body))
}

pub(super) async fn export_audit_csv(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<AuditQuery>,
) -> ApiResult<Response> {
    let workspace = parse_workspace_id(&id)?;
    let filter = q.filter()?;
    let caller = caller_role(&s.workspaces, workspace, auth.participant_id).await?;
    authorize_view_audit(caller)?;
    let events = s
        .audit
        .list_page_authorized(workspace, auth.participant_id, &filter)
        .await?;
    let csv = aero_storage::events_to_csv(&events);
    if csv.len() > MAX_RESPONSE_BYTES {
        return Ok(oversized());
    }
    let mut headers = private_headers();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/csv; charset=utf-8"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"audit.csv\""),
    );
    if let Ok(key) = std::env::var("AERO_AUDIT_SIGNING_KEY") {
        if !key.is_empty() {
            let signature = aero_storage::audit::sign_csv(&csv, key.as_bytes());
            if let Ok(value) = HeaderValue::from_str(&format!("sha256={signature}")) {
                headers.insert(HeaderName::from_static("x-audit-signature"), value);
            }
        }
    }
    Ok(bounded_body(headers, csv.into_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn query(value: serde_json::Value) -> AuditQuery {
        serde_json::from_value(value).unwrap()
    }
    #[test]
    fn filters_and_exclusive_cursor_are_composed_and_inputs_bounded() {
        let id = AuditId::new();
        let filter =
            query(serde_json::json!({"before":id.to_string(),"action":" member.add ","limit":50}))
                .filter()
                .unwrap();
        assert_eq!(filter.before, Some(id));
        assert_eq!(filter.action.as_deref(), Some("member.add"));
        assert!(query(serde_json::json!({"limit":0})).filter().is_err());
        assert!(query(serde_json::json!({"limit":201})).filter().is_err());
        assert!(query(serde_json::json!({"actor":"invalid"}))
            .filter()
            .is_err());
        assert!(query(serde_json::json!({"action":"x".repeat(129)}))
            .filter()
            .is_err());
        assert!(query(serde_json::json!({"target":"a\nb"}))
            .filter()
            .is_err());
        assert!(query(
            serde_json::json!({"after":"2026-01-02T00:00:00Z","until":"2026-01-01T00:00:00Z"})
        )
        .filter()
        .is_err());
        assert!(serde_json::from_value::<AuditQuery>(serde_json::json!({"limti":50})).is_err());
    }
    #[test]
    fn audit_responses_do_not_cache_sensitive_trails_or_sniff_downloads() {
        let headers = private_headers();
        assert_eq!(headers[header::CACHE_CONTROL], "private, no-store");
        assert_eq!(headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(oversized().status(), StatusCode::PAYLOAD_TOO_LARGE);
        for mime in ["application/json", "text/csv; charset=utf-8"] {
            let mut headers = private_headers();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
            assert_eq!(
                bounded_body(headers.clone(), vec![b'x'; MAX_RESPONSE_BYTES]).status(),
                StatusCode::OK
            );
            let large = bounded_body(headers, vec![b'x'; MAX_RESPONSE_BYTES + 1]);
            assert_eq!(large.status(), StatusCode::PAYLOAD_TOO_LARGE);
            assert_eq!(large.headers()[header::CONTENT_TYPE], "application/json");
        }
    }
}
