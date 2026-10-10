import type { Message } from '../../api'
import { isCount, isDate, isUlid } from '../../core/api/validation'
import type { ThreadLevel, ThreadPage } from './api'
export const validLevel = (value: unknown): value is ThreadLevel => ['all', 'mentions', 'none'].includes(String(value))
export function validThreadMessage(message: Message, room: string): boolean {
  return !!message && isUlid(message.id) && message.room_id === room && isUlid(message.sender_id) && Array.isArray(message.blocks)
}
export function validThreadPage(page: ThreadPage, room: string, root: string, after?: string): boolean {
  const summary = page?.summary
  return !!summary && summary.root_id === root && isCount(summary.reply_count)
    && (summary.repliers === undefined || (Array.isArray(summary.repliers) && summary.repliers.length <= 8 && summary.repliers.every(isUlid)))
    && (summary.last_reply_id == null || isUlid(summary.last_reply_id)) && (summary.last_reply_at == null || isDate(summary.last_reply_at))
    && Array.isArray(page.replies) && page.replies.length <= 50
    && page.replies.every((m, index) => validThreadMessage(m, room) && m.reply_to === root && !m.delivery_status
      && (!after || m.id > after) && (index === 0 || m.id > page.replies[index - 1].id))
}
