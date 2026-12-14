use super::*;
use aero_common::CallId;

/// Build a registered connection with a bounded queue of `cap` slots.
/// Returns the sender handle (as the Hub stores it) and the receiver so the
/// test can drain / leave it stalled.
fn make_conn(
    cap: usize,
) -> (
    WsSender,
    mpsc::Receiver<axum::extract::ws::Message>,
    CancellationToken,
) {
    let (tx, rx) = mpsc::channel(cap);
    let close = CancellationToken::new();
    (WsSender::new(tx, close.clone()), rx, close)
}

#[test]
fn direct_call_live_payloads_require_opt_in_and_honor_the_exact_socket() {
    let hub = Hub::default();
    let actor = ParticipantId::new();
    let (owner, mut owner_rx, _) = make_conn(2);
    let (other, mut other_rx, _) = make_conn(2);
    let (legacy, mut legacy_rx, _) = make_conn(2);
    let id = owner.socket_id();
    hub.register(actor, owner.with_direct_call(true));
    hub.register(actor, other.with_direct_call(true));
    hub.register(actor, legacy);

    hub.fan_out_direct(actor, "invite".into(), None, None, false);
    assert_eq!(
        owner_rx.try_recv().unwrap(),
        axum::extract::ws::Message::Text("invite".into())
    );
    assert!(other_rx.try_recv().is_ok());
    assert!(legacy_rx.try_recv().is_err());
    hub.fan_out_direct(actor, "answer".into(), Some(id), None, false);
    assert_eq!(
        owner_rx.try_recv().unwrap(),
        axum::extract::ws::Message::Text("answer".into())
    );
    assert!(other_rx.try_recv().is_err());
    assert!(legacy_rx.try_recv().is_err());

    hub.fan_out_raw(&[actor], "ordinary room event");
    assert!(owner_rx.try_recv().is_ok());
    assert!(other_rx.try_recv().is_ok());
    assert!(legacy_rx.try_recv().is_ok());
}

#[test]
fn direct_call_terminal_retires_only_a_saturated_owner_even_in_drop_only_mode() {
    let hub = Hub::default();
    let actor = ParticipantId::new();
    let (owner, _owner_rx, close_owner) = make_conn(1);
    let (sibling, mut sibling_rx, close_sibling) = make_conn(2);
    let id = owner.socket_id();
    hub.register(actor, owner.with_direct_call(true));
    hub.register(actor, sibling.with_direct_call(true));

    hub.fan_out_direct(actor, "first".into(), Some(id), None, false);
    hub.fan_out_raw(&[actor], "room frame on a full queue");
    assert!(!close_owner.is_cancelled());
    hub.fan_out_direct(actor, "ended".into(), Some(id), None, true);
    assert!(close_owner.is_cancelled());
    assert!(!close_sibling.is_cancelled());
    assert!(sibling_rx.try_recv().is_ok());
    assert!(sibling_rx.try_recv().is_err());
}

#[test]
fn group_call_access_loss_only_notifies_the_enrolled_socket() {
    let hub = Hub::default();
    let actor = ParticipantId::new();
    let (owner, mut owner_rx, close_owner) = make_conn(1);
    let (sibling, mut sibling_rx, close_sibling) = make_conn(2);
    let socket = owner.socket_id();
    hub.register(actor, owner);
    hub.register(actor, sibling.with_direct_call(true));

    hub.fan_out_group_owner(actor, socket, "revoked".into());
    assert_eq!(
        owner_rx.try_recv().unwrap(),
        axum::extract::ws::Message::Text("revoked".into())
    );
    assert!(sibling_rx.try_recv().is_err());
    hub.fan_out_raw(&[actor], "fill owner queue");
    hub.fan_out_group_owner(actor, socket, "terminal".into());
    assert!(close_owner.is_cancelled());
    assert!(!close_sibling.is_cancelled());
    assert!(sibling_rx.try_recv().is_ok());
    assert!(sibling_rx.try_recv().is_err());
}

fn make_session_conn(
    cap: usize,
    session_id: SessionId,
) -> (
    WsSender,
    mpsc::Receiver<axum::extract::ws::Message>,
    CancellationToken,
) {
    let (tx, rx) = mpsc::channel(cap);
    let close = CancellationToken::new();
    (
        WsSender::for_session(tx, close.clone(), session_id),
        rx,
        close,
    )
}

