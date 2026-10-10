import type { ActionItemsPreview, Poll, PollDetail, Task } from './api'
export const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)
export const utf8Length = (value: string): number => new TextEncoder().encode(value).length
const date = (value: unknown): value is string => typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value))
const optionalId = (value: unknown): boolean => value == null || isId(value)
export function validTask(task: Task, roomId: string): boolean {
  return !!task && isId(task.id) && task.room_id === roomId && isId(task.creator_id)
    && typeof task.title === 'string' && task.title.length > 0 && utf8Length(task.title) <= 2048
    && ['open', 'in_progress', 'done'].includes(task.status) && optionalId(task.assignee_id) && optionalId(task.source_message_id)
    && (task.due_at == null || date(task.due_at)) && date(task.created_at) && date(task.updated_at)
}
export function validPoll(poll: Poll, roomId: string): boolean {
  return !!poll && isId(poll.id) && poll.room_id === roomId && isId(poll.created_by)
    && typeof poll.question === 'string' && poll.question.length > 0 && utf8Length(poll.question) <= 2048
    && Array.isArray(poll.options) && poll.options.length >= 2 && poll.options.length <= 10
    && poll.options.every((s) => typeof s === 'string' && !!s.trim() && utf8Length(s) <= 2048)
    && typeof poll.multi === 'boolean' && typeof poll.anonymous === 'boolean'
    && (poll.closed_at === null || date(poll.closed_at)) && date(poll.created_at)
}
export function validTally(detail: PollDetail, roomId: string, pollId: string): boolean {
  return !!detail && validPoll(detail.poll, roomId) && detail.poll.id === pollId
    && Array.isArray(detail.counts) && detail.counts.length === detail.poll.options.length
    && detail.counts.every((n) => Number.isSafeInteger(n) && n >= 0)
    && Number.isSafeInteger(detail.total) && detail.total === detail.counts.reduce((a, b) => a + b, 0)
    && typeof detail.voted === 'boolean' && detail.anonymous === detail.poll.anonymous
    && Array.isArray(detail.my_option_idxs) && detail.my_option_idxs.length <= detail.poll.options.length
    && new Set(detail.my_option_idxs).size === detail.my_option_idxs.length
    && detail.my_option_idxs.every((n) => Number.isInteger(n) && n >= 0 && n < detail.poll.options.length)
    && detail.voted === (detail.my_option_idxs.length > 0)
}
export function validPreview(preview: ActionItemsPreview): boolean {
  return !!preview && typeof preview.action_items === 'string' && preview.action_items.length <= 128000
    && Array.isArray(preview.citations) && preview.citations.length <= 100 && preview.citations.every(isId)
}
/** Only bullet-shaped lines, never model prose / headings / hidden JSON. */
export function previewTitles(markdown: string): { titles: string[]; truncated: boolean } {
  const titles = markdown.split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^(?:[-*•]|\d+[.)])(?:\s+|$)(.*)$/)
    if (!match) return []
    const title = match[1].replace(/^\[(?: |x|X)?\]\s*/, '').trim()
    return title && !/^no action items found\.?$/i.test(title) ? [title] : []
  })
  return { titles: titles.slice(0, 20), truncated: titles.length > 20 }
}
export function confirmedTitles(text: string): string[] {
  const titles = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (!titles.length || titles.length > 20 || titles.some((s) => utf8Length(s) > 512)) {
    throw new Error('请确认 1–20 条任务，每条不超过 512 UTF-8 字节')
  }
  return titles
}
