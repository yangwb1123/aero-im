//! Connection tasks, bounded output queues, expiry and generation-fenced cleanup.

use super::{
    backfill::{backfill_from_cursors, backfill_since},
    delivery::{forward_live_frame, ConnectionDelivery, DeliveryScope},
    frame, server_shutdown_close_frame, sfu, AeroError, AppState, CallId, Message, MessageId,
    ParticipantId, ServerFrame, SessionId, WsSender, SERVER_SHUTDOWN_CLOSE_TIMEOUT,
    SESSION_RECHECK_INTERVAL, WS_CAPABILITIES,
};
use futures::{SinkExt, StreamExt};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, instrument, warn};

#[instrument(skip(socket, state, since), fields(%pid))]
// Internal handler with a fixed signature; grouping params into a struct would
// churn every call site for no behavioral gain.
#[allow(clippy::too_many_arguments)]
pub(super) async fn run_socket(
    socket: axum::extract::ws::WebSocket,
    state: AppState,
    pid: ParticipantId,
    session_id: Option<SessionId>,
    access_exp: u64,
    since: Option<MessageId>,
    summarize: bool,
    cursor_mode: Option<DeliveryScope>,
) {
    let (mut sender, mut receiver) = socket.split();
    // `tx` is the ordered socket-output queue. Hub traffic is deliberately
    // registered on a separate bounded queue (`live_tx`) until reconnect
    // backfill has crossed its DeliveryReady barrier. Otherwise a NATS event can
    // race the async history queries and reach the browser ahead of older replay
    // frames, letting the browser persist an ACK past content it has not applied.
    //
    // Both queues are bounded: a slow/stalled client (or an exceptionally busy
    // room while backfill is running) can never grow memory without limit. Hub's
    // existing full-queue policy still drops/evicts through the shared `close`.
    let (tx, mut rx) = mpsc::channel::<Message>(state.ws_config.send_queue_capacity);
    let (live_tx, mut live_rx) = mpsc::channel::<Message>(state.ws_config.send_queue_capacity);
    let close = CancellationToken::new();
    let live_gate = Arc::new(Mutex::new(()));
    let registered = match session_id {
        Some(session_id) => WsSender::for_session(live_tx, close.clone(), session_id),
        None => WsSender::new(live_tx, close.clone()),
    };
    state.hub.register(pid, registered.clone());
    let now = u64::try_from(time::OffsetDateTime::now_utc().unix_timestamp()).unwrap_or(0);
    let expires_in = std::time::Duration::from_secs(access_exp.saturating_sub(now));
    let expiry = {
        let close = close.clone();
        tokio::spawn(async move {
            tokio::time::sleep(expires_in).await;
            debug!(%pid, "ws access token expired");
            close.cancel();
        })
    };
    let session_watchdog = session_id.map(|session_id| {
        let sessions = aero_storage::SessionRepo::new(state.pg.clone());
        let close = close.clone();
        tokio::spawn(async move {
            let mut ticks = tokio::time::interval(SESSION_RECHECK_INTERVAL);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // `interval`'s first tick is immediate. Authentication just checked
            // this row, so consume it and wait a full period before re-querying.
            ticks.tick().await;
            loop {
                tokio::select! {
                    () = close.cancelled() => break,
                    _ = ticks.tick() => {
                        match sessions.is_active(session_id, pid).await {
                            Ok(true) => {}
                            Ok(false) => {
                                debug!(%pid, %session_id, "ws session revoked");
                                close.cancel();
                                break;
                            }
                            Err(e) => {
                                // Fail open on transient DB errors; the next tick
                                // retries, while explicit local revocation still
                                // closes immediately through the Hub.
                                warn!(error = ?e, %pid, %session_id, "ws session check failed");
                            }
                        }
                    }
                }
            }
        })
    });
    let _ = tx.try_send(Message::Text(
        serde_json::to_string(&ServerFrame::Welcome {
            participant: pid,
            capabilities: WS_CAPABILITIES,
        })
        .unwrap_or_default(),
    ));
    let outgoing = {
        let close = close.clone();
        let shutdown = state.shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    () = shutdown.cancelled() => {
                        // Tell browsers/load balancers this is an intentional
                        // rolling-deploy departure, not an abnormal 1006 loss.
                        // The direct sink bypasses a potentially-full Hub queue.
                        let sent = tokio::time::timeout(
                            SERVER_SHUTDOWN_CLOSE_TIMEOUT,
                            sender.send(server_shutdown_close_frame()),
                        )
                        .await;
                        if !matches!(sent, Ok(Ok(()))) {
                            debug!(%pid, "ws shutdown Close frame could not be flushed");
                        }
                        close.cancel();
                        break;
                    }
                    () = close.cancelled() => break,
                    msg = rx.recv() => match msg {
                        Some(msg) => {
                            let closing = matches!(msg, Message::Close(_));
                            if sender.send(msg).await.is_err() || closing {
                                close.cancel();
                                break;
                            }
                        }
                        None => break,
                    },
                }
            }
        })
    };
    let requested_scope = cursor_mode;
    let mut cursor_mode = cursor_mode;
    if let Some(session) = cursor_mode.and_then(DeliveryScope::session) {
        let payload = serde_json::to_string(&ServerFrame::DeliveryScope {
            session_id: session.session_id,
        })
        .unwrap_or_default();
        if tx.send(Message::Text(payload)).await.is_err() {
            close.cancel();
        }
        if matches!(cursor_mode, Some(DeliveryScope::CachePending(_))) {
            cursor_mode =
                super::delivery::cache::negotiate(&state, &mut receiver, &tx, &close, session)
                    .await;
            if cursor_mode.is_none() {
                let _ =
                    tokio::time::timeout(SERVER_SHUTDOWN_CLOSE_TIMEOUT, close.cancelled()).await;
                close.cancel();
            }
        }
    }
    let mut delivery = ConnectionDelivery::new(
        live_gate.clone(),
        close.clone(),
        cursor_mode
            .or(requested_scope)
            .unwrap_or(DeliveryScope::Participant),
    );
    // Reconnect backfill (ROADMAP 方向五): replay everything the client missed
    // while Hub traffic waits in `live_rx`. The outgoing task drains `tx` so
    // replay applies real back-pressure, and the live forwarder is created only
    // after the barrier is queued. A failed cursor replay retires this socket:
    // continuing would leave cache clients OPEN without accepted-ready forever.
    if let Some(scope) = cursor_mode {
        // Resume every effective room from its persisted delivery cursor. A room
        // without one receives only a bounded newest-history seed.
        // Cursor ACKs are only valid for messages the application applied.
        // Summary-only replay intentionally stays a legacy presentation mode;
        // cursor v2 always sends the full ordered message pages.
        let prepared = tokio::select! {
            biased;
            () = close.cancelled() => None,
            result = backfill_from_cursors(&state, pid, &tx, &close, false, scope) => result,
        };
        let initialized = if let Some(prepared) = prepared {
            // Reserve first, then compare every immutable replay-start stamp.
            // An earlier room may have changed while later rooms were replayed.
            let queued = tokio::select! {
                biased;
                () = close.cancelled() => false,
                result = async {
                    let permit = tx.reserve().await?;
                    for room in &prepared.eligibility {
                        room.check(&state, &tx, &close).await?;
                    }
                    let payload = serde_json::to_string(&ServerFrame::DeliveryReady {
                        rooms: prepared.rooms.clone(),
                    })?;
                    permit.send(Message::Text(payload));
                    Ok::<_, anyhow::Error>(())
                } => result.is_ok(),
            };
            if queued {
                let certificates = prepared
                    .eligibility
                    .into_iter()
                    .filter_map(|room| room.certificate.map(|certificate| (room.room, certificate)))
                    .collect();
                delivery.accept_initial(&prepared.rooms, certificates);
            }
            queued
        } else {
            false
        };
        if !initialized {
            warn!(%pid, "initial delivery replay incomplete; retiring socket for retry");
            retire_incomplete_replay(&tx, &close).await;
        }
    } else if let Some(cursor) = since.filter(|_| !close.is_cancelled()) {
        backfill_since(&state, pid, cursor, &tx, &close, summarize).await;
    }
    // The DeliveryReady send above has completed before this task can enqueue a
    // Hub frame, providing a strict FIFO boundary even when a live event arrived
    // during the database replay. Legacy/no-cursor clients get the same ordering
    // guarantee after their optional `since` backfill.
    let live_forwarder = (!close.is_cancelled()).then(|| {
        let tx = tx.clone();
        let close = close.clone();
        let live_gate = live_gate.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = close.cancelled() => break,
                    frame = live_rx.recv() => {
                        let Some(frame) = frame else { break };
                        if forward_live_frame(&tx, frame, &live_gate, &close).await.is_err() {
                            break;
                        }
                    }
                }
            }
        })
    });
    let mut call_generations = HashMap::new();
    while !close.is_cancelled() {
        tokio::select! {
            biased;
            // The Hub asked us to drop this connection (laggy / evicted).
            () = close.cancelled() => break,
            incoming = receiver.next() => {
                let Some(Ok(msg)) = incoming else { break };
                match msg {
                    Message::Text(text) => {
                        if let Err(e) =
                            frame::handle_text(&text, &state, pid, &tx, &mut call_generations, &mut delivery).await
                        {
                            // Surface the stable error code (rate_limited /
                            // forbidden / …) instead of the generic "handler":
                            // the ws-rate gate rejects over-budget recall/send
                            // with `RateLimited` and the client must be able to
                            // tell a back-off-worthy 429 apart from a hard
                            // failure. Falls back to "handler" when the root
                            // cause is not an `AeroError` (parse/IO/etc.).
                            let code = e
                                .downcast_ref::<AeroError>()
                                .map_or("handler", |ae| ae.code());
                            let _ = tx.try_send(Message::Text(
                                serde_json::to_string(&ServerFrame::Error {
                                    code,
                                    msg: e.to_string(),
                                })
                                .unwrap_or_default(),
                            ));
                        }
                    }
                    Message::Ping(p) => {
                        let _ = tx.try_send(Message::Pong(p));
                    }
                    Message::Close(_) => break,
                    Message::Binary(_) => {
                        let _ = tx.try_send(Message::Text(
                            serde_json::to_string(&ServerFrame::Error {
                                code: "unsupported_frame",
                                msg: "binary frames are not accepted; use text frames only".into(),
                            })
                            .unwrap_or_default(),
                        ));
                    }
                    Message::Pong(_) => {}
                }
            }
        }
    }
    let joined_rooms = state.hub.rooms_of(pid);
    let last_socket_closed = state.hub.unregister(pid, &registered);
    cleanup_connection_call_generations(&state, pid, call_generations).await;
    // Cluster-wide presence (ROADMAP 方向一): drop this participant from every
    // room's Redis presence set only after the last local socket is gone.
    // Retry transient Redis failures so a brief timeout doesn't leave a ghost
    // online status until the heartbeat TTL expires. Crashed clients (no graceful
    // disconnect) also age out via the heartbeat TTL, so this is additive safety.
    if last_socket_closed {
        for room in joined_rooms {
            if let Err(e) = retry_leave(&state.presence, room, pid).await {
                warn!(error = ?e, %room, %pid, "redis room-presence leave failed after retries — TTL will clear");
            }
        }
    }
    close.cancel();
    if let Some(session_watchdog) = session_watchdog {
        session_watchdog.abort();
    }
    expiry.abort();
    if let Some(live_forwarder) = live_forwarder {
        live_forwarder.abort();
    }
    outgoing.abort();
    info!(%pid, "ws closed");
}

