use super::{
    wire, AppState, CallId, CallKind, DirectCallKey, Error, ParticipantId, RoomId, ServerFrame,
};
use aero_common::metrics::{self, names};
use aero_storage::call::direct::DirectCallState;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub(super) enum Signal {
    Invite {
        call_kind: CallKind,
        sdp: String,
    },
    Answer {
        sdp: String,
    },
    Ice {
        from: ParticipantId,
        candidate: serde_json::Value,
    },
    End,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Envelope {
    DirectCallV1 {
        call_id: CallId,
        room_id: RoomId,
        signal: Signal,
    },
}

pub(super) async fn publish(
    state: &AppState,
    key: DirectCallKey,
    signal: Signal,
) -> aero_common::Result<()> {
    let id = match &signal {
        Signal::Invite { .. } => format!("direct:{}:invite", key.call_id),
        Signal::Answer { .. } => format!("direct:{}:answer", key.call_id),
        Signal::End => format!("direct:{}:end", key.call_id),
        Signal::Ice { .. } => Uuid::new_v4().to_string(),
    };
    let subject = format!("im.room.{}", key.room_id);
    let body = serde_json::to_vec(&Envelope::DirectCallV1 {
        call_id: key.call_id,
        room_id: key.room_id,
        signal,
    })?;
    match tokio::time::timeout(
        Duration::from_secs(2),
        state.bus.publish_idempotent(&subject, body.into(), &id),
    )
    .await
    {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => {
            tracing::warn!(%error, %subject, "direct call signal publish failed");
            Err(Error::Upstream("direct call signaling unavailable".into()))
        }
        Err(_) => Err(Error::Upstream("direct call signaling timed out".into())),
    }
}

pub(in crate::ws::ws_impl) async fn handle_bus_frame(
    state: &AppState,
    subject: &str,
    value: serde_json::Value,
) -> aero_common::Result<()> {
    let Ok(Envelope::DirectCallV1 {
        call_id,
        room_id,
        signal,
    }) = serde_json::from_value(value)
    else {
        tracing::warn!("bad direct call envelope on bus; dropping poison message");
        metrics::inc_counter(names::BUS_POISON_DROPPED_TOTAL, 1);
        return Ok(());
    };
    if subject != format!("im.room.{room_id}") {
        metrics::inc_counter(names::BUS_POISON_DROPPED_TOTAL, 1);
        return Ok(());
    }
    let Some(call) = state
        .calls
        .direct_call_state(call_id)
        .await?
        .filter(|call| call.room_id() == room_id)
    else {
        return Ok(());
    };
    if matches!(&signal, Signal::End) != call.ended() || (!call.ended() && !call.live()) {
        return Ok(());
    }
    if matches!(&signal, Signal::End) {
        return fan_out_terminal(state, &call).await;
    }
    let current = state.rooms.delivery_members(room_id).await?;
    let origin = call.caller();
    let destination = call.callee();
    let send = |recipient, frame, only, except| -> aero_common::Result<()> {
        if current.contains(&recipient) {
            state
                .hub
                .fan_out_direct(recipient, wire(&frame)?, only, except, false);
        }
        Ok(())
    };
    if !(current.contains(&origin) && current.contains(&destination)) {
        return Ok(());
    }
    match signal {
        Signal::Invite { call_kind, sdp } if call.callee_socket_id.is_none() => {
            send(
                destination,
                ServerFrame::DirectCallInvite {
                    call_id,
                    room_id,
                    peer_id: origin,
                    call_kind,
                    sdp,
                },
                None,
                None,
            )?;
        }
        Signal::Answer { sdp } => {
            if let Some(socket) = call.callee_socket_id {
                send(
                    origin,
                    ServerFrame::DirectCallAnswer {
                        call_id,
                        room_id,
                        peer_id: destination,
                        sdp,
                    },
                    Some(call.caller_socket_id),
                    None,
                )?;
                send(
                    destination,
                    ServerFrame::DirectCallTaken {
                        call_id,
                        room_id,
                        peer_id: origin,
                    },
                    None,
                    Some(socket),
                )?;
            }
        }
        Signal::Ice { from, candidate } => {
            if let Some(callee_socket) = call.callee_socket_id {
                let target = if from == origin {
                    Some((destination, callee_socket))
                } else if from == destination {
                    Some((origin, call.caller_socket_id))
                } else {
                    None
                };
                if let Some((recipient, socket)) = target {
                    send(
                        recipient,
                        ServerFrame::DirectCallIce {
                            call_id,
                            room_id,
                            peer_id: from,
                            candidate,
                        },
                        Some(socket),
                        None,
                    )?;
                }
            }
        }
        Signal::Invite { .. } | Signal::End => {}
    }
    Ok(())
}

async fn fan_out_terminal(state: &AppState, call: &DirectCallState) -> aero_common::Result<()> {
    // Bound sockets need the teardown signal even after entitlement changed.
    // This control frame never carries SDP, candidates, or room content.
    let payload = |peer_id| {
        wire(&ServerFrame::DirectCallEnded {
            request_id: None,
            call_id: call.call_id(),
            room_id: call.room_id(),
            peer_id,
            reason: call.end_reason.clone().unwrap_or_else(|| "hangup".into()),
        })
    };
    state.hub.fan_out_direct(
        call.caller(),
        payload(call.callee())?,
        Some(call.caller_socket_id),
        None,
        true,
    );
    if let Some(socket) = call.callee_socket_id {
        state.hub.fan_out_direct(
            call.callee(),
            payload(call.caller())?,
            Some(socket),
            None,
            true,
        );
    }
    // Only currently authorized sibling tabs may see a terminal signal for
    // an incoming invite they never accepted.
    if state
        .rooms
        .delivery_members(call.room_id())
        .await?
        .contains(&call.callee())
    {
        state.hub.fan_out_direct(
            call.callee(),
            payload(call.caller())?,
            None,
            call.callee_socket_id,
            false,
        );
    }
    Ok(())
}

pub async fn run_direct_call_tasks(state: AppState, cancel: tokio_util::sync::CancellationToken) {
    let mut timer = tokio::time::interval(Duration::from_secs(2));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            () = cancel.cancelled() => break,
            _ = timer.tick() => {
                if let Err(error) = state.calls.expire_direct_calls().await {
                    tracing::warn!(%error, "direct call expiry sweep failed");
                }
                match cancel.run_until_cancelled(state.calls.expire_group_socket_leases()).await {
                    Some(Ok(())) => {}
                    Some(Err(error)) => tracing::warn!(%error, "group call socket expiry sweep failed"),
                    None => break,
                }
                if let Err(error) = relay_terminals(&state, &cancel).await {
                    tracing::warn!(%error, "direct call terminal relay failed");
                }
            }
        }
    }
}

async fn relay_terminals(
    state: &AppState,
    cancel: &tokio_util::sync::CancellationToken,
) -> aero_common::Result<()> {
    for claim in state.calls.claim_direct_call_terminals().await? {
        if cancel.is_cancelled() {
            break;
        }
        let call_id = claim.call_id();
        let Some(call) = state.calls.direct_call_state(call_id).await? else {
            continue;
        };
        let delivered = call.ended()
            && publish(
                state,
                DirectCallKey {
                    call_id,
                    room_id: call.room_id(),
                    peer_id: call.callee(),
                },
                Signal::End,
            )
            .await
            .is_ok();
        state
            .calls
            .settle_direct_call_terminal(claim, delivered)
            .await?;
    }
    Ok(())
}
