import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { WsClient } from './ws.js';
import { beginBrowserClose } from './test-support/browser_close.js';

const SID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CACHE = '99999999-9999-4999-8999-999999999999';
async function fixture(t, mode, run) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const old = [globalThis.WebSocket, globalThis.location, console.error];
  const sockets = []; const values = new Map(); const events = [];
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.handlers = new Map(); this.sent = []; this.closes = []; sockets.push(this); }
    addEventListener(k, f) { this.handlers.set(k, f); }
    emit(k, value = {}) { this.handlers.get(k)?.(value); }
    open() { this.readyState = 1; this.emit('open'); }
    message(value) { this.emit('message', { data: JSON.stringify(value) }); }
    send(raw) {
      assert.equal(this.readyState, 1, 'native send requires OPEN');
      const f = JSON.parse(raw); this.sent.push(f); events.push({ type: f.type, ordinal: f.delivery_ordinal });
    }
    close(code = 1000, reason) {
      this.closes.push({ code, reason });
      if (this.failClose) throw new Error('native close failed');
      beginBrowserClose(this, code);
    }
    end(code = 4002) { this.readyState = 3; this.emit('close', { code }); }
  }
  globalThis.WebSocket = Socket; globalThis.location = { protocol: 'https:', host: 'retirement.invalid' }; console.error = () => {};
  const storage = { getItem: k => values.get(k) ?? null, setItem(k, v) { values.set(k, v); events.push({ type: 'persist' }); } };
  const client = new WsClient({ cursorScope: mode === 'cache' ? 'cache' : 'session', cursorStorage: storage });
  const handshake = socket => {
    socket.open();
    socket.message({ type: 'welcome', participant: 'actor', capabilities: ['delivery_cursor_v2', 'delivery_room_ready_v1', ...(mode === 'legacy' ? [] : ['delivery_session_cursor_v1']), ...(mode === 'cache' ? ['delivery_cache_cursor_v1'] : [])] });
    if (mode !== 'legacy') socket.message({ type: 'delivery_scope', session_id: SID });
    if (mode === 'cache') socket.message({ type: 'delivery_cache_scope', session_id: SID, cache_id: CACHE, initialization: 'latest50_or_own_floor_not_full_sync' });
  };
  const message = (s, ordinal, seq = ordinal) => s.message({ type: 'message', ...(seq == null ? {} : { seq }), delivery_ordinal: ordinal, message: { room_id: 'room', id: `m-${String(ordinal).padStart(3, '0')}` } });
  const ready = s => s.message({ type: 'delivery_ready', rooms: [{ room_id: 'room', delivery_ordinal: 206 }] });
  const acks = s => s.sent.filter(f => f.type === 'delivery_ack');
  try {
    client.connect('opaque-access', 'actor');
    await run({ client, sockets, first: sockets[0], handshake, message, ready, acks, values, events, tick: ms => t.mock.timers.tick(ms) });
  } finally {
    client.close(); globalThis.WebSocket = old[0]; globalThis.location = old[1]; console.error = old[2];
  }
}

