// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { WorkspacePanel } from '../src/features/workspace/WorkspacePanel'
import { DirectoryPanel } from '../src/features/workspace/DirectoryPanel'
import { acceptedInvitation, directoryPage, invitationToken, membershipList, workspaceList } from '../src/features/workspace/contracts'
import type { DirectoryEntry, Room } from '../src/api'
import { saveScopePreference } from '../src/core/cache/scope_preference'
import { createMemoryStorage } from '../test-support/memory_storage'

const api = vi.hoisted(() => ({
  listWorkspaces: vi.fn(), listWorkspaceMembers: vi.fn(), workspaceMembership: vi.fn(), createWorkspace: vi.fn(),
  directory: vi.fn(), createInvitation: vi.fn(), acceptInvitation: vi.fn(),
  openDm: vi.fn(), addRoomMember: vi.fn(), listInvitations: vi.fn(), revokeInvitation: vi.fn(),
}))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))

const wsA = { id: 'workspace-a', name: 'Acme', slug: 'acme', created_by: 'me' }
const wsB = { id: 'workspace-b', name: 'Beta', slug: 'beta' }
const bob: DirectoryEntry = { participant_id: 'bob', display_name: 'Bob', kind: 'human', title: 'Engineer' }
const room: Room = { id: 'room-a', workspace_id: wsA.id, kind: 'channel', name: 'Launch' }
const cleanups: Array<() => void> = []

async function flush(): Promise<void> { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
function mount(view: () => import('solid-js').JSX.Element): HTMLElement {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view, container)
  cleanups.push(() => { dispose(); container.remove() })
  return container
}
function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  if (!result) throw new Error(`missing button: ${label}`)
  return result
}
function input(label: string, value: string): HTMLInputElement {
  const result = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  if (!result) throw new Error(`missing input: ${label}`)
  result.value = value
  result.dispatchEvent(new Event('input', { bubbles: true }))
  return result
}
function submit(control: HTMLInputElement): void {
  control.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}
function panel(scope = wsA.id) {
  const [workspaceId, setWorkspaceId] = createSignal(scope)
  const select = vi.fn(async (id: string) => { setWorkspaceId(id); return true })
  const openRoom = vi.fn(async () => true)
  const members = vi.fn()
  mount(() => <WorkspacePanel participantId="me" workspaceId={workspaceId} currentRoom={room}
    onSelectWorkspace={select} onOpenRoom={openRoom} onMembers={members} />)
  return { workspaceId, setWorkspaceId, select, openRoom, members }
}
async function openPanel(): Promise<void> { button('工作区与成员').click(); await flush() }

beforeEach(() => {
  vi.resetAllMocks()
  api.listInvitations.mockResolvedValue([])
  api.listWorkspaces.mockResolvedValue([wsA, wsB])
  api.workspaceMembership.mockImplementation(async (id: string) => ({ workspace_id: id, participant_id: 'me', role: 'owner' }))
  api.directory.mockResolvedValue([bob])
  window.history.replaceState(null, '', '/')
})
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); window.history.replaceState(null, '', '/') })

describe('workspace contracts', () => {
  it('rejects invalid and mis-scoped data instead of authorizing by metadata', () => {
    expect(() => workspaceList({})).toThrow()
    expect(() => workspaceList([{ id: '', name: 'Bad', slug: 'bad' }])).toThrow()
    expect(() => membershipList([{ workspace_id: wsB.id, participant_id: 'me', role: 'owner' }], wsA.id)).toThrow()
    expect(() => directoryPage([{ ...bob, title: {} }])).toThrow()
    expect(() => directoryPage(Array(51).fill(bob))).toThrow()
    expect(() => acceptedInvitation({ workspace_id: wsA.id, role: 'owner', already_accepted: true })).toThrow()
  })
  it('parses raw tokens and fragment/legacy links, rejecting unrelated URLs', () => {
    expect(invitationToken('  secret-token  ')).toBe('secret-token')
    expect(invitationToken('https://im.example/#invite=secret%2Ftoken')).toBe('secret/token')
    expect(invitationToken('https://im.example/invite/secret-token')).toBe('secret-token')
    expect(() => invitationToken('https://im.example/settings')).toThrow()
  })
})

