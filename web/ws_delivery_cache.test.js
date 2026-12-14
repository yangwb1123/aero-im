import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { WsClient } from './ws.js';

const SID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const CACHE = '99999999-9999-4999-8999-999999999999';
class Storage {
  constructor() { this.values = new Map(); this.fail = false; }
  getItem(k) { return this.values.get(k) ?? null; }
  setItem(k, v) { if (this.fail) throw Error('quota'); this.values.set(k, v); }
}
async function fixture(run, options = { cursorScope: 'cache' }) {
  const previous = [globalThis.WebSocket, globalThis.location, console.error];
  const sockets = []; const storage = new Storage();
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.handlers = {}; this.frames = []; this.closes = []; sockets.push(this); }
    addEventListener(e, f) { this.handlers[e] = f; }
    send(raw) { this.frames.push(JSON.parse(raw)); }
    close(code) {
      if (code !== 1000 && (code < 3000 || code > 4999)) throw new Error('browser forbids this close code');
      this.closes.push(code); this.readyState = 2;
    }
    finishClose(code = 1006) { this.readyState = 3; this.handlers.close?.({ code }); }
    emit(frame) { this.handlers.message({ data: JSON.stringify(frame) }); }
  }
  globalThis.WebSocket = Socket; globalThis.location = { protocol: 'https:', host: 'example.test' }; console.error = () => {};
  const client = new WsClient({ cursorStorage: storage, ...options });
  try { client.connect('same-jwt', 'actor'); sockets[0].handlers.open(); await run({ client, socket: sockets[0], sockets, storage }); }
  finally { client.close(); globalThis.WebSocket = previous[0]; globalThis.location = previous[1]; console.error = previous[2]; }
}
function welcome(socket, cache = true) { socket.emit({ type: 'welcome', participant: 'actor', capabilities: ['delivery_cursor_v2', 'delivery_room_ready_v1', 'delivery_session_cursor_v1', ...(cache ? ['delivery_cache_cursor_v1'] : [])] }); }
function session(socket, sid = SID) { socket.emit({ type: 'delivery_scope', session_id: sid }); }
function scope(socket, id = CACHE) { socket.emit({ type: 'delivery_cache_scope', session_id: SID, cache_id: id, initialization: 'latest50_or_own_floor_not_full_sync' }); }
function message(socket, ordinal = 1) { socket.emit({ type: 'message', delivery_ordinal: ordinal, message: { room_id: 'room', id: `m-${ordinal}` } }); }
function ready(socket) { socket.emit({ type: 'delivery_ready', rooms: [{ room_id: 'room', delivery_ordinal: 1 }] }); }
const acks = (s) => s.frames.filter((f) => f.type === 'delivery_ack');
function reconnect(client, sockets) { client.ws.readyState = 3; client.ws = null; client._open(); const next = sockets.at(-1); next.handlers.open(); return next; }

test('cache opt-in keeps credentials off URL and blocks original business sends until accepted-ready', () => fixture(({ client, socket }) => {
  assert.match(socket.url, /cursor_scope=cache/);
  assert.equal(client.sendMessage('room', []), false);
  welcome(socket); session(socket);
  const register = socket.frames.find((f) => f.type === 'delivery_cache_register');
  assert.match(register.credential, /^[0-9a-f]{64}$/);
  assert.ok(!socket.url.includes(register.credential));
  let accepted = 0; client.on('accepted_ready', () => { accepted += 1; });
  scope(socket); assert.equal(client.sendMessage('room', []), false);
  assert.equal(socket.frames.at(-1).type, 'delivery_cache_accept');
  message(socket); ready(socket);
  assert.equal(accepted, 1); assert.equal(client.sendMessage('room', []), true);
  assert.equal(acks(socket).at(-1).delivery_ordinal, 1);
}));

test('ordinary reconnect and refresh retain same secret/cache/since; unknown registration response retries original key', () => fixture(({ client, socket, sockets }) => {
  welcome(socket); session(socket); const registration = socket.frames.at(-1);
  let next = reconnect(client, sockets); welcome(next); session(next);
  assert.deepEqual(next.frames.at(-1), registration);
  scope(next); message(next); ready(next);
  client.token = 'rotated-same-session'; next = reconnect(client, sockets); welcome(next); session(next);
  assert.deepEqual(next.frames.at(-1), { type: 'delivery_cache_resume', cache_id: CACHE, credential: registration.credential });
  assert.match(next.url, /since=m-1/); scope(next); ready(next); assert.equal(acks(next).at(-1).delivery_ordinal, 1);
}));

