// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { ApiError } from '../src/api'
import { ParticipantCardDialog } from '../src/features/identity/ParticipantCardDialog'
import { participantCard } from '../src/features/identity/contracts'
const api = vi.hoisted(() => ({ participantCard: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0'); const subject = id(2)
const card = () => ({ participant_id: subject, display_name: 'Member', kind: 'human', title: null, pronouns: null, timezone: null, phone: null, status_text: null, status_emoji: null, status_expires_at: null, updated_at: null })
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)
  if (!element) throw new Error(`missing button ${text}`)
  return element
}
function mount(initial = subject, returnFocus?: HTMLElement) {
  const [target, setTarget] = createSignal(initial); const [scope, setScope] = createSignal('caller:workspace:room')
  const denied = vi.fn(); const host = document.createElement('div'); document.body.append(host)
  const dispose = render(() => <ParticipantCardDialog subjectId={target()} scope={scope()} returnFocus={returnFocus} onClose={() => setTarget('')} onAuthError={denied} />, host)
  cleanups.push(() => { dispose(); host.remove() }); return { setTarget, setScope, denied, dispose }
}
beforeEach(() => { vi.resetAllMocks(); api.participantCard.mockResolvedValue(card()) })
afterEach(() => { cleanups.splice(0).forEach((cleanup) => cleanup()); vi.restoreAllMocks(); vi.useRealTimers() })

describe('minimal participant identity details', () => {
  it('fails closed for foreign identities, oversize fields, kinds, dates and unrequested account metadata', () => {
    expect(() => participantCard(card(), id(9))).toThrow()
    for (const patch of [{ kind: 'owner' }, { title: '界'.repeat(129) }, { updated_at: 'bad' }, { email: 'private@example.test' }, { avatar_url: 'https://tracker.invalid' }, { status_expires_at: undefined }]) {
      expect(() => participantCard({ ...card(), ...patch }, subject)).toThrow()
    }
    expect(participantCard({ ...card(), title: '界'.repeat(128) }, subject).title?.length).toBe(128)
  })
  it('makes no request before an explicit subject selection and accepts an identity without saved profile', async () => {
    const view = mount(''); await flush(); expect(api.participantCard).not.toHaveBeenCalled()
    view.setTarget(subject); await flush(); expect(document.body.textContent).toContain('尚未保存资料')
    expect(document.body.textContent).toContain('非已验证身份或当前工作区角色')
  })
  it('escapes self-entered fields and never embeds avatars, contact links or browser-stored PII', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    api.participantCard.mockResolvedValue({ ...card(), display_name: '<script>user</script>', title: '<img src=x onerror=alert(1)>', phone: 'https://tracker.invalid/phone' })
    mount(); await flush(); expect(document.body.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(document.querySelector('.participant-card-dialog img, .participant-card-dialog a, .participant-card-dialog script')).toBeNull()
    expect(storage).not.toHaveBeenCalled()
  })
  it('cancels an old subject lookup without showing it over a newer card', async () => {
    let finish!: (value: unknown) => void
    api.participantCard.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const view = mount(); await flush(); api.participantCard.mockResolvedValue({ ...card(), participant_id: id(3), display_name: 'New subject' })
    view.setTarget(id(3)); await flush(); finish(card()); await flush()
    expect(document.querySelector('.participant-card-data')?.textContent).toContain('New subject')
    expect(api.participantCard.mock.calls[0][1].aborted).toBe(true)
  })
  it('close clears PII, aborts requests and never restores a late response', async () => {
    let finish!: (value: unknown) => void
    api.participantCard.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount(); await flush(); button('关闭').click(); finish({ ...card(), phone: 'sensitive' }); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull(); expect(document.body.textContent).not.toContain('sensitive')
    expect(api.participantCard.mock.calls[0][1].aborted).toBe(true)
  })
  it('rechecks live target state and clears stale data after a tombstone response', async () => {
    const view = mount(); await flush(); expect(document.querySelector('.participant-card-data')).toBeTruthy()
    api.participantCard.mockRejectedValue(new ApiError(404, null, 'deleted')); button('刷新身份详情').click(); await flush()
    expect(document.querySelector('.participant-card-data')).toBeNull(); expect(document.body.textContent).toContain('已清理详情')
    expect(view.denied).not.toHaveBeenCalled()
  })
  it('does not mistake malformed successful metadata for usable identity details', async () => {
    api.participantCard.mockResolvedValue({ ...card(), participant_id: id(7) })
    mount(); await flush(); expect(document.querySelector('.participant-card-data')).toBeNull()
    expect(document.querySelector('[role=alert]')?.textContent).toContain('归属')
  })
  it('drops a late old-scope 401 instead of logging out the new caller', async () => {
    let fail!: (reason: unknown) => void
    api.participantCard.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
    const view = mount(); await flush(); view.setScope('new-caller:workspace:room'); await flush()
    fail(new ApiError(401, null, 'old account')); await flush(); expect(view.denied).not.toHaveBeenCalled()
    expect(document.querySelector('.participant-card-data')?.textContent).toContain('Member')
  })
  it('uses a current-caller 401 to clear metadata and reauthenticate', async () => {
    api.participantCard.mockRejectedValue(new ApiError(401, null, 'revoked'))
    const view = mount(); await flush(); expect(view.denied).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.participant-card-data')).toBeNull()
  })
  it('hides expired custom status without mutating the saved metadata or assuming presence', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))
    const metadata = { ...card(), status_text: 'Focus time', status_emoji: ':zzz:', status_expires_at: '2026-06-01T00:00:02Z' }
    api.participantCard.mockResolvedValue(metadata); mount(); await flush()
    expect(document.querySelector('section[aria-label="自定义状态"]')?.textContent).toContain('Focus time')
    await vi.advanceTimersByTimeAsync(2001)
    expect(document.querySelector('section[aria-label="自定义状态"]')?.textContent).not.toContain('Focus time')
    expect(metadata.status_text).toBe('Focus time'); expect(document.body.textContent).toContain('不是在线状态')
  })
  it('does not stack background reads or poll hidden/closed cards and releases owned timers', async () => {
    vi.useFakeTimers(); const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    const view = mount(); await flush(); await vi.advanceTimersByTimeAsync(60_000)
    expect(api.participantCard).toHaveBeenCalledTimes(1)
    hidden.mockReturnValue(false); api.participantCard.mockReturnValue(new Promise(() => {}))
    document.dispatchEvent(new Event('visibilitychange')); await flush(); await vi.advanceTimersByTimeAsync(90_000)
    expect(api.participantCard).toHaveBeenCalledTimes(2)
    view.dispose(); expect(api.participantCard.mock.calls[1][1].aborted).toBe(true); expect(vi.getTimerCount()).toBe(0)
  })
  it('restores focus to a stable source after closing a directory card', async () => {
    const source = document.createElement('button'); source.textContent = '工作区与成员'; document.body.append(source)
    try {
      mount(subject, source); await flush(); button('关闭').click(); await flush()
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      expect(document.activeElement).toBe(source)
    } finally { source.remove() }
  })
  it('returns focus to a source inside a resumed navigation dialog', async () => {
    const navigation = document.createElement('aside'); navigation.setAttribute('role', 'dialog'); navigation.setAttribute('aria-modal', 'true')
    const source = document.createElement('button'); source.textContent = '工作区与成员'; navigation.append(source); document.body.append(navigation)
    try {
      mount(subject, source); await flush(); button('关闭').click(); await flush()
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      expect(document.activeElement).toBe(source)
    } finally { navigation.remove() }
  })
  it('does not focus an outside source over another remaining modal', async () => {
    const modal = document.createElement('aside'); modal.setAttribute('role', 'dialog'); modal.setAttribute('aria-modal', 'true')
    const source = document.createElement('button'); document.body.append(modal, source); const focus = vi.spyOn(source, 'focus')
    try {
      mount(subject, source); await flush(); button('关闭').click(); await flush()
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      expect(focus).not.toHaveBeenCalled()
    } finally { modal.remove(); source.remove() }
  })
  it('rejects invalid selected IDs before any HTTP request', async () => {
    mount('not-a-participant'); await flush(); expect(api.participantCard).not.toHaveBeenCalled()
    expect(document.querySelector('[role=alert]')?.textContent).toContain('尚未请求')
  })
})
