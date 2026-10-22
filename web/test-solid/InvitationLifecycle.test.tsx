// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { createSignal } from 'solid-js'
import { InvitationList } from '../src/features/workspace/InvitationList'

const api = vi.hoisted(() => ({ listInvitations: vi.fn(), revokeInvitation: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))

const workspaceA = '00000000000000000000000001'
const workspaceB = '00000000000000000000000002'
const invitationId = '00000000000000000000000100'
function row(overrides: Record<string, unknown> = {}) {
  return {
    id: invitationId, workspace_id: workspaceA, email: null, role: 'member' as const, created_by: null,
    max_uses: 1, use_count: 0, expires_at: null, created_at: '2026-06-01T00:00:00Z', revoked_at: null,
    ...overrides,
  }
}
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement {
  const node = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === text)
  if (!node) throw new Error(text)
  return node
}
function mount(view: () => import('solid-js').JSX.Element) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view, container)
  cleanups.push(() => { dispose(); container.remove() })
}
beforeEach(() => {
  vi.resetAllMocks()
  api.listInvitations.mockResolvedValue([row()])
  api.revokeInvitation.mockResolvedValue(undefined)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks() })

describe('invitation creation and revocation lifetimes', () => {
  it('keeps an in-flight revocation when a same-workspace list refresh is requested', async () => {
    let finishRevoke!: () => void
    api.revokeInvitation.mockReturnValueOnce(new Promise<void>((resolve) => { finishRevoke = resolve }))
    const [revision, setRevision] = createSignal(0)
    const onRevoked = vi.fn()
    mount(() => <InvitationList workspaceId={workspaceA} revision={revision()} onRevoked={onRevoked} onAccessLost={() => {}} />)
    await flush()
    button('撤销此邀请').click()
    await flush()
    expect(api.revokeInvitation).toHaveBeenCalledWith(invitationId)
    setRevision(1)
    await flush()
    expect(onRevoked).not.toHaveBeenCalled()
    finishRevoke()
    await flush()
    expect(onRevoked).toHaveBeenCalledWith(invitationId)
    expect(document.body.textContent).toContain('不会移除已经加入的成员')
  })
  it('drops an in-flight revocation when the workspace changes', async () => {
    let finishRevoke!: () => void
    api.revokeInvitation.mockReturnValueOnce(new Promise<void>((resolve) => { finishRevoke = resolve }))
    const [scope, setScope] = createSignal(workspaceA)
    const onRevoked = vi.fn()
    mount(() => <InvitationList workspaceId={scope()} revision={0} onRevoked={onRevoked} onAccessLost={() => {}} />)
    await flush()
    button('撤销此邀请').click()
    await flush()
    setScope(workspaceB)
    await flush()
    finishRevoke()
    await flush()
    expect(onRevoked).not.toHaveBeenCalled()
  })
  it('reports rows already revoked on the server so the parent can fence late create results', async () => {
    api.listInvitations.mockResolvedValueOnce([row({ revoked_at: '2026-06-02T00:00:00Z' })])
    const onRevoked = vi.fn()
    mount(() => <InvitationList workspaceId={workspaceA} revision={0} onRevoked={onRevoked} onAccessLost={() => {}} />)
    await flush()
    expect(onRevoked).toHaveBeenCalledWith(invitationId)
  })
  it('does not report a still-active row as revoked', async () => {
    const onRevoked = vi.fn()
    mount(() => <InvitationList workspaceId={workspaceA} revision={0} onRevoked={onRevoked} onAccessLost={() => {}} />)
    await flush()
    expect(onRevoked).not.toHaveBeenCalled()
  })
  it('reports every revoked row of a bounded page so the parent can fence a capacity overflow', async () => {
    const seqId = (n: number): string => String(n).padStart(26, '0')
    api.listInvitations.mockResolvedValueOnce(Array.from({ length: 33 }, (_, index) => row({
      id: seqId(200 - index), revoked_at: '2026-06-02T00:00:00Z',
    })))
    const onRevoked = vi.fn()
    mount(() => <InvitationList workspaceId={workspaceA} revision={0} onRevoked={onRevoked} onAccessLost={() => {}} />)
    await flush()
    expect(onRevoked).toHaveBeenCalledTimes(33)
    expect(document.querySelectorAll('li')).toHaveLength(33)
  })
  it('never reports revocations from a page a newer refresh already superseded', async () => {
    let finishStale!: (value: ReturnType<typeof row>[]) => void
    api.listInvitations.mockReturnValueOnce(new Promise((resolve) => { finishStale = resolve })).mockResolvedValueOnce([row()])
    const [revision, setRevision] = createSignal(0)
    const onRevoked = vi.fn()
    mount(() => <InvitationList workspaceId={workspaceA} revision={revision()} onRevoked={onRevoked} onAccessLost={() => {}} />)
    await flush()
    setRevision(1)
    await flush()
    expect(api.listInvitations).toHaveBeenCalledTimes(2)
    finishStale([row({ revoked_at: '2026-06-02T00:00:00Z' })])
    await flush()
    expect(onRevoked).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('已撤销')
  })
})
