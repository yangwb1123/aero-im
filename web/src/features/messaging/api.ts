import { ApiError, request } from '../../core/api/http'
import type { UploadedBlob } from '../../core/api/types'

let activeDownloads = 0

export const messagingApi = {
  revalidateRoomMessages(roomId: string, ids: string[], signal: AbortSignal): Promise<unknown> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/messages/revalidate`, {
      body: { ids }, signal, maxResponseBytes: 8 * 1024 * 1024,
    })
  },
  unreadSummary(): Promise<{ rooms: Array<{ room_id: string; unread_count: number }> }> {
    return request('GET', '/api/me/unread-summary')
  },
  markRead(roomId: string, messageId: string): Promise<{ room_id: string; participant_id: string; last_read_message_id: string }> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/read`, { body: { last_message_id: messageId } })
  },
  /** Roll the business read cursor back to just before a natural server message. */
  markUnread(messageId: string): Promise<{ ok: true; room_id: string; last_read_message_id: string | null }> {
    return request('POST', `/api/messages/${encodeURIComponent(messageId)}/mark-unread`)
  },
  /**
   * Read-only canonical room-access recheck for a stale 401/403. The endpoint
   * reuses `assert_room_access`; it does not touch delivery cursors, ACKs, or
   * the business read receipt.
   */
  roomAccess(roomId: string): Promise<{ count: number }> {
    return request('GET', `/api/rooms/${encodeURIComponent(roomId)}/online/count`)
  },
  uploadBlob(roomId: string, file: File, signal?: AbortSignal): Promise<UploadedBlob> {
    const body = new FormData()
    body.append('file', file, file.name)
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/blobs`, { body, signal })
  },
  async downloadBlob(blobId: string, signal?: AbortSignal): Promise<Blob> {
    if (activeDownloads >= 2) throw new ApiError(429, null, '同时最多加载两个附件，请稍后重试')
    activeDownloads += 1
    try {
      return await request('GET', `/api/blobs/${encodeURIComponent(blobId)}`, { signal, responseType: 'blob' })
    } finally { activeDownloads -= 1 }
  },
}
