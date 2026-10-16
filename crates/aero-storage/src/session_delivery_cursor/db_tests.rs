//! Live-PG session/permission/lock-wait drills; all fixtures are disposable.
use super::*;
use crate::{
    auth_session::RefreshRotation, revoked_token::hash_token, DeliveryCursorRepo, MessageRepo,
    NewMessage, ParticipantRepo, RoomRepo, SessionRepo, WorkspaceRepo,
};
use aero_common::{Block, RoomKind, WorkspaceId, WorkspaceRole};
use std::time::Duration;

mod lock_observer_tests;
mod lock_support;
use lock_support::{backend_pid, finish, floor, require_blocked, still_blocked, Candidate};

pub(crate) struct Fixture {
    pub(crate) pool: PgPool,
    pub(crate) owner: ParticipantId,
    pub(crate) actor: ParticipantId,
    pub(crate) workspace: WorkspaceId,
    pub(crate) room: RoomId,
    pub(crate) a: SessionDeliveryScope,
    pub(crate) b: SessionDeliveryScope,
    pub(crate) messages: Vec<(MessageId, i64)>,
    pub(crate) eligibility: crate::DeliveryEligibilityCertificate,
}

async fn participant(pool: &PgPool, kind: &str) -> ParticipantId {
    let id = ParticipantId::new();
    sqlx::query("INSERT INTO participants(id,kind,display_name) VALUES($1,$2,$3)")
        .bind(id.to_uuid())
        .bind(kind)
        .bind(format!("session-cursor-{id}"))
        .execute(pool)
        .await
        .unwrap();
    id
}

