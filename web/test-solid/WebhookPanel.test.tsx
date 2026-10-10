// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { WebhookPanel } from '../src/features/governance/WebhookPanel'
import { ApiError } from '../src/api'
import { createdHook, deliveryPage, hookPage, incomingInput, outgoingInput } from '../src/features/governance/webhook_contracts'

const api = vi.hoisted(() => ({ listRoomWebhooks: vi.fn(), workspaceMembership: vi.fn(), createIncomingHook: vi.fn(), createOutgoingHook: vi.fn(), revokeHook: vi.fn(), listHookDeliveries: vi.fn(), requeueHookDelivery: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0')
const room = id(1); const workspace = id(2); const actor = id(3)
const incoming = (n = 100) => ({ id: id(n), room_id: room, bot_id: id(4), label: 'incoming', revoked: false, created_at: '2026-06-01T00:00:00Z' })
const outgoing = (n = 200) => ({ id: id(n), room_id: room, label: 'outgoing', revoked: false, created_at: '2026-06-01T00:00:00Z', url: 'https://receiver.example/hook', events: ['message'] })
const page = () => ({ room_id: room, workspace_id: workspace, incoming: [incoming()], outgoing: [outgoing()] })
const fresh = () => ({ id: id(101), room_id: room, bot_id: id(5), replayed: false, token: 'a'.repeat(64), url: `https://im.example/hooks/in/${'a'.repeat(64)}` })
const delivery = (n = 300) => ({ id: id(n), webhook_id: id(200), event_id: 'opaque', status: 'dead', attempts: 10, last_status_code: 503, last_error: '<img src=x onerror=bad()>', next_attempt_at: null, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T01:00:00Z', requeueable: true })
const cleanup: Array<() => void> = []
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
function button(text: string): HTMLButtonElement {
  const element = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)
  if (!element) throw new Error(`button missing: ${text}`)
  return element
}
function input(label: string, value: string) {
  const element = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  element.value = value; element.dispatchEvent(new Event('input', { bubbles: true }))
}
function mount() {
  const [scope, setScope] = createSignal({ id: room, workspace_id: workspace, kind: 'group' }); const lost = vi.fn()
  const element = document.createElement('div'); document.body.append(element)
  const dispose = render(() => <WebhookPanel room={scope()} participantId={actor} onAccessLost={lost} />, element)
  cleanup.push(() => { dispose(); element.remove() })
  return { setScope, lost, dispose }
}
async function open() { button('房间 Webhook').click(); await flush() }
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'confirm').mockReturnValue(true)
  api.listRoomWebhooks.mockResolvedValue(page())
  api.workspaceMembership.mockResolvedValue({ workspace_id: workspace, participant_id: actor, role: 'owner' })
  api.createIncomingHook.mockResolvedValue(fresh())
  api.createOutgoingHook.mockResolvedValue({ id: id(201), room_id: room, secret: 'b'.repeat(64), replayed: false })
  api.revokeHook.mockResolvedValue(''); api.listHookDeliveries.mockResolvedValue({ deliveries: [delivery()] }); api.requeueHookDelivery.mockResolvedValue('')
})
afterEach(() => { cleanup.splice(0).forEach((dispose) => dispose()); vi.restoreAllMocks(); vi.useRealTimers() })

describe('room-scoped, credential-safe webhook management', () => {
  it('rejects malformed inputs and keeps Unicode/UTF-8 budgets aligned', () => {
    expect(() => incomingInput('中'.repeat(65), 'Bot')).toThrow()
    expect(incomingInput('中'.repeat(64), '中'.repeat(64)).label).toHaveLength(64)
    expect(() => incomingInput('label', ' ')).toThrow()
    expect(() => outgoingInput('', 'javascript:bad()', ['message'])).toThrow()
    expect(() => outgoingInput('', 'https://u:p@example/hook', ['message'])).toThrow()
    expect(() => outgoingInput('', 'https://receiver.example/hook', ['notify_batch'])).toThrow()
    expect(outgoingInput('', 'https://receiver.example/hook', ['recalled', 'recalled']).events).toEqual(['recalled'])
  })
  it('rejects foreign scope, credential leaks and non-advancing pages', () => {
    expect(() => hookPage(page(), id(9), workspace)).toThrow()
    expect(() => hookPage({ ...page(), incoming: [{ ...incoming(), token_hash: 'private' }] }, room, workspace)).toThrow()
    expect(() => hookPage({ ...page(), outgoing: [outgoing(), outgoing()] }, room, workspace)).toThrow()
    expect(() => hookPage(page(), room, workspace, id(100))).toThrow()
    expect(() => createdHook({ ...fresh(), replayed: true }, 'incoming', room)).toThrow()
    expect(() => deliveryPage({ deliveries: [{ ...delivery(), claim_token: 'private' }] }, id(200), false)).toThrow()
  })
  it('retains room-member management without granting delivery-admin controls', async () => {
    api.workspaceMembership.mockResolvedValue({ workspace_id: workspace, participant_id: actor, role: 'member' })
    mount(); await open()
    expect(button('创建入站 Webhook').disabled).toBe(false)
    expect(document.body.textContent).not.toContain('投递日志 / DLQ')
    expect(api.listHookDeliveries).not.toHaveBeenCalled()
  })
  it('does not trust an owner role belonging to another participant', async () => {
    api.workspaceMembership.mockResolvedValue({ workspace_id: workspace, participant_id: id(9), role: 'owner' })
    mount(); await open(); expect(document.body.textContent).not.toContain('投递日志 / DLQ')
  })
  it('uses independent actual server cursors and retains at most one page per direction', async () => {
    api.listRoomWebhooks.mockResolvedValueOnce({ ...page(), incoming: Array.from({ length: 50 }, (_, n) => incoming(100 - n)), outgoing: Array.from({ length: 50 }, (_, n) => outgoing(200 - n)) }).mockResolvedValueOnce({ ...page(), incoming: [incoming(50)] })
    mount(); await open(); button('更早入站 Webhook').click(); await flush()
    expect(api.listRoomWebhooks).toHaveBeenLastCalledWith(room, id(51), undefined, expect.any(AbortSignal))
    expect(document.querySelectorAll('[data-webhook-id]')).toHaveLength(2)
  })
  it('displays a token only in memory, never as a link, and clears it on close', async () => {
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    mount(); await open(); button('创建入站 Webhook').click(); await flush()
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="入站 Webhook URL"]')?.value).toBe(fresh().url)
    expect(document.querySelector('.webhook-secret a')).toBeNull(); expect(storage).not.toHaveBeenCalled()
    button('关闭').click(); await flush(); expect(document.querySelector('.webhook-secret')).toBeNull()
    await open(); expect(document.querySelector('.webhook-secret')).toBeNull()
  })
  it('retries a lost creation with its original UUID and never promises a recovered secret', async () => {
    api.createIncomingHook.mockRejectedValueOnce(new ApiError(0, null, 'lost')).mockResolvedValueOnce({ ...fresh(), replayed: true, token: null, url: null })
    mount(); await open(); input('入站 Webhook 标签', 'original'); button('创建入站 Webhook').click(); await flush()
    input('入站 Webhook 标签', 'changed'); button('重试原 Webhook 操作').click(); await flush()
    const first = api.createIncomingHook.mock.calls[0][1]
    expect(first.label).toBe('original'); expect(Object.isFrozen(first)).toBe(true)
    expect(first.client_create_id).toMatch(/^[a-f0-9-]{36}$/)
    expect(api.createIncomingHook.mock.calls[1][1]).toEqual(first)
    expect(document.body.textContent).toContain('明文凭据不能再次取回')
    expect(document.querySelector('.webhook-secret')).toBeNull()
  })
  it('creates bounded outgoing event filters and shows only the first returned HMAC key', async () => {
    mount(); await open(); input('出站 Webhook URL', 'https://receiver.example/hook')
    button('创建出站 Webhook').click(); await flush()
    expect(api.createOutgoingHook.mock.calls[0][1].events).toEqual(['message'])
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="出站 Webhook 密钥"]')?.value).toBe('b'.repeat(64))
    button('清除 Webhook 明文').click(); expect(document.querySelector('.webhook-secret')).toBeNull()
  })
  it('clears private data and invokes room loss only for canonical room-read denial', async () => {
    api.listRoomWebhooks.mockRejectedValue(new ApiError(403, null, 'room revoked'))
    const view = mount(); await open(); expect(view.lost).toHaveBeenCalledWith(room, expect.any(ApiError))
    expect(document.querySelector('[data-webhook-id]')).toBeNull(); expect(button('创建入站 Webhook').matches(':disabled')).toBe(true)
  })
  it('does not infer entire-room revocation from a delivery-admin denial', async () => {
    api.listHookDeliveries.mockRejectedValue(new ApiError(403, null, 'demoted'))
    const view = mount(); await open(); button('投递日志 / DLQ').click(); await flush()
    expect(view.lost).not.toHaveBeenCalled(); expect(document.querySelector('.webhook-deliveries')).toBeNull()
    expect(button('创建入站 Webhook').disabled).toBe(false)
  })
  it('renders error metadata safely and requeues an uncertain DLQ with its original operation key', async () => {
    api.requeueHookDelivery.mockRejectedValueOnce(new ApiError(0, null, 'lost')).mockResolvedValueOnce('')
    mount(); await open(); button('投递日志 / DLQ').click(); await flush()
    expect(document.querySelector('.webhook-deliveries img')).toBeNull()
    button('重排这一条 DLQ').click(); await flush(); button('重试原 Webhook 操作').click(); await flush()
    expect(api.requeueHookDelivery.mock.calls[0].slice(0, 2)).toEqual(api.requeueHookDelivery.mock.calls[1].slice(0, 2))
    expect(api.requeueHookDelivery.mock.calls[0][1]).toMatch(/^[a-f0-9-]{36}$/)
  })
  it('fixes the natural hook ID for an uncertain revoke and requires explicit retries', async () => {
    api.revokeHook.mockRejectedValueOnce(new ApiError(0, null, 'lost')).mockResolvedValueOnce('')
    mount(); await open(); button('撤销入站 Webhook').click(); await flush()
    expect(api.revokeHook).toHaveBeenCalledTimes(1)
    button('刷新 Webhook 核对').click(); await flush(); expect(api.revokeHook).toHaveBeenCalledTimes(1)
    button('重试原 Webhook 操作').click(); await flush()
    expect(api.revokeHook.mock.calls[1].slice(0, 2)).toEqual(['incoming', id(100)])
  })
  it('discards late secrets after scope change even when the ordinary close confirmation is refused', async () => {
    let finish!: (value: ReturnType<typeof fresh>) => void
    api.createIncomingHook.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = mount(); await open(); button('创建入站 Webhook').click(); await flush()
    vi.mocked(window.confirm).mockReturnValue(false)
    view.setScope({ id: id(8), workspace_id: id(9), kind: 'group' }); finish(fresh()); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull()
    expect(document.body.textContent).not.toContain('a'.repeat(64))
    expect(api.createIncomingHook.mock.calls[0][2].aborted).toBe(true)
  })
  it('clears secrets on visibility loss and stops timers/reads on disposal', async () => {
    vi.useFakeTimers(); const view = mount(); await open(); button('创建入站 Webhook').click(); await flush()
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange')); expect(document.querySelector('.webhook-secret')).toBeNull()
    const count = api.listRoomWebhooks.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000); expect(api.listRoomWebhooks).toHaveBeenCalledTimes(count)
    hidden.mockReturnValue(false); view.dispose(); expect(vi.getTimerCount()).toBe(0)
  })
  it('never exposes a late creation credential while the page is hidden', async () => {
    let finish!: (value: ReturnType<typeof fresh>) => void
    api.createIncomingHook.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount(); await open(); button('创建入站 Webhook').click(); await flush()
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    document.dispatchEvent(new Event('visibilitychange')); finish(fresh()); await flush()
    expect(document.querySelector('.webhook-secret')).toBeNull()
    expect(document.body.textContent).toContain('明文未展示且不能再次取回')
  })
  it('expires one-time credentials after five minutes and avoids accumulated polling reads', async () => {
    vi.useFakeTimers(); mount(); await open(); button('创建入站 Webhook').click(); await flush()
    expect(document.querySelector('.webhook-secret')).not.toBeNull()
    api.listRoomWebhooks.mockReturnValue(new Promise(() => {}))
    const count = api.listRoomWebhooks.mock.calls.length
    await vi.advanceTimersByTimeAsync(300_000); await flush()
    expect(api.listRoomWebhooks).toHaveBeenCalledTimes(count + 1)
    expect(document.querySelector('.webhook-secret')).toBeNull()
  })
  it('background rechecks clear a demoted administrator log without clearing the room', async () => {
    vi.useFakeTimers(); const view = mount(); await open(); button('投递日志 / DLQ').click(); await flush()
    api.workspaceMembership.mockResolvedValue({ workspace_id: workspace, participant_id: actor, role: 'member' })
    await vi.advanceTimersByTimeAsync(15_000); await flush()
    expect(document.querySelector('.webhook-deliveries')).toBeNull(); expect(view.lost).not.toHaveBeenCalled()
  })
})
