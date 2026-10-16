// Explicit modern gateway fixture for tests of the CURRENT cache-opt-in entry.
// Protocol rejection/partial-application cases live in ws_delivery_cache tests.
export const fixtureSession = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
export const fixtureCache = '99999999-9999-4999-8999-999999999999'
export function cacheHandshake(socket: { message: (frame: Record<string, unknown>) => void }, participant: string, rooms = ['room-a', 'room-b']): void {
  socket.message({ type: 'welcome', participant, capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_room_ready_v1', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'] })
  socket.message({ type: 'delivery_scope', session_id: fixtureSession })
  socket.message({ type: 'delivery_cache_scope', session_id: fixtureSession, cache_id: fixtureCache, initialization: 'latest50_or_own_floor_not_full_sync' })
  socket.message({ type: 'delivery_ready', rooms: rooms.map((room_id) => ({ room_id, delivery_ordinal: 0 })) })
}
