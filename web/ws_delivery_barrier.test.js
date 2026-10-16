import test from 'node:test';
import assert from 'node:assert/strict';
import { WsClient } from './ws.js';
import { beginBrowserClose } from './test-support/browser_close.js';

class MemoryStorage {
  constructor() { this.values = new Map(); }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, String(value)); }
}

/**
 * Drive the production client against a scripted socket. Handler exceptions are
 * expected in the fencing cases, so console output is silenced here.
 */
function withSockets(run) {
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
    run(sockets);
  } finally {
    console.error = previousConsoleError;
    if (previousWebSocket === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = previousWebSocket;
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
  }
}

const welcome = (dynamic = false) => JSON.stringify({
  type: 'welcome', participant: 'participant-a',
  capabilities: ['delivery_cursor_v2', ...(dynamic ? ['delivery_room_ready_v1'] : [])],
});

function barrier(rooms) {
  return JSON.stringify({ type: 'delivery_ready', rooms });
}

function messageFrame(seq, ordinal, id, roomId = 'room-a') {
  return JSON.stringify({ type: 'message', seq, delivery_ordinal: ordinal, message: { id, room_id: roomId } });
}

function authorizedClient(storage, sockets, dynamic = false) {
  const client = new WsClient({ cursorStorage: storage });
  client.connect('token-a', 'participant-a');
  const socket = sockets.at(-1);
  socket.emit('message', { data: welcome(dynamic) });
  socket.emit('message', { data: barrier([{ room_id: 'room-a', delivery_ordinal: 0 }]) });
  return { client, socket };
}

function scopedBarrier(roomId = 'room-b', ordinal = 2) {
  return JSON.stringify({ type: 'delivery_room_ready', room_id: roomId, delivery_ordinal: ordinal });
}

test('a dynamically joined room waits for its own barrier without resetting established cursors or seqs', () => {
  withSockets((sockets) => {
    const storage = new MemoryStorage();
    const { client, socket } = authorizedClient(storage, sockets, true);
    socket.emit('message', { data: messageFrame(1, 1, 'a-1') });
    client._flushDeliveryAcks();
    client.joinRoom('room-b');
    socket.emit('message', { data: messageFrame(10, 2, 'b-2', 'room-b') });
    socket.emit('message', { data: messageFrame(null, 1, 'b-1', 'room-b') });
    socket.emit('message', { data: messageFrame(2, 2, 'a-2') });
    client._flushDeliveryAcks();
    assert.equal(client._deliveryLedger.rooms.has('room-b'), false, 'no premature durable B cursor');
    assert.equal(socket.frames.some((frame) => frame.type === 'delivery_ack' && frame.room_id === 'room-b'), false);
    const aCursor = { ...client._deliveryLedger.rooms.get('room-a') };
    socket.emit('message', { data: scopedBarrier() });
    assert.deepEqual(client._deliveryLedger.rooms.get('room-a'), aCursor);
    assert.equal(client._deliveryLedger.rooms.get('room-b')?.delivery_ordinal, 2);
    assert.equal(client._seqGate.high('r:room-b'), 10);
    assert.ok(socket.frames.some((frame) => frame.type === 'delivery_ack' && frame.room_id === 'room-b' && frame.message_id === 'b-2'));
    assert.equal(client._deliveryAuthorizedRooms.has('room-a'), true);
    assert.equal(client._deliveryAuthorizedRooms.has('room-b'), true);
    assert.equal(sockets.length, 1, 'no reconnect is needed to enroll the room');
    client.close();
  });
});

test('an empty dynamic room can acknowledge its first later live message', () => {
  withSockets((sockets) => {
    const { client, socket } = authorizedClient(new MemoryStorage(), sockets, true);
    socket.emit('message', { data: scopedBarrier('room-b', 0) });
    assert.equal(client._deliveryLedger.rooms.has('room-b'), false);
    socket.emit('message', { data: messageFrame(1, 1, 'b-1', 'room-b') });
    client._flushDeliveryAcks();
    assert.ok(socket.frames.some((frame) => frame.type === 'delivery_ack' && frame.room_id === 'room-b'));
    client.close();
  });
});

test('a scoped barrier requires a completed initial barrier and the explicit capability', () => {
  withSockets((sockets) => {
    const client = new WsClient({ cursorStorage: new MemoryStorage() });
    client.connect('token-a', 'participant-a');
    const socket = sockets[0];
    socket.emit('message', { data: welcome(true) });
    socket.emit('message', { data: scopedBarrier() });
    assert.equal(client._deliveryReady, false);
    assert.equal(client._deliveryAuthorizedRooms.size, 0);
    client.close();
    const legacy = authorizedClient(new MemoryStorage(), sockets);
    legacy.socket.emit('message', { data: scopedBarrier() });
    legacy.socket.emit('message', { data: messageFrame(1, 1, 'b-1', 'room-b') });
    legacy.client._flushDeliveryAcks();
    assert.equal(legacy.client._deliveryAuthorizedRooms.has('room-b'), false);
    assert.equal(legacy.client._deliveryLedger.rooms.has('room-b'), false);
    legacy.client.close();
  });
});

