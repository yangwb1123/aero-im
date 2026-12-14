import { request } from '../../core/api/http'

const MAX_STREAMS = 50
const MAX_BYTES = 128 * 1024
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/

export interface PublicStream {
  id: string
  owner_id: string
  title: string
  status: 'live'
  protocol: 'rtmp' | 'srt' | 'whip'
  hls_path: string | null
  started_at: string | null
}

export function checkedPublicStreams(value: unknown): readonly PublicStream[] {
  const entries = (value as { streams?: unknown } | null)?.streams
  if (!Array.isArray(entries) || entries.length > MAX_STREAMS) throw new Error('直播列表响应无效')
  const seen = new Set<string>()
  return entries.map((entry: unknown) => {
    if (typeof entry !== 'object' || !entry) throw new Error('直播信息无效')
    const row = entry as Record<string, unknown>
    const { id, owner_id, title, protocol, started_at, status } = row
    if (typeof id !== 'string' || !ULID.test(id) || seen.has(id)
      || typeof owner_id !== 'string' || !ULID.test(owner_id)
      || typeof title !== 'string' || title.length > 400 || !title.trim()
      || (protocol !== 'rtmp' && protocol !== 'srt' && protocol !== 'whip')
      || status !== 'live' || row.room_id != null
      || !(started_at == null || (typeof started_at === 'string' && started_at.length < 64 && Number.isFinite(Date.parse(started_at))))) {
      throw new Error('直播信息无效')
    }
    seen.add(id)
    // Native HLS and MSE can load subresources. The top-level playlist must
    // belong to this stream and the same gateway. Never follow a metadata URL.
    const path = `/hls/${id}/index.m3u8`
    return { id, owner_id, title, protocol, status, started_at: started_at ?? null,
      hls_path: row.hls_path === path ? path : null }
  })
}

export async function readPublicStreams(signal: AbortSignal): Promise<readonly PublicStream[]> {
  return checkedPublicStreams(await request('GET', '/api/live/public-streams', { signal, maxResponseBytes: MAX_BYTES }))
}
