//! Correlated group-call control for one opted-in WebSocket.

use super::{
    join, leave, AppState, CallId, ControlFailure, GroupJoinScope, JoinTarget, Joined, Message,
    ParticipantId, ServerFrame, SocketLeg,
};
use crate::ws::ws_impl::ClientFrame;
use aero_storage::call::GROUP_SOCKET_LEASE;
use std::collections::HashMap;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Clone, Copy)]
struct Ownership {
    request: Uuid,
    requested_call: Option<CallId>,
    joined: Joined,
}

pub(in crate::ws::ws_impl) struct GroupSocket {
    pub(in crate::ws::ws_impl) generations: HashMap<CallId, i64>,
    owner: Option<Ownership>,
    previous: Option<Ownership>,
    enabled: bool,
    socket: Uuid,
    close: CancellationToken,
    nonce: Option<Uuid>,
    lease: Option<watch::Sender<Option<Instant>>>,
}

impl GroupSocket {
    pub(in crate::ws::ws_impl) fn new(
        enabled: bool,
        socket: Uuid,
        close: CancellationToken,
    ) -> Self {
        Self {
            generations: HashMap::new(),
            owner: None,
            previous: None,
            enabled,
            socket,
            close,
            nonce: None,
            lease: enabled.then(|| watch::channel(None).0),
        }
    }

    pub(in crate::ws::ws_impl) fn owns_call(&self) -> bool {
        self.owner.is_some()
    }

    pub(in crate::ws::ws_impl) fn lease_watch(&self) -> Option<watch::Receiver<Option<Instant>>> {
        self.lease.as_ref().map(watch::Sender::subscribe)
    }

    pub(in crate::ws::ws_impl) fn ping(&mut self, tx: &mpsc::Sender<Message>) {
        if self.owner.is_none() {
            return;
        }
        let nonce = Uuid::new_v4();
        let mut payload = Vec::with_capacity(17);
        payload.push(b'G');
        payload.extend_from_slice(nonce.as_bytes());
        if tx.try_send(Message::Ping(payload)).is_ok() {
            self.nonce = Some(nonce);
        } else {
            self.close.cancel();
        }
    }

    pub(in crate::ws::ws_impl) async fn pong(
        &mut self,
        payload: &[u8],
        state: &AppState,
        actor: ParticipantId,
        tx: &mpsc::Sender<Message>,
    ) {
        let Some((owner, nonce)) = self.owner.zip(self.nonce) else {
            return;
        };
        if payload.first() != Some(&b'G') || payload.get(1..) != Some(nonce.as_bytes()) {
            return;
        }
        self.nonce = None;
        let leg = owner.joined.leg;
        let started = Instant::now();
        let renewal = state.calls.renew_group_socket(
            leg.call_id,
            leg.room_id,
            actor,
            leg.generation,
            self.socket,
        );
        match tokio::time::timeout(Duration::from_secs(2), renewal).await {
            Ok(Ok(())) => self.set_deadline(Some(started + GROUP_SOCKET_LEASE)),
            Ok(Err(
                aero_common::Error::Forbidden(_)
                | aero_common::Error::NotFound(_)
                | aero_common::Error::Conflict(_),
            )) => {
                if self.revalidate(state, actor, tx).await.is_err() || self.owner.is_some() {
                    self.close.cancel();
                }
            }
            Ok(Err(error)) => {
                tracing::warn!(%error, call_id = %leg.call_id, "group call socket renewal failed");
            }
            Err(_) => tracing::warn!(call_id = %leg.call_id, "group call socket renewal timed out"),
        }
    }

    fn set_deadline(&self, deadline: Option<Instant>) {
        if let Some(lease) = &self.lease {
            lease.send_replace(deadline);
        }
    }

    fn release_owner(&mut self) {
        self.previous = self.owner.take();
        self.nonce = None;
        self.set_deadline(None);
    }

    pub(in crate::ws::ws_impl) fn owned_identity(&self) -> Option<(CallId, i64, Uuid)> {
        self.owner.map(|owner| {
            (
                owner.joined.leg.call_id,
                owner.joined.leg.generation,
                self.socket,
            )
        })
    }

    pub(in crate::ws::ws_impl) fn owner_socket(&self, leg: SocketLeg) -> Option<Uuid> {
        self.owner
            .filter(|owner| owner.joined.leg == leg)
            .map(|_| self.socket)
    }

    /// Before the SFU peer starts, a joined socket has no media lease to notice
    /// revoked room access. Its existing WS heartbeat also retires that leg.
    pub(in crate::ws::ws_impl) async fn revalidate(
        &mut self,
        state: &AppState,
        actor: ParticipantId,
        tx: &mpsc::Sender<Message>,
    ) -> anyhow::Result<()> {
        let Some(owner) = self.owner else {
            return Ok(());
        };
        let leg = owner.joined.leg;
        if state
            .calls
            .sfu_media_leg_is_current(leg.call_id, actor, leg.generation)
            .await?
        {
            return Ok(());
        }
        leave(state, actor, &mut self.generations, leg, Some(self.socket)).await?;
        self.release_owner();
        let frame = serde_json::to_string(&ServerFrame::GroupCallRevoked {
            room_id: leg.room_id,
            call_id: leg.call_id,
            leg_generation: leg.generation,
            reason: "access_lost",
        })?;
        if tx.try_send(Message::Text(frame)).is_err() {
            self.close.cancel();
        }
        Ok(())
    }

