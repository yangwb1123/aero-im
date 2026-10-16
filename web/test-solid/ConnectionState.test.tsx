import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { createConnectionState } from '../src/core/realtime/createConnectionState'
import { ConnectionBadge, ConnectionBanner } from '../src/features/messaging/ConnectionBanner'
import { summarizePendingForRoom, type PendingSummary } from '../src/features/messaging/pending_summary'
import type { PendingDelivery } from '../delivery.js'

const cleanups: Array<() => void> = []
let onlineDescriptor: PropertyDescriptor | undefined
let networkOnline = true
function setup() {
  return createRoot(dispose => {
    cleanups.push(dispose)
    const callbacks = new Map<string, (value?: unknown) => void>()
    const unsubscribe = vi.fn()
    const retry = vi.fn(() => true)
    const state = createConnectionState({
      subscribe: (event, callback) => { callbacks.set(event, callback); return () => { callbacks.delete(event); unsubscribe(event) } },
      retryConnection: retry,
    })
    return { state, retry, unsubscribe, callbacks, emit: (value: unknown) => callbacks.get('status')?.(value), dispose }
  })
}
function network(online: boolean) {
  networkOnline = online
  window.dispatchEvent(new Event(online ? 'online' : 'offline'))
}
const empty: PendingSummary = { total: 0, waiting: 0, sending: 0, retrying: 0, failed: 0, persistenceWarnings: 0 }
function mount(view: ReturnType<typeof setup>, initial = empty, login = vi.fn(async () => {})) {
  const element = document.createElement('div'); document.body.append(element)
  let setPending!: (value: PendingSummary) => void
  const dispose = render(() => {
    const [pending, set] = createSignal(initial); setPending = set
    return <><ConnectionBadge state={view.state} /><ConnectionBanner state={view.state} pending={pending()} onLogin={login} /></>
  }, element)
  cleanups.push(() => { dispose(); element.remove() })
  return { element, setPending, login }
}
beforeEach(() => {
  networkOnline = true
  onlineDescriptor = Object.getOwnPropertyDescriptor(navigator, 'onLine')
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => networkOnline })
})
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  if (onlineDescriptor) Object.defineProperty(navigator, 'onLine', onlineDescriptor)
  else Reflect.deleteProperty(navigator, 'onLine')
  vi.useRealTimers(); vi.restoreAllMocks()
})

