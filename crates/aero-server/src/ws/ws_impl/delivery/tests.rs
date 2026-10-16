use super::{
    forward_live_frame, ConnectionDelivery, DeliveryRoomBarrier, DeliveryScope, LiveGate,
    MAX_DELIVERY_ROOMS,
};
use aero_common::RoomId;
use axum::extract::ws::Message;
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;

#[test]
fn enrollment_is_socket_local_requires_initial_success_and_is_idempotent() {
    let gate: LiveGate = Arc::new(Mutex::new(()));
    let mut first = ConnectionDelivery::new(
        gate.clone(),
        CancellationToken::new(),
        DeliveryScope::Participant,
    );
    let second =
        ConnectionDelivery::new(gate, CancellationToken::new(), DeliveryScope::Participant);
    let old = RoomId::new();
    let new = RoomId::new();
    assert!(!first.needs_enrollment(new).unwrap());
    first.accept_initial(
        &[DeliveryRoomBarrier {
            room_id: old,
            delivery_ordinal: 1,
        }],
        HashMap::default(),
    );
    assert!(!first.needs_enrollment(old).unwrap());
    assert!(first.needs_enrollment(new).unwrap());
    assert!(
        !second.enabled,
        "another socket cannot inherit the first socket's barrier"
    );
    assert!(first.ack_authorized(old));
    assert!(!first.ack_authorized(new));
    assert!(!second.ack_authorized(old));
    first.rooms.insert(new, None);
    assert!(!first.needs_enrollment(new).unwrap());
    assert!(first.ack_authorized(new));
    first.close.cancel();
    assert!(!first.ack_authorized(old));
}

#[test]
fn dynamic_enrollment_has_a_cardinality_bound_but_existing_rooms_still_work() {
    let mut delivery = ConnectionDelivery::new(
        Arc::new(Mutex::new(())),
        CancellationToken::new(),
        DeliveryScope::Participant,
    );
    let rooms: Vec<_> = (0..MAX_DELIVERY_ROOMS)
        .map(|_| DeliveryRoomBarrier {
            room_id: RoomId::new(),
            delivery_ordinal: 0,
        })
        .collect();
    delivery.accept_initial(&rooms, HashMap::default());
    assert!(!delivery.needs_enrollment(rooms[0].room_id).unwrap());
    assert!(matches!(
        delivery.needs_enrollment(RoomId::new()),
        Err(aero_common::Error::RateLimited)
    ));
    assert_eq!(delivery.rooms.len(), MAX_DELIVERY_ROOMS);
}

#[test]
fn session_barrier_without_replay_certificate_never_enrolls_a_room() {
    let participant = aero_common::ParticipantId::new();
    let scope = DeliveryScope::authenticated(participant, Some(aero_common::SessionId::new()), 100)
        .unwrap();
    let mut delivery =
        ConnectionDelivery::new(Arc::new(Mutex::new(())), CancellationToken::new(), scope);
    let room = RoomId::new();
    delivery.accept_initial(
        &[DeliveryRoomBarrier {
            room_id: room,
            delivery_ordinal: 0,
        }],
        HashMap::default(),
    );
    assert!(!delivery.ack_authorized(room));
    assert!(delivery.needs_enrollment(room).unwrap());
    assert!(delivery.rooms.is_empty());
}

#[tokio::test]
async fn live_frames_cannot_overtake_scoped_replay_and_its_barrier() {
    let (tx, mut rx) = mpsc::channel(4);
    let gate = Arc::new(Mutex::new(()));
    let close = CancellationToken::new();
    let guard = gate.lock().await;
    let live = forward_live_frame(&tx, Message::Text("live".into()), &gate, &close);
    tokio::pin!(live);
    assert!(futures::poll!(&mut live).is_pending());
    assert!(
        rx.try_recv().is_err(),
        "the polled live task is actually blocked by the gate"
    );
    tx.send(Message::Text("replay".into())).await.unwrap();
    tx.send(Message::Text("room-ready".into())).await.unwrap();
    assert_eq!(rx.recv().await.unwrap(), Message::Text("replay".into()));
    assert_eq!(rx.recv().await.unwrap(), Message::Text("room-ready".into()));
    assert!(rx.try_recv().is_err());
    drop(guard);
    tokio::time::timeout(std::time::Duration::from_secs(1), live)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(rx.recv().await.unwrap(), Message::Text("live".into()));
}

#[tokio::test]
async fn cancellation_releases_a_gate_waiter_without_sending_live_data() {
    let (tx, mut rx) = mpsc::channel(1);
    let gate = Arc::new(Mutex::new(()));
    let close = CancellationToken::new();
    let _guard = gate.lock().await;
    let live = forward_live_frame(&tx, Message::Text("live".into()), &gate, &close);
    tokio::pin!(live);
    assert!(futures::poll!(&mut live).is_pending());
    close.cancel();
    let result = tokio::time::timeout(std::time::Duration::from_secs(1), live)
        .await
        .unwrap();
    assert!(result.is_err());
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn cancellation_releases_full_output_backpressure_and_the_live_gate() {
    let (tx, mut rx) = mpsc::channel(1);
    let gate = Arc::new(Mutex::new(()));
    let close = CancellationToken::new();
    tx.send(Message::Text("full".into())).await.unwrap();
    let live = forward_live_frame(&tx, Message::Text("live".into()), &gate, &close);
    tokio::pin!(live);
    assert!(futures::poll!(&mut live).is_pending());
    assert!(
        gate.try_lock().is_err(),
        "the polled task owns the gate while output is full"
    );
    close.cancel();
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(1), live)
            .await
            .unwrap()
            .is_err()
    );
    assert_eq!(rx.recv().await.unwrap(), Message::Text("full".into()));
    assert!(rx.try_recv().is_err());
    assert!(gate.try_lock().is_ok());
}
