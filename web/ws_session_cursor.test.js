import test from 'node:test';
import assert from 'node:assert/strict';
import { WsClient } from './ws.js';
import { beginBrowserClose } from './test-support/browser_close.js';
import { DeliveryCursorLedger, DELIVERY_CURSOR_STORAGE_PREFIX, SESSION_DELIVERY_CURSOR_STORAGE_PREFIX } from './delivery_cursor.js';

const ACTOR = 'participant-a';
const A = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const B = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const key = (sid) => `${SESSION_DELIVERY_CURSOR_STORAGE_PREFIX}${ACTOR}:${sid}`;
const legacyKey = `${DELIVERY_CURSOR_STORAGE_PREFIX}${ACTOR}`;

class Storage {
  constructor() { this.values = new Map(); this.events = []; this.fail = false; }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) {
    if (this.fail) throw new Error('quota');
    this.values.set(key, value);
    this.events.push({ type: 'persist', key });
  }
}

function withClient(run) {
  const previous = [globalThis.WebSocket, globalThis.location, console.error];
  const sockets = [];
  const storage = new Storage();
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 1; this.handlers = new Map(); this.frames = []; this.closes = []; sockets.push(this); }
    addEventListener(event, handler) { this.handlers.set(event, handler); }
    emit(event, value = {}) { this.handlers.get(event)?.(value); }
    send(raw) { const frame = JSON.parse(raw); this.frames.push(frame); storage.events.push(frame); }
    close(code, reason) { beginBrowserClose(this, code); this.closes.push({ code, reason }); }
  }
  globalThis.WebSocket = Socket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  console.error = () => {};
  const client = new WsClient({ cursorStorage: storage });
  try { run({ client, storage, sockets }); }
  finally {
    client.close();
    for (const [name, value] of [['WebSocket', previous[0]], ['location', previous[1]]]) {
      if (value === undefined) delete globalThis[name]; else globalThis[name] = value;
    }
    console.error = previous[2];
  }
}

const send = (socket, frame) => socket.emit('message', { data: JSON.stringify(frame) });
function welcome(socket, session = true) {
  send(socket, { type: 'welcome', participant: ACTOR, capabilities: ['delivery_cursor_v2', 'delivery_room_ready_v1', ...(session ? ['delivery_session_cursor_v1'] : [])] });
}
const scope = (socket, id = A) => send(socket, { type: 'delivery_scope', session_id: id });
const ready = (socket) => send(socket, { type: 'delivery_ready', rooms: [{ room_id: 'room', delivery_ordinal: 0 }] });
const message = (socket, ordinal = 1) => send(socket, { type: 'message', seq: ordinal, delivery_ordinal: ordinal, message: { room_id: 'room', id: `message-${ordinal}` } });
const acks = (socket) => socket.frames.filter((frame) => frame.type === 'delivery_ack');
function reconnect(client, sockets) {
  client.ws.readyState = 3;
  client.ws = null;
  client._open();
  const socket = sockets.at(-1);
  socket.emit('open');
  return socket;
}

// Each namespace contains only identifiers/ordinals, never a bearer or body.
test('session ledger never imports legacy, another login or another account progress', () => {
  withClient(({ client, storage, sockets }) => {
    const ledger = new DeliveryCursorLedger(storage);
    ledger.open(ACTOR); ledger.advance('room', 'legacy-70', 70, 70);
    ledger.open(ACTOR, A); ledger.advance('room', 'a-40', 40, 40);
    ledger.open('participant-b', B); ledger.advance('room', 'other-90', 90, 90);
    storage.events.length = 0;
    client.connect('opaque-test-token', ACTOR);
    const socket = sockets[0];
    assert.match(socket.url, /[?&]cursor_scope=session(?:&|$)/);
    welcome(socket); scope(socket, B);
    assert.equal(client._deliveryLedger.sessionId, B);
    assert.deepEqual(client._deliveryLedger.entries(), []);
    assert.equal(client._deliveryReady, false, 'scope alone grants no rooms');
    message(socket, 4);
    assert.equal(storage.getItem(key(B)), null, 'no persistence before room barrier');
    ready(socket);
    assert.equal(acks(socket).at(-1).delivery_ordinal, 4);
    assert.equal(JSON.parse(storage.getItem(key(B))).rooms.room.delivery_ordinal, 4);
    assert.equal(JSON.parse(storage.getItem(key(A))).rooms.room.delivery_ordinal, 40);
    assert.equal(JSON.parse(storage.getItem(legacyKey)).rooms.room.delivery_ordinal, 70);
    const persisted = storage.events.findIndex((event) => event.type === 'persist' && event.key === key(B));
    const acked = storage.events.findIndex((event) => event.type === 'delivery_ack');
    assert.ok(persisted >= 0 && acked > persisted, 'apply -> persist in this login -> ACK');
  });
});

test('same session reconnect preserves its seq, since, durable floor and fresh token path', () => {
  withClient(({ client, sockets }) => {
    client.connect('token-a', ACTOR);
    let socket = sockets[0];
    welcome(socket); scope(socket); ready(socket); message(socket, 9);
    client._flushDeliveryAcks();
    client.token = 'rotated-token-same-login';
    socket = reconnect(client, sockets);
    assert.match(socket.url, /since=message-9/);
    welcome(socket); scope(socket); ready(socket);
    assert.equal(client._seqGate.high('r:room'), 9);
    assert.equal(client._lastSeen, 'message-9');
    assert.equal(client._deliveryLedger.sessionId, A);
    assert.equal(acks(socket).at(-1).delivery_ordinal, 9);
    message(socket, 10); client._flushDeliveryAcks();
    assert.equal(acks(socket).at(-1).delivery_ordinal, 10);
  });
});

