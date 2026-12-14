use super::super::{AppState, ClientFrame, Message, ParticipantId, ServerFrame, Ulid};
use aero_common::{Error, Result};
use aero_storage::live_presence::public_viewers::{PublicWatch, PUBLIC_VIEW_LEASE};
use futures::future::join_all;
use std::time::Duration;
use tokio::{sync::mpsc, time::Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const OPERATION_LIMIT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy)]
struct Selection {
    key: PublicWatch,
    request: Uuid,
    expires: Instant,
}

struct RetiredSelection {
    selection: Selection,
    release_pending: bool,
}

pub(in crate::ws::ws_impl) struct SocketWatch {
    actor: ParticipantId,
    enabled: bool,
    active: Option<Selection>,
    retired: Option<RetiredSelection>,
    provisional: Option<PublicWatch>,
    ping: Option<Uuid>,
    close: CancellationToken,
}

impl SocketWatch {
    pub(in crate::ws::ws_impl) fn new(
        actor: ParticipantId,
        enabled: bool,
        close: CancellationToken,
    ) -> Self {
        Self {
            actor,
            enabled,
            active: None,
            retired: None,
            provisional: None,
            ping: None,
            close,
        }
    }

    pub(in crate::ws::ws_impl) async fn handle(
        &mut self,
        frame: ClientFrame,
        state: &AppState,
        tx: &mpsc::Sender<Message>,
    ) {
        let Ok(permit) = tx.try_reserve() else {
            self.close.cancel();
            return;
        };
        let (request_id, stream_id, watch_id, phase, result) = match frame {
            ClientFrame::WatchPublicLive {
                request_id,
                stream_id,
            } => {
                let result = self.watch(state, request_id, stream_id).await;
                (request_id, stream_id, None, "watch", result)
            }
            ClientFrame::UnwatchPublicLive {
                request_id,
                stream_id,
                watch_id,
            } => {
                let result = self.unwatch(state, request_id, stream_id, watch_id).await;
                (request_id, stream_id, Some(watch_id), "unwatch", result)
            }
            _ => return,
        };
        let response = result.unwrap_or_else(|error| ServerFrame::PublicLiveViewError {
            request_id,
            stream_id,
            watch_id,
            phase,
            code: error.code(),
        });
        if let Ok(text) = serde_json::to_string(&response) {
            permit.send(Message::Text(text));
        }
    }

