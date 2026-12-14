// ws.js — WebSocket client with exponential backoff reconnect and a tiny event bus.

import { DeliveryCursorLedger } from './delivery_cursor.js';
import { retireDelivery, pauseDeliveryAcks } from './ws_delivery_retirement.js';
import { SeqGate, seqScope } from './ws_seq.js';
import { applyDeliveryBarrier, queueDeliveryAck, restoreDeliveryAcks } from './ws_delivery_barrier.js';
import { applyDeliveryScope, invalidateDeliveryScope, prepareDeliveryWelcome, requireDeliveryResync, resetDeliveryScope } from './ws_delivery_scope.js';
export { SeqGate } from './ws_seq.js';
import { newDeliveryCache, resetCacheHandshake, prepareCacheFrame, applyCacheScope, acceptCacheReady, blockDeliveryCacheStorage, retryDeliveryCacheStorage, loseDeliveryCache, initializeDeliveryCache } from './ws_delivery_cache.js';

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const SERVER_AWAY_RECONNECT_MS = 100;
const DELIVERY_ACK_FLUSH_MS = 250;
const ACCESS_TOKEN_REFRESH_SKEW_MS = 5000;

// JWT payloads are inspected only to decide when to ask the server for a new
// access token. This is not authentication: signature and session validation
// remain entirely server-side.
export function accessTokenNeedsRefresh(token, now = Date.now()) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const encoded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = encoded.padEnd(encoded.length + ((4 - (encoded.length % 4)) % 4), '=');
    const payload = JSON.parse(atob(padded));
    return typeof payload.exp === 'number'
      && Number.isFinite(payload.exp)
      && payload.exp * 1000 <= now + ACCESS_TOKEN_REFRESH_SKEW_MS;
  } catch {
    // Opaque/legacy tokens retain the existing reconnect behaviour. The server
    // remains authoritative for whether they are valid.
    return false;
  }
}

/** Compute reconnect delay. RFC 6455 code 1001 means the server is intentionally
 * going away (for example a rolling deploy), so migrate promptly instead of
 * applying the ordinary failure backoff. */
export function reconnectDelay(attempts, closeCode = null) {
  if (closeCode === 1001) return SERVER_AWAY_RECONNECT_MS;
  const idx = Math.min(Math.max(0, attempts), BACKOFF_MS.length - 1);
  return BACKOFF_MS[idx];
}

