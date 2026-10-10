import { request } from '../../core/api/http'
export interface InboxNotification {
  id: string; participant_id: string; room_id: string; message_id: string; kind: string
  actor_id?: string; created_at: string; read_at: string | null; aggregate_count?: number; importance_score: number
}
export const notificationApi = {
  notificationCount(): Promise<{ unread: number }> { return request('GET', '/api/notifications/count') },
  listNotifications(unread: boolean, before?: string): Promise<InboxNotification[]> {
    const query = new URLSearchParams({ limit: '50', unread: String(unread) }); if (before) query.set('before', before)
    return request('GET', `/api/notifications?${query}`)
  },
  readNotifications(ids: string[]): Promise<{ updated: number }> {
    return request('POST', '/api/notifications/read', { body: { ids, all: false } })
  },
}
