import { request } from '../../core/api/http'
export const WEBHOOK_RESPONSE_BYTES = 1024 * 1024
export const WEBHOOK_EVENTS = ['message', 'edited', 'recalled', 'deleted', 'reaction', 'read', 'typing', 'notify', 'pin', 'membership', 'poll', 'canvas_op', 'message_seen', 'interaction', 'call'] as const
export type HookDirection = 'incoming' | 'outgoing'
export interface IncomingHook { id: string; room_id: string; bot_id: string; label: string | null; revoked: boolean; created_at: string }
export interface OutgoingHook { id: string; room_id: string; url: string; events: string[]; label: string | null; revoked: boolean; created_at: string }
export interface HookPage { room_id: string; workspace_id: string; incoming: IncomingHook[]; outgoing: OutgoingHook[] }
export interface CreatedHook { id: string; room_id: string; replayed: boolean; token?: string | null; url?: string | null; bot_id?: string; secret?: string | null }
export interface HookDelivery {
  id: string; webhook_id: string; event_id: string | null; status: 'pending' | 'delivered' | 'failed' | 'dead'; attempts: number
  last_status_code: number | null; last_error: string | null; next_attempt_at: string | null; created_at: string; updated_at: string; requeueable: boolean
}
export interface IncomingInput { label: string | null; bot_name: string }
export interface OutgoingInput { label: string | null; url: string; events: readonly string[] }
const budget = { maxResponseBytes: WEBHOOK_RESPONSE_BYTES }
export const webhookApi = {
  listRoomWebhooks(room: string, incomingBefore?: string, outgoingBefore?: string, signal?: AbortSignal): Promise<HookPage> {
    const query = new URLSearchParams({ limit: '50' })
    if (incomingBefore) query.set('incoming_before', incomingBefore)
    if (outgoingBefore) query.set('outgoing_before', outgoingBefore)
    return request('GET', `/api/rooms/${encodeURIComponent(room)}/webhooks?${query}`, { ...budget, signal })
  },
  createIncomingHook(room: string, body: IncomingInput & { client_create_id: string }, signal?: AbortSignal): Promise<CreatedHook> {
    return request('POST', `/api/rooms/${encodeURIComponent(room)}/webhooks/incoming`, { ...budget, body, signal })
  },
  createOutgoingHook(room: string, body: OutgoingInput & { client_create_id: string }, signal?: AbortSignal): Promise<CreatedHook> {
    return request('POST', `/api/rooms/${encodeURIComponent(room)}/webhooks/outgoing`, { ...budget, body, signal })
  },
  revokeHook(direction: HookDirection, id: string, signal?: AbortSignal): Promise<unknown> {
    return request('DELETE', `/api/webhooks/${direction}/${encodeURIComponent(id)}`, { signal })
  },
  listHookDeliveries(id: string, dead: boolean, before?: string, signal?: AbortSignal): Promise<{ deliveries?: HookDelivery[]; dead?: HookDelivery[] }> {
    const query = new URLSearchParams({ limit: '50' }); if (before) query.set('before', before)
    return request('GET', `/api/webhooks/${encodeURIComponent(id)}/deliveries${dead ? '/dead' : ''}?${query}`, { ...budget, signal })
  },
  requeueHookDelivery(id: string, key: string, signal?: AbortSignal): Promise<unknown> {
    return request('POST', `/api/webhook-deliveries/${encodeURIComponent(id)}/requeue?client_requeue_id=${encodeURIComponent(key)}`, { signal })
  },
}
