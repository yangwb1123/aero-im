import { request } from '../../core/api/http'
import { isUlid } from '../../core/api/validation'

const PAGE_SIZE = 40
const LINE_CHARS = 1024
const RECAP_CHARS = 8192
const RESPONSE_BYTES = 1024 * 1024

export interface CallReportBoundary {
  id: string
  created_at: string
}

export interface CallReportLine extends CallReportBoundary {
  speaker_id: string
  text: string
  text_truncated: boolean
}

export interface CallReportPage {
  lines: CallReportLine[]
  recap: string | null
  recap_truncated: boolean
  next_cursor: string | null
}

const scopedId = (value: unknown): value is string => isUlid(value) && value[0] <= '7'
const cursor = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value)

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function boundedText(value: unknown, cap: number): value is string {
  return typeof value === 'string' && value.length <= cap * 2 && [...value].length <= cap
}

// PostgreSQL can distinguish rows less than one millisecond apart. Keep the
// fractional digits separate from Date so the ULID only breaks real ties.
function orderKey(createdAt: string, id: string): string | undefined {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(createdAt)
  if (!match || !scopedId(id)) return
  const date = Date.parse(`${match[1]}Z`)
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 19) !== match[1]) return
  return `${match[1]}.${(match[2] ?? '').padEnd(9, '0')}|${id}`
}

export function callReportPage(value: unknown, room: string, call: string, after: string | null = null,
  boundary?: CallReportBoundary): CallReportPage {
  const page = record(value)
  const invalid = () => new Error('字幕与复盘响应格式或通话归属无效。')
  if (!page || page.room_id !== room || page.call_id !== call || !Array.isArray(page.lines) || page.lines.length > PAGE_SIZE) throw invalid()
  const { recap, recap_truncated, next_cursor } = page
  if (!(recap === null || boundedText(recap, RECAP_CHARS)) || typeof recap_truncated !== 'boolean' || (recap === null && recap_truncated)
    || !(next_cursor === null || (cursor(next_cursor) && next_cursor !== after && page.lines.length === PAGE_SIZE))) throw invalid()

  let previous = boundary ? orderKey(boundary.created_at, boundary.id) : undefined
  const ids = new Set(boundary ? [boundary.id] : [])
  const lines = page.lines.map((value: unknown): CallReportLine => {
    const line = record(value)
    if (!line || !scopedId(line.id) || ids.has(line.id) || !scopedId(line.speaker_id) || typeof line.created_at !== 'string'
      || !boundedText(line.text, LINE_CHARS) || typeof line.text_truncated !== 'boolean') throw invalid()
    const key = orderKey(line.created_at, line.id)
    if (!key || (previous !== undefined && key <= previous)) throw invalid()
    previous = key
    ids.add(line.id)
    return { id: line.id, speaker_id: line.speaker_id, text: line.text, text_truncated: line.text_truncated, created_at: line.created_at }
  })
  return { lines, recap, recap_truncated, next_cursor }
}

export async function readCallReport(room: string, call: string, after: string | null, signal: AbortSignal,
  boundary?: CallReportBoundary): Promise<CallReportPage> {
  const path = `/api/rooms/${encodeURIComponent(room)}/calls/${encodeURIComponent(call)}/report`
  const search = after === null ? '' : `?${new URLSearchParams({ after })}`
  const value = await request<unknown>('GET', `${path}${search}`, { signal, maxResponseBytes: RESPONSE_BYTES })
  return callReportPage(value, room, call, after, boundary)
}
