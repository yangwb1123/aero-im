// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  announcer, clickButton, deferred, FakeWebSocket, flushPromises, installStorage,
  installWebSocket, message, mountChat, setInput, waitFor,
} from './harness'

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
  notificationCount: vi.fn(),
  listNotifications: vi.fn(),
  readNotifications: vi.fn(),
  listRoomMembers: vi.fn(),
  listTasks: vi.fn(),
  listPolls: vi.fn(),
}))

const SESSION_PARTICIPANT = '00000000000000000000000001'

vi.mock('../../src/api', async () => ({
  ...(await vi.importActual<typeof import('../../src/api')>('../../src/api')),
  api: mockApi,
  messageText: (value: { blocks?: Array<{ type?: string; content?: string }> }) => (
    (value.blocks ?? []).filter((block) => block.type === 'text' || !block.type)
      .map((block) => block.content ?? '').join('')
  ),
  sessionStorage: {
    get token() { return 'test-access-token' },
    get refresh() { return null },
    get participantId() { return SESSION_PARTICIPANT },
    set() {},
    clear() {},
  },
}))

vi.mock('../../src/core/api/http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/api/http')>()
  return { ...actual, request: async (method: string, path: string, options?: import('../../src/core/api/http').RequestOptions) => {
    const url = new URL(path, 'http://127.0.0.1')
    const match = /^\/api\/rooms\/([^/]+)\/(tasks|polls)\/page$/.exec(url.pathname)
    if (!match || method !== 'GET') return actual.request(method, path, options)
    const room = decodeURIComponent(match[1])
    const read = match[2] === 'tasks' ? mockApi.listTasks : mockApi.listPolls
    return { room_id: room, items: await read(room), next_cursor: null }
  } }
})

const room = { id: 'room-a', name: 'Room A', kind: 'group' }
const baseMessage = message('00000000000000000000000099', room.id, 'Current message')