impl Fixture {
    pub(crate) async fn new() -> Self {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(6)
            .connect(&std::env::var("DATABASE_URL").expect("disposable DATABASE_URL"))
            .await
            .unwrap();
        // A service owner remains effective during the human member's 2FA drill.
        let owner = participant(&pool, "bot").await;
        let actor = participant(&pool, "human").await;
        let workspaces = WorkspaceRepo::new(pool.clone());
        let workspace = workspaces
            .create(
                format!("Session {owner}"),
                format!("session-{owner}"),
                owner,
            )
            .await
            .unwrap()
            .id;
        workspaces
            .add_member_authorized(workspace, owner, actor, WorkspaceRole::Member)
            .await
            .unwrap();
        let rooms = RoomRepo::new(pool.clone());
        let room = rooms
            .create_in_workspace_authorized(workspace, RoomKind::Group, None, owner)
            .await
            .unwrap()
            .id;
        rooms.add_member(room, actor).await.unwrap();
        let sessions = SessionRepo::new(pool.clone());
        let deadline = time::OffsetDateTime::now_utc() + time::Duration::hours(1);
        let a = SessionDeliveryScope {
            participant_id: actor,
            session_id: SessionId::new(),
            access_expires_at: deadline,
        };
        let b = SessionDeliveryScope {
            session_id: SessionId::new(),
            ..a
        };
        for scope in [a, b] {
            sessions
                .record_with_id(
                    actor,
                    scope.session_id,
                    &hash_token(&scope.session_id.to_string()),
                    None,
                )
                .await
                .unwrap();
        }
        let mut messages = Vec::new();
        for i in 0..3 {
            let msg = MessageRepo::new(pool.clone())
                .insert(NewMessage {
                    room_id: room,
                    sender_id: actor,
                    blocks: vec![Block::text(format!("session body {i}"))],
                    reply_to: None,
                    metadata: serde_json::json!({}),
                    expires_at: None,
                })
                .await
                .unwrap();
            let ordinal = sqlx::query_scalar("SELECT delivery_ordinal FROM messages WHERE id=$1")
                .bind(msg.id.to_uuid())
                .fetch_one(&pool)
                .await
                .unwrap();
            messages.push((msg.id, ordinal));
        }
        let eligibility = crate::DeliveryEligibilityRepo::new(pool.clone())
            .capture(actor, room)
            .await
            .unwrap()
            .unwrap();
        Self {
            pool,
            owner,
            actor,
            workspace,
            room,
            a,
            b,
            messages,
            eligibility,
        }
    }
    pub(crate) fn repo(&self) -> SessionDeliveryCursorRepo {
        SessionDeliveryCursorRepo::new(self.pool.clone())
    }
    pub(super) async fn advance(&self, scope: SessionDeliveryScope, i: usize, seq: i64) -> bool {
        self.repo()
            .advance(
                scope,
                &self.eligibility,
                self.room,
                self.messages[i].0,
                self.messages[i].1,
                seq,
            )
            .await
            .unwrap()
            .advanced()
    }
    pub(crate) async fn count(&self, scope: SessionDeliveryScope) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM session_delivery_cursors WHERE session_id=$1")
            .bind(scope.session_id.to_uuid())
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn two_logins_never_import_each_other_or_legacy_floors() {
    let f = Fixture::new().await;
    let legacy = DeliveryCursorRepo::new(f.pool.clone());
    assert!(legacy
        .advance(f.actor, f.room, f.messages[2].0, f.messages[2].1, 99)
        .await
        .unwrap());
    assert!(f.repo().get(f.a, f.room).await.unwrap().is_none());
    assert!(f.advance(f.a, 2, 10).await);
    assert!(f.repo().get(f.b, f.room).await.unwrap().is_none());
    assert!(f.advance(f.b, 0, 0).await);
    assert_eq!(
        f.repo()
            .get(f.a, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        3
    );
    assert_eq!(
        f.repo()
            .get(f.b, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        1
    );
    assert_eq!(
        legacy.get(f.actor, f.room).await.unwrap().unwrap().last_seq,
        99
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn ordinal_proof_and_monotonic_diagnostics_stay_session_local() {
    let f = Fixture::new().await;
    assert!(!f
        .repo()
        .advance(f.a, &f.eligibility, f.room, f.messages[0].0, 3, 0)
        .await
        .unwrap()
        .advanced());
    assert!(!f
        .repo()
        .advance(f.a, &f.eligibility, f.room, MessageId::new(), 1, 0)
        .await
        .unwrap()
        .advanced());
    assert!(!f
        .repo()
        .advance(f.a, &f.eligibility, f.room, f.messages[0].0, 1, -1)
        .await
        .unwrap()
        .advanced());
    assert!(f.advance(f.a, 2, 10).await);
    assert!(f.advance(f.a, 0, 20).await);
    assert!(!f.advance(f.a, 1, 19).await);
    let cursor = f.repo().get(f.a, f.room).await.unwrap().unwrap();
    assert_eq!(
        (
            cursor.last_delivery_ordinal,
            cursor.last_delivered_message_id,
            cursor.last_seq
        ),
        (3, f.messages[2].0, 20)
    );
    assert!(f.repo().cursors_for(f.b).await.unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn foreign_session_identity_is_rejected_even_for_an_authorized_room_owner() {
    let f = Fixture::new().await;
    let forged = SessionDeliveryScope {
        participant_id: f.owner,
        ..f.a
    };
    assert!(!f.advance(forged, 0, 0).await);
    assert!(f.repo().get(forged, f.room).await.unwrap().is_none());
    let error = sqlx::query("INSERT INTO session_delivery_cursors(participant_id,session_id,room_id,last_delivered_message_id,last_delivery_ordinal) VALUES($1,$2,$3,$4,1)")
        .bind(f.owner.to_uuid()).bind(f.a.session_id.to_uuid()).bind(f.room.to_uuid()).bind(f.messages[0].0.to_uuid())
        .execute(&f.pool).await.unwrap_err();
    assert!(matches!(error, sqlx::Error::Database(ref db) if db.is_foreign_key_violation()));
    assert_eq!(f.count(f.a).await, 0);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn refresh_in_place_keeps_original_session_cursor_and_current_hash() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    let sessions = SessionRepo::new(f.pool.clone());
    let rotated = sessions
        .rotate_refresh_token_in_place(
            f.actor,
            f.a.session_id,
            &hash_token(&f.a.session_id.to_string()),
            &hash_token(&format!("rotated-{}", f.a.session_id)),
            None,
        )
        .await
        .unwrap();
    assert_eq!(rotated, RefreshRotation::Rotated);
    assert!(f.repo().get(f.a, f.room).await.unwrap().is_some());
    assert!(f.advance(f.a, 2, 0).await);
    assert_eq!(
        f.repo()
            .get(f.a, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        3
    );
    assert_eq!(f.count(f.b).await, 0);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn revocation_purges_only_its_session_and_cannot_resurrect_a_floor() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    assert!(f.advance(f.b, 1, 0).await);
    sqlx::query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1")
        .bind(f.a.session_id.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(f.count(f.a).await, 0);
    assert_eq!(f.count(f.b).await, 1);
    assert!(f.repo().get(f.a, f.room).await.unwrap().is_none());
    assert!(!f.advance(f.a, 2, 0).await);
    assert_eq!(f.count(f.a).await, 0);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn canonical_permission_gates_are_rechecked_at_cursor_commit() {
    let mut f = Fixture::new().await;
    sqlx::query("INSERT INTO workspace_deactivations(workspace_id,participant_id,deactivated_by) VALUES($1,$2,$3)")
        .bind(f.workspace.to_uuid()).bind(f.actor.to_uuid()).bind(f.owner.to_uuid()).execute(&f.pool).await.unwrap();
    assert!(!f.advance(f.a, 0, 0).await);
    sqlx::query("DELETE FROM workspace_deactivations WHERE workspace_id=$1 AND participant_id=$2")
        .bind(f.workspace.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE workspaces SET require_2fa=true WHERE id=$1")
        .bind(f.workspace.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(!f.advance(f.a, 0, 0).await);
    sqlx::query("INSERT INTO totp_secrets(participant_id,secret,activated) VALUES($1,'JBSWY3DPEHPK3PXP',true)")
        .bind(f.actor.to_uuid()).execute(&f.pool).await.unwrap();
    // Model a NEW socket's replay after regaining eligibility. The original
    // replay certificate must not be re-used by production or this fixture.
    f.eligibility = crate::DeliveryEligibilityRepo::new(f.pool.clone())
        .capture(f.actor, f.room)
        .await
        .unwrap()
        .unwrap();
    assert!(f.advance(f.a, 0, 0).await);
    sqlx::query("DELETE FROM room_members WHERE room_id=$1 AND participant_id=$2")
        .bind(f.room.to_uuid())
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(!f.advance(f.a, 2, 0).await);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn gdpr_tombstone_explicitly_erases_all_new_private_session_cursors() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    assert!(f.advance(f.b, 1, 0).await);
    assert!(ParticipantRepo::new(f.pool.clone())
        .delete_participant(f.actor)
        .await
        .unwrap());
    assert_eq!(f.count(f.a).await, 0);
    assert_eq!(f.count(f.b).await, 0);
    assert!(!f.advance(f.a, 2, 0).await);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn session_delete_and_room_clear_remove_their_cursor_projections() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    assert!(f.advance(f.b, 1, 0).await);
    sqlx::query("DELETE FROM auth_sessions WHERE id=$1")
        .bind(f.a.session_id.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(f.count(f.a).await, 0);
    assert_eq!(f.count(f.b).await, 1);
    assert_eq!(
        DeliveryCursorRepo::new(f.pool.clone())
            .clear_room(f.room)
            .await
            .unwrap(),
        1
    );
    assert_eq!(f.count(f.b).await, 0);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn blacklisted_current_session_hash_cannot_read_or_advance() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    sqlx::query("INSERT INTO revoked_tokens(token_hash,participant_id) VALUES($1,$2)")
        .bind(hash_token(&f.a.session_id.to_string()))
        .bind(f.actor.to_uuid())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(f.repo().get(f.a, f.room).await.unwrap().is_none());
    assert!(!f.advance(f.a, 2, 0).await);
    assert_eq!(f.count(f.a).await, 1);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn session_room_bound_refuses_new_rows_but_preserves_existing_and_other_login() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    let rooms:Vec<uuid::Uuid> = sqlx::query_scalar("INSERT INTO rooms(id,kind,created_by,workspace_id) SELECT gen_random_uuid(),'group',$1,$2 FROM generate_series(1,511) RETURNING id")
        .bind(f.owner.to_uuid()).bind(f.workspace.to_uuid()).fetch_all(&f.pool).await.unwrap();
    sqlx::query("INSERT INTO room_members(room_id,participant_id,role) SELECT id,$1,'member' FROM rooms WHERE id=ANY($2)")
        .bind(f.actor.to_uuid()).bind(&rooms).execute(&f.pool).await.unwrap();
    sqlx::query("INSERT INTO messages(id,room_id,sender_id,blocks) SELECT gen_random_uuid(),id,$1,'[]'::jsonb FROM rooms WHERE id=ANY($2)")
        .bind(f.actor.to_uuid()).bind(&rooms).execute(&f.pool).await.unwrap();
    sqlx::query("INSERT INTO session_delivery_cursors(participant_id,session_id,room_id,last_delivered_message_id,last_delivery_ordinal) SELECT $1,$2,room_id,id,delivery_ordinal FROM messages WHERE room_id=ANY($3)")
        .bind(f.actor.to_uuid()).bind(f.a.session_id.to_uuid()).bind(&rooms).execute(&f.pool).await.unwrap();
    assert_eq!(f.count(f.a).await, 512);
    let other = RoomRepo::new(f.pool.clone())
        .create_in_workspace_authorized(f.workspace, RoomKind::Group, None, f.owner)
        .await
        .unwrap()
        .id;
    RoomRepo::new(f.pool.clone())
        .add_member(other, f.actor)
        .await
        .unwrap();
    let mid = MessageId::new();
    let ordinal:i64=sqlx::query_scalar("INSERT INTO messages(id,room_id,sender_id,blocks) VALUES($1,$2,$3,'[]'::jsonb) RETURNING delivery_ordinal")
        .bind(mid.to_uuid()).bind(other.to_uuid()).bind(f.actor.to_uuid()).fetch_one(&f.pool).await.unwrap();
    let other_eligibility = crate::DeliveryEligibilityRepo::new(f.pool.clone())
        .capture(f.actor, other)
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        f.repo()
            .advance(f.a, &other_eligibility, other, mid, ordinal, 0)
            .await,
        Err(sqlx::Error::Protocol(_))
    ));
    assert!(f.advance(f.a, 2, 0).await);
    assert!(f
        .repo()
        .advance(f.b, &other_eligibility, other, mid, ordinal, 0)
        .await
        .unwrap()
        .advanced());
    assert_eq!(f.repo().cursors_for(f.a).await.unwrap().len(), 512);
    assert_eq!(f.count(f.a).await, 512);
}

async fn deadline(pool: &PgPool) -> time::OffsetDateTime {
    sqlx::query_scalar("SELECT clock_timestamp() + interval '2 seconds'")
        .fetch_one(pool)
        .await
        .unwrap()
}
async fn expire(pool: &PgPool, deadline: time::OffsetDateTime) {
    for _ in 0..100 {
        let expired: bool = sqlx::query_scalar("SELECT clock_timestamp() > $1")
            .bind(deadline)
            .fetch_one(pool)
            .await
            .unwrap();
        if expired {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("controlled DB deadline was not reached");
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn session_revoked_while_ack_waits_is_not_resurrected() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    let candidate = Candidate::prepare(&f, false).await;
    let candidate_pid = candidate.pid;
    let mut revocation = f.pool.begin().await.unwrap();
    let pid = backend_pid(&mut revocation).await;
    sqlx::query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1")
        .bind(f.a.session_id.to_uuid())
        .execute(&mut *revocation)
        .await
        .unwrap();
    let mut task = candidate.spawn(&f, f.a, 0);
    require_blocked(&f.pool, candidate_pid, pid, "FROM auth_sessions", &mut task).await;
    revocation.commit().await.unwrap();
    assert_eq!(finish(task).await, DeliveryAdvance::InactiveSession);
    assert_eq!(f.count(f.a).await, 0);
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn access_expiry_after_unchanged_session_lock_rollback_refuses_ack() {
    let f = Fixture::new().await;
    let before = floor(&f).await;
    assert!(before.is_none());
    let candidate = Candidate::prepare(&f, false).await;
    let candidate_pid = candidate.pid;
    let mut lock = f.pool.begin().await.unwrap();
    let pid = backend_pid(&mut lock).await;
    sqlx::query("SELECT id FROM auth_sessions WHERE id=$1 FOR UPDATE")
        .bind(f.a.session_id.to_uuid())
        .execute(&mut *lock)
        .await
        .unwrap();
    // Same DB+2s as before, born only after upstream phase setup is complete.
    let scope = SessionDeliveryScope {
        access_expires_at: deadline(&f.pool).await,
        ..f.a
    };
    let mut task = candidate.spawn(&f, scope, 99);
    let state = require_blocked(&f.pool, candidate_pid, pid, "FROM auth_sessions", &mut task).await;
    assert!(state.db_clock < scope.access_expires_at);
    expire(&f.pool, scope.access_expires_at).await;
    still_blocked(
        &f.pool,
        candidate_pid,
        pid,
        "FROM auth_sessions",
        &task,
        scope.access_expires_at,
    )
    .await;
    lock.rollback().await.unwrap();
    assert_eq!(finish(task).await, DeliveryAdvance::InactiveSession);
    assert_eq!(f.count(f.a).await, 0);
    assert_eq!(floor(&f).await, before);
    assert!(
        f.advance(f.a, 2, 99).await,
        "valid public scope must still advance"
    );
}

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn access_expiry_while_waiting_for_cursor_write_rolls_back_candidate() {
    let f = Fixture::new().await;
    assert!(f.advance(f.a, 0, 0).await);
    let before = floor(&f).await;
    assert!(before.is_some());
    // Pre-acquire canonical -> certificate -> session in this SAME candidate
    // tx. No unrelated governance queue can consume the write-expiry scope.
    let candidate = Candidate::prepare(&f, true).await;
    let candidate_pid = candidate.pid;
    let mut lock = f.pool.begin().await.unwrap();
    let pid = backend_pid(&mut lock).await;
    sqlx::query("SELECT room_id FROM session_delivery_cursors WHERE session_id=$1 FOR UPDATE")
        .bind(f.a.session_id.to_uuid())
        .execute(&mut *lock)
        .await
        .unwrap();
    let scope = SessionDeliveryScope {
        access_expires_at: deadline(&f.pool).await,
        ..f.a
    };
    let mut task = candidate.spawn(&f, scope, 99);
    let phase = "INSERT INTO session_delivery_cursors";
    let state = require_blocked(&f.pool, candidate_pid, pid, phase, &mut task).await;
    assert!(state.db_clock < scope.access_expires_at);
    expire(&f.pool, scope.access_expires_at).await;
    still_blocked(
        &f.pool,
        candidate_pid,
        pid,
        phase,
        &task,
        scope.access_expires_at,
    )
    .await;
    assert_eq!(floor(&f).await, before, "old floor while INSERT is waiting");
    lock.rollback().await.unwrap();
    assert_eq!(finish(task).await, DeliveryAdvance::InactiveSession);
    let after = floor(&f).await;
    eprintln!(
        "ACK rollback actor={} session={} before={before:?} after={after:?}",
        f.actor.to_uuid(),
        f.a.session_id.to_uuid()
    );
    assert_eq!(
        after, before,
        "message/ordinal/seq/updated_at must all roll back"
    );
    assert_eq!(
        f.repo()
            .get(f.a, f.room)
            .await
            .unwrap()
            .unwrap()
            .last_delivery_ordinal,
        1
    );
    assert!(
        f.advance(f.a, 2, 99).await,
        "valid public scope must still advance"
    );
}
