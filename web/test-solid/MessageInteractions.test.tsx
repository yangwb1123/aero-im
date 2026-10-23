// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { ChatShell } from '../src/ChatShell'
import { cacheHandshake } from '../test-support/cache_handshake'

const mockApi = vi.hoisted(() => ({
  listWorkspaces: vi.fn(),
  unreadSummary: vi.fn(),
  listRooms: vi.fn(),
  listSessions: vi.fn(),
  revokeOtherSessions: vi.fn(),
  createRoom: vi.fn(),
  listMessages: vi.fn(),
  getMessage: vi.fn(),
  searchRoom: vi.fn(),
  recallMessage: vi.fn(),
  deleteMessage: vi.fn(),
  markUnread: vi.fn(),
  roomAccess: vi.fn(),
  toggleReaction: vi.fn(),
  reactionsBatch: vi.fn(),
  editMessage: vi.fn(),
  listCanvases: vi.fn(),
  createCanvas: vi.fn(),
  getCanvas: vi.fn(),
  listCanvasOps: vi.fn(),
  appendCanvasOp: vi.fn(),
  refresh: vi.fn(),
}))

vi.mock('../src/api', async () => ({
  ...(await vi.importActual<typeof import('../src/api')>('../src/api')),
  api: mockApi,
  messageText: (message: { blocks?: Array<{ type?: string; content?: string }> }) => (
    (message.blocks ?? []).filter((block) => block.type === 'text' || !block.type)
      .map((block) => block.content ?? '').join('')
  ),
  sessionStorage: {
    get token() { return 'test-access-token' },
    get refresh() { return null },
    get participantId() { return 'participant-1' },
    set() {},
    clear() {},
  },
}))

interface FakeEvent {
  data?: string
  code?: number
  reason?: string
}

class FakeWebSocket {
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

  open(): void {
    this.readyState = FakeWebSocket.OPEN
    this.emit('open')
    cacheHandshake(this, 'participant-1')
  }

  send(raw: string): void { this.sent.push(raw) }
  close(): void { this.readyState = 3 }
}

const participant = { id: 'participant-1', display_name: 'Ari' }
const roomA = { id: 'room-a', name: 'Room A', kind: 'group' }
const roomB = { id: 'room-b', name: 'Room B', kind: 'channel' }

const ulid = (suffix: string): string => suffix.padStart(26, '0')