    async fn watch(
        &mut self,
        state: &AppState,
        request: Uuid,
        stream: Ulid,
    ) -> Result<ServerFrame<'static>> {
        self.require_enabled()?;
        if state
            .shutting_down
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return Err(unavailable());
        }
        if read_status(state, stream, self.actor).await? != "live" {
            return Err(Error::Conflict("stream is not live".into()));
        }
        if let Some(active) = self.active.filter(|active| active.request == request) {
            if active.key.stream != stream || active.expires <= Instant::now() {
                return Err(watch_mismatch());
            }
            return Ok(ready(active));
        }
        if self
            .retired
            .as_ref()
            .is_some_and(|retired| retired.selection.request == request)
        {
            return Err(watch_mismatch());
        }
        self.release_provisional(state).await;
        let key = PublicWatch {
            stream,
            actor: self.actor,
            watch_id: Uuid::new_v4(),
        };
        // Track this socket's candidate even if the surrounding frame future
        // gets cancelled while Redis is returning the join result.
        self.provisional = Some(key);
        let requested_at = Instant::now();
        let store = state.stream_viewers.public_viewers();
        let admitted = async {
            tokio::time::timeout(OPERATION_LIMIT, store.join(key))
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?;
            if read_status(state, stream, self.actor).await? != "live" {
                return Err(Error::Conflict("stream is not live".into()));
            }
            Ok(())
        }
        .await;
        if let Err(error) = admitted {
            self.release_provisional(state).await;
            return Err(error);
        }
        self.clear_active(state).await;
        self.provisional = None;
        let selection = Selection {
            key,
            request,
            expires: requested_at + PUBLIC_VIEW_LEASE,
        };
        self.active = Some(selection);
        Ok(ready(selection))
    }

    async fn unwatch(
        &mut self,
        state: &AppState,
        request_id: Uuid,
        stream_id: Ulid,
        watch_id: Uuid,
    ) -> Result<ServerFrame<'static>> {
        self.require_enabled()?;
        let matches = |selection: Selection| {
            selection.key.stream == stream_id && selection.key.watch_id == watch_id
        };
        if self.active.is_some_and(matches) {
            self.clear_active(state).await;
        } else if self
            .retired
            .as_ref()
            .is_some_and(|retired| matches(retired.selection))
        {
            self.release_retired(state).await;
        } else {
            return Err(watch_mismatch());
        }
        if self
            .retired
            .as_ref()
            .is_some_and(|retired| retired.release_pending)
        {
            return Err(unavailable());
        }
        Ok(ServerFrame::PublicLiveUnwatched {
            request_id,
            stream_id,
            watch_id,
        })
    }

    fn require_enabled(&self) -> Result<()> {
        if !self.enabled {
            return Err(unavailable());
        }
        Ok(())
    }

    pub(in crate::ws::ws_impl) fn deadline(&self) -> Option<Instant> {
        self.active.map(|active| active.expires)
    }

    pub(in crate::ws::ws_impl) async fn expire(
        &mut self,
        state: &AppState,
        tx: &mpsc::Sender<Message>,
    ) {
        self.end_watch(state, tx, "expired").await;
    }

    pub(in crate::ws::ws_impl) async fn tick(
        &mut self,
        state: &AppState,
        tx: &mpsc::Sender<Message>,
    ) {
        self.release_provisional(state).await;
        self.release_retired(state).await;
        let Some(active) = self.active else { return };
        if active.expires <= Instant::now() {
            self.end_watch(state, tx, "expired").await;
            return;
        }
        let nonce = Uuid::new_v4();
        let mut payload = Vec::with_capacity(17);
        payload.push(b'P');
        payload.extend_from_slice(nonce.as_bytes());
        if tx.try_send(Message::Ping(payload)).is_ok() {
            self.ping = Some(nonce);
        }
    }

    pub(in crate::ws::ws_impl) async fn pong(
        &mut self,
        payload: &[u8],
        state: &AppState,
        tx: &mpsc::Sender<Message>,
    ) {
        let Some(active) = self.active else { return };
        if payload.first() != Some(&b'P')
            || !self
                .ping
                .is_some_and(|nonce| nonce.as_bytes().as_slice() == &payload[1..])
        {
            return;
        }
        self.ping = None;
        if active.expires <= Instant::now() {
            self.end_watch(state, tx, "expired").await;
            return;
        }
        match read_status(state, active.key.stream, self.actor).await {
            Ok(status) if status == "live" => {}
            Ok(status) if status == "ended" => {
                self.end_watch(state, tx, "ended").await;
                return;
            }
            Ok(_) | Err(Error::NotFound(_) | Error::Forbidden(_)) => {
                self.end_watch(state, tx, "unavailable").await;
                return;
            }
            Err(_) => return,
        }
        let requested_at = Instant::now();
        if active.expires <= requested_at {
            self.end_watch(state, tx, "expired").await;
            return;
        }
        let store = state.stream_viewers.public_viewers();
        match tokio::time::timeout_at(
            active.expires.min(requested_at + OPERATION_LIMIT),
            store.renew(active.key),
        )
        .await
        {
            Ok(Ok(true)) => {
                self.active = Some(Selection {
                    expires: requested_at + PUBLIC_VIEW_LEASE,
                    ..active
                });
            }
            Ok(Ok(false)) => self.end_watch(state, tx, "expired").await,
            _ => {} // A temporary failure cannot extend the last confirmed lease.
        }
    }

    async fn end_watch(
        &mut self,
        state: &AppState,
        tx: &mpsc::Sender<Message>,
        reason: &'static str,
    ) {
        let Some(active) = self.active else { return };
        self.clear_active(state).await;
        let frame = ServerFrame::PublicLiveWatchEnded {
            stream_id: active.key.stream,
            watch_id: active.key.watch_id,
            reason,
        };
        if !serde_json::to_string(&frame).is_ok_and(|text| tx.try_send(Message::Text(text)).is_ok())
        {
            self.close.cancel();
        }
    }

    async fn clear_active(&mut self, state: &AppState) {
        if let Some(selection) = self.active.take() {
            self.ping = None;
            self.retired = Some(RetiredSelection {
                selection,
                release_pending: true,
            });
            self.release_retired(state).await;
        }
    }

    async fn release_provisional(&mut self, state: &AppState) {
        if let Some(key) = self.provisional {
            if release(state, key).await {
                self.provisional = None;
            }
        }
    }

    async fn release_retired(&mut self, state: &AppState) {
        if let Some(retired) = self
            .retired
            .as_mut()
            .filter(|retired| retired.release_pending)
        {
            retired.release_pending = !release(state, retired.selection.key).await;
        }
    }

    pub(in crate::ws::ws_impl) async fn retire(&mut self, state: &AppState) {
        let keys = [
            self.active.take().map(|active| active.key),
            self.retired
                .take()
                .filter(|retired| retired.release_pending)
                .map(|retired| retired.selection.key),
            self.provisional.take(),
        ];
        for released in join_all(keys.into_iter().flatten().map(|key| release(state, key))).await {
            if !released {
                tracing::debug!(actor = %self.actor, "public viewer release will fall back to lease expiry");
            }
        }
    }
}

fn ready(selection: Selection) -> ServerFrame<'static> {
    ServerFrame::PublicLiveReady {
        request_id: selection.request,
        stream_id: selection.key.stream,
        watch_id: selection.key.watch_id,
        status: "live",
    }
}

async fn release(state: &AppState, key: PublicWatch) -> bool {
    let store = state.stream_viewers.public_viewers();
    matches!(
        tokio::time::timeout(OPERATION_LIMIT, store.leave(key)).await,
        Ok(Ok(()))
    )
}

async fn read_status(state: &AppState, stream: Ulid, actor: ParticipantId) -> Result<String> {
    tokio::time::timeout(
        OPERATION_LIMIT,
        state.live.public_stream_status(stream, actor),
    )
    .await
    .map_err(|_| unavailable())?
}

fn unavailable() -> Error {
    Error::Upstream("public viewer unavailable".into())
}

fn watch_mismatch() -> Error {
    Error::Conflict("watch is not current on this connection".into())
}