for (const mode of ['cache', 'session', 'legacy']) {
  for (const failure of ['generic rejection', 'typed throw', 'roomless rejection']) {
    test(`${mode}: ${failure} freezes before async close, then the original retry fully replays before persist/ACK/send`, t => fixture(t, mode, ({ client, first, sockets, handshake, ready, message, acks, values, events, tick }) => {
      handshake(first); message(first, 1); ready(first); message(first, 2);
      const ledger = structuredClone(client._deliveryLedger.entries()); const persisted = [...values];
      const binding = { ...client._deliveryCache }; const before = first.sent.length;
      const release = client.pauseDeliveryAcks(); let failed = false; let laterHandlers = 0;
      client.on(failure === 'typed throw' ? 'msg:message' : 'message', frame => {
        if (frame.type !== 'message' || failed) return;
        failed = true;
        if (failure === 'typed throw') throw new Error('required app rejected');
        return false;
      });
      const off = client.on('msg:message', () => { laterHandlers += 1; });
      if (failure === 'roomless rejection') first.message({ type: 'message', seq: 3, delivery_ordinal: 3, message: { id: 'rejected-roomless' } });
      else message(first, 3);
      assert.equal(first.readyState, 2); assert.deepEqual(first.closes.map(c => c.code), [4002]);
      assert.equal(client.ws, first, 'retain ownership until real close'); assert.equal(client.isAcceptedReady(), false);
      assert.equal(client._deliveryAckTimer, null); assert.equal(client.pingTimer, null);
      assert.equal(client._deliveryPauseDepth, 0); assert.equal(client._deliveryReady, false);
      assert.equal(client._deliveryAuthorizedRooms.size, 0); assert.equal(client._preReadyDeliveryAcks.size, 0);
      assert.equal(laterHandlers, 0, 'do not run another application subscriber after failure'); off();
      first.emit('error'); message(first, 999); ready(first); release(true); release(false);
      client.pauseDeliveryAcks()(true); client._flushDeliveryAcks(); client._restoreDeliveryAcks();
      assert.equal(first.sent.length, before); assert.deepEqual([...values], persisted);
      assert.deepEqual(client._deliveryLedger.entries(), ledger); assert.equal(client._lastSeen, 'm-002');
      assert.equal(client._seqGate.high('r:room'), 2); assert.equal(client._seqGate.high('g'), 0);
      assert.equal(client.retryConnection(), false); tick(120000); assert.equal(sockets.length, 1);
      first.end(); assert.notEqual(client._reconnectTimer, null, 'genuine original close handler schedules retry');
      tick(1000); assert.equal(sockets.length, 2); assert.equal(client._reconnectTimer, null);
      const next = sockets[1]; assert.match(next.url, /since=m-002/); handshake(next);
      if (mode === 'cache') {
        assert.deepEqual(next.sent[0], { type: 'delivery_cache_resume', cache_id: CACHE, credential: binding.credential });
        assert.equal(client._deliveryCache.operation, binding.operation);
      }
      for (let n = 2; n <= 206; n += 1) message(next, n, null);
      release(true); release(false); client._flushDeliveryAcks();
      assert.deepEqual(acks(next), []); assert.equal(client._deliveryReady, false);
      if (mode === 'cache') assert.equal(client.sendMessage('room', [], null, 'original-uuid'), false);
      events.length = 0; ready(next);
      assert.equal(acks(next).at(-1).delivery_ordinal, 206);
      assert.ok(events.findIndex(e => e.type === 'persist') < events.findIndex(e => e.type === 'delivery_ack'));
      assert.equal(client.sendMessage('room', [], null, 'original-uuid'), true);
      assert.equal(next.sent.at(-1).client_message_id, 'original-uuid');
      const restored = [...values]; message(first, 999); first.emit('error'); first.end(); release(true);
      assert.deepEqual([...values], restored); assert.equal(client.ws, next); tick(120000); assert.equal(sockets.length, 2);
    }));
  }

  test(`${mode}: failed nested catch-up cannot release a partial prefix during CLOSING or after reconnect`, t => fixture(t, mode, ({ client, first, sockets, handshake, message, ready, acks, tick }) => {
    handshake(first); message(first, 1); ready(first);
    const fail = client.pauseDeliveryAcks(); const oldSuccess = client.pauseDeliveryAcks(); message(first, 2);
    fail(false); oldSuccess(true); message(first, 3); ready(first); client._flushDeliveryAcks();
    assert.deepEqual(acks(first).map(f => f.delivery_ordinal), [1]); assert.equal(first.readyState, 2);
    assert.equal(client._deliveryLedger.entries()[0].delivery_ordinal, 1);
    assert.equal(client.sendMessage('room', []), false); assert.equal(client.retryConnection(), false);
    first.end(); tick(1000); const next = sockets[1]; handshake(next); message(next, 2, null);
    oldSuccess(true); fail(false); assert.deepEqual(acks(next), []); ready(next);
    assert.equal(acks(next).at(-1).delivery_ordinal, 2);
  }));
}

