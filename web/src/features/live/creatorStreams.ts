import { request } from '../../core/api/http'
import { isDate, isUlid } from '../../core/api/validation'
import type { PublicStream } from './publicStreams'

const MAX_STREAMS = 50
const TITLE_LIMIT = 200
const INGEST_SECRET = /^[0-9a-f]{32}$/
const DNS_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i

export type CreatorProtocol = PublicStream['protocol']
export type CreatorStatus = 'idle' | 'live' | 'ended'

export interface CreatorStream {
  id: string
  title: string
  protocol: CreatorProtocol
  status: CreatorStatus
}

export interface CreateStreamInput {
  title: string
  protocol: CreatorProtocol
}

export interface StreamCredentials {
  key: string
  ingestUrl: string
}

export interface StreamCreation {
  stream: CreatorStream
  credentials: StreamCredentials | null
}

const streamId = (value: unknown): value is string => isUlid(value) && value[0] <= '7'
export const creatorProtocol = (value: unknown): value is CreatorProtocol => value === 'rtmp' || value === 'srt' || value === 'whip'

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function streamTitle(input: string): string | undefined {
  const title = input.trim()
  if (title && [...title].length <= TITLE_LIMIT) return title
}

function checkedStream(row: Record<string, unknown>): CreatorStream | undefined {
  const { id, title, protocol, status } = row
  if (streamId(id) && typeof title === 'string' && streamTitle(title) === title && creatorProtocol(protocol)
    && (status === 'idle' || status === 'live' || status === 'ended')) return { id, title, protocol, status }
}

export function creatorStreamList(value: unknown, owner: string): readonly CreatorStream[] {
  const entries = object(value)?.streams
  const invalid = () => new Error('直播目录响应无效。')
  if (!Array.isArray(entries) || entries.length > MAX_STREAMS) throw invalid()
  const seen = new Set<string>()
  return entries.map((value: unknown) => {
    const row = object(value)
    if (!row || row.owner_id !== owner || row.room_id !== null || !isDate(row.created_at)
      || !(row.started_at === null || isDate(row.started_at)) || !(row.ended_at === null || isDate(row.ended_at))
      || Object.hasOwn(row, 'stream_key') || Object.hasOwn(row, 'ingest_url')) throw invalid()
    const stream = checkedStream(row)
    if (!stream || seen.has(stream.id)) throw invalid()
    seen.add(stream.id)
    return stream
  })
}

/** This is a display-only credential for an external encoder. The configured
 * media host and port can differ from the HTTP host serving the application. */
export function checkedIngestUrl(raw: unknown, protocol: CreatorProtocol, key: string): string | undefined {
  if (typeof raw !== 'string' || raw.length > 1024 || /[\u0000-\u0020\u007f\\]/.test(raw) || !INGEST_SECRET.test(key)) return
  const parts = /^(https?|rtmp|srt):\/\/([^/?#]+)(.*)$/.exec(raw)
  if (!parts || parts[2].includes('@')) return
  const [, schema, , suffix] = parts
  if (protocol === 'whip' ? schema !== 'http' && schema !== 'https' : schema !== protocol) return
  try {
    const parsed = new URL(raw)
    const host = parsed.hostname
    const validHost = host.length <= 253 && (DNS_HOST.test(host) || /^\[[a-f0-9:.]+\]$/i.test(host))
    if (!validHost || host === '0.0.0.0' || host === '[::]' || parsed.port === '0'
      || parsed.username || parsed.password || parsed.hash || (protocol !== 'whip' && !parsed.port)) return
    const route = protocol === 'srt' ? `?streamid=${key}` : `/${protocol === 'whip' ? 'whip' : 'live'}/${key}`
    if (suffix === route) return raw
  } catch { /* Malformed addresses are never displayed. */ }
}

function checkedCredentials(row: Record<string, unknown>, protocol: CreatorProtocol): StreamCredentials {
  const key = row.stream_key
  const invalid = () => new Error('推流凭据响应无效。')
  if (typeof key !== 'string' || !INGEST_SECRET.test(key)) throw invalid()
  const ingestUrl = checkedIngestUrl(row.ingest_url, protocol, key)
  if (!ingestUrl) throw invalid()
  return { key, ingestUrl }
}

export function creatorStreamReceipt(value: unknown, input: CreateStreamInput): StreamCreation {
  const row = object(value)
  const stream = row && checkedStream(row)
  if (!row || !stream || stream.title !== input.title || stream.protocol !== input.protocol || row.room_id != null) {
    throw new Error('直播创建回执无效。')
  }
  const credentials = row.stream_key === null && row.ingest_url === null ? null : checkedCredentials(row, stream.protocol)
  return { stream, credentials }
}

export function creatorRotationReceipt(value: unknown, stream: CreatorStream): StreamCredentials {
  const row = object(value)
  if (!row || (row.id !== undefined && row.id !== stream.id) || (row.protocol !== undefined && row.protocol !== stream.protocol)
    || row.room_id != null) throw new Error('推流密钥轮换回执无效。')
  return checkedCredentials(row, stream.protocol)
}

export async function readCreatorStreams(owner: string, signal: AbortSignal): Promise<readonly CreatorStream[]> {
  const value = await request('GET', '/api/live/my-streams', { signal, maxResponseBytes: 256 * 1024 })
  return creatorStreamList(value, owner)
}

export async function createCreatorStream(input: CreateStreamInput, requestId: string, signal: AbortSignal): Promise<StreamCreation> {
  const value = await request('POST', '/api/live/my-streams', {
    signal, body: input, headers: { 'Idempotency-Key': requestId }, maxResponseBytes: 8 * 1024,
  })
  return creatorStreamReceipt(value, input)
}

export async function rotateCreatorStream(stream: CreatorStream, signal: AbortSignal): Promise<StreamCredentials> {
  const value = await request('POST', `/api/live/my-streams/${encodeURIComponent(stream.id)}/rotate-key`, {
    signal, maxResponseBytes: 8 * 1024,
  })
  return creatorRotationReceipt(value, stream)
}