/// Read the unlabeled `aero_ws_connections` gauge value from a *specific*
/// registry's exposition. The WS-gauge tests inject a fresh registry so they
/// can assert absolute values without racing the process-global gauge that
/// every other connection test mutates in parallel.
fn ws_gauge_in(registry: &aero_common::metrics::Registry) -> f64 {
    let out = registry.render_prometheus();
    for line in out.lines() {
        if let Some(rest) = line.strip_prefix(&format!("{} ", names::WS_CONNECTIONS)) {
            return rest.trim().parse().unwrap_or(0.0);
        }
    }
    0.0
}

#[test]
fn call_roster_join_returns_existing_and_dedups() {
    let hub = Hub::default();
    let call = CallId::new();
    let a = ParticipantId::new();
    let b = ParticipantId::new();

    // First joiner sees nobody.
    assert!(hub.call_join(call, a).is_empty());
    // Second joiner sees the first.
    assert_eq!(hub.call_join(call, b), vec![a]);
    // Re-joining is idempotent and still reports the others.
    assert_eq!(hub.call_join(call, a), vec![b]);
    assert_eq!(hub.call_members(call).len(), 2);

    hub.call_leave(call, a);
    assert_eq!(hub.call_members(call), vec![b]);
    // Last leaver drops the roster entirely.
    hub.call_leave(call, b);
    assert!(hub.call_members(call).is_empty());
}

#[test]
fn call_end_clears_forward_and_reverse_rosters_idempotently() {
    let hub = Hub::default();
    let call = CallId::new();
    let other_call = CallId::new();
    let a = ParticipantId::new();
    let b = ParticipantId::new();

    hub.call_join(call, a);
    hub.call_join(call, b);
    hub.call_join(other_call, a);

    let mut ended = hub.call_end(call);
    ended.sort();
    let mut expected = vec![a, b];
    expected.sort();
    assert_eq!(ended, expected);
    assert!(hub.call_members(call).is_empty());
    assert_eq!(hub.call_members(other_call), vec![a]);
    assert!(!hub
        .subs
        .get(&a)
        .expect("other call keeps reverse entry")
        .calls
        .contains(&call));
    assert!(
        hub.subs.get(&b).is_none(),
        "participant with no remaining subscriptions is evicted"
    );
    assert!(hub.call_end(call).is_empty());
}

#[test]
fn unregister_one_of_two_sockets_keeps_subscriptions() {
    // Multi-device: closing one socket must NOT tear down the participant's
    // room subscription while another socket is still open (ROADMAP 方向一).
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let room = RoomId::new();
    let (tx1, _rx1, _c1) = make_conn(8);
    let (tx2, mut rx2, _c2) = make_conn(8);
    hub.register(pid, tx1.clone());
    hub.register(pid, tx2);
    hub.join_room(room, pid);
    assert!(hub.rooms.get(&room).is_some_and(|e| e.contains(&pid)));

    // Close the FIRST socket (the "phone").
    assert!(!hub.unregister(pid, &tx1));
    assert_eq!(
        hub.conns.get(&pid).map(|e| e.len()),
        Some(1),
        "one socket remains"
    );
    assert!(
        hub.rooms.get(&room).is_some_and(|e| e.contains(&pid)),
        "the still-open desktop socket must keep its room subscription"
    );
    // And the remaining socket still receives room fan-out.
    hub.fan_out_raw(&[pid], "still-here");
    assert_eq!(drain_text(&mut rx2), vec!["still-here".to_owned()]);

    // Close the LAST socket → subscription is torn down.
    let tx2_again = hub.conns.get(&pid).unwrap()[0].clone();
    assert!(hub.unregister(pid, &tx2_again));
    assert!(hub.conns.get(&pid).is_none(), "no sockets left");
    assert!(
        !hub.rooms.get(&room).is_some_and(|e| e.contains(&pid)),
        "last socket closing tears down the room subscription"
    );
}

