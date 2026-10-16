import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { ChatShell } from '../src/ChatShell'
import { createMemoryStorage } from '../test-support/memory_storage'
import type { Message } from '../src/api'
import { cacheHandshake, fixtureSession, fixtureCache } from '../test-support/cache_handshake'
import { beginBrowserClose } from '../test-support/browser_close.js'

const api = vi.hoisted(() => ({
  listWorkspaces: vi.fn(), listRooms: vi.fn(), listMessages: vi.fn(), unreadSummary: vi.fn(),
  reactionsBatch: vi.fn(), listCanvases: vi.fn(), getMessage: vi.fn(), editMessage: vi.fn(),
  refresh: vi.fn(), rotated: vi.fn(),
}))
const session = vi.hoisted(() => ({ token: 'access' }))
vi.mock('../src/api', async () => ({
  ...(await vi.importActual<typeof import('../src/api')>('../src/api')),
  api, rotatedAccessTokenForReconnect: api.rotated,
  sessionStorage: { get token() { return session.token }, get refresh() { return null }, participantId: 'actor', set() {}, clear() {} },
}))
interface SocketEvent { data?: string; code?: number }
class Socket {
  static OPEN = 1
  static instances: Socket[] = []
  readyState = 0
  readonly sent: Array<Record<string, unknown>> = []
  readonly closes: number[] = []
  handlers = new Map<string, (event: SocketEvent) => void>()
  constructor() { Socket.instances.push(this) }
  addEventListener(event: string, callback: (event: SocketEvent) => void) { this.handlers.set(event, callback) }
  emit(event: string, value: SocketEvent = {}) { this.handlers.get(event)?.(value) }
  open() { this.readyState = 1; this.emit('open') }
  end() { this.readyState = 3; this.emit('close', { code: 1006 }) }
  close(code = 1000) { beginBrowserClose(this, code); this.closes.push(code) }
  send(raw: string) { if (this.readyState !== 1) throw new Error('not OPEN'); this.sent.push(JSON.parse(raw)) }
  message(frame: Record<string, unknown>) { this.emit('message', { data: JSON.stringify(frame) }) }
  welcome() { cacheHandshake(this, 'actor') }
}
const room = { id: 'room-a', name: 'Room A', kind: 'group' }
function row(text: string, version = 1): Message {
  return { id: 'server-message', room_id: room.id, sender_id: 'actor', created_at: '2026-06-01T00:00:00Z', version, blocks: [{ type: 'text', content: text }] }
}
async function flush() { for (let n = 0; n < 24; n += 1) await Promise.resolve() }
function input(element: HTMLElement, text: string, selector = '.composer textarea') {
  const textarea = element.querySelector<HTMLTextAreaElement>(selector)!
  textarea.value = text; textarea.dispatchEvent(new Event('input', { bubbles: true }))
}
function submit(element: HTMLElement) { element.querySelector('form.composer')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }
function button(element: HTMLElement, label: string) {
  const target = [...element.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label)
  if (!target) throw new Error(`missing ${label}`)
  return target
}
let storage: Storage
let element: HTMLElement
let dispose: (() => void) | undefined
let savedSocket: typeof WebSocket
let savedStorage: PropertyDescriptor | undefined
let savedWindowStorage: PropertyDescriptor | undefined
let savedOnline: PropertyDescriptor | undefined
let online = true
let logout: ReturnType<typeof vi.fn>
async function mount() {
  element = document.createElement('div'); document.body.append(element)
  dispose = render(() => <ChatShell participant={{ id: 'actor', display_name: 'Actor' }} onLogout={logout} />, element)
  await flush()
}
function queued() {
  const key = Array.from({ length: storage.length }, (_, index) => storage.key(index)!).find(item => item.startsWith('aero_pending_delivery_v1:actor:item:'))
  return key ? JSON.parse(storage.getItem(key)!).item as { client_message_id: string; room_id: string } : undefined
}
beforeEach(() => {
  vi.useFakeTimers(); vi.resetAllMocks(); session.token = 'access'; online = true; Socket.instances = []
  logout = vi.fn(async () => {})
  savedSocket = globalThis.WebSocket; globalThis.WebSocket = Socket as unknown as typeof WebSocket
  savedStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  savedWindowStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
  savedOnline = Object.getOwnPropertyDescriptor(navigator, 'onLine')
  storage = createMemoryStorage(); storage.setItem('aero_pid', 'actor')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online })
  api.listWorkspaces.mockResolvedValue([]); api.listRooms.mockResolvedValue([room])
  api.listMessages.mockResolvedValue([row('Current head')]); api.unreadSummary.mockResolvedValue({ rooms: [] })
  api.reactionsBatch.mockResolvedValue({}); api.listCanvases.mockResolvedValue([])
  api.rotated.mockRejectedValue(new Error('login expired'))
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => {
  dispose?.(); dispose = undefined; element?.remove()
  globalThis.WebSocket = savedSocket
  for (const [object, key, descriptor] of [[globalThis, 'localStorage', savedStorage], [window, 'localStorage', savedWindowStorage], [navigator, 'onLine', savedOnline]] as const) {
    if (descriptor) Object.defineProperty(object, key, descriptor); else Reflect.deleteProperty(object, key)
  }
  vi.useRealTimers(); vi.restoreAllMocks()
})

