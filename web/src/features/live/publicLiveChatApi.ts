import { request } from '../../core/api/http'
import { isDate } from '../../core/api/validation'

export const PUBLIC_CHAT_PAGE_SIZE = 50
export const PUBLIC_CHAT_BODY_BYTES = 500
export const MAX_SLOW_MODE_SECONDS = 86_400
export type PublicChatStatus = 'idle' | 'live' | 'ended'

export interface PublicChatLine {
  id: string
  stream_id: string
  sender_id: string
  sender_name: string
  body: string
  is_subscriber: boolean
  created_at: string
  ordinal: string
}

export interface PublicChatPage {
  status: PublicChatStatus
  lines: PublicChatLine[]
  next_after: string | null
}

export interface PublicChatHistory {
  lines: PublicChatLine[]
  next_before: string | null
}

const MAX_ORDINAL = 9223372036854775807n
const encoder = new TextEncoder()

export const isPublicChatId = (value: unknown): value is string => typeof value === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(value)
export const chatBodyBytes = (body: string): number => encoder.encode(body).length
export const trimChatBody = (body: string): string => body.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')

export function slowModeWaitSeconds(status: number, body: unknown): number | undefined {
  if (status !== 403 || !body || typeof body !== 'object') return
  const { code, reason, retry_after_secs: seconds } = body as Record<string, unknown>
  if (code === 'forbidden' && reason === 'slow_mode' && typeof seconds === 'number'
    && Number.isInteger(seconds) && seconds >= 1 && seconds <= MAX_SLOW_MODE_SECONDS) return seconds
}

export function normalizedChatBody(value: string): string | undefined {
  const body = trimChatBody(value)
  if (body && !body.includes('\0') && chatBodyBytes(body) <= PUBLIC_CHAT_BODY_BYTES) return body
}

function isOrdinal(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= MAX_ORDINAL
}

export function compareChatOrdinals(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length
  return left === right ? 0 : left < right ? -1 : 1
}

function isStatus(value: unknown): value is PublicChatStatus {
  return value === 'idle' || value === 'live' || value === 'ended'
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function chatLine(value: unknown, stream: string): PublicChatLine | undefined {
  const row = object(value)
  if (!row) return
  const { id, stream_id, sender_id, sender_name, body, is_subscriber, created_at, ordinal } = row
  if (stream_id !== stream || !isPublicChatId(id) || !isPublicChatId(sender_id) || typeof sender_name !== 'string'
    || typeof body !== 'string' || normalizedChatBody(body) !== body || typeof is_subscriber !== 'boolean'
    || !isDate(created_at) || !isOrdinal(ordinal) || ordinal === '0') return
  return { id, stream_id, sender_id, sender_name, body, is_subscriber, created_at, ordinal }
}

function sortedChatLines(value: unknown, stream: string, after: string | null): PublicChatLine[] {
  const invalid = () => new Error('直播聊天响应格式或归属无效。')
  if (!Array.isArray(value) || value.length > PUBLIC_CHAT_PAGE_SIZE) throw invalid()
  const seen = new Set<string>()
  let last = after
  return value.map((row: unknown) => {
    const line = chatLine(row, stream)
    if (!line || seen.has(line.id) || (last !== null && compareChatOrdinals(line.ordinal, last) <= 0)) throw invalid()
    seen.add(line.id)
    last = line.ordinal
    return line
  })
}

export function checkedPublicChatPage(value: unknown, stream: string, after: string | null): PublicChatPage {
  const page = object(value)
  const invalid = () => new Error('直播聊天响应格式或归属无效。')
  if ((after !== null && !isOrdinal(after)) || !page || page.stream_id !== stream || !isStatus(page.status)) throw invalid()
  const lines = sortedChatLines(page.lines, stream, after)
  const last = lines.at(-1)?.ordinal ?? after
  if (page.next_after !== last) throw invalid()
  return { status: page.status, lines, next_after: last }
}

export function checkedPublicChatHistory(value: unknown, stream: string, before: string): PublicChatHistory {
  const page = object(value)
  const invalid = () => new Error('直播聊天历史响应格式或归属无效。')
  if (!isOrdinal(before) || before === '0' || page?.stream_id !== stream) throw invalid()
  const lines = sortedChatLines(page.lines, stream, null)
  const last = lines.at(-1)
  if (last && compareChatOrdinals(last.ordinal, before) >= 0) throw invalid()
  if (page.next_before === null) return { lines, next_before: null }
  if (lines.length !== PUBLIC_CHAT_PAGE_SIZE || page.next_before !== lines[0].ordinal || page.next_before === '1') throw invalid()
  return { lines, next_before: lines[0].ordinal }
}

export interface PublicChatIntent {
  streamId: string
  participantId: string
  requestId: string
  body: string
}

export function checkedPublicChatReceipt(value: unknown, intent: PublicChatIntent): { status: PublicChatStatus; line: PublicChatLine } {
  const receipt = object(value)
  const line = chatLine(receipt?.line, intent.streamId)
  if (receipt?.stream_id !== intent.streamId || !isStatus(receipt.status) || !line
    || line.sender_id !== intent.participantId || line.body !== intent.body) throw new Error('直播聊天提交回执无效。')
  return { status: receipt.status, line }
}

export async function readPublicChat(stream: string, after: string | null, signal: AbortSignal): Promise<PublicChatPage> {
  const query = new URLSearchParams({ limit: String(PUBLIC_CHAT_PAGE_SIZE) })
  if (after !== null) query.set('after', after)
  const value = await request<unknown>('GET', `/api/live/public-streams/${encodeURIComponent(stream)}/chat?${query}`, {
    signal, maxResponseBytes: 512 * 1024,
  })
  return checkedPublicChatPage(value, stream, after)
}

export async function readPublicChatHistory(stream: string, before: string, signal: AbortSignal): Promise<PublicChatHistory> {
  const query = new URLSearchParams({ limit: String(PUBLIC_CHAT_PAGE_SIZE), before })
  const value = await request<unknown>('GET', `/api/live/public-streams/${encodeURIComponent(stream)}/chat/history?${query}`, {
    signal, maxResponseBytes: 512 * 1024,
  })
  return checkedPublicChatHistory(value, stream, before)
}

export async function postPublicChat(intent: PublicChatIntent, signal: AbortSignal): Promise<{ status: PublicChatStatus; line: PublicChatLine }> {
  const value = await request<unknown>('POST', `/api/live/public-streams/${encodeURIComponent(intent.streamId)}/chat`, {
    body: { request_id: intent.requestId, body: intent.body }, signal, maxResponseBytes: 32 * 1024,
  })
  return checkedPublicChatReceipt(value, intent)
}