#[test]
fn concurrent_last_unregister_preserves_new_connection_and_subscriptions() {
    let hub = Arc::new(Hub::default());
    let pid = ParticipantId::new();
    let room = RoomId::new();
    let stream = Ulid::new();
    let call = CallId::new();
    let (old_tx, _old_rx, _) = make_conn(8);
    let (new_tx, _new_rx, _) = make_conn(8);
    hub.register(pid, old_tx.clone());
    hub.join_room(room, pid);
    hub.watch_stream(stream, pid);
    hub.call_join(call, pid);
    let guard = hub.participant_locks.lock(pid);
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let unregister_hub = Arc::clone(&hub);
    let unregister_started = started_tx.clone();
    let unregister = std::thread::spawn(move || {
        unregister_started.send(()).unwrap();
        unregister_hub.unregister(pid, &old_tx)
    });
    let register_hub = Arc::clone(&hub);
    let register_tx = new_tx.clone();
    let register = std::thread::spawn(move || {
        started_tx.send(()).unwrap();
        register_hub.register(pid, register_tx);
        register_hub.join_room(room, pid);
        register_hub.watch_stream(stream, pid);
        register_hub.call_join(call, pid);
    });
    started_rx.recv().unwrap();
    started_rx.recv().unwrap();
    assert_eq!(hub.conns.get(&pid).map(|entry| entry.len()), Some(1));
    drop(guard);
    unregister.join().unwrap();
    register.join().unwrap();
    let connections = hub.conns.get(&pid).expect("new socket survives");
    assert_eq!(connections.len(), 1);
    assert!(connections[0].same_channel(&new_tx));
    assert_eq!(hub.room_members_online(room), vec![pid]);
    assert_eq!(hub.stream_watchers(stream), vec![pid]);
    assert_eq!(hub.call_members(call), vec![pid]);
    let subscriptions = hub.subs.get(&pid).expect("new subscriptions survive");
    assert!(subscriptions.rooms.contains(&room));
    assert!(subscriptions.streams.contains(&stream));
    assert!(subscriptions.calls.contains(&call));
}

#[test]
fn disconnect_session_closes_only_matching_tabs() {
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let other_pid = ParticipantId::new();
    let target = SessionId::new();
    let keep = SessionId::new();
    let (target_a, _rx_a, close_a) = make_session_conn(8, target);
    let (target_b, _rx_b, close_b) = make_session_conn(8, target);
    let (kept, _rx_keep, close_keep) = make_session_conn(8, keep);
    let (legacy, _rx_legacy, close_legacy) = make_conn(8);
    let (other, _rx_other, close_other) = make_session_conn(8, target);

    hub.register(pid, target_a);
    hub.register(pid, target_b);
    hub.register(pid, kept);
    hub.register(pid, legacy);
    hub.register(other_pid, other);

    assert_eq!(hub.disconnect_session(pid, target), 2);
    assert!(close_a.is_cancelled());
    assert!(close_b.is_cancelled());
    assert!(!close_keep.is_cancelled());
    assert!(!close_legacy.is_cancelled());
    assert!(!close_other.is_cancelled());
}

#[test]
fn participant_and_other_session_disconnects_are_fail_safe() {
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let keep = SessionId::new();
    let revoke = SessionId::new();
    let (kept, _rx_keep, close_keep) = make_session_conn(8, keep);
    let (revoked, _rx_revoke, close_revoke) = make_session_conn(8, revoke);
    let (legacy, _rx_legacy, close_legacy) = make_conn(8);

    hub.register(pid, kept);
    hub.register(pid, revoked);
    hub.register(pid, legacy);

    assert_eq!(hub.disconnect_other_sessions(pid, keep), 2);
    assert!(!close_keep.is_cancelled());
    assert!(close_revoke.is_cancelled());
    assert!(close_legacy.is_cancelled());

    assert_eq!(hub.disconnect_participant(pid), 3);
    assert!(close_keep.is_cancelled());
}

#[test]
fn fan_out_delivers_to_registered_connection() {
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let (tx, mut rx, _close) = make_conn(8);
    hub.register(pid, tx);

    hub.fan_out_raw(&[pid], "hello");
    match rx.try_recv() {
        Ok(axum::extract::ws::Message::Text(t)) => assert_eq!(t, "hello"),
        other => panic!("expected text frame, got {other:?}"),
    }
}

#[test]
fn full_queue_drops_frame_when_disconnect_disabled() {
    let cfg = WsConfig {
        send_queue_capacity: 2,
        disconnect_on_full: false,
    };
    let hub = Hub::with_ws_config(cfg);
    let pid = ParticipantId::new();
    let (tx, _rx, close) = make_conn(2); // never drained → fills up

    hub.register(pid, tx);
    // Capacity 2: first two land, the rest are dropped — never blocks.
    hub.fan_out_raw(&[pid], "a");
    hub.fan_out_raw(&[pid], "b");
    hub.fan_out_raw(&[pid], "c"); // dropped
    hub.fan_out_raw(&[pid], "d"); // dropped

    // Drop-only policy: the connection is NOT torn down or pruned.
    assert!(!close.is_cancelled());
    assert_eq!(hub.conns.get(&pid).map(|e| e.len()), Some(1));
}

