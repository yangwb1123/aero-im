import { request } from '../../core/api/http'
import type { Message } from '../../core/api/types'
export type ThreadLevel = 'all' | 'mentions' | 'none'
export interface ThreadSummary { root_id: string; reply_count: number; repliers?: string[]; last_reply_id?: string | null; last_reply_at: string | null }
export interface ThreadPage { summary: ThreadSummary; replies: Message[] }
export interface MessageContext { target: Message; workspace_id: string; messages: Message[]; has_more: boolean }
const path = (root: string): string => `/api/messages/${encodeURIComponent(root)}`
const SINGLE_BUDGET = 256 * 1024
const PAGE_BUDGET = 2 * 1024 * 1024
const SETTING_BUDGET = 8192
export const threadApi = {
  messageContext(id: string, signal?: AbortSignal): Promise<MessageContext> {
    return request('GET', `${path(id)}/context?window=1&consistency=strong`, { signal })
  },
  /** Caller-private thread read through the same shared transport as `getMessage`. */
  threadMessage(id: string, signal?: AbortSignal): Promise<Message> {
    return request('GET', path(id), { signal, maxResponseBytes: SINGLE_BUDGET })
  },
  threadPage(root: string, after?: string, signal?: AbortSignal): Promise<ThreadPage> {
    const query = new URLSearchParams({ limit: '50' }); if (after) query.set('after', after)
    return request('GET', `${path(root)}/thread?${query}`, { signal, maxResponseBytes: PAGE_BUDGET })
  },
  threadFollowing(root: string, signal?: AbortSignal): Promise<{ following: boolean }> {
    return request('GET', `${path(root)}/follow`, { signal, maxResponseBytes: SETTING_BUDGET })
  },
  setThreadFollowing(root: string, following: boolean): Promise<{ following: boolean }> { return request(following ? 'PUT' : 'DELETE', `${path(root)}/follow`) },
  threadMuted(root: string, signal?: AbortSignal): Promise<{ root_message_id: string; muted: boolean }> {
    return request('GET', `/api/threads/${encodeURIComponent(root)}/mute`, { signal, maxResponseBytes: SETTING_BUDGET })
  },
  setThreadMuted(root: string, muted: boolean): Promise<{ root_message_id: string; muted: boolean }> {
    return request(muted ? 'POST' : 'DELETE', `/api/threads/${encodeURIComponent(root)}/mute`, { maxResponseBytes: SETTING_BUDGET })
  },
  threadLevel(root: string, signal?: AbortSignal): Promise<{ level: ThreadLevel }> {
    return request('GET', `${path(root)}/thread-notification-level`, { signal, maxResponseBytes: SETTING_BUDGET })
  },
  setThreadLevel(root: string, level: ThreadLevel): Promise<{ root_message_id: string; level: ThreadLevel }> {
    return request('PUT', `${path(root)}/thread-notification-level`, { body: { level } })
  },
  threadUnread(root: string, signal?: AbortSignal): Promise<{ unread: number }> {
    return request('GET', `${path(root)}/unread-count`, { signal, maxResponseBytes: SETTING_BUDGET })
  },
  readWholeThread(root: string): Promise<{ read: boolean }> { return request('POST', `${path(root)}/read`) },
}
