// Shared, deliberately small ChatShell harness for the A18 timeline
// accessibility regressions. It owns only the volatile browser fixtures; the
// real ChatShell, timeline, panels and WebSocket consumer stay under test.
import { render } from 'solid-js/web'
import { ChatShell } from '../../src/ChatShell'
import type { Participant } from '../../src/api'
import { cacheHandshake } from '../../test-support/cache_handshake'

interface FakeEvent {
  data?: string
  code?: number
  reason?: string
}

export class FakeWebSocket {
  static OPEN = 1
  static instances: FakeWebSocket[] = []
  readyState = 0
  readonly url: string
  readonly sent: string[] = []
  private listeners = new Map<string, Set<(event: FakeEvent) => void>>()

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  addEventListener(name: string, callback: (event: FakeEvent) => void): void {
    if (!this.listeners.has(name)) this.listeners.set(name, new Set())
    this.listeners.get(name)!.add(callback)
  }

  emit(name: string, event: FakeEvent = {}): void {
    for (const callback of this.listeners.get(name) ?? []) callback(event)
  }

  message(frame: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(frame) })
  }

  open(rooms: string[] = ['room-a']): void {
    this.readyState = FakeWebSocket.OPEN
    this.emit('open')
    cacheHandshake(this, participant().id, rooms)
  }

  send(raw: string): void { this.sent.push(raw) }
  close(): void { this.readyState = 3 }
}

const PARTICIPANT_ID = '00000000000000000000000001'

export function participant(): Participant {
  return { id: PARTICIPANT_ID, display_name: 'Ari', email: 'ari@example.test' }
}

export function installWebSocket(): () => void {
  const previous = globalThis.WebSocket
  FakeWebSocket.instances = []
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  return () => {
    if (previous) globalThis.WebSocket = previous
    else Reflect.deleteProperty(globalThis, 'WebSocket')
  }
}

export function createMemoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    clear() { values.clear() },
    getItem(key: string) { return values.get(String(key)) ?? null },
    key(index: number) { return [...values.keys()][index] ?? null },
    removeItem(key: string) { values.delete(String(key)) },
    setItem(key: string, value: string) { values.set(String(key), String(value)) },
  }
}

export function installStorage(): () => void {
  const previousGlobal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const previousWindow = Object.getOwnPropertyDescriptor(window, 'localStorage')
  const storage = createMemoryStorage()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
  return () => {
    if (previousGlobal) Object.defineProperty(globalThis, 'localStorage', previousGlobal)
    else Reflect.deleteProperty(globalThis, 'localStorage')
    if (previousWindow) Object.defineProperty(window, 'localStorage', previousWindow)
    else Reflect.deleteProperty(window, 'localStorage')
  }
}

export function mountChat(): { container: HTMLElement; unmount: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(() => <ChatShell participant={participant()} onLogout={async () => {}} />, container)
  return {
    container,
    unmount: () => {
      dispose()
      container.remove()
    },
  }
}

export function message(id: string, roomId: string, text: string, version = 1) {
  return {
    id,
    room_id: roomId,
    sender_id: PARTICIPANT_ID,
    created_at: '2026-05-01T12:00:00Z',
    version,
    blocks: [{ type: 'text' as const, content: text }],
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

export async function flushPromises(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}

export async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 120; index += 1) {
    await flushPromises()
    if (check()) return
  }
  throw new Error(`Timed out waiting for ${label}`)
}

export function clickButton(label: string, root: ParentNode = document): HTMLButtonElement {
  const button = [...root.querySelectorAll<HTMLButtonElement>('button')]
    .find((element) => element.textContent?.trim() === label)
  if (!button) throw new Error(`Missing button: ${label}`)
  button.click()
  return button
}

export function setInput(selector: string, value: string, root: ParentNode = document): void {
  const field = root.querySelector<HTMLInputElement>(selector)
  if (!field) throw new Error(`Missing input: ${selector}`)
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

export function announcer(root: ParentNode): string {
  return root.querySelector<HTMLElement>('[data-message-announcer]')?.textContent ?? ''
}
