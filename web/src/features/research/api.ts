import { ApiError, request } from '../../core/api/http'
import type { Message } from '../../core/api/types'
import { isUlid } from '../../core/api/validation'
export type SearchMode = 'fts' | 'hybrid' | 'vector'
export interface SearchResponse { results: Array<{ score: number; message: Message }> }
export interface AiAnswer { answer: string; citations: string[] }
export const ROOM_SUMMARY_LIMITS = [20, 50, 100] as const
export type RoomSummaryLimit = typeof ROOM_SUMMARY_LIMITS[number]
export const DEFAULT_ROOM_SUMMARY_LIMIT: RoomSummaryLimit = 50

/** Persisted owner/workspace projection returned by the saved-search endpoints. */
export interface SavedSearch {
  id: string
  participant_id: string
  workspace_id: string
  name: string
  query: string
  created_at: string
}
export type SavedSearchPageRow = SavedSearch & { notify_new: boolean }

/** Server-side limits mirrored by the input checks (Unicode scalar values). */
export const SAVED_SEARCH_NAME_MAX = 256
export const SAVED_SEARCH_QUERY_MAX = 2_000
/** One bounded REST page; the server caps its own list at 200. */
export const SAVED_SEARCH_PAGE_LIMIT = 50
/** Bounded success-body reads: a legal 50-row page plus the full created row. */
export const SAVED_SEARCH_RESPONSE_BYTES = 1024 * 1024
export const SAVED_SEARCH_RECEIPT_BYTES = 32 * 1024

const SAVED_SEARCH_KEYS = new Set(['id', 'participant_id', 'workspace_id', 'name', 'query', 'created_at'])
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function checkedTimestamp(value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !RFC3339.test(value) || Number.isNaN(Date.parse(value))) {
    throw new Error('保存搜索时间戳无效')
  }
  return value
}

/** Validate one owner/workspace-scoped saved-search row at the transport edge. */
export function savedSearchRow(value: unknown, workspace: string, participant: string): SavedSearch {
  if (!object(value) || !Object.keys(value).every((key) => SAVED_SEARCH_KEYS.has(key))
    || !isUlid(value.id) || !isUlid(value.participant_id) || !isUlid(value.workspace_id)
    || typeof value.name !== 'string' || !value.name.trim() || typeof value.query !== 'string' || !value.query.trim()) {
    throw new Error('保存搜索记录无效')
  }
  const row: SavedSearch = {
    id: value.id,
    participant_id: value.participant_id,
    workspace_id: value.workspace_id,
    name: value.name,
    query: value.query,
    created_at: checkedTimestamp(value.created_at),
  }
  if (row.workspace_id !== workspace || row.participant_id !== participant) {
    throw new Error('保存搜索记录来自其他工作区或账户')
  }
  return row
}

/**
 * Validate and normalize one bounded page. Rows are newest first by the
 * server's `(created_at,id)` keyset; the caller keeps only this page and uses
 * the last id as the next cursor. Historical oversized rows stay readable.
 */
export function savedSearchPage(value: unknown, workspace: string, participant: string): SavedSearchPageRow[] {
  if (!Array.isArray(value) || value.length > SAVED_SEARCH_PAGE_LIMIT) {
    throw new Error(`保存搜索页无效或超过 ${SAVED_SEARCH_PAGE_LIMIT} 条`)
  }
  const rows = value.map((row) => {
    if (!object(row) || typeof row.notify_new !== 'boolean') throw new Error('保存搜索监控状态无效')
    const { notify_new, ...saved } = row
    return { ...savedSearchRow(saved, workspace, participant), notify_new }
  })
  for (let index = 1; index < rows.length; index += 1) {
    const previous = rows[index - 1]
    const current = rows[index]
    if (previous.created_at !== current.created_at) {
      if (Date.parse(previous.created_at) < Date.parse(current.created_at)) {
        throw new Error('保存搜索页顺序无效；请重新读取')
      }
    } else if (previous.id <= current.id) {
      throw new Error('保存搜索页游标顺序无效；请重新读取')
    }
  }
  return rows
}

