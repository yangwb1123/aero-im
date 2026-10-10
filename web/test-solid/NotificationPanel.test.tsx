import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { NotificationPanel } from '../src/features/notifications/NotificationPanel'
const api = vi.hoisted(() => ({ notificationCount: vi.fn(), listNotifications: vi.fn(), readNotifications: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0')
const row = (n: number) => ({ id: id(n), participant_id: id(1), room_id: id(2), message_id: id(3), kind: 'mention', created_at: '2026-06-01T00:00:00Z', read_at: null, importance_score: .9 })
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement { const node = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text); if (!node) throw new Error(text); return node }
function mount() {
  const navigate = vi.fn().mockResolvedValue(true)
  const handlers = new Map<string, () => void>(); const release = vi.fn()
  const container = document.createElement('div'); document.body.append(container)
  const dispose = render(() => <NotificationPanel participantId={id(1)} onOpenMessage={navigate} subscribe={(event, callback) => { handlers.set(event, callback); return release }} />, container)
  cleanups.push(() => { dispose(); container.remove() })
  document.querySelector<HTMLButtonElement>('[aria-label="通知收件箱"]')!.click()
  return { navigate, handlers, release, dispose }
}
beforeEach(() => { vi.resetAllMocks(); api.notificationCount.mockResolvedValue({ unread: 2 }); api.listNotifications.mockResolvedValue([row(20)]); api.readNotifications.mockResolvedValue({ updated: 1 }); vi.spyOn(window, 'confirm').mockReturnValue(true) })
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })
describe('caller-private notification inbox', () => {
  it('loads without changing notification, message or delivery read state', async () => {
    mount(); await flush(); expect(document.body.textContent).toContain('未读'); expect(api.readNotifications).not.toHaveBeenCalled()
  })
  it('requires the parent fresh-authorization navigation and does not read on opening a message', async () => {
    const view = mount(); await flush(); button('打开原消息').click(); await flush()
    expect(view.navigate).toHaveBeenCalledWith(id(3), id(2), expect.any(Function)); expect(api.readNotifications).not.toHaveBeenCalled()
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
  it('shows a revoked navigation as an error rather than a cached message', async () => {
    const view = mount(); view.navigate.mockResolvedValue(false); await flush(); button('打开原消息').click(); await flush()
    expect(document.body.textContent).toContain('权限/消息状态已变化')
    expect(document.querySelector('[role=dialog]')).not.toBeNull()
  })
  it('marks exactly the selected notification IDs and no implicit all flag', async () => {
    mount(); await flush(); button('标记这一页已读').click(); await flush()
    expect(api.readNotifications).toHaveBeenCalledWith([id(20)]); expect(document.body.textContent).toContain('不会更改消息阅读或投递游标')
  })
  it('fails closed for another recipient and a non-progressing cursor', async () => {
    api.listNotifications.mockResolvedValueOnce([{ ...row(20), participant_id: id(9) }])
    mount(); await flush(); expect(document.body.textContent).toContain('接收人或游标无效'); expect(document.querySelector('li')).toBeNull()
    api.listNotifications.mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => row(100 - i))).mockResolvedValueOnce([row(51)])
    button('刷新 / 最新通知').click(); await flush(); button('更早通知').click(); await flush()
    expect(api.listNotifications).toHaveBeenLastCalledWith(false, id(51)); expect(document.body.textContent).toContain('游标无效')
  })
  it('ignores late inbox contents after close and keeps a bounded page window', async () => {
    let finish!: (value: ReturnType<typeof row>[]) => void
    api.listNotifications.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    mount(); button('关闭').click(); finish([row(20)]); await flush()
    expect(document.querySelector('[data-notification-id]')).toBeNull()
  })
  it('does not replace inbox rows mid-navigation or erase an operation error on background refresh', async () => {
    vi.useFakeTimers()
    const view = mount(); await flush()
    let finish!: (value: boolean) => void
    view.navigate.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    button('打开原消息').click(); await flush()
    view.handlers.get('notify')!(); await vi.advanceTimersByTimeAsync(500)
    expect(api.listNotifications).toHaveBeenCalledTimes(1)
    finish(false); await flush()
    view.handlers.get('notify')!(); await vi.advanceTimersByTimeAsync(500); await flush()
    expect(api.listNotifications).toHaveBeenCalledTimes(2)
    expect(document.body.textContent).toContain('权限/消息状态已变化')
  })
  it('debounces existing notify/open events and unsubscribes on disposal', async () => {
    vi.useFakeTimers(); const view = mount(); await flush()
    view.handlers.get('notify')!(); view.handlers.get('notify')!(); await vi.advanceTimersByTimeAsync(500)
    expect(api.listNotifications).toHaveBeenCalledTimes(2)
    view.dispose(); expect(view.release).toHaveBeenCalledTimes(2)
    const calls = api.notificationCount.mock.calls.length; await vi.advanceTimersByTimeAsync(60000)
    expect(api.notificationCount).toHaveBeenCalledTimes(calls)
  })
})
