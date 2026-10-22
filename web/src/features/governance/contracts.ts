import { isDate, isUlid } from '../../core/api/validation'
import type { AuditEvent, AuditFilters, ChannelJoinRequest, JoinDecision, JoinRequestPage } from './api'
export interface AuditDraft { action: string; actor: string; target: string; after: string; until: string }
export const emptyAuditDraft = (): AuditDraft => ({ action: '', actor: '', target: '', after: '', until: '' })
const bytes = (value: string): number => new TextEncoder().encode(value).length
const controls = /[\u0000-\u001f\u007f-\u009f]/

export function auditFilters(draft: AuditDraft): Readonly<AuditFilters> {
  const action = draft.action.trim(); const actor = draft.actor.trim(); const target = draft.target.trim()
  if (bytes(action) > 128 || bytes(target) > 512 || controls.test(action) || controls.test(target)) throw new Error('操作最多 128、目标最多 512 UTF-8 字节，不能包含控制字符。')
  if (actor && !isUlid(actor)) throw new Error('操作人需为完整的 ULID；留空包含系统操作。')
  const date = (value: string): string | undefined => {
    if (!value.trim()) return undefined
    const parsed = new Date(value)
    if (!Number.isFinite(parsed.getTime())) throw new Error('时间格式无效。')
    return parsed.toISOString()
  }
  const after = date(draft.after); const until = date(draft.until)
  if (after && until && after > until) throw new Error('起始时间不能晚于截止时间。')
  return Object.freeze({ ...(action ? { action } : {}), ...(actor ? { actor } : {}), ...(target ? { target } : {}), ...(after ? { after } : {}), ...(until ? { until } : {}) })
}

export function auditPage(value: unknown, workspace: string, filters: Readonly<AuditFilters>, before?: string): AuditEvent[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error('审计分页响应无效或超过上限')
  let previous = before
  for (const row of value as AuditEvent[]) {
    if (!row || !isUlid(row.id) || row.workspace_id !== workspace || (previous && row.id >= previous)
      || (row.actor_id !== null && !isUlid(row.actor_id)) || typeof row.action !== 'string' || !row.action || row.action.length > 4096
      || (row.target !== null && (typeof row.target !== 'string' || row.target.length > 65536))
      || !Object.hasOwn(row, 'detail') || !isDate(row.created_at)
      || (filters.action !== undefined && row.action !== filters.action) || (filters.actor !== undefined && row.actor_id !== filters.actor)
      || (filters.target !== undefined && row.target !== filters.target)
      || (filters.after && Date.parse(row.created_at) < Date.parse(filters.after)) || (filters.until && Date.parse(row.created_at) > Date.parse(filters.until))) {
      throw new Error('审计响应、工作区归属、筛选或游标无效')
    }
    previous = row.id
  }
  return value as AuditEvent[]
}

// Never round a keyset timestamp through JS Date (which loses PG microseconds).
function joinKey(date: string, id: string): { at: bigint; id: string } {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(date)
  if (!match || !isDate(date) || !isUlid(id) || id[0] > '7') throw new Error('申请时间或 ID 无效')
  const base = Date.parse(`${match[1]}Z`)
  if (new Date(base).toISOString().slice(0, 19) !== match[1]) throw new Error('申请日期无效')
  return { at: BigInt(base) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0')), id }
}
function joinCursor(cursor: string): ReturnType<typeof joinKey> {
  if (typeof cursor !== 'string' || cursor.length > 100) throw new Error('申请游标无效')
  const parts = cursor.split('|'); if (parts.length !== 2) throw new Error('申请游标无效')
  return joinKey(parts[0], parts[1])
}
const olderJoinKey = (a: ReturnType<typeof joinKey>, b: ReturnType<typeof joinKey>): boolean => a.at < b.at || (a.at === b.at && a.id < b.id)
export function joinRequestRow(value: unknown, room: string, original?: ChannelJoinRequest): ChannelJoinRequest {
  const row = value as ChannelJoinRequest | null
  if (!row || !isUlid(row.id) || !isUlid(row.requester_id) || row.room_id !== room
    || !['pending', 'approved', 'denied'].includes(row.status)) throw new Error('申请响应或房间归属无效')
  joinKey(row.created_at, row.id)
  if (row.status === 'pending' ? row.decided_at !== null || row.decided_by !== null
    : !isDate(row.decided_at) || !isUlid(row.decided_by)) throw new Error('申请终态回执无效')
  if (original && (row.id !== original.id || row.requester_id !== original.requester_id || row.created_at !== original.created_at)) throw new Error('不是原申请的核对结果')
  return row
}
export function joinRequestPage(value: unknown, room: string, workspace: string, before?: string): JoinRequestPage {
  const page = value as JoinRequestPage | null
  if (!page || page.room_id !== room || page.workspace_id !== workspace || !Array.isArray(page.requests) || page.requests.length > 50) throw new Error('申请分页或工作区归属无效')
  let previous = before ? joinCursor(before) : undefined
  for (const value of page.requests) {
    const row = joinRequestRow(value, room); const key = joinKey(row.created_at, row.id)
    if (row.status !== 'pending' || (previous && !olderJoinKey(key, previous))) throw new Error('申请排序、状态或独占游标无效')
    previous = key
  }
  const last = page.requests.at(-1)
  if (page.next_cursor !== null && (page.requests.length !== 50 || !last || page.next_cursor !== `${last.created_at}|${last.id}`)) throw new Error('申请续页游标无效')
  return page
}
export function joinDecisionReceipt(value: unknown, room: string, original: ChannelJoinRequest, decision?: JoinDecision): ChannelJoinRequest {
  const receipt = value as { request?: unknown; approved?: boolean; denied?: boolean } | null
  const row = joinRequestRow(receipt?.request, room, original)
  if (decision && (receipt?.[decision === 'approved' ? 'approved' : 'denied'] !== true || row.status !== decision)) throw new Error('决定回执未确认原操作')
  return row
}

export function detailPreview(detail: unknown): { text: string; truncated: boolean } {
  try {
    const text = JSON.stringify(detail)
    if (typeof text !== 'string') return { text: '详情格式不可显示', truncated: true }
    return { text: text.slice(0, 4096), truncated: text.length > 4096 }
  } catch { return { text: '详情格式不可显示', truncated: true } }
}
