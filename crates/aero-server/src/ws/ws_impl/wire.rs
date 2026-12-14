//! Wire-only protocol types, moved unchanged from the endpoint module.
use super::{
    Block, CallEvent, CallId, CallKind, CallMode, CanvasId, Deserialize, MembershipOp, MessageId,
    NotificationKind, ParticipantId, PinOp, PollId, PollOp, ReactionOp, RoomId, Serialize,
    SessionId, SfuPublisherDescription, SfuSubscription, StreamEvent, Ulid,
};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ClientFrame {
    /// Subscribe local presence; cursor mode also certifies a newly joined room.
    JoinRoom {
        room_id: RoomId,
    },
    /// Send a new message.
    SendMessage {
        room_id: RoomId,
        blocks: Vec<Block>,
        /// Stable sender-generated UUID for retry-safe persistence.
        #[serde(default)]
        client_message_id: Option<uuid::Uuid>,
        #[serde(default)]
        reply_to: Option<MessageId>,
        /// Optional sender-set TTL in seconds. If > 0, the message is
        /// hard-deleted by the ephemeral sweep once this many seconds elapse.
        #[serde(default)]
        expires_after_secs: Option<u64>,
    },
    /// Send a new message authored as Markdown text (ROADMAP6 方向三 富文本管线
    /// edge entry). Purely additive over `SendMessage { blocks }`: the only
    /// difference is the body arrives as a Markdown string, which the edge parses
    /// into the same `Vec<Block>` via [`aero_common::markdown::parse_markdown_to_blocks`]
    /// before going down the *identical* send path (access / rate / slowmode /
    /// ephemeral TTL). Structured-block clients are entirely unaffected.
    ///
    /// `@mention`s currently land as nil-id `Block::Mention` markers (the parser
    /// only captures `display_name`; resolving it to a `ParticipantId` needs a
    /// workspace-scoped lookup) — see the handler note. This is a follow-up, not a
    /// regression: nil-id mentions are a harmless no-op in the notify pipeline.
    SendMarkdown {
        room_id: RoomId,
        markdown: String,
        #[serde(default)]
        client_message_id: Option<uuid::Uuid>,
        #[serde(default)]
        reply_to: Option<MessageId>,
        /// Optional sender-set TTL in seconds. If > 0, the message is
        /// hard-deleted by the ephemeral sweep once this many seconds elapse.
        #[serde(default)]
        expires_after_secs: Option<u64>,
    },
    /// Edit an existing message (sender only). `expected_version` is the
    /// optimistic-lock check (migration 0157) — see `EditMessageReq` in
    /// `routes.rs` for the equivalent REST contract.
    EditMessage {
        id: MessageId,
        blocks: Vec<Block>,
        #[serde(default)]
        expected_version: Option<i32>,
    },
    /// Soft-delete a message.
    DeleteMessage {
        id: MessageId,
    },
    /// Recall (撤回) a message: the author or a room admin/owner replaces its
    /// content with the system placeholder and broadcasts the updated message.
    RecallMessage {
        id: MessageId,
    },
    /// Toggle a reaction.
    React {
        message_id: MessageId,
        emoji: String,
    },
    /// Mark a room read up to the given message.
    MarkRead {
        room_id: RoomId,
        last_message_id: MessageId,
    },
    /// Acknowledge durable receipt of a message (ROADMAP 方向三·A). Distinct from
    /// `MarkRead` (visual "seen"): this advances the per-room DELIVERY cursor — the
    /// Last-Known-Good point reconnect resumes each room from. Monotonic on the
    /// transactional `delivery_ordinal`; `seq` is retained only as a diagnostic
    /// bus dedup high-water mark. Database-backfill frames use `seq = 0`.
    /// Best-effort: a failed persist never tears down the socket.
    DeliveryAck {
        room_id: RoomId,
        message_id: MessageId,
        /// Durable per-room creation order. Required for cursor v2; an omitted
        /// value is a legacy ACK and is deliberately ignored rather than
        /// reviving the unsafe `MAX(message_id)` cursor.
        #[serde(default)]
        delivery_ordinal: Option<i64>,
        seq: i64,
    },
    /// Best-effort typing indicator.
    Typing {
        room_id: RoomId,
        on: bool,
    },
    /// Start a call (1:1 or group).
    CallInvite {
        room_id: RoomId,
        kind: CallKind,
        #[serde(default)]
        mode: Option<CallMode>,
        sdp: String,
    },
    /// Answer an incoming call.
    CallAnswer {
        call_id: CallId,
        room_id: RoomId,
        to: ParticipantId,
        sdp: String,
    },
    /// Trickle an ICE candidate.
    CallIce {
        call_id: CallId,
        room_id: RoomId,
        to: ParticipantId,
        candidate: serde_json::Value,
    },
    /// End a call.
    CallEnd {
        call_id: CallId,
        room_id: RoomId,
        #[serde(default)]
        reason: Option<String>,
    },
    DirectCallStart {
        request_id: uuid::Uuid,
        room_id: RoomId,
        peer_id: ParticipantId,
        kind: CallKind,
        sdp: String,
    },
    DirectCallAccept {
        request_id: uuid::Uuid,
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        sdp: String,
    },
    DirectCallIce {
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        candidate: serde_json::Value,
    },
    DirectCallEnd {
        request_id: uuid::Uuid,
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        reason: String,
    },
    /// Live caption line during a call. When `target_lang` is set and differs
    /// from `lang`, the server translates *final* lines via the AI backend.
    CallCaption {
        call_id: CallId,
        room_id: RoomId,
        text: String,
        #[serde(default)]
        lang: Option<String>,
        #[serde(default)]
        target_lang: Option<String>,
        #[serde(default)]
        is_final: bool,
    },
    /// Join (or start) a group call (P6 mesh). Omit `call_id` to start a new one.
    CallJoin {
        room_id: RoomId,
        kind: CallKind,
        #[serde(default)]
        call_id: Option<CallId>,
    },
    /// Leave a group call.
    CallLeave {
        call_id: CallId,
        room_id: RoomId,
    },
    GroupCallJoin {
        request_id: uuid::Uuid,
        room_id: RoomId,
        kind: CallKind,
        #[serde(default)]
        call_id: Option<CallId>,
    },
    GroupCallLeave {
        request_id: uuid::Uuid,
        room_id: RoomId,
        call_id: CallId,
        leg_generation: i64,
    },
    /// A per-pair mesh offer to one peer in a group call.
    CallOffer {
        call_id: CallId,
        room_id: RoomId,
        to: ParticipantId,
        sdp: String,
    },
    /// Negotiate a browser media leg directly with the server SFU.
    ///
    /// This is deliberately distinct from `CallOffer`, which remains a
    /// peer-to-peer mesh relay for backward compatibility.
    CallSfuOffer {
        call_id: CallId,
        room_id: RoomId,
        sdp: String,
    },
    /// Trickle a browser ICE candidate into its server-owned SFU session.
    CallSfuIce {
        call_id: CallId,
        room_id: RoomId,
        session_generation: u64,
        candidate: serde_json::Value,
    },
    /// Install explicit publisher-track → outbound-transceiver routes after
    /// negotiating enough receive-capable media sections.
    CallSfuSubscribe {
        call_id: CallId,
        room_id: RoomId,
        session_generation: u64,
        revision: u64,
        tracks: Vec<SfuSubscription>,
    },
    /// Start watching a live stream (danmaku/gift fan-out + viewer count).
    WatchStream {
        stream_id: Ulid,
        /// Optional forward catch-up cursor: the last chat-line id the client has
        /// rendered. Lines strictly newer are replayed on watch, so a re-watch or
        /// late join doesn't silently miss the danmaku in between.
        #[serde(default)]
        since: Option<String>,
    },
    /// Stop watching a live stream.
    UnwatchStream {
        stream_id: Ulid,
    },
    WatchPublicLive {
        request_id: uuid::Uuid,
        stream_id: Ulid,
    },
    UnwatchPublicLive {
        request_id: uuid::Uuid,
        stream_id: Ulid,
        watch_id: uuid::Uuid,
    },
    /// Post a danmaku line on a stream.
    StreamChat {
        stream_id: Ulid,
        body: String,
    },
    /// Send a gift on a stream (`qty` defaults to 1).
    StreamGift {
        stream_id: Ulid,
        gift_id: String,
        #[serde(default)]
        qty: Option<u32>,
        /// Optional client-supplied idempotency token; a retried send with the
        /// same `nonce` records/broadcasts the gift exactly once.
        #[serde(default)]
        nonce: Option<String>,
    },
    Ping,
}
#[derive(Debug, Clone, Serialize)]
pub(crate) struct DeliveryRoomBarrier {
    pub room_id: RoomId,
    pub delivery_ordinal: i64,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum ServerFrame<'a> {
    Welcome {
        participant: ParticipantId,
        capabilities: &'static [&'static str],
    },
    /// Selected authenticated login, queued before any cursor replay. It does
    /// not grant room access or certify that a replay prefix has been applied.
    DeliveryScope {
        session_id: SessionId,
    },
    /// Server-confirmed cache namespace; the client must apply and accept this
    /// scope before any replay. Does not authorize rooms or imply full recovery.
    DeliveryCacheScope {
        cache_id: uuid::Uuid,
        session_id: SessionId,
        initialization: &'static str,
    },
    Presence {
        room_id: RoomId,
        online: Vec<ParticipantId>,
    },
    Message {
        message: aero_common::Message,
        #[serde(skip_serializing_if = "Option::is_none")]
        delivery_ordinal: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        client_message_id: Option<uuid::Uuid>,
    },
    MessageAck {
        client_message_id: uuid::Uuid,
        message: aero_common::Message,
        deduplicated: bool,
    },
    MessageNack {
        client_message_id: uuid::Uuid,
        code: &'a str,
        msg: String,
        retryable: bool,
    },
    /// All reconnect backfill frames have been queued. Cursor-aware clients
    /// must not persist/ACK an interleaved live message before this barrier,
    /// otherwise a disconnect could advance past older frames still in replay.
    DeliveryReady {
        rooms: Vec<DeliveryRoomBarrier>,
    },
    /// A dynamically joined room crossed its own full replay barrier. Existing
    /// rooms keep their delivery state; this is not another global snapshot.
    DeliveryRoomReady {
        room_id: RoomId,
        delivery_ordinal: i64,
    },
    Edited {
        message: aero_common::Message,
    },
    /// A message was recalled (撤回): content replaced by the system placeholder.
    /// Carries the full updated message so clients render the placeholder in
    /// place, mirroring [`Self::Edited`].
    Recalled {
        message: aero_common::Message,
    },
    Deleted {
        room_id: RoomId,
        message_id: MessageId,
        by: ParticipantId,
    },
    Reaction {
        room_id: RoomId,
        message_id: MessageId,
        participant: ParticipantId,
        emoji: String,
        op: ReactionOp,
    },
    Read {
        room_id: RoomId,
        participant: ParticipantId,
        last_message_id: MessageId,
        at: time::OffsetDateTime,
    },
    Typing {
        room_id: RoomId,
        participant: ParticipantId,
        on: bool,
    },
    /// You were mentioned / replied to (targeted to the recipient only).
    Notify {
        room_id: RoomId,
        message_id: MessageId,
        mentioned: ParticipantId,
        by: ParticipantId,
        notify_kind: NotificationKind,
    },
    /// A message was pinned/unpinned in a room (fans out to all members).
    Pin {
        room_id: RoomId,
        message_id: MessageId,
        by: ParticipantId,
        op: PinOp,
    },
    /// A participant joined/left a channel (fans out to all room members).
    Membership {
        room_id: RoomId,
        participant: ParticipantId,
        op: MembershipOp,
    },
    ChannelTopicChanged {
        room_id: RoomId,
    },
    Call {
        event: CallEvent,
    },
    DirectCallStarted {
        request_id: uuid::Uuid,
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        call_kind: CallKind,
    },
    DirectCallInvite {
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        call_kind: CallKind,
        sdp: String,
    },
    DirectCallAccepted {
        request_id: uuid::Uuid,
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
    },
    DirectCallAnswer {
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        sdp: String,
    },
    DirectCallTaken {
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
    },
    DirectCallIce {
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        candidate: serde_json::Value,
    },
    DirectCallEnded {
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<uuid::Uuid>,
        call_id: CallId,
        room_id: RoomId,
        peer_id: ParticipantId,
        reason: String,
    },
    DirectCallError {
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<uuid::Uuid>,
        #[serde(skip_serializing_if = "Option::is_none")]
        call_id: Option<CallId>,
        room_id: RoomId,
        peer_id: ParticipantId,
        phase: &'static str,
        code: &'static str,
        msg: &'static str,
    },
    GroupCallJoined {
        request_id: uuid::Uuid,
        room_id: RoomId,
        call_id: CallId,
        call_kind: CallKind,
        leg_generation: i64,
    },
    GroupCallLeft {
        request_id: uuid::Uuid,
        room_id: RoomId,
        call_id: CallId,
        leg_generation: i64,
    },
    GroupCallError {
        request_id: uuid::Uuid,
        room_id: RoomId,
        #[serde(skip_serializing_if = "Option::is_none")]
        call_id: Option<CallId>,
        phase: &'static str,
        code: &'static str,
        msg: String,
    },
    GroupCallRevoked {
        room_id: RoomId,
        call_id: CallId,
        leg_generation: i64,
        reason: &'static str,
    },
    /// Server SDP answer for a `call_sfu_offer`.
    CallSfuAnswer {
        call_id: CallId,
        sdp: String,
        /// Reachable host candidate selected for this media session.
        local_addr: String,
        /// Media IDs accepted from the offer. v1 routing expects sendrecv peers
        /// to use matching mids for their outbound transceivers.
        mids: Vec<String>,
        /// Changes on every accepted offer, even when topology revision does
        /// not. ICE/subscription commands must echo this value.
        session_generation: u64,
        revision: u64,
        publishers: Vec<SfuPublisherDescription>,
        required_recv_slots: usize,
    },
    /// Confirms that a trickled candidate was parsed and applied by the
    /// single-owner media task.
    CallSfuIceAck {
        call_id: CallId,
        session_generation: u64,
    },
    /// Publisher topology changed and the browser must (re)offer enough
    /// receive-capable transceivers before replacing its route plan.
    CallSfuRenegotiate {
        call_id: CallId,
        revision: u64,
        publishers: Vec<SfuPublisherDescription>,
        required_recv_slots: usize,
    },
    /// Confirms the explicit route plan was installed at `revision`.
    CallSfuSubscribed {
        call_id: CallId,
        session_generation: u64,
        revision: u64,
    },
    /// A poll was created/voted/closed in a room (fans out to all members so the
    /// tally stays live).
    Poll {
        room_id: RoomId,
        poll_id: PollId,
        op: PollOp,
    },
    /// One committed append to a canvas's durable operation log. `op_seq`
    /// orders the per-canvas recovery stream; the frame's separately stamped
    /// `seq` orders all room-bus events.
    CanvasOp {
        room_id: RoomId,
        canvas_id: CanvasId,
        op_id: uuid::Uuid,
        op_seq: i64,
        author_id: ParticipantId,
        op: serde_json::Value,
    },
    /// A participant acknowledged seeing a specific message ("Seen by …"; fans
    /// out to all members so the per-message read indicator stays live).
    MessageSeen {
        room_id: RoomId,
        message_id: MessageId,
        participant: ParticipantId,
    },
    /// A participant clicked a Button / picked a Select option on an interactive
    /// message block (fans out to all members so the poster's bot/app sees it live).
    Interaction {
        room_id: RoomId,
        message_id: MessageId,
        participant: ParticipantId,
        action_id: String,
    },
    /// Per-stream interactivity event (danmaku/gift/viewers/status).
    StreamEvent {
        event: StreamEvent,
    },
    PublicLiveReady {
        request_id: uuid::Uuid,
        stream_id: Ulid,
        watch_id: uuid::Uuid,
        status: &'static str,
    },
    PublicLiveUnwatched {
        request_id: uuid::Uuid,
        stream_id: Ulid,
        watch_id: uuid::Uuid,
    },
    PublicLiveViewError {
        request_id: uuid::Uuid,
        stream_id: Ulid,
        #[serde(skip_serializing_if = "Option::is_none")]
        watch_id: Option<uuid::Uuid>,
        phase: &'static str,
        code: &'static str,
    },
    PublicLiveWatchEnded {
        stream_id: Ulid,
        watch_id: uuid::Uuid,
        reason: &'static str,
    },
    Error {
        code: &'a str,
        msg: String,
    },
    Pong,
}
