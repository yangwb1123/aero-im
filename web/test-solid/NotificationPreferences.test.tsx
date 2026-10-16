// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { ApiError } from '../src/api'
import { NotificationPreferencesPanel } from '../src/features/notifications/NotificationPreferencesPanel'
import { RoomNotificationPanel } from '../src/features/notifications/RoomNotificationPanel'
import { accountPreferences, clockMinute, dailyInput, roomPreferences, windowDescription } from '../src/features/notifications/preferences_contracts'
const api = vi.hoisted(() => ({ accountNotificationPreferences: vi.fn(), setDailyDnd: vi.fn(), setNotificationSnooze: vi.fn(), roomNotificationPreferences: vi.fn(), setRoomNotificationMute: vi.fn(), setRoomNotificationLevel: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0'); const actor = id(1); const room = id(2); const workspace = id(3)
const account = () => ({ participant_id: actor, dnd: null, snooze_until: null })
const roomState = () => ({ participant_id: actor, room_id: room, level: 'all', explicit: null, muted: false })
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 35; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement { const node = [...document.querySelectorAll('button')].find((element) => element.textContent?.trim() === text); if (!node) throw new Error(`button missing: ${text}`); return node }
function check(label: string, value: boolean) { const node = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!; node.checked = value; node.dispatchEvent(new Event('change', { bubbles: true })) }
function input(label: string, value: string) { const node = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!; node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })) }
function level(value: string) { const node = document.querySelector<HTMLSelectElement>('select[aria-label="房间通知级别"]')!; node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })) }
function mountAccount() {
  const [participant, setParticipant] = createSignal(actor); const lost = vi.fn(); const element = document.createElement('div'); document.body.append(element)
  const dispose = render(() => <NotificationPreferencesPanel participantId={participant()} onAuthError={lost} />, element); cleanups.push(() => { dispose(); element.remove() }); return { setParticipant, lost, dispose }
}
function mountRoom() {
  const [scope, setScope] = createSignal({ id: room, workspace_id: workspace, kind: 'group' }); const lost = vi.fn(); const element = document.createElement('div'); document.body.append(element)
  const dispose = render(() => <RoomNotificationPanel participantId={actor} room={scope()} onAccessLost={lost} />, element); cleanups.push(() => { dispose(); element.remove() }); return { setScope, lost, dispose }
}
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'confirm').mockReturnValue(true)
  api.accountNotificationPreferences.mockResolvedValue(account()); api.roomNotificationPreferences.mockResolvedValue(roomState())
  api.setDailyDnd.mockImplementation(async (dnd) => ({ participant_id: actor, dnd })); api.setNotificationSnooze.mockImplementation(async (snooze_until) => ({ participant_id: actor, snooze_until }))
  api.setRoomNotificationMute.mockImplementation(async (_room, muted) => ({ participant_id: actor, room_id: room, muted })); api.setRoomNotificationLevel.mockImplementation(async (_room, level) => ({ participant_id: actor, room_id: room, level }))
})
afterEach(() => { cleanups.splice(0).forEach((dispose) => dispose()); vi.restoreAllMocks(); vi.useRealTimers() })
describe('caller-owned notification preferences', () => {
  it('aligns full-day/overnight/empty UTC windows and rejects partial/malformed times', () => {
    expect(clockMinute('24:00', true)).toBe(1440); expect(() => clockMinute('24:00')).toThrow(); expect(() => clockMinute('8:00')).toThrow()
    expect(dailyInput(true, true, '', '')).toEqual({ start_minute: 0, end_minute: 1440 }); expect(windowDescription({ start_minute: 1320, end_minute: 480 })).toContain('跨午夜')
    expect(windowDescription({ start_minute: 600, end_minute: 600 })).toContain('空窗口')
    expect(() => accountPreferences({ ...account(), dnd: { start_minute: 0, end_minute: null } }, actor)).toThrow()
  })
  it('rejects foreign account/room and inconsistent mute-derived fallback rather than guessing', () => {
    expect(() => accountPreferences(account(), id(9))).toThrow(); expect(() => roomPreferences(roomState(), actor, id(9))).toThrow()
    expect(() => roomPreferences({ ...roomState(), muted: true }, actor, room)).toThrow()
    expect(roomPreferences({ ...roomState(), explicit: 'all', muted: true }, actor, room).muted).toBe(true)
  })
  it('does not read or mutate preferences until opened and never marks notifications read', async () => {
    mountAccount(); await flush(); expect(api.accountNotificationPreferences).not.toHaveBeenCalled()
    button('通知偏好').click(); await flush(); expect(api.setDailyDnd).not.toHaveBeenCalled(); expect(api.setNotificationSnooze).not.toHaveBeenCalled()
  })
  it('saves a full-day 0..1440 window without persisting account data to browser storage', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem'); mountAccount(); button('通知偏好').click(); await flush()
    check('启用每日免打扰', true); check('全天每日免打扰', true); button('保存每日免打扰').click(); await flush()
    expect(api.setDailyDnd).toHaveBeenCalledWith({ start_minute: 0, end_minute: 1440 }, expect.any(AbortSignal)); expect(storage).not.toHaveBeenCalled()
  })
  it('invalid input never sends a request or silently clears the daily window', async () => {
    mountAccount(); button('通知偏好').click(); await flush(); check('启用每日免打扰', true); input('每日免打扰开始 UTC', '24:00'); button('保存每日免打扰').click(); await flush()
    expect(api.setDailyDnd).not.toHaveBeenCalled(); expect(document.body.textContent).toContain('仅结束可用')
  })
  it('retries snooze with a frozen original absolute expiry, even after the clock advances', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-06-01T10:00:00Z'))
    api.setNotificationSnooze.mockRejectedValueOnce(new ApiError(0, null, 'lost'))
    mountAccount(); button('通知偏好').click(); await flush(); button('暂停消息通知').click(); await flush()
    const until = api.setNotificationSnooze.mock.calls[0][0]; expect(until).toBe('2026-06-01T10:30:00.000Z')
    await vi.advanceTimersByTimeAsync(60_000); button('重试原通知偏好').click(); await flush()
    expect(api.setNotificationSnooze.mock.calls[1][0]).toBe(until); expect(api.setDailyDnd).not.toHaveBeenCalled()
  })
  it('clears daily DND without clearing a one-off pause', async () => {
    api.accountNotificationPreferences.mockResolvedValue({ ...account(), dnd: { start_minute: 1320, end_minute: 480 }, snooze_until: '2099-06-01T00:00:00Z' })
    mountAccount(); button('通知偏好').click(); await flush(); button('关闭每日免打扰').click(); await flush()
    expect(api.setDailyDnd).toHaveBeenCalledWith(null, expect.any(AbortSignal)); expect(api.setNotificationSnooze).not.toHaveBeenCalled()
  })
  it('preserves an edited daily draft across a background refresh from another device', async () => {
    vi.useFakeTimers(); api.accountNotificationPreferences.mockResolvedValue({ ...account(), dnd: { start_minute: 1320, end_minute: 480 } })
    mountAccount(); button('通知偏好').click(); await flush(); input('每日免打扰开始 UTC', '23:00')
    api.accountNotificationPreferences.mockResolvedValue({ ...account(), dnd: { start_minute: 1200, end_minute: 420 } }); await vi.advanceTimersByTimeAsync(15_000); await flush()
    expect(document.querySelector<HTMLInputElement>('input[aria-label="每日免打扰开始 UTC"]')?.value).toBe('23:00')
    expect(document.querySelector('.notification-saved-state')?.textContent).toContain('20:00')
  })
  it('ignores late old-account writes and closes even if normal draft confirmation refuses', async () => {
    let finish!: (value: unknown) => void; api.setNotificationSnooze.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = mountAccount(); button('通知偏好').click(); await flush(); button('暂停消息通知').click(); await flush()
    vi.mocked(window.confirm).mockReturnValue(false); view.setParticipant(id(9)); finish({ participant_id: actor, snooze_until: '2099-01-01T00:00:00Z' }); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull(); expect(api.setNotificationSnooze.mock.calls[0][1].aborted).toBe(true)
  })
  it('uses account denial to clear saved state and never applies a foreign response', async () => {
    api.accountNotificationPreferences.mockRejectedValue(new ApiError(401, null, 'revoked')); const view = mountAccount(); button('通知偏好').click(); await flush()
    expect(view.lost).toHaveBeenCalled(); expect(document.querySelector('.notification-saved-state')).toBeNull()
    expect(button('暂停消息通知').matches(':disabled')).toBe(true)
  })
  it('room mute and level are independent confirmed settings with scope-bound echoes', async () => {
    api.roomNotificationPreferences.mockResolvedValue({ ...roomState(), explicit: 'all', muted: true })
    mountRoom(); button('房间通知').click(); await flush(); expect(document.body.textContent).toContain('已静音')
    button('取消房间静音').click(); await flush(); expect(api.setRoomNotificationMute).toHaveBeenCalledWith(room, false, expect.any(AbortSignal)); expect(api.setRoomNotificationLevel).not.toHaveBeenCalled()
  })
  it('retries a fixed room level after unknown result without automatically overwriting remote settings', async () => {
    api.setRoomNotificationLevel.mockRejectedValueOnce(new ApiError(0, null, 'lost'))
    mountRoom(); button('房间通知').click(); await flush(); level('none'); button('保存房间通知级别').click(); await flush()
    button('刷新房间通知核对').click(); await flush(); expect(api.setRoomNotificationLevel).toHaveBeenCalledTimes(1)
    level('all'); button('重试原房间通知设置').click(); await flush(); expect(api.setRoomNotificationLevel.mock.calls[1][1]).toBe('none')
  })
  it('clears revoked room preferences and forces the existing room-loss path', async () => {
    const view = mountRoom(); button('房间通知').click(); await flush(); api.roomNotificationPreferences.mockRejectedValue(new ApiError(403, null, 'removed'))
    button('刷新房间通知核对').click(); await flush(); expect(view.lost).toHaveBeenCalledWith(room, expect.any(ApiError)); expect(document.querySelector('.notification-saved-state')).toBeNull()
  })
  it('does not apply old-room results to a new workspace/room', async () => {
    let finish!: (value: unknown) => void; api.roomNotificationPreferences.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = mountRoom(); button('房间通知').click(); await flush(); view.setScope({ id: id(8), workspace_id: id(9), kind: 'group' }); finish(roomState()); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull(); expect(view.lost).not.toHaveBeenCalled()
  })
  it('bounds background work and releases all timers/reads on disposal', async () => {
    vi.useFakeTimers(); const view = mountRoom(); button('房间通知').click(); await flush()
    api.roomNotificationPreferences.mockReturnValue(new Promise(() => {})); const calls = api.roomNotificationPreferences.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000); expect(api.roomNotificationPreferences).toHaveBeenCalledTimes(calls + 1)
    view.dispose(); expect(vi.getTimerCount()).toBe(0)
    expect(api.roomNotificationPreferences.mock.calls.at(-1)?.[1].aborted).toBe(true)
  })
})