for (const mode of ['cache', 'session']) {
  test(`${mode}: resync freezes before error/status callbacks, stops timers and requests only one valid close`, t => fixture(t, mode, ({ client, first, handshake, message, ready, acks }) => {
    handshake(first); message(first, 1); ready(first); message(first, 2);
    const released = client.pauseDeliveryAcks();
    let checked = 0;
    client.on('status', status => {
      if (status !== 'down') return;
      assert.equal(client.isAcceptedReady(), false); assert.equal(client._deliveryAckTimer, null);
      client._flushDeliveryAcks(); released(true); assert.equal(client.sendMessage('room', []), false); checked += 1;
    });
    client.on('msg:error', () => { assert.equal(first.readyState, 2); assert.equal(client._deliveryHandshakeFailed, true); checked += 1; });
    first.message({ type: 'error', code: 'delivery_resync_required' });
    first.message({ type: 'error', code: 'delivery_resync_required' });
    assert.equal(checked, 2); assert.deepEqual(first.closes.map(c => c.code), [4002]);
    assert.deepEqual(acks(first).map(f => f.delivery_ordinal), [1]);
    assert.equal(client._lastSeen, 'm-002'); assert.equal(client._seqGate.high('r:room'), 2);
  }));
}

for (const reason of ['capability', 'bad scope', 'delivery_cache_rejected', 'delivery_cache_limit']) {
  test(`cache ${reason}: valid asynchronous close, no downgrade/storage retry; quota never automatically retries`, t => fixture(t, 'cache', ({ client, first, sockets, handshake, tick }) => {
    let state; client.on('cache_state', value => { state = value; });
    if (reason === 'capability') { first.open(); first.message({ type: 'welcome', participant: 'actor', capabilities: [] }); }
    else {
      handshake(first);
      if (reason === 'bad scope') first.message({ type: 'delivery_cache_scope', session_id: SID, cache_id: CACHE, initialization: 'wrong' });
      else first.message({ type: 'error', code: reason });
    }
    assert.equal(first.readyState, 2); assert.deepEqual(first.closes.map(c => c.code), [4002]);
    assert.equal(client.isAcceptedReady(), false); assert.equal(client.retryDeliveryCacheStorage(), false);
    assert.equal(state, reason === 'delivery_cache_limit' ? 'limit' : 'blocked');
    first.end(); tick(120000); assert.equal(sockets.length, reason === 'delivery_cache_limit' ? 1 : 2);
  }));
}

for (const boundary of ['status', 'cache_state', 'close']) {
  for (const action of ['body loss', 'unmount', 'account switch']) {
    test(`${boundary} reentry ${action} wins over retirement state and late close/retry`, t => fixture(t, 'cache', ({ client, first, sockets, handshake, ready, message, tick }) => {
      handshake(first); message(first, 1); ready(first);
      let armed = true; const states = []; let accepted = 0;
      client.on('cache_state', value => { states.push(value); });
      client.on('accepted_ready', () => { accepted += 1; });
      client.on(boundary, value => {
        if (!armed || (boundary === 'status' && value !== 'down') || (boundary === 'cache_state' && value !== 'resuming')) return;
        armed = false;
        if (action === 'body loss') client.invalidateDeliveryCache();
        if (action === 'unmount') client.close();
        if (action === 'account switch') client.connect('account-b', 'actor-b');
      });
      const off = client.on('msg:message', () => false); message(first, 2); off(); first.end();
      message(first, 999); first.emit('error'); tick(120000);
      assert.equal(accepted, 0); assert.equal(sockets.length, action === 'account switch' ? 2 : 1);
      assert.equal(client._reconnectTimer, null); assert.notEqual(states.at(-1), 'ready');
      if (action === 'body loss') assert.equal(states.at(-1), 'lost');
      if (action === 'account switch') assert.equal(client._deliveryLedger.participantId, 'actor-b');
    }));
  }
}

