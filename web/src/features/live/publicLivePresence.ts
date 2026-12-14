import { request } from '../../core/api/http'
import { isCount, isUlid } from '../../core/api/validation'

export const LIVE_VIEW_CAPABILITY = 'public_live_view_v1'
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
export const liveViewStreamId = (id: unknown): id is string => isUlid(id) && id[0] <= '7'

type WatchRef = { stream_id: string; watch_id: string }
type RequestRef = { stream_id: string; request_id: string }

export type LiveWatchCommand =
  | (RequestRef & { type: 'watch_public_live' })
  | (WatchRef & RequestRef & { type: 'unwatch_public_live' })

export type LiveWatchEvent =
  | (WatchRef & RequestRef & { type: 'public_live_ready'; status: 'live' })
  | (WatchRef & RequestRef & { type: 'public_live_unwatched' })
  | (RequestRef & { type: 'public_live_view_error'; phase: 'watch' | 'unwatch'; code: string; watch_id?: string })
  | (WatchRef & { type: 'public_live_watch_ended'; reason: 'ended' | 'unavailable' | 'expired' })

export const LIVE_WATCH_EVENTS = ['public_live_ready', 'public_live_unwatched', 'public_live_view_error', 'public_live_watch_ended'] as const

const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)
const row = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

export function decodeLiveWatch(value: unknown): LiveWatchEvent | undefined {
  const data = row(value)
  if (!data || !liveViewStreamId(data.stream_id)) return
  const { type, stream_id, watch_id, request_id, status, reason, phase, code } = data
  if (type === 'public_live_watch_ended') {
    if (uuid(watch_id) && (reason === 'ended' || reason === 'unavailable' || reason === 'expired')) return { type, stream_id, watch_id, reason }
    return
  }
  if (!uuid(request_id)) return
  if (type === 'public_live_view_error') {
    if ((phase === 'watch' || phase === 'unwatch') && typeof code === 'string' && /^[a-z0-9_]{1,64}$/.test(code)
      && (watch_id == null || uuid(watch_id))) return { type, stream_id, request_id, watch_id: watch_id ?? undefined, phase, code }
    return
  }
  if (!uuid(watch_id)) return
  if (type === 'public_live_ready' && status === 'live') return { type, stream_id, watch_id, request_id, status }
  if (type === 'public_live_unwatched') return { type, stream_id, watch_id, request_id }
}

export function checkedViewerCount(value: unknown, streamId: string): { status: 'idle' | 'live' | 'ended'; viewers: number | null } {
  const data = row(value)
  if (!data || data.stream_id !== streamId || (data.status !== 'idle' && data.status !== 'live' && data.status !== 'ended')
    || (data.viewers !== null && !isCount(data.viewers))) throw new Error('观看人数响应无效')
  return { status: data.status, viewers: data.viewers }
}

export function readViewerCount(streamId: string, signal: AbortSignal): Promise<unknown> {
  return request('GET', `/api/live/public-streams/${encodeURIComponent(streamId)}/viewers`, { signal, maxResponseBytes: 4096 })
}