/// Drain every immediately-available frame as text.
fn drain_text(rx: &mut mpsc::Receiver<axum::extract::ws::Message>) -> Vec<String> {
    let mut out = Vec::new();
    while let Ok(axum::extract::ws::Message::Text(t)) = rx.try_recv() {
        out.push(t);
    }
    out
}

#[test]
fn loss_episode_emits_exactly_one_resync_once_capacity_returns() {
    let cfg = WsConfig {
        send_queue_capacity: 2,
        disconnect_on_full: false,
    };
    let hub = Hub::with_ws_config(cfg);
    let pid = ParticipantId::new();
    let (tx, mut rx, close) = make_conn(2);
    hub.register(pid, tx);

    // Fill the queue, then drop two frames → one loss episode opens.
    hub.fan_out_raw(&[pid], "a");
    hub.fan_out_raw(&[pid], "b");
    hub.fan_out_raw(&[pid], "dropped-1");
    hub.fan_out_raw(&[pid], "dropped-2");
    assert_eq!(
        drain_text(&mut rx),
        vec!["a", "b"],
        "no resync while still lossy"
    );

    // Capacity is back: the marker is a fence before the first post-loss
    // frame, so that frame cannot be ACKed before catch-up starts.
    hub.fan_out_raw(&[pid], "c");
    assert_eq!(
        drain_text(&mut rx),
        vec![super::RESYNC_FRAME.to_owned(), "c".to_owned()],
        "one resync fence precedes the first post-loss frame"
    );

    // Healthy again: subsequent deliveries carry no further resync.
    hub.fan_out_raw(&[pid], "d");
    assert_eq!(drain_text(&mut rx), vec!["d"]);

    // A NEW episode re-arms the marker.
    hub.fan_out_raw(&[pid], "e");
    hub.fan_out_raw(&[pid], "f");
    hub.fan_out_raw(&[pid], "dropped-3");
    assert_eq!(drain_text(&mut rx), vec!["e", "f"]);
    hub.fan_out_raw(&[pid], "g");
    assert_eq!(
        drain_text(&mut rx),
        vec![super::RESYNC_FRAME.to_owned(), "g".to_owned()],
        "each loss episode ends with its own single resync"
    );
    // Drop-only mode never tears the connection down.
    assert!(!close.is_cancelled());
}

#[test]
fn frame_dropped_behind_last_slot_fence_reopens_loss_episode() {
    // When the marker consumes the LAST slot, the following live frame must
    // drop and open a new episode rather than slip ahead of catch-up.
    let cfg = WsConfig {
        send_queue_capacity: 2,
        disconnect_on_full: false,
    };
    let hub = Hub::with_ws_config(cfg);
    let pid = ParticipantId::new();
    let (tx, mut rx, _close) = make_conn(2);
    hub.register(pid, tx);

    hub.fan_out_raw(&[pid], "a");
    hub.fan_out_raw(&[pid], "b"); // queue full: [a, b]
    hub.fan_out_raw(&[pid], "dropped"); // opens the episode
                                        // Drain only ONE frame, leaving exactly one free slot.
    assert!(matches!(rx.try_recv(), Ok(axum::extract::ws::Message::Text(t)) if t == "a"));

    // The fence takes the last slot; `c` drops and reopens the episode.
    hub.fan_out_raw(&[pid], "c");
    assert_eq!(
        drain_text(&mut rx),
        vec!["b".to_owned(), super::RESYNC_FRAME.to_owned()],
        "the delivery fence is never ordered behind a post-loss frame"
    );

    // The next delivery receives a fresh fence for `c`'s loss episode.
    hub.fan_out_raw(&[pid], "d");
    assert_eq!(
        drain_text(&mut rx),
        vec![super::RESYNC_FRAME.to_owned(), "d".to_owned()]
    );
}

#[test]
fn disconnect_mode_does_not_emit_resync() {
    // disconnect_on_full self-heals via the reconnect `?since=` backfill, so
    // no resync marker must ever be produced there (the connection is gone).
    let cfg = WsConfig {
        send_queue_capacity: 1,
        disconnect_on_full: true,
    };
    let hub = Hub::with_ws_config(cfg);
    let pid = ParticipantId::new();
    let (tx, mut rx, close) = make_conn(1);
    hub.register(pid, tx);

    hub.fan_out_raw(&[pid], "a");
    hub.fan_out_raw(&[pid], "overflow"); // full → evict
    assert!(close.is_cancelled());
    assert_eq!(
        drain_text(&mut rx),
        vec!["a"],
        "no resync marker in disconnect mode"
    );
}

