import { request } from '../../core/api/http'
import type { Message } from '../../core/api/types'
export type ThreadLevel = 'all' | 'mentions' | 'none'
export interface ThreadSummary { root_id: string; reply_count: number; repliers?: string[]; last_reply_id?: string | null; last_reply_at: string | null }
export interface ThreadPage { summary: ThreadSummary; replies: Message[] }
export interface MessageContext { target: Message; workspace_id: string; messages: Message[]; has_more: boolean }
const path = (root: string): string => `/api/messages/${encodeURIComponent(root)}`
export const threadApi = {
  messageContext(id: string): Promise<MessageContext> { return request('GET', `${path(id)}/context?window=1&consistency=strong`) },
  threadPage(root: string, after?: string): Promise<ThreadPage> {
    const query = new URLSearchParams({ limit: '50' }); if (after) query.set('after', after)
    return request('GET', `${path(root)}/thread?${query}`)
  },
  threadFollowing(root: string): Promise<{ following: boolean }> { return request('GET', `${path(root)}/follow`) },
  setThreadFollowing(root: string, following: boolean): Promise<{ following: boolean }> { return request(following ? 'PUT' : 'DELETE', `${path(root)}/follow`) },
  threadMuted(root: string): Promise<{ root_message_id: string; muted: boolean }> { return request('GET', `/api/threads/${encodeURIComponent(root)}/mute`, { maxResponseBytes: 8192 }) },
  setThreadMuted(root: string, muted: boolean): Promise<{ root_message_id: string; muted: boolean }> {
    return request(muted ? 'POST' : 'DELETE', `/api/threads/${encodeURIComponent(root)}/mute`, { maxResponseBytes: 8192 })
  },
  threadLevel(root: string): Promise<{ level: ThreadLevel }> { return request('GET', `${path(root)}/thread-notification-level`) },
  setThreadLevel(root: string, level: ThreadLevel): Promise<{ root_message_id: string; level: ThreadLevel }> {
    return request('PUT', `${path(root)}/thread-notification-level`, { body: { level } })
  },
  threadUnread(root: string): Promise<{ unread: number }> { return request('GET', `${path(root)}/unread-count`) },
  readWholeThread(root: string): Promise<{ read: boolean }> { return request('POST', `${path(root)}/read`) },
}
