import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createNotificationNavigation } from '../src/features/notifications/navigation'
const api = vi.hoisted(() => ({ messageContext: vi.fn() }))
vi.mock('../src/api', () => ({ api }))
const id = (n: number): string => String(n).padStart(26, '0')
const context = { workspace_id: id(2), target: { id: id(3), room_id: id(4), sender_id: id(5), blocks: [] }, messages: [], has_more: false }
function setup() {
  let workspace = id(10); let room = id(11)
  const select = vi.fn(async (w: string, r: string) => { workspace = w; room = r; return true })
  const locate = vi.fn().mockResolvedValue(true); const selected = vi.fn()
  const navigate = createNotificationNavigation({ workspaceId: () => workspace, roomId: () => room, select, locate, selected, disposed: () => false })
  return { navigate, select, locate, selected, move: () => { room = id(12) } }
}
beforeEach(() => { vi.resetAllMocks(); api.messageContext.mockResolvedValue(context) })
describe('notification cross-scope navigation', () => {
  it('uses authoritative workspace context then a second fresh message locator', async () => {
    const view = setup(); expect(await view.navigate(id(3), id(4), () => true)).toBe(true)
    expect(view.select).toHaveBeenCalledWith(id(2), id(4)); expect(view.locate).toHaveBeenCalledWith(id(3), expect.any(Function))
  })
  it('cannot guess the owning tenant or navigate a mismatched notification message', async () => {
    const view = setup(); api.messageContext.mockResolvedValueOnce({ ...context, workspace_id: undefined })
    expect(await view.navigate(id(3), id(4), () => true)).toBe(false)
    expect(await view.navigate(id(3), id(99), () => true)).toBe(false); expect(view.select).not.toHaveBeenCalled()
  })
  it('does not navigate after the inbox closes or after a user changes rooms during lookup', async () => {
    const view = setup(); expect(await view.navigate(id(3), id(4), () => false)).toBe(false)
    api.messageContext.mockImplementationOnce(async () => { view.move(); return context })
    expect(await view.navigate(id(3), id(4), () => true)).toBe(false); expect(view.select).not.toHaveBeenCalled()
  })
  it('passes cancellation into the asynchronous fresh locator after a successful switch', async () => {
    const view = setup(); let active = true
    view.locate.mockImplementation(async (_id: string, stillActive: () => boolean) => { active = false; return stillActive() })
    expect(await view.navigate(id(3), id(4), () => active)).toBe(false)
  })
  it('does not bypass a declined switch or revive deleted/recalled source content', async () => {
    const view = setup(); view.select.mockResolvedValue(false)
    expect(await view.navigate(id(3), id(4), () => true)).toBe(false); expect(view.locate).not.toHaveBeenCalled()
    api.messageContext.mockResolvedValueOnce({ ...context, target: { ...context.target, recalled_at: '2026-06-01T00:00:00Z' } })
    expect(await view.navigate(id(3), id(4), () => true)).toBe(false); expect(view.select).toHaveBeenCalledTimes(1)
  })
  it('keeps a workspace-search intent in the selected workspace and exact original control', async () => {
    const view = setup()
    const origin = document.createElement('button')
    document.body.append(origin)
    try {
      expect(await view.navigate(id(3), id(4), () => true, { expectedWorkspace: id(10), origin })).toBe(false)
      expect(view.select).not.toHaveBeenCalled()
      api.messageContext.mockResolvedValue({ ...context, workspace_id: id(10) })
      expect(await view.navigate(id(3), id(4), () => true, { expectedWorkspace: id(10), origin })).toBe(true)
      expect(view.select).toHaveBeenCalledWith(id(10), id(4))
      expect(view.locate).toHaveBeenCalledWith(id(3), expect.any(Function), origin)
      const fence = view.locate.mock.calls[0][1]
      origin.remove()
      expect(fence()).toBe(false)
    } finally { origin.remove() }
  })
})