function message(id: string, roomId: string, text: string, version = 1, senderId = participant.id) {
  return {
    id,
    room_id: roomId,
    sender_id: senderId,
    created_at: '2026-05-01T12:00:00Z',
    version,
    blocks: [{ type: 'text', content: text }],
  }
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    await flushPromises()
    if (check()) return
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function mountChat(): { container: HTMLElement; unmount: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(() => <ChatShell participant={participant} onLogout={async () => {}} />, container)
  return { container, unmount: () => { dispose(); container.remove() } }
}

function enterEdit(container: HTMLElement, messageId: string): HTMLTextAreaElement {
  const button = container.querySelector<HTMLButtonElement>(`[aria-label="编辑消息 ${messageId}"]`)
  if (!button) throw new Error(`Missing edit action for ${messageId}`)
  button.click()
  const editor = container.querySelector<HTMLTextAreaElement>(`[aria-label="编辑消息内容 ${messageId}"]`)
  if (!editor) throw new Error(`Missing editor for ${messageId}`)
  return editor
}

function setInput(editor: HTMLTextAreaElement, value: string): void {
  editor.value = value
  editor.dispatchEvent(new Event('input', { bubbles: true }))
}

function createMemoryStorage(): Storage {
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

function pendingEntryKey(participantId: string, clientMessageId: string): string {
  return `aero_pending_delivery_v1:${participantId}:item:${clientMessageId}`
}

function storedPendingEntry(storage: Storage, participantId: string): {
  key: string
  item: Record<string, unknown>
} | null {
  const prefix = `aero_pending_delivery_v1:${participantId}:item:`
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (!key?.startsWith(prefix)) continue
    try {
      const record = JSON.parse(storage.getItem(key) ?? 'null') as { item?: unknown } | null
      if (record?.item && typeof record.item === 'object') {
        return { key, item: record.item as Record<string, unknown> }
      }
    } catch { /* skip malformed test storage entries */ }
  }
  return null
}

describe('Solid message actions', () => {
  let previousWebSocket: typeof WebSocket | undefined
  let previousConfirm: typeof window.confirm
  let previousLocalStorage: PropertyDescriptor | undefined
  let previousWindowLocalStorage: PropertyDescriptor | undefined
  let testLocalStorage: Storage
  let mounted: ReturnType<typeof mountChat> | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.markUnread.mockReset()
    mockApi.roomAccess.mockReset()
    previousWebSocket = globalThis.WebSocket
    previousConfirm = window.confirm
    previousLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    previousWindowLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
    testLocalStorage = createMemoryStorage()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: testLocalStorage })
    Object.defineProperty(window, 'localStorage', { configurable: true, value: testLocalStorage })
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    mockApi.listWorkspaces.mockResolvedValue([])
    mockApi.unreadSummary.mockResolvedValue({ rooms: [] })
    mockApi.listRooms.mockResolvedValue([roomA])
    mockApi.listSessions.mockResolvedValue([])
    mockApi.revokeOtherSessions.mockResolvedValue({ revoked_count: 0 })
    mockApi.createRoom.mockResolvedValue(roomB)
    mockApi.listMessages.mockResolvedValue([])
    mockApi.getMessage.mockResolvedValue(message('message-1', 'room-a', 'Fresh server version', 2))
    mockApi.recallMessage.mockResolvedValue(message('message-1', 'room-a', 'Recalled'))
    mockApi.deleteMessage.mockResolvedValue(undefined)
    mockApi.markUnread.mockResolvedValue({ ok: true, room_id: roomA.id, last_read_message_id: null })
    mockApi.roomAccess.mockResolvedValue({ count: 0 })
    mockApi.toggleReaction.mockResolvedValue({ message_id: 'message-1', emoji: '👍', op: 'add' })
    mockApi.reactionsBatch.mockResolvedValue({})
    mockApi.editMessage.mockImplementation(async (
      id: string,
      blocks: Array<{ type: string; content: string }>,
      expectedVersion?: number,
    ) => ({
      ...message(id, 'room-a', blocks.map((block) => block.content).join(''), (expectedVersion ?? 1) + 1),
      edited_at: '2026-05-01T12:01:00Z',
    }))
    mockApi.listCanvases.mockResolvedValue([])
    mockApi.createCanvas.mockResolvedValue({})
    mockApi.getCanvas.mockResolvedValue({})
    mockApi.listCanvasOps.mockResolvedValue({ canvas_id: '', since: 0, ops: [] })
    mockApi.appendCanvasOp.mockResolvedValue({})
    mockApi.refresh.mockRejectedValue(new Error('not used'))
    testLocalStorage.setItem('aero_pid', participant.id)
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    if (previousWebSocket) globalThis.WebSocket = previousWebSocket
    else Reflect.deleteProperty(globalThis, 'WebSocket')
    window.confirm = previousConfirm
    testLocalStorage.clear()
    if (previousLocalStorage) Object.defineProperty(globalThis, 'localStorage', previousLocalStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
    if (previousWindowLocalStorage) Object.defineProperty(window, 'localStorage', previousWindowLocalStorage)
    else Reflect.deleteProperty(window, 'localStorage')
  })

  it('keeps authorized source location highlighted across a newer WS object replacement', async () => {
    const id = '00000000000000000000000003'
    const original = message(id, roomA.id, 'Located source', 1)
    mockApi.listMessages.mockResolvedValue([original]); mockApi.getMessage.mockResolvedValue(original)
    mockApi.searchRoom.mockResolvedValue({ results: [{ score: 1, message: original }] })
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    try {
      mounted = mountChat(); await waitFor(() => !!mounted!.container.querySelector('[data-message-id]'), 'loaded source')
      const socket = FakeWebSocket.instances[0]; socket.open()
      const click = (label: string): void => {
        const node = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
        if (!node) throw new Error(label); node.click()
      }
      click('搜索与 AI')
      const input = document.querySelector<HTMLInputElement>('[aria-label="搜索当前房间"]')!
      input.value = 'source'; input.dispatchEvent(new Event('input', { bubbles: true })); click('搜索当前房间')
      await flushPromises(); click('定位原消息')
      await waitFor(() => !!mounted!.container.querySelector('.located-message'), 'located row')
      await flushPromises()
      const located = mounted.container.querySelector<HTMLElement>('.located-message')!
      expect(located.getAttribute('aria-current')).toBe('true')
      const focusControl = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.trim() === '聚焦已定位消息')!
      expect(focusControl).toBeTruthy()
      expect(document.activeElement).not.toBe(located)
      focusControl.focus(); focusControl.click()
      expect(document.activeElement).toBe(located)
      located.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(document.activeElement).toBe(focusControl)
      socket.message({ type: 'edited', event: message(id, roomA.id, 'Newer located source', 2) })
      await waitFor(() => !!mounted!.container.querySelector('.located-message')?.textContent?.includes('Newer located source'), 'location survived revision merge')
    } finally { if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previous); else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView') }
  })
  it('keeps history controls, completion and a read failure outside the non-live log with a stable retry control', async () => {
    const newest = Array.from({ length: 100 }, (_, index) =>
      message(String(221 + index).padStart(26, '0'), 'room-a', `Newer row ${index}`))
    const older = Array.from({ length: 100 }, (_, index) =>
      message(String(121 + index).padStart(26, '0'), 'room-a', `Older row ${index}`))
    let failOlder = true
    mockApi.listMessages.mockImplementation(async (_room: string, before?: string) => {
      if (!before) return newest
      if (failOlder) { failOlder = false; throw new Error('older unavailable') }
      return older
    })
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 100, 'head rows')
    const log = mounted.container.querySelector<HTMLElement>('#message-log')!
    const controls = mounted.container.querySelector<HTMLElement>('.message-history-controls')!
    const status = mounted.container.querySelector<HTMLElement>('[data-history-status]')!
    const announcer = mounted.container.querySelector<HTMLElement>('[data-message-announcer]')!
    expect(log.getAttribute('aria-live')).toBe('off')
    expect(log.contains(controls)).toBe(false)
    expect(log.contains(status)).toBe(false)
    expect(status.getAttribute('role')).toBe('status')
    expect(announcer.getAttribute('role')).toBe('status')
    const load = [...controls.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === '加载更早消息')!
    load.focus(); load.click()
    await waitFor(() => mounted!.container.querySelector('[role=alert]') !== null, 'older failure alert')
    const alert = mounted.container.querySelector<HTMLElement>('[role=alert]')!
    expect(alert.textContent).toContain('older unavailable')
    expect(log.contains(alert)).toBe(false)
    expect(document.activeElement).toBe(load)
    expect(status.textContent).toBe('')
    load.click()
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 200, 'retried older page')
    expect(document.activeElement).toBe(load)
    expect(status.textContent).toContain('已加载 100 条更早消息')
    expect(announcer.textContent).not.toContain('Older row')
  })

  it('keeps refresh focus and never announces refreshed history as new arrivals', async () => {
    const head = Array.from({ length: 100 }, (_, index) =>
      message(String(201 + index).padStart(26, '0'), 'room-a', `Refresh row ${index}`))
    mockApi.listMessages.mockResolvedValue(head)
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 100, 'head rows')
    const refresh = [...mounted.container.querySelectorAll<HTMLButtonElement>('.message-history-controls button')]
      .find((button) => button.textContent?.trim() === '刷新当前消息')!
    refresh.focus(); refresh.click()
    await waitFor(() => mounted!.container.querySelector('[data-history-status]')?.textContent === '当前消息已刷新。', 'refresh completion')
    expect(document.activeElement).toBe(refresh)
    expect(mounted.container.querySelector('[data-message-announcer]')?.textContent).toBe('')
    expect(mounted.container.querySelector('#message-log')?.getAttribute('aria-live')).toBe('off')
  })

  it('keeps the last page as a stable keyboard landing point instead of unmounting the focused control', async () => {
    const head = Array.from({ length: 100 }, (_, index) =>
      message(String(121 + index).padStart(26, '0'), 'room-a', `Recent row ${index}`))
    const older = Array.from({ length: 100 }, (_, index) =>
      message(String(21 + index).padStart(26, '0'), 'room-a', `Older row ${index}`))
    const last = Array.from({ length: 20 }, (_, index) =>
      message(String(1 + index).padStart(26, '0'), 'room-a', `Oldest row ${index}`))
    mockApi.listMessages.mockResolvedValueOnce(head).mockResolvedValueOnce(older).mockResolvedValueOnce(last)
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 100, 'head rows')
    const load = [...mounted.container.querySelectorAll<HTMLButtonElement>('.message-history-controls button')]
      .find((button) => button.textContent?.trim() === '加载更早消息')!
    load.focus(); load.click()
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 200, 'first older page')
    expect(document.activeElement).toBe(load)
    load.click()
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 220, 'last older page')
    expect(document.activeElement).toBe(load)
    expect(load.textContent?.trim()).toBe('没有更早消息')
    expect(load.getAttribute('aria-disabled')).toBe('true')
    expect(mounted.container.querySelector('[data-history-status]')?.textContent).toContain('已加载 20 条更早消息')
    const calls = mockApi.listMessages.mock.calls.length
    load.click(); await flushPromises()
    expect(mockApi.listMessages).toHaveBeenCalledTimes(calls)
    expect(document.activeElement).not.toBe(document.body)
  })

  it('announces the first and identical consecutive live messages without keeping body text', async () => {
    mockApi.listMessages.mockResolvedValue([])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('暂无消息') === true, 'initial empty history')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    socket.message({ type: 'message', message: message('first-live', 'room-a', 'Same preview') })
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 1, 'first live row')
    await flushPromises()
    const announcer = (): string => mounted!.container.querySelector<HTMLElement>('[data-message-announcer]')?.textContent ?? ''
    expect(announcer()).toContain('新到达 1 条消息')
    expect(announcer()).not.toContain('Same preview')
    socket.message({ type: 'message', message: message('second-live', 'room-a', 'Same preview') })
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 2, 'second identical live row')
    await flushPromises()
    expect(announcer()).toContain('新到达 2 条消息')
    expect(announcer()).not.toContain('Same preview')
    socket.message({ type: 'deleted', room_id: 'room-a', id: 'first-live' })
    socket.message({
      type: 'recalled',
      message: { ...message('second-live', 'room-a', 'Same preview'), version: 2, recalled_at: '2026-05-01T12:02:00Z' },
    })
    await flushPromises()
    expect(announcer()).toContain('新到达 2 条消息')
    expect(announcer()).not.toContain('Same preview')
    socket.message({
      type: 'edited',
      event: { ...message('second-live', 'room-a', 'Same preview'), version: 3, cache_unavailable: true },
    })
    await flushPromises()
    expect(announcer()).not.toContain('Same preview')
    expect(mounted.container.querySelector('#message-log')?.getAttribute('aria-live')).toBe('off')
  })

  it('cancels a late locate after a room switch instead of scrolling or focusing', async () => {
    const original = message('late-locate-source', 'room-a', 'Late source')
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => roomId === roomA.id ? [original] : [])
    mockApi.searchRoom.mockResolvedValue({ results: [{ score: 1, message: original }] })
    let resolveGet!: (value: ReturnType<typeof message>) => void
    mockApi.getMessage.mockReturnValue(new Promise((resolve) => { resolveGet = resolve }))
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    const scroll = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    try {
      mounted = mountChat()
      await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
      await waitFor(() => mounted!.container.textContent?.includes('Late source') === true, 'room A row')
      const socket = FakeWebSocket.instances[0]; socket.open()
      const click = (label: string): void => {
        const node = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === label)
        if (!node) throw new Error(label); node.click()
      }
      click('搜索与 AI')
      const input = document.querySelector<HTMLInputElement>('[aria-label="搜索当前房间"]')!
      input.value = 'source'; input.dispatchEvent(new Event('input', { bubbles: true })); click('搜索当前房间')
      await flushPromises(); click('定位原消息')
      await waitFor(() => mockApi.getMessage.mock.calls.length === 1, 'late locate read')
      ;[...mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')]
        .find((item) => item.textContent?.includes('Room B'))!.click()
      await waitFor(() => mounted!.container.textContent?.includes('暂无消息') === true, 'room B selection')
      resolveGet(original)
      await flushPromises()
      expect(mounted.container.querySelector('.located-message')).toBeNull()
      expect(scroll).not.toHaveBeenCalled()
    } finally {
      if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previous)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it('shows an optimistic outgoing message and settles it by the exact ACK id', async () => {
    mockApi.listMessages.mockResolvedValue([])
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.composer') !== null, 'composer')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    const composer = mounted.container.querySelector<HTMLFormElement>('.composer')!
    setInput(composer.querySelector<HTMLTextAreaElement>('textarea')!, 'Durable send')
    composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.querySelector('.message-delivery-status') !== null, 'optimistic delivery')
    const frame = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .find((sent) => sent.type === 'send_message')
    expect(frame?.client_message_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(mounted.container.textContent).toContain('Durable send')
    expect(mounted.container.textContent).toContain('发送中')

    socket.message({
      type: 'message_ack',
      client_message_id: frame!.client_message_id,
      message: message('canonical-message', 'room-a', 'Durable send'),
    })
    await waitFor(() => mounted!.container.querySelector('.message-delivery-status') === null, 'canonical ACK')
    expect(mounted.container.textContent).toContain('Durable send')
    expect(mounted.container.querySelectorAll('.message-row')).toHaveLength(1)
  })

  it('settles a restored send when history already contains its client id', async () => {
    mockApi.listMessages.mockResolvedValue([])
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.composer') !== null, 'composer')
    const composer = mounted.container.querySelector<HTMLFormElement>('.composer')!
    setInput(composer.querySelector<HTMLTextAreaElement>('textarea')!, 'Found in history')
    composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.textContent?.includes('已加入待发送队列') === true, 'offline queue')
    const saved = storedPendingEntry(testLocalStorage, participant.id)
    expect(saved).not.toBeNull()
    const clientMessageId = saved!.item.client_message_id as string
    mounted.unmount()
    mounted = undefined

    let resolveHistory: ((history: Array<ReturnType<typeof message>>) => void) | undefined
    mockApi.listMessages.mockImplementation(() => new Promise((resolve) => {
      resolveHistory = resolve
    }))
    mounted = mountChat()
    await waitFor(() => resolveHistory !== undefined, 'deferred history request')
    const socket = FakeWebSocket.instances[1]
    socket.open()
    await waitFor(() => socket.sent.some((raw) => {
      const frame = JSON.parse(raw) as Record<string, unknown>
      return frame.type === 'send_message' && frame.client_message_id === clientMessageId
    }), 'restored outgoing message')

    resolveHistory?.([{ ...message('canonical-from-history', 'room-a', 'Found in history'), client_message_id: clientMessageId }])
    await waitFor(() => mounted!.container.querySelector('.message-delivery-status') === null, 'history reconciliation')
    expect(mounted.container.textContent).toContain('Found in history')
    expect(mounted.container.querySelectorAll('.message-row')).toHaveLength(1)
  })

  it('offers an explicit retry for a non-retryable NACK with the same client id', async () => {
    mockApi.listMessages.mockResolvedValue([])
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.composer') !== null, 'composer')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    const composer = mounted.container.querySelector<HTMLFormElement>('.composer')!
    setInput(composer.querySelector<HTMLTextAreaElement>('textarea')!, 'Retry me')
    composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.querySelector('.message-delivery-status') !== null, 'outgoing message')
    const sendFrames = (): Array<Record<string, unknown>> => socket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((frame) => frame.type === 'send_message')
    const originalId = sendFrames()[0]?.client_message_id
    expect(originalId).toBeTruthy()
    socket.message({ type: 'message_nack', client_message_id: originalId, msg: 'Rejected once', retryable: false })
    await waitFor(() => mounted!.container.querySelector('[data-testid="message-retry"]') !== null, 'failed send retry button')
    expect(mounted.container.textContent).toContain('Rejected once')
    const storedFailure = storedPendingEntry(testLocalStorage, participant.id)
    expect(storedFailure?.item.delivery_status).toBe('failed')

    mounted.unmount()
    mounted = undefined
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.composer') !== null, 'remounted composer')
    const retrySocket = FakeWebSocket.instances[1]
    retrySocket.open()
    await waitFor(() => mounted!.container.querySelector('[data-testid="message-retry"]') !== null, 'restored failed row')
    const retryFrames = (): Array<Record<string, unknown>> => retrySocket.sent
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((frame) => frame.type === 'send_message')
    expect(retryFrames()).toHaveLength(0)
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-retry"]')!.click()
    await waitFor(() => retryFrames().length === 1, 'manual retry')
    expect(retryFrames()[0].client_message_id).toBe(originalId)
    retrySocket.message({
      type: 'message_ack',
      client_message_id: originalId,
      message: message('canonical-retried', 'room-a', 'Retry me'),
    })
    await waitFor(() => mounted!.container.querySelector('.message-delivery-status') === null, 'retried ACK')
  })

  it('warns visibly when the browser cannot persist an offline send', async () => {
    mockApi.listMessages.mockResolvedValue([])
    const setItem = testLocalStorage.setItem.bind(testLocalStorage)
    testLocalStorage.setItem = (key: string, value: string): void => {
      if (key.startsWith(`aero_pending_delivery_v1:${participant.id}:item:`)) {
        throw new Error('quota exceeded')
      }
      setItem(key, value)
    }
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.composer') !== null, 'composer')
    const composer = mounted.container.querySelector<HTMLFormElement>('.composer')!
    setInput(composer.querySelector<HTMLTextAreaElement>('textarea')!, 'Not durable')
    composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.querySelector('.message-persistence-warning') !== null, 'durability warning')
    expect(mounted.container.textContent).toContain('刷新可能丢失此消息')
  })

  it('persists an offline send and retries the same client id after remount', async () => {
    mockApi.listMessages.mockResolvedValue([])
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.composer') !== null, 'composer')
    const firstSocket = FakeWebSocket.instances[0]
    const composer = mounted.container.querySelector<HTMLFormElement>('.composer')!
    setInput(composer.querySelector<HTMLTextAreaElement>('textarea')!, 'Survive reconnect')
    composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.textContent?.includes('已加入待发送队列') === true, 'offline queue')
    const saved = storedPendingEntry(testLocalStorage, participant.id)
    expect(saved).not.toBeNull()
    const clientMessageId = saved!.item.client_message_id as string
    expect(firstSocket.sent.map((raw) => JSON.parse(raw).type)).not.toContain('send_message')

    mounted.unmount()
    mounted = undefined
    mounted = mountChat()
    await waitFor(() => FakeWebSocket.instances.length === 2, 'reconnected socket')
    const reconnectedSocket = FakeWebSocket.instances[1]
    reconnectedSocket.open()
    await waitFor(() => reconnectedSocket.sent.some((raw) => {
      const sent = JSON.parse(raw) as Record<string, unknown>
      return sent.type === 'send_message' && sent.client_message_id === clientMessageId
    }), 'stable-id retry')
    expect(mounted.container.textContent).toContain('Survive reconnect')
    reconnectedSocket.message({
      type: 'message_ack',
      client_message_id: clientMessageId,
      message: message('canonical-restored', 'room-a', 'Survive reconnect'),
    })
    await waitFor(() => mounted!.container.querySelector('.message-delivery-status') === null, 'restored ACK')
    expect(testLocalStorage.getItem(pendingEntryKey(participant.id, clientMessageId))).toBeNull()
  })

  it('deletes only the author message after confirmation and renders the terminal placeholder', async () => {
    const own = message('message-delete-own', 'room-a', 'Delete me')
    const other = message('message-delete-other', 'room-a', 'Keep me', 1, 'participant-2')
    mockApi.listMessages.mockResolvedValue([own, other])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Delete me') === true, 'history')
    const deleteButtons = mounted.container.querySelectorAll<HTMLButtonElement>('[data-testid="message-delete"]')
    expect(deleteButtons).toHaveLength(1)

    window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    deleteButtons[0].click()
    expect(mockApi.deleteMessage).not.toHaveBeenCalled()
    deleteButtons[0].click()
    await waitFor(() => mounted!.container.textContent?.includes('消息已删除') === true, 'delete result')
    expect(mockApi.deleteMessage).toHaveBeenCalledWith(own.id)
    expect(mounted.container.textContent).not.toContain('Delete me')
    expect(mounted.container.textContent).toContain('Keep me')
    expect(mounted.container.querySelector('[aria-label="编辑消息 message-delete-own"]')).toBeNull()
    expect(mounted.container.querySelector('[aria-label="撤回消息 message-delete-own"]')).toBeNull()
    expect(mounted.container.querySelector('[aria-label="删除消息 message-delete-own"]')).toBeNull()
  })

  it('keeps a deleted message terminal when a delayed edit event arrives', async () => {
    const own = message('message-delete-event', 'room-a', 'Secret')
    mockApi.listMessages.mockResolvedValue([own])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Secret') === true, 'history')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    socket.message({ type: 'deleted', room_id: 'room-a', id: own.id })
    await waitFor(() => mounted!.container.textContent?.includes('消息已删除') === true, 'delete event')
    socket.message({
      type: 'edited',
      event: { ...own, version: 2, blocks: [{ type: 'text', content: 'Stale content' }] },
    })
    await flushPromises()
    expect(mounted.container.textContent).not.toContain('Secret')
    expect(mounted.container.textContent).not.toContain('Stale content')
    expect(mounted.container.textContent).toContain('消息已删除')
  })

  it('reconciles a lost delete response as deleted when the message endpoint returns 404', async () => {
    const own = message('message-delete-404', 'room-a', 'Possibly deleted')
    mockApi.listMessages.mockResolvedValue([own])
    mockApi.deleteMessage.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 0 }))
    mockApi.getMessage.mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Possibly deleted') === true, 'history')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-delete"]')!.click()
    await waitFor(() => mounted!.container.textContent?.includes('消息已删除') === true, '404 reconciliation')
    expect(mockApi.deleteMessage).toHaveBeenCalledTimes(1)
    expect(mounted.container.querySelector('.message-delete-feedback')).toBeNull()
  })

  it('keeps the message visible after a failed delete and allows a deliberate retry', async () => {
    const own = message('message-delete-retry', 'room-a', 'Still here')
    mockApi.listMessages.mockResolvedValue([own])
    mockApi.deleteMessage.mockRejectedValueOnce(Object.assign(new Error('network down'), { status: 0 }))
    mockApi.getMessage.mockResolvedValueOnce(own)
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Still here') === true, 'history')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-delete"]')!.click()
    await waitFor(() => mounted!.container.querySelector('.message-delete-feedback') !== null, 'delete failure')
    expect(mounted.container.textContent).toContain('Still here')
    expect(mounted.container.textContent).toContain('删除尚未完成')

    mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-delete"]')!.click()
    await waitFor(() => mounted!.container.textContent?.includes('消息已删除') === true, 'delete retry')
    expect(mockApi.deleteMessage).toHaveBeenCalledTimes(2)
  })

  it('exposes editing only for own plain-text messages and saves with the observed version', async () => {
    const own = message('message-own', 'room-a', 'Before')
    const other = message('message-other', 'room-a', 'Other member', 1, 'participant-2')
    const rich = { ...message('message-rich', 'room-a', ''), blocks: [{ type: 'image', content: 'blob' }] }
    const formatted = {
      ...message('message-formatted', 'room-a', 'Styled'),
      blocks: [{ type: 'text', content: 'Styled', spans: [{ start: 0, end: 6, style: 'bold' }] }],
    }
    mockApi.listMessages.mockResolvedValue([own, other, rich, formatted])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Before') === true, 'history')
    expect(mounted.container.querySelectorAll('[data-testid="message-edit"]')).toHaveLength(1)

    const editor = enterEdit(mounted.container, own.id)
    expect(editor.value).toBe('Before')
    setInput(editor, 'After')
    mounted.container.querySelector<HTMLFormElement>('.message-edit-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.textContent?.includes('After') === true, 'saved edit')
    expect(mockApi.editMessage).toHaveBeenCalledWith(
      own.id,
      [{ type: 'text', content: 'After' }],
      1,
    )
    expect(mounted.container.textContent).not.toContain('Before')
    expect(mounted.container.querySelectorAll('[data-testid="message-edit"]')).toHaveLength(1)
  })

  it('preserves an edit draft on version conflict and requires an explicit resolution', async () => {
    const own = message('message-conflict', 'room-a', 'Original', 1)
    const latest = message('message-conflict', 'room-a', 'Remote edit', 2)
    mockApi.listMessages.mockResolvedValue([own])
    mockApi.editMessage.mockRejectedValueOnce(Object.assign(
      new Error('conflict: message version mismatch'),
      { status: 409 },
    ))
    mockApi.getMessage.mockResolvedValueOnce(latest)
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Original') === true, 'history')
    const editor = enterEdit(mounted.container, own.id)
    setInput(editor, 'My draft')
    mounted.container.querySelector<HTMLFormElement>('.message-edit-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.querySelector('.message-edit-conflict') !== null, 'conflict resolution')
    expect(mounted.container.querySelector<HTMLTextAreaElement>(`[aria-label="编辑消息内容 ${own.id}"]`)?.value)
      .toBe('My draft')
    expect(mounted.container.querySelector('.message-edit-conflict')?.textContent).toContain('Remote edit')
    expect(mockApi.editMessage).toHaveBeenCalledTimes(1)

    window.confirm = vi.fn(() => true)
    const override = [...mounted.container.querySelectorAll<HTMLButtonElement>('.message-edit-conflict button')]
      .find((button) => button.textContent?.includes('覆盖最新版本'))
    override!.click()
    mounted.container.querySelector<HTMLFormElement>('.message-edit-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.querySelector('.message-edit-form') === null, 'explicitly rebased edit')
    expect(mockApi.editMessage.mock.calls[1][2]).toBe(2)
    expect(mounted.container.textContent).toContain('My draft')
  })

  it('reconciles a lost edit response when the server already has the submitted revision', async () => {
    const own = message('message-uncertain', 'room-a', 'Before', 1)
    const committed = message('message-uncertain', 'room-a', 'Committed draft', 2)
    mockApi.listMessages.mockResolvedValue([own])
    mockApi.editMessage.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 0 }))
    mockApi.getMessage.mockResolvedValueOnce(committed)
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Before') === true, 'history')
    const editor = enterEdit(mounted.container, own.id)
    setInput(editor, 'Committed draft')
    mounted.container.querySelector<HTMLFormElement>('.message-edit-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.querySelector('.message-edit-form') === null, 'lost-response reconciliation')
    expect(mockApi.editMessage).toHaveBeenCalledTimes(1)
    expect(mockApi.getMessage).toHaveBeenCalledWith(own.id)
    expect(mounted.container.textContent).toContain('Committed draft')
    expect(mounted.container.querySelector('.message-edit-conflict')).toBeNull()
  })

  it('keeps a newer message revision when an older edit event arrives late', async () => {
    const original = message('message-revisions', 'room-a', 'Revision one', 1)
    mockApi.listMessages.mockResolvedValue([original])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Revision one') === true, 'history')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    socket.message({
      type: 'edited',
      event: { ...original, version: 3, blocks: [{ type: 'text', content: 'Revision three' }] },
    })
    await waitFor(() => mounted!.container.textContent?.includes('Revision three') === true, 'newer revision')
    socket.message({
      type: 'edited',
      event: { ...original, version: 2, blocks: [{ type: 'text', content: 'Revision two' }] },
    })
    await flushPromises()
    expect(mounted.container.textContent).toContain('Revision three')
    expect(mounted.container.textContent).not.toContain('Revision two')
  })

  it('does not show a late Room A edit failure in Room B', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    const own = message('message-late-edit', 'room-a', 'Before', 1)
    mockApi.listMessages.mockImplementation(async (roomId: string) => (
      roomId === 'room-a' ? [own] : []
    ))
    mockApi.getMessage.mockResolvedValue(message('message-late-edit', 'room-a', 'Remote', 2))
    let rejectEdit!: (reason: unknown) => void
    mockApi.editMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectEdit = reject
    }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'rooms')
    const editor = enterEdit(mounted.container, own.id)
    setInput(editor, 'Local draft')
    mounted.container.querySelector<HTMLFormElement>('.message-edit-form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mockApi.editMessage.mock.calls.length === 1, 'pending edit')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'Room B')
    rejectEdit(Object.assign(new Error('conflict: message version mismatch'), { status: 409 }))
    await flushPromises()
    expect(mounted.container.querySelector('h1')?.textContent).toContain('Room B')
    expect(mounted.container.querySelector('.message-edit-error')).toBeNull()
    expect(mounted.container.textContent).not.toContain('Local draft')
  })

  it('hydrates reaction summaries and refreshes after an authorized toggle', async () => {
    const own = message('message-reaction', 'room-a', 'React to this')
    const first = { emoji: '👍', count: 2, participants: [participant.id, 'participant-2'] }
    const afterToggle = { emoji: '👍', count: 1, participants: ['participant-2'] }
    mockApi.listMessages.mockResolvedValue([own])
    mockApi.reactionsBatch
      .mockResolvedValueOnce({ [own.id]: [first] })
      .mockResolvedValueOnce({ [own.id]: [afterToggle] })
    mockApi.toggleReaction.mockResolvedValue({ message_id: own.id, emoji: '👍', op: 'remove' })
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.reaction-pill') !== null, 'reaction summary')
    const pill = mounted.container.querySelector<HTMLButtonElement>('.reaction-pill')!
    expect(pill.textContent).toContain('2')
    expect(pill.getAttribute('aria-pressed')).toBe('true')
    pill.click()
    await waitFor(() => mockApi.toggleReaction.mock.calls.length === 1, 'reaction toggle')
    await waitFor(() => mounted!.container.querySelector('.reaction-pill')?.textContent?.includes('1') === true,
      'reconciled reaction count')
    expect(mockApi.toggleReaction).toHaveBeenCalledWith(own.id, '👍')
    expect(mounted.container.querySelector('.reaction-pill')?.getAttribute('aria-pressed')).toBe('false')
  })

  it('reconciles an uncertain reaction result without blindly toggling twice', async () => {
    const own = message('message-reaction-uncertain', 'room-a', 'Reaction response may be lost')
    const committed = { emoji: '🎉', count: 1, participants: [participant.id] }
    mockApi.listMessages.mockResolvedValue([own])
    mockApi.reactionsBatch
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ [own.id]: [committed] })
    mockApi.toggleReaction.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 0 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.reaction-picker') !== null, 'reaction picker')
    const picker = mounted.container.querySelector<HTMLDetailsElement>('.reaction-picker')!
    picker.open = true
    picker.querySelector<HTMLButtonElement>('[aria-label="回应 🎉"]')!.click()
    await waitFor(() => mounted!.container.querySelector('.reaction-pill') !== null, 'reconciled reaction')
    expect(mockApi.toggleReaction).toHaveBeenCalledTimes(1)
    expect(mounted.container.textContent).toContain('请求结果不确定')
    expect(mounted.container.querySelector('.reaction-pill')?.textContent).toContain('1')
  })

  it('refreshes visible reactions when a room WebSocket reaction event arrives', async () => {
    const own = message('message-reaction-event', 'room-a', 'Live reaction')
    mockApi.listMessages.mockResolvedValue([own])
    mockApi.reactionsBatch
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ [own.id]: [{ emoji: '👀', count: 1, participants: ['participant-2'] }] })
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Live reaction') === true, 'history')
    FakeWebSocket.instances[0].open()
    FakeWebSocket.instances[0].message({
      type: 'reaction',
      room_id: 'room-a',
      message_id: own.id,
      participant: 'participant-2',
      emoji: '👀',
      op: 'add',
    })
    await waitFor(() => mounted!.container.querySelector('.reaction-pill') !== null, 'live summary refresh')
    expect(mounted.container.querySelector('.reaction-pill')?.textContent).toContain('👀')
    expect(mockApi.reactionsBatch).toHaveBeenCalledTimes(2)
  })

  it('sends the selected reply target with the outgoing WebSocket message', async () => {
    const parent = message('message-reply-parent', 'room-a', 'Parent context')
    mockApi.listMessages.mockResolvedValue([parent])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Parent context') === true, 'history')
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="回复消息 ${parent.id}"]`)!.click()
    expect(mounted.container.querySelector('.composer-reply-context')?.textContent).toContain('Parent context')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    const composer = mounted.container.querySelector<HTMLFormElement>('.composer')!
    const input = composer.querySelector<HTMLTextAreaElement>('textarea')!
    setInput(input, 'A reply')
    composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    const sent = socket.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .find((frame) => frame.type === 'send_message')
    expect(sent).toMatchObject({
      room_id: 'room-a',
      reply_to: parent.id,
      blocks: [{ type: 'text', content: 'A reply' }],
    })
    expect(mounted.container.querySelector('.composer-reply-context')).toBeNull()
  })

  it('updates reply previews when the referenced message is recalled', async () => {
    const parent = message('message-reply-parent-terminal', 'room-a', 'Original secret')
    const child = { ...message('message-reply-child', 'room-a', 'A response'), reply_to: parent.id }
    mockApi.listMessages.mockResolvedValue([parent, child])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Original secret') === true, 'reply preview')
    FakeWebSocket.instances[0].open()
    FakeWebSocket.instances[0].message({
      type: 'recalled',
      message: {
        ...parent,
        recalled_at: '2026-05-01T12:02:00Z',
        blocks: [{ type: 'text', content: '[此消息已被撤回]' }],
      },
    })
    await waitFor(() => mounted!.container.textContent?.includes('原消息已撤回') === true, 'recalled reply target')
    expect(mounted.container.textContent).not.toContain('Original secret')
  })

  it('requires confirmation before dropping a reply context on room navigation', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    const parent = message('message-reply-navigation', 'room-a', 'Reply context')
    mockApi.listMessages.mockImplementation(async (roomId: string) => (
      roomId === 'room-a' ? [parent] : []
    ))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'rooms')
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="回复消息 ${parent.id}"]`)!.click()
    window.confirm = vi.fn(() => false)
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    expect(mounted.container.querySelector('h1')?.textContent).toContain('Room A')
    expect(mounted.container.querySelector('.composer-reply-context')?.textContent).toContain('Reply context')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'room switch')
    expect(mounted.container.querySelector('.composer-reply-context')).toBeNull()
  })

  it('keeps the edit draft when room navigation is canceled', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    const own = message('message-navigation', 'room-a', 'Before', 1)
    mockApi.listMessages.mockImplementation(async (roomId: string) => (
      roomId === 'room-a' ? [own] : []
    ))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'rooms')
    const editor = enterEdit(mounted.container, own.id)
    setInput(editor, 'Unsent draft')
    window.confirm = vi.fn(() => false)
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    expect(mounted.container.querySelector<HTMLTextAreaElement>(`[aria-label="编辑消息内容 ${own.id}"]`)?.value)
      .toBe('Unsent draft')
    expect(mounted.container.querySelector('h1')?.textContent).toContain('Room A')

    window.confirm = vi.fn(() => true)
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'confirmed room switch')
    expect(mounted.container.querySelector('.message-edit-form')).toBeNull()
  })

  it('offers mark-unread only on natural live server messages and submits the selected id after confirmation', async () => {
    const firstMessage = { ...message(ulid('1'), 'room-a', 'First live'), created_at: '2026-05-01T12:00:00Z' }
    const secondMessage = { ...message(ulid('2'), 'room-a', 'Second live'), created_at: '2026-05-01T12:01:00Z' }
    const deleted = { ...message(ulid('3'), 'room-a', 'Deleted'), deleted_at: '2026-05-01T12:02:00Z' }
    const legacy = { ...message('legacy-message-id', 'room-a', 'Legacy'), created_at: '2026-05-01T12:03:00Z' }
    mockApi.listMessages.mockResolvedValue([firstMessage, secondMessage, deleted, legacy])
    mockApi.markUnread.mockResolvedValue({ ok: true, room_id: 'room-a', last_read_message_id: firstMessage.id })
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Second live') === true, 'history')
    expect(mounted.container.querySelector(`[aria-label="从消息 ${deleted.id} 起标记未读"]`)).toBeNull()
    expect(mounted.container.querySelector('[aria-label="从消息 legacy-message-id 起标记未读"]')).toBeNull()
    const button = mounted.container.querySelector<HTMLButtonElement>(`[aria-label="从消息 ${secondMessage.id} 起标记未读"]`)
    expect(button).not.toBeNull()
    window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    const summariesBefore = mockApi.unreadSummary.mock.calls.length
    button!.click()
    expect(mockApi.markUnread).not.toHaveBeenCalled()
    button!.click()
    await waitFor(() => mockApi.markUnread.mock.calls.length === 1, 'mark unread request')
    expect(mockApi.markUnread).toHaveBeenCalledWith(secondMessage.id)
    await waitFor(() => mounted!.container.textContent?.includes('已从该消息起标记未读') === true, 'mark unread confirmed')
    expect(mockApi.unreadSummary.mock.calls.length).toBeGreaterThan(summariesBefore)
  })

  it('does not offer mark-unread for an optimistic send awaiting ACK', async () => {
    mockApi.listMessages.mockResolvedValue([])
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.composer') !== null, 'composer')
    const composer = mounted.container.querySelector<HTMLFormElement>('.composer')!
    setInput(composer.querySelector<HTMLTextAreaElement>('textarea')!, 'Pending only')
    composer.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await waitFor(() => mounted!.container.querySelector('.message-delivery-status') !== null, 'pending row')
    expect(mounted.container.querySelector('[data-testid="message-mark-unread"]')).toBeNull()
  })

  it('keeps the original unread target across a room ABA and exposes only a manual retry', async () => {
    const target = { ...message(ulid('1'), 'room-a', 'Rollback from here'), created_at: '2026-05-01T12:00:00Z' }
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => roomId === 'room-a' ? [target] : [])
    let rejectRequest!: (reason: unknown) => void
    mockApi.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector(`[aria-label="从消息 ${target.id} 起标记未读"]`) !== null, 'target row')
    const confirm = vi.fn(() => true)
    window.confirm = confirm
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="从消息 ${target.id} 起标记未读"]`)!.click()
    await waitFor(() => mockApi.markUnread.mock.calls.length === 1, 'unconfirmed request')
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'Room B')
    const summariesBefore = mockApi.unreadSummary.mock.calls.length
    mockApi.markUnread.mockResolvedValueOnce({ ok: true, room_id: 'room-a', last_read_message_id: null })
    rejectRequest(Object.assign(new Error('response lost'), { status: 0 }))
    await waitFor(() => mockApi.unreadSummary.mock.calls.length > summariesBefore, 'uncertain projection refresh')
    await waitFor(() => mounted!.container.querySelector('[data-testid="mark-unread-unknown"]') !== null, 'cross-room unknown banner')
    expect(mounted.container.querySelector('[data-testid="mark-unread-retry"]')).toBeNull()
    expect(mounted.container.querySelector('[data-testid="mark-unread-stop"]')).not.toBeNull()
    expect(mounted.container.textContent).toContain('原目标不在当前房间')
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[0].click()
    await waitFor(() => mounted!.container.querySelector('[data-testid="mark-unread-retry"]') !== null, 'fixed target retry')
    expect(mounted.container.textContent).toContain('不会自动重试')
    const callsBeforeRetry = mockApi.markUnread.mock.calls.length
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="mark-unread-retry"]')!.click()
    await waitFor(() => mockApi.markUnread.mock.calls.length === callsBeforeRetry + 1, 'manual retry')
    expect(mockApi.markUnread.mock.calls.at(-1)).toEqual([target.id])
    expect(String(confirm.mock.calls.at(-1)?.[0])).toContain('覆盖之后的阅读进度')
    await waitFor(() => mounted!.container.textContent?.includes('已从该消息起标记未读') === true, 'retry success')
  })

  it('clears the affected room when mark-unread proves access was revoked even after room ABA', async () => {
    const target = { ...message(ulid('1'), 'room-a', 'Revoked source'), created_at: '2026-05-01T12:00:00Z' }
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => roomId === 'room-a' ? [target] : [])
    let rejectRequest!: (reason: unknown) => void
    mockApi.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    mockApi.roomAccess.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector(`[aria-label="从消息 ${target.id} 起标记未读"]`) !== null, 'target row')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="从消息 ${target.id} 起标记未读"]`)!.click()
    await waitFor(() => mockApi.markUnread.mock.calls.length === 1, 'unconfirmed request')
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'Room B')
    rejectRequest(Object.assign(new Error('forbidden'), { status: 403 }))
    await waitFor(() => mockApi.roomAccess.mock.calls.length === 1, 'fresh access recheck')
    await waitFor(() => [...mounted!.container.querySelectorAll('.room-item')].every((element) => !element.textContent?.includes('Room A')), 'revoked room cleared')
    expect(mounted.container.querySelector('h1')?.textContent).toContain('Room B')
    expect(mounted.container.querySelector('[data-testid="mark-unread-unknown"]')).toBeNull()
    expect(mounted.container.textContent).not.toContain('房间访问权限已变化')
  })

  it('does not clear a re-authorized room on a late forbidden unread result', async () => {
    const target = { ...message(ulid('1'), 'room-a', 'Late forbidden source'), created_at: '2026-05-01T12:00:00Z' }
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => roomId === 'room-a' ? [target] : [])
    let rejectRequest!: (reason: unknown) => void
    mockApi.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector(`[aria-label="从消息 ${target.id} 起标记未读"]`) !== null, 'target row')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="从消息 ${target.id} 起标记未读"]`)!.click()
    await waitFor(() => mockApi.markUnread.mock.calls.length === 1, 'unconfirmed request')
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'Room B')
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[0].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room A') === true, 'Room A again')
    await waitFor(() => mounted!.container.querySelector(`[aria-label="从消息 ${target.id} 起标记未读"]`) !== null, 'reloaded target row')
    rejectRequest(Object.assign(new Error('forbidden'), { status: 403 }))
    await waitFor(() => mockApi.roomAccess.mock.calls.length === 1, 'fresh access recheck')
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room A') === true, 'Room A remains')
    await flushPromises()
    expect(mounted.container.querySelector('h1')?.textContent).toContain('Room A')
    expect([...mounted.container.querySelectorAll('.room-item')].some((element) => element.textContent?.includes('Room A'))).toBe(true)
    expect(mounted.container.querySelector('[data-testid="mark-unread-unknown"]')).toBeNull()
    expect(mounted.container.textContent).not.toContain('房间访问权限已变化')
  })

  it('blocks retry after the fixed target becomes terminal and can stop tracking from another room', async () => {
    const target = { ...message(ulid('1'), 'room-a', 'Will be recalled'), created_at: '2026-05-01T12:00:00Z' }
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => roomId === 'room-a' ? [target] : [])
    mockApi.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 500 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector(`[aria-label="从消息 ${target.id} 起标记未读"]`) !== null, 'target row')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="从消息 ${target.id} 起标记未读"]`)!.click()
    await waitFor(() => mounted!.container.querySelector('[data-testid="mark-unread-unknown"]') !== null, 'unknown banner')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    socket.message({ type: 'recalled', message: { ...target, version: 2, recalled_at: '2026-05-01T12:05:00Z' } })
    await waitFor(() => mounted!.container.textContent?.includes('已删除、撤回或不可用') === true, 'terminal target reason')
    expect(mounted.container.querySelector('[data-testid="mark-unread-retry"]')).toBeNull()
    const callsBeforeStop = mockApi.markUnread.mock.calls.length
    mounted.container.querySelectorAll<HTMLButtonElement>('.room-item')[1].click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'Room B')
    expect(mounted.container.querySelector('[data-testid="mark-unread-unknown"]')).not.toBeNull()
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    window.confirm = confirm
    const summariesBeforeStop = mockApi.unreadSummary.mock.calls.length
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="mark-unread-stop"]')!.click()
    expect(mounted.container.querySelector('[data-testid="mark-unread-unknown"]')).not.toBeNull()
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="mark-unread-stop"]')!.click()
    await waitFor(() => mounted!.container.querySelector('[data-testid="mark-unread-unknown"]') === null, 'tracking stopped')
    expect(mockApi.markUnread.mock.calls.length).toBe(callsBeforeStop)
    expect(mockApi.unreadSummary.mock.calls.length).toBeGreaterThan(summariesBeforeStop)
    expect(String(confirm.mock.calls.at(-1)?.[0])).toContain('不会撤销')
  })

  it('drops an unknown target when the original room leaves the accessible list', async () => {
    const target = { ...message(ulid('1'), 'room-a', 'Room will vanish'), created_at: '2026-05-01T12:00:00Z' }
    const roomBTarget = { ...message(ulid('9'), 'room-b', 'Room B still usable'), created_at: '2026-05-01T12:01:00Z' }
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => roomId === 'room-a' ? [target] : [roomBTarget])
    mockApi.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 500 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector(`[aria-label="从消息 ${target.id} 起标记未读"]`) !== null, 'target row')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="从消息 ${target.id} 起标记未读"]`)!.click()
    await waitFor(() => mounted!.container.querySelector('[data-testid="mark-unread-unknown"]') !== null, 'unknown banner')
    const callsBeforeRefresh = mockApi.markUnread.mock.calls.length
    mockApi.listRooms.mockResolvedValue([roomB])
    const refresh = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === '刷新房间')
    expect(refresh).toBeDefined()
    refresh!.click()
    await waitFor(() => mounted!.container.querySelector('[data-testid="mark-unread-unknown"]') === null, 'unknown cleared with lost room')
    expect([...mounted.container.querySelectorAll('.room-item')].some((element) => element.textContent?.includes('Room A'))).toBe(false)
    expect(mockApi.markUnread.mock.calls.length).toBe(callsBeforeRefresh)
    // The cleared target must no longer block a different room's real action.
    mounted.container.querySelector<HTMLButtonElement>('.room-item')!.click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'Room B')
    await waitFor(() => mounted!.container.querySelector(`[aria-label="从消息 ${roomBTarget.id} 起标记未读"]`) !== null, 'Room B target')
    mockApi.markUnread.mockResolvedValueOnce({ ok: true, room_id: 'room-b', last_read_message_id: null })
    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="从消息 ${roomBTarget.id} 起标记未读"]`)!.click()
    await waitFor(() => mockApi.markUnread.mock.calls.length === callsBeforeRefresh + 1, 'Room B action not blocked')
    expect(mockApi.markUnread.mock.calls.at(-1)).toEqual([roomBTarget.id])
  })
})