#[test]
fn full_queue_disconnects_and_prunes_laggy_client() {
    let cfg = WsConfig {
        send_queue_capacity: 1,
        disconnect_on_full: true,
    };
    let hub = Hub::with_ws_config(cfg);
    let pid = ParticipantId::new();
    let (tx, _rx, close) = make_conn(1); // stalled consumer

    hub.register(pid, tx);
    hub.fan_out_raw(&[pid], "fills the single slot");
    // Next frame finds the queue full → disconnect + prune.
    hub.fan_out_raw(&[pid], "overflow");

    assert!(
        close.is_cancelled(),
        "laggy client should be signalled to close"
    );
    assert!(
        hub.conns.get(&pid).is_none(),
        "laggy connection should be pruned"
    );
}

#[test]
fn closed_receiver_is_reaped_on_fan_out() {
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let (tx, rx, _close) = make_conn(4);
    hub.register(pid, tx);
    drop(rx); // receiver gone → channel closed

    hub.fan_out_raw(&[pid], "anything");
    assert!(
        hub.conns.get(&pid).is_none(),
        "closed connection should be reaped"
    );
}

#[test]
fn unregister_removes_only_the_matching_connection_then_purges_on_membership() {
    // Multiple devices share one participant entry. `unregister` removes the
    // specific connection by channel identity; the *other* connection's
    // handle is left intact.
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let (tx1, _rx1, _c1) = make_conn(4);
    let (tx2, _rx2, _c2) = make_conn(4);
    hub.register(pid, tx1.clone());
    hub.register(pid, tx2.clone());
    assert_eq!(hub.conns.get(&pid).map(|e| e.len()), Some(2));

    hub.unregister(pid, &tx1);
    // Only tx1 was removed; tx2 remains registered.
    assert_eq!(hub.conns.get(&pid).map(|e| e.len()), Some(1));

    hub.unregister(pid, &tx2);
    // Last connection gone → participant key dropped entirely.
    assert!(hub.conns.get(&pid).is_none());
}

#[test]
fn unregister_purges_participant_from_memberships_and_reverse_index() {
    // Behaviour parity with the original global scan: a disconnect removes
    // the participant from every room/stream/call it had joined.
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let room = RoomId::new();
    let (tx, _rx, _c) = make_conn(4);
    hub.register(pid, tx.clone());
    hub.join_room(room, pid);
    assert_eq!(hub.room_members_online(room), vec![pid]);
    assert!(hub.subs.contains_key(&pid));

    hub.unregister(pid, &tx);
    assert!(hub.room_members_online(room).is_empty());
    assert!(!hub.subs.contains_key(&pid));
}

#[test]
fn unregister_cleans_rooms_streams_and_calls_via_reverse_index() {
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let other = ParticipantId::new();
    let room = RoomId::new();
    let stream = Ulid::new();
    let call = CallId::new();

    let (tx, _rx, _c) = make_conn(4);
    hub.register(pid, tx.clone());
    // A second participant shares each forward set, so entries must survive.
    let (tx_o, _rx_o, _c_o) = make_conn(4);
    hub.register(other, tx_o);

    hub.join_room(room, pid);
    hub.join_room(room, other);
    hub.watch_stream(stream, pid);
    hub.watch_stream(stream, other);
    hub.call_join(call, pid);
    hub.call_join(call, other);

    hub.unregister(pid, &tx);

    // pid is gone from every forward set...
    assert_eq!(hub.room_members_online(room), vec![other]);
    assert_eq!(hub.stream_watchers(stream), vec![other]);
    assert_eq!(hub.call_members(call), vec![other]);
    // ...and its reverse index entry is removed entirely.
    assert!(!hub.subs.contains_key(&pid));
    // The sharing participant's subscriptions are untouched.
    assert!(hub.subs.contains_key(&other));
}

