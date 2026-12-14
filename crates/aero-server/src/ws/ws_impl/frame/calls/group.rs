//! Shared generation-fenced SFU join/leave lifecycle for both control protocols.

use super::super::super::{call_peers_excluding, sfu};
use super::super::call_lifecycle::rollback_group_join_generation;
use super::{AppState, CallEvent, CallId, CallMode, Message, ParticipantId, RoomId, ServerFrame};
use aero_common::CallKind;
use aero_im_call::OrchestratorError;
use aero_storage::call::GroupJoinScope;
use sfu::SocketLeg;
use std::collections::HashMap;
use tokio::sync::mpsc;
use tracing::{debug, warn};

mod control;
pub(in crate::ws::ws_impl) use control::GroupSocket;

pub(super) struct JoinTarget {
    pub(super) room_id: RoomId,
    pub(super) kind: CallKind,
    pub(super) call_id: Option<CallId>,
    pub(super) scope: GroupJoinScope,
}

#[derive(Clone, Copy)]
struct Joined {
    leg: SocketLeg,
    kind: CallKind,
}

#[derive(Debug)]
pub(super) struct ControlFailure {
    code: &'static str,
    msg: String,
}

impl ControlFailure {
    fn new(code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            code,
            msg: msg.into(),
        }
    }

    pub(super) fn send_legacy(self, tx: &mpsc::Sender<Message>) {
        let frame = ServerFrame::Error {
            code: self.code,
            msg: self.msg,
        };
        let _ = tx.try_send(Message::Text(
            serde_json::to_string(&frame).unwrap_or_default(),
        ));
    }
}

impl From<aero_common::Error> for ControlFailure {
    fn from(error: aero_common::Error) -> Self {
        Self::new(error.code(), error.to_string())
    }
}

pub(super) async fn join_legacy(
    state: &AppState,
    pid: ParticipantId,
    tx: &mpsc::Sender<Message>,
    call_generations: &mut HashMap<CallId, i64>,
    room_id: RoomId,
    kind: CallKind,
    call_id: Option<CallId>,
) {
    let target = JoinTarget {
        room_id,
        kind,
        call_id,
        scope: GroupJoinScope::Legacy,
    };
    if let Err(error) = join(state, pid, call_generations, target).await {
        error.send_legacy(tx);
    }
}