test('malformed scoped barriers cannot widen the authorized room set', () => {
  withSockets((sockets) => {
    const { client, socket } = authorizedClient(new MemoryStorage(), sockets, true);
    for (const [room, ordinal] of [[null, 1], ['', 1], ['x'.repeat(129), 1], ['room-b', -1], ['room-b', 1.5], ['room-b', '1']]) {
      socket.emit('message', { data: scopedBarrier(room, ordinal) });
    }
    assert.deepEqual([...client._deliveryAuthorizedRooms], ['room-a']);
    client.close();
  });
});

test('a malformed global barrier cannot enable later scoped cursor restoration', () => {
  withSockets((sockets) => {
    const { client, socket } = authorizedClient(new MemoryStorage(), sockets, true);
    socket.emit('message', { data: JSON.stringify({ type: 'delivery_ready', rooms: {} }) });
    socket.emit('message', { data: messageFrame(1, 1, 'b-1', 'room-b') });
    socket.emit('message', { data: scopedBarrier() });
    client._flushDeliveryAcks();
    assert.equal(client._deliveryReady, false);
    assert.equal(client._deliveryAuthorizedRooms.size, 0);
    assert.equal(client._deliveryLedger.rooms.has('room-b'), false);
    assert.deepEqual(socket.frames, []);
    client.close();
  });
});

test('failed scoped barrier application leaves its cursor unchanged and fences the connection', () => {
  withSockets((sockets) => {
    const { client, socket } = authorizedClient(new MemoryStorage(), sockets, true);
    client.on('msg:delivery_room_ready', () => { throw new Error('cannot apply scoped barrier'); });
    socket.emit('message', { data: messageFrame(1, 1, 'b-1', 'room-b') });
    socket.emit('message', { data: scopedBarrier() });
    client._flushDeliveryAcks();
    assert.equal(client._deliveryLedger.rooms.has('room-b'), false);
    assert.equal(client._deliveryAuthorizedRooms.has('room-b'), false);
    assert.equal(client._deliveryFailedRooms.has('room-b'), true);
    assert.deepEqual(socket.closes, [{ code: 4002, reason: 'message application failed' }]);
    assert.equal(socket.readyState, 2, 'actual asynchronous browser close');
    client.close();
  });
});

test('scoped cursor enrollment still persists before ACK and fails closed on storage errors', () => {
  withSockets((sockets) => {
    const storage = new MemoryStorage();
    const { client, socket } = authorizedClient(storage, sockets, true);
    socket.emit('message', { data: messageFrame(1, 1, 'a-1') });
    client._flushDeliveryAcks();
    const oldValue = storage.getItem('aero_delivery_cursors_v1:participant-a');
    storage.setItem = () => { throw new Error('quota'); };
    socket.emit('message', { data: messageFrame(1, 1, 'b-1', 'room-b') });
    socket.emit('message', { data: scopedBarrier() });
    client._flushDeliveryAcks();
    assert.equal(storage.getItem('aero_delivery_cursors_v1:participant-a'), oldValue);
    assert.equal(client._deliveryLedger.rooms.has('room-b'), false);
    assert.equal(socket.frames.some((frame) => frame.type === 'delivery_ack' && frame.room_id === 'room-b'), false);
    client.close();
  });
});

test('unregistered room buffering is bounded and never authorizes unsolicited live rooms', () => {
  withSockets((sockets) => {
    const { client, socket } = authorizedClient(new MemoryStorage(), sockets, true);
    for (let i = 0; i < 600; i += 1) socket.emit('message', { data: messageFrame(null, 1, 'message', `unregistered-${i}`) });
    assert.ok(client._preReadyDeliveryAcks.size <= 512);
    assert.deepEqual([...client._deliveryAuthorizedRooms], ['room-a']);
    assert.equal(client._deliveryLedger.rooms.size, 0);
    client.close();
  });
});

