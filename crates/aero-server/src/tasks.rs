//! Tasks / to-do tracker (Lark Tasks / Teams Tasks-lite).
//!
//! Lightweight, durable task tracking attached to a room: a member creates a task
//! (optionally from a message), assigns it, sets a due date, and marks it done.
//! This is deliberately distinct from the AI action-item EXTRACTION endpoint
//! ([`crate::action_items`], which only summarizes a channel) — these are durable,
//! assignable, stateful rows.
//!
//! Thin handlers over [`TaskRepo`](aero_storage::TaskRepo). Every route is gated
//! on the SAME tenant + membership guard the rest of the app uses
//! ([`assert_room_access`](aero_im_core::ImService::assert_room_access)): for the
//! room-scoped routes the room id is in the path; for the task-scoped routes we
//! first `get` the task to learn its `room_id` (`404` if missing), then assert
//! access against that room. The `/api/me/tasks` route is caller-scoped (the
//! assignee is the authenticated participant). Mounted via [`routes`] and `.merge`d
//! into the main router.

use std::str::FromStr;

use aero_auth::AuthUser;
use aero_common::{Error as AeroError, MessageId, ParticipantId, RoomId, TaskId};
use aero_storage::task::{TaskField, TaskPatch};
use aero_storage::{validate_status, Task, TaskRepo, TaskWriteError};
use axum::{
    extract::{Path, Query, State},
    routing::{get, patch},
    Json, Router,
};
use serde::Deserialize;

use crate::error::ApiResult;
use crate::state::AppState;

/// Max length of a task title, validated at the edge (`400` when exceeded).
const MAX_TITLE_LEN: usize = 512;

mod batch;

/// All task routes, ready to `.merge` into the gateway router.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/rooms/:id/tasks",
            get(list_room_tasks).post(create_task),
        )
        .route(
            "/api/rooms/:id/tasks/batch",
            axum::routing::post(batch::create),
        )
        .route("/api/me/tasks", get(list_my_tasks))
        .route("/api/tasks/:tid", patch(update_task).delete(delete_task))
}

/// Build a [`TaskRepo`] from shared state, over the shared pool.
fn repo(s: &AppState) -> TaskRepo {
    TaskRepo::new(s.pg.clone())
}

fn parse_room(s: &str) -> Result<RoomId, AeroError> {
    RoomId::from_str(s.trim()).map_err(|e| AeroError::Invalid(format!("room id: {e}")))
}

fn parse_task(s: &str) -> Result<TaskId, AeroError> {
    TaskId::from_str(s.trim()).map_err(|e| AeroError::Invalid(format!("task id: {e}")))
}

/// Validate a (trimmed) title: non-empty and within [`MAX_TITLE_LEN`].
fn clean_title(raw: &str) -> Result<&str, AeroError> {
    let title = raw.trim();
    if title.is_empty() {
        return Err(AeroError::Invalid("title must not be empty".into()));
    }
    if title.len() > MAX_TITLE_LEN {
        return Err(AeroError::Invalid("title too long".into()));
    }
    Ok(title)
}

fn map_task_write_error(error: TaskWriteError) -> AeroError {
    match error {
        TaskWriteError::Database(error) => AeroError::from(error),
        TaskWriteError::NotFound => AeroError::NotFound("task".into()),
        TaskWriteError::IdempotencyConflict => {
            AeroError::Conflict("task creation key input changed".into())
        }
        TaskWriteError::EditConflict => {
            AeroError::Conflict("task changed after it was loaded".into())
        }
        TaskWriteError::ActorNotMember => {
            AeroError::Forbidden("task room access was revoked".into())
        }
        TaskWriteError::AssigneeNotMember => {
            AeroError::Invalid("assignee must be an active member of the task room".into())
        }
        TaskWriteError::SourceMessageNotInRoom => {
            AeroError::Invalid("source message must be a visible message in the task room".into())
        }
    }
}

/// Load a task by id (`404` if missing), then assert the caller may access the
/// room it lives in (the shared tenant + membership guard). Returns the task so
/// the handler can reuse its fields.
async fn load_with_access(
    s: &AppState,
    id: TaskId,
    caller: ParticipantId,
) -> Result<Task, AeroError> {
    let task = repo(s)
        .get(id)
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound(format!("task {id}")))?;
    s.im.assert_room_access(caller, task.room_id).await?;
    Ok(task)
}