test('cache retries back off across accepted-scope sockets that close before delivery-ready', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return fixture(({ client, socket, sockets }) => {
    welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
    let current = socket;
    for (const delay of [1000, 2000, 4000]) {
      const count = sockets.length;
      current.finishClose(1011);
      t.mock.timers.tick(delay - 1);
      assert.equal(sockets.length, count, `no retry before the ${delay}ms backoff`);
      t.mock.timers.tick(1);
      assert.equal(sockets.length, count + 1);
      current = sockets.at(-1);
      current.handlers.open(); welcome(current); session(current); scope(current); message(current, 2);
      assert.equal(client.isAcceptedReady(), false);
      assert.equal(client.sendMessage('room', [], null, 'original-uuid'), false);
      assert.deepEqual(acks(current), []);
    }
    ready(current);
    assert.equal(client.isAcceptedReady(), true);
    current.finishClose(1011);
    t.mock.timers.tick(999); assert.equal(sockets.length, 4);
    t.mock.timers.tick(1); assert.equal(sockets.length, 5, 'an accepted barrier starts a fresh backoff');
  });
});

test('manual cache retry expedites one connection without resetting an incomplete replay backoff', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return fixture(({ client, socket, sockets }) => {
    socket.finishClose(1011);
    assert.equal(client.retryConnection(), true);
    assert.equal(sockets.length, 2);
    const manual = sockets.at(-1);
    manual.handlers.open();
    manual.finishClose(1011);
    t.mock.timers.tick(1999); assert.equal(sockets.length, 2);
    t.mock.timers.tick(1); assert.equal(sockets.length, 3);
  });
});

test('default session mode keeps resetting retry backoff at native OPEN', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return fixture(({ socket, sockets }) => {
    socket.finishClose(1011);
    t.mock.timers.tick(1000);
    const retry = sockets.at(-1);
    retry.handlers.open();
    retry.finishClose(1011);
    t.mock.timers.tick(999); assert.equal(sockets.length, 2);
    t.mock.timers.tick(1); assert.equal(sockets.length, 3);
  }, {});
});

test('old legacy/session/cache disk ledgers never certify a fresh volatile cache prefix', () => fixture(({ client, socket, storage }) => {
  for (const key of ['aero_delivery_cursors_v1:actor', `aero_session_delivery_cursors_v1:actor:${SID}`, `aero_cache_delivery_cursors_v1:actor:${SID}:${CACHE}`]) {
    storage.setItem(key, JSON.stringify({ version: 2, rooms: { room: { message_id: 'old', delivery_ordinal: 999, seq: 999 } } }));
  }
  welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
  assert.deepEqual(acks(socket).map((f) => f.delivery_ordinal), [1]);
  assert.equal(client._deliveryLedger.cacheId, CACHE);
}));

for (const kind of ['missing capability', 'wrong session', 'bad cache', 'duplicate cache', 'skipped message', 'callback throws', 'scope callback fails', 'storage fails']) {
  test(`${kind} cannot certify or downgrade a volatile cache prefix`, () => fixture(({ client, socket, storage }) => {
    if (kind === 'skipped message') client.on('msg:message', () => false);
    if (kind === 'callback throws') client.on('msg:message', () => { throw Error('not applied'); });
    if (kind === 'scope callback fails') client.on('msg:delivery_cache_scope', () => false);
    welcome(socket, kind !== 'missing capability'); session(socket);
    if (kind === 'wrong session') socket.emit({ type: 'delivery_cache_scope', session_id: '01ARZ3NDEKTSV4RRFFQ69G5FAW', cache_id: CACHE, initialization: 'latest50_or_own_floor_not_full_sync' });
    else scope(socket, kind === 'bad cache' ? 'local-device-name' : CACHE);
    if (kind === 'duplicate cache') scope(socket);
    storage.fail = kind === 'storage fails';
    message(socket); ready(socket); client._flushDeliveryAcks();
    assert.deepEqual(acks(socket), []);
    assert.equal(client.sendMessage('room', []), false);
    assert.equal(client._deliveryLedger.sessionId === null || client._deliveryLedger.sessionId === SID, true);
  }));
}

