import { request } from '../../core/api/http'

export const JOIN_QUEUE_RESPONSE_BYTES = 64 * 1024
export type JoinDecision = 'approved' | 'denied'
export interface ChannelJoinRequest {
  id: string; room_id: string; requester_id: string; status: 'pending' | JoinDecision
  created_at: string; decided_at: string | null; decided_by: string | null
}
export interface JoinRequestPage {
  room_id: string; workspace_id: string; requests: ChannelJoinRequest[]; next_cursor: string | null
}

export const AUDIT_RESPONSE_BYTES = 2 * 1024 * 1024
export interface AuditEvent {
  id: string; workspace_id: string; actor_id: string | null; action: string
  target: string | null; detail: unknown; created_at: string
}
export interface AuditFilters { action?: string; actor?: string; target?: string; after?: string; until?: string }
function query(filters: Readonly<AuditFilters>, before?: string): string {
  const params = new URLSearchParams({ limit: '50' })
  for (const key of ['action', 'actor', 'target', 'after', 'until'] as const) if (filters[key] !== undefined) params.set(key, filters[key]!)
  if (before) params.set('before', before)
  return params.toString()
}
export const governanceApi = {
  listJoinRequests(room: string, before?: string, signal?: AbortSignal): Promise<unknown> {
    const params = new URLSearchParams({ limit: '50' }); if (before) params.set('before', before)
    return request('GET', `/api/rooms/${encodeURIComponent(room)}/join-requests?${params}`, { signal, maxResponseBytes: JOIN_QUEUE_RESPONSE_BYTES })
  },
  getJoinRequest(room: string, id: string, signal?: AbortSignal): Promise<unknown> {
    return request('GET', `/api/rooms/${encodeURIComponent(room)}/join-requests/${encodeURIComponent(id)}`, { signal, maxResponseBytes: 8192 })
  },
  decideJoinRequest(room: string, id: string, decision: JoinDecision, signal?: AbortSignal): Promise<unknown> {
    return request('POST', `/api/join-requests/${encodeURIComponent(id)}/${decision === 'approved' ? 'approve' : 'deny'}`, {
      body: { room_id: room }, signal, maxResponseBytes: 8192,
    })
  },
  listAudit(workspace: string, filters: Readonly<AuditFilters>, before?: string, signal?: AbortSignal): Promise<AuditEvent[]> {
    return request('GET', `/api/workspaces/${encodeURIComponent(workspace)}/audit?${query(filters, before)}`, { signal, maxResponseBytes: AUDIT_RESPONSE_BYTES })
  },
  exportAudit(workspace: string, filters: Readonly<AuditFilters>, before?: string, signal?: AbortSignal): Promise<Blob> {
    return request('GET', `/api/workspaces/${encodeURIComponent(workspace)}/audit/export?${query(filters, before)}`, {
      signal, responseType: 'blob', maxResponseBytes: AUDIT_RESPONSE_BYTES, headers: { Accept: 'text/csv' },
    })
  },
}
