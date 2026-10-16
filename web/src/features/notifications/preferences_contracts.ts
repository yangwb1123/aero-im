import { isDate, isUlid } from '../../core/api/validation'
import type { AccountNotificationPreferences, DndWindow, NotificationLevel, RoomNotificationPreferences, WorkspaceNotificationPreferences } from './preferences_api'
export const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export const notificationLevel = (value: unknown): value is NotificationLevel => ['all', 'mentions', 'none'].includes(String(value))
export function dndWindow(value: unknown): value is DndWindow | null {
  return value === null || (object(value) && Number.isInteger(value.start_minute) && Number(value.start_minute) >= 0 && Number(value.start_minute) < 1440
    && Number.isInteger(value.end_minute) && Number(value.end_minute) >= 0 && Number(value.end_minute) <= 1440)
}
export function sameWindow(a: DndWindow | null, b: DndWindow | null): boolean { return a === null ? b === null : b !== null && a.start_minute === b.start_minute && a.end_minute === b.end_minute }
export function accountPreferences(value: unknown, participant: string): AccountNotificationPreferences {
  if (!isUlid(participant) || !object(value) || value.participant_id !== participant || !dndWindow(value.dnd) || (value.snooze_until !== null && !isDate(value.snooze_until))) throw new Error('本人通知偏好响应或归属无效')
  return value as unknown as AccountNotificationPreferences
}
export function workspacePreferences(value: unknown, participant: string, workspace: string): WorkspaceNotificationPreferences {
  if (!isUlid(workspace) || !isUlid(participant) || !object(value) || value.participant_id !== participant || value.workspace_id !== workspace || typeof value.muted !== 'boolean') throw new Error('工作区静音响应或归属无效')
  return value as unknown as WorkspaceNotificationPreferences
}
export function roomPreferences(value: unknown, participant: string, room: string): RoomNotificationPreferences {
  if (!isUlid(room) || !isUlid(participant) || !object(value) || value.participant_id !== participant || value.room_id !== room || !notificationLevel(value.level)
    || (value.explicit !== null && !notificationLevel(value.explicit)) || typeof value.muted !== 'boolean'
    || value.level !== (value.explicit ?? (value.muted ? 'none' : 'all'))) throw new Error('房间通知偏好响应或归属无效')
  return value as unknown as RoomNotificationPreferences
}
export function clockMinute(value: string, end = false): number {
  if (end && value.trim() === '24:00') return 1440
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim())
  if (!match) throw new Error('时间需为 UTC HH:mm；仅结束可用 24:00。')
  return Number(match[1]) * 60 + Number(match[2])
}
export function minuteClock(value: number): string { return `${Math.floor(value / 60).toString().padStart(2, '0')}:${(value % 60).toString().padStart(2, '0')}` }
export function dailyInput(enabled: boolean, fullDay: boolean, start: string, end: string): DndWindow | null {
  return enabled ? Object.freeze(fullDay ? { start_minute: 0, end_minute: 1440 } : { start_minute: clockMinute(start), end_minute: clockMinute(end, true) }) : null
}
export function windowDescription(window: DndWindow | null): string {
  if (!window) return '每日免打扰未配置'
  if (window.start_minute === window.end_minute) return `UTC ${minuteClock(window.start_minute)}–${minuteClock(window.end_minute)}（空窗口，不抑制通知）`
  return `UTC ${minuteClock(window.start_minute)}–${minuteClock(window.end_minute)}${window.start_minute > window.end_minute ? '（跨午夜）' : ''}，开始包含、结束不包含`
}