test('same-cache empty replay cannot restore a memory high floor through a new storage failure', () => fixture(({ client, socket, sockets, storage }) => {
  welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
  storage.fail = true;
  const next = reconnect(client, sockets); welcome(next); session(next); scope(next); ready(next);
  client._flushDeliveryAcks();
  assert.deepEqual(acks(next), []);
  assert.equal(client.sendMessage('room', []), false);
  assert.equal(client._deliveryFailedRooms.has('room'), true);
}));

test('explicit quota denial never silently evicts/churns cache registrations or flushes original sends', () => fixture(({ client, socket, sockets }) => {
  let state; client.on('cache_state', (value) => { state = value; });
  welcome(socket); session(socket);
  socket.emit({ type: 'error', code: 'delivery_cache_limit' });
  assert.equal(state, 'limit');
  assert.equal(client.retryConnection(), false); assert.equal(sockets.length, 1);
  assert.equal(client.sendMessage('room', []), false); assert.deepEqual(acks(socket), []);
}));

test('actual body cache loss fences old ACK callbacks and needs explicit new initialization without erasing other instances', () => fixture(({ client, socket, sockets, storage }) => {
  welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
  const key = `aero_cache_delivery_cursors_v1:actor:${SID}:${CACHE}`;
  const saved = storage.getItem(key); const release = client.pauseDeliveryAcks(); message(socket, 2);
  client.invalidateDeliveryCache(); release(true); client._flushDeliveryAcks();
  assert.equal(client.sendMessage('room', []), false);
  const count = sockets.length; assert.equal(client.retryConnection(), false); assert.equal(sockets.length, count);
  assert.equal(client.initializeDeliveryCache(), true);
  const next = sockets.at(-1); next.handlers.open(); welcome(next); session(next);
  assert.equal(next.frames.at(-1).type, 'delivery_cache_register');
  assert.notEqual(next.frames.at(-1).credential, socket.frames.find((f) => f.type === 'delivery_cache_register').credential);
  release(true); assert.equal(storage.getItem(key), saved); assert.deepEqual(acks(next), []);
}));

for (const failure of ['live', 'initial barrier', 'dynamic barrier', 'empty replay checkpoint']) {
  test(`${failure} storage failure retires the original socket and explicitly resumes SAME cache only after a new barrier`, () => fixture(({ client, socket, sockets, storage }) => {
    const states = []; const statuses = []; let accepted = 0; let applications = 0;
    client.on('cache_state', value => states.push(value)); client.on('status', value => statuses.push(value));
    client.on('accepted_ready', () => { accepted += 1; }); client.on('msg:message', () => { applications += 1; });
    welcome(socket); session(socket); scope(socket); message(socket);
    const registration = socket.frames.find(f => f.type === 'delivery_cache_register');
    if (failure !== 'initial barrier') ready(socket);
    const previous = client._deliveryLedger.entries();
    const key = `aero_cache_delivery_cursors_v1:actor:${SID}:${CACHE}`;
    const persisted = storage.getItem(key);
    let failedSocket = socket;
    storage.fail = true;
    if (failure === 'live') socket.emit({ type: 'message', seq: 41, delivery_ordinal: 2, message: { room_id: 'room', id: 'm-2' } });
    if (failure === 'initial barrier') ready(socket);
    if (failure === 'dynamic barrier') {
      socket.emit({ type: 'message', delivery_ordinal: 2, message: { room_id: 'new-room', id: 'm-2' } });
      socket.emit({ type: 'delivery_room_ready', room_id: 'new-room', delivery_ordinal: 2 });
    }
    if (failure === 'empty replay checkpoint') {
      failedSocket = reconnect(client, sockets); welcome(failedSocket); session(failedSocket); scope(failedSocket); ready(failedSocket);
    }
    const count = sockets.length; const previousAccepted = accepted;
    const seqs = structuredClone(client._seqGate.scopes); const since = client._lastSeen;
    assert.equal(states.at(-1), 'storage_blocked'); assert.equal(statuses.at(-1), 'storage_blocked');
    assert.equal(failedSocket.readyState, 2, 'browser-valid close code must actually start closing');
    assert.equal(failedSocket.closes.at(-1), 4001);
    assert.deepEqual(client._deliveryLedger.entries(), previous); assert.equal(storage.getItem(key), persisted);
    assert.equal(client._deliveryAckTimer, null); assert.equal(client.pingTimer, null);
    const beforeAcks = acks(failedSocket).length; const beforeApplications = applications;
    failedSocket.emit({ type: 'message', seq: 999, delivery_ordinal: 999, message: { room_id: 'room', id: 'late' } });
    ready(failedSocket); client._flushDeliveryAcks(); client._restoreDeliveryAcks();
    assert.equal(applications, beforeApplications); assert.equal(acks(failedSocket).length, beforeAcks);
    assert.equal(client.retryConnection(), false); assert.equal(client.initializeDeliveryCache(), false);
    for (const state of [0, 1, 2]) { failedSocket.readyState = state; assert.equal(client.retryDeliveryCacheStorage(), false); }
    assert.equal(sockets.length, count);
    storage.fail = false; failedSocket.finishClose();
    assert.equal(client.retryDeliveryCacheStorage(), true); assert.equal(client.retryDeliveryCacheStorage(), false);
    assert.equal(client.retryConnection(), false); assert.equal(sockets.length, count + 1);
    assert.equal(client._lastSeen, since); assert.deepEqual(client._seqGate.scopes, seqs);
    const next = sockets.at(-1); next.handlers.open(); welcome(next); session(next);
    assert.deepEqual(next.frames.at(-1), { type: 'delivery_cache_resume', cache_id: CACHE, credential: registration.credential });
    assert.equal(client._deliveryCache.operation, registration.operation_id);
    scope(next); message(next, 2);
    assert.equal(client.sendMessage('room', []), false); assert.deepEqual(acks(next), []); assert.equal(accepted, previousAccepted);
    ready(next);
    assert.equal(client.isAcceptedReady(), true); assert.equal(accepted, previousAccepted + 1);
    assert.equal(acks(next).at(-1).delivery_ordinal, 2); assert.equal(client.sendMessage('room', []), true);
    assert.equal(states.at(-1), 'ready'); assert.equal(client._deliveryCache.id, CACHE);
  }));
}

