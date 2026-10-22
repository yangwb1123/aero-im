// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { WorkspacePanel } from '../src/features/workspace/WorkspacePanel'
import { DirectoryPanel } from '../src/features/workspace/DirectoryPanel'
import { acceptedInvitation, directoryPage, invitationToken, membershipList, workspaceList } from '../src/features/workspace/contracts'
import { ApiError, type DirectoryEntry, type Room } from '../src/api'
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
function selectOption(label: string, value: string): HTMLSelectElement {
  const result = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)
  if (!result) throw new Error(`missing select: ${label}`)
  result.value = value
  result.dispatchEvent(new Event('change', { bubbles: true }))
  return result
}
const ulid = (n: number): string => `01J${String(n).padStart(23, '0')}`
const invitationRow = (id: string, revoked_at: string | null = null, workspace_id = wsA.id) => ({
  id, workspace_id, email: null, role: 'member' as const, created_by: null,
  max_uses: 1, use_count: 0, expires_at: null, created_at: '2026-06-01T00:00:00Z', revoked_at,
})
const createdView = (id: string, token: string) => ({ id, token, invite_url: `/invite/${id}`, expires_at: '2026-10-23T00:00:00Z' })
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
  it('creates a scoped invitation from the fixed default options and shows the server expiry', async () => {
    api.createInvitation.mockResolvedValue({ id: 'invite-1', token: 'secret/token', invite_url: '/invite/secret', expires_at: '2026-12-01T00:00:00Z' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    panel()
    await openPanel()
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请使用次数"]')?.value).toBe('1')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请有效期"]')?.value).toBe('72')
    button('生成邀请链接').click()
    await flush()
    expect(api.createInvitation).toHaveBeenCalledWith(wsA.id, { maxUses: 1, expiresInHours: 72 })
    const summary = String(confirm.mock.calls[0]?.[0] ?? '')
    expect(summary).toContain('member')
    expect(summary).toContain('1 次')
    expect(summary).toContain('72 小时')
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请链接"]')?.value)
      .toBe(`${window.location.origin}/#invite=secret%2Ftoken`)
    expect(document.querySelector('time')?.textContent).toBe('2026-12-01T00:00:00Z')
    expect(JSON.stringify({ ...window.localStorage })).not.toContain('secret/token')
    button('收起邀请链接').click()
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('secret/token')
    expect(document.body.textContent).not.toContain('secret%2Ftoken')
  })
  it('confirms the chosen use count and expiry before sending that fixed snapshot', async () => {
    api.createInvitation.mockResolvedValue({ id: 'invite-2', token: 'chosen-token', invite_url: '/invite/chosen', expires_at: '2026-10-20T00:00:00Z' })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    panel()
    await openPanel()
    selectOption('邀请使用次数', '2')
    selectOption('邀请有效期', '24')
    button('生成邀请链接').click()
    await flush()
    expect(api.createInvitation).toHaveBeenCalledWith(wsA.id, { maxUses: 2, expiresInHours: 24 })
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    const summary = String(confirm.mock.calls[0]?.[0] ?? '')
    expect(summary).toContain('member')
    expect(summary).toContain('2 次')
    expect(summary).toContain('24 小时')
    expect(summary).not.toContain('owner')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请使用次数"]')?.value).toBe('2')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请有效期"]')?.value).toBe('24')
  })
  it('does not send an invitation when the confirmation is cancelled', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    panel()
    await openPanel()
    selectOption('邀请使用次数', '2')
    button('生成邀请链接').click()
    await flush()
    expect(confirm).toHaveBeenCalledOnce()
    expect(api.createInvitation).not.toHaveBeenCalled()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
  })
  it('keeps the chosen inputs and warns about duplicates when the creation outcome is unknown', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.createInvitation.mockRejectedValueOnce(new ApiError(0, null, 'lost response'))
    api.createInvitation.mockResolvedValueOnce({ id: 'invite-3', token: 'after-unknown', invite_url: '/invite/after', expires_at: '2026-10-21T00:00:00Z' })
    panel()
    await openPanel()
    selectOption('邀请使用次数', '2')
    selectOption('邀请有效期', '24')
    button('生成邀请链接').click()
    await flush()
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    expect(api.listInvitations.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请使用次数"]')?.value).toBe('2')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请有效期"]')?.value).toBe('24')
    const alert = document.querySelector('[role=alert]')?.textContent ?? ''
    expect(alert).toContain('未确认')
    expect(alert).toContain('可能重复')
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    await flush()
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    button('生成邀请链接').click()
    await flush()
    expect(api.createInvitation).toHaveBeenCalledTimes(2)
    const message = String(confirm.mock.calls.at(-1)?.[0] ?? '')
    expect(message).toContain('上次创建结果未确认')
    expect(message).toContain('可能重复')
    expect(api.createInvitation).toHaveBeenLastCalledWith(wsA.id, { maxUses: 2, expiresInHours: 24 })
  })
  it('treats a malformed success response as unknown instead of rendering a token', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.createInvitation.mockResolvedValueOnce({ id: 'invite-bad', token: '', invite_url: '', expires_at: '2026-10-21T00:00:00Z' })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.querySelector('[role=alert]')?.textContent ?? '').toContain('未确认')
  })
  it('drops a late invitation response after a workspace switch and restores the defaults', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finish!: (value: { id: string; token: string; invite_url: string; expires_at: string }) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const view = panel()
    await openPanel()
    selectOption('邀请使用次数', '2')
    button('生成邀请链接').click()
    await flush()
    view.setWorkspaceId(wsB.id)
    await flush()
    finish({ id: 'invite-late', token: 'late-secret', invite_url: '/invite/late', expires_at: '2026-10-22T00:00:00Z' })
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('late-secret')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请使用次数"]')?.value).toBe('1')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请有效期"]')?.value).toBe('72')
  })
  it('clears the displayed plaintext when invitation administration is lost', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.createInvitation.mockResolvedValueOnce({ id: 'invite-authority', token: 'authority-secret', invite_url: '/invite/authority', expires_at: '2026-10-22T00:00:00Z' })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).not.toBeNull()
    api.listInvitations.mockRejectedValueOnce(new ApiError(403, null, 'revoked'))
    button('刷新邀请 / 最新页').click()
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('authority-secret')
  })
  it('clears the one-time link when its invitation is revoked from the list', async () => {
    const invitationId = '01J00000000000000000000000'
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.listInvitations.mockResolvedValue([{ id: invitationId, workspace_id: wsA.id, email: null, role: 'member' as const,
      created_by: null, max_uses: 1, use_count: 0, expires_at: null, created_at: '2026-06-01T00:00:00Z', revoked_at: null }])
    api.revokeInvitation.mockResolvedValue(undefined)
    api.createInvitation.mockResolvedValueOnce({ id: invitationId, token: 'revoked-secret', invite_url: '/invite/revoked', expires_at: '2026-10-22T00:00:00Z' })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).not.toBeNull()
    button('撤销此邀请').click()
    await flush()
    expect(api.revokeInvitation).toHaveBeenCalledWith(invitationId)
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('revoked-secret')
  })
  it('never reveals a late creation response after the same invitation was revoked in the list', async () => {
    const invitationId = '01J00000000000000000000000'
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finish!: (value: { id: string; token: string; invite_url: string; expires_at: string }) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    let revokedAt: string | null = null
    api.listInvitations.mockImplementation(async () => [{ id: invitationId, workspace_id: wsA.id, email: null, role: 'member' as const,
      created_by: null, max_uses: 1, use_count: 0, expires_at: null, created_at: '2026-06-01T00:00:00Z', revoked_at: revokedAt }])
    api.revokeInvitation.mockImplementation(async () => { revokedAt = '2026-06-02T00:00:00Z' })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    button('撤销此邀请').click()
    await flush()
    expect(api.revokeInvitation).toHaveBeenCalledWith(invitationId)
    expect(document.body.textContent).toContain('已撤销')
    finish({ id: invitationId, token: 'late-secret', invite_url: '/invite/late', expires_at: '2026-10-22T00:00:00Z' })
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('late-secret')
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('明文链接不再展示')
  })
  it('keeps an in-flight revocation effective when a creation response refreshes the list', async () => {
    const invitationId = '01J00000000000000000000000'
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: { id: string; token: string; invite_url: string; expires_at: string }) => void
    let finishRevoke!: () => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    api.revokeInvitation.mockReturnValueOnce(new Promise<void>((resolve) => { finishRevoke = resolve }))
    let revokedAt: string | null = null
    api.listInvitations.mockImplementation(async () => [{ id: invitationId, workspace_id: wsA.id, email: null, role: 'member' as const,
      created_by: null, max_uses: 1, use_count: 0, expires_at: null, created_at: '2026-06-01T00:00:00Z', revoked_at: revokedAt }])
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    button('撤销此邀请').click()
    await flush()
    finishCreate({ id: invitationId, token: 'same-secret', invite_url: '/invite/same', expires_at: '2026-10-22T00:00:00Z' })
    await flush()
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请链接"]')?.value).toContain('same-secret')
    revokedAt = '2026-06-02T00:00:00Z'
    finishRevoke()
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('same-secret')
  })
  it('drops a late creation response after invitation administration is lost', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finish!: (value: { id: string; token: string; invite_url: string; expires_at: string }) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    api.listInvitations.mockRejectedValueOnce(new ApiError(403, null, 'revoked'))
    button('刷新邀请 / 最新页').click()
    await flush()
    finish({ id: 'invite-late-authority', token: 'authority-late', invite_url: '/invite/late', expires_at: '2026-10-22T00:00:00Z' })
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('authority-late')
  })
  it('never re-displays a late creation response after the revocation fence overflowed a full page', async () => {
    const invitationId = ulid(900)
    const history = Array.from({ length: 49 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    const revokedPage = [invitationRow(invitationId, '2026-06-03T00:00:00Z'), ...history]
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let rows = [invitationRow(invitationId)]
    let released = false
    let postReleaseReads = 0
    api.listInvitations.mockImplementation(async () => {
      if (!released) return rows
      postReleaseReads += 1
      // Only the single bounded recheck may answer; a later refresh must not be able to
      // hide a transient leak by clearing the plaintext afterwards.
      return postReleaseReads === 1 ? revokedPage : new Promise<never>(() => {})
    })
    api.revokeInvitation.mockImplementation(async () => { rows = revokedPage })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    button('撤销此邀请').click()
    await flush()
    expect(api.revokeInvitation).toHaveBeenCalledWith(invitationId)
    expect(document.body.textContent).toContain('已撤销')
    released = true
    finishCreate(createdView(invitationId, 'overflow-secret'))
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('overflow-secret')
    expect(document.body.textContent).toContain('明文链接不再展示')
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
  })
  it('keeps a revoked in-flight invitation fenced when the overflow crosses an older page', async () => {
    const invitationId = ulid(900)
    const page1 = [
      invitationRow(invitationId, '2026-06-03T00:00:00Z'),
      ...Array.from({ length: 30 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z')),
      ...Array.from({ length: 19 }, (_, index) => invitationRow(ulid(600 - index))),
    ]
    const page2 = [invitationRow(ulid(500), '2026-06-02T00:00:00Z'), invitationRow(ulid(499), '2026-06-02T00:00:00Z')]
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let rows = [invitationRow(invitationId)]
    let released = false
    api.listInvitations.mockImplementation(async (_workspace: string, before?: string) => {
      if (released) return page1
      if (before) return page2
      return rows
    })
    api.revokeInvitation.mockImplementation(async () => { rows = page1; })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    button('撤销此邀请').click()
    await flush()
    button('更早邀请').click()
    await flush()
    expect(api.listInvitations).toHaveBeenLastCalledWith(wsA.id, ulid(582))
    released = true
    finishCreate(createdView(invitationId, 'paged-secret'))
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('paged-secret')
    expect(document.body.textContent).toContain('明文链接不再展示')
  })
  it('still shows the first plaintext when historical revocations stay inside the fence', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 32 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    const page = [invitationRow(invitationId), ...revoked]
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    api.listInvitations.mockResolvedValue(page)
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    finishCreate(createdView(invitationId, 'bounded-secret'))
    await flush()
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请链接"]')?.value).toContain('bounded-secret')
  })
  it('rechecks the exact invitation once after a fence overflow and still shows an active first token', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 33 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    const page = [invitationRow(invitationId), ...revoked]
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    api.listInvitations.mockResolvedValue(page)
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    const callsBefore = api.listInvitations.mock.calls.length
    finishCreate(createdView(invitationId, 'rechecked-secret'))
    await flush()
    expect(api.listInvitations.mock.calls[callsBefore]).toEqual([wsA.id])
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请链接"]')?.value).toContain('rechecked-secret')
    expect(document.body.textContent).not.toContain('未能与撤销记录核对')
  })
  it('withholds the plaintext when the post-overflow recheck fails', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 33 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let verification = false
    api.listInvitations.mockImplementation(async () => {
      if (verification) { verification = false; throw new ApiError(0, null, 'lost recheck') }
      return [invitationRow(invitationId), ...revoked]
    })
    panel()
    await openPanel()
    selectOption('邀请使用次数', '2')
    selectOption('邀请有效期', '24')
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    verification = true
    finishCreate(createdView(invitationId, 'unchecked-secret'))
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('unchecked-secret')
    expect(document.body.textContent).toContain('未能与撤销记录核对')
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请使用次数"]')?.value).toBe('2')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请有效期"]')?.value).toBe('24')
  })
  it('withholds the plaintext when the post-overflow page omits the exact invitation', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 33 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let released = false
    api.listInvitations.mockImplementation(async () => (released ? [invitationRow(ulid(800))] : [invitationRow(invitationId), ...revoked]))
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    released = true
    finishCreate(createdView(invitationId, 'omitted-secret'))
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('omitted-secret')
    expect(document.body.textContent).toContain('未能与撤销记录核对')
  })
  it('drops a post-overflow recheck that lands after a workspace switch', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 33 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let pendingRecheck: ((rows: ReturnType<typeof invitationRow>[]) => void) | undefined
    let verification = false
    api.listInvitations.mockImplementation(async (workspace: string) => {
      if (workspace !== wsA.id) return []
      if (verification) {
        verification = false
        return new Promise<ReturnType<typeof invitationRow>[]>((resolve) => { pendingRecheck = resolve })
      }
      return [invitationRow(invitationId), ...revoked]
    })
    const view = panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    selectOption('邀请使用次数', '2')
    button('刷新邀请 / 最新页').click()
    await flush()
    verification = true
    finishCreate(createdView(invitationId, 'switched-secret'))
    await flush()
    view.setWorkspaceId(wsB.id)
    await flush()
    pendingRecheck?.([invitationRow(invitationId), ...revoked])
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('switched-secret')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="邀请使用次数"]')?.value).toBe('1')
  })
  it('never shows the token when the invitation is revoked while the post-overflow recheck is in flight', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 33 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let pendingRecheck: ((rows: ReturnType<typeof invitationRow>[]) => void) | undefined
    let verification = false
    let heldRevoked = false
    api.listInvitations.mockImplementation(async () => {
      if (verification) {
        verification = false
        return new Promise<ReturnType<typeof invitationRow>[]>((resolve) => { pendingRecheck = resolve })
      }
      if (heldRevoked) return [invitationRow(invitationId, '2026-06-04T00:00:00Z')]
      return [invitationRow(invitationId), ...revoked]
    })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    verification = true
    finishCreate(createdView(invitationId, 'midflight-secret'))
    await flush()
    heldRevoked = true
    button('刷新邀请 / 最新页').click()
    await flush()
    // The recheck read landed before that revocation; the exact ID now in the fence wins.
    pendingRecheck?.([invitationRow(invitationId), ...revoked])
    await flush()
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('midflight-secret')
    expect(document.body.textContent).toContain('明文链接不再展示')
  })
  it('fences a revocation observed between a fast-path create decision and its install', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 32 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let finishRefresh!: (rows: ReturnType<typeof invitationRow>[]) => void
    let reads = 0
    api.listInvitations.mockImplementation(() => {
      reads += 1
      if (reads === 1) return Promise.resolve([])
      if (reads === 2) return new Promise<ReturnType<typeof invitationRow>[]>((resolve) => { finishRefresh = resolve })
      // Suspend later refreshes: a transient re-display must not be cleared before it is observed.
      return new Promise<never>(() => {})
    })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    // Create first, revocation page second, in one task: classification returns 'active'
    // synchronously, then the page pushes the target plus 32 others until the FIFO evicts it.
    finishCreate(createdView(invitationId, 'interleaved-secret'))
    finishRefresh([invitationRow(invitationId, '2026-06-03T00:00:00Z'), ...revoked])
    await flush()
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('interleaved-secret')
    expect(document.body.textContent).toContain('明文链接不再展示')
  })
  it('rechecks the exact invitation when the revocation page lands before the late create response', async () => {
    const invitationId = ulid(900)
    const revoked = Array.from({ length: 32 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    const page = [invitationRow(invitationId, '2026-06-03T00:00:00Z'), ...revoked]
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let finishRefresh!: (rows: ReturnType<typeof invitationRow>[]) => void
    let reads = 0
    api.listInvitations.mockImplementation(() => {
      reads += 1
      if (reads === 1) return Promise.resolve([])
      if (reads === 2) return new Promise<ReturnType<typeof invitationRow>[]>((resolve) => { finishRefresh = resolve })
      if (reads === 3) return Promise.resolve(page)
      return new Promise<never>(() => {})
    })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    // The revocation page is applied first and evicts the target; the late create then has to
    // consult exactly one bounded newest page instead of trusting the churned FIFO.
    finishRefresh(page)
    finishCreate(createdView(invitationId, 'ordered-secret'))
    await flush()
    expect(api.listInvitations.mock.calls[2]).toEqual([wsA.id])
    expect(api.createInvitation).toHaveBeenCalledTimes(1)
    expect(document.querySelector('textarea[aria-label="邀请链接"]')).toBeNull()
    expect(document.body.textContent).not.toContain('ordered-secret')
    expect(document.body.textContent).toContain('明文链接不再展示')
  })
  it('still shows the first plaintext when unrelated revocations overflow during classification', async () => {
    const invitationId = ulid(900)
    const unrelated = Array.from({ length: 33 }, (_, index) => invitationRow(ulid(700 - index), '2026-06-02T00:00:00Z'))
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    let finishCreate!: (value: ReturnType<typeof createdView>) => void
    api.createInvitation.mockReturnValueOnce(new Promise((resolve) => { finishCreate = resolve }))
    let finishRefresh!: (rows: ReturnType<typeof invitationRow>[]) => void
    let reads = 0
    api.listInvitations.mockImplementation(() => {
      reads += 1
      if (reads === 1) return Promise.resolve([])
      if (reads === 2) return new Promise<ReturnType<typeof invitationRow>[]>((resolve) => { finishRefresh = resolve })
      return new Promise<never>(() => {})
    })
    panel()
    await openPanel()
    button('生成邀请链接').click()
    await flush()
    button('刷新邀请 / 最新页').click()
    await flush()
    finishCreate(createdView(invitationId, 'unrelated-secret'))
    finishRefresh(unrelated)
    await flush()
    // The attempt pin is absent and the target is untouched: the eviction must not discard a
    // legitimate first token (no "any revocation abandons the create").
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="邀请链接"]')?.value).toContain('unrelated-secret')
    expect(document.body.textContent).not.toContain('未能与撤销记录核对')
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
