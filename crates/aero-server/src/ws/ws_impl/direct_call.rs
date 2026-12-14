//! Socket-owned 1:1 signaling. The SFU and legacy protocol have separate paths.

use super::{AppState, CallId, ClientFrame, Message, ParticipantId, ServerFrame, WS_CAPABILITIES};
use aero_common::{CallKind, Error, RoomId};
use aero_storage::call::direct::{DirectCallKey, DirectCallSocket, DIRECT_CALL_SOCKET_LEASE};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub(super) mod dispatch;
use dispatch::Signal;

pub(crate) fn enabled() -> bool {
    std::env::var("AERO_DIRECT_CALLS").is_ok_and(|value| value == "1")
}

pub(super) fn capabilities(direct: bool, group: bool) -> &'static [&'static str] {
    static WITH_DIRECT: OnceLock<Vec<&'static str>> = OnceLock::new();
    static WITH_GROUP: OnceLock<Vec<&'static str>> = OnceLock::new();
    static WITH_BOTH: OnceLock<Vec<&'static str>> = OnceLock::new();
    let caps = match (direct, group) {
        (true, true) => &WITH_BOTH,
        (true, false) => &WITH_DIRECT,
        (false, true) => &WITH_GROUP,
        (false, false) => return WS_CAPABILITIES,
    };
    caps.get_or_init(|| {
        let mut result = WS_CAPABILITIES.to_vec();
        if direct {
            result.push("direct_call_v1");
        }
        if group {
            result.push("group_call_control_v1");
        }
        result
    })
}

pub(super) struct SocketCall {
    enabled: bool,
    socket: DirectCallSocket,
    owned: Option<DirectCallKey>,
    ping: Option<Uuid>,
    lease: Option<watch::Sender<Option<Instant>>>,
    close: CancellationToken,
}

impl SocketCall {
    pub(super) fn new(
        active: bool,
        actor: ParticipantId,
        socket_id: Uuid,
        close: CancellationToken,
    ) -> Self {
        Self {
            enabled: active,
            socket: DirectCallSocket { actor, socket_id },
            owned: None,
            ping: None,
            lease: active.then(|| watch::channel(None).0),
            close,
        }
    }

    pub(super) async fn handle(
        &mut self,
        frame: ClientFrame,
        state: &AppState,
        tx: &mpsc::Sender<Message>,
    ) {
        let Some(command) = Command::from_frame(frame) else {
            return;
        };
        let mut call_id = command.call_id;
        if let Err(error) = self.execute(&command, state, tx, &mut call_id).await {
            let (code, msg) = match error {
                Error::Unauthorized(_) | Error::Forbidden(_) => {
                    ("forbidden", "通话访问或连接归属已变化。")
                }
                Error::Conflict(_) if command.phase == "accept" => {
                    ("taken", "通话状态已变化，无法从此连接接听。")
                }
                Error::Conflict(_) => ("conflict", "当前连接已有通话或此通话已失效。"),
                Error::Invalid(_) => ("invalid", "通话参数或媒体协商内容无效。"),
                Error::RateLimited => ("rate_limited", "通话请求过于频繁。"),
                Error::NotFound(_) => ("not_found", "通话或房间已不可用。"),
                _ => ("unavailable", "当前无法完成通话信令。"),
            };
            if let Ok(payload) = wire(&ServerFrame::DirectCallError {
                request_id: command.request_id,
                call_id,
                room_id: command.room_id,
                peer_id: command.peer_id,
                phase: command.phase,
                code,
                msg,
            }) {
                let _ = tx.try_send(Message::Text(payload));
            }
        }
    }

