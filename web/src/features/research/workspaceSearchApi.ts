import { request } from '../../core/api/http'
import { isDate, isUlid } from '../../core/api/validation'
import { replyPreview } from '../../message_format'

export const WORKSPACE_SEARCH_QUERY_MAX = 2_000
export const WORKSPACE_SEARCH_PAGE_SIZE = 20
const SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024
const CURSOR = /^[0-9a-f]{8}\.[0-7][0-9A-HJKMNP-TV-Z]{25}$/
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export interface WorkspaceSearchScope {
  participantId: string
  workspaceId: string
}

export interface WorkspaceSearchHit {
  id: string
  roomId: string
  createdAt: string
  score: number
  preview: string
}

export interface WorkspaceSearchPage {
  impression: string
  hits: WorkspaceSearchHit[]
  nextCursor: string | null
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeWorkspaceSearch(value: string): string {
  return value.replace(/\p{White_Space}+/gu, ' ').replace(/^ | $/g, '')
}

function searchHit(value: unknown): WorkspaceSearchHit {
  if (!object(value) || typeof value.score !== 'number' || !Number.isFinite(value.score) || !object(value.message)) {
    throw new Error('搜索结果格式无效。')
  }
  const message = value.message
  if (!isUlid(message.id) || !isUlid(message.room_id) || !isUlid(message.sender_id) || !isDate(message.created_at)
    || message.deleted_at != null || message.recalled_at != null
    || !Array.isArray(message.blocks) || !message.blocks.every(object)) {
    throw new Error('搜索消息格式无效或已不可用。')
  }
  const preview = replyPreview({
    id: message.id,
    room_id: message.room_id,
    sender_id: message.sender_id,
    blocks: message.blocks,
  }, message.id)
  return { id: message.id, roomId: message.room_id, createdAt: message.created_at, score: value.score, preview }
}

export function workspaceSearchPage(
  value: unknown, scope: WorkspaceSearchScope, query: string, before?: string,
): WorkspaceSearchPage {
  if (!object(value) || value.workspace_id !== scope.workspaceId || value.participant_id !== scope.participantId
    || value.query !== query || typeof value.impression_id !== 'string' || !UUID.test(value.impression_id)
    || !Array.isArray(value.results) || value.results.length > WORKSPACE_SEARCH_PAGE_SIZE) {
    throw new Error('工作区搜索响应格式或归属无效。')
  }
  const hits = value.results.map(searchHit)
  const seen = new Set<string>()
  let previous: WorkspaceSearchHit | undefined
  for (const hit of hits) {
    if (seen.has(hit.id) || (previous && (previous.score < hit.score
      || (previous.score === hit.score && previous.id <= hit.id)))) {
      throw new Error('工作区搜索结果顺序无效。')
    }
    previous = hit
    seen.add(hit.id)
  }
  const nextCursor = value.next_cursor
  if (nextCursor !== null && (typeof nextCursor !== 'string' || nextCursor === before || !CURSOR.test(nextCursor)
    || hits.length !== WORKSPACE_SEARCH_PAGE_SIZE || nextCursor.slice(9) !== hits.at(-1)?.id)) {
    throw new Error('工作区搜索游标无效。')
  }
  return { impression: value.impression_id, hits, nextCursor }
}

export const workspaceSearchApi = {
  async page(scope: WorkspaceSearchScope, query: string, cursor: string | undefined, signal: AbortSignal): Promise<WorkspaceSearchPage> {
    const value = await request('POST', '/api/search/advanced', {
      body: { query, workspace_id: scope.workspaceId, limit: WORKSPACE_SEARCH_PAGE_SIZE, cursor, facets: false },
      signal, maxResponseBytes: SEARCH_RESPONSE_BYTES,
    })
    return workspaceSearchPage(value, scope, query, cursor)
  },
  async recordClick(impressionId: string, resultId: string): Promise<void> {
    await request('POST', '/api/search/click', {
      body: { impression_id: impressionId, result_id: resultId }, maxResponseBytes: 4096,
    })
  },
}