describe('one transport connection projection', () => {
  it('distinguishes initial connection, backoff, in-flight reconnect, connection and auth', () => {
    const view = setup()
    expect(view.state.phase()).toBe('connecting')
    view.emit('wait'); expect(view.state.phase()).toBe('reconnecting')
    expect(view.state.canRetry()).toBe(true)
    view.emit('connecting'); expect(view.state.phase()).toBe('reconnecting')
    expect(view.state.canRetry()).toBe(false)
    view.emit('up'); expect(view.state.phase()).toBe('connected')
    expect(view.state.recoveries()).toBe(0)
    view.emit('down'); view.emit('up')
    expect(view.state.recoveries()).toBe(1)
    view.emit('auth'); expect(view.state.phase()).toBe('auth')
    expect(view.state.retry()).toBe(false)
  })
  it('browser offline does not close a live connection or clear a pending server confirmation', () => {
    const view = setup(); view.emit('up')
    const ui = mount(view, { ...empty, total: 1, sending: 1 })
    network(false)
    expect(view.state.phase()).toBe('connected')
    expect(ui.element.textContent).toContain('浏览器离线提示')
    expect(ui.element.textContent).toContain('待确认 1')
    expect(ui.element.textContent).toContain('只是提示')
    network(true)
    expect(ui.element.textContent).toContain('实时已连接')
    expect(ui.element.textContent).toContain('待确认 1')
    expect(view.retry).not.toHaveBeenCalled()
  })
  it('only explicit eligible retry uses the original client; network-online never starts another retry', () => {
    const view = setup(); view.emit('wait')
    network(false); expect(view.state.retry()).toBe(false)
    network(true); expect(view.retry).not.toHaveBeenCalled()
    view.retry.mockReturnValueOnce(false)
    expect(view.state.retry()).toBe(false)
    expect(view.state.retry()).toBe(true)
    expect(view.retry).toHaveBeenCalledTimes(2)
    view.emit('connecting'); expect(view.state.retry()).toBe(false)
  })
  it('auth expiry is terminal for this owner and does not become reconnecting on late status events', () => {
    const view = setup(); view.emit('up')
    view.callbacks.get('auth_expired')?.()
    expect(view.state.phase()).toBe('auth')
    view.emit('down'); view.emit('up')
    expect(view.state.phase()).toBe('auth')
    expect(view.state.canRetry()).toBe(false)
  })
  it('cleans both network listeners/subscriptions and rejects late callbacks without introducing timers', () => {
    vi.useFakeTimers()
    const remove = vi.spyOn(window, 'removeEventListener')
    const view = setup(); const callback = view.callbacks.get('status')!; const auth = view.callbacks.get('auth_expired')!
    expect(vi.getTimerCount()).toBe(0)
    view.dispose(); callback('up'); auth(); network(false)
    expect(view.state.phase()).toBe('connecting')
    expect(view.state.browserOffline()).toBe(false)
    expect(view.unsubscribe).toHaveBeenCalledTimes(2)
    expect(remove.mock.calls.filter(([event]) => event === 'offline' || event === 'online')).toHaveLength(2)
    expect(view.state.retry()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('connection/queue surface', () => {
  it('is quiet once connected with no pending rows, but is a polite status while waiting', () => {
    const view = setup(); const ui = mount(view)
    expect(ui.element.querySelector('.connection-banner')?.getAttribute('aria-live')).toBe('polite')
    view.emit('up')
    expect(ui.element.querySelector('.connection-banner')).toBeNull()
    expect(ui.element.textContent).toContain('实时已连接')
  })
  it('keeps queue states and storage warnings separate and never marks failed/unknown messages sent on open', () => {
    const view = setup()
    const ui = mount(view, { ...empty, total: 4, waiting: 1, sending: 1, retrying: 1, failed: 1, persistenceWarnings: 1 })
    expect(ui.element.textContent).toContain('本房间待处理 4')
    expect(ui.element.textContent).toContain('刷新或关闭页面可能丢失')
    view.emit('up')
    expect(ui.element.textContent).toContain('失败或未确认 1')
    expect(ui.element.textContent).toContain('不要另发一条')
    ui.setPending(empty)
    expect(ui.element.querySelector('.connection-banner')).toBeNull()
  })
  it('offers an available manual reconnect button only during backoff', () => {
    const view = setup(); const ui = mount(view)
    view.emit('wait')
    const button = ui.element.querySelector<HTMLButtonElement>('.connection-banner button')!
    expect(button.textContent).toBe('立即重连')
    button.click(); expect(view.retry).toHaveBeenCalledOnce()
    view.emit('connecting'); expect(ui.element.querySelector('.connection-banner button')).toBeNull()
  })
  it('single-flights explicit re-login and catches a rejected logout without losing the queue projection', async () => {
    const view = setup(); view.emit('auth')
    let reject!: (reason: unknown) => void
    const login = vi.fn(() => new Promise<void>((_, fail) => { reject = fail }))
    const ui = mount(view, { ...empty, total: 1, failed: 1 }, login)
    const button = ui.element.querySelector<HTMLButtonElement>('.connection-banner button')!
    button.click(); button.click()
    expect(login).toHaveBeenCalledOnce()
    expect(button.disabled).toBe(true)
    reject(new Error('lost response'))
    for (let n = 0; n < 5; n += 1) await Promise.resolve()
    expect(ui.element.querySelector('[role=alert]')?.textContent).toContain('无法完成退出')
    expect(ui.element.textContent).toContain('失败或未确认 1')
    expect(button.disabled).toBe(false)
  })
  it('counts only the current-room original queue without exposing payloads or mutating rows', () => {
    const rows = ['waiting', 'sending', 'retrying', 'failed'].map((status, index) => ({
      room_id: 'room-a', delivery_status: status, persistence_warning: index === 3, blocks: [{ type: 'text', content: 'private payload' }],
    })) as PendingDelivery[]
    const before = structuredClone(rows)
    rows.push({ room_id: 'room-b', delivery_status: 'waiting' } as PendingDelivery)
    expect(summarizePendingForRoom(rows, 'room-a')).toEqual({ total: 4, waiting: 1, sending: 1, retrying: 1, failed: 1, persistenceWarnings: 1 })
    expect(summarizePendingForRoom(rows, '')).toEqual(empty)
    expect(rows.slice(0, 4)).toEqual(before)
    expect(JSON.stringify(summarizePendingForRoom(rows, 'room-a'))).not.toContain('private payload')
  })
})