test('changed authenticated session clears old candidates, seq and legacy since without exporting its floor', () => {
  withClient(({ client, storage, sockets }) => {
    client.connect('token-a', ACTOR);
    let socket = sockets[0];
    welcome(socket); scope(socket); ready(socket); message(socket, 9);
    const release = client.pauseDeliveryAcks();
    message(socket, 10);
    socket = reconnect(client, sockets);
    welcome(socket); scope(socket, B);
    assert.equal(client._seqGate.high('r:room'), 0);
    assert.equal(client._lastSeen, null);
    assert.equal(client._pendingDeliveryAcks.size, 0);
    assert.equal(client._pausedDeliveryAcks.size, 0);
    ready(socket); release(true);
    assert.deepEqual(acks(socket), []);
    message(socket, 1); client._flushDeliveryAcks();
    assert.equal(acks(socket).at(-1).delivery_ordinal, 1);
    assert.equal(JSON.parse(storage.getItem(key(A))).rooms.room.delivery_ordinal, 9);
  });
});

const invalid = {
  'missing scope before barrier': (socket) => { welcome(socket); ready(socket); },
  'missing scope before replay': (socket) => { welcome(socket); message(socket); },
  'malformed scope': (socket) => { welcome(socket); scope(socket, 'caller-selected-device'); },
  'scope before welcome': (socket) => { scope(socket); },
  'scope without capability': (socket) => { welcome(socket, false); scope(socket); },
  'duplicate scope': (socket) => { welcome(socket); scope(socket); scope(socket, B); },
};
for (const [name, exercise] of Object.entries(invalid)) {
  test(`${name} fails closed without certifying a prefix`, () => {
    withClient(({ client, sockets, storage }) => {
      client.connect('token-a', ACTOR);
      const socket = sockets[0];
      exercise(socket);
      message(socket); ready(socket); client._flushDeliveryAcks();
      assert.equal(client._deliveryHandshakeFailed, true);
      assert.equal(client._deliveryReady, false);
      assert.equal(client._deliveryAuthorizedRooms.size, 0);
      assert.deepEqual(acks(socket), []);
      assert.equal(storage.events.some((event) => event.type === 'persist'), false);
      assert.equal(socket.closes[0]?.code, 4002);
      assert.equal(socket.readyState, 2, 'valid native close waits for the close event');
    });
  });
}

for (const type of ['welcome', 'delivery_scope']) {
  test(`failed ${type} application prevents scope and all later cursor effects`, () => {
    withClient(({ client, sockets, storage }) => {
      client.on(`msg:${type}`, () => { throw new Error('application rejected'); });
      client.connect('token-a', ACTOR);
      const socket = sockets[0];
      welcome(socket); scope(socket); message(socket); ready(socket); client._flushDeliveryAcks();
      assert.equal(client._deliveryHandshakeFailed, true);
      assert.deepEqual(acks(socket), []);
      assert.equal(storage.events.length, 0);
    });
  });
}

test('failed session persistence cannot ACK or fall back to a legacy cursor', () => {
  withClient(({ client, sockets, storage }) => {
    const ledger = new DeliveryCursorLedger(storage);
    ledger.open(ACTOR); ledger.advance('room', 'legacy-70', 70, 70);
    storage.fail = true;
    client.connect('token-a', ACTOR);
    const socket = sockets[0];
    welcome(socket); scope(socket); message(socket); ready(socket); client._flushDeliveryAcks();
    assert.equal(client._deliveryReady, true);
    assert.deepEqual(acks(socket), []);
    assert.deepEqual(client._deliveryLedger.entries(), []);
    assert.equal(storage.getItem(key(A)), null);
    assert.equal(JSON.parse(storage.getItem(legacyKey)).rooms.room.delivery_ordinal, 70);
  });
});

test('real reconnect to legacy server never exports a session pending floor', () => {
  withClient(({ client, sockets, storage }) => {
    const ledger = new DeliveryCursorLedger(storage);
    ledger.open(ACTOR); ledger.advance('room', 'legacy-3', 3, 3);
    client.connect('token-a', ACTOR);
    let socket = sockets[0];
    welcome(socket); scope(socket); ready(socket); message(socket, 9);
    socket = reconnect(client, sockets);
    welcome(socket, false); ready(socket);
    assert.equal(client._deliveryLedger.sessionId, null);
    assert.deepEqual(acks(socket).map((frame) => frame.delivery_ordinal), [3]);
    assert.equal(JSON.parse(storage.getItem(key(A))).rooms.room.delivery_ordinal, 9);
  });
});

test('malformed ledger scope or oversized persisted room set never falls back to legacy', () => {
  const storage = new Storage();
  const ledger = new DeliveryCursorLedger(storage);
  ledger.open(ACTOR); ledger.advance('room', 'legacy', 70, 70);
  ledger.open(ACTOR, '');
  assert.deepEqual(ledger.entries(), []);
  assert.equal(ledger.advance('room', 'new', 1, 1), null);
  const rooms = Object.fromEntries(Array.from({ length: 513 }, (_, i) => [String(i), { message_id: 'm', delivery_ordinal: 1, seq: 0 }]));
  storage.setItem(key(A), JSON.stringify({ version: 2, rooms }));
  ledger.open(ACTOR, A);
  assert.deepEqual(ledger.entries(), []);
});
