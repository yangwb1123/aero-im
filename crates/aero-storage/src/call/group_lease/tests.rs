use super::*;
use crate::call::GroupJoinScope;
use crate::{RoomRepo, WorkspaceRepo};
use aero_common::{CallKind, RoomEvent, RoomKind, WorkspaceRole};
use sqlx::PgPool;

async fn room() -> (PgPool, RoomId, ParticipantId, ParticipantId) {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(5)
        .connect(&std::env::var("DATABASE_URL").expect("owned fresh DATABASE_URL required"))
        .await
        .unwrap();
    let owner = ParticipantId::new();
    let peer = ParticipantId::new();
    for actor in [owner, peer] {
        sqlx::query(
            "INSERT INTO participants (id, kind, display_name) VALUES ($1, 'human', 'Group lease')",
        )
        .bind(actor.to_uuid())
        .execute(&pool)
        .await
        .unwrap();
    }
    let workspaces = WorkspaceRepo::new(pool.clone());
    let workspace = workspaces
        .create("Group lease".into(), format!("lease-{owner}"), owner)
        .await
        .unwrap()
        .id;
    workspaces
        .add_member(workspace, peer, WorkspaceRole::Member)
        .await
        .unwrap();
    let rooms = RoomRepo::new(pool.clone());
    let room = rooms
        .create_in_workspace(workspace, RoomKind::Group, Some("Lease room".into()), owner)
        .await
        .unwrap()
        .id;
    rooms.add_member(room, peer).await.unwrap();
    (pool, room, owner, peer)
}