describe('current entry connection/queue/timeline integration', () => {
  it('waits for applied cache scope AND accepted-ready before replaying the original reliable queue', async () => {
    await mount(); const socket = Socket.instances[0]; socket.open()
    input(element, 'Original queued before negotiation'); submit(element); await flush()
    const original = queued()!.client_message_id
    socket.message({ type: 'welcome', participant: 'actor', capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'] })
    socket.message({ type: 'delivery_scope', session_id: fixtureSession })
    expect(socket.sent.some(frame => frame.type === 'delivery_cache_register')).toBe(true)
    expect(socket.sent.filter(frame => frame.type === 'send_message')).toHaveLength(0)
    socket.message({ type: 'delivery_cache_scope', session_id: fixtureSession, cache_id: fixtureCache, initialization: 'latest50_or_own_floor_not_full_sync' })
    expect(socket.sent.filter(frame => frame.type === 'send_message')).toHaveLength(0)
    expect(socket.sent.at(-1)?.type).toBe('delivery_cache_accept')
    socket.message({ type: 'delivery_ready', rooms: [{ room_id: room.id, delivery_ordinal: 0 }] })
    expect(socket.sent.filter(frame => frame.type === 'send_message').map(frame => frame.client_message_id)).toEqual([original])
    expect(element.querySelector('.delivery-cache-banner')?.textContent).toContain('最近 50 条')
    expect(element.querySelector('.delivery-cache-banner')?.textContent).toContain('并非完整恢复')
    expect([...Array(storage.length)].map((_, n) => storage.getItem(storage.key(n)!)).some(value => value?.includes(String(socket.sent.find(frame => frame.type === 'delivery_cache_register')?.credential)))).toBe(false)
  })
  it('destructive access cleanup fences late old frames and offers explicit new cache, preserving original outgoing UUID', async () => {
    await mount(); const first = Socket.instances[0]; first.open(); first.welcome()
    input(element, 'Uncertain original send'); submit(element); await flush()
    const original = queued()!.client_message_id
    api.listMessages.mockRejectedValueOnce({ status: 403 })
    button(element, '刷新当前消息').click(); await flush()
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe('lost')
    expect(first.readyState).toBe(2)
    first.message({ type: 'message', delivery_ordinal: 99, message: { ...row('LATE OLD SECRET'), id: 'old-late' } })
    first.message({ type: 'delivery_ready', rooms: [{ room_id: room.id, delivery_ordinal: 99 }] })
    await vi.advanceTimersByTimeAsync(2000)
    expect(Socket.instances).toHaveLength(1)
    expect(element.textContent).not.toContain('LATE OLD SECRET')
    expect(queued()?.client_message_id).toBe(original)
    first.end() // native close completion is distinct from requesting close
    api.listMessages.mockResolvedValue([row('Fresh head after explicit initialization')])
    button(element, '刷新房间').click(); await flush()
    button(element, '初始化新消息缓存').click(); await flush()
    expect(Socket.instances).toHaveLength(2)
    const next = Socket.instances[1]; next.open(); next.welcome(); await flush()
    const oldRegistration = first.sent.find(frame => frame.type === 'delivery_cache_register')!
    const newRegistration = next.sent.find(frame => frame.type === 'delivery_cache_register')!
    expect(newRegistration.credential).not.toBe(oldRegistration.credential)
    expect(next.sent.filter(frame => frame.type === 'send_message').map(frame => frame.client_message_id)).toEqual([original])
    expect(next.sent.some(frame => frame.type === 'delivery_ack' && frame.delivery_ordinal === 99)).toBe(false)
    expect(element.textContent).not.toContain('LATE OLD SECRET')
  })
  it('never silently skips a malformed body application then ACKs a later partial cache prefix', async () => {
    await mount(); const socket = Socket.instances[0]; socket.open(); socket.welcome()
    socket.message({ type: 'message', delivery_ordinal: 1, message: { id: 'missing-body', room_id: room.id } })
    socket.message({ type: 'message', delivery_ordinal: 2, message: { ...row('Later partial'), id: 'later' } })
    await vi.advanceTimersByTimeAsync(300)
    expect(socket.readyState).toBe(2)
    expect(socket.closes).toEqual([4002])
    expect(element.querySelector('.connection-banner')?.getAttribute('data-connection-phase')).toBe('reconnecting')
    expect(socket.sent.filter(frame => frame.type === 'delivery_ack')).toHaveLength(0)
    expect(element.textContent).not.toContain('Later partial')
    input(element, 'Original while application retired'); submit(element); await flush()
    const original = queued()!.client_message_id
    input(element, 'Draft through application recovery')
    button(element, '立即重连').click()
    expect(Socket.instances).toHaveLength(1)
    socket.end(); button(element, '立即重连').click()
    const next = Socket.instances[1]; next.open()
    next.message({ type: 'welcome', participant: 'actor', capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'] })
    next.message({ type: 'delivery_scope', session_id: fixtureSession })
    expect(next.sent.at(-1)).toEqual({ type: 'delivery_cache_resume', cache_id: fixtureCache, credential: socket.sent.find(frame => frame.type === 'delivery_cache_register')!.credential })
    next.message({ type: 'delivery_cache_scope', session_id: fixtureSession, cache_id: fixtureCache, initialization: 'latest50_or_own_floor_not_full_sync' })
    next.message({ type: 'message', delivery_ordinal: 1, message: { ...row('Recovered failed body'), id: 'missing-body' } })
    next.message({ type: 'message', delivery_ordinal: 2, message: { ...row('Later complete'), id: 'later' } })
    expect(next.sent.filter(frame => frame.type === 'delivery_ack' || frame.type === 'send_message')).toHaveLength(0)
    next.message({ type: 'delivery_ready', rooms: [{ room_id: room.id, delivery_ordinal: 2 }] }); await flush()
    expect(next.sent.find(frame => frame.type === 'delivery_ack')?.delivery_ordinal).toBe(2)
    expect(next.sent.filter(frame => frame.type === 'send_message').map(frame => frame.client_message_id)).toEqual([original])
    expect(element.textContent).toContain('Recovered failed body')
    expect(element.textContent).toContain('Later complete')
    expect(element.querySelector<HTMLTextAreaElement>('.composer textarea')?.value).toBe('Draft through application recovery')
  })
  it('current entry refuses a gateway without cache capability rather than falling back to session', async () => {
    await mount(); const socket = Socket.instances[0]; socket.open()
    input(element, 'Do not route to old gateway'); submit(element); await flush()
    socket.message({ type: 'welcome', participant: 'actor', capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_session_cursor_v1'] })
    socket.message({ type: 'delivery_scope', session_id: fixtureSession })
    socket.message({ type: 'delivery_ready', rooms: [{ room_id: room.id, delivery_ordinal: 0 }] })
    expect(socket.sent.filter(frame => frame.type === 'send_message' || frame.type === 'delivery_ack')).toHaveLength(0)
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe('blocked')
    expect(queued()).toBeTruthy()
  })
  it('recovers live ledger storage failure via visible SAME-cache action, retaining draft and original queued UUID until the new barrier', async () => {
    await mount(); const first = Socket.instances[0]; first.open(); first.welcome()
    first.message({ type: 'message', delivery_ordinal: 1, message: row('Applied baseline') })
    await vi.advanceTimersByTimeAsync(300)
    const registration = first.sent.find(frame => frame.type === 'delivery_cache_register')!
    const key = `aero_cache_delivery_cursors_v1:actor:${fixtureSession}:${fixtureCache}`
    const saved = storage.getItem(key); const nativeSet = storage.setItem.bind(storage)
    let fail = true
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      if (fail && key.startsWith('aero_cache_delivery_cursors_v1:')) throw new Error('ledger unavailable')
      nativeSet(key, value)
    })
    first.message({ type: 'message', seq: 22, delivery_ordinal: 2, message: { ...row('Applied but uncheckpointed'), id: 'storage-gap' } })
    await flush()
    expect(first.readyState).toBe(2)
    expect(first.closes).toEqual([4001])
    expect(element.querySelector('.connection-banner')?.getAttribute('data-connection-phase')).toBe('storage_blocked')
    expect(element.querySelector('.connection-banner')?.textContent).toContain('已暂停自动重连')
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe('storage_blocked')
    expect(element.querySelector('.delivery-cache-banner')?.textContent).toContain('正文与原缓存身份仍在本页内存')
    expect(storage.getItem(key)).toBe(saved)
    expect([...element.querySelectorAll('button')].some(item => item.textContent?.trim() === '立即重连')).toBe(false)
    expect([...element.querySelectorAll('button')].some(item => item.textContent?.trim() === '初始化新消息缓存')).toBe(false)
    input(element, 'Original while storage blocked'); submit(element); await flush()
    const original = queued()!.client_message_id
    input(element, 'Unsent draft retained')
    expect(element.querySelector('.connection-pending-summary')?.textContent).toContain('等待连接 1')
    const oldAcks = first.sent.filter(frame => frame.type === 'delivery_ack').length
    first.message({ type: 'message', delivery_ordinal: 999, message: { ...row('OLD LATE FRAME'), id: 'old-late' } })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(Socket.instances).toHaveLength(1)
    expect(first.sent.filter(frame => frame.type === 'delivery_ack')).toHaveLength(oldAcks)
    expect(element.textContent).not.toContain('OLD LATE FRAME')
    fail = false
    button(element, '存储恢复后重连').click(); expect(Socket.instances).toHaveLength(1)
    first.end()
    const retry = button(element, '存储恢复后重连'); retry.click(); retry.click(); await flush()
    expect(Socket.instances).toHaveLength(2)
    const next = Socket.instances[1]; next.open()
    next.message({ type: 'welcome', participant: 'actor', capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'] })
    next.message({ type: 'delivery_scope', session_id: fixtureSession })
    expect(next.sent.at(-1)).toEqual({ type: 'delivery_cache_resume', cache_id: fixtureCache, credential: registration.credential })
    next.message({ type: 'delivery_cache_scope', session_id: fixtureSession, cache_id: fixtureCache, initialization: 'latest50_or_own_floor_not_full_sync' })
    next.message({ type: 'message', delivery_ordinal: 2, message: { ...row('Applied but uncheckpointed'), id: 'storage-gap' } })
    expect(next.sent.filter(frame => frame.type === 'send_message' || frame.type === 'delivery_ack')).toHaveLength(0)
    next.message({ type: 'delivery_ready', rooms: [{ room_id: room.id, delivery_ordinal: 2 }] }); await flush()
    expect(next.sent.filter(frame => frame.type === 'send_message').map(frame => frame.client_message_id)).toEqual([original])
    expect(next.sent.find(frame => frame.type === 'delivery_ack')?.delivery_ordinal).toBe(2)
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe('ready')
    expect(element.querySelector<HTMLTextAreaElement>('.composer textarea')?.value).toBe('Unsent draft retained')
    expect(element.textContent).toContain('Applied but uncheckpointed')
    next.message({ type: 'message_ack', client_message_id: original, message: { ...row('Original while storage blocked'), id: 'confirmed-storage-original' } }); await flush()
    expect(queued()).toBeUndefined()
  })
  it.each(['initial barrier', 'dynamic barrier', 'empty replay checkpoint'])('%s storage failure uses the same recovery surface without prematurely releasing the reliable queue', async (failure) => {
    await mount(); let first = Socket.instances[0]; first.open()
    if (failure === 'initial barrier') {
      first.message({ type: 'welcome', participant: 'actor', capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_room_ready_v1', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'] })
      first.message({ type: 'delivery_scope', session_id: fixtureSession })
      first.message({ type: 'delivery_cache_scope', session_id: fixtureSession, cache_id: fixtureCache, initialization: 'latest50_or_own_floor_not_full_sync' })
    } else first.welcome()
    first.message({ type: 'message', delivery_ordinal: 1, message: row('Baseline before storage failure') })
    if (failure === 'empty replay checkpoint') {
      await vi.advanceTimersByTimeAsync(300)
      first.end(); button(element, '立即重连').click(); first = Socket.instances[1]; first.open()
    }
    const nativeSet = storage.setItem.bind(storage)
    let fail = true
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      if (fail && key.startsWith('aero_cache_delivery_cursors_v1:')) throw new Error('ledger unavailable')
      nativeSet(key, value)
    })
    if (failure === 'dynamic barrier') {
      first.message({ type: 'message', delivery_ordinal: 1, message: { ...row('Dynamic body'), room_id: 'room-new' } })
      first.message({ type: 'delivery_room_ready', room_id: 'room-new', delivery_ordinal: 1 })
    } else if (failure === 'initial barrier') first.message({ type: 'delivery_ready', rooms: [{ room_id: room.id, delivery_ordinal: 1 }] })
    else first.welcome()
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe('storage_blocked')
    input(element, 'Do not release on failed replay'); submit(element); await flush()
    const original = queued()!.client_message_id
    const count = Socket.instances.length
    expect(first.readyState).toBe(2)
    button(element, '存储恢复后重连').click(); expect(Socket.instances).toHaveLength(count)
    first.end()
    const retry = button(element, '存储恢复后重连'); retry.click(); retry.click()
    const next = Socket.instances.at(-1)!; expect(Socket.instances).toHaveLength(count + 1)
    next.open(); next.message({ type: 'welcome', participant: 'actor', capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'] })
    next.message({ type: 'delivery_scope', session_id: fixtureSession })
    next.message({ type: 'delivery_cache_scope', session_id: fixtureSession, cache_id: fixtureCache, initialization: 'latest50_or_own_floor_not_full_sync' })
    next.message({ type: 'message', delivery_ordinal: 2, message: { ...row('Replay still cannot persist'), id: 'storage-retry-gap' } })
    next.message({ type: 'delivery_ready', rooms: [{ room_id: room.id, delivery_ordinal: 2 }] })
    expect(next.sent.filter(frame => frame.type === 'send_message' || frame.type === 'delivery_ack')).toHaveLength(0)
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe('storage_blocked')
    expect(next.readyState).toBe(2); next.end()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(Socket.instances).toHaveLength(count + 1); expect(queued()?.client_message_id).toBe(original)
    fail = false
  })
  it('access loss during storage blocking wins over same-cache recovery, even through an old visible action reference', async () => {
    await mount(); const first = Socket.instances[0]; first.open(); first.welcome()
    const nativeSet = storage.setItem.bind(storage)
    vi.spyOn(storage, 'setItem').mockImplementation((key, value) => {
      if (key.startsWith('aero_cache_delivery_cursors_v1:')) throw new Error('ledger unavailable')
      nativeSet(key, value)
    })
    first.message({ type: 'message', delivery_ordinal: 1, message: row('Private cached body') })
    const staleRetry = button(element, '存储恢复后重连')
    api.listMessages.mockRejectedValueOnce({ status: 403 })
    button(element, '刷新当前消息').click(); await flush()
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe('lost')
    expect(element.textContent).not.toContain('Private cached body')
    staleRetry.click(); await vi.advanceTimersByTimeAsync(2000)
    expect(Socket.instances).toHaveLength(1)
    expect([...element.querySelectorAll('button')].some(item => item.textContent?.trim() === '存储恢复后重连')).toBe(false)
    expect(button(element, '初始化新消息缓存')).toBeTruthy()
  })
  it.each(['delivery_cache_limit', 'delivery_cache_rejected'])('%s does not offer storage retry or release queued messages', async (code) => {
    await mount(); const socket = Socket.instances[0]; socket.open()
    input(element, 'Keep original blocked queue'); submit(element); await flush()
    socket.message({ type: 'welcome', participant: 'actor', capabilities: ['message_ack_v1', 'delivery_cursor_v2', 'delivery_session_cursor_v1', 'delivery_cache_cursor_v1'] })
    socket.message({ type: 'delivery_scope', session_id: fixtureSession }); socket.message({ type: 'error', code })
    expect(element.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state')).toBe(code === 'delivery_cache_limit' ? 'limit' : 'blocked')
    expect([...element.querySelectorAll('button')].some(item => item.textContent?.trim() === '存储恢复后重连')).toBe(false)
    expect(socket.sent.filter(frame => frame.type === 'send_message' || frame.type === 'delivery_ack')).toHaveLength(0)
    expect(queued()).toBeTruthy()
  })
  it('preserves the draft on browser offline and does not create another socket from network hints', async () => {
    await mount(); const socket = Socket.instances[0]; socket.open(); socket.welcome()
    input(element, 'Unsent local draft')
    online = false; window.dispatchEvent(new Event('offline')); await flush()
    expect(element.querySelector<HTMLTextAreaElement>('.composer textarea')?.value).toBe('Unsent local draft')
    expect(element.querySelector('.connection-banner')?.textContent).toContain('只是提示')
    online = true; window.dispatchEvent(new Event('online')); await flush()
    expect(Socket.instances).toHaveLength(1)
    expect(api.listMessages).toHaveBeenCalledOnce()
  })
  it('persists an offline send, reconnects through the original client and settles only its original server-confirmed id', async () => {
    await mount(); input(element, 'Queued while offline'); submit(element); await flush()
    const pending = queued()!
    expect(pending.room_id).toBe(room.id)
    expect(element.querySelector('.connection-pending-summary')?.textContent).toContain('等待连接 1')
    const first = Socket.instances[0]; first.end()
    button(element, '立即重连').click(); await flush()
    expect(Socket.instances).toHaveLength(2)
    const next = Socket.instances[1]; next.open(); next.welcome(); await flush()
    const sends = next.sent.filter(frame => frame.type === 'send_message')
    expect(sends).toHaveLength(1)
    expect(sends[0].client_message_id).toBe(pending.client_message_id)
    expect(element.querySelector('.connection-pending-summary')?.textContent).toContain('待确认 1')
    next.message({ type: 'message_ack', client_message_id: pending.client_message_id, message: { ...row('Queued while offline'), id: 'confirmed-id', client_message_id: pending.client_message_id } })
    await flush()
    expect(queued()).toBeUndefined()
    expect(element.querySelector('.message-delivery-status')).toBeNull()
    expect(element.querySelector('.connection-banner')).toBeNull()
    expect(element.querySelector('[data-message-id="confirmed-id"]')?.textContent).toContain('Queued while offline')
  })
  it('an exhausted unknown result remains failed across reconnect and manual retry uses the same id', async () => {
    await mount(); const first = Socket.instances[0]; first.open(); first.welcome()
    input(element, 'Never acknowledged'); submit(element); await flush()
    const original = queued()!.client_message_id
    await vi.advanceTimersByTimeAsync(27_001)
    expect(element.querySelector('.connection-pending-summary')?.textContent).toContain('失败或未确认 1')
    expect(first.sent.filter(frame => frame.type === 'send_message')).toHaveLength(3)
    first.end(); button(element, '立即重连').click(); const next = Socket.instances[1]; next.open(); next.welcome(); await flush()
    expect(element.querySelector('.connection-pending-summary')?.textContent).toContain('失败或未确认 1')
    expect(next.sent.filter(frame => frame.type === 'send_message')).toHaveLength(0)
    element.querySelector<HTMLButtonElement>('[data-testid="message-retry"]')!.click(); await flush()
    expect(next.sent.find(frame => frame.type === 'send_message')?.client_message_id).toBe(original)
  })
  it('refreshes the current head on actual reconnect without overwriting an edit draft or the composer', async () => {
    await mount(); const first = Socket.instances[0]; first.open(); first.welcome()
    input(element, 'Unsent composer')
    element.querySelector<HTMLButtonElement>('[aria-label="编辑消息 server-message"]')!.click()
    input(element, 'Local edit must survive', '.message-edit-form textarea')
    api.listMessages.mockResolvedValueOnce([row('New remote revision', 2)])
    first.end(); button(element, '立即重连').click(); const next = Socket.instances[1]; next.open(); next.welcome(); await flush()
    expect(api.listMessages).toHaveBeenCalledTimes(2)
    expect(element.querySelector<HTMLTextAreaElement>('.composer textarea')?.value).toBe('Unsent composer')
    expect(element.querySelector<HTMLTextAreaElement>('.message-edit-form textarea')?.value).toBe('Local edit must survive')
    expect(api.editMessage).not.toHaveBeenCalled()
    expect(Socket.instances).toHaveLength(2)
  })
  it('fresh reconnect denial force-clears history/edit/reply/draft even if discard confirmation would be declined', async () => {
    await mount(); const first = Socket.instances[0]; first.open(); first.welcome()
    element.querySelector<HTMLButtonElement>('[aria-label="回复消息 server-message"]')!.click()
    element.querySelector<HTMLButtonElement>('[aria-label="编辑消息 server-message"]')!.click()
    input(element, 'Private edit', '.message-edit-form textarea'); input(element, 'Private unsent draft')
    vi.mocked(window.confirm).mockReturnValue(false)
    api.listMessages.mockRejectedValueOnce({ status: 403 })
    first.end(); button(element, '立即重连').click(); Socket.instances[1].open(); Socket.instances[1].welcome(); await flush()
    expect(element.querySelector('.message-scroll')).toBeNull()
    expect(element.querySelector('.message-edit-form')).toBeNull()
    expect(element.querySelector('.composer-reply-context')).toBeNull()
    expect(element.textContent).not.toContain('Private edit')
    expect(element.textContent).not.toContain('Current head')
    expect(element.querySelectorAll('.room-item')).toHaveLength(0)
    expect(window.confirm).not.toHaveBeenCalled()
  })
  it('manual head refresh keeps the same visible history DOM and does not accumulate concurrent requests', async () => {
    await mount(); const history = element.querySelector('.message-scroll'); const article = element.querySelector('.message-row')
    let finish!: (rows: Message[]) => void
    api.listMessages.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const refresh = button(element, '刷新当前消息'); refresh.click(); refresh.click(); await flush()
    expect(api.listMessages).toHaveBeenCalledTimes(2)
    expect(element.querySelector('.message-scroll')).toBe(history)
    expect(element.querySelector('.message-row')).toBe(article)
    expect(history?.getAttribute('aria-busy')).toBe('true')
    expect(element.textContent).toContain('Current head')
    finish([row('After explicit refresh', 2)]); await flush()
    expect(history?.getAttribute('aria-busy')).toBe('false')
    expect(element.textContent).toContain('After explicit refresh')
  })
  it('ignores an old-room refresh denial after switching to another room', async () => {
    api.listRooms.mockResolvedValue([room, { ...room, id: 'room-b', name: 'Room B' }])
    await mount(); let reject!: (reason: unknown) => void
    api.listMessages.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
    button(element, '刷新当前消息').click()
    api.listMessages.mockResolvedValueOnce([{ ...row('Room B current'), id: 'b-current', room_id: 'room-b' }])
    element.querySelectorAll<HTMLButtonElement>('.room-item')[1].click(); await flush()
    reject({ status: 403 }); await flush()
    expect(element.querySelector('h1')?.textContent).toContain('Room B')
    expect(element.querySelector('.message-scroll')?.textContent).toContain('Room B current')
    expect(element.querySelectorAll('.room-item')).toHaveLength(2)
  })
  it('surfaces an actual queue persistence failure instead of promising offline durability', async () => {
    await mount(); vi.spyOn(storage, 'setItem').mockImplementation(() => { throw new Error('quota') })
    input(element, 'In memory only'); submit(element); await flush()
    expect(element.querySelector('.connection-banner')?.textContent).toContain('1 条消息未可靠保存到本地')
    expect(element.querySelector('.message-persistence-warning')?.textContent).toContain('丢失')
    expect(queued()).toBeUndefined()
  })
  it('does not misreport a failed initial read as an empty room', async () => {
    api.listMessages.mockRejectedValueOnce(new Error('network unavailable'))
    await mount()
    expect(element.querySelector('.message-scroll')?.textContent).toContain('不能据此判断房间为空')
    expect(element.querySelector('.message-scroll')?.textContent).not.toContain('暂无消息')
    api.listMessages.mockResolvedValueOnce([])
    button(element, '刷新当前消息').click(); await flush()
    expect(element.querySelector('.message-scroll')?.textContent).toContain('暂无消息')
    expect(element.querySelector('.message-scroll')?.textContent).not.toContain('不能据此判断')
  })
  it('labels cached history and presence as stale after disconnect or a failed fresh read', async () => {
    await mount(); const socket = Socket.instances[0]; socket.open(); socket.welcome()
    socket.message({ type: 'presence', room_id: room.id, online: ['peer'] })
    expect(element.querySelector('.presence-sidebar h2')?.textContent).toBe('在线成员')
    expect(element.querySelectorAll('.presence-list li')).toHaveLength(1)
    socket.end(); await flush()
    expect(element.querySelector('.presence-sidebar h2')?.textContent).toBe('上次在线名单')
    expect(element.querySelector('.presence-sidebar')?.textContent).toContain('可能过期')
    expect(element.querySelectorAll('.presence-list li')).toHaveLength(1)
    api.listMessages.mockRejectedValueOnce(new Error('fresh read unavailable'))
    button(element, '刷新当前消息').click(); await flush()
    expect(element.querySelector('.message-scroll')?.textContent).toContain('Current head')
    expect(element.querySelector('.message-scroll')?.textContent).toContain('仅为缓存')
  })
  it('shows auth recovery, keeps the draft, disables submission and uses explicit login without opening another socket', async () => {
    const encode = (value: unknown) => btoa(JSON.stringify(value)).replaceAll('=', '')
    session.token = `${encode({ alg: 'none' })}.${encode({ exp: 1 })}.sig`
    await mount(); input(element, 'Not silently sent'); await flush()
    expect(element.querySelector('.connection-banner')?.getAttribute('data-connection-phase')).toBe('auth')
    expect(element.querySelector<HTMLButtonElement>('.composer button[type=submit]')?.disabled).toBe(true)
    expect(Socket.instances).toHaveLength(0)
    button(element, '重新登录').click(); await flush()
    expect(logout).toHaveBeenCalledOnce()
    expect(element.querySelector<HTMLTextAreaElement>('.composer textarea')?.value).toBe('Not silently sent')
  })
})
