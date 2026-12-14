// Volatile BODY-cache credentials, NOT device authentication or localStorage IDs.
// Credentials/registration intent exist only in this application owner's memory.
import { invalidateDeliveryScope } from './ws_delivery_scope.js';
import { retireDelivery } from './ws_delivery_retirement.js';
const CACHE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INITIALIZATION = 'latest50_or_own_floor_not_full_sync';
const sameOwner = (client, cache, generation) => client._deliveryCache === cache
  && !cache.lost && client._socketGeneration === generation;

export function newDeliveryCache(client) {
  client._deliveryCache = { operation: null, credential: null, id: null, session: null, lost: false, storageBlocked: false, storageRetrying: false };
  client.attempts = 0;
  resetCacheHandshake(client);
}
export function resetCacheHandshake(client) {
  client._cacheScopeReceived = false;
  client._cacheAcceptedReady = false;
}
function sendControl(client, frame) {
  if (!client.ws || client.ws.readyState !== 1) return false;
  try { client.ws.send(JSON.stringify(frame)); return true; } catch { return false; }
}
function reject(client, state = 'blocked') {
  // An explicit storage retry grants one connection attempt, not permission to
  // enter ordinary backoff when negotiation rejects it. Freeze before callbacks
  // or native async close, while retaining the rejection/quota classification.
  if (client._deliveryCache.storageRetrying) client.closedByUser = true;
  client._deliveryCache.storageBlocked = false;
  client._deliveryCache.storageRetrying = false;
  invalidateDeliveryScope(client);
  retireDelivery(client, 'cache negotiation failed', state);
  return false;
}
// Called before application callbacks: no premature page can reach the body cache.
export function prepareCacheFrame(client, msg) {
  if (client.cursorScope !== 'cache') return true;
  if (client._deliveryCache.lost || (client._deliveryCache.storageBlocked && !client._deliveryCache.storageRetrying)) return false;
  if (msg?.type === 'welcome') {
    if (!Array.isArray(msg.capabilities) || !['delivery_cursor_v2', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'].every((cap) => msg.capabilities.includes(cap))) return reject(client);
  } else if (!client._cacheScopeReceived && !['delivery_scope', 'delivery_cache_scope', 'error'].includes(msg?.type)) {
    return reject(client);
  }
  if (msg?.type === 'error' && msg.code === 'delivery_cache_limit') {
    client.closedByUser = true; // explicit quota failure; no silent churn/eviction
    return reject(client, 'limit');
  }
  if (msg?.type === 'error' && msg.code === 'delivery_cache_rejected') return reject(client);
  return true;
}
export function applyCacheScope(client, msg) {
  if (client.cursorScope !== 'cache') return true;
  if (client._deliveryHandshakeFailed) return false;
  const cache = client._deliveryCache;
  if (msg?.type === 'delivery_scope') {
    if (cache.session && cache.session !== msg.session_id) {
      // A genuinely different authenticated login cannot resume old cache scope.
      client.invalidateDeliveryCache(); return false;
    }
    cache.session = msg.session_id;
    if (!cache.credential) {
      try {
        const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
        cache.credential = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
        cache.operation = crypto.randomUUID();
      } catch { return reject(client); }
    }
    const frame = cache.id
      ? { type: 'delivery_cache_resume', cache_id: cache.id, credential: cache.credential }
      : { type: 'delivery_cache_register', operation_id: cache.operation, credential: cache.credential };
    if (!sendControl(client, frame)) return reject(client);
    client._emit('cache_state', cache.id ? 'resuming' : 'initializing');
  } else if (msg?.type === 'delivery_cache_scope') {
    if (!client._deliveryScopeReceived || client._cacheScopeReceived || client._deliveryReady
      || msg.session_id !== cache.session || !CACHE_ID.test(msg.cache_id)
      || msg.initialization !== INITIALIZATION || (cache.id && cache.id !== msg.cache_id)) return reject(client);
    cache.id = msg.cache_id;
    // Disk ledgers do not prove bodies. Keep only this owner's already applied
    // in-memory ledger on same-cache reconnect; never import disk on a new page.
    client._deliveryLedger.openCache(client._deliveryLedger.participantId, cache.session, cache.id);
    client._cacheScopeReceived = true;
    if (!sendControl(client, { type: 'delivery_cache_accept', cache_id: cache.id })) return reject(client);
  }
  return true;
}
export function acceptCacheReady(client, msg) {
  if (client.cursorScope !== 'cache' || msg?.type !== 'delivery_ready' || !client._cacheScopeReceived
    || client._deliveryHandshakeFailed || !client._deliveryReady || client._deliveryFailedRooms.size) return;
  const cache = client._deliveryCache; const generation = client._socketGeneration;
  const accepting = () => sameOwner(client, cache, generation)
    && !client._deliveryHandshakeFailed && client._cacheAcceptedReady;
  cache.storageBlocked = false;
  cache.storageRetrying = false;
  client._cacheAcceptedReady = true;
  client._flushDeliveryAcks();
  if (!accepting()) return;
  client.attempts = 0;
  client._emit('cache_state', 'ready');
  if (!accepting()) return;
  client._emit('status', 'up');
  if (!accepting()) return;
  // This is the ONLY resume signal for the original reliable outbound queue.
  client._emit('accepted_ready');
}

// Storage failure is NOT body loss or a negotiation/quota rejection. Retire
// this socket without discarding the last successful ledger, secret, operation,
// verified session, seq/since, bodies or original reliable-send UUIDs.
export function blockDeliveryCacheStorage(client) {
  const cache = client._deliveryCache;
  if (client.cursorScope !== 'cache' || cache.lost
    || (cache.storageBlocked && !cache.storageRetrying)) return;
  cache.storageBlocked = true;
  cache.storageRetrying = false;
  client._cacheAcceptedReady = false;
  client.closedByUser = true; // no automatic reconnect loop during storage faults
  const generation = ++client._socketGeneration; // fence old frames, ACK timers and pause/refresh callbacks FIRST
  client._openingGeneration = null;
  if (client._reconnectTimer) { clearTimeout(client._reconnectTimer); client._reconnectTimer = null; }
  if (client._deliveryAckTimer) { clearTimeout(client._deliveryAckTimer); client._deliveryAckTimer = null; }
  client._stopPing();
  client._deliveryHandshakeFailed = true;
  client._deliveryReady = false;
  client._deliveryAuthorizedRooms.clear();
  client._pendingDeliveryAcks.clear();
  client._preReadyDeliveryAcks.clear();
  client._pausedDeliveryAcks.clear();
  client._deliveryPauseDepth = 0;
  // Keep the retired socket reference until CLOSED: close() is asynchronous,
  // and explicit retries must not overlap OPEN/CONNECTING/CLOSING sockets.
  // Browser close() accepts only 1000 or application codes 3000..4999.
  try { client.ws?.close(4001, 'cache ledger storage unavailable'); } catch { /* retry remains fail-closed */ }
  client._emit('close', { code: 4001 });
  if (!sameOwner(client, cache, generation)) return;
  client._emit('status', 'storage_blocked');
  if (!sameOwner(client, cache, generation)) return;
  client._emit('cache_state', 'storage_blocked');
}
export function retryDeliveryCacheStorage(client) {
  const cache = client._deliveryCache;
  if (client.cursorScope !== 'cache' || cache.lost || !cache.storageBlocked || cache.storageRetrying
    || !client.token || client._openingGeneration !== null
    || (client.ws && client.ws.readyState !== 3)) return false;
  const generation = client._socketGeneration;
  cache.storageRetrying = true;
  client.closedByUser = false;
  client._emit('cache_state', 'resuming');
  if (!sameOwner(client, cache, generation)) return false;
  // One attempt through the ORIGINAL shared refresh/open path. Until accepted
  // ready, failures return to storage_blocked rather than scheduling a loop.
  void client._openWithFreshAccessToken(generation);
  return true;
}

export function loseDeliveryCache(client) {
  if (client.cursorScope !== 'cache' || client._deliveryCache.lost) return;
  // Fence before discarding ANY body/ACK candidate or closing asynchronous I/O.
  client._socketGeneration += 1;
  client._openingGeneration = null;
  client.closedByUser = true;
  if (client._reconnectTimer) { clearTimeout(client._reconnectTimer); client._reconnectTimer = null; }
  if (client._deliveryAckTimer) { clearTimeout(client._deliveryAckTimer); client._deliveryAckTimer = null; }
  client._stopPing();
  invalidateDeliveryScope(client);
  const ws = client.ws; client.ws = null;
  client._deliveryCache = { lost: true, credential: null, operation: null, id: null, session: null };
  resetCacheHandshake(client);
  client._deliveryLedger.open(null);
  try { ws?.close(1000, 'application cache discarded'); } catch { /* already closed */ }
  client._emit('close', { code: 1000 });
  client._emit('status', 'wait');
  client._emit('cache_state', 'lost');
}
export function initializeDeliveryCache(client) {
  if (client.cursorScope !== 'cache' || !client._deliveryCache.lost || !client.token) return false;
  newDeliveryCache(client);
  client._emit('cache_state', 'initializing');
  client.closedByUser = false;
  void client._openWithFreshAccessToken(client._socketGeneration);
  return true;
}