#[test]
fn last_leaver_drops_forward_entries_entirely() {
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let room = RoomId::new();
    let stream = Ulid::new();
    let call = CallId::new();
    let (tx, _rx, _c) = make_conn(4);
    hub.register(pid, tx.clone());

    hub.join_room(room, pid);
    hub.watch_stream(stream, pid);
    hub.call_join(call, pid);

    hub.unregister(pid, &tx);

    // With nobody left, the forward maps drop the keys entirely (no empty Vecs).
    assert!(hub.rooms.get(&room).is_none());
    assert!(hub.stream_watchers.get(&stream).is_none());
    assert!(hub.call_rosters.get(&call).is_none());
}

#[test]
fn explicit_unwatch_and_leave_update_reverse_index() {
    let hub = Hub::default();
    let pid = ParticipantId::new();
    let stream = Ulid::new();
    let call = CallId::new();
    let (tx, _rx, _c) = make_conn(4);
    hub.register(pid, tx);

    hub.watch_stream(stream, pid);
    hub.call_join(call, pid);
    assert!(hub.subs.contains_key(&pid));

    hub.unwatch_stream(stream, pid);
    // Still has the call subscription.
    assert!(hub.subs.contains_key(&pid));
    hub.call_leave(call, pid);
    // Now empty → reverse-index entry pruned.
    assert!(!hub.subs.contains_key(&pid));
    assert!(hub.stream_watchers(stream).is_empty());
    assert!(hub.call_members(call).is_empty());
}

#[test]
fn ws_gauge_tracks_register_and_unregister() {
    // Fresh registry ⇒ isolated, absolute assertions (starts at 0).
    let reg = Arc::new(aero_common::metrics::Registry::new());
    let hub = Hub::with_metrics_registry(WsConfig::default(), reg.clone());
    let pid = ParticipantId::new();
    let (tx, _rx, _c) = make_conn(4);

    assert!((ws_gauge_in(&reg) - 0.0).abs() < 1e-9, "starts at 0");
    hub.register(pid, tx.clone());
    assert!((ws_gauge_in(&reg) - 1.0).abs() < 1e-9, "register ⇒ +1");

    hub.unregister(pid, &tx);
    assert!(
        (ws_gauge_in(&reg) - 0.0).abs() < 1e-9,
        "unregister ⇒ back to 0"
    );
}

#[test]
fn ws_gauge_counts_each_connection_for_multi_device() {
    // Two devices for one participant ⇒ gauge counts *connections* (2),
    // matching one inc per register and one dec per unregister.
    let reg = Arc::new(aero_common::metrics::Registry::new());
    let hub = Hub::with_metrics_registry(WsConfig::default(), reg.clone());
    let pid = ParticipantId::new();
    let (tx1, _rx1, _c1) = make_conn(4);
    let (tx2, _rx2, _c2) = make_conn(4);

    hub.register(pid, tx1.clone());
    hub.register(pid, tx2.clone());
    assert!((ws_gauge_in(&reg) - 2.0).abs() < 1e-9, "two conns ⇒ 2");

    hub.unregister(pid, &tx1);
    assert!((ws_gauge_in(&reg) - 1.0).abs() < 1e-9, "one left ⇒ 1");
    hub.unregister(pid, &tx2);
    assert!((ws_gauge_in(&reg) - 0.0).abs() < 1e-9, "both gone ⇒ 0");
}

#[test]
fn ws_gauge_idempotent_when_unregistering_already_pruned_conn() {
    // A laggy client pruned by fan_out_raw decrements the gauge once; the
    // socket task's later `unregister` must NOT double-decrement.
    let reg = Arc::new(aero_common::metrics::Registry::new());
    let cfg = WsConfig {
        send_queue_capacity: 1,
        disconnect_on_full: true,
    };
    let hub = Hub::with_metrics_registry(cfg, reg.clone());
    let pid = ParticipantId::new();
    let (tx, _rx, _close) = make_conn(1); // stalled consumer

    hub.register(pid, tx.clone());
    assert!((ws_gauge_in(&reg) - 1.0).abs() < 1e-9);

    hub.fan_out_raw(&[pid], "fills the single slot");
    hub.fan_out_raw(&[pid], "overflow"); // full → evict + prune (gauge -1)
    assert!(
        (ws_gauge_in(&reg) - 0.0).abs() < 1e-9,
        "eviction ⇒ back to 0"
    );

    // The connection is already gone; unregister finds nothing to remove and
    // therefore does not decrement again (no negative gauge).
    hub.unregister(pid, &tx);
    assert!(
        (ws_gauge_in(&reg) - 0.0).abs() < 1e-9,
        "unregister of an already-pruned conn must not double-decrement"
    );
}