/** Validate the create receipt against the one request this panel submitted. */
export function savedSearchCreated(
  value: unknown, workspace: string, participant: string, name: string, query: string,
): SavedSearch {
  const row = savedSearchRow(value, workspace, participant)
  if (row.name !== name || row.query !== query) throw new Error('保存搜索创建回执与原输入不符')
  return row
}

export function savedSearchDeleted(value: unknown): void {
  if (!object(value) || Object.keys(value).length !== 1 || value.deleted !== true) {
    throw new Error('保存搜索删除回执无效')
  }
}

export function savedSearchMonitorReceipt(value: unknown, id: string, enabled: boolean): void {
  if (!object(value) || Object.keys(value).length !== 2
    || value.id !== id || value.notify_new !== enabled) {
    throw new Error('保存搜索监控回执无效')
  }
}

const CLIENT_RECEIPT_OVERFLOW = /^响应超过客户端 \d+ 字节上限$/
/**
 * A bounded successful body over budget is thrown locally by the shared
 * transport as `ApiError(413, null)`. It is not a server rejection: the write
 * may already have committed, so callers must keep the UNKNOWN path. A server
 * 413 still carries its own error body and remains a definitive rejection.
 */
export function savedSearchReceiptOverflow(reason: unknown): boolean {
  return reason instanceof ApiError && reason.status === 413 && reason.body === null
    && CLIENT_RECEIPT_OVERFLOW.test(reason.message)
}

export const researchApi = {
  searchRoom(roomId: string, query: string, mode: SearchMode, operationId: string): Promise<SearchResponse> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/search`, {
      headers: { 'Idempotency-Key': operationId },
      body: { query: query.trim(), mode, limit: 30 },
    })
  },
  summarizeRoom(roomId: string, operationId: string, lastN: RoomSummaryLimit = DEFAULT_ROOM_SUMMARY_LIMIT): Promise<{ summary: string }> {
    return request('POST', '/api/ai/summarize', {
      headers: { 'Idempotency-Key': operationId }, body: { room_id: roomId, last_n: lastN },
    })
  },
  askRoom(roomId: string, question: string, operationId: string): Promise<AiAnswer> {
    return request('POST', '/api/ai/ask', {
      headers: { 'Idempotency-Key': operationId }, body: { room_id: roomId, question: question.trim(), k: 8, agentic: false },
    })
  },
  /** One newest-first page of the caller's saved searches in this workspace. */
  listSavedSearches(workspaceId: string, before: string | undefined, signal: AbortSignal): Promise<unknown> {
    const params = new URLSearchParams({ limit: String(SAVED_SEARCH_PAGE_LIMIT) })
    if (before !== undefined) params.set('before', before)
    return request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/saved-searches/page?${params}`, {
      signal, maxResponseBytes: SAVED_SEARCH_RESPONSE_BYTES,
    })
  },
  /** Save the current query once; the server has no create idempotency key. */
  createSavedSearch(workspaceId: string, name: string, query: string, signal: AbortSignal): Promise<unknown> {
    return request('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/saved-searches`, {
      body: { name: name.trim(), query: query.trim() }, signal, maxResponseBytes: SAVED_SEARCH_RECEIPT_BYTES,
    })
  },
  deleteSavedSearch(id: string, signal: AbortSignal): Promise<unknown> {
    return request('DELETE', `/api/saved-searches/${encodeURIComponent(id)}`, {
      signal, maxResponseBytes: SAVED_SEARCH_RECEIPT_BYTES,
    })
  },
  setSavedSearchMonitor(id: string, enabled: boolean, signal: AbortSignal): Promise<unknown> {
    return request('POST', `/api/saved-searches/${encodeURIComponent(id)}/monitor`, {
      body: { enabled }, signal, maxResponseBytes: SAVED_SEARCH_RECEIPT_BYTES,
    })
  },
}
