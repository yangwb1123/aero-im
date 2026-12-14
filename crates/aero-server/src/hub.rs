//! In-memory WebSocket connection registry.
//!
//! Maps `ParticipantId` to one or more open WebSocket sinks. A single user may have
//! multiple devices, so each participant holds a `Vec<WsSender>`.
//!
//! NATS is the source of truth for cross-instance delivery; the Hub fans-out within
//! the local process only. Each process subscribes to `im.room.*` (durable consumer
//! per instance) and pushes incoming envelopes through the Hub.
//!
//! ## Back-pressure (OOM guard)
//!
//! Each connection's outbound queue is a **bounded** `mpsc` channel. A slow or
//! stalled client therefore cannot make the broadcaster grow memory without
//! limit. When a queue is full, fan-out never blocks: it drops the message and
//! (per [`WsConfig::disconnect_on_full`]) disconnects the laggy client by
//! cancelling its [`CancellationToken`] and pruning it from the registry.
//!
//! ## O(1) unregister
//!
//! A `participant → {rooms, streams, calls}` reverse index means disconnecting a
//! client only touches that client's own memberships instead of scanning every
//! room / stream / call in the process.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use aero_common::metrics::{self, names};
use aero_common::{CallId, ParticipantId, RoomId, SessionId};
use dashmap::DashMap;
use serde::Serialize;
use tokio::sync::mpsc::{self, error::TrySendError};
use tokio_util::sync::CancellationToken;
use tracing::debug;
use ulid::Ulid;

use crate::config::WsConfig;

/// The frame enqueued once per loss episode in drop-only mode (ROADMAP 第三版
/// 方向一: slow-consumer resync). It tells the client "frames were dropped
/// while your queue was full — re-pull what you missed via the REST `?since=`
/// path". One per episode, not per dropped frame, so a stalled client costs
/// one extra frame rather than a flood.
const RESYNC_FRAME: &str = r#"{"type":"resync"}"#;
const PARTICIPANT_LOCK_SHARDS: usize = 64;

/// Fixed stripes serialize lifecycle without another attacker-controlled map.
struct ParticipantLocks([Mutex<()>; PARTICIPANT_LOCK_SHARDS]);

impl Default for ParticipantLocks {
    fn default() -> Self {
        Self(std::array::from_fn(|_| Mutex::new(())))
    }
}

