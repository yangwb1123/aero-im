// Delivery barriers and application-before-persistence-before-ACK ordering.
import { blockDeliveryCacheStorage } from './ws_delivery_cache.js';

const MAX_BUFFERED_ROOMS = 512;

// The delivery barrier is also the server-authorized room set for restoring
// client cursors. Any malformed shape fails closed rather than widening scope.
function deliveryBarrierRooms(rooms) {
  if (!Array.isArray(rooms)) return null;
  const authorized = new Set();
  for (const room of rooms) {
    if (!room || typeof room !== 'object' || Array.isArray(room)
      || typeof room.room_id !== 'string' || !room.room_id || room.room_id.length > 128
      || !Number.isSafeInteger(room.delivery_ordinal) || room.delivery_ordinal < 0) {
      return null;
    }
    authorized.add(room.room_id);
  }
  return authorized;
}

export function applyDeliveryBarrier(client, msg) {
  if (client._deliveryHandshakeFailed || (client._deliveryScopeRequired && !client._deliveryScopeReceived)) return;
  if (msg?.type === 'delivery_ready' && client._deliveryCursorSupported) {
    // The barrier authorizes cursor restoration only after every application
    // handler accepts it. A failed handler must not persist or ACK any cursor.
    const rooms = deliveryBarrierRooms(msg.rooms);
    client._deliveryAuthorizedRooms = rooms || new Set();
    client._deliveryReady = rooms != null;
    if (!rooms) return;
    for (const cursor of client._preReadyDeliveryAcks.values()) {
      if (!client._deliveryAuthorizedRooms.has(cursor.room_id)) continue;
      client._commitDeliveryCursor(
        cursor.room_id,
        cursor.message_id,
        cursor.delivery_ordinal,
        cursor.seq,
      );
      if (client._deliveryHandshakeFailed) return;
    }
    client._preReadyDeliveryAcks.clear();
    client._restoreDeliveryAcks();
    client._flushDeliveryAcks();
  } else if (msg?.type === 'delivery_room_ready' && client._deliveryCursorSupported
    && client.supports('delivery_room_ready_v1') && client._deliveryReady) {
    // A scoped barrier is additive authority from the authenticated server,
    // never permission inferred from a UI selection, Presence or live message.
    const rooms = deliveryBarrierRooms([msg]);
    if (!rooms || client._deliveryFailedRooms.has(msg.room_id)) return;
    client._deliveryAuthorizedRooms.add(msg.room_id);
    const cursor = client._preReadyDeliveryAcks.get(msg.room_id);
    if (cursor) client._commitDeliveryCursor(cursor.room_id, cursor.message_id, cursor.delivery_ordinal, cursor.seq);
    if (client._deliveryHandshakeFailed) return;
    client._preReadyDeliveryAcks.delete(msg.room_id);
    restoreDeliveryAcks(client, msg.room_id);
    client._flushDeliveryAcks();
  }
}

export function restoreDeliveryAcks(client, roomFilter = null) {
  if (client._deliveryHandshakeFailed) return;
  // A same-owner reconnect may have no new page to write. Even then, a
  // previous in-memory high floor cannot bypass an actual persistence failure.
  if (client.cursorScope === 'cache' && !client._deliveryLedger.checkpointCache()) {
    for (const cursor of client._deliveryLedger.entries()) client._deliveryFailedRooms.add(cursor.room_id);
    client._pendingDeliveryAcks.clear();
    blockDeliveryCacheStorage(client);
    return;
  }
  for (const cursor of client._deliveryLedger.entries()) {
    if ((roomFilter != null && cursor.room_id !== roomFilter)
      || !client._deliveryAuthorizedRooms.has(cursor.room_id)
      || client._deliveryFailedRooms.has(cursor.room_id)) continue;
    const current = client._pendingDeliveryAcks.get(cursor.room_id);
    if (!current || cursor.delivery_ordinal > current.delivery_ordinal
      || (cursor.delivery_ordinal === current.delivery_ordinal
        && cursor.seq > current.seq)) {
      client._pendingDeliveryAcks.set(cursor.room_id, cursor);
    }
  }
}

export function queueDeliveryAck(client, msg, applied) {
  if (!applied || client._deliveryHandshakeFailed
    || (client._deliveryScopeRequired && !client._deliveryScopeReceived)) return;
  if (msg?.type !== 'message') return;
  const roomId = msg.room_id || msg.message?.room_id;
  const messageId = msg.message?.id;
  const deliveryOrdinal = msg.delivery_ordinal;
  // Backfill messages are database rows and therefore have no NATS seq. ACK
  // them with the explicit zero sentinel so a second reconnect does not replay
  // the same offline batch forever. A present seq must still be a valid
  // positive bus position.
  if (msg.seq != null && (!Number.isSafeInteger(msg.seq) || msg.seq <= 0)) return;
  const seq = msg.seq == null ? 0 : msg.seq;
  if (typeof roomId !== 'string' || !roomId || roomId.length > 128
    || typeof messageId !== 'string' || !messageId || messageId.length > 128
    || !Number.isSafeInteger(deliveryOrdinal) || deliveryOrdinal <= 0) return;
  if (client._deliveryFailedRooms.has(roomId)) return;
  const unregistered = client._deliveryReady && !client._deliveryAuthorizedRooms.has(roomId);
  if (unregistered && !client.supports('delivery_room_ready_v1')) return;
  if (!client._deliveryReady || unregistered) {
    // Keep only one applied high-water candidate per room, never durable/ACKed
    // until its own full replay barrier. Unknown live rooms gain no authority.
    const current = client._preReadyDeliveryAcks.get(roomId);
    if (!current && client._preReadyDeliveryAcks.size >= MAX_BUFFERED_ROOMS) return;
    if (!current || deliveryOrdinal > current.delivery_ordinal
      || (deliveryOrdinal === current.delivery_ordinal && seq > current.seq)) {
      client._preReadyDeliveryAcks.set(roomId, {
        room_id: roomId,
        message_id: deliveryOrdinal >= (current?.delivery_ordinal ?? 0)
          ? messageId : current.message_id,
        delivery_ordinal: Math.max(current?.delivery_ordinal ?? 0, deliveryOrdinal),
        seq: current ? Math.max(current.seq, seq) : seq,
      });
    }
    return;
  }
  client._commitDeliveryCursor(roomId, messageId, deliveryOrdinal, seq);
}
