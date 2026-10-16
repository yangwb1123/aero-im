import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { WsClient } from './ws.js';

function jwt(exp) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ exp })}.signature`;
}
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function flush() { for (let n = 0; n < 8; n += 1) await Promise.resolve(); }
async function harness(run) {
  const saved = Object.fromEntries(['WebSocket', 'location', 'setTimeout', 'clearTimeout'].map(key => [key, globalThis[key]]));
  const sockets = [];
  const timers = new Map();
  const storage = new Map();
  let timerId = 0;
  let failConstruction = false;
  class Socket {
    static OPEN = 1;
    constructor(url) {
      if (failConstruction) throw new Error('network unavailable');
      this.url = url; this.readyState = 0; this.handlers = new Map(); this.sent = [];
      sockets.push(this);
    }
    addEventListener(event, callback) { this.handlers.set(event, callback); }
    emit(event, value = {}) { return this.handlers.get(event)?.(value); }
    open() { this.readyState = 1; this.emit('open'); }
    end(code = 1006) { this.readyState = 3; this.emit('close', { code }); }
    message(value) { this.emit('message', { data: JSON.stringify(value) }); }
    close() { this.readyState = 3; }
    send(value) { this.sent.push(JSON.parse(value)); }
  }
  globalThis.WebSocket = Socket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  globalThis.setTimeout = (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; };
  globalThis.clearTimeout = id => timers.delete(id);
  const client = new WsClient({ cursorStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } });
  try { await run({ client, sockets, timers, fail: value => { failConstruction = value; } }); }
  finally {
    client.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
}

test('manual reconnect never replaces a connecting/open/closing socket or revives user close', async () => harness(async ({ client, sockets }) => {
  assert.equal(client.retryConnection(), false);
  client.connect('access', 'actor');
  assert.equal(client.retryConnection(), false);
  sockets[0].open();
  assert.equal(client.retryConnection(), false);
  sockets[0].readyState = 2;
  assert.equal(client.retryConnection(), false);
  assert.equal(sockets.length, 1);
  client.close();
  assert.equal(client.retryConnection(), false);
}));

test('manual reconnect cancels only its retry timer and preserves participant, seq, cursors and legacy since', async () => harness(async ({ client, sockets, timers }) => {
  client.connect('access', 'actor'); sockets[0].open();
  sockets[0].message({ type: 'welcome', participant: 'actor', capabilities: [] });
  sockets[0].message({ type: 'message', seq: 71, message: { id: 'server-id', room_id: 'room-a' } });
  client._deliveryLedger.advance('room-a', 'server-id', 9, 71);
  const cursors = client._deliveryLedger.entries();
  const seqs = structuredClone(client._seqGate.scopes);
  sockets[0].end();
  assert.equal(timers.size, 1);
  assert.equal(client.retryConnection(), true);
  assert.equal(timers.size, 0);
  assert.equal(client.retryConnection(), false);
  assert.equal(sockets.length, 2);
  assert.equal(new URL(sockets[1].url).searchParams.get('since'), 'server-id');
  assert.equal(new URL(sockets[1].url).searchParams.get('cursors'), '1');
  assert.equal(client._deliveryLedger.participantId, 'actor');
  assert.deepEqual(client._deliveryLedger.entries(), cursors);
  assert.deepEqual(client._seqGate.scopes, seqs);
}));

test('a canceled timer queued by the browser cannot erase or run a later socket retry', async () => harness(async ({ client, sockets, timers }) => {
  client.connect('access', 'actor'); sockets[0].end();
  const canceled = [...timers.values()][0];
  client.retryConnection(); sockets[1].end();
  const currentTimer = client._reconnectTimer;
  await canceled.fn();
  assert.equal(client._reconnectTimer, currentTimer);
  assert.equal(timers.has(currentTimer), true);
  assert.equal(sockets.length, 2);
}));

test('manual and scheduled retries share one expired-token rotation while it is unresolved', async () => harness(async ({ client, sockets, timers }) => {
  const rotation = deferred(); let rotations = 0;
  client.connect('access', 'actor', { refreshAccessToken: () => { rotations += 1; return rotation.promise; } });
  sockets[0].end();
  const canceled = [...timers.values()][0];
  client.token = jwt(Math.floor(Date.now() / 1000) - 60);
  assert.equal(client.retryConnection(), true);
  for (let n = 0; n < 10; n += 1) assert.equal(client.retryConnection(), false);
  await canceled.fn();
  assert.equal(rotations, 1);
  assert.equal(sockets.length, 1);
  rotation.resolve(jwt(Math.floor(Date.now() / 1000) + 3600)); await flush();
  assert.equal(sockets.length, 2);
  assert.equal(rotations, 1);
  assert.equal(timers.size, 0);
}));

test('a logout fences a late rotation from a manual retry', async () => harness(async ({ client, sockets }) => {
  const rotation = deferred();
  client.connect('access', 'actor', { refreshAccessToken: () => rotation.promise }); sockets[0].end();
  client.token = jwt(1); client.retryConnection(); client.close();
  rotation.resolve(jwt(Math.floor(Date.now() / 1000) + 3600)); await flush();
  assert.equal(sockets.length, 1);
  assert.equal(client.retryConnection(), false);
}));

test('account B may connect while account A rotation is unresolved; A cannot change B token or socket', async () => harness(async ({ client, sockets }) => {
  const old = deferred(); const freshB = deferred();
  client.connect('access-a', 'actor-a', { refreshAccessToken: () => old.promise }); sockets[0].end();
  client.token = jwt(1); client.retryConnection();
  client.connect(jwt(2), 'actor-b', { refreshAccessToken: () => freshB.promise });
  old.resolve(jwt(Math.floor(Date.now() / 1000) + 3600)); await flush();
  assert.equal(sockets.length, 1);
  freshB.resolve('fresh-b'); await flush();
  assert.equal(sockets.length, 2);
  assert.equal(client._deliveryLedger.participantId, 'actor-b');
  assert.equal(client.token, 'fresh-b');
  assert.equal(new URL(sockets[1].url).searchParams.get('token'), 'fresh-b');
}));

test('invalid rotation stops retry rather than sending an expired token or looping', async () => harness(async ({ client, sockets, timers }) => {
  let expired = 0; client.on('auth_expired', () => { expired += 1; });
  client.connect('access', 'actor', { refreshAccessToken: async () => jwt(1) }); sockets[0].end();
  client.token = jwt(1); client.retryConnection(); await flush();
  assert.equal(expired, 1);
  assert.equal(sockets.length, 1);
  assert.equal(timers.size, 0);
  assert.equal(client.retryConnection(), false);
}));

test('a fresh account cancels the old account timer so its own failure still gets a retry', async () => harness(async ({ client, sockets, timers }) => {
  client.connect('access-a', 'actor-a'); sockets[0].end();
  const oldTimer = client._reconnectTimer;
  const canceled = timers.get(oldTimer);
  client.connect('access-b', 'actor-b');
  assert.equal(timers.has(oldTimer), false);
  sockets[1].end();
  const currentTimer = client._reconnectTimer;
  assert.notEqual(currentTimer, oldTimer);
  await canceled.fn();
  assert.equal(client._reconnectTimer, currentTimer);
  assert.equal(timers.has(currentTimer), true);
  assert.equal(client._deliveryLedger.participantId, 'actor-b');
}));

test('manual socket construction failure retains bounded backoff and releases the attempt fence', async () => harness(async ({ client, sockets, timers, fail }) => {
  client.connect('access', 'actor'); sockets[0].end();
  fail(true); assert.equal(client.retryConnection(), true); await flush();
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 2000);
  fail(false); assert.equal(client.retryConnection(), true); await flush();
  assert.equal(sockets.length, 2);
  assert.equal(timers.size, 0);
}));
