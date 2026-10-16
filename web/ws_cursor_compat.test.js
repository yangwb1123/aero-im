import test from 'node:test';
import assert from 'node:assert/strict';
import { WsClient } from './ws.js';

class MemoryStorage {
  constructor() { this.values = new Map(); }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
}

test('cursor mode persists an applied message and sends a monotonic delivery ACK', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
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
    const client = new WsClient({ cursorStorage: storage });
    const applied = [];
    client.on('msg:message', (frame) => applied.push(frame.message.id));
    client.connect('access-token', 'participant-a');
    const socket = sockets[0];
    assert.match(socket.url, /[?&]cursors=1(?:&|$)/);
    socket.readyState = FakeSocket.OPEN;
    socket.emit('open');
    socket.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 7,
        delivery_ordinal: 7,
        message: { id: 'message-7', room_id: 'room-a' },
      }),
    });
    assert.deepEqual(applied, ['message-7']);
    assert.deepEqual(socket.frames, []);
    assert.equal(
      storage.values.size,
      0,
      'an interleaved live frame cannot advance durably before backfill completes',
    );
    socket.emit('message', {
      data: JSON.stringify({
        type: 'delivery_ready',
        rooms: [{ room_id: 'room-a', delivery_ordinal: 6 }],
      }),
    });
    client._flushDeliveryAcks();
    assert.deepEqual(socket.frames, [{
      type: 'delivery_ack',
      room_id: 'room-a',
      message_id: 'message-7',
      delivery_ordinal: 7,
      seq: 7,
    }]);

    // A stale redelivery neither rolls local state back nor creates another ACK.
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 6,
        delivery_ordinal: 6,
        message: { id: 'message-6', room_id: 'room-a' },
      }),
    });
    client._flushDeliveryAcks();
    assert.equal(socket.frames.length, 1);
    client.close();
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});

test('cursor mode acknowledges seq-less backfill after the ready barrier', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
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
    const client = new WsClient({ cursorStorage: storage });
    client.connect('access-token', 'participant-a');
    const socket = sockets[0];
    socket.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    for (const ordinal of [4, 5]) {
      socket.emit('message', {
        data: JSON.stringify({
          type: 'message',
          delivery_ordinal: ordinal,
          message: { id: `message-${ordinal}`, room_id: 'room-a' },
        }),
      });
    }
    socket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        delivery_ordinal: 8,
        message: { id: 'unlisted-message', room_id: 'room-b' },
      }),
    });
    assert.deepEqual(socket.frames, [], 'backfill cannot ACK before its barrier');
    socket.emit('message', {
      data: JSON.stringify({
        type: 'delivery_ready',
        rooms: [{ room_id: 'room-a', delivery_ordinal: 5 }],
      }),
    });
    client._flushDeliveryAcks();
    assert.deepEqual(socket.frames, [{
      type: 'delivery_ack',
      room_id: 'room-a',
      message_id: 'message-5',
      delivery_ordinal: 5,
      seq: 0,
    }]);
    assert.equal(storage.values.get('aero_delivery_cursors_v1:participant-a')
      ?.includes('room-b'), false, 'pre-ready messages outside the barrier are not persisted');
    client.close();
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});