    async fn execute(
        &mut self,
        command: &Command,
        state: &AppState,
        tx: &mpsc::Sender<Message>,
        call_id: &mut Option<CallId>,
    ) -> aero_common::Result<()> {
        if !self.enabled {
            return Err(Error::Upstream("direct calls are disabled".into()));
        }
        if let Action::Start { sdp, .. } | Action::Accept { sdp } = &command.action {
            aero_signaling::validate_sdp(sdp).map_err(|error| Error::Invalid(error.to_string()))?;
        }
        if let Action::Ice { candidate } = &command.action {
            aero_signaling::validate_ice_candidate(candidate)
                .map_err(|error| Error::Invalid(error.to_string()))?;
        }
        state
            .im
            .assert_room_access(self.socket.actor, command.room_id)
            .await?;
        crate::ws_rate::check_ws_rate_room(state, command.room_id).await?;
        let permit = if matches!(&command.action, Action::Ice { .. }) {
            None
        } else {
            Some(tx.try_reserve().map_err(|_| {
                self.close.cancel();
                Error::Upstream("direct call output unavailable".into())
            })?)
        };
        match &command.action {
            Action::Start { kind, sdp } => {
                if state
                    .shutting_down
                    .load(std::sync::atomic::Ordering::Relaxed)
                {
                    return Err(Error::Upstream("gateway is draining".into()));
                }
                self.require_idle(state).await?;
                let request_id = command.request_id.expect("start request id");
                let requested_at = Instant::now();
                let key = state
                    .calls
                    .start_direct_call(
                        self.socket,
                        command.room_id,
                        command.peer_id,
                        *kind,
                        request_id,
                    )
                    .await?;
                self.owned = Some(key);
                *call_id = Some(key.call_id);
                self.confirm_lease(requested_at);
                let response = ServerFrame::DirectCallStarted {
                    request_id,
                    call_id: key.call_id,
                    room_id: key.room_id,
                    peer_id: key.peer_id,
                    call_kind: *kind,
                };
                permit
                    .expect("start reserved output")
                    .send(Message::Text(wire(&response)?));
                self.publish_owned(
                    state,
                    key,
                    Signal::Invite {
                        call_kind: *kind,
                        sdp: sdp.clone(),
                    },
                    tx,
                )
                .await?;
            }
            Action::Accept { sdp } => {
                if state
                    .shutting_down
                    .load(std::sync::atomic::Ordering::Relaxed)
                {
                    return Err(Error::Upstream("gateway is draining".into()));
                }
                self.require_idle(state).await?;
                let key = command.key();
                let request_id = command.request_id.expect("accept request id");
                let requested_at = Instant::now();
                state
                    .calls
                    .accept_direct_call(self.socket, key, request_id)
                    .await?;
                self.owned = Some(key);
                self.confirm_lease(requested_at);
                let response = ServerFrame::DirectCallAccepted {
                    request_id,
                    call_id: key.call_id,
                    room_id: key.room_id,
                    peer_id: key.peer_id,
                };
                permit
                    .expect("accept reserved output")
                    .send(Message::Text(wire(&response)?));
                self.publish_owned(state, key, Signal::Answer { sdp: sdp.clone() }, tx)
                    .await?;
            }
            Action::Ice { candidate } => {
                let key = command.key();
                state
                    .calls
                    .authorize_direct_call_ice(self.socket, key)
                    .await?;
                dispatch::publish(
                    state,
                    key,
                    Signal::Ice {
                        from: self.socket.actor,
                        candidate: candidate.clone(),
                    },
                )
                .await?;
            }
            Action::End { reason } => {
                if !matches!(
                    reason.as_str(),
                    "hangup" | "declined" | "busy" | "no_answer" | "media_failed" | "canceled"
                ) {
                    return Err(Error::Invalid("invalid direct call end reason".into()));
                }
                let key = command.key();
                let reason = state
                    .calls
                    .end_direct_call(self.socket, key, reason)
                    .await?;
                self.clear_if(key);
                let response = ServerFrame::DirectCallEnded {
                    request_id: command.request_id,
                    call_id: key.call_id,
                    room_id: key.room_id,
                    peer_id: key.peer_id,
                    reason,
                };
                permit
                    .expect("end reserved output")
                    .send(Message::Text(wire(&response)?));
            }
        }
        Ok(())
    }