/// Re-read a task after a mutation so the response carries the full canonical row.
async fn reread(s: &AppState, id: TaskId) -> Result<Json<serde_json::Value>, AeroError> {
    let row = repo(s)
        .get(id)
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound(format!("task {id}")))?;
    Ok(Json(serde_json::to_value(row).map_err(AeroError::from)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateTaskReq {
    /// Stable UUID for one logical create, replayed after an unknown result.
    #[serde(default)]
    client_create_id: Option<uuid::Uuid>,
    /// Human-readable summary of the work to do.
    title: String,
    /// Optional participant to assign the task to.
    #[serde(default)]
    assignee_id: Option<String>,
    /// Optional message the task is created from.
    #[serde(default)]
    source_message_id: Option<String>,
    /// Optional due date, RFC 3339 (e.g. `2026-06-10T18:30:00Z`).
    #[serde(default, with = "time::serde::rfc3339::option")]
    due_at: Option<time::OffsetDateTime>,
}

/// `POST /api/rooms/:id/tasks` — create a task in the room. Room-access gated; the
/// creator is the caller. A blank/over-long title is `400`, and a malformed
/// `assignee_id` / `source_message_id` / `due_at` is `400`. Returns the created task.
async fn create_task(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
    Json(req): Json<CreateTaskReq>,
) -> ApiResult<Json<serde_json::Value>> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;

    let title = clean_title(&req.title)?;
    let assignee = match req.assignee_id.as_deref() {
        Some(a) => Some(
            ParticipantId::from_str(a.trim())
                .map_err(|e| AeroError::Invalid(format!("assignee id: {e}")))?,
        ),
        None => None,
    };
    let source_message = match req.source_message_id.as_deref() {
        Some(m) => Some(
            MessageId::from_str(m.trim())
                .map_err(|e| AeroError::Invalid(format!("source message id: {e}")))?,
        ),
        None => None,
    };

    let (id, created) = repo(&s)
        .create_idempotent(
            aero_storage::task::NewTask {
                room,
                creator: auth.participant_id,
                title,
                assignee,
                source_message,
                due_at: req.due_at,
            },
            req.client_create_id,
        )
        .await
        .map_err(map_task_write_error)?;

    // Best-effort mobile push to a freshly-assigned assignee (ROADMAP 方向二).
    // Skip when the assignee is the actor (no self-notify) or when no push gateway
    // is configured. Out-of-band + best-effort, so a failed send never fails the
    // create. No DND/snooze gate (a task assignment is worth surfacing regardless).
    if let Some(assignee) = assignee {
        if created
            && assignee != auth.participant_id
            && s.push.any_enabled()
            && s.im.assert_room_access(assignee, room).await.is_ok()
        {
            let payload = aero_push::PushPayload {
                title: format!("New task assigned: {title}"),
                body: String::new(),
                room_id: Some(room.to_string()),
                message_id: None,
                badge: None,
                collapse_key: None,
            };
            crate::push_bot::push_to_participant(&s, assignee, &payload).await;
        }
    }

    Ok(reread(&s, id).await?)
}

#[derive(Deserialize)]
struct ListTasksQuery {
    /// Optional status filter (`open` | `in_progress` | `done`); absent ⇒ all.
    #[serde(default)]
    status: Option<String>,
}

/// `GET /api/rooms/:id/tasks?status=` — the room's tasks, newest first. Room-access
/// gated. An unrecognized `status` filter is rejected `400`.
async fn list_room_tasks(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
    Query(q): Query<ListTasksQuery>,
) -> ApiResult<Json<serde_json::Value>> {
    let room = parse_room(&room_str)?;
    s.im.assert_room_access(auth.participant_id, room).await?;
    let status = q.status.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(st) = status {
        if !validate_status(st) {
            return Err(AeroError::Invalid(format!("unknown status '{st}'")).into());
        }
    }
    let tasks = repo(&s)
        .list_for_room(room, status)
        .await
        .map_err(AeroError::from)?;
    Ok(Json(serde_json::to_value(tasks).map_err(AeroError::from)?))
}

/// `GET /api/me/tasks` — the tasks assigned to the caller across rooms they may
/// still access, unfinished first. The repository reapplies workspace
/// membership, room membership, deactivation and mandatory-2FA gates so stale
/// rows cannot disclose a private-room task after access is revoked.
async fn list_my_tasks(
    State(s): State<AppState>,
    auth: AuthUser,
) -> ApiResult<Json<serde_json::Value>> {
    let tasks = repo(&s)
        .list_for_assignee(auth.participant_id)
        .await
        .map_err(AeroError::from)?;
    Ok(Json(serde_json::to_value(tasks).map_err(AeroError::from)?))
}

#[derive(Deserialize)]
struct UpdateTaskReq {
    /// New title; absent ⇒ keep the current one.
    #[serde(default)]
    title: Option<String>,
    /// New assignee; absent ⇒ keep the current one.
    #[serde(default)]
    assignee_id: Option<String>,
    /// Explicitly remove the assignee. `assignee_id: null` remains a no-op.
    #[serde(default)]
    clear_assignee: bool,
    /// New due date, RFC 3339; absent ⇒ keep the current one.
    #[serde(default, with = "time::serde::rfc3339::option")]
    due_at: Option<time::OffsetDateTime>,
    /// Explicitly remove the deadline. `due_at: null` remains a no-op.
    #[serde(default)]
    clear_due_at: bool,
    /// New status (`open` | `in_progress` | `done`); absent ⇒ keep the current one.
    #[serde(default)]
    status: Option<String>,
    /// Reject a stale edit against the exact `updated_at` read by the client.
    #[serde(default, with = "time::serde::rfc3339::option")]
    expected_updated_at: Option<time::OffsetDateTime>,
}

fn nullable_task_field<T>(
    value: Option<T>,
    clear: bool,
    name: &str,
) -> Result<TaskField<T>, AeroError> {
    match (value, clear) {
        (Some(_), true) => Err(AeroError::Invalid(format!("cannot set and clear {name}"))),
        (Some(value), false) => Ok(TaskField::Set(value)),
        (None, true) => Ok(TaskField::Clear),
        (None, false) => Ok(TaskField::Keep),
    }
}

/// `PATCH /api/tasks/:tid` — edit a task (any member with room access may edit).
/// Resolves the task's room and asserts access first (`404` if unknown, `403` if
/// not a member). `title` / `assignee_id` / `due_at` / `status` are each optional;
/// an omitted field keeps its current value. `clear_assignee` and `clear_due_at`
/// remove the corresponding value. A stale `expected_updated_at` returns `409`.
async fn update_task(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
    Json(req): Json<UpdateTaskReq>,
) -> ApiResult<Json<serde_json::Value>> {
    let id = parse_task(&id_str)?;
    // Establishes existence (`404`) and access (`403`) before parsing the edit.
    // The repository fences current room access and the task in one transaction.
    let task = load_with_access(&s, id, auth.participant_id).await?;

    let title = match req.title.as_deref() {
        Some(raw) => Some(clean_title(raw)?),
        None => None,
    };
    let assignee = match req.assignee_id.as_deref() {
        Some(a) => Some(
            ParticipantId::from_str(a.trim())
                .map_err(|e| AeroError::Invalid(format!("assignee id: {e}")))?,
        ),
        None => None,
    };

    let status = req
        .status
        .as_deref()
        .map(str::trim)
        .filter(|status| !status.is_empty());
    if let Some(status) = status {
        if !validate_status(status) {
            return Err(AeroError::Invalid(format!("unknown status '{status}'")).into());
        }
    }

    let patch = TaskPatch {
        title,
        assignee: nullable_task_field(assignee, req.clear_assignee, "assignee")?,
        due_at: nullable_task_field(req.due_at, req.clear_due_at, "due date")?,
        status,
        expected_updated_at: req.expected_updated_at,
    };
    let updated = repo(&s)
        .patch(id, task.room_id, auth.participant_id, patch)
        .await
        .map_err(map_task_write_error)?;
    Ok(Json(
        serde_json::to_value(updated).map_err(AeroError::from)?,
    ))
}

/// `DELETE /api/tasks/:tid` — delete a task (any member with room access may
/// delete): resolves the task's room and asserts access, then removes it. `404`
/// if unknown, `403` if not a member.
async fn delete_task(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    let id = parse_task(&id_str)?;
    // Establishes existence (`404`) and access (`403`) before deleting.
    load_with_access(&s, id, auth.participant_id).await?;
    let removed = repo(&s)
        .delete(id, auth.participant_id)
        .await
        .map_err(map_task_write_error)?;
    if !removed {
        return Err(AeroError::NotFound(format!("task {id}")).into());
    }
    Ok(Json(serde_json::json!({ "deleted": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn task_patch_preserves_legacy_null_and_distinguishes_clear() {
        let legacy: UpdateTaskReq = serde_json::from_value(serde_json::json!({
            "assignee_id": null,
            "due_at": null,
        }))
        .unwrap();
        assert!(
            !legacy.clear_assignee && !legacy.clear_due_at && legacy.expected_updated_at.is_none()
        );
        assert!(matches!(
            nullable_task_field(legacy.due_at, legacy.clear_due_at, "due date"),
            Ok(TaskField::Keep)
        ));

        let edit: UpdateTaskReq = serde_json::from_value(serde_json::json!({
            "clear_due_at": true,
            "expected_updated_at": "2026-12-09T01:02:03.123456Z",
        }))
        .unwrap();
        let expected = edit.expected_updated_at.unwrap();
        assert_eq!(expected.microsecond(), 123_456);
        assert!(matches!(
            nullable_task_field(edit.due_at, edit.clear_due_at, "due date"),
            Ok(TaskField::Clear)
        ));
        assert!(nullable_task_field(Some(expected), true, "due date").is_err());
    }
}