export class WsClient {
  constructor({ cursorStorage, cursorScope = 'session', directCall = false, groupCall = false, publicLiveView = false } = {}) {
    this.cursorScope = cursorScope;
    this.directCall = directCall === true;
    this.groupCall = groupCall === true;
    this.publicLiveView = publicLiveView === true;
    newDeliveryCache(this);
    this.ws = null;
    this.token = null;
    this.closedByUser = false;
    this.handlers = new Map(); // event -> Set<fn>
    this.pingTimer = null;
    this._reconnectTimer = null;
    // Newest message id this client has received — the `?since=` reconnect cursor
    // so a dropped/replaced socket replays messages missed while offline (the
    // server's backfill protocol, see crates/aero-server/src/ws.rs). In memory
    // only: a full page reload re-fetches state, so it resets per session.
    this._lastSeen = null;
    // Event-seq dedup across the whole connection lifetime (survives reconnects
    // on purpose: the post-reconnect live stream may redeliver stamped events).
    this._seqGate = new SeqGate();
    this.capabilities = new Set();
    this.connectionId = 0;
    this._socketGeneration = 0;
    this._deliveryCursorSupported = false;
    this._deliveryReady = false;
    this._deliveryAuthorizedRooms = new Set();
    this._deliveryLedger = new DeliveryCursorLedger(cursorStorage);
    this._pendingDeliveryAcks = new Map();
    this._preReadyDeliveryAcks = new Map();
    this._deliveryFailedRooms = new Set();
    this._deliveryPauseDepth = 0;
    this._pausedDeliveryAcks = new Map();
    this._deliveryAckTimer = null;
    this._refreshAccessToken = null;
    this._openingGeneration = null;
    resetDeliveryScope(this);
  }

  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event).add(fn);
    return () => this.handlers.get(event)?.delete(fn);
  }
  _emit(event, ...args) {
    const set = this.handlers.get(event);
    if (!set) return true;
    let applied = true;
    const generation = this._socketGeneration;
    const frozen = this._deliveryHandshakeFailed;
    for (const fn of set) {
      try { if (fn(...args) === false) applied = false; } catch (e) {
        applied = false;
        console.error('[ws handler]', event, e);
      }
      if (generation !== this._socketGeneration || (!frozen && this._deliveryHandshakeFailed)) return false;
      if (!applied && (event === 'message' || event.startsWith('msg:'))) return false;
    }
    return applied;
  }

  connect(token, participantId = null, { refreshAccessToken = null } = {}) {
    // Invalidate callbacks from a previous account/socket before opening the
    // replacement. WebSocket.close() is asynchronous and already-queued events
    // from account A must never mutate account B's ledger or UI.
    const previous = this.ws;
    this._socketGeneration += 1;
    this.ws = null;
    if (previous) {
      try { previous.close(1000, 'replaced'); } catch { /* already closed */ }
    }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._stopPing();
    if (this._deliveryAckTimer) {
      clearTimeout(this._deliveryAckTimer);
      this._deliveryAckTimer = null;
    }
    this.token = token;
    this._openingGeneration = null;
    this._refreshAccessToken = typeof refreshAccessToken === 'function'
      ? refreshAccessToken : null;
    this.closedByUser = false;
    this._lastSeen = null; // fresh session → no backfill cursor yet
    this._seqGate.reset(); // fresh session → forget seen seqs too
    this.capabilities.clear();
    this._deliveryCursorSupported = false;
    this._deliveryReady = false;
    this._deliveryAuthorizedRooms.clear();
    this._pendingDeliveryAcks.clear();
    this._preReadyDeliveryAcks.clear();
    this._deliveryFailedRooms.clear();
    this._deliveryPauseDepth = 0;
    this._pausedDeliveryAcks.clear();
    this._deliveryLedger.open(participantId);
    newDeliveryCache(this);
    resetDeliveryScope(this);
    const generation = this._socketGeneration;
    if (accessTokenNeedsRefresh(this.token)) {
      this._emit('status', 'wait');
      void this._openWithFreshAccessToken(generation);
    } else {
      this._open();
    }
  }

  async _openWithFreshAccessToken(expectedGeneration) {
    if (this.closedByUser || expectedGeneration !== this._socketGeneration
      || this._openingGeneration !== null) return;
    this._openingGeneration = expectedGeneration;
    this._emit('status', 'connecting');
    try {
      if (this.closedByUser || expectedGeneration !== this._socketGeneration) return;
      if (accessTokenNeedsRefresh(this.token)) {
        if (!this._refreshAccessToken) {
          this._stopExpiredTokenReconnect();
          return;
        }
        let freshToken;
        try {
          freshToken = await this._refreshAccessToken();
        } catch {
          if (!this.closedByUser && expectedGeneration === this._socketGeneration) {
            this._stopExpiredTokenReconnect();
          }
          return;
        }
        if (this.closedByUser || expectedGeneration !== this._socketGeneration) return;
        if (typeof freshToken !== 'string'
          || !freshToken.trim()
          || accessTokenNeedsRefresh(freshToken)) {
          this._stopExpiredTokenReconnect();
          return;
        }
        this.token = freshToken;
      }
      if (!this.closedByUser && expectedGeneration === this._socketGeneration) this._open();
    } finally {
      if (this._openingGeneration === expectedGeneration) this._openingGeneration = null;
    }
  }

  /** Expedite the existing retry path without resetting participant/cursors/seqs.
   * Never replace an OPEN/CONNECTING/CLOSING socket or start parallel refreshes. */
  retryConnection() {
    if (this.closedByUser || this._deliveryCache.storageBlocked || !this.token || this._openingGeneration !== null
      || (this.ws && this.ws.readyState !== 3)) return false;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    void this._openWithFreshAccessToken(this._socketGeneration);
    return true;
  }

  _stopExpiredTokenReconnect() {
    this.closedByUser = true;
    this.token = null;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    const generation = this._socketGeneration;
    this._emit('status', 'auth');
    if (this._socketGeneration === generation) this._emit('auth_expired');
  }

  _open() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    let url = `${proto}//${location.host}/ws?token=${encodeURIComponent(this.token)}`;
    // Modern servers use per-room delivery cursors; legacy servers ignore this
    // additive query parameter and continue using `since` below.
    url += `&cursors=1&cursor_scope=${this.cursorScope === 'cache' ? 'cache' : 'session'}`;
    if (this.directCall) url += '&direct_call=1';
    if (this.groupCall) url += '&group_call=1';
    if (this.publicLiveView) url += '&public_live_view=1';
    // On reconnect, ask the server to replay everything created after the last
    // message we saw. A cursor-capable server prefers `cursors=1`; an older
    // server ignores it and retains this legacy global fallback.
    if (this._lastSeen) url += `&since=${encodeURIComponent(this._lastSeen)}`;
    const generation = ++this._socketGeneration;
    this._retiringDeliverySocket = null;
    this._emit('status', 'connecting');
    if (this.closedByUser || generation !== this._socketGeneration) return;
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      this._emit('status', 'down');
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    const isCurrent = () => this.ws === ws && this._socketGeneration === generation;

    ws.addEventListener('open', () => {
      if (!isCurrent() || ws.readyState !== 1) return;
      // Cache connections are usable only after their delivery barrier succeeds.
      if (this.cursorScope !== 'cache') this.attempts = 0;
      this.connectionId += 1;
      this.capabilities.clear();
      this._deliveryCursorSupported = false;
      this._deliveryReady = false;
      this._deliveryAuthorizedRooms.clear();
      this._preReadyDeliveryAcks.clear();
      this._deliveryFailedRooms.clear();
      this._deliveryPauseDepth = 0;
      this._pausedDeliveryAcks.clear();
      resetDeliveryScope(this);
      resetCacheHandshake(this);
      this._emit('status', this.cursorScope === 'cache' ? 'connecting' : 'up');
      if (!isCurrent() || this._deliveryHandshakeFailed) return;
      this._emit('open');
      if (isCurrent() && !this._deliveryHandshakeFailed) this._startPing();
    });

    ws.addEventListener('message', (ev) => {
      if (!isCurrent() || this._deliveryHandshakeFailed) return;
      let msg;
      try { msg = JSON.parse(ev.data); }
      catch { this._emit('error', { code: 'PARSE', msg: 'invalid frame' }); return; }
      if (msg?.type === 'error' && msg.code === 'delivery_resync_required') {
        // Freeze BEFORE application callbacks, including callbacks that throw
        // or try to flush ACKs. Preserve this login's recovery state.
        requireDeliveryResync(this);
        if (!isCurrent()) return;
        this._emit('message', msg);
        if (isCurrent()) this._emit('msg:error', msg);
        return;
      }
      if (!prepareCacheFrame(this, msg)) return;
      prepareDeliveryWelcome(this, msg);
      if (!isCurrent() || this._deliveryHandshakeFailed) return;
      // Seq dedup (ROADMAP v3 方向一): drop a frame whose per-room/per-stream
      // seq was already applied (at-least-once redelivery). Frames without a
      // seq pass through unchanged.
      if (msg && msg.seq != null && !this._seqGate.accept(seqScope(msg), msg.seq)) return;
      const genericApplied = this._emit('message', msg);
      if (!isCurrent()) return;
      const typedApplied = genericApplied && !this._deliveryHandshakeFailed && (!msg || typeof msg.type !== 'string'
        ? true : this._emit(`msg:${msg.type}`, msg));
      if (!isCurrent()) return;
      const applied = genericApplied && typedApplied && !this._deliveryHandshakeFailed;
      // A handler failure is not delivery: undo seq de-duplication and do not
      // move even the legacy `?since=` fallback past the rejected frame.
      if (!applied && msg?.seq != null) this._seqGate.forget(seqScope(msg), msg.seq);
      if (!applied) this._fenceFailedApplication(msg);
      const accepted = applied && applyDeliveryScope(this, msg) && applyCacheScope(this, msg);
      if (accepted) { applyDeliveryBarrier(this, msg); acceptCacheReady(this, msg); }
      if (!isCurrent()) return;
      if (accepted) {
        // Only ordinary room-message frames advance the legacy `?since=`
        // backfill cursor. Mutations (edited/deleted/recalled) converge via
        // the `changes_since` replay instead — advancing the cursor on them
        // could skip a not-yet-fetched create in the legacy backfill.
        if (msg?.type === 'message') {
          const mid = msg?.message?.id;
          if (mid && (!this._lastSeen || mid > this._lastSeen)) this._lastSeen = mid;
        }
      }
      // Persist ordinary room messages after applying them. Live frames carry a
      // publish-time room seq; database backfill frames use the zero sentinel.
      this._queueDeliveryAck(msg, accepted);
    });

    ws.addEventListener('close', (ev) => {
      if (!isCurrent()) return;
      this._stopPing();
      this.ws = null;
      this._emit('status', 'down');
      if (this._socketGeneration !== generation || this.ws !== null) return;
      this._emit('close', ev);
      if (this._socketGeneration !== generation || this.ws !== null) return;
      if (!this.closedByUser) this._scheduleReconnect(ev.code);
    });

    ws.addEventListener('error', () => {
      if (!isCurrent() || this._deliveryHandshakeFailed) return;
      // Browsers don't expose much; rely on close for reconnect logic.
      this._emit('status', 'down');
    });
  }

  _scheduleReconnect(closeCode = null) {
    if (this._deliveryCache.storageBlocked) { blockDeliveryCacheStorage(this); return; }
    if (this.closedByUser || this._reconnectTimer || (this.ws && this.ws.readyState !== 3)) return;
    const wait = reconnectDelay(this.attempts, closeCode);
    this.attempts += 1;
    const generation = this._socketGeneration;
    this._emit('status', 'wait');
    if (this.closedByUser || generation !== this._socketGeneration || this._reconnectTimer
      || (this.ws && this.ws.readyState !== 3)) return;
    const timer = setTimeout(async () => {
      if (this._reconnectTimer !== timer) return;
      this._reconnectTimer = null;
      await this._openWithFreshAccessToken(generation);
    }, wait);
    this._reconnectTimer = timer;
  }

  _startPing() {
    this._stopPing();
    this.pingTimer = setInterval(() => {
      this.send({ type: 'ping' });
    }, 25000);
  }
  _stopPing() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  _restoreDeliveryAcks() { restoreDeliveryAcks(this); }

  _fenceFailedApplication(msg) {
    if (msg?.type === 'welcome' || msg?.type === 'delivery_scope' || msg?.type === 'delivery_cache_scope') invalidateDeliveryScope(this);
    const roomId = msg?.room_id || msg?.message?.room_id || msg?.event?.room_id;
    if (typeof roomId === 'string' && roomId) {
      this._deliveryFailedRooms.add(roomId);
      this._preReadyDeliveryAcks.delete(roomId);
      this._pendingDeliveryAcks.delete(roomId);
      this._pausedDeliveryAcks.delete(roomId);
    }
    // Fence before ACK validation can return for an invalid seq or missing
    // room. If the frame has no room identity, closing is still required so
    // the failed application is retried instead of silently consumed.
    retireDelivery(this, 'message application failed');
  }

  _queueDeliveryAck(msg, applied) { queueDeliveryAck(this, msg, applied); }

  _commitDeliveryCursor(roomId, messageId, deliveryOrdinal, seq) {
    if (this._deliveryHandshakeFailed || (this._deliveryScopeRequired && !this._deliveryScopeReceived)
      || this._deliveryFailedRooms.has(roomId)
      || (this._deliveryReady && !this._deliveryAuthorizedRooms.has(roomId))) return;
    if (this._deliveryPauseDepth > 0) {
      const current = this._pausedDeliveryAcks.get(roomId);
      if (!current || deliveryOrdinal > current.delivery_ordinal
        || (deliveryOrdinal === current.delivery_ordinal && seq > current.seq)) {
        this._pausedDeliveryAcks.set(roomId, {
          room_id: roomId,
          message_id: deliveryOrdinal >= (current?.delivery_ordinal ?? 0)
            ? messageId : current.message_id,
          delivery_ordinal: Math.max(current?.delivery_ordinal ?? 0, deliveryOrdinal),
          seq: current ? Math.max(current.seq, seq) : seq,
        });
      }
      return;
    }
    const cursor = this._deliveryLedger.advance(
      roomId, messageId, deliveryOrdinal, seq,
    );
    if (!cursor) {
      if (this._deliveryLedger.lastWriteFailed) {
        // A previous durable high floor must not stand in for a failed replay
        // write at this barrier. Retry only after another connection replay.
        this._deliveryFailedRooms.add(roomId);
        if (this.cursorScope === 'cache') {
          blockDeliveryCacheStorage(this);
        }
        this._pendingDeliveryAcks.delete(roomId);
        this._preReadyDeliveryAcks.delete(roomId);
        this._pausedDeliveryAcks.delete(roomId);
      }
      return;
    }
    this._pendingDeliveryAcks.set(roomId, cursor);
    if (!this._deliveryCursorSupported || this._deliveryAckTimer) return;
    this._deliveryAckTimer = setTimeout(() => {
      this._deliveryAckTimer = null;
      this._flushDeliveryAcks();
    }, DELIVERY_ACK_FLUSH_MS);
  }

  _flushDeliveryAcks() {
    if (!this._deliveryCursorSupported || !this._deliveryReady || this._deliveryHandshakeFailed
      || (this._deliveryScopeRequired && !this._deliveryScopeReceived) || this._deliveryPauseDepth > 0) return;
    for (const [roomId, cursor] of this._pendingDeliveryAcks) {
      if (!this._deliveryAuthorizedRooms.has(roomId)
        || this._deliveryFailedRooms.has(roomId)) {
        this._pendingDeliveryAcks.delete(roomId);
        continue;
      }
      if (this.deliveryAck(
        roomId, cursor.message_id, cursor.delivery_ordinal, cursor.seq,
      )) {
        this._pendingDeliveryAcks.delete(roomId);
      }
    }
  }

  /** Freeze durable cursor advancement while an application-level REST resync
   * closes a known delivery gap. The returned callback must be invoked with
   * `true` only after every page was successfully applied. */
  pauseDeliveryAcks() { return pauseDeliveryAcks(this); }

  retryDeliveryCacheStorage() { return retryDeliveryCacheStorage(this); }
  invalidateDeliveryCache() { loseDeliveryCache(this); }
  initializeDeliveryCache() { return initializeDeliveryCache(this); }
  isAcceptedReady() { return !this._deliveryHandshakeFailed && (this.cursorScope !== 'cache' || this._cacheAcceptedReady); }

  send(obj) {
    if (!this.isAcceptedReady() || this._deliveryHandshakeFailed) return false;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (e) {
      console.warn('[ws send]', e);
      return false;
    }
  }

  supports(capability) { return this.capabilities.has(capability); }

  joinRoom(roomId) { return this.send({ type: 'join_room', room_id: roomId }); }
  deliveryAck(roomId, messageId, deliveryOrdinal, seq) {
    return this.send({
      type: 'delivery_ack',
      room_id: roomId,
      message_id: messageId,
      delivery_ordinal: deliveryOrdinal,
      seq,
    });
  }
  sendMessage(roomId, blocks, replyTo = null, clientMessageId = null) {
    const frame = { type: 'send_message', room_id: roomId, blocks, reply_to: replyTo };
    if (clientMessageId) frame.client_message_id = clientMessageId;
    return this.send(frame);
  }
  // Send raw Markdown text; the server parses it into rich Text blocks (with
  // spans for **bold** / *italic* / `code` / ~~strike~~ / [link](url)) and
  // broadcasts the resulting message. See the `SendMarkdown` WS frame.
  sendMarkdown(
    roomId,
    markdown,
    replyTo = null,
    expiresAfterSecs = null,
    clientMessageId = null,
  ) {
    const frame = { type: 'send_markdown', room_id: roomId, markdown, reply_to: replyTo };
    if (expiresAfterSecs != null) frame.expires_after_secs = expiresAfterSecs;
    if (clientMessageId) frame.client_message_id = clientMessageId;
    return this.send(frame);
  }
  editMessage(id, blocks) {
    return this.send({ type: 'edit_message', id, blocks });
  }
  deleteMessage(id) {
    return this.send({ type: 'delete_message', id });
  }
  recallMessage(id) {
    return this.send({ type: 'recall_message', id });
  }
  react(messageId, emoji) {
    return this.send({ type: 'react', message_id: messageId, emoji });
  }
  markRead(roomId, lastMessageId) {
    return this.send({ type: 'mark_read', room_id: roomId, last_message_id: lastMessageId });
  }
  typing(roomId, on) {
    return this.send({ type: 'typing', room_id: roomId, on });
  }
  callInvite(roomId, kind, sdp, mode = 'p2p') {
    return this.send({ type: 'call_invite', room_id: roomId, kind, mode, sdp });
  }
  callAnswer(callId, roomId, to, sdp) {
    return this.send({ type: 'call_answer', call_id: callId, room_id: roomId, to, sdp });
  }
  callIce(callId, roomId, to, candidate) {
    return this.send({ type: 'call_ice', call_id: callId, room_id: roomId, to, candidate });
  }
  callEnd(callId, roomId, reason = 'hangup') {
    return this.send({ type: 'call_end', call_id: callId, room_id: roomId, reason });
  }
  callCaption(callId, roomId, text, lang, isFinal, targetLang) {
    return this.send({
      type: 'call_caption', call_id: callId, room_id: roomId,
      text, lang: lang || null, target_lang: targetLang || null, is_final: !!isFinal,
    });
  }
  // ----- group call (P6 mesh) -----
  callJoin(roomId, kind, callId = null) {
    return this.send({ type: 'call_join', room_id: roomId, kind, call_id: callId });
  }
  callLeave(callId, roomId) {
    return this.send({ type: 'call_leave', call_id: callId, room_id: roomId });
  }
  callOffer(callId, roomId, to, sdp) {
    return this.send({ type: 'call_offer', call_id: callId, room_id: roomId, to, sdp });
  }
  callSfuOffer(callId, roomId, sdp) {
    return this.send({ type: 'call_sfu_offer', call_id: callId, room_id: roomId, sdp });
  }
  callSfuIce(callId, roomId, sessionGeneration, candidate) {
    return this.send({
      type: 'call_sfu_ice',
      call_id: callId,
      room_id: roomId,
      session_generation: sessionGeneration,
      candidate,
    });
  }
  callSfuSubscribe(callId, roomId, sessionGeneration, revision, tracks) {
    return this.send({
      type: 'call_sfu_subscribe',
      call_id: callId,
      room_id: roomId,
      session_generation: sessionGeneration,
      revision,
      tracks,
    });
  }

  // ----- live interactivity (P4 弹幕 + 礼物) -----
  // `since` (optional): last chat-line id already rendered — the server then
  // replays only what was missed instead of the default recent tail.
  watchStream(streamId, since = null) {
    const frame = { type: 'watch_stream', stream_id: streamId };
    if (since) frame.since = since;
    return this.send(frame);
  }
  unwatchStream(streamId) { return this.send({ type: 'unwatch_stream', stream_id: streamId }); }
  streamChat(streamId, body) {
    return this.send({ type: 'stream_chat', stream_id: streamId, body });
  }
  streamGift(streamId, giftId, qty = 1) {
    return this.send({ type: 'stream_gift', stream_id: streamId, gift_id: giftId, qty });
  }

  close() {
    if (this.cursorScope === 'cache') { newDeliveryCache(this); this._deliveryCache.lost = true; }
    this.closedByUser = true;
    this._socketGeneration += 1;
    this._openingGeneration = null;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    this._stopPing();
    if (this._deliveryAckTimer) {
      clearTimeout(this._deliveryAckTimer);
      this._deliveryAckTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.close(1000, 'bye'); } catch { /* already closed */ }
    }
  }
}
