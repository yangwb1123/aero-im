import { request } from '../../core/api/http'
export type NotificationLevel = 'all' | 'mentions' | 'none'
export interface DndWindow { start_minute: number; end_minute: number }
export interface AccountNotificationPreferences { participant_id: string; dnd: DndWindow | null; snooze_until: string | null }
export interface WorkspaceNotificationPreferences { participant_id: string; workspace_id: string; muted: boolean }
export interface RoomNotificationPreferences { participant_id: string; room_id: string; level: NotificationLevel; explicit: NotificationLevel | null; muted: boolean }
const bytes = 8192
const path = (room: string): string => `/api/rooms/${encodeURIComponent(room)}`
export const notificationPreferencesApi = {
  workspaceNotificationPreferences(workspace: string, signal?: AbortSignal): Promise<WorkspaceNotificationPreferences> {
    return request('GET', `/api/workspaces/${encodeURIComponent(workspace)}/muted`, { signal, maxResponseBytes: bytes })
  },
  setWorkspaceNotificationMute(workspace: string, muted: boolean, signal?: AbortSignal): Promise<WorkspaceNotificationPreferences> {
    return request(muted ? 'POST' : 'DELETE', `/api/workspaces/${encodeURIComponent(workspace)}/mute`, { signal, maxResponseBytes: bytes })
  },
  accountNotificationPreferences(signal?: AbortSignal): Promise<AccountNotificationPreferences> {
    return request('GET', '/api/notifications/prefs/dnd', { signal, maxResponseBytes: bytes })
  },
  setDailyDnd(window: DndWindow | null, signal?: AbortSignal): Promise<{ participant_id: string; dnd: DndWindow | null }> {
    return request('PUT', '/api/notifications/prefs/dnd', { body: { start_minute: window?.start_minute ?? null, end_minute: window?.end_minute ?? null }, signal, maxResponseBytes: bytes })
  },
  setNotificationSnooze(until: string | null, signal?: AbortSignal): Promise<{ participant_id: string; snooze_until: string | null }> {
    return request(until ? 'PUT' : 'DELETE', '/api/notifications/snooze', { ...(until ? { body: { until } } : {}), signal, maxResponseBytes: bytes })
  },
  roomNotificationPreferences(room: string, signal?: AbortSignal): Promise<RoomNotificationPreferences> {
    return request('GET', `${path(room)}/notification-level`, { signal, maxResponseBytes: bytes })
  },
  setRoomNotificationLevel(room: string, level: NotificationLevel, signal?: AbortSignal): Promise<{ participant_id: string; room_id: string; level: NotificationLevel }> {
    return request('PUT', `${path(room)}/notification-level`, { body: { level }, signal, maxResponseBytes: bytes })
  },
  setRoomNotificationMute(room: string, muted: boolean, signal?: AbortSignal): Promise<{ participant_id: string; room_id: string; muted: boolean }> {
    return request(muted ? 'POST' : 'DELETE', `${path(room)}/mute`, { signal, maxResponseBytes: bytes })
  },
}