describe('actual ChatShell locate entrances keep cancellation and successor intent', () => {
  let restoreWebSocket: () => void
  let restoreStorage: () => void
  let mounted: { container: HTMLElement; unmount: () => void } | undefined
  let scrollCalls: string[]
  let previousScrollIntoView: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    restoreWebSocket = installWebSocket()
    restoreStorage = installStorage()
    window.confirm = vi.fn(() => true)
    mockApi.listWorkspaces.mockResolvedValue([])
    mockApi.unreadSummary.mockResolvedValue({ rooms: [] })
    mockApi.listRooms.mockResolvedValue([room])
    mockApi.listMessages.mockResolvedValue([baseMessage])
    mockApi.listSessions.mockResolvedValue([])
    mockApi.listCanvases.mockResolvedValue([])
    mockApi.listCanvasOps.mockResolvedValue({ canvas_id: '', since: 0, ops: [] })
    mockApi.refresh.mockRejectedValue(new Error('not used'))
    mockApi.notificationCount.mockResolvedValue({ unread: 0 })
    mockApi.listNotifications.mockResolvedValue([])
    mockApi.listRoomMembers.mockResolvedValue({ room_id: room.id, members: [], next_after: null })
    mockApi.listTasks.mockResolvedValue([])
    mockApi.listPolls.mockResolvedValue([])
    mockApi.reactionsBatch.mockResolvedValue({})
    scrollCalls = []
    previousScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: HTMLElement) {
        scrollCalls.push(this.dataset.messageId ?? '')
      },
    })
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    if (previousScrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previousScrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    restoreWebSocket()
    restoreStorage()
    vi.restoreAllMocks()
  })

  async function mountReady(): Promise<void> {
    mounted = mountChat()
    await waitFor(() => !!mounted!.container.querySelector('.conversation-header'), 'chat shell')
    await waitFor(() => mounted!.container.textContent?.includes('Current message') === true, 'head history')
    FakeWebSocket.instances[0].open()
    await flushPromises()
  }

  async function search(needle: string, hit: ReturnType<typeof message>): Promise<void> {
    mockApi.searchRoom.mockResolvedValue({ results: [{ score: 1, message: hit }] })
    clickButton('搜索与 AI')
    await waitFor(() => !!document.querySelector('.research-dialog'), 'research dialog')
    setInput('[aria-label="搜索当前房间"]', needle)
    clickButton('搜索当前房间', document.querySelector('.research-dialog')!)
    await waitFor(() => !!document.querySelector('.research-dialog .research-results button'), 'search result')
  }

  function closeDialog(selector: string): void {
    clickButton('关闭', document.querySelector(selector)!)
  }

  it('does not merge, mark or scroll after the originating research dialog was closed', async () => {
    const late = message('000000000000000000000000A1', room.id, 'LATE-A-BODY')
    const pending = deferred<ReturnType<typeof message>>()
    mockApi.getMessage.mockReturnValue(pending.promise)
    await mountReady()
    await search('needle-a', late)
    clickButton('定位原消息', document.querySelector('.research-dialog')!)
    await waitFor(() => mockApi.getMessage.mock.calls.length === 1, 'in-flight locate read')
    closeDialog('.research-dialog')
    await waitFor(() => document.querySelector('.research-dialog') === null, 'research dialog unmounted')
    const elsewhere = mounted!.container.querySelector<HTMLButtonElement>('.message-history-controls button')!
    elsewhere.focus()

    pending.resolve(late)
    await flushPromises()

    expect(mounted.container.querySelector('[data-message-id="000000000000000000000000A1"]')).toBeNull()
    expect(mounted.container.querySelector('.located-message')).toBeNull()
    expect(scrollCalls).not.toContain(late.id)
    expect(document.activeElement).toBe(elsewhere)
    expect(announcer(mounted.container)).toBe('')
  })

  it('does not let a late research read overwrite a collaboration successor target', async () => {
    const late = message('000000000000000000000000A2', room.id, 'LATE-A2-BODY')
    const successor = message('000000000000000000000000A3', room.id, 'SUCCESSOR-A3-BODY')
    const pending = deferred<ReturnType<typeof message>>()
    mockApi.getMessage.mockImplementation((id: string) => id === late.id ? pending.promise : Promise.resolve(successor))
    mockApi.listTasks.mockResolvedValue([{
      id: '000000000000000000000000B1', room_id: room.id, creator_id: SESSION_PARTICIPANT,
      title: 'Locate the successor', status: 'open', source_message_id: successor.id,
      created_at: '2026-05-01T12:00:00Z', updated_at: '2026-05-01T12:00:00Z',
    }])
    await mountReady()
    await search('needle-a2', late)
    clickButton('定位原消息', document.querySelector('.research-dialog')!)
    await waitFor(() => mockApi.getMessage.mock.calls.length === 1, 'in-flight research locate')
    closeDialog('.research-dialog')
    await waitFor(() => document.querySelector('.research-dialog') === null, 'research dialog unmounted')

    clickButton('任务与投票')
    await waitFor(() => !!document.querySelector('.collaboration-dialog'), 'collaboration dialog')
    await waitFor(() => [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === '定位任务来源'),
      'collaboration locate action')
    clickButton('定位任务来源')
    await waitFor(() => !!mounted!.container.querySelector(`.located-message[data-message-id="${successor.id}"]`),
      'successor located')
    const successorRow = mounted.container.querySelector<HTMLElement>(`[data-message-id="${successor.id}"]`)!
    expect(successorRow.getAttribute('aria-current')).toBe('true')

    pending.resolve(late)
    await flushPromises()

    expect(mounted.container.querySelector(`[data-message-id="${late.id}"]`)).toBeNull()
    expect(mounted.container.querySelector('.located-message')?.getAttribute('data-message-id')).toBe(successor.id)
    expect(successorRow.getAttribute('aria-current')).toBe('true')
    expect(scrollCalls).not.toContain(late.id)
  })

  it('does not let a late collaboration read overwrite a research successor target', async () => {
    const late = message('000000000000000000000000A4', room.id, 'LATE-A4-BODY')
    const successor = message('000000000000000000000000A5', room.id, 'SUCCESSOR-A5-BODY')
    const pending = deferred<ReturnType<typeof message>>()
    mockApi.getMessage.mockImplementation((id: string) => id === late.id ? pending.promise : Promise.resolve(successor))
    mockApi.listTasks.mockResolvedValue([{
      id: '000000000000000000000000B2', room_id: room.id, creator_id: SESSION_PARTICIPANT,
      title: 'Old collaboration target', status: 'open', source_message_id: late.id,
      created_at: '2026-05-01T12:00:00Z', updated_at: '2026-05-01T12:00:00Z',
    }])
    await mountReady()

    clickButton('任务与投票')
    await waitFor(() => !!document.querySelector('.collaboration-dialog'), 'collaboration dialog')
    await waitFor(() => [...document.querySelectorAll('button')].some((button) => button.textContent?.trim() === '定位任务来源'),
      'collaboration locate action')
    clickButton('定位任务来源')
    await waitFor(() => mockApi.getMessage.mock.calls.length === 1, 'in-flight collaboration locate')
    closeDialog('.collaboration-dialog')
    await waitFor(() => document.querySelector('.collaboration-dialog') === null, 'collaboration dialog unmounted')

    await search('needle-a5', successor)
    clickButton('定位原消息', document.querySelector('.research-dialog')!)
    await waitFor(() => !!mounted!.container.querySelector(`.located-message[data-message-id="${successor.id}"]`),
      'research successor located')
    const successorRow = mounted.container.querySelector<HTMLElement>(`[data-message-id="${successor.id}"]`)!

    pending.resolve(late)
    await flushPromises()

    expect(mounted.container.querySelector(`[data-message-id="${late.id}"]`)).toBeNull()
    expect(mounted.container.querySelector('.located-message')?.getAttribute('data-message-id')).toBe(successor.id)
    expect(successorRow.getAttribute('aria-current')).toBe('true')
    expect(scrollCalls).not.toContain(late.id)
  })
})