    async fn publish_owned(
        &mut self,
        state: &AppState,
        key: DirectCallKey,
        signal: Signal,
        tx: &mpsc::Sender<Message>,
    ) -> aero_common::Result<()> {
        if let Err(error) = dispatch::publish(state, key, signal).await {
            self.terminate_owned(state, key, "signaling_failed", tx)
                .await;
            return Err(error);
        }
        Ok(())
    }

    async fn terminate_owned(
        &mut self,
        state: &AppState,
        key: DirectCallKey,
        reason: &str,
        tx: &mpsc::Sender<Message>,
    ) {
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            state.calls.disconnect_direct_call(self.socket, key, reason),
        )
        .await;
        let Ok(Ok(reason)) = result else {
            // Keep the binding for the shutdown cleanup attempt when storage
            // is unavailable. Lease expiry remains independent of this socket.
            self.close.cancel();
            return;
        };
        self.clear_if(key);
        let frame = ServerFrame::DirectCallEnded {
            request_id: None,
            call_id: key.call_id,
            room_id: key.room_id,
            peer_id: key.peer_id,
            reason,
        };
        if !wire(&frame).is_ok_and(|value| tx.try_send(Message::Text(value)).is_ok()) {
            self.close.cancel();
        }
    }

    async fn require_idle(&mut self, state: &AppState) -> aero_common::Result<()> {
        if let Some(owned) = self.owned {
            if state
                .calls
                .direct_call_state(owned.call_id)
                .await?
                .is_some_and(|call| call.live())
            {
                return Err(Error::Conflict("socket already owns a direct call".into()));
            }
            self.clear_if(owned);
        }
        Ok(())
    }

    fn clear_if(&mut self, key: DirectCallKey) {
        if self.owned.is_some_and(|owned| owned.call_id == key.call_id) {
            self.owned = None;
            self.ping = None;
            if let Some(lease) = &self.lease {
                lease.send_replace(None);
            }
        }
    }

    pub(super) fn ping(&mut self, tx: &mpsc::Sender<Message>) {
        if self.owned.is_none() {
            return;
        }
        let nonce = Uuid::new_v4();
        if tx
            .try_send(Message::Ping(nonce.as_bytes().to_vec()))
            .is_ok()
        {
            self.ping = Some(nonce);
        }
    }

    fn confirm_lease(&self, requested_at: Instant) {
        if let Some(lease) = &self.lease {
            // Start the local allowance before the transaction. The database
            // computes its expiry later, when the ownership lock is held.
            lease.send_replace(Some(requested_at + DIRECT_CALL_SOCKET_LEASE));
        }
    }

    pub(super) fn lease_watch(&self) -> Option<watch::Receiver<Option<Instant>>> {
        self.lease.as_ref().map(watch::Sender::subscribe)
    }

    pub(super) fn owns_call(&self) -> bool {
        self.owned.is_some()
    }

    pub(super) async fn pong(
        &mut self,
        payload: &[u8],
        state: &AppState,
        tx: &mpsc::Sender<Message>,
    ) {
        let Some(key) = self.owned else {
            return;
        };
        if !self
            .ping
            .is_some_and(|nonce| nonce.as_bytes().as_slice() == payload)
        {
            return;
        }
        self.ping = None;
        let requested_at = Instant::now();
        match tokio::time::timeout(
            Duration::from_secs(2),
            state.calls.renew_direct_call(self.socket, key),
        )
        .await
        {
            Ok(Ok(())) => self.confirm_lease(requested_at),
            Ok(Err(Error::Forbidden(_) | Error::NotFound(_) | Error::Conflict(_))) => {
                self.terminate_owned(state, key, "forbidden", tx).await;
            }
            _ => {
                tracing::warn!(call_id = %key.call_id, "direct call lease renew failed; retaining last confirmed deadline");
            }
        }
    }

    pub(super) async fn retire(&mut self, state: &AppState) {
        let Some(key) = self.owned.take() else {
            return;
        };
        let reason = if state.shutdown.is_cancelled() {
            "shutdown"
        } else {
            "disconnected"
        };
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            state.calls.disconnect_direct_call(self.socket, key, reason),
        )
        .await;
        if !matches!(result, Ok(Ok(_))) {
            tracing::warn!(call_id = %key.call_id, "direct call retirement will fall back to lease expiry");
        }
    }
}

