import test from 'node:test';
import assert from 'node:assert/strict';
import { WsClient } from './ws.js';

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
    close(code, reason) { this.closes.push({ code, reason }); }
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

const welcome = () => JSON.stringify({
  type: 'welcome', participant: 'participant-a', capabilities: ['delivery_cursor_v2'],
});

function barrier(rooms) {
  return JSON.stringify({ type: 'delivery_ready', rooms });
}

function messageFrame(seq, ordinal, id, roomId = 'room-a') {
  return JSON.stringify({ type: 'message', seq, delivery_ordinal: ordinal, message: { id, room_id: roomId } });
}

function authorizedClient(storage, sockets) {
  const client = new WsClient({ cursorStorage: storage });
  client.connect('token-a', 'participant-a');
  const socket = sockets[0];
  socket.emit('message', { data: welcome() });
  socket.emit('message', { data: barrier([{ room_id: 'room-a', delivery_ordinal: 0 }]) });
  return { client, socket };
}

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
    // A barrier frame carries no room identity, so the fence is the 1011 close
    // below: the post-barrier frame stays buffered instead of being committed.
    assert.ok(client._preReadyDeliveryAcks.has('room-a'));
    assert.equal(storage.values.get(key), persisted, 'failed barrier cannot change the durable ledger');
    assert.deepEqual(socket.closes, [{ code: 1011, reason: 'message application failed' }]);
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
