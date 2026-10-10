import { isDate, isUlid } from '../../core/api/validation'
import type { AuditEvent, AuditFilters } from './api'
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

export function detailPreview(detail: unknown): { text: string; truncated: boolean } {
  try {
    const text = JSON.stringify(detail)
    if (typeof text !== 'string') return { text: '详情格式不可显示', truncated: true }
    return { text: text.slice(0, 4096), truncated: text.length > 4096 }
  } catch { return { text: '详情格式不可显示', truncated: true } }
}
