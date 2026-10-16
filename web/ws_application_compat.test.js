import test from 'node:test';
import assert from 'node:assert/strict';
import { WsClient } from './ws.js';
import { beginBrowserClose } from './test-support/browser_close.js';

class MemoryStorage {
  constructor() { this.values = new Map(); }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
}

test('a throwing message handler neither advances nor ACKs and forces replay', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const previousConsoleError = console.error;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = FakeSocket.OPEN;
      this.handlers = new Map();
      this.frames = [];
      this.closes = [];
      sockets.push(this);
    }
    addEventListener(event, fn) { this.handlers.set(event, fn); }
    emit(event, payload = {}) { this.handlers.get(event)?.(payload); }
    send(raw) { this.frames.push(JSON.parse(raw)); }
    close(code, reason) { beginBrowserClose(this, code); this.closes.push({ code, reason }); }
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  console.error = () => {};
  try {
    const storage = new MemoryStorage();
    const client = new WsClient({ cursorStorage: storage });
    client.on('msg:message', () => { throw new Error('render failed'); });
    client.connect('token-a', 'participant-a');
    const socket = sockets[0];
    socket.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'delivery_ready',
        rooms: [{ room_id: 'room-a', delivery_ordinal: 0 }],
      }),
    });
    client._pendingDeliveryAcks.set('room-a', {
      room_id: 'room-a', message_id: 'stale', delivery_ordinal: 1, seq: 1,
    });
    client._preReadyDeliveryAcks.set('room-a', {
      room_id: 'room-a', message_id: 'stale', delivery_ordinal: 1, seq: 1,
    });
    client._pausedDeliveryAcks.set('room-a', {
      room_id: 'room-a', message_id: 'stale', delivery_ordinal: 1, seq: 1,
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 0,
        delivery_ordinal: 1,
        room_id: 'room-a',
        message: { id: 'message-1' },
      }),
    });
    client._flushDeliveryAcks();

    assert.deepEqual(socket.frames, []);
    assert.equal(client._deliveryFailedRooms.has('room-a'), true);
    assert.equal(client._pendingDeliveryAcks.has('room-a'), false);
    assert.equal(client._preReadyDeliveryAcks.has('room-a'), false);
    assert.equal(client._pausedDeliveryAcks.has('room-a'), false);
    assert.equal(client._seqGate.scopes.has('r:room-a'), false);
    assert.equal(storage.values.size, 0);
    assert.equal(client._lastSeen, null, 'legacy fallback must not skip rejected content');
    assert.deepEqual(socket.closes, [{
      code: 4002,
      reason: 'message application failed',
    }]);
    client.close();
  } finally {
    console.error = previousConsoleError;
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});

test('a failed frame without a room identity still fences the socket before ACK shape checks', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const previousConsoleError = console.error;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = FakeSocket.OPEN;
      this.handlers = new Map();
      this.frames = [];
      this.closes = [];
      sockets.push(this);
    }
    addEventListener(event, fn) { this.handlers.set(event, fn); }
    emit(event, payload = {}) { return this.handlers.get(event)?.(payload); }
    send(raw) { this.frames.push(JSON.parse(raw)); }
    close(code, reason) { beginBrowserClose(this, code); this.closes.push({ code, reason }); }
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  console.error = () => {};
  try {
    const storage = new MemoryStorage();
    const client = new WsClient({ cursorStorage: storage });
    client.on('msg:message', () => { throw new Error('apply failed without room'); });
    client.connect('token-a', 'participant-a');
    const socket = sockets[0];
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 19,
        delivery_ordinal: 8,
        message: { id: 'message-without-room' },
      }),
    });
    client._flushDeliveryAcks();

    assert.deepEqual(socket.frames, []);
    assert.deepEqual(socket.closes, [{ code: 4002, reason: 'message application failed' }]);
    assert.equal(socket.readyState, 2, 'browser close must enter CLOSING');
    assert.equal(client._seqGate.scopes.has('g'), false, 'the failed seq is forgotten');
    assert.equal(client._lastSeen, null, 'failed content cannot advance the legacy cursor');
    assert.equal(storage.values.size, 0, 'missing room metadata cannot create a delivery cursor');
    client.close();
  } finally {
    console.error = previousConsoleError;
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});

