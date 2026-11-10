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
  const [counts, setCounts] = createSignal<ReadonlyMap<string, number>>(new Map([[roomB.id, 2]]))
  const [loading, setLoading] = createSignal(false)
  const select = vi.fn((id: string) => { setCurrentRoom(rooms().find((room) => room.id === id)); return true })
  const changeScope = vi.fn(async (id: string, force?: boolean) => { setScope(id); if (force) { setRooms([]); setCurrentRoom(undefined) }; return true })
  const create = vi.fn(async () => true)
  const dispose = render(() => {
    const navigation = createNavigationDrawer()
    return <>
      <header inert={navigation.active()}><button ref={navigation.setTrigger} aria-controls={navigation.contentId}
        aria-expanded={navigation.active()} onClick={() => navigation.open()}>Open navigation</button></header>
      <WorkspaceSidebar participantId={me} workspaceId={scope} refreshRevision={0} currentRoom={currentRoom()}
        rooms={rooms()} loading={loading()} creating={false} counts={counts()} navigation={navigation}
        onSelectWorkspace={changeScope} onOpenRoom={async () => true} onMembers={() => {}} onViewParticipant={() => {}}
        onSelectRoom={select} onCreateRoom={create} onRefresh={() => {}} />
      <main inert={navigation.active()}><button>Background action</button></main>
    </>
  }, root)
  const unmount = (): void => { dispose(); root.remove() }
  cleanups.push(unmount)
  return { root, setScope, setRooms, setCurrentRoom, setCounts, setLoading, select, changeScope, create, unmount,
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

function searchRooms(value: string): HTMLInputElement {
  const field = document.querySelector<HTMLInputElement>('[aria-label="搜索房间"]')!
  field.focus(); field.value = value; field.dispatchEvent(new Event('input', { bubbles: true }))
  return field
}
function roomNames(root: HTMLElement): string[] {
  return [...root.querySelectorAll('.room-item strong')].map((row) => row.textContent ?? '')
}

describe('room discovery within the current workspace', () => {
  it('groups existing rooms with Chinese labels without inventing or requesting rooms', async () => {
    const view = mount(false); await flush()
    const channel = { ...roomA, id: 'channel', kind: 'channel', name: '产品频道' }
    const direct = { ...roomA, id: 'direct', kind: 'direct', name: '小林' }
    const unknown = { ...roomA, id: 'unknown', kind: 'future-kind', name: '兼容会话' }
    view.setRooms([roomA, direct, channel, unknown]); await flush()
    expect([...view.panel.querySelectorAll('.room-group')].map((group) => group.getAttribute('aria-label')))
      .toEqual(['频道', '群聊', '私聊', '其他会话'])
    expect(roomNames(view.panel)).toEqual(['产品频道', 'Room A', '小林', '兼容会话'])
    expect(view.panel.querySelector('.room-list')?.textContent).not.toMatch(/channel|direct|group|future-kind/)
    expect(view.select).not.toHaveBeenCalled(); expect(api.listWorkspaces).toHaveBeenCalledTimes(1)
  })

  it('searches Chinese names and normalized whitespace/case locally and preserves the current selection', async () => {
    const view = mount(false); await flush()
    view.setRooms([{ ...roomA, name: '产品 设计评审' }, { ...roomB, name: 'Release TEAM' }]); await flush()
    const field = searchRooms('　产品  评审　'); await flush()
    expect(roomNames(view.panel)).toEqual(['产品 设计评审'])
    searchRooms(' ｒｅｌｅａｓｅ team '); await flush()
    expect(roomNames(view.panel)).toEqual(['Release TEAM'])
    expect(view.panel.querySelector('.room-filter-current')?.textContent).toContain('产品 设计评审')
    expect(view.select).not.toHaveBeenCalled(); expect(api.listWorkspaces).toHaveBeenCalledTimes(1)
    button('显示当前房间').click(); await flush()
    expect(field.value).toBe(''); expect(document.activeElement).toBe(field)
    expect(view.panel.querySelector('[aria-current="page"]')?.textContent).toContain('产品 设计评审')
    searchRooms('  \t　'); await flush()
    expect(roomNames(view.panel)).toHaveLength(2)
    expect(view.panel.querySelector('.room-filter-clear')).toBeNull()
  })

  it('combines unread and name filters, explains hidden selection and distinguishes empty results', async () => {
    const view = mount(false); await flush()
    button('未读').click(); await flush()
    expect(button('未读').getAttribute('aria-pressed')).toBe('true')
    expect(roomNames(view.panel)).toEqual(['Room B'])
    expect(view.panel.querySelector('.room-filter-current')?.textContent).toContain('Room A')
    searchRooms('Room A'); await flush()
    expect(view.panel.textContent).toContain('没有匹配的房间')
    expect(view.panel.textContent).toContain('切换到全部房间')
    button('全部').click(); await flush()
    expect(roomNames(view.panel)).toEqual(['Room A'])
    button('清除筛选').click(); button('未读').click(); view.setCounts(new Map()); await flush()
    expect(view.panel.textContent).toContain('暂无未读房间')
    expect(view.panel.textContent).not.toContain('还没有可显示的房间')
    button('查看全部房间').click(); await flush()
    expect(roomNames(view.panel)).toHaveLength(2); expect(view.select).not.toHaveBeenCalled()
  })

  it('resets both filters on workspace changes and does not display a removed selected room', async () => {
    const view = mount(false); await flush()
    searchRooms('Room B'); button('未读').click(); await flush()
    view.setScope(other); view.setRooms([{ ...roomA, id: 'new-room', workspace_id: other, name: '新团队' }]); await flush()
    expect(view.panel.querySelector<HTMLInputElement>('[aria-label="搜索房间"]')!.value).toBe('')
    expect(button('全部').getAttribute('aria-pressed')).toBe('true')
    expect(roomNames(view.panel)).toEqual(['新团队'])
    expect(view.panel.querySelector('.room-filter-current')).toBeNull()
    expect(view.select).not.toHaveBeenCalled()
  })

  it('offers the existing create form from the empty state without sending or escaping mobile focus', async () => {
    const view = mount(); view.setRooms([]); view.setCurrentRoom(undefined); await flush()
    view.trigger.focus(); view.trigger.click(); await frames()
    expect(view.panel.textContent).toContain('还没有可显示的房间')
    button('创建第一个房间').click(); await frames()
    const field = view.panel.querySelector<HTMLInputElement>('[aria-label="新房间名称"]')!
    expect(document.activeElement).toBe(field); expect(view.create).not.toHaveBeenCalled()
    field.value = '新项目'; field.dispatchEvent(new Event('input', { bubbles: true }))
    view.panel.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush()
    expect(view.create).toHaveBeenCalledExactlyOnceWith('group', '新项目')
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await frames()
    expect(document.activeElement).toBe(view.trigger); expect(__getBodyScrollLockCount()).toBe(0)
  })

  it('shows loading instead of an empty result and guides users without a workspace', async () => {
    const view = mount(false); await flush(); view.setRooms([]); view.setLoading(true); await flush()
    expect(view.panel.textContent).toContain('正在加载房间')
    expect(view.panel.textContent).not.toContain('还没有可显示的房间')
    view.setLoading(false); view.setScope(''); await flush()
    expect(view.panel.textContent).toContain('先选择一个工作区')
    expect(view.panel.querySelector<HTMLButtonElement>('[aria-label="新建房间"]')!.disabled).toBe(true)
    expect(view.panel.textContent).not.toContain('创建第一个房间')
  })

  it('keeps mobile search focus through filtering and restores it when clearing the empty result', async () => {
    const view = mount(); view.trigger.click(); await frames()
    const field = searchRooms('找不到的房间'); await flush()
    expect(document.activeElement).toBe(field); expect(view.panel.hidden).toBe(false)
    button('查看全部房间').focus(); button('查看全部房间').click(); await flush()
    expect(document.activeElement).toBe(field); expect(roomNames(view.panel)).toHaveLength(2)
    expect(view.root.querySelectorAll('.workspace-controls')).toHaveLength(1)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await frames()
    expect(document.activeElement).toBe(view.trigger); expect(api.listWorkspaces).toHaveBeenCalledTimes(1)
  })

  it('keeps keyboard focus in mobile navigation when a live unread update removes its focused room', async () => {
    const view = mount(); view.trigger.click(); await frames(); button('未读').click(); await flush()
    const row = view.panel.querySelector<HTMLButtonElement>('.room-item')!
    row.focus(); expect(document.activeElement).toBe(row)
    view.setCounts(new Map()); await flush()
    expect(document.activeElement).toBe(view.panel.querySelector('[aria-label="搜索房间"]'))
    expect(view.panel.hidden).toBe(false); expect(view.select).not.toHaveBeenCalled()
    expect(__getBodyScrollLockCount()).toBe(1)
  })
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
