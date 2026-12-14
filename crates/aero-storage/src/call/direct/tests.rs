use super::*;
use crate::{DmRepo, WorkspaceRepo};
use sqlx::{postgres::PgPoolOptions, PgPool};

async fn fixture() -> (PgPool, DirectCallSocket, DirectCallSocket, RoomId) {
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .connect(&std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required"))
        .await
        .unwrap();
    let caller = ParticipantId::new();
    let receiver = ParticipantId::new();
    sqlx::query("INSERT INTO participants (id,kind,display_name) VALUES ($1,'human','Caller'),($2,'human','Callee')")
        .bind(caller.to_uuid()).bind(receiver.to_uuid()).execute(&pool).await.unwrap();
    let workspace = WorkspaceRepo::new(pool.clone())
        .create(
            "Direct call".into(),
            format!("direct-call-{caller}"),
            caller,
        )
        .await
        .unwrap()
        .id;
    sqlx::query(
        "INSERT INTO workspace_members (workspace_id,participant_id,role) VALUES ($1,$2,'member')",
    )
    .bind(workspace.to_uuid())
    .bind(receiver.to_uuid())
    .execute(&pool)
    .await
    .unwrap();
    let room = DmRepo::new(pool.clone())
        .find_or_create_in_workspace(workspace, caller, receiver)
        .await
        .unwrap()
        .id;
    (
        pool,
        DirectCallSocket {
            actor: caller,
            socket_id: Uuid::new_v4(),
        },
        DirectCallSocket {
            actor: receiver,
            socket_id: Uuid::new_v4(),
        },
        room,
    )
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn first_acceptance_fences_siblings_and_legacy_signaling() {
    let (pool, caller, first, room) = fixture().await;
    let repo = CallRepo::new(pool);
    let second = DirectCallSocket {
        socket_id: Uuid::new_v4(),
        ..first
    };
    let outbound = repo
        .start_direct_call(caller, room, first.actor, CallKind::Audio, Uuid::new_v4())
        .await
        .unwrap();
    let inbound = DirectCallKey {
        peer_id: caller.actor,
        ..outbound
    };
    assert!(matches!(
        repo.authorize_active(outbound.call_id, caller.actor, room, None, None)
            .await,
        Err(Error::Forbidden(_))
    ));
    assert!(repo
        .authorize_direct_call_ice(caller, outbound)
        .await
        .is_err());
    assert!(repo
        .accept_direct_call(
            first,
            DirectCallKey {
                room_id: RoomId::new(),
                ..inbound
            },
            Uuid::new_v4()
        )
        .await
        .is_err());
    let (a, b) = tokio::join!(
        repo.accept_direct_call(first, inbound, Uuid::new_v4()),
        repo.accept_direct_call(second, inbound, Uuid::new_v4()),
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let (winner, sibling) = if a.is_ok() {
        (first, second)
    } else {
        (second, first)
    };
    assert!(repo
        .authorize_direct_call_ice(sibling, inbound)
        .await
        .is_err());
    assert!(repo
        .end_direct_call(sibling, inbound, "hangup")
        .await
        .is_err());
    repo.authorize_direct_call_ice(winner, inbound)
        .await
        .unwrap();
    repo.disconnect_direct_call(winner, inbound, "disconnected")
        .await
        .unwrap();
    let reason = repo
        .end_direct_call(caller, outbound, "hangup")
        .await
        .unwrap();
    assert_eq!(reason, "disconnected");
    let mut claims = repo.claim_direct_call_terminals().await.unwrap();
    let index = claims
        .iter()
        .position(|claim| claim.call_id() == outbound.call_id)
        .unwrap();
    repo.settle_direct_call_terminal(claims.swap_remove(index), true)
        .await
        .unwrap();
    assert!(!repo
        .claim_direct_call_terminals()
        .await
        .unwrap()
        .iter()
        .any(|claim| claim.call_id() == outbound.call_id));
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn expired_socket_cannot_renew_and_sweeps_create_one_terminal_notice() {
    let (pool, caller, receiver, room) = fixture().await;
    let repo = CallRepo::new(pool.clone());
    let outbound = repo
        .start_direct_call(
            caller,
            room,
            receiver.actor,
            CallKind::Video,
            Uuid::new_v4(),
        )
        .await
        .unwrap();
    let inbound = DirectCallKey {
        peer_id: caller.actor,
        ..outbound
    };
    repo.accept_direct_call(receiver, inbound, Uuid::new_v4())
        .await
        .unwrap();
    repo.renew_direct_call(receiver, inbound).await.unwrap();
    sqlx::query("UPDATE direct_call_ownership SET caller_expires_at = now() - interval '1 second', next_check_at = now() - interval '1 second' WHERE call_id = $1")
        .bind(outbound.call_id.to_uuid()).execute(&pool).await.unwrap();
    assert!(repo.renew_direct_call(caller, outbound).await.is_err());
    let (left, right) = tokio::join!(repo.expire_direct_calls(), repo.expire_direct_calls());
    left.unwrap();
    right.unwrap();
    let state = repo
        .direct_call_state(outbound.call_id)
        .await
        .unwrap()
        .unwrap();
    assert!(state.ended());
    assert_eq!(state.end_reason.as_deref(), Some("timeout"));
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM direct_call_terminal_outbox WHERE call_id = $1")
            .bind(outbound.call_id.to_uuid())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(count, 1);
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn revoked_room_access_still_allows_exact_socket_retirement() {
    let (pool, caller, receiver, room) = fixture().await;
    let repo = CallRepo::new(pool.clone());
    let outbound = repo
        .start_direct_call(
            caller,
            room,
            receiver.actor,
            CallKind::Audio,
            Uuid::new_v4(),
        )
        .await
        .unwrap();
    let inbound = DirectCallKey {
        peer_id: caller.actor,
        ..outbound
    };
    repo.accept_direct_call(receiver, inbound, Uuid::new_v4())
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO workspace_deactivations (workspace_id, participant_id, deactivated_by)
         SELECT workspace_id, $2, $3 FROM rooms WHERE id = $1",
    )
    .bind(room.to_uuid())
    .bind(receiver.actor.to_uuid())
    .bind(caller.actor.to_uuid())
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(
        repo.renew_direct_call(receiver, inbound).await,
        Err(Error::Forbidden(_))
    ));
    assert!(matches!(
        repo.renew_direct_call(caller, outbound).await,
        Err(Error::Forbidden(_))
    ));
    let sibling = DirectCallSocket {
        socket_id: Uuid::new_v4(),
        ..receiver
    };
    assert!(matches!(
        repo.disconnect_direct_call(sibling, inbound, "forbidden")
            .await,
        Err(Error::Forbidden(_))
    ));
    let reason = repo
        .disconnect_direct_call(receiver, inbound, "forbidden")
        .await
        .unwrap();
    assert_eq!(reason, "forbidden");
    let claims = repo.claim_direct_call_terminals().await.unwrap();
    assert!(claims
        .iter()
        .any(|claim| claim.call_id() == outbound.call_id));
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn account_erasure_removes_both_socket_directions_but_keeps_call_history() {
    let (pool, owner, erased, room) = fixture().await;
    let repo = CallRepo::new(pool.clone());
    let active = repo
        .start_direct_call(owner, room, erased.actor, CallKind::Audio, Uuid::new_v4())
        .await
        .unwrap();
    let completed = repo
        .start_direct_call(erased, room, owner.actor, CallKind::Audio, Uuid::new_v4())
        .await
        .unwrap();
    repo.end_direct_call(erased, completed, "canceled")
        .await
        .unwrap();
    let legacy = CallId::new();
    repo.start_authorized(legacy, room, owner.actor, CallKind::Audio, CallMode::P2p)
        .await
        .unwrap();
    assert!(crate::ParticipantRepo::new(pool.clone())
        .delete_participant(erased.actor)
        .await
        .unwrap());

    for (key, reason) in [(active, "forbidden"), (completed, "canceled")] {
        let call = repo.get(key.call_id).await.unwrap().unwrap();
        assert!(call.ended_at.is_some());
        assert_eq!(call.end_reason.as_deref(), Some(reason));
        assert!(repo.direct_call_state(key.call_id).await.unwrap().is_none());
        let surviving_leg_closed: bool = sqlx::query_scalar(
            "SELECT left_at IS NOT NULL FROM call_participants WHERE call_id = $1 AND participant_id = $2",
        )
        .bind(key.call_id.to_uuid())
        .bind(owner.actor.to_uuid())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(surviving_leg_closed);
        let terminal_exists: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM direct_call_terminal_outbox WHERE call_id = $1)",
        )
        .bind(key.call_id.to_uuid())
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(!terminal_exists);
    }
    assert!(repo.get(legacy).await.unwrap().unwrap().ended_at.is_none());
}