async fn expire(pool: &PgPool, call: CallId, actor: ParticipantId) {
    let result = sqlx::query("UPDATE managed_group_socket_leases SET expires_at = clock_timestamp() - interval '1 second'
        WHERE call_id = $1 AND participant_id = $2")
        .bind(call.to_uuid()).bind(actor.to_uuid()).execute(pool).await.unwrap();
    assert_eq!(result.rows_affected(), 1);
}

async fn notices(pool: &PgPool, call: CallId) -> Vec<(Uuid, i64, Option<i64>, RoomEvent)> {
    let rows: Vec<(Uuid, i64, Option<i64>, serde_json::Value)> = sqlx::query_as(
        "SELECT event.message_id, event.aggregate_version, event.delivery_ordinal, event.payload
         FROM event_outbox event JOIN managed_group_calls managed ON event.message_id = managed.control_aggregate_id
         WHERE managed.call_id = $1 AND event.event_kind = 'call_control' ORDER BY event.aggregate_version",
    ).bind(call.to_uuid()).fetch_all(pool).await.unwrap();
    rows.into_iter()
        .map(|(aggregate, version, ordinal, payload)| {
            (
                aggregate,
                version,
                ordinal,
                serde_json::from_value(payload).unwrap(),
            )
        })
        .collect()
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn expires_one_leg_and_rejoins_with_a_new_generation_before_final_end() {
    let (pool, room, owner, peer) = room().await;
    let repo = CallRepo::new(pool.clone());
    let call = CallId::new();
    let owner_socket = Uuid::new_v4();
    let peer_socket = Uuid::new_v4();
    let (_, owner_gen) = repo
        .start_room_sfu_authorized(owner, room, call, CallKind::Audio, owner_socket)
        .await
        .unwrap();
    let (_, peer_gen) = repo
        .join_participant_authorized_generation_scoped(
            call,
            peer,
            room,
            CallKind::Audio,
            GroupJoinScope::Existing(peer_socket),
        )
        .await
        .unwrap();
    assert!(matches!(
        repo.renew_group_socket(call, room, owner, owner_gen, peer_socket)
            .await,
        Err(Error::Conflict(_))
    ));
    assert!(repo
        .retire_group_socket(call, owner, owner_gen, peer_socket)
        .await
        .unwrap()
        .is_none());
    assert!(repo
        .renew_group_socket(call, room, owner, owner_gen, owner_socket)
        .await
        .is_ok());
    expire(&pool, call, owner).await;
    assert!(matches!(
        repo.renew_group_socket(call, room, owner, owner_gen, owner_socket)
            .await,
        Err(Error::Conflict(_))
    ));
    assert!(!repo
        .sfu_media_leg_is_current(call, owner, owner_gen)
        .await
        .unwrap());
    assert!(repo
        .sfu_media_leg_is_current(call, peer, peer_gen)
        .await
        .unwrap());
    assert_eq!(
        repo.list_active_sfu_for_room(peer, room).await.unwrap()[0].id,
        call
    );

    repo.expire_group_socket_leases().await.unwrap();
    assert!(repo.get(call).await.unwrap().unwrap().ended_at.is_none());
    let rows = notices(&pool, call).await;
    let [(
        aggregate,
        1,
        None,
        RoomEvent::Call(CallEvent::SfuPublisher {
            call_id,
            publisher,
            active: false,
            leg_generation,
            ..
        }),
    )] = rows.as_slice()
    else {
        panic!("expected one generation-bound departure, got {rows:?}")
    };
    assert_eq!(
        (*call_id, publisher.participant, *leg_generation),
        (call, owner, owner_gen)
    );
    assert_ne!(*aggregate, call.to_uuid());

    // Published-row collection must never reset this independent aggregate.
    sqlx::query("DELETE FROM event_outbox WHERE message_id = $1 AND event_kind = 'call_control'")
        .bind(aggregate)
        .execute(&pool)
        .await
        .unwrap();
    let replacement = Uuid::new_v4();
    let (_, new_gen) = repo
        .join_participant_authorized_generation_scoped(
            call,
            owner,
            room,
            CallKind::Audio,
            GroupJoinScope::Existing(replacement),
        )
        .await
        .unwrap();
    assert!(new_gen > owner_gen);
    assert!(repo
        .retire_group(call, owner, owner_gen, Retirement::Expired(owner_socket))
        .await
        .unwrap()
        .is_none());
    assert!(repo
        .sfu_media_leg_is_current(call, owner, new_gen)
        .await
        .unwrap());

    repo.retire_group_socket(call, peer, peer_gen, peer_socket)
        .await
        .unwrap();
    expire(&pool, call, owner).await;
    assert!(repo
        .list_active_sfu_for_room(peer, room)
        .await
        .unwrap()
        .is_empty());
    assert!(matches!(
        repo.join_participant_authorized_generation_scoped(
            call,
            peer,
            room,
            CallKind::Audio,
            GroupJoinScope::Existing(peer_socket),
        )
        .await,
        Err(Error::Conflict(_))
    ));
    let (one, two) = tokio::join!(
        repo.expire_group_socket_leases(),
        repo.expire_group_socket_leases()
    );
    one.unwrap();
    two.unwrap();
    let terminal = repo.get(call).await.unwrap().unwrap();
    assert!(terminal.ended_at.is_some());
    assert_eq!(terminal.end_reason.as_deref(), Some("disconnected"));
    let events = notices(&pool, call).await;
    assert_eq!(
        events
            .iter()
            .map(|row| (row.0, row.1, row.2))
            .collect::<Vec<_>>(),
        vec![(*aggregate, 2, None), (*aggregate, 3, None)]
    );
    assert!(
        matches!(&events[1].3, RoomEvent::Call(CallEvent::End { call_id, reason, .. }) if *call_id == call && reason == "disconnected")
    );
}

#[tokio::test]
#[ignore = "requires owned fresh Postgres with all migrations"]
async fn sweeper_skips_locked_aggregate_and_rechecks_after_a_concurrent_renewal() {
    let (pool, room, owner, _) = room().await;
    let repo = CallRepo::new(pool.clone());
    let call = CallId::new();
    let socket = Uuid::new_v4();
    let (_, generation) = repo
        .start_room_sfu_authorized(owner, room, call, CallKind::Audio, socket)
        .await
        .unwrap();
    expire(&pool, call, owner).await;
    let mut blocker = pool.begin().await.unwrap();
    assert_eq!(
        lock_call(&mut blocker, call, false).await.unwrap(),
        Some((room, true))
    );
    tokio::time::timeout(Duration::from_secs(2), repo.expire_group_socket_leases())
        .await
        .expect("sweeper must not wait on a locked aggregate")
        .unwrap();
    bind_group_socket_in_tx(&mut blocker, call, owner, generation, socket)
        .await
        .unwrap();
    blocker.commit().await.unwrap();
    let stale = repo
        .retire_group(call, owner, generation, Retirement::Expired(socket))
        .await
        .unwrap();
    assert!(stale.is_none());
    assert!(repo
        .sfu_media_leg_is_current(call, owner, generation)
        .await
        .unwrap());
    assert!(notices(&pool, call).await.is_empty());
}
