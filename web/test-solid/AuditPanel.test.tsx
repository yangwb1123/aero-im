// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { AuditPanel } from '../src/features/governance/AuditPanel'
import { auditFilters, auditPage, detailPreview, emptyAuditDraft } from '../src/features/governance/contracts'
import { ApiError } from '../src/api'

const api = vi.hoisted(() => ({ listAudit: vi.fn(), exportAudit: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0')
const workspace = id(1); const actor = id(2)
const row = (n = 100) => ({ id: id(n), workspace_id: workspace, actor_id: actor, action: 'member.role_change', target: id(3), detail: { from: 'member', to: 'admin' }, created_at: '2026-06-01T00:00:00Z' })
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement {
  const node = [...document.querySelectorAll('button')].find((element) => element.textContent?.trim() === text)
  if (!node) throw new Error(`missing button: ${text}`)
  return node
}
function input(label: string, value: string) {
  const node = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); return node
}
function mount() {
  const [scope, setScope] = createSignal(workspace); const lost = vi.fn()
  const root = document.createElement('div'); document.body.append(root)
  const dispose = render(() => <AuditPanel workspaceId={scope()} onAccessLost={lost} />, root)
  cleanups.push(() => { dispose(); root.remove() })
  return { setScope, lost, dispose }
}
async function open() { button('工作区审计').click(); await flush() }
beforeEach(() => {
  vi.resetAllMocks()
  api.listAudit.mockResolvedValue([row()])
  api.exportAudit.mockResolvedValue(new Blob(['timestamp,actor,action,target,details\n'], { type: 'text/csv' }))
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const OriginalURL = URL
  vi.stubGlobal('URL', class extends OriginalURL { static createObjectURL = vi.fn(() => 'blob:audit-test'); static revokeObjectURL = vi.fn() })
})
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('bounded, current-authority audit UI', () => {
  it('normalizes complete exact filters and rejects actor/time/UTF-8/control violations before requests', () => {
    expect(auditFilters({ ...emptyAuditDraft(), action: ' member.add ', actor })).toEqual({ action: 'member.add', actor })
    expect(() => auditFilters({ ...emptyAuditDraft(), actor: 'not-an-id' })).toThrow()
    expect(() => auditFilters({ ...emptyAuditDraft(), action: '中'.repeat(43) })).toThrow()
    expect(() => auditFilters({ ...emptyAuditDraft(), target: '中'.repeat(171) })).toThrow()
    expect(() => auditFilters({ ...emptyAuditDraft(), target: 'a\nb' })).toThrow()
    expect(() => auditFilters({ ...emptyAuditDraft(), target: 'a\u0085b' })).toThrow()
    expect(() => auditFilters({ ...emptyAuditDraft(), after: 'invalid' })).toThrow()
    expect(() => auditFilters({ ...emptyAuditDraft(), after: '2026-01-02', until: '2026-01-01' })).toThrow()
  })
  it('fails closed on foreign workspace, duplicate/stalled cursor and mismatched server filters', () => {
    expect(() => auditPage([row()], id(9), {})).toThrow()
    expect(() => auditPage([row(), row()], workspace, {})).toThrow()
    expect(() => auditPage([row()], workspace, {}, id(100))).toThrow()
    expect(() => auditPage(Array(51).fill(row()), workspace, {})).toThrow()
    expect(() => auditPage([row()], workspace, { actor: id(9) })).toThrow()
    expect(() => auditPage([row()], workspace, { until: '2026-01-01T00:00:00Z' })).toThrow()
  })
  it('uses applied filters only, not a mutable form draft, for query and export', async () => {
    mount(); await open()
    input('审计操作筛选', 'member.role_change')
    button('应用审计筛选').click(); await flush()
    input('审计操作筛选', 'workspace.delete')
    button('下载这一审计页 CSV').click(); await flush()
    expect(api.listAudit).toHaveBeenLastCalledWith(workspace, { action: 'member.role_change' }, undefined, expect.any(AbortSignal))
    expect(api.exportAudit).toHaveBeenCalledWith(workspace, { action: 'member.role_change' }, undefined, expect.any(AbortSignal))
    expect(URL.createObjectURL).toHaveBeenCalledOnce()
  })
  it('paginates filtered rows with the actual oldest server ID and retains only one page', async () => {
    api.listAudit.mockResolvedValueOnce(Array.from({ length: 50 }, (_, i) => row(100 - i))).mockResolvedValueOnce([row(50)])
    mount(); await open(); button('更早审计').click(); await flush()
    expect(api.listAudit).toHaveBeenLastCalledWith(workspace, {}, id(51), expect.any(AbortSignal))
    expect(document.querySelectorAll('.audit-list li')).toHaveLength(1)
    expect(document.body.textContent).toContain('第 2 页')
    button('下载这一审计页 CSV').click(); await flush()
    expect(api.exportAudit).toHaveBeenCalledWith(workspace, {}, id(51), expect.any(AbortSignal))
  })
  it('does not submit an invalid filter or persist PII', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    mount(); await open(); input('审计操作人筛选', 'invalid'); button('应用审计筛选').click(); await flush()
    expect(api.listAudit).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[role=alert]')?.textContent).toContain('ULID')
    expect(storage).not.toHaveBeenCalled()
  })
  it('renders opaque targets and bounded details only as escaped text without navigation or remote images', async () => {
    api.listAudit.mockResolvedValue([{ ...row(), target: '<a href="https://invalid">', detail: { html: '<img src="https://invalid" onerror="bad()">' } }])
    mount(); await open()
    expect(document.querySelector('.audit-list img, .audit-list a, .audit-list script')).toBeNull()
    expect(document.querySelector('pre')?.textContent).toContain('<img')
    expect(detailPreview('x'.repeat(5000)).text).toHaveLength(4096)
    expect(detailPreview('x'.repeat(5000)).truncated).toBe(true)
  })
  it('clears private rows on authorization loss and disables export', async () => {
    api.listAudit.mockRejectedValueOnce(new ApiError(403, null, 'admin revoked'))
    const view = mount(); await open()
    expect(view.lost).toHaveBeenCalledOnce()
    expect(document.querySelector('.audit-list li')).toBeNull()
    expect(button('下载这一审计页 CSV').disabled).toBe(true)
  })
  it('freshly reauthorizes every export and clears loaded rows if export is denied', async () => {
    api.exportAudit.mockRejectedValue(new ApiError(403, null, 'no longer admin'))
    const view = mount(); await open(); button('下载这一审计页 CSV').click(); await flush()
    expect(view.lost).toHaveBeenCalledOnce(); expect(document.querySelector('.audit-list li')).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
  it('aborts late list responses on close and clears form/result data', async () => {
    let finish!: (value: ReturnType<typeof row>[]) => void
    api.listAudit.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    mount(); await open(); const signal = api.listAudit.mock.calls[0][3]
    button('收起审计记录').click(); finish([row()]); await flush()
    expect(signal.aborted).toBe(true)
    expect(document.querySelector('.audit-list')).toBeNull()
  })
  it('does not download a late CSV after changing workspace and releases an existing URL on close', async () => {
    const view = mount(); await open(); button('下载这一审计页 CSV').click(); await flush()
    button('收起审计记录').click(); await flush()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:audit-test')
    api.listAudit.mockResolvedValue([row()]); await open()
    let finish!: (value: Blob) => void
    api.exportAudit.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    button('下载这一审计页 CSV').click(); await flush()
    view.setScope(id(9)); finish(new Blob(['late'], { type: 'text/csv' })); await flush()
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
  })
  it('rejects wrong binary content type instead of downloading HTML', async () => {
    api.exportAudit.mockResolvedValue(new Blob(['<html>'], { type: 'text/html' }))
    mount(); await open(); button('下载这一审计页 CSV').click(); await flush()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('CSV 响应格式')
  })
  it('background reads retain an operation error and do not accumulate concurrent checks', async () => {
    vi.useFakeTimers(); mount(); await open()
    api.exportAudit.mockResolvedValue(new Blob(['not csv'], { type: 'text/html' }))
    button('下载这一审计页 CSV').click(); await flush()
    await vi.advanceTimersByTimeAsync(30_000); await flush()
    expect(document.querySelector('[role=alert]')?.textContent).toContain('CSV 响应格式')
    api.listAudit.mockReturnValueOnce(new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(90_000)
    expect(api.listAudit).toHaveBeenCalledTimes(3)
  })
  it('polls only when open and releases its bounded timers', async () => {
    vi.useFakeTimers(); const view = mount(); await open()
    await vi.advanceTimersByTimeAsync(30_000); await flush()
    expect(api.listAudit).toHaveBeenCalledTimes(2)
    button('收起审计记录').click(); await vi.advanceTimersByTimeAsync(30_000)
    expect(api.listAudit).toHaveBeenCalledTimes(2)
    view.dispose(); expect(vi.getTimerCount()).toBe(0)
  })
})
