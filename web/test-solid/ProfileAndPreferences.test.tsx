import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { ProfilePanel } from '../src/features/settings/ProfilePanel'
import { readScopePreference, saveScopePreference } from '../src/core/cache/scope_preference'
import { createMemoryStorage } from '../test-support/memory_storage'
const api = vi.hoisted(() => ({ getMyProfile: vi.fn(), replaceMyProfile: vi.fn(), updateMyIdentity: vi.fn(), updateMyStatus: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0')
const profile = { participant_id: id(1), title: 'Engineer', pronouns: null, timezone: null, phone: 'private-phone', status_text: null, status_emoji: null, status_expires_at: null, updated_at: null }
const cleanups: Array<() => void> = []
let previousStorage: PropertyDescriptor | undefined
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement { const node = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text); if (!node) throw new Error(text); return node }
function input(label: string, value: string): void { const node = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!; node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })) }
function mount() {
  const updated = vi.fn(); const container = document.createElement('div'); document.body.append(container)
  const dispose = render(() => <ProfilePanel participant={{ id: id(1), display_name: 'Alice' }} onIdentityChanged={updated} />, container)
  cleanups.push(() => { dispose(); container.remove() }); button('个人资料').click(); return updated
}
beforeEach(() => {
  vi.resetAllMocks(); api.getMyProfile.mockResolvedValue(profile); api.replaceMyProfile.mockResolvedValue(profile); api.updateMyStatus.mockResolvedValue(profile)
  previousStorage = Object.getOwnPropertyDescriptor(window, 'localStorage'); Object.defineProperty(window, 'localStorage', { configurable: true, value: createMemoryStorage() })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks()
  if (previousStorage) Object.defineProperty(window, 'localStorage', previousStorage); else Reflect.deleteProperty(window, 'localStorage')
})
describe('self-profile contracts', () => {
  it('replaces all five core fields explicitly, preserving intentional null clears', async () => {
    mount(); await flush(); input('资料职位', '  Staff Engineer  '); input('资料联系电话', '')
    button('保存全部资料字段').click(); await flush()
    expect(api.replaceMyProfile).toHaveBeenCalledWith({ title: 'Staff Engineer', pronouns: null, timezone: null, phone: null, status_text: null })
    expect(api.updateMyStatus).not.toHaveBeenCalled()
  })
  it('validates Unicode lengths and display-name bytes before any mutation', async () => {
    mount(); await flush(); input('个人昵称', '你'.repeat(22)); button('保存昵称与头像').click(); await flush()
    expect(api.updateMyIdentity).not.toHaveBeenCalled(); expect(document.body.textContent).toContain('64 UTF-8')
    input('资料职位', '😀'.repeat(129)); button('保存全部资料字段').click(); await flush()
    expect(api.replaceMyProfile).not.toHaveBeenCalled()
  })
  it('changes only status through the status endpoint and never stores profile PII locally', async () => {
    mount(); await flush(); input('资料状态文字', '  Away '); input('状态表情', '🏝️'); input('状态有效期', '60')
    button('保存状态与有效期').click(); await flush()
    expect(api.updateMyStatus).toHaveBeenCalledWith('Away', '🏝️', 60); expect(api.replaceMyProfile).not.toHaveBeenCalled()
    expect(window.localStorage.length).toBe(0)
  })
  it('rejects another-account profile without rendering its private input fields', async () => {
    api.getMyProfile.mockResolvedValue({ ...profile, participant_id: id(9) }); mount(); await flush()
    expect(document.querySelector('[aria-label="资料联系电话"]')).toBeNull(); expect(document.body.textContent).toContain('账户归属无效')
  })
  it('clears drafts on close and ignores an old GET response after close', async () => {
    let finish!: (value: typeof profile) => void
    api.getMyProfile.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    mount(); button('关闭').click(); finish(profile); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull(); expect(document.body.textContent).not.toContain('private-phone')
  })
  it('retains a confirmed identity update even when the dialog closed while saving', async () => {
    let finish!: (value: { id: string; display_name: string }) => void
    api.updateMyIdentity.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const updated = mount(); await flush(); input('个人昵称', 'Alice 2'); button('保存昵称与头像').click(); button('关闭').click()
    finish({ id: id(1), display_name: 'Alice 2' }); await flush()
    expect(updated).toHaveBeenCalledWith({ id: id(1), display_name: 'Alice 2' }); expect(document.querySelector('[role=dialog]')).toBeNull()
  })
})
describe('account-scoped selection preference', () => {
  it('never shares another account selection or accepts malformed scope IDs', () => {
    expect(saveScopePreference(id(1), id(2), id(3))).toBe(true)
    expect(readScopePreference(id(1))).toEqual({ version: 1, workspace_id: id(2), room_id: id(3) })
    expect(readScopePreference(id(9))).toBeNull(); expect(saveScopePreference(id(1), 'invalid')).toBe(false)
  })
  it('treats corrupt or inaccessible browser storage as no preference, not an access grant', () => {
    window.localStorage.setItem(`aero_ui_scope_v1:${id(1)}`, '{invalid')
    expect(readScopePreference(id(1))).toBeNull()
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new Error('disabled') } })
    expect(readScopePreference(id(1))).toBeNull(); expect(saveScopePreference(id(1), id(2))).toBe(false)
  })
})