test('persistent storage failure allows one attempt per explicit action, never an automatic reconnect loop', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return fixture(({ client, socket, sockets, storage }) => {
    welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
    storage.fail = true; message(socket, 2); socket.finishClose();
    for (let n = 0; n < 3; n += 1) {
      t.mock.timers.tick(120000); assert.equal(sockets.length, n + 1);
      assert.equal(client.retryConnection(), false); assert.equal(client._reconnectTimer, null);
      assert.equal(client.retryDeliveryCacheStorage(), true); assert.equal(client.retryDeliveryCacheStorage(), false);
      const next = sockets.at(-1); next.handlers.open(); welcome(next); session(next); scope(next); message(next, 2); ready(next);
      assert.equal(client.isAcceptedReady(), false); assert.deepEqual(acks(next), []); next.finishClose();
    }
    t.mock.timers.tick(120000); assert.equal(sockets.length, 4); assert.equal(client._reconnectTimer, null);
  });
});

test('a failed paused write fences its old release callback even after same-cache recovery', () => fixture(({ client, socket, sockets, storage }) => {
  welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
  const release = client.pauseDeliveryAcks(); message(socket, 2); storage.fail = true; release(true);
  assert.equal(client._deliveryCache.storageBlocked, true); socket.finishClose(); storage.fail = false;
  assert.equal(client.retryDeliveryCacheStorage(), true); const next = sockets.at(-1); next.handlers.open();
  welcome(next); session(next); scope(next); message(next, 2); ready(next);
  const previous = next.frames.length; release(true); release(false); client._flushDeliveryAcks();
  assert.equal(next.frames.length, previous); assert.equal(client.isAcceptedReady(), true);
  assert.equal(client._deliveryLedger.entries()[0].delivery_ordinal, 2);
}));

