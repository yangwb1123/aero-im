//! Channel join requests — request-to-join with owner/admin approval.
//!
//! A workspace member asks to join a channel they are not yet in; the channel's
//! creator (its `created_by`) or a workspace admin of the room's workspace then
//! approves or denies the request. Request lifecycle and approval membership
//! grant are owned by [`JoinRequestRepo`](aero_storage::JoinRequestRepo) in one
//! authorized transaction.
//!
//! The approval gate is a single shared check: the caller passes iff they are the
//! room's creator OR an Admin/Owner of the room's workspace (resolved from
//! `room_workspace` + effective membership); everyone else gets `403`. Creating
//! requires effective workspace membership and rejects an existing room member.

use std::str::FromStr;

use aero_auth::AuthUser;
use aero_common::{Error as AeroError, JoinRequestId, ParticipantId, RoomId};
use aero_storage::{join_request::JoinRequestCursor, JoinRequestRepo, JoinRequestWriteError};
use axum::{
    body::{to_bytes, Body},
    extract::{rejection::JsonRejection, FromRequest, Path, Query, Request, State},
    http::header,
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde::Deserialize;

use crate::error::ApiResult;
use crate::state::AppState;

mod applicant;

/// All channel join-request routes, ready to `.merge` into the gateway router.
pub fn routes() -> Router<AppState> {
    Router::new()
        .merge(applicant::routes())
        .route("/api/rooms/:id/join-request", post(request_join))
        .route(
            "/api/rooms/:id/join-requests",
            axum::routing::get(list_requests),
        )
        .route(
            "/api/rooms/:id/join-requests/:rid",
            axum::routing::get(get_request),
        )
        .route("/api/join-requests/:rid/approve", post(approve_request))
        .route("/api/join-requests/:rid/deny", post(deny_request))
}

/// Build a [`JoinRequestRepo`] from shared state, over the shared pool.
fn repo(s: &AppState) -> JoinRequestRepo {
    JoinRequestRepo::new(s.pg.clone())
}

fn private_json(value: serde_json::Value) -> Response {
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
    RoomId::from_str(s.trim()).map_err(|e| AeroError::Invalid(format!("room id: {e}")))
}

fn parse_request(s: &str) -> Result<JoinRequestId, AeroError> {
    JoinRequestId::from_str(s.trim())
        .map_err(|e| AeroError::Invalid(format!("join request id: {e}")))
}

fn map_write_error(error: JoinRequestWriteError) -> AeroError {
    match error {
        JoinRequestWriteError::Database(error) => AeroError::from(error),
        JoinRequestWriteError::NotFound => AeroError::NotFound("join request or channel".into()),
        JoinRequestWriteError::RequesterNotMember => {
            AeroError::Forbidden("requester is not an active workspace member".into())
        }
        JoinRequestWriteError::GuestRestricted => {
            AeroError::Forbidden("guest access is limited to the assigned channel".into())
        }
        JoinRequestWriteError::AlreadyMember => {
            AeroError::Conflict("already a member of this channel".into())
        }
        JoinRequestWriteError::Forbidden => {
            AeroError::Forbidden("not allowed to decide this join request".into())
        }
        JoinRequestWriteError::InvalidStatus => {
            AeroError::Invalid("invalid join-request decision".into())
        }
        JoinRequestWriteError::AlreadyDecided => {
            AeroError::Conflict("join request already decided; recheck original id".into())
        }
    }
}

/// Assert the caller may approve/deny join requests for `room`: they must be the
/// room's creator (`rooms.created_by`) OR an Admin/Owner of the room's workspace.
/// A missing room is `404`; an authenticated non-owner / non-admin is `403`.
async fn assert_can_decide(
    s: &AppState,
    room: RoomId,
    caller: ParticipantId,
) -> Result<(), AeroError> {
    let creator = s
        .rooms
        .created_by(room)
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound("room".into()))?;
    let workspace = s
        .rooms
        .room_workspace(room)
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound("room".into()))?;
    let role = s
        .workspaces
        .effective_member_role(workspace, caller)
        .await
        .map_err(AeroError::from)?;
    if role.is_some_and(|role| creator == caller || role.can_administer()) {
        Ok(())
    } else {
        Err(AeroError::Forbidden(
            "not the channel owner or a workspace admin".into(),
        ))
    }
}