async fn join(
    state: &AppState,
    pid: ParticipantId,
    call_generations: &mut HashMap<CallId, i64>,
    target: JoinTarget,
) -> Result<Joined, ControlFailure> {
    let JoinTarget {
        room_id,
        kind,
        call_id,
        scope,
    } = target;
    let (call_id, canonical_kind) = if let Some(call_id) = call_id {
        let call = state
            .im
            .assert_joinable_call_access(pid, call_id, room_id, CallMode::Sfu)
            .await?;
        (call_id, call.kind)
    } else {
        // Only the server mints a new group call ID.
        state.im.assert_room_access(pid, room_id).await?;
        (CallId::new(), kind)
    };
    if scope != GroupJoinScope::Legacy {
        crate::ws_rate::check_ws_rate_room(state, room_id).await?;
    }
    // A queued spontaneous media-exit event must either converge fully
    // before this logical rejoin, or observe the new incarnation and
    // do nothing. The per-call striped lock prevents its async DB/
    // Redis cleanup from interleaving with the mutations below.
    let _sfu_lifecycle_guard = state.call_supervisor.lock_sfu_lifecycle(call_id).await;
    // Full-mesh admission control (P1-4): the orchestrator is the single
    // authoritative gate. Run it *first*, before any roster mutation or
    // relay, so a rejected (call-full) join never lands in the Hub roster,
    // never gets told whom to connect to, and the room is never told it
    // joined. A reconnect of an existing member is admitted (dedup by pid).
    let join = state
        .call_orchestrator
        .join_group_call_scoped(call_id, room_id, pid, canonical_kind, scope)
        .await
        .map_err(|error| {
            let code = match &error {
                OrchestratorError::NotFound(_) => "call_not_found",
                OrchestratorError::Forbidden(_) => "forbidden",
                OrchestratorError::Conflict(_) => "call_conflict",
                OrchestratorError::CallFull(cap) => {
                    warn!(%call_id, cap, %pid, "group-call join rejected: mesh full");
                    return ControlFailure::new(
                        "call_full",
                        format!("group call is full (max {cap} participants for mesh calls)"),
                    );
                }
                OrchestratorError::Db(_) => "call_unavailable",
            };
            warn!(?error, %call_id, "call orchestrator join rejected");
            ControlFailure::new(code, error.to_string())
        })?;
    // The orchestrator persists the participant leg and mutates the
    // router/route registry. Re-read before touching any second-layer
    // roster so an End that won during those awaits rolls the join back.
    if let Err(error) = state
        .im
        .assert_active_call_access(pid, call_id, room_id, Some(CallMode::Sfu))
        .await
    {
        rollback_group_join_generation(state, call_id, pid, join.leg_generation).await;
        return Err(error.into());
    }

    // Ensure bridge intent while still inside the mutation phase. The
    // final canonical re-read below then either admits all mutations or
    // tears them down; no local topology is created after that fence.
    let desired_bridges = match &join.topology {
        aero_live_webrtc::CallTopology::ServeLocal => &[][..],
        aero_live_webrtc::CallTopology::BridgeTo(urls) => urls.as_slice(),
    };
    let (spawned, cancelled) = state
        .call_supervisor
        .reconcile_bridges(call_id, desired_bridges)
        .await;
    debug!(
        %call_id,
        peers = desired_bridges.len(),
        spawned,
        cancelled,
        "cross-node call bridges reconciled on local join"
    );
    // Local Hub keeps the roster for per-process mesh delivery; its
    // return value is the fallback set of already-present peers.
    let local_existing = state.hub.call_join(call_id, pid);
    // Redis is the cluster-wide roster (ROADMAP 方向二): register self,
    // then source the "whom to connect to" set from Redis (minus self) so
    // a joiner sees peers connected to *other* nodes too. `join` doubles
    // as the heartbeat restamp. On any Redis error, fall back to the local
    // Hub roster so a single-node call still works.
    match state
        .call_roster
        .join_generation(call_id, pid, join.leg_generation)
        .await
    {
        Ok(true) => {}
        Ok(false) => {
            rollback_group_join_generation(state, call_id, pid, join.leg_generation).await;
            return Err(ControlFailure::new(
                "stale_call_leg",
                "a newer call join superseded this connection",
            ));
        }
        Err(e) => {
            warn!(error = ?e, %call_id, "redis call-roster join failed");
        }
    }

    // This is the final mutation fence for Join↔End. If End already
    // committed (including cleanup that ran between the prior check and
    // these writes), remove the newly-added router/Hub/Redis/bridge
    // state. If End begins after this read, its own idempotent cleanup
    // observes and removes everything above.
    if let Err(error) = state
        .im
        .assert_active_call_access(pid, call_id, room_id, Some(CallMode::Sfu))
        .await
    {
        rollback_group_join_generation(state, call_id, pid, join.leg_generation).await;
        return Err(error.into());
    }
    if scope == GroupJoinScope::Legacy {
        // The correlated join has its own socket receipt. An account-wide
        // legacy Roster could replace the call id in a sibling legacy tab.
        let existing = call_peers_excluding(state, call_id, pid, local_existing).await;
        if let Err(error) = state
            .im
            .relay_call_event(
                pid,
                room_id,
                CallEvent::Roster {
                    call_id,
                    to: pid,
                    members: existing,
                    kind: canonical_kind,
                    leg_generation: join.leg_generation,
                },
            )
            .await
        {
            rollback_group_join_generation(state, call_id, pid, join.leg_generation).await;
            return Err(error.into());
        }
    }
    // Tell the room a new peer joined.
    if let Err(error) = state
        .im
        .relay_call_event(
            pid,
            room_id,
            CallEvent::Join {
                call_id,
                room_id,
                from: pid,
                kind: canonical_kind,
                leg_generation: join.leg_generation,
            },
        )
        .await
    {
        rollback_group_join_generation(state, call_id, pid, join.leg_generation).await;
        return Err(error.into());
    }
    state
        .call_supervisor
        .invalidate_ended_sfu_session(call_id, pid);
    if let Some(previous_generation) = call_generations
        .get(&call_id)
        .copied()
        .filter(|previous| *previous != join.leg_generation)
    {
        let (_, topology) = state
            .call_supervisor
            .remove_sfu_session_generation_with_topology(call_id, pid, previous_generation);
        if let Some(topology) = topology {
            sfu::fan_out_topology(state, &topology, None);
        }
    }
    if scope != GroupJoinScope::Legacy {
        let current = state
            .calls
            .sfu_media_leg_is_current(call_id, pid, join.leg_generation)
            .await;
        if !matches!(current, Ok(true)) {
            rollback_group_join_generation(state, call_id, pid, join.leg_generation).await;
            return Err(ControlFailure::new(
                "stale_call_leg",
                "the admitted call leg is no longer current",
            ));
        }
    }
    call_generations.insert(call_id, join.leg_generation);
    Ok(Joined {
        leg: SocketLeg {
            call_id,
            room_id,
            generation: join.leg_generation,
        },
        kind: canonical_kind,
    })
}