for (const boundary of ['ready', 'up']) {
  test(`synchronous ${boundary} retirement cannot publish accepted-ready or a later up`, t => fixture(t, 'cache', ({ client, first, handshake, ready, message }) => {
    let accepted = 0; const statuses = []; const cacheStates = [];
    client.on('accepted_ready', () => { accepted += 1; });
    client.on(boundary === 'ready' ? 'cache_state' : 'status', value => {
      if (value === boundary) client.pauseDeliveryAcks()(false);
    });
    // Observers registered AFTER the retiring callback must not receive a
    // stale ready/up after nested retirement already published resuming/down.
    client.on('status', value => { statuses.push(value); }); client.on('cache_state', value => { cacheStates.push(value); });
    handshake(first); message(first, 1); ready(first);
    assert.equal(accepted, 0); assert.equal(statuses.at(-1), 'down');
    assert.equal(cacheStates.at(-1), 'resuming'); assert.equal(client.isAcceptedReady(), false);
    assert.equal(first.readyState, 2); assert.deepEqual(first.closes.map(c => c.code), [4002]);
  }));
}

test('a synchronous real close callback can expedite the original retry without an extra stale timer', t => fixture(t, 'cache', ({ client, first, sockets, handshake, ready, tick }) => {
  handshake(first); ready(first);
  client.on('close', () => { assert.equal(client.retryConnection(), true); });
  client.pauseDeliveryAcks()(false); first.end();
  assert.equal(sockets.length, 2); assert.equal(client._reconnectTimer, null); tick(120000); assert.equal(sockets.length, 2);
}));

test('native close exception stays frozen/nonconnected with no replacement until an actual close event', t => fixture(t, 'cache', ({ client, first, sockets, handshake, ready, message, acks, tick }) => {
  handshake(first); message(first, 1); ready(first); first.failClose = true;
  const statuses = []; client.on('status', value => { statuses.push(value); });
  client.pauseDeliveryAcks()(false); assert.equal(first.readyState, 1);
  message(first, 3); ready(first); client._flushDeliveryAcks();
  assert.equal(statuses.at(-1), 'down'); assert.equal(client.isAcceptedReady(), false);
  assert.equal(client.retryConnection(), false); tick(120000); assert.equal(sockets.length, 1);
  assert.deepEqual(acks(first).map(f => f.delivery_ordinal), [1]);
  first.failClose = false; first.end(); tick(1000); assert.equal(sockets.length, 2);
}));

for (const success of [false, true]) {
  test(`late pause(${success}) after an ordinary real close cannot cancel retry or commit old candidates`, t => fixture(t, 'cache', ({ client, first, sockets, handshake, ready, message, acks, values, tick }) => {
    handshake(first); message(first, 1); ready(first);
    const release = client.pauseDeliveryAcks(); message(first, 2);
    const saved = [...values]; first.end(1006); const timer = client._reconnectTimer;
    release(success); client.pauseDeliveryAcks()(success);
    assert.equal(client._reconnectTimer, timer); assert.deepEqual([...values], saved);
    assert.deepEqual(acks(first).map(f => f.delivery_ordinal), [1]);
    tick(1000); assert.equal(sockets.length, 2); const next = sockets[1]; handshake(next); message(next, 2, null); ready(next);
    assert.equal(acks(next).at(-1).delivery_ordinal, 2);
  }));
}

