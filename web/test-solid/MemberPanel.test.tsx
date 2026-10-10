// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { MemberPanel, rosterPage } from '../src/features/workspace/MemberPanel'
import { ApiError } from '../src/api'
import type { WorkspaceRole } from '../src/api'

const api = vi.hoisted(() => ({ workspaceMembership: vi.fn(), listWorkspaceMembers: vi.fn(), changeWorkspaceMemberRole: vi.fn(), removeWorkspaceMember: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const ws = '01J00000000000000000000001'
const other = '01J00000000000000000000002'
const me = '01J00000000000000000000003'
const bob = '01J00000000000000000000004'
const row = (id = bob, role: WorkspaceRole = 'member') => ({ workspace_id: ws, participant_id: id, role, joined_at: '2026-01-01T00:00:00Z', display_name: id === me ? 'Me' : 'Bob', kind: 'human', effective_access: true })
const cleanups: Array<() => void> = []
const flush = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
const button = (text: string): HTMLButtonElement => {
  const element = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)
  if (!element) throw new Error(`missing button: ${text}`)
  return element
}
function mount() {
  const [workspace, setWorkspace] = createSignal(ws)
  const onRole = vi.fn(); const onAccessLost = vi.fn()
  const root = document.createElement('div'); document.body.append(root)
  const dispose = render(() => <MemberPanel workspaceId={workspace()} participantId={me} onRole={onRole} onAccessLost={onAccessLost} />, root)
  cleanups.push(() => { dispose(); root.remove() })
  return { setWorkspace, onRole, onAccessLost }
}
async function open() { button('成员角色与移除').click(); await flush() }
async function change(role: string) {
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Bob的工作区角色"]')!
  select.value = role; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  api.workspaceMembership.mockImplementation(async (id) => ({ workspace_id: id, participant_id: me, role: 'owner' }))
  api.listWorkspaceMembers.mockResolvedValue([row()])
  api.changeWorkspaceMemberRole.mockResolvedValue(undefined)
  api.removeWorkspaceMember.mockResolvedValue(undefined)
})
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('current Solid member governance', () => {
  it('rejects over-budget, wrong-tenant, duplicate and non-advancing roster pages', () => {
    expect(() => rosterPage(Array(51).fill(row()), ws)).toThrow()
    expect(() => rosterPage([row()], other)).toThrow()
    expect(() => rosterPage([row(), row()], ws)).toThrow()
    expect(() => rosterPage([row()], ws, bob)).toThrow()
    expect(() => rosterPage([{ ...row(), effective_access: undefined }], ws)).toThrow()
  })
  it('gets owner authority independently of a page that excludes the actor, and sends expected role', async () => {
    const mounted = mount(); await open(); await change('admin')
    expect(api.workspaceMembership).toHaveBeenCalledWith(ws)
    expect(mounted.onRole).toHaveBeenCalledWith('owner')
    expect(api.changeWorkspaceMemberRole).toHaveBeenCalledWith(ws, bob, 'admin', 'member')
  })
  it('admins cannot manage owners or grant owner, and Owner has no self-leave button', async () => {
    api.workspaceMembership.mockResolvedValue({ workspace_id: ws, participant_id: me, role: 'admin' })
    api.listWorkspaceMembers.mockResolvedValue([row(me, 'admin'), row(bob, 'owner')])
    mount(); await open()
    expect(document.querySelector('[data-member-id="' + bob + '"] select')).toBeNull()
    expect(document.querySelector('option[value=owner]')).toBeNull()
    expect(button('离开工作区')).toBeTruthy()
    api.workspaceMembership.mockResolvedValue({ workspace_id: ws, participant_id: me, role: 'owner' })
    api.listWorkspaceMembers.mockResolvedValue([row(me, 'owner')])
    button('刷新成员核对').click(); await flush()
    expect([...document.querySelectorAll('button')].some((node) => node.textContent === '离开工作区')).toBe(false)
  })
  it('does not optimistically demote the last owner, retry conflicts automatically, or suppress server protection', async () => {
    api.changeWorkspaceMemberRole.mockRejectedValue(new ApiError(409, null, 'transfer ownership before demoting the final owner'))
    api.listWorkspaceMembers.mockResolvedValue([row(bob, 'owner')])
    mount(); await open(); await change('member')
    expect(document.querySelector('[role=alert]')?.textContent).toContain('transfer ownership')
    expect(api.changeWorkspaceMemberRole).toHaveBeenCalledTimes(1)
    expect(document.querySelector('select')?.value).toBe('owner')
    expect([...document.querySelectorAll('button')].some((node) => node.textContent === '原成员操作重试')).toBe(false)
  })
  it('unknown results retain immutable target/input/old role across refreshed rows', async () => {
    api.changeWorkspaceMemberRole.mockRejectedValueOnce(new ApiError(0, null, 'lost response'))
    mount(); await open(); await change('admin')
    api.listWorkspaceMembers.mockResolvedValue([row(bob, 'admin')])
    button('刷新成员核对').click(); await flush()
    button('原成员操作重试').click(); await flush()
    expect(api.changeWorkspaceMemberRole.mock.calls).toEqual([[ws, bob, 'admin', 'member'], [ws, bob, 'admin', 'member']])
    expect(window.confirm).toHaveBeenCalledTimes(2)
  })
  it('self leave clears rows and notifies the existing workspace selection boundary', async () => {
    api.workspaceMembership.mockResolvedValue({ workspace_id: ws, participant_id: me, role: 'member' })
    api.listWorkspaceMembers.mockResolvedValue([row(me)])
    const mounted = mount(); await open(); button('离开工作区').click(); await flush()
    expect(api.removeWorkspaceMember).toHaveBeenCalledWith(ws, me, 'member')
    expect(mounted.onAccessLost).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-member-id]')).toBeNull()
  })
  it('authorization loss clears private rows and retry state', async () => {
    api.changeWorkspaceMemberRole.mockRejectedValue(new ApiError(403, null, 'role revoked'))
    const mounted = mount(); await open(); await change('admin')
    expect(mounted.onAccessLost).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-member-id]')).toBeNull()
  })
  it('ignores a previous tenant response after switching and closing', async () => {
    let finish!: (value: unknown) => void
    api.listWorkspaceMembers.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const mounted = mount(); await open(); mounted.setWorkspace(other); await flush()
    finish([row()]); await flush()
    expect(document.querySelector('[data-member-id]')).toBeNull()
    button('收起成员角色').click(); await flush()
    expect(document.querySelector('ul.member-list')).toBeNull()
  })
  it('polls only while visible/open and releases its timer at unmount', async () => {
    vi.useFakeTimers(); mount(); await open()
    await vi.advanceTimersByTimeAsync(15_000); await flush()
    expect(api.listWorkspaceMembers).toHaveBeenCalledTimes(2)
    button('收起成员角色').click(); await flush()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(api.listWorkspaceMembers).toHaveBeenCalledTimes(2)
    for (const cleanup of cleanups.splice(0)) cleanup()
    expect(vi.getTimerCount()).toBe(0)
  })
})