test('a reloaded account restores only its own cursor and keeps legacy since fallback', () => {
  const previousWebSocket = globalThis.WebSocket;
  const previousLocation = globalThis.location;
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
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
  globalThis.location = { protocol: 'http:', host: 'example.test' };
  try {
    const storage = new MemoryStorage();
    const first = new WsClient({ cursorStorage: storage });
    first.connect('token-a', 'participant-a');
    sockets[0].emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    sockets[0].emit('message', {
      data: JSON.stringify({
        type: 'delivery_ready',
        rooms: [{ room_id: 'room-a', delivery_ordinal: 10 }],
      }),
    });
    sockets[0].emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 11,
        delivery_ordinal: 11,
        message: { id: 'message-11', room_id: 'room-a' },
      }),
    });
    first.close();

    const reloaded = new WsClient({ cursorStorage: storage });
    reloaded.connect('token-a', 'participant-a');
    const ownSocket = sockets[1];
    ownSocket.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    ownSocket.emit('message', {
      data: JSON.stringify({
        type: 'delivery_ready',
        rooms: [{ room_id: 'room-a', delivery_ordinal: 11 }],
      }),
    });
    assert.deepEqual(ownSocket.frames, [{
      type: 'delivery_ack',
      room_id: 'room-a',
      message_id: 'message-11',
      delivery_ordinal: 11,
      seq: 11,
    }]);

    const other = new WsClient({ cursorStorage: storage });
    other.connect('token-b', 'participant-b');
    const otherSocket = sockets[2];
    otherSocket.emit('message', {
      data: JSON.stringify({
        type: 'welcome',
        participant: 'participant-b',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    otherSocket.emit('message', {
      data: JSON.stringify({ type: 'delivery_ready', rooms: [] }),
    });
    assert.deepEqual(otherSocket.frames, []);

    // `since` remains additive for old servers while modern servers prefer
    // cursors=1. This protects a rolling upgrade/downgrade boundary.
    other._lastSeen = 'message-global';
    other._open();
    assert.match(sockets[3].url, /[?&]cursors=1(?:&|$)/);
    assert.match(sockets[3].url, /[?&]since=message-global(?:&|$)/);

    const unauthorized = new WsClient({ cursorStorage: storage });
    unauthorized.connect('token-a', 'participant-a');
    const unauthorizedSocket = sockets[4];
    unauthorizedSocket.emit('message', {
      data: JSON.stringify({
        type: 'welcome', participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    unauthorizedSocket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 12,
        delivery_ordinal: 12,
        message: { id: 'pre-barrier-unauthorized-message', room_id: 'room-a' },
      }),
    });
    unauthorizedSocket.emit('message', {
      data: JSON.stringify({ type: 'delivery_ready', rooms: [] }),
    });
    assert.deepEqual(unauthorizedSocket.frames, [], 'saved cursors outside the barrier are not restored');
    // An empty barrier closes the pre-ready window but authorizes nothing.
    assert.equal(unauthorized._deliveryReady, true);
    assert.equal(unauthorized._deliveryAuthorizedRooms.size, 0);
    assert.equal(unauthorized._preReadyDeliveryAcks.size, 0,
      'the buffered pre-barrier cursor is discarded, not merely un-ACKed');
    assert.equal(storage.values.get('aero_delivery_cursors_v1:participant-a') !== undefined, true,
      'the participant has a persisted cursor for the unauthorized room');
    let unauthorizedLedger = JSON.parse(
      storage.values.get('aero_delivery_cursors_v1:participant-a'),
    );
    assert.equal(unauthorizedLedger.rooms['room-a'].delivery_ordinal, 11,
      'an empty barrier cannot commit the buffered pre-barrier cursor');
    unauthorizedSocket.emit('message', {
      data: JSON.stringify({
        type: 'message',
        seq: 13,
        delivery_ordinal: 13,
        message: { id: 'later-unauthorized-room-message', room_id: 'room-a' },
      }),
    });
    unauthorized._flushDeliveryAcks();
    assert.deepEqual(unauthorizedSocket.frames, [], 'an empty barrier cannot restore or ACK that room');
    assert.equal(unauthorized._pendingDeliveryAcks.has('room-a'), false,
      'a later unauthorized-room frame queues no ACK');
    unauthorizedLedger = JSON.parse(
      storage.values.get('aero_delivery_cursors_v1:participant-a'),
    );
    assert.equal(unauthorizedLedger.rooms['room-a'].delivery_ordinal, 11,
      'a later message in the unauthorized room cannot advance the persisted cursor');

    const malformed = new WsClient({ cursorStorage: storage });
    malformed.connect('token-a', 'participant-a');
    const malformedSocket = sockets[5];
    malformedSocket.emit('message', {
      data: JSON.stringify({
        type: 'welcome', participant: 'participant-a',
        capabilities: ['delivery_cursor_v2'],
      }),
    });
    malformedSocket.emit('message', {
      data: JSON.stringify({ type: 'delivery_ready', rooms: {} }),
    });
    assert.deepEqual(malformedSocket.frames, [], 'a malformed barrier fails closed');
    reloaded.close();
    other.close();
    unauthorized.close();
    malformed.close();
  } finally {
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
});
