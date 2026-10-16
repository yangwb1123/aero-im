// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { ApiError } from '../src/api'
import { WorkspaceNotificationPanel } from '../src/features/notifications/WorkspaceNotificationPanel'
import { workspacePreferences } from '../src/features/notifications/preferences_contracts'
const api = vi.hoisted(() => ({ workspaceNotificationPreferences: vi.fn(), setWorkspaceNotificationMute: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0')
const actor = id(1); const workspace = id(2)
const state = (muted = false) => ({ participant_id: actor, workspace_id: workspace, muted })
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 35; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)
  if (!element) throw new Error(`missing button ${text}`)
  return element
}
function mount() {
  const [scope, setScope] = createSignal({ id: workspace, name: 'Team', slug: 'team', created_by: actor, created_at: '2026-01-01T00:00:00Z' })
  const [owner, setOwner] = createSignal(actor)
  const lost = vi.fn(); const host = document.createElement('div'); document.body.append(host)
  const dispose = render(() => <WorkspaceNotificationPanel workspace={scope()} participantId={owner()} onAccessLost={lost} />, host)
  cleanups.push(() => { dispose(); host.remove() })
  return { setScope, setOwner, lost, dispose }
}
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'confirm').mockReturnValue(true)
  api.workspaceNotificationPreferences.mockResolvedValue(state())
  api.setWorkspaceNotificationMute.mockImplementation(async (_workspace, muted) => state(muted))
})
afterEach(() => { cleanups.splice(0).forEach((cleanup) => cleanup()); vi.restoreAllMocks(); vi.useRealTimers() })

describe('independent workspace notification mute', () => {
  it('rejects foreign owner/tenant or malformed status without inferring access', () => {
    expect(() => workspacePreferences(state(), id(3), workspace)).toThrow()
    expect(() => workspacePreferences(state(), actor, id(3))).toThrow()
    expect(() => workspacePreferences({ ...state(), muted: 1 }, actor, workspace)).toThrow()
  })
  it('loads only after explicit opening and changes only the workspace setting', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    mount(); await flush(); expect(api.workspaceNotificationPreferences).not.toHaveBeenCalled()
    button('工作区通知').click(); await flush(); expect(document.body.textContent).toContain('未静音')
    button('静音当前工作区').click(); await flush()
    expect(api.setWorkspaceNotificationMute).toHaveBeenCalledWith(workspace, true, expect.any(AbortSignal))
    expect(document.body.textContent).toContain('不隐藏消息'); expect(storage).not.toHaveBeenCalled()
  })
  it('confirmation cancellation sends no mutation', async () => {
    mount(); button('工作区通知').click(); await flush(); vi.mocked(window.confirm).mockReturnValue(false)
    button('静音当前工作区').click(); await flush(); expect(api.setWorkspaceNotificationMute).not.toHaveBeenCalled()
  })
  it('keeps the original boolean on manual retry after a committed response loss', async () => {
    api.setWorkspaceNotificationMute.mockRejectedValueOnce(new ApiError(0, null, 'lost'))
    mount(); button('工作区通知').click(); await flush(); button('静音当前工作区').click(); await flush()
    api.workspaceNotificationPreferences.mockResolvedValue(state(true))
    button('刷新工作区静音核对').click(); await flush()
    expect(api.setWorkspaceNotificationMute).toHaveBeenCalledTimes(1)
    button('重试原工作区静音').click(); await flush()
    expect(api.setWorkspaceNotificationMute.mock.calls[1].slice(0, 2)).toEqual([workspace, true])
  })
  it('treats a foreign write echo as unknown instead of confirming it', async () => {
    api.setWorkspaceNotificationMute.mockResolvedValue({ ...state(true), workspace_id: id(8) })
    mount(); button('工作区通知').click(); await flush(); button('静音当前工作区').click(); await flush()
    expect(document.body.textContent).toContain('结果未确认'); expect(button('重试原工作区静音')).toBeTruthy()
  })
  it('forces scope cleanup despite a refused normal close confirmation and aborts late writes', async () => {
    let finish!: (value: unknown) => void
    api.setWorkspaceNotificationMute.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = mount(); button('工作区通知').click(); await flush(); button('静音当前工作区').click(); await flush()
    vi.mocked(window.confirm).mockReturnValue(false); view.setScope({ id: id(8), name: 'Other', slug: 'other', created_by: actor, created_at: '2026-01-01T00:00:00Z' })
    finish(state(true)); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull()
    expect(api.setWorkspaceNotificationMute.mock.calls[0][2].aborted).toBe(true)
    expect(view.lost).not.toHaveBeenCalled()
  })
  it('clears denied settings and requests current workspace access revalidation', async () => {
    api.workspaceNotificationPreferences.mockRejectedValue(new ApiError(401, null, 'deleted'))
    const view = mount(); button('工作区通知').click(); await flush()
    expect(document.querySelector('.notification-saved-state')).toBeNull(); expect(view.lost).toHaveBeenCalled()
    expect(button('静音当前工作区').matches(':disabled')).toBe(true)
  })
  it('clears prior account data rather than loading it for a new caller', async () => {
    const view = mount(); button('工作区通知').click(); await flush(); view.setOwner(id(8)); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull()
    expect(api.workspaceNotificationPreferences).toHaveBeenCalledTimes(1)
  })
  it('polls only visible opened settings, does not stack reads and drains timers on disposal', async () => {
    vi.useFakeTimers(); const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const view = mount(); button('工作区通知').click(); await flush()
    await vi.advanceTimersByTimeAsync(30_000); expect(api.workspaceNotificationPreferences).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false); api.workspaceNotificationPreferences.mockReturnValue(new Promise(() => {}))
    document.dispatchEvent(new Event('visibilitychange')); await flush(); await vi.advanceTimersByTimeAsync(60_000)
    expect(api.workspaceNotificationPreferences).toHaveBeenCalledTimes(2)
    view.dispose(); expect(api.workspaceNotificationPreferences.mock.calls[1][1].aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})