/// Retire an incomplete initial replay without certifying a partial prefix.
/// The normal writer flushes this server-owned retryable Close before cancelling
/// the connection. Do not cancel early and discard that Close, or wait forever
/// on a full queue/stalled sink. The caller still owns the common Hub/task cleanup.
async fn retire_incomplete_replay(tx: &mpsc::Sender<Message>, close: &CancellationToken) {
    let drain = async {
        if tx
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: 1011,
                reason: "initial delivery replay incomplete".into(),
            })))
            .await
            .is_ok()
        {
            close.cancelled().await;
        }
    };
    tokio::select! {
        biased;
        () = close.cancelled() => {},
        _ = tokio::time::timeout(SERVER_SHUTDOWN_CLOSE_TIMEOUT, drain) => {},
    }
    close.cancel();
}

#[cfg(test)]
#[path = "socket_tests.rs"]
mod tests;

/// Converge only the durable call incarnations owned by this WebSocket.
///
/// A participant may have multiple tabs or may reconnect on another node. The
/// per-connection generation map ensures an old socket can remove its own
/// media/route/roster state without deleting the replacement incarnation.
async fn cleanup_connection_call_generations(
    state: &AppState,
    participant: ParticipantId,
    call_generations: HashMap<CallId, i64>,
) {
    for (call_id, leg_generation) in call_generations {
        let _lifecycle_guard = state.call_supervisor.lock_sfu_lifecycle(call_id).await;
        let local_owned = state
            .call_orchestrator
            .local_leg_generation(call_id, participant)
            .await
            == Some(leg_generation);

        // Commit the exact durable leave before claiming any cluster-visible
        // departure. Retry transient failures briefly; local media is removed
        // for safety even when persistence remains unavailable.
        let mut durable_room = None;
        for attempt in 1u32..=3 {
            let call = match state.calls.get(call_id).await {
                Ok(call) => call,
                Err(error) => {
                    warn!(
                        %call_id,
                        %participant,
                        ?error,
                        attempt,
                        "disconnect: canonical call lookup failed"
                    );
                    if attempt < 3 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            100 * u64::from(attempt),
                        ))
                        .await;
                        continue;
                    }
                    break;
                }
            };
            let Some(call) = call.filter(|call| call.ended_at.is_none()) else {
                break;
            };
            match state
                .im
                .leave_call(participant, call.room_id, call_id, leg_generation)
                .await
            {
                Ok(()) => {
                    durable_room = Some(call.room_id);
                    break;
                }
                Err(
                    aero_common::Error::Conflict(_)
                    | aero_common::Error::NotFound(_)
                    | aero_common::Error::Forbidden(_),
                ) => break,
                Err(error) => {
                    warn!(
                        %call_id,
                        %participant,
                        ?error,
                        attempt,
                        "disconnect: durable SFU leave failed"
                    );
                    if attempt < 3 {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            100 * u64::from(attempt),
                        ))
                        .await;
                    }
                }
            }
        }

        // If the media owner stopped just before the socket closed, supersede
        // its queued lifecycle event while holding the same per-call lock.
        state
            .call_supervisor
            .invalidate_ended_sfu_session(call_id, participant);
        let (removed_sfu, topology) = state
            .call_supervisor
            .remove_sfu_session_generation_with_topology(call_id, participant, leg_generation);
        if let Some(topology) = topology {
            sfu::fan_out_topology(state, &topology, None);
        }
        if local_owned {
            state.hub.call_leave(call_id, participant);
        }
        if let Err(error) = state
            .call_roster
            .leave_generation(call_id, participant, leg_generation)
            .await
        {
            warn!(%call_id, %participant, %error, "disconnect: Redis SFU roster leave failed");
        }
        let call_empty = state
            .call_orchestrator
            .cleanup_group_call_participant_generation(call_id, participant, leg_generation)
            .await;
        if let Some(room_id) = durable_room {
            if let Err(error) =
                sfu::publish_departure(state, participant, call_id, room_id, leg_generation).await
            {
                warn!(%call_id, %participant, %error, "disconnect: SFU topology publish failed");
            }
        }
        if local_owned && call_empty {
            state.call_supervisor.cancel_call(call_id);
        }
        debug!(
            %call_id,
            %participant,
            leg_generation,
            removed_sfu,
            durable_transition = durable_room.is_some(),
            call_empty,
            "disconnect SFU call-leg cleanup completed"
        );
    }
}

/// Retry `presence.leave()` up to 3 times with 100ms backoff to survive
/// transient Redis failures (timeout / connection drop). Returns the last
/// error when all attempts fail; the heartbeat TTL still cleans up eventually.
async fn retry_leave(
    presence: &aero_storage::PresenceStore,
    room: aero_common::RoomId,
    pid: aero_common::ParticipantId,
) -> Result<(), anyhow::Error> {
    let mut last_err = None;
    for attempt in 1u32..=3 {
        match presence.leave(room, pid).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = Some(e);
                if attempt < 3 {
                    tokio::time::sleep(std::time::Duration::from_millis(100 * u64::from(attempt)))
                        .await;
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow::anyhow!("presence leave exhausted retries")))
}