test('a failed delivery_ready handler cannot restore or acknowledge persisted cursors', () => {
  withSockets((sockets) => {
    const storage = new MemoryStorage();
    const key = 'aero_delivery_cursors_v1:participant-a';
    const seed = new WsClient({ cursorStorage: storage });
    seed.connect('token-a', 'participant-a');
    sockets[0].emit('message', { data: welcome() });
    sockets[0].emit('message', { data: barrier([{ room_id: 'room-a', delivery_ordinal: 0 }]) });
    sockets[0].emit('message', { data: messageFrame(1, 1, 'message-1') });
    seed._flushDeliveryAcks();
    const persisted = storage.values.get(key);
    assert.ok(persisted, 'seed a durable cursor for the next connection');
    seed.close();

    const client = new WsClient({ cursorStorage: storage });
    client.on('msg:delivery_ready', () => { throw new Error('barrier application failed'); });
    client.connect('token-a', 'participant-a');
    const socket = sockets[1];
    socket.emit('message', { data: welcome() });
    socket.emit('message', { data: barrier([{ room_id: 'room-a', delivery_ordinal: 1 }]) });

    // A live frame arriving after the fenced barrier must neither be applied to
    // the ledger nor ACKed: the connection is closed so the server replays it.
    socket.emit('message', { data: messageFrame(2, 2, 'message-2') });
    client._flushDeliveryAcks();

    assert.deepEqual(socket.frames, [], 'failed barrier application must not ACK restored cursors');
    assert.equal(client._deliveryReady, false);
    assert.equal(client._deliveryAuthorizedRooms.size, 0);
    assert.equal(client._pendingDeliveryAcks.has('room-a'), false,
      'a fenced connection queues no ACK');
    // A roomless failure freezes the WHOLE socket before asynchronous close:
    // even a late room frame cannot create another prefix candidate.
    assert.equal(client._preReadyDeliveryAcks.size, 0);
    assert.equal(storage.values.get(key), persisted, 'failed barrier cannot change the durable ledger');
    assert.deepEqual(socket.closes, [{ code: 4002, reason: 'message application failed' }]);
    assert.equal(socket.readyState, 2, 'actual asynchronous browser close');
    client.close();
  });
});

test('a duplicate seq is dropped, not fenced as a failed application', () => {
  withSockets((sockets) => {
    const storage = new MemoryStorage();
    const key = 'aero_delivery_cursors_v1:participant-a';
    const { client, socket } = authorizedClient(storage, sockets);

    socket.emit('message', { data: messageFrame(1, 1, 'message-1') });
    client._flushDeliveryAcks();
    const acked = JSON.parse(JSON.stringify(socket.frames));
    const ledger = storage.values.get(key);
    assert.deepEqual(acked, [{
      type: 'delivery_ack', room_id: 'room-a', message_id: 'message-1', delivery_ordinal: 1, seq: 1,
    }]);

    // NATS at-least-once redelivery of an already-applied seq.
    socket.emit('message', { data: messageFrame(1, 1, 'message-1') });
    client._flushDeliveryAcks();

    assert.deepEqual(socket.closes, [], 'a duplicate never closes the connection');
    assert.equal(client._deliveryFailedRooms.size, 0, 'a duplicate is not a failed apply');
    assert.equal(storage.values.get(key), ledger, 'the durable ledger is unchanged');

    // The connection is not poisoned: the next new frame still applies and ACKs.
    socket.emit('message', { data: messageFrame(2, 2, 'message-2') });
    client._flushDeliveryAcks();
    assert.deepEqual(socket.frames, [acked[0], {
      type: 'delivery_ack', room_id: 'room-a', message_id: 'message-2', delivery_ordinal: 2, seq: 2,
    }]);
    assert.equal(
      JSON.parse(storage.values.get(key)).rooms['room-a'].delivery_ordinal,
      2,
      'the duplicate did not stall the cursor',
    );
    client.close();
  });
});

test('an unparseable frame is reported, not fenced as a failed application', () => {
  withSockets((sockets) => {
    const storage = new MemoryStorage();
    const key = 'aero_delivery_cursors_v1:participant-a';
    const { client, socket } = authorizedClient(storage, sockets);
    const errors = [];
    client.on('error', (event) => errors.push(event));

    socket.emit('message', { data: '{"type":"message",' });
    client._flushDeliveryAcks();

    assert.deepEqual(errors, [{ code: 'PARSE', msg: 'invalid frame' }]);
    assert.deepEqual(socket.closes, [], 'a parse failure never closes the connection');
    assert.equal(client._deliveryFailedRooms.size, 0, 'a parse failure is not a failed apply');
    assert.equal(storage.values.get(key), undefined, 'no cursor is written');

    // The connection stays usable: the next valid frame applies and ACKs.
    socket.emit('message', { data: messageFrame(1, 1, 'message-1') });
    client._flushDeliveryAcks();
    assert.deepEqual(socket.frames, [{
      type: 'delivery_ack', room_id: 'room-a', message_id: 'message-1', delivery_ordinal: 1, seq: 1,
    }]);
    assert.equal(JSON.parse(storage.values.get(key)).rooms['room-a'].message_id, 'message-1');
    client.close();
  });
});
