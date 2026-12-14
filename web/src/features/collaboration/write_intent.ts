import type { PollInput, TaskEditPatch, TaskInput, TaskStatus } from './api'
import { isId, taskDate, utf8Length } from './contracts'

type Input = { kind: 'task'; body: TaskInput }
  | { kind: 'batch'; titles: string[] }
  | { kind: 'poll'; body: PollInput }
  | { kind: 'status'; taskId: string; status: TaskStatus }
  | ({ kind: 'edit'; taskId: string; expected_updated_at?: string } & TaskEditPatch)
  | { kind: 'delete'; taskId: string }
  | { kind: 'vote'; pollId: string; options: number[] }
  | { kind: 'close'; pollId: string }
export type WriteIntent = Input & { version: 1 | 2; id: string; participantId: string; roomId: string }
const key = (participant: string, room: string): string => `aero_collaboration_intent_v1:${participant}:${room}`
const title = (s: unknown, cap: number): s is string => typeof s === 'string' && !!s.trim() && utf8Length(s) <= cap
function validInput(value: WriteIntent): boolean {
  if (value.version === 2 && (value.kind !== 'edit' || !taskDate(value.expected_updated_at))) return false
  switch (value.kind) {
    case 'task': return !!value.body && title(value.body.title, 512)
      && (value.body.assignee_id === undefined || isId(value.body.assignee_id))
      && (value.body.source_message_id === undefined || isId(value.body.source_message_id))
      && (value.body.due_at === undefined || (typeof value.body.due_at === 'string' && value.body.due_at.length <= 64 && Number.isFinite(Date.parse(value.body.due_at))))
    case 'batch': return Array.isArray(value.titles) && value.titles.length > 0 && value.titles.length <= 20 && value.titles.every((s) => title(s, 512))
    case 'poll': return !!value.body && title(value.body.question, 512) && Array.isArray(value.body.options)
      && value.body.options.length >= 2 && value.body.options.length <= 10 && value.body.options.every((s) => title(s, 256))
      && typeof value.body.multi === 'boolean' && typeof value.body.anonymous === 'boolean'
    case 'status': return isId(value.taskId) && ['open', 'in_progress', 'done'].includes(value.status)
    case 'edit':
      return isId(value.taskId)
        && (value.title !== undefined || value.due_at !== undefined || value.assignee_id !== undefined || value.clear_due_at === true || value.clear_assignee === true)
        && (value.title === undefined || title(value.title, 512))
        && (value.due_at === undefined || taskDate(value.due_at))
        && (value.assignee_id === undefined || isId(value.assignee_id))
        && (value.clear_due_at === undefined || (value.clear_due_at === true && value.due_at === undefined))
        && (value.clear_assignee === undefined || (value.clear_assignee === true && value.assignee_id === undefined))
        && (value.expected_updated_at === undefined || taskDate(value.expected_updated_at))
    case 'delete': return isId(value.taskId)
    case 'vote': return isId(value.pollId) && Array.isArray(value.options) && value.options.length >= 1 && value.options.length <= 10
      && new Set(value.options).size === value.options.length && value.options.every((n) => Number.isInteger(n) && n >= 0 && n < 10)
    case 'close': return isId(value.pollId)
    default: return false
  }
}
/** One immutable pending write per account/room. Versioned edit intents share
 * the old slot so an older browser build refuses to replay them unconditionally. */
export function loadWriteIntent(participantId: string, roomId: string): WriteIntent | null {
  try {
    const raw = window.localStorage.getItem(key(participantId, roomId))
    if (raw === null) return null
    if (raw.length > 20000) throw new Error('oversized')
    const value = JSON.parse(raw) as WriteIntent
    if (!value || (value.version !== 1 && value.version !== 2) || value.participantId !== participantId || value.roomId !== roomId
      || typeof value.id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value.id) || !validInput(value)) throw new Error('invalid')
    return value
  } catch { throw new Error('本地写入记录不可用；请先刷新服务器列表核对，再明确放弃该记录') }
}
export function stageWriteIntent(participantId: string, roomId: string, input: Input): WriteIntent {
  if (loadWriteIntent(participantId, roomId)) throw new Error('请先处理结果未确认的原操作')
  const version = input.kind === 'edit' && input.expected_updated_at !== undefined ? 2 : 1
  const value: WriteIntent = { ...input, version, id: crypto.randomUUID(), participantId, roomId }
  if (!validInput(value)) throw new Error('写入输入无效或超过上限')
  try {
    window.localStorage.setItem(key(participantId, roomId), JSON.stringify(value))
    const stored = loadWriteIntent(participantId, roomId)
    if (!stored || stored.id !== value.id) throw new Error('not persisted')
    return stored
  } catch { throw new Error('无法保存稳定写入键，尚未发送；请检查浏览器存储') }
}
export function clearWriteIntent(participantId: string, roomId: string, expectedId?: string): void {
  if (expectedId && loadWriteIntent(participantId, roomId)?.id !== expectedId) return
  window.localStorage.removeItem(key(participantId, roomId))
}