impl ParticipantLocks {
    fn lock(&self, pid: ParticipantId) -> MutexGuard<'_, ()> {
        let shard = usize::from(pid.as_ulid().to_bytes()[15]) % PARTICIPANT_LOCK_SHARDS;
        self.0[shard]
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// A handle to one connection's bounded outbound queue plus a kill-switch.
///
/// Cloneable: the Hub keeps a clone to fan-out, while the connection task keeps
/// one for its own replies. `close` lets the broadcaster (or any holder) tear
/// down a misbehaving connection without coordinating through the socket task.
#[derive(Clone)]
pub struct WsSender {
    tx: mpsc::Sender<axum::extract::ws::Message>,
    close: CancellationToken,
    socket_id: uuid::Uuid,
    direct_call: bool,
    /// Stable authenticated session carried by this socket's access JWT.
    /// Legacy sid-less JWTs retain `None` and can only be closed by a
    /// participant-wide revocation.
    session_id: Option<SessionId>,
    /// True while this connection is inside a loss episode: at least one frame
    /// was dropped on a full queue (drop-only mode) and the client has not yet
    /// been told. Shared across clones (the Hub's fan-out copy sets it; any
    /// copy observing recovered capacity clears it by enqueueing one
    /// [`RESYNC_FRAME`]).
    lossy: Arc<AtomicBool>,
}

impl WsSender {
    /// Wrap a bounded sender + its cancellation token.
    #[must_use]
    pub fn new(tx: mpsc::Sender<axum::extract::ws::Message>, close: CancellationToken) -> Self {
        Self {
            tx,
            close,
            socket_id: uuid::Uuid::new_v4(),
            direct_call: false,
            session_id: None,
            lossy: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Wrap a bounded sender authenticated as one stable login session.
    #[must_use]
    pub fn for_session(
        tx: mpsc::Sender<axum::extract::ws::Message>,
        close: CancellationToken,
        session_id: SessionId,
    ) -> Self {
        Self {
            tx,
            close,
            socket_id: uuid::Uuid::new_v4(),
            direct_call: false,
            session_id: Some(session_id),
            lossy: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Non-blocking enqueue. Never awaits, so the broadcaster can't be stalled
    /// by a slow consumer.
    fn try_send(
        &self,
        msg: axum::extract::ws::Message,
    ) -> Result<(), TrySendError<axum::extract::ws::Message>> {
        self.tx.try_send(msg)
    }

    /// Signal this connection to shut down (laggy / evicted client).
    pub fn close(&self) {
        self.close.cancel();
    }

    pub(crate) fn socket_id(&self) -> uuid::Uuid {
        self.socket_id
    }

    pub(crate) fn with_direct_call(mut self, active: bool) -> Self {
        self.direct_call = active;
        self
    }

    /// True if both handles feed the same underlying channel (identity for
    /// unregister, since `Sender` has no pointer identity).
    #[must_use]
    pub fn same_channel(&self, other: &WsSender) -> bool {
        self.tx.same_channel(&other.tx)
    }

    #[must_use]
    fn belongs_to_session(&self, session_id: SessionId) -> bool {
        self.session_id == Some(session_id)
    }
}

/// Reverse index of everything a single participant is subscribed to, so cleanup
/// on disconnect is proportional to *that participant's* footprint, not the
/// global topology.
#[derive(Default)]
struct ParticipantSubs {
    rooms: HashSet<RoomId>,
    streams: HashSet<Ulid>,
    calls: HashSet<CallId>,
}

impl ParticipantSubs {
    fn is_empty(&self) -> bool {
        self.rooms.is_empty() && self.streams.is_empty() && self.calls.is_empty()
    }
}

#[derive(Clone, Copy)]
struct CallFanout {
    only: Option<uuid::Uuid>,
    except: Option<uuid::Uuid>,
    direct_only: bool,
    retire_on_full: bool,
}

#[derive(Default)]
pub struct Hub {
    /// participant → connections
    conns: DashMap<ParticipantId, Vec<WsSender>>,
    /// room → joined participants (for presence broadcasts within this process)
    rooms: DashMap<RoomId, Vec<ParticipantId>>,
    /// live stream → watching participants (for danmaku/gift/viewer fan-out)
    stream_watchers: DashMap<Ulid, Vec<ParticipantId>>,
    /// group call → joined participants (P6 mesh roster)
    call_rosters: DashMap<CallId, Vec<ParticipantId>>,
    /// participant → {rooms, streams, calls} reverse index (O(1)-ish unregister)
    subs: DashMap<ParticipantId, ParticipantSubs>,
    participant_locks: ParticipantLocks,
    /// When a connection's bounded queue is full, also disconnect it (vs. only
    /// dropping the message).
    disconnect_on_full: bool,
    /// Metrics sink for the connection gauge. `None` (the default / production
    /// path) emits to the process-global registry via the free functions; tests
    /// inject a fresh [`Registry`] so the gauge can be asserted in isolation,
    /// immune to other parallel tests mutating the global gauge.
    metrics: Option<Arc<aero_common::metrics::Registry>>,
}

impl Hub {
    #[must_use]
    pub fn new() -> Arc<Self> {
        Self::with_ws_config(WsConfig::default())
    }

    /// Construct with explicit WS back-pressure policy.
    #[must_use]
    pub fn with_ws_config(cfg: WsConfig) -> Arc<Self> {
        Arc::new(Self {
            disconnect_on_full: cfg.disconnect_on_full,
            ..Self::default()
        })
    }

    /// Test-only: build a Hub whose connection gauge writes to `registry`
    /// (instead of the process-global one), so gauge assertions are isolated from
    /// other parallel tests sharing the global registry.
    #[cfg(test)]
    fn with_metrics_registry(
        cfg: WsConfig,
        registry: Arc<aero_common::metrics::Registry>,
    ) -> Arc<Self> {
        Arc::new(Self {
            disconnect_on_full: cfg.disconnect_on_full,
            metrics: Some(registry),
            ..Self::default()
        })
    }

    /// Increment the connection gauge on whichever registry is wired.
    fn gauge_inc(&self) {
        match &self.metrics {
            Some(r) => r.inc_gauge(names::WS_CONNECTIONS),
            None => metrics::inc_gauge(names::WS_CONNECTIONS),
        }
    }

    /// Decrement the connection gauge on whichever registry is wired.
    fn gauge_dec(&self) {
        match &self.metrics {
            Some(r) => r.dec_gauge(names::WS_CONNECTIONS),
            None => metrics::dec_gauge(names::WS_CONNECTIONS),
        }
    }

    pub fn register(&self, pid: ParticipantId, tx: WsSender) {
        let _participant_guard = self.participant_locks.lock(pid);
        self.conns.entry(pid).or_default().push(tx);
        // Connection-count gauge (ROADMAP 方向四): one inc per *connection*, so a
        // multi-device user contributes once per open socket. Paired with the
        // dec in `unregister` / laggy-prune so the gauge tracks live sockets.
        self.gauge_inc();
        debug!(%pid, "ws registered");
    }

    /// Cancel every local socket authenticated under one stable session.
    ///
    /// Returns the number of sockets signalled. They remove themselves from the
    /// registry through [`Self::unregister`] when their connection task wakes.
    pub fn disconnect_session(&self, pid: ParticipantId, session_id: SessionId) -> usize {
        self.conns.get(&pid).map_or(0, |connections| {
            connections
                .iter()
                .filter(|sender| sender.belongs_to_session(session_id))
                .map(|sender| {
                    sender.close();
                    1
                })
                .sum()
        })
    }

    /// Cancel every local socket for `pid`, including legacy sid-less sockets.
    pub fn disconnect_participant(&self, pid: ParticipantId) -> usize {
        self.conns.get(&pid).map_or(0, |connections| {
            connections
                .iter()
                .map(|sender| {
                    sender.close();
                    1
                })
                .sum()
        })
    }

    /// Cancel all local sockets except those authenticated under `keep`.
    ///
    /// A legacy sid-less connection cannot prove it is the kept session, so it
    /// is closed fail-safe.
    pub fn disconnect_other_sessions(&self, pid: ParticipantId, keep: SessionId) -> usize {
        self.conns.get(&pid).map_or(0, |connections| {
            connections
                .iter()
                .filter(|sender| !sender.belongs_to_session(keep))
                .map(|sender| {
                    sender.close();
                    1
                })
                .sum()
        })
    }

    /// Remove one socket and return whether it was the participant's last local
    /// connection.
    pub fn unregister(&self, pid: ParticipantId, tx: &WsSender) -> bool {
        let _participant_guard = self.participant_locks.lock(pid);
        // Did this close the participant's LAST open socket? Only then may we
        // tear down their subscriptions. Fan-out routes by participant id (every
        // socket of `pid` receives), so purging the room/stream/call forward
        // maps while another socket is still open would silently stop delivery
        // to that socket — e.g. closing the phone muting the still-open desktop
        // (ROADMAP 方向一). A missing `conns` entry means no sockets remain, so
        // teardown is also correct (and idempotent) in that case.
        let mut removed = 0;
        self.conns.remove_if_mut(&pid, |_, connections| {
            let before = connections.len();
            connections.retain(|sender| !sender.same_channel(tx));
            removed = before - connections.len();
            connections.is_empty()
        });
        for _ in 0..removed {
            self.gauge_dec();
        }
        let last_socket_closed = !self.conns.contains_key(&pid);

        // Purge this participant from every room/stream/call it joined — but only
        // once the last socket is gone. We visit only `pid`'s *own* subscriptions
        // via the reverse index, so cost is O(this participant's footprint)
        // instead of O(total rooms + streams + calls).
        if last_socket_closed {
            if let Some((_, subs)) = self.subs.remove(&pid) {
                for room in &subs.rooms {
                    remove_from_forward(&self.rooms, room, pid);
                }
                for stream in &subs.streams {
                    remove_from_forward(&self.stream_watchers, stream, pid);
                }
                for call in &subs.calls {
                    remove_from_forward(&self.call_rosters, call, pid);
                }
            }
        }
        debug!(%pid, "ws unregistered");
        last_socket_closed
    }

    pub fn join_room(&self, room: RoomId, pid: ParticipantId) {
        let _participant_guard = self.participant_locks.lock(pid);
        let mut entry = self.rooms.entry(room).or_default();
        if !entry.contains(&pid) {
            entry.push(pid);
        }
        self.subs.entry(pid).or_default().rooms.insert(room);
    }

    #[must_use]
    pub fn room_members_online(&self, room: RoomId) -> Vec<ParticipantId> {
        self.rooms.get(&room).map(|e| e.clone()).unwrap_or_default()
    }

    /// The rooms a participant has joined on THIS node (from the reverse index).
    /// Used to fan out cluster-wide presence heartbeats/leaves to Redis on ping
    /// and disconnect. Empty when the participant has joined no room channels.
    #[must_use]
    pub fn rooms_of(&self, pid: ParticipantId) -> Vec<RoomId> {
        self.subs
            .get(&pid)
            .map(|s| s.rooms.iter().copied().collect())
            .unwrap_or_default()
    }

    // ---- live-stream watcher tracking (P4 互动直播) ----

    /// Mark a participant as watching a stream. Idempotent per participant
    /// (one entry even across multiple devices), so the viewer count reflects
    /// distinct people.
    pub fn watch_stream(&self, stream_id: Ulid, pid: ParticipantId) {
        let _participant_guard = self.participant_locks.lock(pid);
        let mut entry = self.stream_watchers.entry(stream_id).or_default();
        if !entry.contains(&pid) {
            entry.push(pid);
        }
        self.subs.entry(pid).or_default().streams.insert(stream_id);
    }

    /// Stop watching a stream; drops the watcher set entirely once empty.
    pub fn unwatch_stream(&self, stream_id: Ulid, pid: ParticipantId) {
        let _participant_guard = self.participant_locks.lock(pid);
        remove_from_forward(&self.stream_watchers, &stream_id, pid);
        if let Some(mut subs) = self.subs.get_mut(&pid) {
            subs.streams.remove(&stream_id);
            let empty = subs.is_empty();
            drop(subs);
            if empty {
                self.subs.remove_if(&pid, |_, v| v.is_empty());
            }
        }
    }

    /// Participants currently watching a stream (this process only).
    #[must_use]
    pub fn stream_watchers(&self, stream_id: Ulid) -> Vec<ParticipantId> {
        self.stream_watchers
            .get(&stream_id)
            .map(|e| e.clone())
            .unwrap_or_default()
    }

    /// Distinct viewer count for a stream (this process only).
    #[must_use]
    pub fn stream_viewer_count(&self, stream_id: Ulid) -> u32 {
        self.stream_watchers
            .get(&stream_id)
            .map_or(0, |e| u32::try_from(e.len()).unwrap_or(u32::MAX))
    }

    /// Send a JSON-serializable payload to every connection of every recipient.
    pub fn fan_out<T: Serialize>(&self, recipients: &[ParticipantId], payload: &T) {
        let json = match serde_json::to_string(payload) {
            Ok(s) => s,
            Err(e) => {
                tracing::error!(error = ?e, "hub fan_out serialize");
                return;
            }
        };
        self.fan_out_raw(recipients, &json);
    }

    /// Send a pre-serialized text frame to every connection of every recipient.
    /// Useful when the JSON has already been built upstream.
    ///
    /// Enqueues without ever blocking. If a connection's bounded queue is full
    /// the message is dropped (slow-consumer policy) and, when configured, the
    /// connection is disconnected and pruned. Closed connections are pruned too.
    pub fn fan_out_raw(&self, recipients: &[ParticipantId], text: &str) {
        Self::fan_out_arc_inner(self, recipients, &Arc::from(text.to_owned()), None);
    }

    /// Like [`fan_out_raw`] but takes a pre-built `Arc<String>` so the caller
    /// pays the serialization/ownership cost exactly once; the fan-out loop
    /// shares the text via cheap Arc clones (ROADMAP 第二次分析·方向五).
    #[allow(clippy::needless_pass_by_value)] // Arc ownership is the public contract
    pub fn fan_out_arc(&self, recipients: &[ParticipantId], text: Arc<String>) {
        Self::fan_out_arc_inner(self, recipients, &text, None);
    }

    pub(crate) fn fan_out_direct(
        &self,
        recipient: ParticipantId,
        text: String,
        only: Option<uuid::Uuid>,
        except: Option<uuid::Uuid>,
        terminal: bool,
    ) {
        self.fan_out_arc_inner(
            &[recipient],
            &Arc::new(text),
            Some(CallFanout {
                only,
                except,
                direct_only: true,
                retire_on_full: terminal && only.is_some(),
            }),
        );
    }

    pub(crate) fn fan_out_group_owner(
        &self,
        recipient: ParticipantId,
        socket: uuid::Uuid,
        text: String,
    ) {
        // The media owner is recorded only for a socket that previously
        // negotiated and acknowledged group-call control on this gateway.
        self.fan_out_arc_inner(
            &[recipient],
            &Arc::new(text),
            Some(CallFanout {
                only: Some(socket),
                except: None,
                direct_only: false,
                retire_on_full: true,
            }),
        );
    }

    /// Shared implementation for both `fan_out_raw` and `fan_out_arc`.
    fn fan_out_arc_inner(
        &self,
        recipients: &[ParticipantId],
        text: &Arc<String>,
        call_scope: Option<CallFanout>,
    ) {
        for pid in recipients {
            let _participant_guard = self.participant_locks.lock(*pid);
            // `get_mut` so we can prune dead/laggy senders in place. The write
            // guard is scoped to this one participant's entry.
            let Some(mut senders) = self.conns.get_mut(pid) else {
                continue;
            };
            let mut drop_idx: Vec<usize> = Vec::new();
            for (i, tx) in senders.iter().enumerate() {
                if call_scope.is_some_and(|scope| {
                    (scope.direct_only && !tx.direct_call)
                        || scope.only.is_some_and(|id| tx.socket_id != id)
                        || scope.except == Some(tx.socket_id)
                }) {
                    continue;
                }
                let retire_on_full = call_scope.is_some_and(|scope| scope.retire_on_full);
                // A resync marker is a delivery fence, so it must precede the
                // first post-loss frame. Otherwise that newer message can be
                // application-ACKed before the async REST catch-up even starts.
                if tx.lossy.swap(false, Ordering::Relaxed) {
                    match tx.try_send(axum::extract::ws::Message::Text(RESYNC_FRAME.to_owned())) {
                        Ok(()) => {
                            debug!(%pid, "ws loss episode ended — resync fence enqueued");
                        }
                        Err(TrySendError::Full(_)) => {
                            if retire_on_full {
                                tx.close();
                                drop_idx.push(i);
                            } else {
                                tx.lossy.store(true, Ordering::Relaxed);
                            }
                            continue;
                        }
                        Err(TrySendError::Closed(_)) => {
                            drop_idx.push(i);
                            continue;
                        }
                    }
                }
                match tx.try_send(axum::extract::ws::Message::Text((**text).clone())) {
                    Ok(()) => {}
                    Err(TrySendError::Full(_)) => {
                        // Slow consumer: drop this frame. Optionally evict.
                        if self.disconnect_on_full || retire_on_full {
                            // No lossy bookkeeping here: disconnect mode already
                            // self-heals — the evicted client reconnects with its
                            // `?since=` cursor and the WS backfill replays what
                            // it missed.
                            tx.close();
                            drop_idx.push(i);
                            debug!(%pid, "ws send queue full — disconnecting laggy client");
                        } else {
                            // Drop-only mode: open (or extend) a loss episode so
                            // the client is told to resync once capacity returns.
                            tx.lossy.store(true, Ordering::Relaxed);
                            debug!(%pid, "ws send queue full — dropping frame (episode open)");
                        }
                    }
                    Err(TrySendError::Closed(_)) => {
                        // Receiver gone; reap the stale handle.
                        drop_idx.push(i);
                    }
                }
            }
            if !drop_idx.is_empty() {
                // Each pruned sender is a live socket going away (closed receiver
                // or evicted laggy client) without a matching `unregister`, so keep
                // the connection gauge honest by decrementing here too.
                for _ in 0..drop_idx.len() {
                    self.gauge_dec();
                }
                // Remove highest indices first so earlier ones stay valid.
                for i in drop_idx.into_iter().rev() {
                    senders.swap_remove(i);
                }
                let empty = senders.is_empty();
                drop(senders);
                if empty {
                    self.conns.remove_if(pid, |_, value| value.is_empty());
                }
            }
        }
    }

    // ---- group-call roster (P6 mesh) ----

    /// Add a participant to a call roster, returning the members who were
    /// *already* present (whom the joiner must establish a connection to).
    pub fn call_join(&self, call_id: CallId, pid: ParticipantId) -> Vec<ParticipantId> {
        let _participant_guard = self.participant_locks.lock(pid);
        let mut entry = self.call_rosters.entry(call_id).or_default();
        let existing: Vec<ParticipantId> = entry.iter().copied().filter(|p| *p != pid).collect();
        if !entry.contains(&pid) {
            entry.push(pid);
        }
        drop(entry);
        self.subs.entry(pid).or_default().calls.insert(call_id);
        existing
    }

    /// Remove a participant from a call roster; drops the roster once empty.
    pub fn call_leave(&self, call_id: CallId, pid: ParticipantId) {
        let _participant_guard = self.participant_locks.lock(pid);
        remove_from_forward(&self.call_rosters, &call_id, pid);
        if let Some(mut subs) = self.subs.get_mut(&pid) {
            subs.calls.remove(&call_id);
            let empty = subs.is_empty();
            drop(subs);
            if empty {
                self.subs.remove_if(&pid, |_, v| v.is_empty());
            }
        }
    }

    /// Drop an ended call's complete local roster and every corresponding
    /// reverse-index entry. Idempotent for duplicate durable `CallEnd` delivery.
    pub fn call_end(&self, call_id: CallId) -> Vec<ParticipantId> {
        let members = self
            .call_rosters
            .remove(&call_id)
            .map_or_else(Vec::new, |(_, members)| members);
        for participant in &members {
            let _participant_guard = self.participant_locks.lock(*participant);
            if let Some(mut subs) = self.subs.get_mut(participant) {
                subs.calls.remove(&call_id);
                let empty = subs.is_empty();
                drop(subs);
                if empty {
                    self.subs
                        .remove_if(participant, |_, value| value.is_empty());
                }
            }
        }
        members
    }

    /// Current members of a call (this process only).
    #[must_use]
    pub fn call_members(&self, call_id: CallId) -> Vec<ParticipantId> {
        self.call_rosters
            .get(&call_id)
            .map(|e| e.clone())
            .unwrap_or_default()
    }
}

/// Remove `pid` from one forward-map entry, dropping the entry once empty. Shared
/// by `unregister` (via the reverse index) and the explicit leave/unwatch paths.
fn remove_from_forward<K: std::hash::Hash + Eq>(
    map: &DashMap<K, Vec<ParticipantId>>,
    key: &K,
    pid: ParticipantId,
) {
    map.remove_if_mut(key, |_, participants| {
        participants.retain(|participant| *participant != pid);
        participants.is_empty()
    });
}

#[cfg(test)]
mod tests;