describe('workspace onboarding and directory', () => {
  it('uses the current member role, not created_by, to expose invitation controls', async () => {
    api.workspaceMembership.mockResolvedValue({ workspace_id: wsA.id, participant_id: 'me', role: 'member' })
    panel()
    await openPanel()
    expect(document.body.textContent).not.toContain('生成邀请链接')
    expect(document.body.textContent).not.toContain('工作区审计')
    expect(api.directory).toHaveBeenCalledWith(wsA.id, '', 0)
    expect(document.body.textContent).toContain('Bob')
  })
  it('creates a scoped invitation and produces a working fragment link without persisting its token', async () => {
    api.createInvitation.mockResolvedValue({ id: 'invite-1', token: 'secret/token', invite_url: '/invite/secret', expires_at: '2026-12-01T00:00:00Z' })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    expect(api.createInvitation).toHaveBeenCalledWith(wsA.id)
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请链接"]')?.value)
      .toBe(`${window.location.origin}/#invite=secret%2Ftoken`)
    button('关闭').click()
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
  })
  it('redeems a fragment invitation explicitly, removes only that fragment key, and selects the returned workspace', async () => {
    window.history.replaceState(null, '', '/?keep=1#invite=secret-token&other=keep')
    api.acceptInvitation.mockResolvedValue({ workspace_id: wsB.id, role: 'member', already_accepted: false, membership_created: true, membership_active: true })
    const view = panel()
    await flush()
    button('接受邀请').click()
    await flush()
    expect(api.acceptInvitation).toHaveBeenCalledWith('secret-token')
    expect(view.workspaceId()).toBe(wsB.id)
    expect(window.location.search).toBe('?keep=1')
    expect(window.location.hash).toBe('#other=keep')
  })
  it('does not claim rejoining or switch workspace when a prior redemption lost membership', async () => {
    api.acceptInvitation.mockResolvedValue({ workspace_id: wsB.id, role: 'member', already_accepted: true, membership_created: false, membership_active: false })
    const view = panel()
    await openPanel()
    submit(input('邀请 token 或链接', 'old-token'))
    await flush()
    expect(document.body.textContent).toContain('成员资格已移除')
    expect(view.select).not.toHaveBeenCalled()
    expect(view.workspaceId()).toBe(wsA.id)
  })
  it('validates and creates a workspace, then refreshes effective access before selecting it', async () => {
    const view = panel()
    await openPanel()
    input('工作区名称', 'New Team')
    submit(input('工作区标识', 'NOT VALID'))
    await flush()
    expect(api.createWorkspace).not.toHaveBeenCalled()
    api.createWorkspace.mockResolvedValue(wsB)
    input('工作区名称', ' Beta ')
    submit(input('工作区标识', 'beta'))
    await flush()
    expect(api.createWorkspace).toHaveBeenCalledWith(' Beta ', 'beta')
    expect(view.workspaceId()).toBe(wsB.id)
  })
  it('drops late directory responses after a workspace switch', async () => {
    let resolveOld!: (value: DirectoryEntry[]) => void
    api.directory.mockImplementation((id: string) => id === wsA.id
      ? new Promise((resolve) => { resolveOld = resolve }) : Promise.resolve([{ ...bob, display_name: 'Beta Bob' }]))
    const view = panel()
    await openPanel()
    view.setWorkspaceId(wsB.id)
    await flush()
    resolveOld([{ ...bob, display_name: 'Old private name' }])
    await flush()
    expect(document.body.textContent).toContain('Beta Bob')
    expect(document.body.textContent).not.toContain('Old private name')
    expect(view.members).toHaveBeenLastCalledWith([{ ...bob, display_name: 'Beta Bob' }])
  })
  it('opens the server-returned DM and confirms a captured room-member grant', async () => {
    const dm = { id: 'dm-1', kind: 'direct', workspace_id: '00000000000000000000000000' }
    api.openDm.mockResolvedValue(dm)
    api.addRoomMember.mockResolvedValue(undefined)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const warning = vi.spyOn(console, 'warn')
    const view = panel()
    await openPanel()
    const add = document.querySelector<HTMLButtonElement>('button[aria-label="添加 Bob 至当前房间"]')!
    add.click()
    await flush()
    expect(api.addRoomMember).toHaveBeenCalledWith(room.id, bob.participant_id)
    document.querySelector<HTMLButtonElement>('button[aria-label="与 Bob 私聊"]')!.click()
    await flush()
    expect(api.openDm).toHaveBeenCalledWith(bob.participant_id)
    expect(view.openRoom).toHaveBeenCalledWith(dm)
    expect(warning.mock.calls).not.toContainEqual([expect.stringContaining('computations created outside')])
  })
  it('keeps the controlled workspace selected after options are recreated by refresh', async () => {
    const zero = { ...wsA, id: '00000000000000000000000000' }
    const other = { ...wsB, id: '00000000000000000000000002' }
    api.listWorkspaces.mockResolvedValue([other, zero])
    const [revision, refresh] = createSignal(0)
    mount(() => <WorkspacePanel participantId="00000000000000000000000001" workspaceId={() => zero.id} refreshRevision={revision()}
      onSelectWorkspace={async () => true} onOpenRoom={async () => true} onMembers={() => {}} />)
    await flush()
    expect(document.querySelector<HTMLSelectElement>('[aria-label=切换工作区]')!.value).toBe(zero.id)
    api.listWorkspaces.mockResolvedValue([{ ...other }, { ...zero }]); refresh(1); await flush()
    expect(document.querySelector<HTMLSelectElement>('[aria-label=切换工作区]')!.value).toBe(zero.id)
  })
  it('validates a stored workspace against the current effective list before restoring it', async () => {
    const previous = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', { configurable: true, value: createMemoryStorage() })
    try {
      saveScopePreference('00000000000000000000000001', '00000000000000000000000002')
      const zero = { ...wsA, id: '00000000000000000000000000' }; api.listWorkspaces.mockResolvedValue([zero])
      const select = vi.fn().mockResolvedValue(true)
      mount(() => <WorkspacePanel participantId="00000000000000000000000001" workspaceId={() => ''}
        onSelectWorkspace={select} onOpenRoom={async () => true} onMembers={() => {}} />)
      await flush(); expect(select).toHaveBeenCalledWith(zero.id, false)
    } finally { if (previous) Object.defineProperty(window, 'localStorage', previous); else Reflect.deleteProperty(window, 'localStorage') }
  })
  it('rechecks effective tenant access while closed and forces removal without draft confirmation', async () => {
    vi.useFakeTimers()
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const view = panel(); await flush()
    api.listWorkspaces.mockResolvedValue([wsB])
    await vi.advanceTimersByTimeAsync(15_000); await flush()
    expect(view.select).toHaveBeenCalledWith(wsB.id, true)
    expect(view.workspaceId()).toBe(wsB.id)
    expect(window.confirm).not.toHaveBeenCalled()
  })
  it('does not accumulate background authorization checks while a response is pending', async () => {
    vi.useFakeTimers(); panel(); await flush()
    let finish!: (value: typeof wsA[]) => void
    api.listWorkspaces.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await vi.advanceTimersByTimeAsync(45_000); await flush()
    expect(api.listWorkspaces).toHaveBeenCalledTimes(2)
    finish([wsA, wsB]); await flush()
    await vi.advanceTimersByTimeAsync(15_000); await flush()
    expect(api.listWorkspaces).toHaveBeenCalledTimes(3)
  })
  it('keeps directory pages bounded and encodes the next page of the applied search', async () => {
    api.directory.mockResolvedValue(Array.from({ length: 50 }, (_, i) => ({ ...bob, participant_id: `person-${i}` })))
    mount(() => <DirectoryPanel workspaceId={wsA.id} participantId="me" onMembers={() => {}} onOpenRoom={async () => true} />)
    await flush()
    submit(input('搜索成员姓名', '  Alice  '))
    await flush()
    button('下一页成员').click()
    await flush()
    expect(api.directory).toHaveBeenLastCalledWith(wsA.id, 'Alice', 50)
    expect(document.querySelectorAll('.directory-list li')).toHaveLength(50)
  })
})
