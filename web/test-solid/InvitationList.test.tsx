import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { createSignal } from 'solid-js'
import { ApiError } from '../src/api'
import { InvitationList } from '../src/features/workspace/InvitationList'
const api = vi.hoisted(() => ({ listInvitations: vi.fn(), revokeInvitation: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0')
const row = (n: number) => ({ id: id(n), workspace_id: id(1), email: null, role: 'member' as const, created_by: null, max_uses: 1, use_count: 0, expires_at: null, created_at: '2026-06-01T00:00:00Z', revoked_at: null })
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement { const node = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text); if (!node) throw new Error(text); return node }
function mount() {
  const [scope, setScope] = createSignal(id(1)); const revoked = vi.fn(); const lost = vi.fn()
  const container = document.createElement('div'); document.body.append(container)
  const dispose = render(() => <InvitationList workspaceId={scope()} revision={0} onRevoked={revoked} onAccessLost={lost} />, container)
  cleanups.push(() => { dispose(); container.remove() }); return { setScope, revoked, lost }
}
beforeEach(() => { vi.resetAllMocks(); api.listInvitations.mockResolvedValue([row(100)]); api.revokeInvitation.mockResolvedValue(undefined); vi.spyOn(window, 'confirm').mockReturnValue(true) })
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks() })
describe('bounded administrator invitation management', () => {
  it('pages by exclusive descending IDs and never accumulates an unbounded DOM', async () => {
    api.listInvitations.mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => row(100 - i))).mockResolvedValueOnce([row(50)])
    mount(); await flush(); button('更早邀请').click(); await flush()
    expect(api.listInvitations).toHaveBeenLastCalledWith(id(1), id(51)); expect(document.querySelectorAll('li')).toHaveLength(1)
  })
  it('requires explicit confirmation before revocation and clears the created plaintext through the parent', async () => {
    const view = mount(); await flush(); button('撤销此邀请').click(); await flush()
    expect(window.confirm).toHaveBeenCalled(); expect(api.revokeInvitation).toHaveBeenCalledWith(id(100)); expect(view.revoked).toHaveBeenCalledWith(id(100))
    expect(document.body.textContent).toContain('不会移除已经加入的成员')
  })
  it('keeps the same invitation ID when a revocation result is unknown', async () => {
    api.revokeInvitation.mockRejectedValueOnce(new ApiError(0, null, 'lost response'))
    mount(); await flush(); button('撤销此邀请').click(); await flush(); button('重试原邀请撤销').click(); await flush()
    expect(api.revokeInvitation.mock.calls).toEqual([[id(100)], [id(100)]])
  })
  it('clears administration metadata when current authority is revoked', async () => {
    const view = mount(); await flush(); api.listInvitations.mockRejectedValueOnce(new ApiError(403, null, 'revoked'))
    button('刷新邀请 / 最新页').click(); await flush(); expect(view.lost).toHaveBeenCalledOnce(); expect(document.querySelector('li')).toBeNull()
  })
  it('rejects another tenant, leaked tokens and non-progressing cursor pages', async () => {
    api.listInvitations.mockResolvedValueOnce([{ ...row(100), workspace_id: id(9) }])
    mount(); await flush(); expect(document.querySelector('li')).toBeNull(); expect(document.body.textContent).toContain('归属或游标无效')
    api.listInvitations.mockResolvedValueOnce([{ ...row(100), token: 'never-render-this-secret' }])
    button('刷新邀请 / 最新页').click(); await flush(); expect(document.body.textContent).not.toContain('never-render-this-secret')
    api.listInvitations.mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => row(100 - i))).mockResolvedValueOnce([row(51)])
    button('刷新邀请 / 最新页').click(); await flush(); button('更早邀请').click(); await flush()
    expect(document.body.textContent).toContain('归属或游标无效')
  })
  it('shows the server-driven use cap and exhaustion for multi-use invitations', async () => {
    api.listInvitations.mockResolvedValueOnce([
      { ...row(100), max_uses: 2, use_count: 0, expires_at: '2026-06-02T00:00:00Z' },
      { ...row(99), max_uses: 2, use_count: 2 },
    ])
    mount(); await flush()
    expect(document.body.textContent).toContain('已使用 0/2')
    expect(document.body.textContent).toContain('已用尽')
  })
  it('does not revive a late list from the previous workspace', async () => {
    let finish!: (value: ReturnType<typeof row>[]) => void
    api.listInvitations.mockReturnValueOnce(new Promise((resolve) => { finish = resolve })).mockResolvedValueOnce([])
    const view = mount(); view.setScope(id(9)); finish([row(100)]); await flush()
    expect(document.querySelector('li')).toBeNull()
  })
})