    pub(in crate::ws::ws_impl) async fn handle(
        &mut self,
        frame: ClientFrame,
        state: &AppState,
        actor: ParticipantId,
        tx: &mpsc::Sender<Message>,
    ) {
        let Ok(permit) = tx.try_reserve() else {
            self.close.cancel();
            return;
        };
        let (request_id, room_id, call_id, phase, result) = match frame {
            ClientFrame::GroupCallJoin {
                request_id,
                room_id,
                kind,
                call_id,
            } => {
                let scope = if call_id.is_some() {
                    GroupJoinScope::Existing(self.socket)
                } else {
                    GroupJoinScope::New(self.socket)
                };
                let target = JoinTarget {
                    room_id,
                    kind,
                    call_id,
                    scope,
                };
                let result = self.join_group(state, actor, request_id, target).await;
                (request_id, room_id, call_id, "join", result)
            }
            ClientFrame::GroupCallLeave {
                request_id,
                room_id,
                call_id,
                leg_generation,
            } => {
                let leg = SocketLeg {
                    call_id,
                    room_id,
                    generation: leg_generation,
                };
                let result = self.leave_group(state, actor, request_id, leg).await;
                (request_id, room_id, Some(call_id), "leave", result)
            }
            _ => return,
        };
        let response = result.unwrap_or_else(|error| ServerFrame::GroupCallError {
            request_id,
            room_id,
            call_id,
            phase,
            code: error.code,
            msg: error.msg,
        });
        if let Ok(response) = serde_json::to_string(&response) {
            permit.send(Message::Text(response));
        }
    }

    async fn join_group(
        &mut self,
        state: &AppState,
        actor: ParticipantId,
        request: Uuid,
        target: JoinTarget,
    ) -> Result<ServerFrame<'static>, ControlFailure> {
        self.require_enabled()?;
        if state
            .shutting_down
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return Err(ControlFailure::new(
                "call_unavailable",
                "gateway is draining",
            ));
        }
        if let Some(owner) = self.owner {
            let leg = owner.joined.leg;
            let current = state
                .calls
                .sfu_media_leg_is_current(leg.call_id, actor, leg.generation)
                .await
                .map_err(aero_common::Error::from)?;
            if current {
                if owner.request == request
                    && owner.requested_call == target.call_id
                    && leg.room_id == target.room_id
                {
                    return Ok(joined_frame(request, owner.joined));
                }
                return Err(ControlFailure::new(
                    "call_conflict",
                    "this socket already owns a group call",
                ));
            }
            leave(state, actor, &mut self.generations, leg, Some(self.socket))
                .await
                .map_err(leave_failure)?;
            self.release_owner();
        }
        if self
            .previous
            .is_some_and(|previous| previous.request == request)
        {
            return Err(ControlFailure::new(
                "stale_call_leg",
                "the group call request has already finished",
            ));
        }
        let requested_call = target.call_id;
        let started = Instant::now();
        let joined = join(state, actor, &mut self.generations, target).await?;
        self.owner = Some(Ownership {
            request,
            requested_call,
            joined,
        });
        self.set_deadline(Some(started + GROUP_SOCKET_LEASE));
        Ok(joined_frame(request, joined))
    }

    async fn leave_group(
        &mut self,
        state: &AppState,
        actor: ParticipantId,
        request: Uuid,
        leg: SocketLeg,
    ) -> Result<ServerFrame<'static>, ControlFailure> {
        self.require_enabled()?;
        if self.owner.is_some_and(|owner| owner.joined.leg == leg) {
            leave(state, actor, &mut self.generations, leg, Some(self.socket))
                .await
                .map_err(leave_failure)?;
            self.release_owner();
        } else if !self
            .previous
            .is_some_and(|previous| previous.joined.leg == leg)
        {
            return Err(ControlFailure::new(
                "stale_call_leg",
                "this connection does not own that call leg",
            ));
        }
        Ok(ServerFrame::GroupCallLeft {
            request_id: request,
            room_id: leg.room_id,
            call_id: leg.call_id,
            leg_generation: leg.generation,
        })
    }

    fn require_enabled(&self) -> Result<(), ControlFailure> {
        if !self.enabled {
            return Err(ControlFailure::new(
                "call_unavailable",
                "group call control was not negotiated",
            ));
        }
        Ok(())
    }
}

fn joined_frame(request: Uuid, joined: Joined) -> ServerFrame<'static> {
    ServerFrame::GroupCallJoined {
        request_id: request,
        room_id: joined.leg.room_id,
        call_id: joined.leg.call_id,
        call_kind: joined.kind,
        leg_generation: joined.leg.generation,
    }
}

fn leave_failure(error: anyhow::Error) -> ControlFailure {
    match error.downcast::<aero_common::Error>() {
        Ok(error) => error.into(),
        Err(error) => ControlFailure::new("call_unavailable", error.to_string()),
    }
}