pub(super) async fn local_lease_expired(lease: Option<watch::Receiver<Option<Instant>>>) {
    let Some(mut lease) = lease else {
        return std::future::pending().await;
    };
    loop {
        let deadline = *lease.borrow_and_update();
        tokio::select! {
            biased;
            change = lease.changed() => {
                if change.is_err() {
                    return std::future::pending().await;
                }
            }
            () = async {
                if let Some(deadline) = deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => return,
        }
    }
}

enum Action {
    Start { kind: CallKind, sdp: String },
    Accept { sdp: String },
    Ice { candidate: serde_json::Value },
    End { reason: String },
}

struct Command {
    request_id: Option<Uuid>,
    call_id: Option<CallId>,
    room_id: RoomId,
    peer_id: ParticipantId,
    phase: &'static str,
    action: Action,
}

impl Command {
    fn from_frame(frame: ClientFrame) -> Option<Self> {
        let (request_id, call_id, room_id, peer_id, phase, action) = match frame {
            ClientFrame::DirectCallStart {
                request_id,
                room_id,
                peer_id,
                kind,
                sdp,
            } => (
                Some(request_id),
                None,
                room_id,
                peer_id,
                "start",
                Action::Start { kind, sdp },
            ),
            ClientFrame::DirectCallAccept {
                request_id,
                call_id,
                room_id,
                peer_id,
                sdp,
            } => (
                Some(request_id),
                Some(call_id),
                room_id,
                peer_id,
                "accept",
                Action::Accept { sdp },
            ),
            ClientFrame::DirectCallIce {
                call_id,
                room_id,
                peer_id,
                candidate,
            } => (
                None,
                Some(call_id),
                room_id,
                peer_id,
                "ice",
                Action::Ice { candidate },
            ),
            ClientFrame::DirectCallEnd {
                request_id,
                call_id,
                room_id,
                peer_id,
                reason,
            } => (
                Some(request_id),
                Some(call_id),
                room_id,
                peer_id,
                "end",
                Action::End { reason },
            ),
            _ => return None,
        };
        Some(Self {
            request_id,
            call_id,
            room_id,
            peer_id,
            phase,
            action,
        })
    }

    fn key(&self) -> DirectCallKey {
        DirectCallKey {
            call_id: self.call_id.expect("existing call id"),
            room_id: self.room_id,
            peer_id: self.peer_id,
        }
    }
}

fn wire(frame: &ServerFrame<'_>) -> aero_common::Result<String> {
    Ok(serde_json::to_string(frame)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn direct_call_watchdog_uses_only_the_last_confirmed_deadline() {
        let (confirmed, lease) = watch::channel(None);
        let mut expiry = std::pin::pin!(local_lease_expired(Some(lease)));
        assert!(futures::poll!(&mut expiry).is_pending());

        confirmed.send_replace(Some(Instant::now() + DIRECT_CALL_SOCKET_LEASE));
        assert!(futures::poll!(&mut expiry).is_pending());
        confirmed.send_replace(None);
        assert!(futures::poll!(&mut expiry).is_pending());

        // An already-expired last success models a long renewal outage. The
        // watchdog does not wait for any further traffic or storage result.
        confirmed.send_replace(Some(Instant::now() - Duration::from_secs(1)));
        tokio::time::timeout(Duration::from_secs(1), expiry)
            .await
            .expect("watchdog must retire a socket without a confirmed lease");
    }
}
