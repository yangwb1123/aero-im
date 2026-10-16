// Retire the ORIGINAL socket, never replace it or synthesize its close event.
// Client WebSocket.close accepts 1000 or 3000..4999, NOT server codes 1011/1012.
export function retireDelivery(client, reason, cacheState = 'resuming') {
  const ws = client.ws;
  const generation = client._socketGeneration;
  const current = () => client.ws === ws && client._socketGeneration === generation;
  const retiring = ws && client._retiringDeliverySocket === ws;
  client._deliveryHandshakeFailed = true;
  client._cacheAcceptedReady = false;
  client._deliveryReady = false;
  client._deliveryAuthorizedRooms.clear();
  client._pendingDeliveryAcks.clear();
  client._preReadyDeliveryAcks.clear();
  client._pausedDeliveryAcks.clear();
  client._deliveryPauseDepth = 0;
  if (client._deliveryAckTimer) { clearTimeout(client._deliveryAckTimer); client._deliveryAckTimer = null; }
  client._stopPing();
  if (retiring) return;
  client._retiringDeliverySocket = ws;
  // Freeze BEFORE any callback or native asynchronous close. Keep generation
  // unchanged so this socket's genuine close handler still owns cleanup/retry.
  client._emit('status', 'down');
  if (!current()) return;
  if (client.cursorScope === 'cache') client._emit('cache_state', cacheState);
  if (!current()) return;
  if (ws && ws.readyState < 2) {
    try { ws.close(4002, reason); } catch { /* still frozen/nonconnected; never pretend CLOSED */ }
  }
}

/** Pause the original ACK path during application catch-up. Old releases must
 * not revive a retired socket, even while native close is still CLOSING. */
export function pauseDeliveryAcks(client) {
  const generation = client._socketGeneration;
  const ws = client.ws;
  if (client._deliveryHandshakeFailed || !ws || ws.readyState !== 1) return () => {};
  client._deliveryPauseDepth += 1;
  let finished = false;
  return (success) => {
    if (finished || generation !== client._socketGeneration || client.ws !== ws
      || ws.readyState !== 1 || client._deliveryHandshakeFailed) return;
    finished = true;
    if (!success) {
      retireDelivery(client, 'delivery catch-up failed');
      return;
    }
    client._deliveryPauseDepth = Math.max(0, client._deliveryPauseDepth - 1);
    if (client._deliveryPauseDepth > 0) return;
    const pending = Array.from(client._pausedDeliveryAcks.values());
    client._pausedDeliveryAcks.clear();
    for (const cursor of pending) {
      if (generation !== client._socketGeneration || client._deliveryHandshakeFailed) return;
      client._commitDeliveryCursor(cursor.room_id, cursor.message_id, cursor.delivery_ordinal, cursor.seq);
    }
    client._flushDeliveryAcks();
  };
}
