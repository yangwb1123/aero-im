//! Explicit confirmation of reviewed titles. No AI call during persistence.
use aero_auth::AuthUser;
use aero_common::Error as AeroError;
use aero_storage::task::{ActionItemBatchError, MAX_ACTION_ITEM_BATCH_SIZE};
use axum::{
    extract::{Path, State},
    Json,
};
use serde::Deserialize;

use super::{clean_title, parse_room, repo};
use crate::{error::ApiResult, state::AppState};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ConfirmedBatch {
    client_create_id: uuid::Uuid,
    titles: Vec<String>,
}

pub(super) async fn create(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room): Path<String>,
    Json(req): Json<ConfirmedBatch>,
) -> ApiResult<Json<serde_json::Value>> {
    let room = parse_room(&room)?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    if req.titles.is_empty() || req.titles.len() > MAX_ACTION_ITEM_BATCH_SIZE {
        return Err(
            AeroError::Invalid(format!("confirm 1..={MAX_ACTION_ITEM_BATCH_SIZE} titles")).into(),
        );
    }
    let titles = req
        .titles
        .iter()
        .map(|s| clean_title(s).map(str::to_owned))
        .collect::<Result<Vec<_>, _>>()?;
    let ids = repo(&s)
        .create_confirmed_task_batch(
            room,
            auth.participant_id,
            &format!("confirmed-ui-v1:{}", req.client_create_id),
            &titles,
        )
        .await
        .map_err(|error| match error {
            ActionItemBatchError::ActorNotMember => {
                AeroError::Forbidden("task room access revoked".into())
            }
            ActionItemBatchError::IdempotencyConflict => {
                AeroError::Conflict("confirmed batch input changed".into())
            }
            ActionItemBatchError::Database(e) => AeroError::from(e),
            other => AeroError::Invalid(other.to_string()),
        })?;
    Ok(Json(
        serde_json::json!({ "room_id": room, "task_ids": ids }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confirmation_is_bounded_and_rejects_unknown_fields() {
        let key = uuid::Uuid::new_v4();
        let req = serde_json::json!({"client_create_id": key, "titles": ["  Confirm these exact titles  "]});
        let value: ConfirmedBatch = serde_json::from_value(req.clone()).unwrap();
        assert_eq!(
            clean_title(&value.titles[0]).unwrap(),
            "Confirm these exact titles"
        );
        let mut wrong = req;
        wrong["persist"] = true.into();
        assert!(serde_json::from_value::<ConfirmedBatch>(wrong).is_err());
        assert!(clean_title(&"字".repeat(171)).is_err());
    }
}
