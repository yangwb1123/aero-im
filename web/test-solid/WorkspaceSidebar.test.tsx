// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { __getBodyScrollLockCount } from '@iris-ui-kit/solid'
import { createNavigationDrawer } from '../src/core/ui/createNavigationDrawer'
import { WorkspaceSidebar } from '../src/features/workspace/WorkspaceSidebar'
import type { Room } from '../src/api'

const api = vi.hoisted(() => ({ listWorkspaces: vi.fn(), workspaceMembership: vi.fn(), directory: vi.fn(), listWorkspaceMembers: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const workspace = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', name: 'Team', slug: 'team' }
const other = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const me = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
const roomA: Room = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAY', workspace_id: workspace.id, kind: 'group', name: 'Room A' }
const roomB: Room = { ...roomA, id: '01ARZ3NDEKTSV4RRFFQ69G5FAZ', name: 'Room B' }
let small = false
const mediaListeners = new Set<() => void>()
const cleanups: Array<() => void> = []
async function flush(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve() }
async function frames(): Promise<void> { await flush(); await vi.advanceTimersByTimeAsync(40); await flush() }
function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll<HTMLButtonElement>('button')].find((row) => row.textContent?.trim() === label)
  if (!result) throw new Error(`Missing button: ${label}`)
  return result
}
function resize(next: boolean): void { small = next; for (const notify of mediaListeners) notify() }
function mount(compact = true) {
  small = compact
  const root = document.createElement('div'); document.body.append(root)
  const [scope, setScope] = createSignal(workspace.id)
  const [currentRoom, setCurrentRoom] = createSignal<Room | undefined>(roomA)
  const [rooms, setRooms] = createSignal([roomA, roomB])
  const select = vi.fn((id: string) => { setCurrentRoom(rooms().find((room) => room.id === id)); return true })
  const changeScope = vi.fn(async (id: string, force?: boolean) => { setScope(id); if (force) { setRooms([]); setCurrentRoom(undefined) }; return true })
  const create = vi.fn(async () => true)
  const dispose = render(() => {
    const navigation = createNavigationDrawer()
    return <>
      <header inert={navigation.active()}><button ref={navigation.setTrigger} aria-controls={navigation.contentId}
        aria-expanded={navigation.active()} onClick={() => navigation.open()}>Open navigation</button></header>
      <WorkspaceSidebar participantId={me} workspaceId={scope} refreshRevision={0} currentRoom={currentRoom()}
        rooms={rooms()} loading={false} creating={false} counts={new Map([[roomB.id, 2]])} navigation={navigation}
        onSelectWorkspace={changeScope} onOpenRoom={async () => true} onMembers={() => {}} onViewParticipant={() => {}}
        onSelectRoom={select} onCreateRoom={create} onRefresh={() => {}} />
      <main inert={navigation.active()}><button>Background action</button></main>
    </>
  }, root)
  const unmount = (): void => { dispose(); root.remove() }
  cleanups.push(unmount)
  return { root, setScope, select, changeScope, create, unmount,
    panel: root.querySelector<HTMLElement>('[data-navigation-panel]')!, trigger: button('Open navigation') }
}
beforeEach(() => {
  vi.useFakeTimers(); vi.resetAllMocks(); mediaListeners.clear(); small = false
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.stubGlobal('matchMedia', () => ({ get matches() { return small }, media: '(max-width: 620px)',
    addEventListener: (_: string, fn: () => void) => mediaListeners.add(fn), removeEventListener: (_: string, fn: () => void) => mediaListeners.delete(fn) }))
  api.listWorkspaces.mockResolvedValue([workspace])
  api.workspaceMembership.mockImplementation(async (id: string) => ({ workspace_id: id, participant_id: me, role: 'member' }))
  api.directory.mockResolvedValue([]); api.listWorkspaceMembers.mockResolvedValue([])
})
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('persistent responsive workspace navigation', () => {
  it('has one desktop owner and exposes the current room and unread meaning', async () => {
    const view = mount(false); await flush()
    expect(view.panel.hidden).toBe(false); expect(view.panel.getAttribute('role')).toBeNull()
    expect(view.root.querySelectorAll('.workspace-controls')).toHaveLength(1)
    expect(view.root.querySelector('[aria-current="page"]')?.textContent).toContain('Room A')
    expect(view.root.querySelector('.room-item:last-child')?.textContent).toContain('2 未读')
    expect(api.listWorkspaces).toHaveBeenCalledTimes(1)
  })
  it('hides the mobile surface without disposing its owner or loading it twice', async () => {
    const view = mount(); await flush(); const select = view.panel.querySelector('select')
    expect(view.panel.hidden).toBe(true); expect(view.trigger.getAttribute('aria-expanded')).toBe('false')
    expect(view.trigger.getAttribute('aria-controls')).toBe(view.panel.id)
    for (let i = 0; i < 3; i++) { view.trigger.click(); await frames(); button('关闭工作区与房间').click(); await frames() }
    expect(view.panel.querySelector('select')).toBe(select); expect(api.listWorkspaces).toHaveBeenCalledTimes(1)
    expect(__getBodyScrollLockCount()).toBe(0)
  })
  it('takes focus, locks scroll and makes background controls inert while open', async () => {
    const view = mount(); await flush(); view.trigger.focus(); view.trigger.click(); await frames()
    expect(view.panel.hidden).toBe(false); expect(view.panel.getAttribute('aria-modal')).toBe('true')
    expect(view.panel.querySelector(`#${view.panel.getAttribute('aria-labelledby')}`)?.textContent).toBe('工作区与房间')
    expect(document.activeElement).toBe(button('关闭工作区与房间'))
    // Solid sets the standard property; jsdom does not reflect inert to attributes.
    expect(view.root.querySelector<HTMLElement>('main')?.inert).toBe(true)
    expect(view.root.querySelector<HTMLElement>('header')?.inert).toBe(true)
    expect(document.body.style.overflow).toBe('hidden'); expect(__getBodyScrollLockCount()).toBe(1)
  })
  it('wraps Tab and Shift+Tab rather than reaching the background', async () => {
    const view = mount(); view.trigger.click(); await frames()
    const first = button('关闭工作区与房间'); const last = view.panel.querySelector<HTMLButtonElement>('.room-item:last-child')!
    last.focus(); const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }); last.dispatchEvent(forward)
    expect(forward.defaultPrevented).toBe(true); expect(document.activeElement).toBe(first)
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
    expect(document.activeElement).toBe(last)
  })
  it('ignores composing Escape but dismisses Escape and restores the opener', async () => {
    const view = mount(); view.trigger.focus(); view.trigger.click(); await frames()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true })); expect(view.panel.hidden).toBe(false)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await frames()
    expect(view.panel.hidden).toBe(true); expect(document.activeElement).toBe(view.trigger)
    expect(view.root.querySelector<HTMLElement>('main')?.inert).toBe(false); expect(__getBodyScrollLockCount()).toBe(0)
  })
  it('dismisses the backdrop without clearing room creation input or sending', async () => {
    const view = mount(); view.trigger.click(); await frames(); view.root.querySelector<HTMLButtonElement>('[aria-label="新建房间"]')!.click()
    const field = view.panel.querySelector<HTMLInputElement>('[aria-label="新房间名称"]')!
    field.value = 'Unsent room'; field.dispatchEvent(new Event('input', { bubbles: true }))
    view.root.querySelector('.navigation-backdrop')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); await frames()
    expect(view.panel.hidden).toBe(true); view.trigger.click(); await frames()
    expect(view.panel.querySelector<HTMLInputElement>('[aria-label="新房间名称"]')!.value).toBe('Unsent room'); expect(view.create).not.toHaveBeenCalled()
  })
  it('closes only after an accepted room selection, not a rejected draft confirmation', async () => {
    const view = mount(); view.select.mockReturnValueOnce(false); view.trigger.click(); await frames()
    view.panel.querySelector<HTMLButtonElement>('.room-item:last-child')!.click(); expect(view.panel.hidden).toBe(false)
    view.panel.querySelector<HTMLButtonElement>('.room-item:last-child')!.click(); await frames()
    expect(view.select).toHaveBeenLastCalledWith(roomB.id); expect(view.panel.hidden).toBe(true)
    expect(view.panel.querySelector('[aria-current="page"]')?.textContent).toContain('Room B')
  })
  it('does not let a late create completion clear a different workspace form', async () => {
    const view = mount(); let resolve!: (result: boolean) => void
    view.create.mockImplementationOnce(() => new Promise<boolean>((done) => { resolve = done }))
    view.trigger.click(); await frames(); view.root.querySelector<HTMLButtonElement>('[aria-label="新建房间"]')!.click()
    let field = view.panel.querySelector<HTMLInputElement>('[aria-label="新房间名称"]')!
    field.value = 'Old team'; field.dispatchEvent(new Event('input', { bubbles: true }))
    view.panel.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })); await flush()
    view.setScope(other); await flush(); expect(view.panel.querySelector('form')).toBeNull()
    view.root.querySelector<HTMLButtonElement>('[aria-label="新建房间"]')!.click()
    field = view.panel.querySelector<HTMLInputElement>('[aria-label="新房间名称"]')!
    field.value = 'New team'; field.dispatchEvent(new Event('input', { bubbles: true })); resolve(true); await flush()
    expect(field.value).toBe('New team'); expect(view.panel.querySelector('form')).not.toBeNull()
  })
  it('crosses desktop/mobile breakpoints without remounting or keeping a stale lock', async () => {
    const view = mount(); await flush(); const select = view.panel.querySelector<HTMLSelectElement>('select')!
    view.trigger.click(); await frames(); resize(false); await frames()
    expect(view.panel.hidden).toBe(false); expect(view.panel.getAttribute('role')).toBeNull()
    expect(document.activeElement).toBe(view.panel.querySelector('[aria-current="page"]'))
    expect(__getBodyScrollLockCount()).toBe(0); expect(view.panel.querySelector('select')).toBe(select)
    select.focus(); resize(true); await frames()
    expect(view.panel.hidden).toBe(true); expect(document.activeElement).toBe(view.trigger); expect(api.listWorkspaces).toHaveBeenCalledTimes(1)
  })
  it('yields focus/Escape/scroll ownership to a child Iris modal and resumes navigation', async () => {
    const view = mount(); view.trigger.click(); await frames(); const management = button('工作区与成员')
    management.focus(); management.click(); await frames()
    const child = document.querySelector<HTMLElement>('.workspace-dialog')!
    expect(view.panel.inert).toBe(true); expect(view.panel.getAttribute('aria-modal')).toBeNull()
    expect(child.contains(document.activeElement)).toBe(true); expect(__getBodyScrollLockCount()).toBe(2)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await frames()
    expect(document.querySelector('.workspace-dialog')).toBeNull(); expect(view.panel.hidden).toBe(false)
    expect(view.panel.inert).toBe(false); expect(document.activeElement).toBe(management); expect(__getBodyScrollLockCount()).toBe(1)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await frames()
    expect(view.panel.hidden).toBe(true); expect(__getBodyScrollLockCount()).toBe(0)
  })
  it('keeps effective-access rechecks alive while the drawer is closed', async () => {
    const view = mount(); await flush(); api.listWorkspaces.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(15_000); await flush()
    expect(view.panel.hidden).toBe(true); expect(view.changeScope).toHaveBeenCalledWith('', true)
    expect(view.panel.querySelector('.room-item')).toBeNull()
  })
  it('releases polling, observer, media listeners and scroll lock on disposal', async () => {
    const view = mount(); view.trigger.click(); await frames(); const calls = api.listWorkspaces.mock.calls.length
    expect(mediaListeners.size).toBe(1); expect(__getBodyScrollLockCount()).toBe(1)
    view.unmount(); await vi.advanceTimersByTimeAsync(60_000); await flush()
    expect(mediaListeners.size).toBe(0); expect(__getBodyScrollLockCount()).toBe(0); expect(api.listWorkspaces).toHaveBeenCalledTimes(calls)
    resize(false); await frames(); expect(document.querySelector('[data-navigation-panel]')).toBeNull()
  })
})
