// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { createSignal } from 'solid-js'
import { Blob as NodeBlob } from 'node:buffer'
import { ConversationHeader } from '../src/features/messaging/ConversationHeader'
import { governanceApi, type ChannelJoinRequest } from '../src/features/governance/api'
import { joinRequestPage } from '../src/features/governance/contracts'
import { ChatShell } from '../src/ChatShell'
import { ApiError } from '../src/api'
import { canvasCreateIntentStorageKey } from '../src/canvas_create_intents.js'
import { cacheHandshake, fixtureSession, fixtureCache } from '../test-support/cache_handshake'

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
  toggleReaction: vi.fn(),
  reactionsBatch: vi.fn(),
  editMessage: vi.fn(),
  listCanvases: vi.fn(),
  createCanvas: vi.fn(),
  getCanvas: vi.fn(),
  listCanvasOps: vi.fn(),
  appendCanvasOp: vi.fn(),
  listJoinRequests: vi.fn(),
  getJoinRequest: vi.fn(),
  decideJoinRequest: vi.fn(),
  refresh: vi.fn(),
  threadMessage: vi.fn(),
  threadPage: vi.fn(),
  threadFollowing: vi.fn(),
  threadLevel: vi.fn(),
  threadUnread: vi.fn(),
  threadMuted: vi.fn(),
  setThreadFollowing: vi.fn(),
  setThreadLevel: vi.fn(),
  setThreadMuted: vi.fn(),
  readWholeThread: vi.fn(),
}))

const mockSession = vi.hoisted(() => ({ refresh: null as string | null, clear: vi.fn() }))

vi.mock('../src/api', async () => ({
  ...(await vi.importActual<typeof import('../src/api')>('../src/api')),
  api: mockApi,
  messageText: (message: { blocks?: Array<{ type?: string; content?: string }> }) => (
    (message.blocks ?? []).map((block) => block.content ?? '').join('')
  ),
  sessionStorage: {
    get token() { return 'test-access-token' },
    get refresh() { return mockSession.refresh },
    get participantId() { return 'participant-1' },
    set() {},
    clear: mockSession.clear,
  },
}))

interface FakeSocketEvent {
  data?: string
  code?: number
  reason?: string
}

class FakeWebSocket {
  static OPEN = 1
  static instances: FakeWebSocket[] = []
  readyState = 0
  readonly url: string
  readonly sent: Array<Record<string, unknown>> = []
  readonly closed: Array<{ code: number; reason: string }> = []
  private listeners = new Map<string, Set<(event: FakeSocketEvent) => void>>()

  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }

  addEventListener(event: string, callback: (event: FakeSocketEvent) => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event)!.add(callback)
  }

  emit(event: string, data: FakeSocketEvent = {}): void {
    for (const callback of this.listeners.get(event) ?? []) callback(data)
  }

  open(rooms = ['room-a', 'room-b']): void {
    this.readyState = FakeWebSocket.OPEN
    this.emit('open')
    cacheHandshake(this, 'participant-1', rooms)
  }

  message(frame: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(frame) })
  }

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>)
  }

  close(code = 1000, reason = ''): void {
    this.closed.push({ code, reason })
    this.readyState = 3
  }
}

const participant = { id: 'participant-1', display_name: 'Ari', email: 'ari@example.test' }
const roomA = { id: 'room-a', name: 'Room A', kind: 'group' }
const roomB = { id: 'room-b', name: 'Room B', kind: 'channel' }

function canvas(id: string, title: string, content: string) {
  return {
    id,
    room_id: 'room-a',
    title,
    version: 1,
    snapshot_op_seq: 0,
    blocks: [{ type: 'text', content }],
  }
}

function authSession(
  id: string,
  userAgent: string | null = 'Firefox on Linux',
  lastSeen = '2026-05-01T12:34:56Z',
) {
  return {
    id,
    participant_id: participant.id,
    token_prefix: `prefix-${id}`,
    user_agent: userAgent,
    created_at: '2026-04-01T12:00:00Z',
    last_seen_at: lastSeen,
    revoked_at: null,
  }
}

function message(id: string, roomId: string, text: string, senderId = participant.id) {
  return {
    id,
    room_id: roomId,
    sender_id: senderId,
    created_at: '2026-05-01T12:00:00Z',
    version: 1,
    blocks: [{ type: 'text', content: text }],
  }
}

function roomButton(container: HTMLElement, name: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('.room-item')]
    .find((item) => item.querySelector('strong')?.textContent === name)
  if (!button) throw new Error(`Missing room: ${name}`)
  return button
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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function input(selector: string, value: string, root = document): void {
  const field = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)
  if (!field) throw new Error(`Missing input: ${selector}`)
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
}

function submit(selector: string, root = document): void {
  const form = root.querySelector<HTMLFormElement>(selector)
  if (!form) throw new Error(`Missing form: ${selector}`)
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
}

/**
 * `window.localStorage` is undefined under this vitest/jsdom setup, which would
 * make every durable-cursor write silently return null. Each case installs its
 * own store so a cursor can never leak from the previous one.
 */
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

function installCursorStorage(): { storage: Storage; restore: () => void } {
  const previousLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const previousWindowLocalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
  const storage = createMemoryStorage()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
  return {
    storage,
    restore() {
      if (previousLocalStorage) Object.defineProperty(globalThis, 'localStorage', previousLocalStorage)
      else Reflect.deleteProperty(globalThis, 'localStorage')
      if (previousWindowLocalStorage) {
        Object.defineProperty(window, 'localStorage', previousWindowLocalStorage)
      } else Reflect.deleteProperty(window, 'localStorage')
    },
  }
}

function mountChat(onLogout: () => Promise<void> = async () => {}, currentParticipant = participant): { container: HTMLElement; unmount: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(() => <ChatShell participant={currentParticipant} onLogout={onLogout} />, container)
  return {
    container,
    unmount: () => {
      dispose()
      container.remove()
    },
  }
}

