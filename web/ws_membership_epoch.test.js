import test from 'node:test';
import assert from 'node:assert/strict';
import { WsClient } from './ws.js';
import { beginBrowserClose } from './test-support/browser_close.js';

const SID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
function fixture(run) {
  const old = [globalThis.WebSocket, globalThis.location, console.error];
  const sockets = [];
  const values = new Map();
  let failStorage = false;
  const storage = { getItem: key => values.get(key) ?? null, setItem(key, value) { if (failStorage) throw new Error('quota'); values.set(key, value); } };
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url=url; this.readyState=1; this.handlers=new Map(); this.frames=[]; this.closes=[]; sockets.push(this); }
    addEventListener(event, callback) { this.handlers.set(event, callback); }
    emit(event, value = {}) { this.handlers.get(event)?.(value); }
    send(raw) { this.frames.push(JSON.parse(raw)); }
    close(code, reason) { beginBrowserClose(this, code); this.closes.push({ code, reason }); }
  }
  globalThis.WebSocket=Socket;
  globalThis.location={ protocol:'https:', host:'example.test' };
  console.error=() => {};
  const client = new WsClient({ cursorStorage:storage });
  client.connect('same-session-token', 'actor');
  const first = sockets[0]; first.emit('open');
  const frame = (socket, msg) => socket.emit('message', { data:JSON.stringify(msg) });
  const handshake = socket => {
    frame(socket, {type:'welcome', participant:'actor', capabilities:['delivery_cursor_v2','delivery_session_cursor_v1','delivery_room_ready_v1']});
    frame(socket, {type:'delivery_scope', session_id:SID});
  };
  const message = (socket, ordinal, seq = ordinal) => frame(socket, {type:'message', ...(seq ? {seq} : {}), delivery_ordinal:ordinal, message:{id:`m-${ordinal}`, room_id:'room'}});
  const ready = socket => frame(socket, {type:'delivery_ready', rooms:[{room_id:'room',delivery_ordinal:207}]});
  const resync = socket => frame(socket, {type:'error',code:'delivery_resync_required',msg:'eligibility changed'});
  const acks = socket => socket.frames.filter(item=>item.type === 'delivery_ack');
  const reconnect = () => {
    first.readyState=3; first.emit('close', {code:1012});
    assert.equal(client.retryConnection(), true);
    const next=sockets.at(-1); next.emit('open'); return next;
  };
  try { run({client, first, frame, handshake, message, ready, resync, acks, reconnect, values, failStorage:()=>{failStorage=true;}}); }
  finally {
    client.close();
    for (const [name, value] of [['WebSocket',old[0]], ['location',old[1]]]) {
      if (value === undefined) delete globalThis[name]; else globalThis[name]=value;
    }
    console.error=old[2];
  }
}

test('eligibility resync freezes ACKs before callbacks without erasing same-session ledger/seq/since', () => fixture(({client,first,handshake,message,ready,resync,acks,values}) => {
  handshake(first); ready(first); message(first,1); client._flushDeliveryAcks();
  message(first,2); // pending but not yet flushed when the control hint arrives
  const before = [...values];
  client.on('msg:error', () => { client._flushDeliveryAcks(); throw new Error('UI callback failed'); });
  resync(first);
  assert.equal(client._deliveryReady,false);
  assert.equal(client._deliveryHandshakeFailed,true);
  assert.equal(client._lastSeen,'m-2');
  assert.equal(client._seqGate.high('r:room'),2);
  assert.deepEqual([...values],before);
  assert.equal(first.closes[0]?.code,4002);
  assert.equal(first.readyState,2, 'client close must really enter CLOSING; incoming server1012 remains legal');
  message(first,207); ready(first); client._flushDeliveryAcks();
  assert.deepEqual(acks(first).map(item=>item.delivery_ordinal),[1]);
}));

test('original reconnect keeps scope and replays missing prefix before restoring ACK despite higher local floor', () => fixture(({client,first,handshake,message,ready,resync,acks,reconnect}) => {
  handshake(first); ready(first); message(first,207); client._flushDeliveryAcks();
  const release=client.pauseDeliveryAcks();
  message(first,208);
  resync(first);
  const next = reconnect();
  assert.match(next.url,/since=m-208/);
  handshake(next);
  for(let ordinal=2;ordinal<=207;ordinal++) message(next,ordinal,0);
  release(true); client._flushDeliveryAcks();
  assert.deepEqual(acks(next),[], 'old callback and high local ledger are not a new barrier');
  ready(next);
  assert.equal(client._deliveryLedger.sessionId,SID);
  assert.equal(acks(next).at(-1)?.delivery_ordinal,207);
  message(first,999); client._flushDeliveryAcks();
  assert.equal(client._deliveryLedger.entries()[0].delivery_ordinal,207,'late old-socket event is generation-fenced');
}));

test('resync reconnect with persistence failure cannot authenticate replay using old local high floor', () => fixture(({client,first,handshake,message,ready,resync,acks,reconnect,failStorage}) => {
  handshake(first); ready(first); message(first,207); client._flushDeliveryAcks();
  resync(first);
  const next=reconnect(); handshake(next); failStorage();
  message(next,208,0); ready(next); client._flushDeliveryAcks();
  assert.deepEqual(acks(next),[], 'failed persistence must fence even an existing higher ledger');
}));

test('resync reconnect still rejects missing authenticated scope before its recovery barrier', () => fixture(({client,first,handshake,message,ready,resync,acks,reconnect,frame}) => {
  handshake(first); ready(first); message(first,1); client._flushDeliveryAcks(); resync(first);
  const next=reconnect();
  frame(next,{type:'welcome',participant:'actor',capabilities:['delivery_cursor_v2','delivery_session_cursor_v1']});
  ready(next); message(next,207); client._flushDeliveryAcks();
  assert.deepEqual(acks(next),[]);
  assert.equal(client._deliveryHandshakeFailed,true);
}));