pub(super) async fn leave_legacy(
    state: &AppState,
    pid: ParticipantId,
    tx: &mpsc::Sender<Message>,
    call_generations: &mut HashMap<CallId, i64>,
    call_id: CallId,
    room_id: RoomId,
) -> anyhow::Result<()> {
    let Some(&generation) = call_generations.get(&call_id) else {
        ControlFailure::new("stale_call_leg", "this connection has not joined that call")
            .send_legacy(tx);
        return Ok(());
    };
    leave(
        state,
        pid,
        call_generations,
        SocketLeg {
            call_id,
            room_id,
            generation,
        },
        None,
    )
    .await
}

async fn leave(
    state: &AppState,
    pid: ParticipantId,
    call_generations: &mut HashMap<CallId, i64>,
    leg: SocketLeg,
    socket: Option<uuid::Uuid>,
) -> anyhow::Result<()> {
    let SocketLeg {
        call_id,
        room_id,
        generation: leg_generation,
    } = leg;
    let _sfu_lifecycle_guard = state.call_supervisor.lock_sfu_lifecycle(call_id).await;
    // Persist and publish Leave before mutating live media state. A
    // stale generation still owns its old node-local media, but must
    // not alter the replacement database/Redis/Hub incarnation.
    let durable_transition = if let Some(socket) = socket {
        // The new command was already matched to its exact socket and room.
        // Retire that leg even if its holder lost current room access.
        state
            .calls
            .retire_group_socket(call_id, pid, leg_generation, socket)
            .await?;
        false
    } else {
        match state
            .im
            .leave_call(pid, room_id, call_id, leg_generation)
            .await
        {
            Ok(()) => true,
            Err(aero_common::Error::Conflict(_)) => false,
            Err(error) => return Err(error.into()),
        }
    };
    let local_owned = state
        .call_orchestrator
        .local_leg_generation(call_id, pid)
        .await
        == Some(leg_generation);

    let (removed_sfu, topology) = state
        .call_supervisor
        .remove_sfu_session_generation_with_topology(call_id, pid, leg_generation);
    if local_owned {
        state.hub.call_leave(call_id, pid);
    }
    if let Some(topology) = topology {
        sfu::fan_out_topology(state, &topology, None);
    }
    match state
        .call_roster
        .leave_generation(call_id, pid, leg_generation)
        .await
    {
        Ok(_) => {}
        Err(e) => warn!(error = ?e, %call_id, "redis call-roster leave failed"),
    }
    if durable_transition && removed_sfu {
        if let Err(error) =
            sfu::publish_departure(state, pid, call_id, room_id, leg_generation).await
        {
            warn!(%call_id, %pid, %error, "call leave publisher departure publish failed");
        }
    }
    let router_empty = state
        .call_orchestrator
        .cleanup_group_call_participant_generation(call_id, pid, leg_generation)
        .await;
    if local_owned && router_empty {
        state.call_supervisor.cancel_call(call_id);
    }
    if call_generations.get(&call_id) == Some(&leg_generation) {
        call_generations.remove(&call_id);
    }
    debug!(
        %call_id,
        removed_sfu,
        router_empty,
        "call participant leave cleanup completed"
    );
    Ok(())
}