function jwt(exp) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ exp })}.signature`;
}
async function flush() { for (let n = 0; n < 8; n += 1) await Promise.resolve(); }
for (const boundary of ['same cache', 'body loss', 'unmount', 'account switch']) {
  test(`storage recovery uses the original single-flight refresh and fences late refresh at ${boundary}`, () => fixture(async ({ client, socket, sockets, storage }) => {
    welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
    const registration = socket.frames.find(f => f.type === 'delivery_cache_register');
    storage.fail = true; message(socket, 2); socket.finishClose(); storage.fail = false;
    let resolve; let calls = 0;
    client.token = jwt(1); client._refreshAccessToken = () => { calls += 1; return new Promise(done => { resolve = done; }); };
    assert.equal(client.retryDeliveryCacheStorage(), true);
    for (let n = 0; n < 5; n += 1) assert.equal(client.retryDeliveryCacheStorage(), false);
    assert.equal(calls, 1); assert.equal(sockets.length, 1);
    if (boundary === 'body loss') client.invalidateDeliveryCache();
    if (boundary === 'unmount') client.close();
    if (boundary === 'account switch') client.connect('new-account-access', 'actor-b');
    resolve(jwt(Math.floor(Date.now() / 1000) + 3600)); await flush();
    if (boundary === 'same cache') {
      assert.equal(sockets.length, 2); const next = sockets.at(-1); next.handlers.open(); welcome(next); session(next);
      assert.deepEqual(next.frames.at(-1), { type: 'delivery_cache_resume', cache_id: CACHE, credential: registration.credential });
      scope(next); message(next, 2); ready(next); assert.equal(client.isAcceptedReady(), true);
    } else {
      assert.equal(sockets.length, boundary === 'account switch' ? 2 : 1);
      assert.equal(client.retryDeliveryCacheStorage(), false);
      if (boundary === 'account switch') assert.equal(client.token, 'new-account-access');
    }
  }));
}

test('a transport failure during explicit storage recovery returns to blocked without an automatic second attempt', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return fixture(({ client, socket, sockets, storage }) => {
    welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
    storage.fail = true; message(socket, 2); socket.finishClose(); storage.fail = false;
    assert.equal(client.retryDeliveryCacheStorage(), true); const next = sockets.at(-1);
    next.readyState = 0; next.finishClose();
    assert.equal(client._deliveryCache.storageBlocked, true); assert.equal(client._deliveryCache.storageRetrying, false);
    t.mock.timers.tick(120000); assert.equal(sockets.length, 2); assert.equal(client._reconnectTimer, null);
    assert.equal(client.retryConnection(), false); assert.equal(client.isAcceptedReady(), false);
  });
});

for (const rejection of ['missing capability', 'invalid cache scope', 'delivery_cache_rejected', 'delivery_cache_limit']) {
  test(`explicit storage recovery stops after ${rejection}, including asynchronous close and retry timers`, t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    return fixture(({ client, socket, sockets, storage }) => {
      welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
      const binding = client._deliveryCache;
      const identity = [binding.id, binding.session, binding.operation, binding.credential];
      const ledger = structuredClone(client._deliveryLedger.entries());
      const persisted = [...storage.values];
      storage.fail = true; message(socket, 2); socket.finishClose(); storage.fail = false;
      assert.equal(client.retryDeliveryCacheStorage(), true);
      assert.equal(client.retryDeliveryCacheStorage(), false);
      const recovery = sockets.at(-1); recovery.handlers.open();
      let state; let accepted = 0;
      client.on('cache_state', value => { state = value; });
      client.on('accepted_ready', () => { accepted += 1; });
      if (rejection === 'missing capability') welcome(recovery, false);
      else {
        welcome(recovery); session(recovery);
        assert.deepEqual(recovery.frames.at(-1), { type: 'delivery_cache_resume', cache_id: CACHE, credential: identity[3] });
        if (rejection === 'invalid cache scope') scope(recovery, 'invalid-cache');
        else recovery.emit({ type: 'error', code: rejection });
      }
      assert.equal(state, rejection === 'delivery_cache_limit' ? 'limit' : 'blocked');
      assert.equal(client._deliveryCache.storageBlocked, false, 'negotiation rejection is not storage failure');
      assert.equal(client._deliveryCache.storageRetrying, false);
      assert.equal(recovery.readyState, 2); assert.deepEqual(recovery.closes, [4002]);
      assert.equal(client.ws, recovery, 'keep original socket until its asynchronous close');
      const sent = recovery.frames.length;
      message(recovery, 999); ready(recovery); client._flushDeliveryAcks();
      assert.equal(client.sendMessage('room', [], null, 'original-uuid'), false);
      assert.equal(recovery.frames.length, sent); assert.equal(accepted, 0);
      assert.equal(client.retryDeliveryCacheStorage(), false);
      assert.equal(client.retryConnection(), false);
      // The native close completion is a later task, independent of reject().
      setTimeout(() => recovery.finishClose(), 5);
      t.mock.timers.tick(4); assert.equal(client.ws, recovery); assert.equal(sockets.length, 2);
      t.mock.timers.tick(1); assert.equal(client.ws, null);
      t.mock.timers.tick(1000);
      assert.equal(sockets.length, 2, 'a single explicit attempt must not create a third socket');
      t.mock.timers.tick(120000); assert.equal(sockets.length, 2); assert.equal(client._reconnectTimer, null);
      assert.equal(client.retryConnection(), false); assert.equal(client.isAcceptedReady(), false);
      assert.equal(client.initializeDeliveryCache(), false, 'do not replace the original body owner');
      assert.equal(client._deliveryCache, binding);
      assert.deepEqual([binding.id, binding.session, binding.operation, binding.credential], identity);
      assert.deepEqual(client._deliveryLedger.entries(), ledger); assert.deepEqual([...storage.values], persisted);
      assert.deepEqual(acks(recovery), []); assert.equal(state, rejection === 'delivery_cache_limit' ? 'limit' : 'blocked');
    });
  });
}

test('successful explicit storage recovery restores ordinary automatic reconnect on the same cache', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  return fixture(({ client, socket, sockets, storage }) => {
    welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
    const credential = client._deliveryCache.credential;
    storage.fail = true; message(socket, 2); socket.finishClose(); storage.fail = false;
    assert.equal(client.retryDeliveryCacheStorage(), true);
    const recovery = sockets.at(-1); recovery.handlers.open();
    welcome(recovery); session(recovery); scope(recovery); message(recovery, 2); ready(recovery);
    assert.equal(client.isAcceptedReady(), true); assert.equal(client._deliveryCache.storageRetrying, false);
    setTimeout(() => recovery.finishClose(), 5); t.mock.timers.tick(5);
    t.mock.timers.tick(1000); assert.equal(sockets.length, 3);
    const ordinary = sockets.at(-1); ordinary.handlers.open(); welcome(ordinary); session(ordinary);
    assert.deepEqual(ordinary.frames.at(-1), { type: 'delivery_cache_resume', cache_id: CACHE, credential });
    scope(ordinary); message(ordinary, 3);
    assert.equal(client.sendMessage('room', [], null, 'original-uuid'), false); assert.deepEqual(acks(ordinary), []);
    ready(ordinary); assert.equal(client.sendMessage('room', [], null, 'original-uuid'), true);
    assert.equal(ordinary.frames.at(-1).client_message_id, 'original-uuid');
  });
});

for (const callback of ['close', 'status', 'resuming', 'ready']) {
  test(`body loss from a synchronous ${callback} callback wins over storage recovery and late status/accepted-ready`, () => fixture(({ client, socket, sockets, storage }) => {
    welcome(socket); session(socket); scope(socket); message(socket); ready(socket);
    let armed = true; const states = []; const statuses = []; let accepted = 0;
    client.on('cache_state', value => { states.push(value); if (armed && value === callback) { armed = false; client.invalidateDeliveryCache(); } });
    client.on('status', value => { statuses.push(value); if (armed && callback === 'status' && value === 'storage_blocked') { armed = false; client.invalidateDeliveryCache(); } });
    client.on('close', () => { if (armed && callback === 'close') { armed = false; client.invalidateDeliveryCache(); } });
    client.on('accepted_ready', () => { accepted += 1; });
    storage.fail = true; message(socket, 2);
    if (callback === 'resuming' || callback === 'ready') {
      socket.finishClose(); storage.fail = false; client.retryDeliveryCacheStorage();
      if (callback === 'ready') {
        const next = sockets.at(-1); next.handlers.open(); welcome(next); session(next); scope(next); message(next, 2); ready(next);
      }
    }
    assert.equal(client._deliveryCache.lost, true); assert.equal(states.at(-1), 'lost');
    assert.notEqual(statuses.at(-1), 'up'); assert.equal(accepted, 0);
    assert.equal(client.retryDeliveryCacheStorage(), false); assert.equal(client.isAcceptedReady(), false);
    assert.equal(sockets.length, callback === 'ready' ? 2 : 1);
  }));
}

for (const rejection of ['missing capability', 'delivery_cache_rejected', 'delivery_cache_limit']) {
  test(`${rejection} is not a recoverable storage failure`, () => fixture(({ client, socket, sockets }) => {
    let state; client.on('cache_state', value => { state = value; });
    if (rejection === 'missing capability') welcome(socket, false);
    else { welcome(socket); session(socket); socket.emit({ type: 'error', code: rejection }); }
    assert.equal(state, rejection === 'delivery_cache_limit' ? 'limit' : 'blocked');
    assert.equal(client.retryDeliveryCacheStorage(), false); assert.equal(sockets.length, 1);
    assert.equal(client.isAcceptedReady(), false);
  }));
}