function jwt(exp) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ exp })}.signature`;
}
for (const action of ['resume', 'body loss', 'unmount', 'account switch']) {
  test(`retired original retry shares one refresh, late refresh fenced at ${action}`, t => fixture(t, 'cache', async ({ client, first, sockets, handshake, ready, message, tick }) => {
    handshake(first); message(first, 1); ready(first); const binding = { ...client._deliveryCache };
    client.pauseDeliveryAcks()(false); first.end(); client.token = jwt(1);
    let resolve; let calls = 0;
    client._refreshAccessToken = () => { calls += 1; return new Promise(done => { resolve = done; }); };
    assert.equal(client.retryConnection(), true); for (let n = 0; n < 5; n += 1) assert.equal(client.retryConnection(), false);
    tick(120000); assert.equal(calls, 1); assert.equal(sockets.length, 1);
    if (action === 'body loss') client.invalidateDeliveryCache();
    if (action === 'unmount') client.close();
    if (action === 'account switch') client.connect('b-token', 'b-actor');
    resolve(jwt(Math.floor(Date.now() / 1000) + 3600)); for (let n = 0; n < 8; n += 1) await Promise.resolve();
    assert.equal(sockets.length, ['resume', 'account switch'].includes(action) ? 2 : 1);
    if (action === 'resume') { handshake(sockets[1]); assert.deepEqual(sockets[1].sent[0], { type: 'delivery_cache_resume', cache_id: CACHE, credential: binding.credential }); }
    if (action === 'account switch') assert.equal(client.token, 'b-token');
  }));
}

for (const action of ['body loss', 'unmount', 'account switch']) {
  test(`retry wait callback ${action} cannot attach the retired timer to a new owner`, t => fixture(t, 'cache', ({ client, first, sockets, handshake, ready, tick }) => {
    handshake(first); ready(first);
    client.on('status', status => {
      if (status !== 'wait') return;
      if (action === 'body loss') client.invalidateDeliveryCache();
      if (action === 'unmount') client.close();
      if (action === 'account switch') client.connect('new-owner-access', 'new-owner');
    });
    client.pauseDeliveryAcks()(false); first.end();
    assert.equal(client._reconnectTimer, null, 'old close must not install a timer AFTER its wait callback changed owner');
    tick(120000); assert.equal(sockets.length, action === 'account switch' ? 2 : 1);
    if (action === 'account switch') assert.equal(client.ws, sockets[1]);
  }));
}
for (const action of ['unmount', 'account switch']) {
  test(`expired retired refresh auth callback ${action} cannot publish old auth-expired into the next owner`, t => fixture(t, 'cache', async ({ client, first, sockets, handshake, ready }) => {
    handshake(first); ready(first); client.pauseDeliveryAcks()(false); first.end();
    let expired = 0; client.on('auth_expired', () => { expired += 1; });
    client.on('status', status => {
      if (status !== 'auth') return;
      if (action === 'unmount') client.close();
      else client.connect('new-owner-access', 'new-owner');
    });
    client.token = jwt(1); client._refreshAccessToken = async () => { throw new Error('owned refresh rejected'); };
    client.retryConnection(); for (let n = 0; n < 8; n += 1) await Promise.resolve();
    assert.equal(expired, 0, 'auth status callback already retired this owner');
    assert.equal(sockets.length, action === 'account switch' ? 2 : 1);
    if (action === 'account switch') assert.equal(client.token, 'new-owner-access');
  }));
}

for (const code of [1011, 1012]) {
  test(`server incoming close ${code} remains legal and uses original retry`, t => fixture(t, 'session', ({ first, sockets, handshake, ready, tick }) => {
    handshake(first); ready(first); first.end(code); tick(1000); assert.equal(sockets.length, 2);
  }));
}

test('fixture itself rejects browser-illegal client codes without closing, accepts application code asynchronously', () => {
  const socket = { readyState: 1 };
  for (const code of [1011, 1012, 1006, 2999, 5000]) {
    assert.throws(() => beginBrowserClose(socket, code), { name: 'InvalidAccessError' }); assert.equal(socket.readyState, 1);
  }
  beginBrowserClose(socket, 4002); assert.equal(socket.readyState, 2);
});
