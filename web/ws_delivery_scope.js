// Authenticated login-session namespace. This frame does NOT authorize rooms.
import { retireDelivery } from './ws_delivery_retirement.js';
const CAPABILITY = 'delivery_session_cursor_v1';
const SESSION_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export function resetDeliveryScope(client) {
  client._deliveryScopeRequired = false;
  client._deliveryScopeReceived = false;
  client._deliveryWelcomeApplied = false;
  client._deliveryHandshakeFailed = false;
}

export function invalidateDeliveryScope(client) {
  client._deliveryHandshakeFailed = true;
  client._deliveryReady = false;
  client._deliveryAuthorizedRooms.clear();
  client._pendingDeliveryAcks.clear();
  client._preReadyDeliveryAcks.clear();
  client._pausedDeliveryAcks.clear();
  client._lastSeen = null;
  client._seqGate.reset();
}

// Unlike a malformed/authentication scope, an eligibility resync must preserve
// this login's durable ledger and seq/since. Only the original reconnect path
// may obtain another barrier; no late frame/callback on this socket can ACK.
export function requireDeliveryResync(client) {
  retireDelivery(client, 'delivery resync required');
}

function clearCandidates(client) {
  client._pendingDeliveryAcks.clear();
  client._preReadyDeliveryAcks.clear();
  client._pausedDeliveryAcks.clear();
  client._deliveryFailedRooms.clear();
  client._deliveryAuthorizedRooms.clear();
  client._deliveryPauseDepth = 0;
  client._lastSeen = null;
  client._seqGate.reset();
}

// Capabilities remain visible inside the existing Welcome application handlers.
// Namespace changes happen only after application acceptance of delivery_scope.
export function prepareDeliveryWelcome(client, msg) {
  if (msg?.type !== 'welcome') return;
  if (client._deliveryScopeReceived || (client._deliveryScopeRequired && client._deliveryWelcomeApplied)) {
    client._fenceFailedApplication({ type: 'delivery_scope' });
    return;
  }
  const participant = typeof msg.participant === 'string' ? msg.participant : null;
  if (participant && participant !== client._deliveryLedger.participantId) {
    clearCandidates(client);
    client._deliveryLedger.open(participant);
  }
  client.capabilities = new Set(Array.isArray(msg.capabilities) ? msg.capabilities.map(String) : []);
  client._deliveryCursorSupported = client.capabilities.has('delivery_cursor_v2');
  client._deliveryScopeRequired = client.capabilities.has(CAPABILITY);
  if (!client._deliveryScopeRequired && client._deliveryLedger.sessionId != null) {
    // An actual reconnect to a legacy server may use its legacy ledger, but
    // NEVER exports a session's pending cursor into that participant namespace.
    clearCandidates(client);
    client._deliveryLedger.open(participant);
  }
}

export function applyDeliveryScope(client, msg) {
  if (client._deliveryHandshakeFailed) return false;
  if (msg?.type === 'welcome') {
    client._deliveryWelcomeApplied = true;
    return true;
  }
  if (msg?.type !== 'delivery_scope') {
    if (client._deliveryScopeRequired && !client._deliveryScopeReceived) {
      client._fenceFailedApplication({ type: 'delivery_scope' });
      return false;
    }
    return true;
  }
  if (!client._deliveryWelcomeApplied || !client._deliveryScopeRequired
    || !client._deliveryCursorSupported || client._deliveryScopeReceived || client._deliveryReady
    || typeof msg.session_id !== 'string' || !SESSION_ID.test(msg.session_id)
    || !client._deliveryLedger.participantId) {
    client._fenceFailedApplication({ type: 'delivery_scope' });
    return false;
  }
  if (client._deliveryLedger.sessionId !== msg.session_id) clearCandidates(client);
  if (client.cursorScope !== 'cache') client._deliveryLedger.open(client._deliveryLedger.participantId, msg.session_id);
  client._deliveryScopeReceived = true;
  return true;
}
