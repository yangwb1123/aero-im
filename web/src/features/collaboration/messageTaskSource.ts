import { messageText, type Message } from '../../api'
import { isUlid } from '../../core/api/validation'

export interface MessageTaskSource {
  roomId: string
  messageId: string
  title: string
  scope: string
  expiresAt?: string | null
}

export function canSourceTask(message: Message | undefined, roomId: string): message is Message {
  return !!message && message.room_id === roomId && isUlid(message.id) && Array.isArray(message.blocks)
    && !message.delivery_status && !message.cache_unavailable && !message.deleted_at && !message.recalled_at
    && (message.expires_at == null || Date.parse(message.expires_at) > Date.now())
}

export function taskTitleFromMessage(message: Message): string {
  const text = messageText(message).replace(/\s+/gu, ' ').trim()
  const encoder = new TextEncoder()
  let title = ''
  let length = 0
  for (const character of text) {
    length += encoder.encode(character).length
    if (length > 512) break
    title += character
  }
  return title.trim() || '跟进消息'
}