describe('ChatShell collaborative Canvas integration', () => {
  let previousWebSocket: typeof WebSocket | undefined
  let previousConfirm: typeof window.confirm
  let mounted: { container: HTMLElement; unmount: () => void } | undefined
  let cursorStorage: ReturnType<typeof installCursorStorage>

  // J15: scoped port of the accepted private D15 queue tests, not its mixed tree.
  it('J15 exposes the current channel approval queue through the actual ChatShell header', async () => {
    const room = { ...roomB, id: '01K00000000000000000000001', workspace_id: '01K00000000000000000000002' }
    const actor = { ...participant, id: '01K00000000000000000000003' }
    mockApi.listRooms.mockResolvedValue([room])
    mockApi.listJoinRequests.mockResolvedValue({ room_id: room.id, workspace_id: room.workspace_id, requests: [], next_cursor: null })
    mounted = mountChat(undefined, actor)
    await waitFor(() => !!mounted!.container.querySelector('.conversation-header'), 'current channel')
    const trigger = [...mounted.container.querySelectorAll('button')].find((button) => button.textContent === '加入申请')
    expect(trigger, 'current Solid channel must expose the queue').toBeDefined()
    trigger!.click()
    await waitFor(() => document.body.textContent?.includes('当前页没有待审申请。') === true, 'authorized empty page')
    expect(mockApi.listJoinRequests).toHaveBeenCalledWith(room.id, undefined, expect.any(AbortSignal))
  })

  const uid = (number: number): string => '01K00000000000000000000000'.slice(0, 24)
    + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Math.floor(number / 32)] + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[number % 32]
  const dRoom = { id: uid(1), workspace_id: uid(2), kind: 'channel', name: 'D15 channel' }
  const dOther = { ...dRoom, id: uid(5), name: 'D15 other' }
  const dActor = { ...participant, id: uid(3) }
  const dRow = (id = uid(100)): ChannelJoinRequest => ({
    id, room_id: dRoom.id, requester_id: uid(400), status: 'pending',
    created_at: '2026-10-18T12:00:00.123456Z', decided_at: null, decided_by: null,
  })
  const dPage = (rows = [dRow()], next: string | null = null) => ({ room_id: dRoom.id, workspace_id: dRoom.workspace_id, requests: rows, next_cursor: next })
  const terminal = (status: 'approved' | 'denied', row = dRow()) => ({ ...row, status, decided_at: '2026-10-18T13:00:00Z', decided_by: dActor.id })
  const dButton = (text: string): HTMLButtonElement => {
    const button = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find((item) => item.textContent === text)
    if (!button) throw new Error(`Missing D15 button: ${text}`)
    return button
  }
  const dMount = async (value: unknown = dPage()): Promise<void> => {
    mockApi.listRooms.mockResolvedValue([dRoom, dOther])
    mockApi.listJoinRequests.mockResolvedValue(value)
    mockApi.getJoinRequest.mockResolvedValue({ request: dRow() })
    mockApi.decideJoinRequest.mockResolvedValue({ approved: true, request: terminal('approved') })
    window.confirm = vi.fn(() => true)
    mounted = mountChat(undefined, dActor)
    await waitFor(() => !!mounted!.container.querySelector('.conversation-header'), 'D15 current channel')
    expect(mockApi.listJoinRequests).not.toHaveBeenCalled()
    dButton('加入申请').click()
    await flushPromises()
  }

  describe('J15 authorized current-channel queue', () => {
    it('shows loading then a legal empty page, and retries a failed read without retaining PII', async () => {
      let resolve!: (value: unknown) => void
      await dMount(new Promise((done) => { resolve = done }))
      expect(document.body.textContent).toContain('重新鉴权读取加入申请')
      resolve(dPage([])); await flushPromises()
      expect(document.body.textContent).toContain('当前页没有待审申请。')
      mockApi.listJoinRequests.mockRejectedValueOnce(new Error('read lost'))
      dButton('刷新待审页').click(); await flushPromises()
      expect(document.body.textContent).toContain('没有可用的当前队列')
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      mockApi.listJoinRequests.mockResolvedValue(dPage())
      dButton('刷新待审页').click(); await flushPromises()
      expect(document.body.querySelector('[data-join-request-id]')).not.toBeNull()
    })

    it('requires explicit approval confirmation, binds the original id/room/decision and admits only one write', async () => {
      await dMount()
      window.confirm = vi.fn(() => false)
      dButton('批准加入').click()
      expect(mockApi.decideJoinRequest).not.toHaveBeenCalled()
      let resolve!: (value: unknown) => void
      mockApi.decideJoinRequest.mockReturnValue(new Promise((done) => { resolve = done }))
      window.confirm = vi.fn(() => true)
      dButton('批准加入').click(); dButton('拒绝加入').click()
      expect(mockApi.decideJoinRequest).toHaveBeenCalledExactlyOnceWith(dRoom.id, dRow().id, 'approved', expect.any(AbortSignal))
      resolve({ approved: true, request: terminal('approved') }); await flushPromises()
      expect(document.body.textContent).toContain('服务器已确认批准并授予成员访问')
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      expect(mockApi.getJoinRequest).not.toHaveBeenCalled()
    })

    it('after an unknown denial first checks the original id, and only manually retries that same denial if pending', async () => {
      await dMount()
      mockApi.decideJoinRequest.mockRejectedValueOnce(new ApiError(0, null, 'lost'))
      dButton('拒绝加入').click(); await flushPromises()
      expect(mockApi.getJoinRequest).toHaveBeenCalledExactlyOnceWith(dRoom.id, dRow().id, expect.any(AbortSignal))
      expect(mockApi.decideJoinRequest).toHaveBeenCalledTimes(1)
      expect(document.body.textContent).toContain('原申请仍待审')
      mockApi.decideJoinRequest.mockResolvedValueOnce({ denied: true, request: terminal('denied') })
      dButton('重新确认原决定').click(); await flushPromises()
      expect(mockApi.decideJoinRequest.mock.calls.map((call) => call.slice(0, 3))).toEqual([[dRoom.id, dRow().id, 'denied'], [dRoom.id, dRow().id, 'denied']])
      expect(document.body.textContent).toContain('拒绝且未授予成员访问')
    })

    it.each([0, 409, 503])('reconciles a terminal denial after write failure %s, never revives or reverses it', async (status) => {
      await dMount()
      mockApi.decideJoinRequest.mockRejectedValueOnce(new ApiError(status, null, 'uncertain or competing'))
      mockApi.getJoinRequest.mockResolvedValueOnce({ request: terminal('denied') })
      dButton('批准加入').click(); await flushPromises()
      expect(document.body.textContent).toContain('原申请已拒绝；已终结')
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      expect(mockApi.decideJoinRequest).toHaveBeenCalledTimes(1)
      expect(document.body.textContent).not.toContain('重新确认原决定')
    })

    it('a missing original id or bad receipt remains unknown and cannot be retried as a write', async () => {
      await dMount()
      mockApi.decideJoinRequest.mockResolvedValueOnce({ approved: true, request: { ...terminal('approved'), id: uid(101) } })
      mockApi.getJoinRequest.mockRejectedValueOnce(new ApiError(404, null, 'missing'))
      dButton('批准加入').click(); await flushPromises()
      expect(document.body.textContent).toContain('原申请结果仍不明')
      expect(dButton('重新确认原决定').disabled).toBe(true)
      expect(mockApi.decideJoinRequest).toHaveBeenCalledTimes(1)
      mockApi.getJoinRequest.mockResolvedValueOnce({ request: terminal('approved') })
      dButton('核对原申请状态').click(); await flushPromises()
      expect(document.body.textContent).toContain('原申请已批准；已终结')
      expect(mockApi.decideJoinRequest).toHaveBeenCalledTimes(1)
    })

    it('uses the exact full-precision keyset, replaces the page, and first-page navigation removes the cursor', async () => {
      const rows = Array.from({ length: 50 }, (_, index) => dRow(uid(200 - index)))
      const cursor = `${rows[49].created_at}|${rows[49].id}`
      await dMount(dPage(rows, cursor))
      mockApi.listJoinRequests.mockResolvedValueOnce(dPage([{ ...dRow(uid(150)), created_at: '2026-10-18T12:00:00.123455Z' }]))
      dButton('更早加入申请').click(); await flushPromises()
      expect(mockApi.listJoinRequests).toHaveBeenLastCalledWith(dRoom.id, cursor, expect.any(AbortSignal))
      expect(document.body.querySelectorAll('[data-join-request-id]')).toHaveLength(1)
      mockApi.listJoinRequests.mockResolvedValueOnce(dPage([]))
      dButton('返回待审首批').click(); await flushPromises()
      expect(mockApi.listJoinRequests).toHaveBeenLastCalledWith(dRoom.id, undefined, expect.any(AbortSignal))
    })

    it('rejects wrong tenants, duplicate/unordered pages and bad continuations without rounding timestamps', () => {
      const row = dRow(); const newer = { ...dRow(uid(99)), created_at: '2026-10-18T12:00:00.123457Z' }
      expect(() => joinRequestPage(dPage([newer, row]), dRoom.id, dRoom.workspace_id)).not.toThrow()
      for (const value of [dPage([row, newer]), dPage([row, row]), { ...dPage(), workspace_id: uid(9) }, dPage([row], `${row.created_at}|${row.id}`), dPage([{ ...row, status: 'approved' }])]) {
        expect(() => joinRequestPage(value, dRoom.id, dRoom.workspace_id)).toThrow()
      }
      expect(() => joinRequestPage(dPage([row]), dRoom.id, dRoom.workspace_id, `${row.created_at}|${row.id}`)).toThrow()
    })

    it('a management-only 403 clears queue PII but does not clear the parent room or its private history', async () => {
      mockApi.listMessages.mockResolvedValue([message('d15-message', dRoom.id, 'D15 retained room history')])
      await dMount()
      mockApi.listJoinRequests.mockRejectedValueOnce(new ApiError(403, null, 'demoted manager'))
      dButton('刷新待审页').click(); await flushPromises()
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      expect(document.body.textContent).toContain('当前无待审管理权限')
      expect(mounted!.container.querySelector('.conversation-header')).not.toBeNull()
      expect(mounted!.container.textContent).toContain('D15 retained room history')
      expect(mockSession.clear).not.toHaveBeenCalled()
    })

    it('does not misreport a requester-eligibility write403 as proof that the manager or whole room lost access', async () => {
      await dMount()
      mockApi.decideJoinRequest.mockRejectedValueOnce(new ApiError(403, { msg: 'requester is not an active workspace member' }, 'requester ineligible'))
      dButton('批准加入').click(); await flushPromises()
      expect(document.body.textContent).toContain('申请者资格')
      expect(document.body.textContent).not.toContain('当前无待审管理权限')
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      expect(mounted!.container.querySelector('.conversation-header')).not.toBeNull()
      expect(mockApi.getJoinRequest).not.toHaveBeenCalled()
      expect(mockSession.clear).not.toHaveBeenCalled()
    })

    it('a late successful write and its finally cannot install the old intent after close/reopen', async () => {
      await dMount()
      let resolve!: (value: unknown) => void
      mockApi.decideJoinRequest.mockReturnValueOnce(new Promise((done) => { resolve = done }))
      dButton('批准加入').click()
      const signal = mockApi.decideJoinRequest.mock.calls[0][3] as AbortSignal
      dButton('关闭').click(); dButton('加入申请').click(); await flushPromises()
      expect(signal.aborted).toBe(true)
      expect(document.body.textContent).not.toContain(dRow().requester_id)
      resolve({ approved: true, request: terminal('approved') }); await flushPromises()
      expect(document.body.textContent).not.toContain('服务器已确认批准')
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      mockApi.listJoinRequests.mockResolvedValueOnce(dPage([]))
      dButton('刷新待审页').click(); await flushPromises()
      expect(document.body.textContent).toContain('当前页没有待审申请。')
    })

    it.each([401, 403])('clears queue and uncertain intent if the original-id recheck loses authority with %s', async (status) => {
      await dMount()
      mockApi.decideJoinRequest.mockRejectedValueOnce(new ApiError(0, null, 'response lost'))
      mockApi.getJoinRequest.mockRejectedValueOnce(new ApiError(status, null, 'authority lost'))
      dButton('批准加入').click(); await flushPromises()
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      expect(document.body.textContent).not.toContain('重新确认原决定')
      expect(mounted!.container.querySelector('.conversation-header')).not.toBeNull()
      expect(mockSession.clear).not.toHaveBeenCalled()
    })

    it('closing aborts the read and fences a late success and finally after reopening', async () => {
      let resolve!: (value: unknown) => void
      await dMount(new Promise((done) => { resolve = done }))
      const signal = mockApi.listJoinRequests.mock.calls[0][2] as AbortSignal
      dButton('关闭').click(); expect(signal.aborted).toBe(true)
      dButton('加入申请').click(); await flushPromises()
      expect(mockApi.listJoinRequests).toHaveBeenCalledTimes(1) // aborted slot not yet settled
      expect(document.body.textContent).toContain('上一次操作正在结束')
      resolve(dPage()); await flushPromises()
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
      mockApi.listJoinRequests.mockResolvedValueOnce(dPage([]))
      dButton('刷新待审页').click(); await flushPromises()
      expect(document.body.textContent).toContain('当前页没有待审申请。')
    })

    it('switching channels and ABA aborts and clears PII without applying a late 401 or reopening the panel', async () => {
      let reject!: (value: unknown) => void
      await dMount(new Promise((_, fail) => { reject = fail }))
      const signal = mockApi.listJoinRequests.mock.calls[0][2] as AbortSignal
      const select = (name: string): void => [...mounted!.container.querySelectorAll<HTMLButtonElement>('.room-item')].find((button) => button.textContent?.includes(name))!.click()
      select('D15 other'); await flushPromises(); select('D15 channel'); await flushPromises()
      expect(signal.aborted).toBe(true)
      reject(new ApiError(401, null, 'old owner')); await flushPromises()
      expect(document.body.querySelector('.join-request-dialog')).toBeNull()
      expect(mockSession.clear).not.toHaveBeenCalled()
      expect(mounted!.container.querySelector('.conversation-header')).not.toBeNull()
      expect(mockApi.listJoinRequests).toHaveBeenCalledTimes(1)
    })

    it('aborts and clears the uncertain original operation on unmount; a late write cannot start reconciliation', async () => {
      await dMount()
      let reject!: (value: unknown) => void
      mockApi.decideJoinRequest.mockReturnValueOnce(new Promise((_, fail) => { reject = fail }))
      dButton('批准加入').click()
      const signal = mockApi.decideJoinRequest.mock.calls[0][3] as AbortSignal
      mounted!.unmount(); mounted = undefined
      expect(signal.aborted).toBe(true)
      reject(new ApiError(0, null, 'late network error')); await flushPromises()
      expect(mockApi.getJoinRequest).not.toHaveBeenCalled()
      expect(document.body.querySelector('[data-join-request-id]')).toBeNull()
    })

    it('keeps the queue open across same-scope room metadata snapshots without resetting its current page', async () => {
      const [room, setRoom] = createSignal(dRoom)
      mockApi.listJoinRequests.mockResolvedValueOnce(dPage())
      const container = document.createElement('div'); document.body.appendChild(container)
      const dispose = render(() => <ConversationHeader room={room()} participantId={dActor.id} readDisabled={true} onRead={() => {}} readNotice="" readError="" onLocate={async () => false} subscribe={() => () => {}} />, container)
      mounted = { container, unmount: () => { dispose(); container.remove() } }
      dButton('加入申请').click(); await flushPromises()
      expect(document.body.querySelector('[data-join-request-id]')).not.toBeNull()
      setRoom({ ...dRoom, name: 'D15 renamed snapshot' }); await flushPromises()
      expect(document.body.querySelector('.join-request-dialog')).not.toBeNull()
      expect(document.body.querySelector('[data-join-request-id]')).not.toBeNull()
      expect(mockApi.listJoinRequests).toHaveBeenCalledTimes(1)
    })

    it('the header independently fences account ABA synchronously, even if a stale request ignores abort', async () => {
      const [actor, setActor] = createSignal(dActor.id)
      let resolve!: (value: unknown) => void
      mockApi.listJoinRequests.mockReturnValueOnce(new Promise((done) => { resolve = done }))
      const container = document.createElement('div'); document.body.appendChild(container)
      const dispose = render(() => <ConversationHeader room={dRoom} participantId={actor()} readDisabled={true} onRead={() => {}} readNotice="" readError="" onLocate={async () => false} subscribe={() => () => {}} />, container)
      mounted = { container, unmount: () => { dispose(); container.remove() } }
      dButton('加入申请').click(); const signal = mockApi.listJoinRequests.mock.calls[0][2] as AbortSignal
      setActor(uid(4)); setActor(dActor.id)
      expect(signal.aborted).toBe(true)
      resolve(dPage()); await flushPromises()
      expect(document.body.querySelector('.join-request-dialog')).toBeNull()
      expect(document.body.textContent).not.toContain(dRow().requester_id)
    })

    it('rechecks only while visible/open and never overlaps an existing 15-second read', async () => {
      vi.useFakeTimers(); await dMount()
      let resolve!: (value: unknown) => void
      mockApi.listJoinRequests.mockReturnValueOnce(new Promise((done) => { resolve = done }))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(mockApi.listJoinRequests).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(mockApi.listJoinRequests).toHaveBeenCalledTimes(2)
      resolve(dPage()); await flushPromises()
      const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
      await vi.advanceTimersByTimeAsync(15_000)
      expect(mockApi.listJoinRequests).toHaveBeenCalledTimes(2)
      hidden.mockReturnValue(false)
      dButton('关闭').click(); await vi.advanceTimersByTimeAsync(15_000)
      expect(mockApi.listJoinRequests).toHaveBeenCalledTimes(2)
    })

    it('uses the existing shared HTTP adapter and enforces response byte budgets', async () => {
      vi.stubGlobal('Blob', NodeBlob)
      const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(dPage()), { headers: { 'Content-Type': 'application/json' } }))
      vi.stubGlobal('fetch', fetch)
      const signal = new AbortController().signal
      const cursor = `${dRow().created_at}|${dRow().id}`
      await governanceApi.listJoinRequests(dRoom.id, cursor, signal)
      const url = new URL(fetch.mock.calls[0][0] as string, 'https://local.invalid')
      expect(url.searchParams.get('before')).toBe(cursor); expect(url.searchParams.get('limit')).toBe('50')
      expect(fetch.mock.calls[0][1].signal).toBe(signal)
      fetch.mockResolvedValueOnce(new Response('{}', { headers: { 'Content-Type': 'application/json' } }))
      await governanceApi.decideJoinRequest(dRoom.id, dRow().id, 'denied', signal)
      expect(fetch.mock.calls[1][0]).toBe(`/api/join-requests/${dRow().id}/deny`)
      expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ room_id: dRoom.id })
      fetch.mockResolvedValueOnce(new Response(' ', { headers: { 'content-length': '65537', 'Content-Type': 'application/json' } }))
      await expect(governanceApi.listJoinRequests(dRoom.id, undefined, signal)).rejects.toMatchObject({ status: 413 })
      fetch.mockResolvedValueOnce(new Response(' ', { headers: { 'content-length': '8193', 'Content-Type': 'application/json' } }))
      await expect(governanceApi.getJoinRequest(dRoom.id, dRow().id, signal)).rejects.toMatchObject({ status: 413 })
    })
  })

  beforeEach(() => {
    vi.clearAllMocks()
    previousWebSocket = globalThis.WebSocket
    previousConfirm = window.confirm
    cursorStorage = installCursorStorage()
    try {
      window.sessionStorage.clear()
    } catch {
      // Some test origins disable browser storage.
    }
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    mockApi.listWorkspaces.mockResolvedValue([])
    mockApi.unreadSummary.mockResolvedValue({ rooms: [] })
    mockApi.listRooms.mockResolvedValue([roomA])
    mockApi.listSessions.mockResolvedValue([])
    mockApi.revokeOtherSessions.mockResolvedValue({ revoked_count: 1 })
    mockSession.refresh = null
    mockSession.clear.mockClear()
    mockApi.listMessages.mockResolvedValue([])
    mockApi.getMessage.mockResolvedValue(message('message-1', 'room-a', 'Fresh message'))
    mockApi.recallMessage.mockResolvedValue({
      ...message('message-1', 'room-a', '[此消息已被撤回]'),
      recalled_at: '2026-05-01T12:01:00Z',
      recalled_by: participant.id,
    })
    mockApi.deleteMessage.mockResolvedValue(undefined)
    mockApi.toggleReaction.mockResolvedValue({ message_id: 'message-1', emoji: '👍', op: 'add' })
    mockApi.reactionsBatch.mockResolvedValue({})
    mockApi.editMessage.mockImplementation(async (
      messageId: string,
      blocks: Array<{ type: string; content: string }>,
      expectedVersion?: number,
    ) => ({
      ...message(messageId, 'room-a', blocks.map((block) => block.content).join('')),
      version: (expectedVersion ?? 1) + 1,
      edited_at: '2026-05-01T12:01:00Z',
    }))
    mockApi.listCanvases.mockResolvedValue([canvas('canvas-1', 'Planning', 'Initial text')])
    mockApi.createCanvas.mockResolvedValue(canvas('canvas-2', 'New board', 'New text'))
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-2'
        ? canvas('canvas-2', 'New board', 'New text')
        : canvas('canvas-1', 'Planning', 'Initial text')
    ))
    mockApi.listCanvasOps.mockResolvedValue({ canvas_id: 'canvas-1', since: 0, ops: [] })
    let nextSeq = 0
    mockApi.appendCanvasOp.mockImplementation(async (
      _roomId: string,
      canvasId: string,
      op: Record<string, unknown>,
      clientOpId: string,
    ) => ({
      id: `op-${++nextSeq}`,
      client_op_id: clientOpId,
      canvas_id: canvasId,
      seq: nextSeq,
      author_id: participant.id,
      op,
    }))
    mockApi.refresh.mockRejectedValue(new Error('not used'))
    mockApi.threadMessage.mockResolvedValue(message('thread-root', 'room-a', 'Thread root'))
    mockApi.threadPage.mockResolvedValue({ summary: { root_id: 'thread-root', reply_count: 0, last_reply_at: null }, replies: [] })
    mockApi.threadFollowing.mockResolvedValue({ following: false })
    mockApi.threadLevel.mockResolvedValue({ level: 'all' })
    mockApi.threadUnread.mockResolvedValue({ unread: 0 })
    mockApi.threadMuted.mockResolvedValue({ root_message_id: 'thread-root', muted: false })
    mockApi.setThreadFollowing.mockResolvedValue({ following: true })
    mockApi.setThreadLevel.mockResolvedValue({ root_message_id: 'thread-root', level: 'mentions' })
    mockApi.setThreadMuted.mockResolvedValue({ root_message_id: 'thread-root', muted: true })
    mockApi.readWholeThread.mockResolvedValue({ read: true })
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    cursorStorage.restore()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    if (previousWebSocket) globalThis.WebSocket = previousWebSocket
    else Reflect.deleteProperty(globalThis, 'WebSocket')
    window.confirm = previousConfirm
    try {
      window.sessionStorage.clear()
    } catch {
      // Some test origins disable browser storage.
    }
  })

  it('fences an in-flight old-owner /thread GET200 and clears private snapshots on a new cache owner', async () => {
    const threadParticipant = { ...participant, id: '01K00000000000000000000009' }
    const threadRootId = '01K00000000000000000000010'
    const threadReplyId = '01K00000000000000000000011'
    const rootMessage = {
      ...message(threadRootId, roomA.id, 'OLD OWNER ROOT BODY', threadParticipant.id),
      reply_to: null,
    }
    const oldReply = {
      ...message(threadReplyId, roomA.id, 'OLD OWNER REPLY BODY', threadParticipant.id),
      reply_to: threadRootId,
    }
    const freshRoot = {
      ...message(threadRootId, roomA.id, 'FRESH OWNER ROOT BODY', threadParticipant.id),
      reply_to: null,
    }
    const freshReply = {
      ...message(threadReplyId, roomA.id, 'FRESH OWNER REPLY BODY', threadParticipant.id),
      reply_to: threadRootId,
    }
    const pageFor = (reply: ReturnType<typeof message>) => ({
      summary: { root_id: threadRootId, reply_count: 1, last_reply_at: null }, replies: [reply],
    })
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => (
      roomId === roomA.id ? [rootMessage] : [message('history-b', roomB.id, 'Room B cached body')]
    ))
    let freshOwner = false
    mockApi.threadMessage.mockImplementation(async (messageId: string) => (
      messageId === threadRootId ? (freshOwner ? freshRoot : rootMessage) : oldReply
    ))
    mockApi.threadMuted.mockResolvedValue({ root_message_id: threadRootId, muted: false })
    mockApi.threadPage.mockResolvedValue(pageFor(oldReply))

    mounted = mountChat(async () => {}, threadParticipant)
    await waitFor(() => FakeWebSocket.instances.length === 1, 'the room WebSocket')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both room entries')

    const roomItems = (): HTMLButtonElement[] => [...mounted!.container.querySelectorAll<HTMLButtonElement>('.room-item')]
    roomItems().find((item) => item.textContent?.includes('Room B'))!.click()
    await waitFor(() => mounted!.container.textContent?.includes('Room B cached body') === true, 'cached Room B body')
    roomItems().find((item) => item.textContent?.includes('Room A'))!.click()
    await waitFor(() => mounted!.container.textContent?.includes('OLD OWNER ROOT BODY') === true, 'Room A root')

    mounted.container.querySelector<HTMLButtonElement>(`[aria-label="查看线程 ${threadRootId}"]`)!.click()
    await waitFor(() => document.querySelector('.thread-dialog')?.textContent?.includes('OLD OWNER REPLY BODY') === true, 'initial thread page')

    const oldPage = deferred<ReturnType<typeof pageFor>>()
    const newPage = deferred<ReturnType<typeof pageFor>>()
    mockApi.threadPage.mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(newPage.promise)
    const refreshThread = [...document.querySelectorAll<HTMLButtonElement>('.thread-dialog button')]
      .find((button) => button.textContent?.includes('刷新线程'))!
    refreshThread.click()
    await waitFor(() => mockApi.threadPage.mock.calls.length === 2, 'in-flight old owner thread page')

    // Drop the cached other room so ChatShell explicitly discards the volatile
    // cache and requires a new cache owner for the same room/thread IDs.
    mockApi.listRooms.mockResolvedValue([roomA])
    const refreshRooms = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === '刷新房间')!
    refreshRooms.click()
    await waitFor(
      () => mounted!.container.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state') === 'lost',
      'lost cache owner',
    )
    const threadText = (): string => document.querySelector('.thread-dialog')?.textContent ?? ''
    expect(threadText()).not.toContain('OLD OWNER ROOT BODY')
    expect(threadText()).not.toContain('OLD OWNER REPLY BODY')

    freshOwner = true
    const initialize = [...mounted.container.querySelectorAll<HTMLButtonElement>('.delivery-cache-banner button')]
      .find((button) => button.textContent?.includes('初始化'))!
    initialize.click()
    await waitFor(() => FakeWebSocket.instances.length === 2, 'new cache owner socket')
    FakeWebSocket.instances[1].open()
    await waitFor(
      () => mounted!.container.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state') === 'ready',
      'new cache owner ready',
    )
    await waitFor(() => mockApi.threadPage.mock.calls.length === 3, 'new owner thread page read')
    expect(threadText()).not.toContain('OLD OWNER REPLY BODY')

    // The real old /thread 200 arrives late. Its ticket belongs to the previous
    // owner and must not install into the cleared private snapshots.
    oldPage.resolve(pageFor(oldReply))
    await flushPromises()
    expect(threadText()).not.toContain('OLD OWNER REPLY BODY')

    newPage.resolve(pageFor(freshReply))
    await waitFor(() => threadText().includes('FRESH OWNER REPLY BODY'), 'fresh owner reply')
    expect(threadText()).not.toContain('OLD OWNER REPLY BODY')
  })

  it('opens, creates and selects room canvases, applies live/reconnected ops, and retains failed edits', async () => {
    vi.useFakeTimers()
    mounted = mountChat()
    await waitFor(() => FakeWebSocket.instances.length === 1, 'the room WebSocket')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    await waitFor(() => mockApi.listMessages.mock.calls.length === 1, 'room history')

    expect(mockApi.listCanvases).not.toHaveBeenCalled()
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 1, 'Canvas list')
    await waitFor(() => mockApi.getCanvas.mock.calls.length === 1, 'selected Canvas snapshot')
    await waitFor(() => (
      mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value
      === 'Initial text'
    ), 'initial Canvas content')
    expect(mockApi.listCanvases).toHaveBeenCalledWith('room-a')
    expect(mockApi.listCanvasOps).toHaveBeenCalledWith('room-a', 'canvas-1', {
      since: 0,
      limit: 500,
    })
    expect(FakeWebSocket.instances).toHaveLength(1)

    // A blank title is rejected visibly without issuing a create request.
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('标题'), 'blank title feedback')
    expect(mockApi.createCanvas).not.toHaveBeenCalled()

    input('[aria-label="新 Canvas 标题"]', 'New board', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mockApi.createCanvas.mock.calls.length === 1, 'Canvas creation')
    await waitFor(() => (
      mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value
      === 'New text'
    ), 'new Canvas snapshot')
    expect(mockApi.createCanvas).toHaveBeenCalledWith('room-a', expect.objectContaining({
      title: 'New board',
      blocks: [{ type: 'text', content: '' }],
      clientCreateId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
    }))

    const planningButton = [...mounted.container.querySelectorAll<HTMLButtonElement>('.canvas-list-item')]
      .find((button) => button.textContent?.includes('Planning'))
    expect(planningButton).toBeDefined()
    planningButton!.click()
    await waitFor(() => mockApi.getCanvas.mock.calls.length === 3, 'selecting an existing Canvas')
    await waitFor(() => (
      mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value
      === 'Initial text'
    ), 'selected Canvas content')

    socket.message({
      type: 'canvas_op',
      room_id: 'room-a',
      canvas_id: 'canvas-1',
      op_id: 'remote-op-1',
      op_seq: 1,
      seq: 901,
      author_id: 'participant-2',
      op: { type: 'set_text', text: 'Live update' },
    })
    await waitFor(() => (
      mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value
      === 'Live update'
    ), 'live Canvas op')

    mockApi.listCanvasOps.mockImplementation(async (
      _roomId: string,
      _canvasId: string,
      query: { since: number },
    ) => query.since === 1
      ? {
        canvas_id: 'canvas-1',
        since: 1,
        ops: [{
          id: 'remote-op-2',
          canvas_id: 'canvas-1',
          seq: 2,
          author_id: 'participant-2',
          op: { type: 'set_text', text: 'Recovered after reconnect' },
        }],
      }
      : { canvas_id: 'canvas-1', since: query.since, ops: [] })

    socket.readyState = 3
    socket.emit('close', { code: 1006 })
    await vi.advanceTimersByTimeAsync(1000)
    await waitFor(() => FakeWebSocket.instances.length === 2, 'reconnected WebSocket')
    FakeWebSocket.instances[1].open()
    await waitFor(() => (
      mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value
      === 'Recovered after reconnect'
    ), 'Canvas operation catch-up')
    expect(mockApi.getCanvas).toHaveBeenCalledTimes(4)
    expect(mockApi.listCanvasOps.mock.calls.some((call) => call[2]?.since === 1)).toBe(true)
    expect(FakeWebSocket.instances).toHaveLength(2, 'Canvas must reuse ChatShell sockets')

    const text = mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')!
    input('[aria-label="Canvas 正文"]', 'Unsent user input', mounted.container)
    const appendStart = mockApi.appendCanvasOp.mock.calls.length
    const uncertain = Object.assign(new Error('response lost'), { status: 0 })
    mockApi.appendCanvasOp
      .mockRejectedValueOnce(uncertain)
      .mockRejectedValueOnce(uncertain)
      .mockResolvedValueOnce({
        id: 'op-3',
        canvas_id: 'canvas-1',
        seq: 3,
        author_id: participant.id,
        op: { type: 'set_text', text: 'Unsent user input' },
      })
    submit('.canvas-edit-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('保存失败'), 'visible failed-save error')
    expect(text.value).toBe('Unsent user input')
    expect(mounted.container.querySelector('.canvas-save-status')?.textContent).toContain('保存失败')
    expect(mounted.container.querySelector('.canvas-save-status')?.textContent).not.toContain('已保存')
    const retryIds = mockApi.appendCanvasOp.mock.calls.slice(appendStart).map((call) => call[3])
    expect(retryIds).toHaveLength(2)
    expect(retryIds[0]).toBe(retryIds[1])

    const reconnectingSocket = FakeWebSocket.instances[1]
    reconnectingSocket.readyState = 3
    reconnectingSocket.emit('close', { code: 1006 })
    await vi.advanceTimersByTimeAsync(1000)
    await waitFor(() => FakeWebSocket.instances.length === 3, 'second reconnect')
    FakeWebSocket.instances[2].open()
    await waitFor(() => mockApi.listCanvasOps.mock.calls.some((call) => call[2]?.since === 2), 'post-failure catch-up')
    expect(mounted.container.querySelector('.canvas-save-status')?.textContent).toContain('保存失败')
    expect(mounted.container.querySelector('.canvas-save-status')?.textContent).not.toContain('已同步')
    expect(mounted.container.querySelector('.canvas-error')?.textContent).toContain('保存失败')

    submit('.canvas-edit-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector('.canvas-save-status')?.textContent?.includes('已保存') === true, 'manual retry success')
    expect(mockApi.appendCanvasOp.mock.calls[appendStart + 2][3]).toBe(retryIds[0])
    expect(FakeWebSocket.instances).toHaveLength(3)
  })

  it('merges live room events with deferred history and ignores stale room responses', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    let resolveOldHistory!: (rows: ReturnType<typeof message>[]) => void
    let resolveCurrentHistory!: (rows: ReturnType<typeof message>[]) => void
    let roomACalls = 0
    mockApi.listMessages.mockImplementation((roomId: string) => {
      if (roomId === 'room-a') {
        roomACalls += 1
        if (roomACalls === 1) {
          return new Promise((resolve) => { resolveOldHistory = resolve })
        }
        return new Promise((resolve) => { resolveCurrentHistory = resolve })
      }
      return Promise.resolve([message('history-b', 'room-b', 'Room B history')])
    })
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    await waitFor(() => roomACalls === 1, 'deferred first room history')

    socket.message({
      type: 'message',
      seq: 33,
      delivery_ordinal: 1,
      message: message('live-a', 'room-a', 'Live room A message'),
    })
    roomButton(mounted.container, 'Room B').click()
    await waitFor(() => mounted!.container.textContent?.includes('Room B history') === true, 'second room history')
    resolveOldHistory([message('stale-a', 'room-a', 'Late room A history')])
    await flushPromises()
    expect(mounted.container.textContent).toContain('Room B history')
    expect(mounted.container.textContent).not.toContain('Late room A history')

    roomButton(mounted.container, 'Room A').click()
    await waitFor(() => roomACalls === 2, 'current room A history')
    socket.message({
      type: 'message',
      seq: 34,
      delivery_ordinal: 2,
      message: message('live-a-2', 'room-a', 'Second live room A message'),
    })
    resolveCurrentHistory([message('history-a', 'room-a', 'Room A history')])
    await waitFor(() => mounted!.container.textContent?.includes('Room A history') === true, 'Room A history merge')
    expect(mounted.container.textContent).toContain('Live room A message')
    expect(mounted.container.textContent).toContain('Second live room A message')
    expect(mounted.container.textContent).not.toContain('Late room A history')
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it('merges a live message in a barrier-authorized room and ACKs its durable cursor', async () => {
    vi.useFakeTimers()
    const local = installCursorStorage()
    try {
      mounted = mountChat()
      await waitFor(() => FakeWebSocket.instances.length === 1, 'the room WebSocket')
      const socket = FakeWebSocket.instances[0]
      socket.open()
      await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
      socket.message({
        type: 'message',
        seq: 41,
        delivery_ordinal: 1,
        message: message('live-cursor', 'room-a', 'Cursor acknowledged message'),
      })
      await waitFor(
        () => mounted!.container.textContent?.includes('Cursor acknowledged message') === true,
        'the merged live message',
      )
      await vi.advanceTimersByTimeAsync(300)

      expect(socket.sent.filter((frame) => frame.type === 'delivery_ack')).toEqual([{
        type: 'delivery_ack',
        room_id: 'room-a',
        message_id: 'live-cursor',
        delivery_ordinal: 1,
        seq: 41,
      }])
      const ledger = JSON.parse(
        local.storage.getItem(`aero_cache_delivery_cursors_v1:participant-1:${fixtureSession}:${fixtureCache}`) ?? '{}',
      ) as { rooms?: Record<string, { message_id: string }> }
      expect(ledger.rooms?.['room-a']?.message_id).toBe('live-cursor')
    } finally {
      mounted?.unmount()
      mounted = undefined
      local.restore()
    }
  })

  it('merges a live message in a room an empty barrier does not authorize, without ACKing it', async () => {
    vi.useFakeTimers()
    const local = installCursorStorage()
    try {
      mounted = mountChat()
      await waitFor(() => FakeWebSocket.instances.length === 1, 'the room WebSocket')
      const socket = FakeWebSocket.instances[0]
      socket.open([])
      await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
      socket.message({
        type: 'message',
        seq: 42,
        delivery_ordinal: 1,
        message: message('live-unauthorized', 'room-a', 'Unapplied cursor message'),
      })
      await waitFor(
        () => mounted!.container.textContent?.includes('Unapplied cursor message') === true,
        'the merged live message',
      )
      await vi.advanceTimersByTimeAsync(300)

      expect(socket.sent.filter((frame) => frame.type === 'delivery_ack')).toEqual([])
      expect(local.storage.getItem(`aero_cache_delivery_cursors_v1:participant-1:${fixtureSession}:${fixtureCache}`)).toBeNull()
      expect(local.storage.getItem('aero_delivery_cursors_v1:participant-1')).toBeNull()
    } finally {
      mounted?.unmount()
      mounted = undefined
      local.restore()
    }
  })

  it('recalls an own message only after confirmation and applies the server placeholder', async () => {
    const own = message('message-own', 'room-a', 'Secret before recall')
    const other = message('message-other', 'room-a', 'Other member message', 'participant-2')
    const deleted = { ...message('message-deleted', 'room-a', ''), deleted_at: '2026-05-01T12:02:00Z' }
    const recalled = {
      ...own,
      recalled_at: '2026-05-01T12:03:00Z',
      recalled_by: participant.id,
      blocks: [{ type: 'text', content: '[此消息已被撤回]' }],
    }
    mockApi.listMessages.mockResolvedValue([own, other, deleted])
    let resolveRecall!: (value: typeof recalled) => void
    mockApi.recallMessage.mockImplementationOnce(() => new Promise((resolve) => {
      resolveRecall = resolve
    }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Secret before recall') === true, 'message history')

    const recallButtons = mounted.container.querySelectorAll<HTMLButtonElement>('[data-testid="message-recall"]')
    expect(recallButtons).toHaveLength(1, 'only an active message authored by this participant is recallable')
    expect(mounted.container.textContent).toContain('消息已删除')
    window.confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    recallButtons[0].click()
    expect(mockApi.recallMessage).not.toHaveBeenCalled()
    recallButtons[0].click()
    await waitFor(() => mockApi.recallMessage.mock.calls.length === 1, 'recall request')
    expect(mockApi.recallMessage).toHaveBeenCalledWith(own.id)
    expect(recallButtons[0].disabled).toBe(true)

    resolveRecall(recalled)
    await waitFor(() => mounted!.container.textContent?.includes('消息已撤回') === true, 'recalled placeholder')
    expect(mounted.container.textContent).not.toContain('Secret before recall')
    expect(mounted.container.textContent).toContain('Other member message')
    expect(mounted.container.querySelectorAll('[data-testid="message-recall"]')).toHaveLength(0)
  })

  it('applies recalled WebSocket messages and does not let stale edits restore their content', async () => {
    const original = message('message-live-recall', 'room-a', 'Sensitive text')
    const recalled = {
      ...original,
      recalled_at: '2026-05-01T12:03:00Z',
      recalled_by: participant.id,
      blocks: [{ type: 'text', content: '[此消息已被撤回]' }],
    }
    mockApi.listMessages.mockResolvedValue([original])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Sensitive text') === true, 'message history')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    socket.message({ type: 'recalled', message: recalled })
    await waitFor(() => mounted!.container.textContent?.includes('消息已撤回') === true, 'recalled live event')
    socket.message({
      type: 'edited',
      event: { ...original, edited_at: '2026-05-01T12:04:00Z', blocks: [{ type: 'text', content: 'Stale edit' }] },
    })
    await flushPromises()
    expect(mounted.container.textContent).not.toContain('Sensitive text')
    expect(mounted.container.textContent).not.toContain('Stale edit')
  })

  it('shows recall-window errors only in the originating room', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => (
      roomId === 'room-a' ? [message('message-expired', roomId, 'Older message')] : []
    ))
    mockApi.recallMessage.mockRejectedValueOnce(Object.assign(
      new Error('conflict: recall window expired'),
      { status: 409 },
    ))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    const recallButton = mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-recall"]')!
    window.confirm = vi.fn(() => true)
    recallButton.click()
    await waitFor(() => mounted!.container.querySelector('.recall-feedback') !== null, 'window-expired feedback')
    expect(mounted.container.querySelector('.recall-feedback')?.textContent).toContain('撤回时间窗已过')

    roomButton(mounted.container, 'Room B').click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'room switch')
    expect(mounted.container.querySelector('.recall-feedback')).toBeNull()
  })

  it('logs out after an unauthorized recall rather than showing a misleading permission error', async () => {
    mockApi.listMessages.mockResolvedValue([message('message-expired-auth', 'room-a', 'Owned message')])
    mockApi.recallMessage.mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }))
    const onLogout = vi.fn(async () => {})
    mounted = mountChat(onLogout)
    await waitFor(() => mounted!.container.textContent?.includes('Owned message') === true, 'message history')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-recall"]')!.click()
    await waitFor(() => onLogout.mock.calls.length === 1, 'reauthentication')
    expect(mounted.container.querySelector('.recall-feedback')).toBeNull()
  })

  it('keeps a late recall failure scoped to its originating room', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => (
      roomId === 'room-a' ? [message('message-late-recall', roomId, 'Room A message')] : []
    ))
    let rejectRecall!: (reason: unknown) => void
    mockApi.recallMessage.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectRecall = reject
    }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-recall"]')!.click()
    await waitFor(() => mockApi.recallMessage.mock.calls.length === 1, 'deferred recall request')
    roomButton(mounted.container, 'Room B').click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'room switch')
    rejectRecall(Object.assign(new Error('conflict: recall window expired'), { status: 409 }))
    await flushPromises()
    expect(mounted.container.querySelector('.recall-feedback')).toBeNull()

    roomButton(mounted.container, 'Room A').click()
    await waitFor(() => mounted!.container.querySelector('.recall-feedback') !== null, 'Room A recall feedback')
    expect(mounted.container.querySelector('.recall-feedback')?.textContent).toContain('撤回时间窗已过')
  })

  it('refreshes a convergent already-recalled conflict instead of leaving stale message text', async () => {
    const original = message('message-raced-recall', 'room-a', 'Stale secret')
    const recalled = {
      ...original,
      recalled_at: '2026-05-01T12:03:00Z',
      recalled_by: 'participant-2',
      blocks: [{ type: 'text', content: '[此消息已被撤回]' }],
    }
    mockApi.listMessages.mockResolvedValue([original])
    mockApi.recallMessage.mockRejectedValueOnce(Object.assign(
      new Error('conflict: message is already recalled'),
      { status: 409 },
    ))
    mockApi.getMessage.mockResolvedValueOnce(recalled)
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Stale secret') === true, 'message history')
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>('[data-testid="message-recall"]')!.click()
    await waitFor(() => mounted!.container.textContent?.includes('消息已撤回') === true, 'convergent recall refresh')
    expect(mockApi.getMessage).toHaveBeenCalledWith(original.id)
    expect(mounted.container.textContent).not.toContain('Stale secret')
    expect(mounted.container.querySelector('.recall-feedback')).toBeNull()
  })

  it('loads login sessions and shows device/activity details without enabling one-session revocation', async () => {
    mockSession.refresh = 'stored-refresh-secret'
    let resolveSessions!: (rows: ReturnType<typeof authSession>[]) => void
    mockApi.listSessions.mockImplementationOnce(() => new Promise((resolve) => {
      resolveSessions = resolve
    }))
    mounted = mountChat()
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 1, 'session list request')

    const dialog = document.body.querySelector<HTMLElement>('.session-dialog')!
    expect(dialog.textContent).toContain('正在加载登录会话')
    const revokeButton = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('退出其他设备'))
    expect(revokeButton?.disabled).toBe(true)

    resolveSessions([authSession('session-current', null, '2026-05-02T08:09:10Z')])
    await waitFor(() => dialog.textContent?.includes('未记录设备信息') === true, 'session details')
    expect(dialog.textContent).toContain('最近活动：2026-05-02T08:09:10Z')
    expect(revokeButton?.disabled).toBe(true)
    expect(dialog.textContent).not.toContain('prefix-session-current')
  })

  it('distinguishes session load errors from empty results, retries, and rejects invalid responses', async () => {
    mockApi.listSessions
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ sessions: [] })
      .mockResolvedValueOnce([null])
    mounted = mountChat()
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 1, 'initial session load')
    await waitFor(() => document.body.querySelector('.session-error') !== null, 'session load error')
    expect(document.body.textContent).not.toContain('当前没有活跃登录会话')

    document.body.querySelector<HTMLButtonElement>('.session-retry')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 2, 'session load retry')
    await waitFor(() => document.body.textContent?.includes('当前没有活跃登录会话') === true, 'valid empty sessions')
    expect(document.body.querySelector('.session-error')).toBeNull()

    document.body.querySelector<HTMLButtonElement>('.session-close')!.click()
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 3, 'invalid session response')
    await waitFor(() => document.body.querySelector('.session-error') !== null, 'invalid response error')
    expect(document.body.textContent).not.toContain('当前没有活跃登录会话')

    document.body.querySelector<HTMLButtonElement>('.session-close')!.click()
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 4, 'invalid session entry')
    await waitFor(() => document.body.querySelector('.session-error') !== null, 'invalid session entry error')
    expect(document.body.textContent).not.toContain('当前没有活跃登录会话')
  })

  it('ignores stale session-list responses after closing and reopening the panel', async () => {
    let resolveOldSessions!: (rows: ReturnType<typeof authSession>[]) => void
    let resolveFreshSessions!: (rows: ReturnType<typeof authSession>[]) => void
    mockApi.listSessions
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldSessions = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFreshSessions = resolve }))
    mounted = mountChat()
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 1, 'first session list')

    document.body.querySelector<HTMLButtonElement>('.session-close')!.click()
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 2, 'reopened session list')
    resolveFreshSessions([authSession('fresh-session', 'Fresh device')])
    await waitFor(() => document.body.textContent?.includes('Fresh device') === true, 'fresh session response')

    resolveOldSessions([authSession('stale-session', 'Stale device')])
    await flushPromises()
    expect(document.body.textContent).toContain('Fresh device')
    expect(document.body.textContent).not.toContain('Stale device')
  })

  it('requires a refresh token and at least two loaded sessions to enable revoking others', async () => {
    mockApi.listSessions
      .mockResolvedValueOnce([authSession('one'), authSession('two')])
      .mockResolvedValueOnce([authSession('only-one')])
    mounted = mountChat()
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => document.body.querySelectorAll('.session-row').length === 2, 'two sessions')
    let revokeButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('退出其他设备'))!
    expect(revokeButton.disabled).toBe(true)

    document.body.querySelector<HTMLButtonElement>('.session-close')!.click()
    mockSession.refresh = 'available-refresh-secret'
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => mockApi.listSessions.mock.calls.length === 2, 'one-session reload')
    await waitFor(() => document.body.querySelectorAll('.session-row').length === 1, 'single session')
    revokeButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('退出其他设备'))!
    expect(revokeButton.disabled).toBe(true)
    expect(mockApi.revokeOtherSessions).not.toHaveBeenCalled()
  })

  it('waits for confirmation, sends the refresh token only to the API, and reloads sessions', async () => {
    const refreshToken = 'current-refresh-secret-not-for-display'
    mockSession.refresh = refreshToken
    mockApi.listSessions
      .mockResolvedValueOnce([authSession('current'), authSession('other')])
      .mockResolvedValueOnce([authSession('current')])
    const onLogout = vi.fn(async () => {})
    mounted = mountChat(onLogout)
    window.confirm = vi.fn(() => false)
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => document.body.querySelectorAll('.session-row').length === 2, 'loaded sessions')
    const revokeButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('退出其他设备'))!
    revokeButton.click()
    expect(window.confirm).toHaveBeenCalledTimes(1)
    expect(mockApi.revokeOtherSessions).not.toHaveBeenCalled()
    expect(mockApi.listSessions).toHaveBeenCalledTimes(1)

    window.confirm = vi.fn(() => true)
    revokeButton.click()
    await waitFor(() => mockApi.revokeOtherSessions.mock.calls.length === 1, 'session revocation')
    expect(mockApi.revokeOtherSessions).toHaveBeenCalledWith(refreshToken)
    await waitFor(() => mockApi.listSessions.mock.calls.length === 2, 'session list refresh')
    await waitFor(() => document.body.querySelectorAll('.session-row').length === 1, 'refreshed active session')
    expect(document.body.textContent).not.toContain(refreshToken)
    expect(document.body.innerHTML).not.toContain(refreshToken)
    expect(onLogout).not.toHaveBeenCalled()
    expect(mockSession.clear).not.toHaveBeenCalled()
  })

  it('does not revoke when the refresh token disappears during confirmation', async () => {
    mockSession.refresh = 'refresh-available-before-confirmation'
    mockApi.listSessions.mockResolvedValue([authSession('current'), authSession('other')])
    const onLogout = vi.fn(async () => {})
    mounted = mountChat(onLogout)
    window.confirm = vi.fn(() => {
      mockSession.refresh = null
      return true
    })
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => document.body.querySelectorAll('.session-row').length === 2, 'loaded sessions')
    const revokeButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('退出其他设备'))!
    revokeButton.click()

    await waitFor(() => document.body.textContent?.includes('无法读取当前登录凭据') === true, 'missing refresh token error')
    expect(mockApi.revokeOtherSessions).not.toHaveBeenCalled()
    expect(onLogout).not.toHaveBeenCalled()
    expect(mockSession.clear).not.toHaveBeenCalled()
  })

  it('prevents duplicate revocations and allows retry after a failed request without logging out', async () => {
    mockSession.refresh = 'current-refresh-for-retry'
    mockApi.listSessions.mockResolvedValue([authSession('current'), authSession('other')])
    let rejectRevocation!: (reason: Error) => void
    mockApi.revokeOtherSessions
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRevocation = reject }))
      .mockResolvedValueOnce({ revoked_count: 1 })
    const onLogout = vi.fn(async () => {})
    mounted = mountChat(onLogout)
    window.confirm = vi.fn(() => true)
    mounted.container.querySelector<HTMLButtonElement>('.session-trigger')!.click()
    await waitFor(() => document.body.querySelectorAll('.session-row').length === 2, 'loaded sessions')
    let revokeButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('退出其他设备'))!
    revokeButton.click()
    await waitFor(() => mockApi.revokeOtherSessions.mock.calls.length === 1, 'first revocation')
    expect(revokeButton.disabled).toBe(true)
    revokeButton.click()
    expect(mockApi.revokeOtherSessions).toHaveBeenCalledTimes(1)

    rejectRevocation(new Error('request failed'))
    await waitFor(() => document.body.textContent?.includes('退出其他设备失败') === true, 'revocation error')
    revokeButton = [...document.body.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('退出其他设备'))!
    expect(revokeButton.disabled).toBe(false)
    revokeButton.click()
    await waitFor(() => mockApi.revokeOtherSessions.mock.calls.length === 2, 'revocation retry')
    await waitFor(() => mockApi.listSessions.mock.calls.length === 2, 'post-revocation reload')
    expect(mockApi.revokeOtherSessions).toHaveBeenNthCalledWith(2, 'current-refresh-for-retry')
    expect(onLogout).not.toHaveBeenCalled()
    expect(mockSession.clear).not.toHaveBeenCalled()
  })

  it('ignores a Canvas list response from a previous close/reopen cycle', async () => {
    let resolveOldList!: (rows: ReturnType<typeof canvas>[]) => void
    let resolveFreshList!: (rows: ReturnType<typeof canvas>[]) => void
    mockApi.listCanvases
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldList = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFreshList = resolve }))
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-fresh'
        ? canvas('canvas-fresh', 'Fresh canvas', 'Fresh content')
        : canvas('canvas-stale', 'Stale canvas', 'Stale content')
    ))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 1, 'first Canvas list')

    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 2, 'reopened Canvas list')
    resolveFreshList([canvas('canvas-fresh', 'Fresh canvas', 'Fresh content')])
    await waitFor(() => (
      mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value
      === 'Fresh content'
    ), 'fresh Canvas selection')

    resolveOldList([canvas('canvas-stale', 'Stale canvas', 'Stale content')])
    await flushPromises()
    expect(mounted.container.textContent).toContain('Fresh canvas')
    expect(mounted.container.textContent).not.toContain('Stale canvas')
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value)
      .toBe('Fresh content')
  })

  it('keeps Canvas list errors visible and provides an explicit retry', async () => {
    mockApi.listCanvases
      .mockRejectedValueOnce(new Error('temporarily offline'))
      .mockResolvedValueOnce([])
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => (
      mounted!.container.querySelector('.canvas-error')?.textContent?.includes('temporarily offline')
    ), 'visible Canvas list failure')
    const retry = [...mounted.container.querySelectorAll<HTMLButtonElement>('.canvas-error button')]
      .find((button) => button.textContent?.includes('刷新 Canvas 列表'))
    expect(retry).toBeDefined()
    expect(mounted.container.textContent).not.toContain('此房间还没有 Canvas')

    retry!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 2, 'explicit list retry')
    await waitFor(() => mounted!.container.textContent?.includes('创建第一个协作空间') === true, 'recovered empty state')
    expect(mounted.container.querySelector('.canvas-error')).toBeNull()
  })

  it('asks before discarding a Canvas draft on panel or room navigation', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listCanvases.mockImplementation((roomId: string) => Promise.resolve(
      roomId === 'room-a' ? [canvas('canvas-1', 'Planning', 'Initial text')] : [],
    ))
    window.confirm = vi.fn(() => false)
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => (
      mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value
      === 'Initial text'
    ), 'selected Canvas')
    input('[aria-label="Canvas 正文"]', 'Unsaved draft', mounted.container)

    roomButton(mounted.container, 'Room B').click()
    expect(mounted.container.querySelector('h1')?.textContent).toContain('Room A')
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value)
      .toBe('Unsaved draft')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    expect(mounted.container.querySelector('.canvas-panel')).not.toBeNull()

    window.confirm = vi.fn(() => true)
    roomButton(mounted.container, 'Room B').click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'confirmed room navigation')
    await waitFor(() => mounted!.container.textContent?.includes('此房间还没有 Canvas') === true, 'new room Canvas state')
    expect(mounted.container.textContent).not.toContain('Unsaved draft')
    expect(mounted.container.querySelector('[aria-label="Canvas 正文"]')).toBeNull()
  })

  it('confirms shared note removal before appending the delete operation', async () => {
    mockApi.getCanvas.mockResolvedValue({
      ...canvas('canvas-1', 'Planning', 'Initial text'),
      blocks: [
        { type: 'text', content: 'Initial text' },
        { type: 'note', note_id: 'note-1', content: 'Shared note' },
      ],
    })
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('[aria-label="便笺 note-1"]') !== null, 'shared note')

    const deleteButton = [...mounted.container.querySelectorAll<HTMLButtonElement>('.canvas-note-actions button')]
      .find((button) => button.textContent?.trim() === '删除便笺')
    expect(deleteButton).toBeDefined()
    deleteButton!.click()
    expect(mounted.container.textContent).toContain('从共享 Canvas 移除此便笺')
    expect(mockApi.appendCanvasOp).not.toHaveBeenCalled()

    mounted.container.querySelector<HTMLButtonElement>('.canvas-delete-confirm button:not([data-danger])')!.click()
    expect(mockApi.appendCanvasOp).not.toHaveBeenCalled()
    const removeButton = [...mounted.container.querySelectorAll<HTMLButtonElement>('.canvas-note-actions button')]
      .find((button) => button.textContent?.trim() === '删除便笺')
    removeButton!.click()
    mounted.container.querySelector<HTMLButtonElement>('[data-danger="true"]')!.click()
    await waitFor(() => mockApi.appendCanvasOp.mock.calls.length === 1, 'confirmed delete operation')
    expect(mockApi.appendCanvasOp.mock.calls[0][2]).toEqual({
      type: 'delete_note',
      note_id: 'note-1',
    })
    await waitFor(() => mounted!.container.textContent?.includes('暂无便笺') === true, 'note removal')
  })

  it('preserves only user-entered drafts when a save is forbidden', async () => {
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('[aria-label="Canvas 正文"]') !== null, 'Canvas editor')
    input('[aria-label="Canvas 正文"]', 'User-authored draft', mounted.container)
    mockApi.appendCanvasOp.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }))

    submit('.canvas-edit-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector('.canvas-preserved-drafts') !== null, 'preserved draft panel')

    expect(mockApi.appendCanvasOp).toHaveBeenCalledTimes(1)
    expect(mounted.container.querySelector('[aria-label="Canvas 正文"]')).toBeNull()
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="保留草稿：正文"]')?.value)
      .toBe('User-authored draft')
    expect(mounted.container.textContent).not.toContain('Initial text')
    expect(mounted.container.querySelector<HTMLInputElement>('[aria-label="新 Canvas 标题"]')?.disabled)
      .toBe(true)
  })

  it('does not let a pre-create Canvas list response replace the created Canvas', async () => {
    let resolveOldList!: (rows: ReturnType<typeof canvas>[]) => void
    mockApi.listCanvases.mockImplementationOnce(() => new Promise((resolve) => { resolveOldList = resolve }))
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-2'
        ? canvas('canvas-2', 'New board', 'New text')
        : canvas('canvas-1', 'Planning', 'Initial text')
    ))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 1, 'deferred Canvas list')

    input('[aria-label="新 Canvas 标题"]', 'New board', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value === 'New text', 'created Canvas selection')
    resolveOldList([canvas('canvas-stale', 'Stale list item', 'Stale text')])
    await flushPromises()

    expect(mounted.container.textContent).toContain('New board')
    expect(mounted.container.textContent).not.toContain('Stale list item')
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value)
      .toBe('New text')
  })

  it('does not send a Canvas create when its retry identity cannot be persisted', async () => {
    const previousDescriptor = Object.getOwnPropertyDescriptor(window, 'sessionStorage')
    const originalStorage = window.sessionStorage
    const blockedStorage: Storage = {
      get length() { return originalStorage.length },
      clear: () => originalStorage.clear(),
      getItem: (key) => originalStorage.getItem(key),
      key: (index) => originalStorage.key(index),
      removeItem: (key) => originalStorage.removeItem(key),
      setItem: () => { throw new Error('storage denied') },
    }
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: blockedStorage,
    })
    try {
      mounted = mountChat()
      await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
      mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
      await waitFor(() => mockApi.listCanvases.mock.calls.length === 1, 'Canvas list')
      input('[aria-label="新 Canvas 标题"]', 'Board without storage', mounted.container)
      submit('.canvas-create-form', mounted.container)
      await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('尚未发送'), 'blocked create notice')
      expect(mockApi.createCanvas).not.toHaveBeenCalled()
    } finally {
      if (previousDescriptor) Object.defineProperty(window, 'sessionStorage', previousDescriptor)
      else Reflect.deleteProperty(window, 'sessionStorage')
    }
  })

  it('does not reconcile an uncertain create from a same-titled Canvas and safely retries with its original id', async () => {
    const sameTitleCanvas = canvas('canvas-other', 'New board', 'Other author content')
    const recovered = canvas('canvas-2', 'New board', 'New text')
    mockApi.listCanvases
      .mockResolvedValueOnce([canvas('canvas-1', 'Planning', 'Initial text')])
      .mockResolvedValueOnce([canvas('canvas-1', 'Planning', 'Initial text'), sameTitleCanvas])
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-2' ? recovered : canvas('canvas-1', 'Planning', 'Initial text')
    ))
    mockApi.createCanvas.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 0 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('[aria-label="Canvas 正文"]') !== null, 'initial Canvas')

    input('[aria-label="新 Canvas 标题"]', 'New board', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('结果暂时无法确认'), 'uncertain create error')
    const storedIntentKey = canvasCreateIntentStorageKey(participant.id, roomA.id)
    expect(JSON.parse(window.sessionStorage.getItem(storedIntentKey) ?? 'null')).toEqual({
      title: 'New board',
      clientCreateId: mockApi.createCanvas.mock.calls[0][1].clientCreateId,
    })
    const createButton = mounted.container.querySelector<HTMLButtonElement>('.canvas-create-form button')!
    expect(createButton.disabled).toBe(true)
    submit('.canvas-create-form', mounted.container)
    expect(mockApi.createCanvas).toHaveBeenCalledTimes(1)
    mounted.container.querySelector<HTMLButtonElement>('.canvas-error button')!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 2, 'fresh list with same-titled Canvas')
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('不能证明'), 'same-title ambiguity warning')
    expect(createButton.disabled).toBe(true)
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value)
      .toBe('Initial text')
    const possibleMatch = [...mounted.container.querySelectorAll<HTMLButtonElement>('.canvas-list-item')]
      .find((button) => button.textContent?.includes('New board'))
    expect(possibleMatch).toBeDefined()
    possibleMatch!.click()
    await waitFor(() => possibleMatch!.classList.contains('active'), 'manual Canvas selection')
    expect(mounted.container.querySelector('.canvas-error')?.textContent).toContain('创建结果仍未确认')
    expect(mounted.container.querySelector('[data-testid="canvas-safe-create-retry"]')).not.toBeNull()
    expect(createButton.disabled).toBe(true)

    mounted.container.querySelector<HTMLButtonElement>('[data-testid="canvas-safe-create-retry"]')!.click()
    await waitFor(() => mockApi.createCanvas.mock.calls.length === 2, 'safe idempotent retry')
    await waitFor(() => mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value === 'New text', 'retried Canvas selection')
    expect(mockApi.listCanvases).toHaveBeenCalledTimes(2)
    expect(mockApi.createCanvas.mock.calls[1][1].clientCreateId)
      .toBe(mockApi.createCanvas.mock.calls[0][1].clientCreateId)
    expect(window.sessionStorage.getItem(storedIntentKey)).toBeNull()
    expect(mounted.container.textContent).not.toContain('Other author content')
    expect(mounted.container.textContent).toContain('New board')
  })

  it('restores an in-flight create after reload and safely retries the same operation id', async () => {
    const intent = {
      title: 'New board',
      clientCreateId: '0198c123-4567-7abc-8def-0123456789ab',
    }
    const key = canvasCreateIntentStorageKey(participant.id, roomA.id)
    window.sessionStorage.setItem(key, JSON.stringify(intent))
    const sameTitleCanvas = canvas('canvas-other', 'New board', 'Other author content')
    const recovered = canvas('canvas-2', 'New board', 'New text')
    mockApi.listCanvases.mockResolvedValue([sameTitleCanvas])
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-2' ? recovered : canvas('canvas-1', 'Planning', 'Initial text')
    ))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('[data-testid="canvas-safe-create-retry"]') !== null, 'restored retry action')
    expect(mounted.container.querySelector<HTMLInputElement>('[aria-label="新 Canvas 标题"]')?.disabled)
      .toBe(true)
    expect(mounted.container.querySelector('[aria-label="Canvas 正文"]')).toBeNull()

    mounted.container.querySelector<HTMLButtonElement>('[data-testid="canvas-safe-create-retry"]')!.click()
    await waitFor(() => mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value === 'New text', 'restored Canvas create')
    expect(mockApi.createCanvas).toHaveBeenCalledWith('room-a', expect.objectContaining(intent))
    expect(window.sessionStorage.getItem(key)).toBeNull()
    expect(mounted.container.textContent).not.toContain('Other author content')
  })

  it('keeps uncertain-create state after stale list results and only clears it after safe retry', async () => {
    let resolveInitialList!: (rows: ReturnType<typeof canvas>[]) => void
    let resolveFreshList!: (rows: ReturnType<typeof canvas>[]) => void
    const sameTitleCanvas = canvas('canvas-other', 'New board', 'Other author content')
    const recovered = canvas('canvas-2', 'New board', 'New text')
    mockApi.listCanvases
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitialList = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFreshList = resolve }))
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-2' ? recovered : canvas('canvas-1', 'Planning', 'Initial text')
    ))
    mockApi.createCanvas.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 0 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 1, 'deferred initial Canvas list')

    input('[aria-label="新 Canvas 标题"]', 'New board', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('结果暂时无法确认'), 'uncertain create error')
    const createButton = mounted.container.querySelector<HTMLButtonElement>('.canvas-create-form button')!
    expect(createButton.disabled).toBe(true)
    resolveInitialList([canvas('canvas-1', 'Planning', 'Initial text')])
    await flushPromises()
    expect(createButton.disabled).toBe(true)
    expect(mounted.container.querySelector('.canvas-error')?.textContent).toContain('安全重试')
    submit('.canvas-create-form', mounted.container)
    expect(mockApi.createCanvas).toHaveBeenCalledTimes(1)

    mounted.container.querySelector<HTMLButtonElement>('.canvas-error button')!.click()
    await waitFor(() => mockApi.listCanvases.mock.calls.length === 2, 'explicit fresh-list retry')
    resolveFreshList([sameTitleCanvas])
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('不能证明'), 'unresolved create after fresh list')
    expect(createButton.disabled).toBe(true)
    expect(mounted.container.textContent).not.toContain('Other author content')

    mounted.container.querySelector<HTMLButtonElement>('[data-testid="canvas-safe-create-retry"]')!.click()
    await waitFor(() => mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value === 'New text', 'safe retry selection')
    expect(mockApi.createCanvas).toHaveBeenCalledTimes(2)
    expect(mockApi.createCanvas.mock.calls[1][1].clientCreateId)
      .toBe(mockApi.createCanvas.mock.calls[0][1].clientCreateId)
    expect(createButton.disabled).toBe(false)
    expect(mounted.container.textContent).toContain('New board')
  })

  it('keeps a new room usable while a create request for the previous room is pending', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listCanvases.mockImplementation((roomId: string) => Promise.resolve(
      roomId === 'room-a' ? [canvas('canvas-1', 'Planning', 'Initial text')] : [],
    ))
    let resolveRoomACreate!: (value: ReturnType<typeof canvas>) => void
    mockApi.createCanvas
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRoomACreate = resolve }))
      .mockResolvedValueOnce(canvas('canvas-b', 'Board B', 'Room B Canvas'))
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-b' ? canvas('canvas-b', 'Board B', 'Room B Canvas')
        : canvas('canvas-1', 'Planning', 'Initial text')
    ))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('[aria-label="Canvas 正文"]') !== null, 'room A Canvas')

    input('[aria-label="新 Canvas 标题"]', 'Board A', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mockApi.createCanvas.mock.calls.length === 1, 'pending room A create')
    roomButton(mounted.container, 'Room B').click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'room B')
    await waitFor(() => mounted!.container.textContent?.includes('创建第一个协作空间') === true, 'room B empty Canvas state')
    expect(mounted.container.querySelector<HTMLButtonElement>('.canvas-create-form button')?.disabled).toBe(false)

    input('[aria-label="新 Canvas 标题"]', 'Board B', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value === 'Room B Canvas', 'room B create')
    resolveRoomACreate(canvas('canvas-a', 'Board A', 'Room A Canvas'))
    await flushPromises()
    expect(mockApi.createCanvas).toHaveBeenCalledTimes(2)
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value)
      .toBe('Room B Canvas')
    expect(mounted.container.textContent).not.toContain('Room A Canvas')
  })

  it('does not let an uncertain Room A create failure overwrite Room B state', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listCanvases.mockImplementation((roomId: string) => Promise.resolve(
      roomId === 'room-a' ? [canvas('canvas-1', 'Planning', 'Initial text')] : [],
    ))
    let rejectRoomACreate!: (reason: unknown) => void
    mockApi.createCanvas.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectRoomACreate = reject
    }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('[aria-label="Canvas 正文"]') !== null, 'room A Canvas')

    input('[aria-label="新 Canvas 标题"]', 'Room A board', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mockApi.createCanvas.mock.calls.length === 1, 'pending room A create')
    roomButton(mounted.container, 'Room B').click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'room B')
    await waitFor(() => mounted!.container.textContent?.includes('创建第一个协作空间') === true, 'room B empty Canvas state')

    rejectRoomACreate(Object.assign(new Error('response lost'), { status: 0 }))
    await flushPromises()
    expect(mounted.container.querySelector('.canvas-error')).toBeNull()
    expect(mounted.container.querySelector<HTMLButtonElement>('.canvas-create-form button')?.disabled)
      .toBe(false)
    expect(mounted.container.textContent).not.toContain('Room A board')
  })

  it('ignores a list-retry Canvas selection completion after switching rooms', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listCanvases.mockImplementation((roomId: string) => Promise.resolve(
      roomId === 'room-a' ? [canvas('canvas-1', 'Planning', 'Initial text')] : [],
    ))
    let resolveRetryCanvas!: (row: ReturnType<typeof canvas>) => void
    mockApi.getCanvas
      .mockRejectedValueOnce(Object.assign(new Error('temporary load failure'), { status: 0 }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetryCanvas = resolve }))
    mockApi.createCanvas.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 0 }))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('加载失败'), 'initial Canvas load failure')

    input('[aria-label="新 Canvas 标题"]', 'Room A board', mounted.container)
    submit('.canvas-create-form', mounted.container)
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('结果暂时无法确认'), 'uncertain create')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-error button')!.click()
    await waitFor(() => mockApi.getCanvas.mock.calls.length === 2, 'list retry selection request')

    roomButton(mounted.container, 'Room B').click()
    await waitFor(() => mounted!.container.querySelector('h1')?.textContent?.includes('Room B') === true, 'room B')
    await waitFor(() => mounted!.container.textContent?.includes('创建第一个协作空间') === true, 'room B Canvas list')
    resolveRetryCanvas(canvas('canvas-1', 'Planning', 'Initial text'))
    await flushPromises()

    expect(mounted.container.querySelector('.canvas-error')).toBeNull()
    expect(mounted.container.textContent).not.toContain('Room A board')
  })

  it('treats clearing an existing note as an unsaved edit requiring confirmation', async () => {
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.getCanvas.mockResolvedValue({
      ...canvas('canvas-1', 'Planning', 'Initial text'),
      blocks: [
        { type: 'text', content: 'Initial text' },
        { type: 'note', note_id: 'note-1', content: 'Shared note' },
      ],
    })
    window.confirm = vi.fn(() => false)
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('[aria-label="便笺 note-1"]') !== null, 'shared note')

    input('[aria-label="便笺 note-1"]', '', mounted.container)
    roomButton(mounted.container, 'Room B').click()
    expect(window.confirm).toHaveBeenCalled()
    expect(mounted.container.querySelector('h1')?.textContent).toContain('Room A')
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="便笺 note-1"]')?.value)
      .toBe('')
  })

  it('retries a failed same-Canvas snapshot and operation-log load', async () => {
    mockApi.listCanvasOps
      .mockRejectedValueOnce(new Error('ops unavailable'))
      .mockResolvedValueOnce({ canvas_id: 'canvas-1', since: 0, ops: [] })
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector('.canvas-error')?.textContent?.includes('ops unavailable'), 'operation-log failure')
    expect(mockApi.getCanvas).toHaveBeenCalledTimes(1)

    const retry = [...mounted.container.querySelectorAll<HTMLButtonElement>('.canvas-error button')]
      .find((button) => button.textContent?.includes('重新加载此 Canvas'))
    expect(retry).toBeDefined()
    retry!.click()
    await waitFor(() => mockApi.getCanvas.mock.calls.length === 2, 'forced Canvas reload')
    await waitFor(() => mounted!.container.querySelector('.canvas-error') === null, 'recovered Canvas')
    expect(mockApi.listCanvasOps).toHaveBeenCalledTimes(2)
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value)
      .toBe('Initial text')
  })

  it('does not let an old in-flight save block or mutate the newly selected Canvas', async () => {
    mockApi.listCanvases.mockResolvedValue([
      canvas('canvas-1', 'Planning', 'Initial text'),
      canvas('canvas-2', 'Research', 'Second Canvas'),
    ])
    mockApi.getCanvas.mockImplementation(async (_roomId: string, canvasId: string) => (
      canvasId === 'canvas-2'
        ? canvas('canvas-2', 'Research', 'Second Canvas')
        : canvas('canvas-1', 'Planning', 'Initial text')
    ))
    let resolveFirstSave!: (operation: Record<string, unknown>) => void
    mockApi.appendCanvasOp.mockImplementationOnce(() => new Promise((resolve) => {
      resolveFirstSave = resolve
    }))
    window.confirm = vi.fn(() => true)
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.room-item') !== null, 'room list')
    mounted.container.querySelector<HTMLButtonElement>('.canvas-toggle')!.click()
    await waitFor(() => mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value === 'Initial text', 'first Canvas')

    input('[aria-label="Canvas 正文"]', 'Pending old-room save', mounted.container)
    submit('.canvas-edit-form', mounted.container)
    await waitFor(() => mockApi.appendCanvasOp.mock.calls.length === 1, 'pending first Canvas save')
    const second = [...mounted.container.querySelectorAll<HTMLButtonElement>('.canvas-list-item')]
      .find((button) => button.textContent?.includes('Research'))
    expect(second).toBeDefined()
    second!.click()
    await waitFor(() => mounted!.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value === 'Second Canvas', 'second Canvas')
    expect(mounted.container.querySelector<HTMLButtonElement>('.canvas-edit-form button')?.disabled)
      .toBe(false)

    input('[aria-label="Canvas 正文"]', 'Second Canvas saved', mounted.container)
    submit('.canvas-edit-form', mounted.container)
    await waitFor(() => mockApi.appendCanvasOp.mock.calls.length === 2, 'second Canvas save')
    await waitFor(() => mounted!.container.querySelector('.canvas-save-status')?.textContent?.includes('已保存') === true, 'second save completion')
    resolveFirstSave({
      id: 'old-op',
      canvas_id: 'canvas-1',
      seq: 1,
      author_id: participant.id,
      op: { type: 'set_text', text: 'Pending old-room save' },
    })
    await flushPromises()
    expect(mounted.container.querySelector<HTMLTextAreaElement>('[aria-label="Canvas 正文"]')?.value)
      .toBe('Second Canvas saved')
    expect(mounted.container.querySelector('.canvas-save-status')?.textContent).toContain('已保存')
  })

  it('clears displayed private history when an authoritative room refresh loses workspace access', async () => {
    mockApi.listMessages.mockResolvedValue([message('private-id', roomA.id, 'Private refresh fixture')])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Private refresh fixture') === true, 'private history')
    mockApi.listRooms.mockRejectedValue(new ApiError(403, null, 'workspace access revoked'))
    const refresh = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find((value) => value.textContent?.trim() === '刷新房间')!
    refresh.click()
    await waitFor(() => mounted!.container.querySelector('.conversation-header') === null, 'lost-access cache cleanup')
    expect(mounted.container.textContent).not.toContain('Private refresh fixture')
    expect(mounted.container.textContent).toContain('workspace access revoked')
  })

  it('keeps one socket and force-clears a revoked tenant while mobile navigation is closed', async () => {
    vi.useFakeTimers()
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    mockApi.listWorkspaces.mockResolvedValue([{ id: 'tenant-a', name: 'Team', slug: 'team' }])
    mockApi.listRooms.mockResolvedValue([{ ...roomA, workspace_id: 'tenant-a' }])
    mockApi.listCanvases.mockResolvedValue([])
    mockApi.listMessages.mockResolvedValue([message('private-mobile', roomA.id, 'Mobile private history')])
    window.confirm = vi.fn(() => false)
    mounted = mountChat(); await flushPromises()
    await waitFor(() => mounted!.container.textContent?.includes('Mobile private history') === true, 'mobile tenant loaded')
    input('.composer textarea', 'Private mobile draft', mounted.container)
    const navigation = mounted.container.querySelector<HTMLElement>('[data-navigation-panel]')!
    const trigger = mounted.container.querySelector<HTMLButtonElement>('.mobile-navigation-trigger')!
    expect(navigation.hidden).toBe(true)
    for (let i = 0; i < 3; i++) {
      trigger.click(); await vi.advanceTimersByTimeAsync(40)
      navigation.querySelector<HTMLButtonElement>('[data-navigation-close]')!.click(); await vi.advanceTimersByTimeAsync(40)
    }
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(mounted.container.querySelector<HTMLTextAreaElement>('.composer textarea')?.value).toBe('Private mobile draft')
    mockApi.listWorkspaces.mockResolvedValue([]); mockApi.listRooms.mockResolvedValue([])
    await vi.advanceTimersByTimeAsync(15_000); await flushPromises()
    expect(navigation.hidden).toBe(true); expect(mounted.container.textContent).not.toContain('Mobile private history')
    expect(mounted.container.querySelector('.composer textarea')).toBeNull(); expect(window.confirm).not.toHaveBeenCalled()
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it.each([true, false])('shows creation validation/denial inside the mobile drawer (invalid UTF-8: %s)', async (invalid) => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    mockApi.listWorkspaces.mockResolvedValue([{ id: 'tenant-a', name: 'Team', slug: 'team' }])
    mockApi.listRooms.mockResolvedValue([{ ...roomA, workspace_id: 'tenant-a' }])
    mockApi.listCanvases.mockResolvedValue([])
    mockApi.createRoom.mockRejectedValue(new ApiError(403, null, 'room creation requires manager'))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.conversation-header') !== null, 'mobile room ready')
    mounted.container.querySelector<HTMLButtonElement>('.mobile-navigation-trigger')!.click()
    mounted.container.querySelector<HTMLButtonElement>('[aria-label="新建房间"]')!.click()
    input('.new-room-form input', invalid ? '界'.repeat(43) : 'New room', mounted.container)
    submit('.new-room-form', mounted.container); await flushPromises()
    const navigation = mounted.container.querySelector<HTMLElement>('[data-navigation-panel]')!
    expect(navigation.hidden).toBe(false)
    expect(navigation.querySelector('[role="alert"]')?.textContent).toContain(invalid ? '128 UTF-8' : 'requires manager')
    expect(navigation.querySelector('input')?.value).toBe(invalid ? '界'.repeat(43) : 'New room')
    expect(mockApi.createRoom).toHaveBeenCalledTimes(invalid ? 0 : 1)
  })

  it('cancels a late locate after the volatile cache owner is discarded', async () => {
    const original = message('cache-locate', roomA.id, 'Cache owner source')
    mockApi.listRooms.mockResolvedValue([roomA, roomB])
    mockApi.listMessages.mockImplementation(async (roomId: string) => roomId === roomA.id
      ? [original] : [message('cache-b', roomB.id, 'Room B cached body')])
    mockApi.searchRoom.mockResolvedValue({ results: [{ score: 1, message: original }] })
    const pending = deferred<ReturnType<typeof message>>()
    mockApi.getMessage.mockReturnValue(pending.promise)
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    const scroll = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    try {
      mounted = mountChat()
      await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
      const socket = FakeWebSocket.instances[0]; socket.open()
      const roomItems = (): HTMLButtonElement[] => [...mounted!.container.querySelectorAll<HTMLButtonElement>('.room-item')]
      roomItems().find((item) => item.textContent?.includes('Room B'))!.click()
      await waitFor(() => mounted!.container.textContent?.includes('Room B cached body') === true, 'room B cached')
      roomItems().find((item) => item.textContent?.includes('Room A'))!.click()
      await waitFor(() => mounted!.container.textContent?.includes('Cache owner source') === true, 'room A source')
      const click = (label: string): void => {
        const button = [...document.querySelectorAll<HTMLButtonElement>('button')]
          .find((value) => value.textContent?.trim() === label)
        if (!button) throw new Error(label); button.click()
      }
      click('搜索与 AI')
      input('[aria-label="搜索当前房间"]', 'source')
      click('搜索当前房间')
      await flushPromises()
      click('定位原消息')
      await waitFor(() => mockApi.getMessage.mock.calls.length === 1, 'in-flight locate read')
      mockApi.listRooms.mockResolvedValue([roomA])
      click('刷新房间')
      await waitFor(
        () => mounted!.container.querySelector('.delivery-cache-banner')?.getAttribute('data-cache-state') === 'lost',
        'discarded cache owner',
      )
      pending.resolve(original)
      await flushPromises()
      expect(mounted.container.querySelector('.located-message')).toBeNull()
      expect(scroll).not.toHaveBeenCalled()
    } finally {
      if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previous)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it.each(['available', 'empty', 'failed'])('welcome navigation focuses an available desktop control (workspace list: %s)', async (state) => {
    mockApi.listRooms.mockResolvedValue([])
    if (state === 'available') mockApi.listWorkspaces.mockResolvedValue([{ id: 'tenant-a', name: 'Team', slug: 'team' }])
    if (state === 'failed') mockApi.listWorkspaces.mockRejectedValue(new Error('workspace read failed'))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.conversation-welcome h1') !== null, 'empty-team welcome')
    const select = mounted.container.querySelector<HTMLSelectElement>('[aria-label="切换工作区"]')!
    expect(select.disabled).toBe(state !== 'available')
    const listReads = mockApi.listRooms.mock.calls.length
    mounted.container.querySelector<HTMLButtonElement>('.welcome-actions button')!.click()
    expect(document.activeElement).toBe(state === 'available' ? select : mounted.container.querySelector('[data-workspace-management]'))
    expect(mockApi.listRooms).toHaveBeenCalledTimes(listReads)
    expect(FakeWebSocket.instances).toHaveLength(1)
  })

  it.each([true, false])('welcome does not mistake first-room creation failure for a room-list failure (invalid UTF-8: %s)', async (invalid) => {
    mockApi.listWorkspaces.mockResolvedValue([{ id: 'tenant-a', name: 'Team', slug: 'team' }])
    mockApi.listRooms.mockResolvedValue([])
    mockApi.createRoom.mockRejectedValue(new ApiError(403, null, 'room creation requires manager'))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.conversation-welcome h1') !== null, 'empty-team welcome')
    mounted.container.querySelector<HTMLButtonElement>('[aria-label="新建房间"]')!.click()
    input('.new-room-form input', invalid ? '界'.repeat(43) : 'New room', mounted.container)
    submit('.new-room-form', mounted.container); await flushPromises()
    expect(mounted.container.querySelector('.new-room-form [role="alert"]')?.textContent).toContain(invalid ? '128 UTF-8' : 'requires manager')
    expect(mounted.container.querySelector('.inline-alert')?.textContent).toContain(invalid ? '128 UTF-8' : 'requires manager')
    expect(mounted.container.querySelector('.conversation-welcome h1')?.textContent).toBe('欢迎来到 Aero IM')
    expect(mounted.container.querySelector('.welcome-actions button')?.textContent).toBe('浏览工作区与房间')
    expect(mockApi.createRoom).toHaveBeenCalledTimes(invalid ? 0 : 1)
  })

  it('welcome retries an actual room-list failure without presenting an empty result while the retry is pending', async () => {
    mockApi.listRooms.mockRejectedValue(new Error('rooms temporarily unavailable'))
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelector('.conversation-welcome h1')?.textContent === '暂时无法加载会话', 'room-list failure')
    expect(mounted.container.querySelector('.inline-alert')?.textContent).toContain('rooms temporarily unavailable')
    const pending = deferred<typeof roomA[]>()
    mockApi.listRooms.mockReturnValue(pending.promise)
    mounted.container.querySelector<HTMLButtonElement>('.welcome-actions button')!.click()
    expect(mockApi.listRooms).toHaveBeenCalledTimes(2)
    expect(mounted.container.querySelector('.conversation-welcome')?.getAttribute('aria-busy')).toBe('true')
    expect(mounted.container.querySelector('.conversation-welcome h1')).toBeNull()
    pending.resolve([]); await flushPromises()
    expect(mounted.container.querySelector('.conversation-welcome h1')?.textContent).toBe('欢迎来到 Aero IM')
    expect(mounted.container.querySelector('.welcome-actions button')?.textContent).toBe('浏览工作区与房间')
    expect(mounted.container.querySelector('.inline-alert')).toBeNull()
  })

  it('drops a removed room and its history when the refreshed accessible list is empty', async () => {
    mockApi.listMessages.mockResolvedValue([message('private-id', roomA.id, 'Removed room fixture')])
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('Removed room fixture') === true, 'private room')
    mockApi.listRooms.mockResolvedValue([])
    const refresh = [...mounted.container.querySelectorAll<HTMLButtonElement>('button')].find((value) => value.textContent?.trim() === '刷新房间')!
    refresh.click()
    await waitFor(() => mounted!.container.querySelector('.conversation-header') === null, 'removed-room cleanup')
    expect(mounted.container.textContent).not.toContain('Removed room fixture')
  })
})