test('application catch-up pauses durable ACKs and commits only on success', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = FakeSocket.OPEN;
      this.handlers = new Map();
      this.frames = [];
      this.closes = [];
      sockets.push(this);
    }
    addEventListener(event, fn) { this.handlers.set(event, fn); }
    emit(event, payload = {}) { this.handlers.get(event)?.(payload); }
    send(raw) { this.frames.push(JSON.parse(raw)); }
    close(code, reason) { beginBrowserClose(this, code); this.closes.push({ code, reason }); }
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  try {
    const storage = new MemoryStorage();
    const client = new WsClient({ cursorStorage: storage });
    client.connect('token-a', 'participant-a');
    const socket = sockets[0];
    socket.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'delivery_ready',
        rooms: [{ room_id: 'room-a', delivery_ordinal: 0 }],
      }),
    });

    const complete = client.pauseDeliveryAcks();
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 5,
        delivery_ordinal: 5,
        message: { id: 'message-5', room_id: 'room-a' },
      }),
    });
    assert.equal(storage.values.size, 0);
    assert.deepEqual(socket.frames, []);
    complete(true);
    client._flushDeliveryAcks();
    assert.deepEqual(socket.frames, [{
      type: 'delivery_ack',
      room_id: 'room-a',
      message_id: 'message-5',
      delivery_ordinal: 5,
      seq: 5,
    }]);

    const fail = client.pauseDeliveryAcks();
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 6,
        delivery_ordinal: 6,
        message: { id: 'message-6', room_id: 'room-a' },
      }),
    });
    fail(false);
    client._flushDeliveryAcks();
    assert.equal(socket.frames.length, 1, 'failed catch-up cannot ACK its held frame');
    const persisted = JSON.parse(Array.from(storage.values.values())[0]);
    assert.equal(persisted.rooms['room-a'].delivery_ordinal, 5);
    assert.ok(socket.closes.some(({ code }) => code === 4002));
    assert.equal(socket.readyState, 2, 'browser close must enter CLOSING');
    client.close();
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});

test('stale account-A socket callbacks cannot contaminate account B', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = FakeSocket.OPEN;
      this.handlers = new Map();
      this.frames = [];
      sockets.push(this);
    }
    addEventListener(event, fn) { this.handlers.set(event, fn); }
    emit(event, payload = {}) { this.handlers.get(event)?.(payload); }
    send(raw) { this.frames.push(JSON.parse(raw)); }
    close() {}
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = { protocol: 'https:', host: 'example.test' };
  try {
    const storage = new MemoryStorage();
    const applied = [];
    const client = new WsClient({ cursorStorage: storage });
    client.on('msg:message', (frame) => applied.push(frame.message.id));

    client.connect('token-a', 'participant-a');
    const old = sockets[0];
    old.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    old.emit('message', {
      data: JSON.stringify({ type: 'delivery_ready', rooms: [] }),
    });

    client.connect('token-b', 'participant-b');
    const current = sockets[1];
    current.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-b',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    current.emit('message', {
      data: JSON.stringify({
        type: 'delivery_ready',
        rooms: [{ room_id: 'room-b', delivery_ordinal: 0 }],
      }),
    });

    old.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 99,
        delivery_ordinal: 99,
        message: { id: 'account-a-message', room_id: 'room-a' },
      }),
    });
    old.emit('close', { code: 1006 });
    old.emit('error');
    assert.equal(client.ws, current);
    assert.deepEqual(applied, []);
    assert.equal(sockets.length, 2, 'stale close must not schedule account-A reconnect');

    current.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 1,
        delivery_ordinal: 1,
        message: { id: 'account-b-message', room_id: 'room-b' },
      }),
    });
    client._flushDeliveryAcks();
    assert.deepEqual(applied, ['account-b-message']);
    assert.deepEqual(current.frames, [{
      type: 'delivery_ack',
      room_id: 'room-b',
      message_id: 'account-b-message',
      delivery_ordinal: 1,
      seq: 1,
    }]);
    assert.deepEqual(
      Array.from(storage.values.keys()).map((key) => decodeURIComponent(key)),
      ['aero_delivery_cursors_v1:participant-b'],
    );
    client.close();
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});
