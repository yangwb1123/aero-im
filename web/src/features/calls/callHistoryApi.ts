import { request } from '../../core/api/http'
import { isDate, isUlid } from '../../core/api/validation'

export const CALL_HISTORY_LIMIT = 50

export type CallHistoryEntry = Readonly<{
  id: string
  initiator: string
  kind: 'audio' | 'video'
  started_at: string
  ended_at: string | null
  end_reason?: string
}>

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  return value as Record<string, unknown>
}

export function callHistoryPage(value: unknown, roomId: string): CallHistoryEntry[] {
  const page = record(value)?.calls
  const invalid = () => new Error('通话记录响应格式或房间归属无效')
  if (!Array.isArray(page) || page.length > CALL_HISTORY_LIMIT) throw invalid()
  const ids = new Set<string>()
  return page.map((value: unknown) => {
    const entry = record(value)
    if (!entry || entry.room_id !== roomId || !isUlid(entry.id) || ids.has(entry.id)
      || !isUlid(entry.initiator) || (entry.kind !== 'audio' && entry.kind !== 'video')
      || !isDate(entry.started_at) || (entry.ended_at != null && !isDate(entry.ended_at))
      || (entry.end_reason != null && typeof entry.end_reason !== 'string')) throw invalid()
    ids.add(entry.id)
    return { id: entry.id, initiator: entry.initiator, kind: entry.kind, started_at: entry.started_at,
      ended_at: entry.ended_at ?? null, end_reason: entry.end_reason ?? undefined }
  })
}

export async function readCallHistory(roomId: string, signal: AbortSignal): Promise<CallHistoryEntry[]> {
  const value = await request<unknown>('GET', `/api/rooms/${encodeURIComponent(roomId)}/calls`, {
    signal, maxResponseBytes: 2 * 1024 * 1024,
  })
  return callHistoryPage(value, roomId)
}