/// Ask to join the channel. The caller must be an effective member of its
/// workspace but not yet a room member. Storage checks both transactionally.
async fn request_join(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    let id = repo(&s)
        .create_authorized(room, auth.participant_id)
        .await
        .map_err(map_write_error)?;
    // Re-read so the response carries the full, canonical row (status/created_at).
    let row = repo(&s)
        .get(id)
        .await
        .map_err(AeroError::from)?
        .ok_or_else(|| AeroError::NotFound("join request".into()))?;
    Ok(private_json(
        serde_json::to_value(row).map_err(AeroError::from)?,
    ))
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListQuery {
    limit: Option<u32>,
    before: Option<String>,
}

impl ListQuery {
    fn validate(self) -> Result<(u32, Option<JoinRequestCursor>), AeroError> {
        let limit = self.limit.unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err(AeroError::Invalid("limit must be 1..100".into()));
        }
        let before = self
            .before
            .map(|value| {
                JoinRequestCursor::parse(&value)
                    .ok_or_else(|| AeroError::Invalid("invalid join-request cursor".into()))
            })
            .transpose()?;
        Ok((limit, before))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DecisionInput {
    room_id: RoomId,
}

async fn decision_room(body: Request) -> Result<Option<RoomId>, AeroError> {
    let (parts, body) = body.into_parts();
    let bytes = to_bytes(body, 8192)
        .await
        .map_err(|_| AeroError::Invalid("invalid join-request decision body".into()))?;
    let empty = bytes.is_empty();
    let request = Request::from_parts(parts, Body::from(bytes));
    match Json::<DecisionInput>::from_request(request, &()).await {
        Ok(Json(value)) => Ok(Some(value.room_id)),
        // Only genuinely bodyless legacy calls may omit the room binding.
        Err(JsonRejection::MissingJsonContentType(_)) if empty => Ok(None),
        Err(_) => Err(AeroError::Invalid(
            "invalid join-request decision body".into(),
        )),
    }
}

/// `GET /api/rooms/:id/join-requests` — the channel's pending join requests (the
/// approval queue), newest first. The caller must be the room's creator or a
/// workspace admin (`403` otherwise).
async fn list_requests(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(room_str): Path<String>,
    Query(query): Query<ListQuery>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    let (limit, before) = query.validate()?;
    // Preflight is not authority for the data: storage repeats it under the
    // primary governance fence and holds that fence through the bounded read.
    assert_can_decide(&s, room, auth.participant_id).await?;
    let page = repo(&s)
        .list_authorized(room, auth.participant_id, limit, before)
        .await
        .map_err(map_write_error)?;
    Ok(private_json(
        serde_json::to_value(page).map_err(AeroError::from)?,
    ))
}

/// Original-id reconciliation has exactly the same current management gate.
async fn get_request(
    State(s): State<AppState>,
    auth: AuthUser,
    Path((room_str, id_str)): Path<(String, String)>,
) -> ApiResult<Response> {
    let room = parse_room(&room_str)?;
    let id = parse_request(&id_str)?;
    assert_can_decide(&s, room, auth.participant_id).await?;
    let row = repo(&s)
        .get_authorized(room, id, auth.participant_id)
        .await
        .map_err(map_write_error)?;
    Ok(private_json(serde_json::json!({ "request": row })))
}

/// Approve a pending request and enroll its requester atomically.
async fn approve_request(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
    body: Request,
) -> ApiResult<Response> {
    apply_decision(&s, auth.participant_id, &id_str, "approved", body).await
}

/// Deny a pending request without granting membership.
async fn deny_request(
    State(s): State<AppState>,
    auth: AuthUser,
    Path(id_str): Path<String>,
    body: Request,
) -> ApiResult<Response> {
    apply_decision(&s, auth.participant_id, &id_str, "denied", body).await
}

async fn apply_decision(
    s: &AppState,
    actor: ParticipantId,
    id_str: &str,
    decision: &str,
    body: Request,
) -> ApiResult<Response> {
    let expected_room = decision_room(body).await?;
    let request = repo(s)
        .decide_in_room_authorized(parse_request(id_str)?, decision, actor, expected_room)
        .await
        .map_err(map_write_error)?;
    Ok(private_json(if decision == "approved" {
        serde_json::json!({ "approved": true, "request": request })
    } else {
        serde_json::json!({ "denied": true, "request": request })
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aero_common::{RoomKind, WorkspaceId};
    use aero_storage::{RoomRepo, WorkspaceRepo};
    use sqlx::{postgres::PgPoolOptions, PgPool};

    #[test]
    fn join_queue_success_responses_are_private_and_non_storable() {
        let response = private_json(serde_json::json!({ "requests": [] }));
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store"
        );
        assert_eq!(
            response.headers()[header::X_CONTENT_TYPE_OPTIONS],
            "nosniff"
        );
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    }

    #[test]
    fn join_queue_parameters_are_bounded_and_preserve_submillisecond_cursor() {
        assert_eq!(ListQuery::default().validate().unwrap().0, 50);
        for limit in [0, 101, u32::MAX] {
            assert!(ListQuery {
                limit: Some(limit),
                before: None
            }
            .validate()
            .is_err());
        }
        let id = JoinRequestId::new();
        let text = format!("2026-10-18T12:00:00.123456Z|{id}");
        let (_, cursor) = ListQuery {
            limit: Some(100),
            before: Some(text),
        }
        .validate()
        .unwrap();
        let cursor = cursor.unwrap();
        assert_eq!(cursor.created_at.microsecond(), 123_456);
        assert_eq!(cursor.id, id);
        for before in ["", "2026-10-18|bad", &"x".repeat(101)] {
            assert!(ListQuery {
                limit: None,
                before: Some(before.into())
            }
            .validate()
            .is_err());
        }
        assert!(serde_json::from_value::<ListQuery>(serde_json::json!({"offset": 50})).is_err());
    }

    #[tokio::test]
    async fn join_queue_only_empty_legacy_bodies_may_omit_the_room_binding() {
        let body = |raw: &str, content_type: Option<&str>| {
            let mut request = Request::builder().method("POST");
            if let Some(value) = content_type {
                request = request.header(header::CONTENT_TYPE, value);
            }
            request.body(Body::from(raw.to_owned())).unwrap()
        };
        assert_eq!(decision_room(body("", None)).await.unwrap(), None);
        assert_eq!(
            decision_room(body("", Some("text/plain"))).await.unwrap(),
            None
        );
        let room = RoomId::new();
        let valid = serde_json::json!({ "room_id": room }).to_string();
        assert_eq!(
            decision_room(body(&valid, Some("application/json")))
                .await
                .unwrap(),
            Some(room)
        );
        for (raw, content_type) in [
            ("{broken-json", None),
            ("{broken-json", Some("application/json")),
            (valid.as_str(), None),
            (valid.as_str(), Some("text/plain")),
            ("", Some("application/json")),
            ("{}", Some("application/json")),
        ] {
            assert!(decision_room(body(raw, content_type)).await.is_err());
        }
        assert!(decision_room(body(&" ".repeat(8193), None)).await.is_err());
    }

    async fn pool() -> PgPool {
        PgPoolOptions::new()
            .max_connections(8)
            .connect(&std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required"))
            .await
            .unwrap()
    }

    async fn participant(p: &PgPool) -> ParticipantId {
        let id = ParticipantId::new();
        sqlx::query(
            "INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', 'D15 fixture')",
        )
        .bind(id.to_uuid())
        .execute(p)
        .await
        .unwrap();
        id
    }

    async fn enroll(p: &PgPool, workspace: WorkspaceId, actor: ParticipantId, role: &str) {
        sqlx::query(
            "INSERT INTO workspace_members (workspace_id, participant_id, role) VALUES ($1,$2,$3)",
        )
        .bind(workspace.to_uuid())
        .bind(actor.to_uuid())
        .bind(role)
        .execute(p)
        .await
        .unwrap();
    }

    struct Fixture {
        p: PgPool,
        workspace: WorkspaceId,
        room: RoomId,
        owner: ParticipantId,
        admin: ParticipantId,
        requester: ParticipantId,
    }
    impl Fixture {
        async fn new() -> Self {
            let p = pool().await;
            let owner = participant(&p).await;
            let admin = participant(&p).await;
            let requester = participant(&p).await;
            let workspace = WorkspaceRepo::new(p.clone())
                .create("D15 fixture".into(), format!("d15-{owner}"), owner)
                .await
                .unwrap()
                .id;
            let room = RoomRepo::new(p.clone())
                .create_in_workspace(
                    workspace,
                    RoomKind::Channel,
                    Some("D15 channel".into()),
                    owner,
                )
                .await
                .unwrap()
                .id;
            enroll(&p, workspace, admin, "admin").await;
            enroll(&p, workspace, requester, "member").await;
            Self {
                p,
                workspace,
                room,
                owner,
                admin,
                requester,
            }
        }
        fn repo(&self) -> JoinRequestRepo {
            JoinRequestRepo::new(self.p.clone())
        }
    }

    #[tokio::test]
    #[ignore = "requires owned fresh Postgres with all migrations"]
    async fn join_queue_pg_keysets_are_bounded_stable_and_survive_decided_cursor() {
        let f = Fixture::new().await;
        let repo = f.repo();
        for index in 0..103 {
            let requester = participant(&f.p).await;
            enroll(&f.p, f.workspace, requester, "member").await;
            let id = repo.create_authorized(f.room, requester).await.unwrap();
            sqlx::query(
                "UPDATE channel_join_requests SET created_at = $2::text::timestamptz WHERE id = $1",
            )
            .bind(id.to_uuid())
            .bind(if index < 2 {
                "2026-10-18T00:00:00.123457Z"
            } else {
                "2026-10-18T00:00:00.123456Z"
            })
            .execute(&f.p)
            .await
            .unwrap();
        }
        assert_eq!(
            repo.list_authorized(f.room, f.admin, 100, None)
                .await
                .unwrap()
                .requests
                .len(),
            100
        );
        let first = repo
            .list_authorized(f.room, f.admin, 50, None)
            .await
            .unwrap();
        assert_eq!(first.requests.len(), 50);
        assert_eq!(first.requests[0].created_at.microsecond(), 123_457);
        assert_eq!(first.requests[2].created_at.microsecond(), 123_456);
        let cursor = JoinRequestCursor::parse(first.next_cursor.as_deref().unwrap()).unwrap();
        repo.decide_authorized(cursor.id, "denied", f.admin)
            .await
            .unwrap();
        let second = repo
            .list_authorized(f.room, f.admin, 50, Some(cursor))
            .await
            .unwrap();
        assert_eq!(second.requests.len(), 50);
        assert!(second
            .requests
            .iter()
            .all(|row| !first.requests.iter().any(|old| old.id == row.id)));
        let third = repo
            .list_authorized(
                f.room,
                f.admin,
                50,
                JoinRequestCursor::parse(second.next_cursor.as_deref().unwrap()),
            )
            .await
            .unwrap();
        assert_eq!(third.requests.len(), 3);
        assert!(third.next_cursor.is_none());
        let all: Vec<_> = first
            .requests
            .iter()
            .chain(&second.requests)
            .chain(&third.requests)
            .collect();
        assert!(all
            .windows(2)
            .all(|rows| (rows[0].created_at, rows[0].id.to_uuid())
                > (rows[1].created_at, rows[1].id.to_uuid())));
        assert!(matches!(
            repo.list_authorized(f.room, f.requester, 50, None).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        // A room owner who is not its creator is not a workspace administrator.
        sqlx::query("INSERT INTO room_members (room_id,participant_id,role) VALUES($1,$2,'owner')")
            .bind(f.room.to_uuid())
            .bind(f.requester.to_uuid())
            .execute(&f.p)
            .await
            .unwrap();
        assert!(matches!(
            repo.list_authorized(f.room, f.requester, 50, None).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        let other_workspace = WorkspaceRepo::new(f.p.clone())
            .create(
                "D15 other tenant".into(),
                format!("d15-other-{}", f.owner),
                f.owner,
            )
            .await
            .unwrap()
            .id;
        let other = RoomRepo::new(f.p.clone())
            .create_in_workspace(
                other_workspace,
                RoomKind::Channel,
                Some("other".into()),
                f.owner,
            )
            .await
            .unwrap()
            .id;
        assert!(matches!(
            repo.get_authorized(other, all[0].id, f.owner).await,
            Err(JoinRequestWriteError::NotFound)
        ));
    }

    #[tokio::test]
    #[ignore = "requires owned fresh Postgres with all migrations"]
    async fn join_queue_pg_list_and_original_id_wait_then_recheck_demotion() {
        let f = Fixture::new().await;
        let id = f
            .repo()
            .create_authorized(f.room, f.requester)
            .await
            .unwrap();
        // A one-connection reader pool makes the observed backend PID exact.
        let reader_pool = PgPoolOptions::new()
            .max_connections(1)
            .connect(&std::env::var("DATABASE_URL").unwrap())
            .await
            .unwrap();
        let reader_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&reader_pool)
            .await
            .unwrap();
        for single in [false, true] {
            sqlx::query("UPDATE workspace_members SET role='admin' WHERE workspace_id=$1 AND participant_id=$2")
                .bind(f.workspace.to_uuid()).bind(f.admin.to_uuid()).execute(&f.p).await.unwrap();
            let mut holder = f.p.begin().await.unwrap();
            let holder_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                .fetch_one(&mut *holder)
                .await
                .unwrap();
            sqlx::query("SELECT aero_lock_all_membership_governance()")
                .execute(&mut *holder)
                .await
                .unwrap();
            sqlx::query("UPDATE workspace_members SET role='member' WHERE workspace_id=$1 AND participant_id=$2")
                .bind(f.workspace.to_uuid()).bind(f.admin.to_uuid()).execute(&mut *holder).await.unwrap();
            let repo = JoinRequestRepo::new(reader_pool.clone());
            let room = f.room;
            let actor = f.admin;
            let reader = tokio::spawn(async move {
                if single {
                    repo.get_authorized(room, id, actor).await.map(|_| ())
                } else {
                    repo.list_authorized(room, actor, 50, None)
                        .await
                        .map(|_| ())
                }
            });
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    let blocked: bool = sqlx::query_scalar("SELECT $2 = ANY(pg_blocking_pids($1))")
                        .bind(reader_pid)
                        .bind(holder_pid)
                        .fetch_one(&f.p)
                        .await
                        .unwrap();
                    if blocked {
                        break;
                    }
                    assert!(
                        !reader.is_finished(),
                        "reader must wait for actual governance holder"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("accurate reader blocked by accurate holder");
            println!("D15 reader_pid={reader_pid} holder_pid={holder_pid} original_id_read={single} blocked=true");
            holder.commit().await.unwrap();
            assert!(matches!(
                reader.await.unwrap(),
                Err(JoinRequestWriteError::Forbidden)
            ));
        }
    }

    #[tokio::test]
    #[ignore = "requires owned fresh Postgres with all migrations"]
    async fn join_queue_pg_competing_decisions_do_not_reverse_or_double_enroll() {
        let f = Fixture::new().await;
        let repo = f.repo();
        let id = repo.create_authorized(f.room, f.requester).await.unwrap();
        let (approve, deny) = tokio::join!(
            repo.decide_in_room_authorized(id, "approved", f.admin, Some(f.room)),
            repo.decide_in_room_authorized(id, "denied", f.owner, Some(f.room))
        );
        assert_ne!(approve.is_ok(), deny.is_ok());
        assert!(matches!(
            approve.as_ref().err().or(deny.as_ref().err()),
            Some(JoinRequestWriteError::AlreadyDecided)
        ));
        let row = repo.get_authorized(f.room, id, f.owner).await.unwrap();
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM room_members WHERE room_id=$1 AND participant_id=$2",
        )
        .bind(f.room.to_uuid())
        .bind(f.requester.to_uuid())
        .fetch_one(&f.p)
        .await
        .unwrap();
        assert_eq!(count, i64::from(row.status == "approved"));
        for decision in ["approved", "denied"] {
            assert!(matches!(
                repo.decide_authorized(id, decision, f.admin).await,
                Err(JoinRequestWriteError::AlreadyDecided)
            ));
        }
        assert!(matches!(
            repo.decide_in_room_authorized(id, "approved", f.admin, Some(RoomId::new()))
                .await,
            Err(JoinRequestWriteError::NotFound)
        ));
        assert_eq!(
            repo.get_authorized(f.room, id, f.admin)
                .await
                .unwrap()
                .status,
            row.status
        );
    }

    #[tokio::test]
    #[ignore = "requires owned fresh Postgres with all migrations"]
    async fn join_queue_pg_deactivated_manager_and_removed_requester_cannot_decide() {
        let f = Fixture::new().await;
        let repo = f.repo();
        let id = repo.create_authorized(f.room, f.requester).await.unwrap();
        sqlx::query("INSERT INTO workspace_deactivations (workspace_id,participant_id,deactivated_by) VALUES($1,$2,$3)")
            .bind(f.workspace.to_uuid()).bind(f.admin.to_uuid()).bind(f.owner.to_uuid()).execute(&f.p).await.unwrap();
        assert!(matches!(
            repo.list_authorized(f.room, f.admin, 50, None).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        assert!(matches!(
            repo.get_authorized(f.room, id, f.admin).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        assert!(matches!(
            repo.decide_authorized(id, "approved", f.admin).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        sqlx::query("DELETE FROM workspace_members WHERE workspace_id=$1 AND participant_id=$2")
            .bind(f.workspace.to_uuid())
            .bind(f.requester.to_uuid())
            .execute(&f.p)
            .await
            .unwrap();
        assert!(matches!(
            repo.decide_authorized(id, "approved", f.owner).await,
            Err(JoinRequestWriteError::RequesterNotMember)
        ));
        assert_eq!(
            repo.get_authorized(f.room, id, f.owner)
                .await
                .unwrap()
                .status,
            "pending"
        );
    }

    #[tokio::test]
    #[ignore = "requires owned fresh Postgres with all migrations"]
    async fn join_queue_pg_effective_identity_and_requester_gates_remain_current() {
        let f = Fixture::new().await;
        let repo = f.repo();
        let id = repo.create_authorized(f.room, f.requester).await.unwrap();
        sqlx::query("INSERT INTO workspace_deactivations (workspace_id,participant_id,deactivated_by) VALUES($1,$2,$3)")
            .bind(f.workspace.to_uuid()).bind(f.requester.to_uuid()).bind(f.owner.to_uuid()).execute(&f.p).await.unwrap();
        assert!(matches!(
            repo.decide_authorized(id, "approved", f.admin).await,
            Err(JoinRequestWriteError::RequesterNotMember)
        ));
        sqlx::query(
            "DELETE FROM workspace_deactivations WHERE workspace_id=$1 AND participant_id=$2",
        )
        .bind(f.workspace.to_uuid())
        .bind(f.requester.to_uuid())
        .execute(&f.p)
        .await
        .unwrap();
        // Enroll only the workspace owner before requiring 2FA, preserving Owner.
        sqlx::query("INSERT INTO totp_secrets (participant_id,secret,activated) VALUES($1,'fixture-only',true)")
            .bind(f.owner.to_uuid()).execute(&f.p).await.unwrap();
        sqlx::query("UPDATE workspaces SET require_2fa=true WHERE id=$1")
            .bind(f.workspace.to_uuid())
            .execute(&f.p)
            .await
            .unwrap();
        assert!(matches!(
            repo.list_authorized(f.room, f.admin, 50, None).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        assert!(matches!(
            repo.get_authorized(f.room, id, f.admin).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        assert!(matches!(
            repo.decide_authorized(id, "approved", f.owner).await,
            Err(JoinRequestWriteError::RequesterNotMember)
        ));
        sqlx::query("INSERT INTO totp_secrets (participant_id,secret,activated) VALUES($1,'fixture-only',true)")
            .bind(f.admin.to_uuid()).execute(&f.p).await.unwrap();
        assert!(repo
            .list_authorized(f.room, f.admin, 50, None)
            .await
            .is_ok());
        sqlx::query("UPDATE participants SET deleted_at=now() WHERE id=$1")
            .bind(f.admin.to_uuid())
            .execute(&f.p)
            .await
            .unwrap();
        assert!(matches!(
            repo.get_authorized(f.room, id, f.admin).await,
            Err(JoinRequestWriteError::Forbidden)
        ));
        assert_eq!(
            repo.get_authorized(f.room, id, f.owner)
                .await
                .unwrap()
                .status,
            "pending"
        );
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM room_members WHERE room_id=$1 AND participant_id=$2",
        )
        .bind(f.room.to_uuid())
        .bind(f.requester.to_uuid())
        .fetch_one(&f.p)
        .await
        .unwrap();
        assert_eq!(count, 0);
    }
}
