// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  announcer, clickButton, deferred, FakeWebSocket, flushPromises, installStorage,
  installWebSocket, message, mountChat, waitFor,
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

const room = { id: 'room-a', name: 'Room A', kind: 'group' }
const roomB = { id: 'room-b', name: 'Room B', kind: 'group' }

describe('timeline live arrivals stay separate from REST history merges', () => {
  let restoreWebSocket: () => void
  let restoreStorage: () => void
  let mounted: { container: HTMLElement; unmount: () => void } | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    restoreWebSocket = installWebSocket()
    restoreStorage = installStorage()
    window.confirm = vi.fn(() => true)
    mockApi.listWorkspaces.mockResolvedValue([])
    mockApi.unreadSummary.mockResolvedValue({ rooms: [] })
    mockApi.listRooms.mockResolvedValue([room])
    mockApi.listMessages.mockResolvedValue([])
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
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    restoreWebSocket()
    restoreStorage()
    vi.restoreAllMocks()
  })

  async function mountReady(): Promise<void> {
    mounted = mountChat()
    await waitFor(() => mounted!.container.textContent?.includes('暂无消息') === true, 'empty history')
    FakeWebSocket.instances[0].open()
    await flushPromises()
  }

  function startRefresh(): { pending: ReturnType<typeof deferred<Awaited<ReturnType<typeof mockApi.listMessages>>>> } {
    const pending = deferred<Awaited<ReturnType<typeof mockApi.listMessages>>>()
    mockApi.listMessages.mockImplementationOnce(() => pending.promise)
    const button = [...mounted!.container.querySelectorAll<HTMLButtonElement>('.message-history-controls button')]
      .find((element) => element.textContent?.trim() === '刷新当前消息')
    if (!button) throw new Error('Missing refresh button')
    button.focus()
    button.click()
    return { pending }
  }

  it('announces a real WS message that lands while a refresh is pending, exactly once', async () => {
    await mountReady()
    const calls = mockApi.listMessages.mock.calls.length
    const { pending } = startRefresh()
    await waitFor(() => mockApi.listMessages.mock.calls.length === calls + 1, 'pending refresh read')
    await waitFor(() => mounted!.container.querySelector('[data-history-status]')?.textContent === '正在刷新当前消息…',
      'refresh pending status')

    const live = message('000000000000000000000000C1', room.id, 'LIVE-DURING-REFRESH')
    const socket = FakeWebSocket.instances[0]
    socket.message({ type: 'message', message: live })
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 1, 'live row during refresh')
    await waitFor(() => announcer(mounted!.container).includes('新到达 1 条消息'), 'first live announcement')
    expect(announcer(mounted!.container)).not.toContain('LIVE-DURING-REFRESH')

    const history = message('000000000000000000000000C0', room.id, 'REST-ONLY-HISTORY')
    pending.resolve([history, live])
    await waitFor(() => mounted!.container.querySelector('[data-history-status]')?.textContent === '当前消息已刷新。',
      'refresh completion')
    expect(announcer(mounted.container)).toContain('新到达 1 条消息')
    expect(announcer(mounted.container)).not.toContain('REST-ONLY-HISTORY')
    expect(announcer(mounted.container)).not.toContain('LIVE-DURING-REFRESH')

    // The same WS id may be redelivered/replayed; it is still one arrival.
    socket.message({ type: 'message', message: live })
    await flushPromises()
    expect(announcer(mounted.container)).toContain('新到达 1 条消息')
    expect(mounted.container.querySelectorAll('.message-row').length).toBe(2)
  })

  it('keeps the live announcement after the pending refresh fails', async () => {
    await mountReady()
    const calls = mockApi.listMessages.mock.calls.length
    const { pending } = startRefresh()
    await waitFor(() => mockApi.listMessages.mock.calls.length === calls + 1, 'pending refresh read')
    const socket = FakeWebSocket.instances[0]
    socket.message({ type: 'message', message: message('000000000000000000000000C2', room.id, 'LIVE-BEFORE-FAILURE') })
    await waitFor(() => announcer(mounted!.container).includes('新到达 1 条消息'), 'live announcement before failure')

    pending.reject(new Error('refresh lost'))
    await waitFor(() => !!mounted!.container.querySelector('[role=alert]'), 'refresh failure alert')
    expect(mounted.container.querySelector('[role=alert]')?.textContent).toContain('refresh lost')
    expect(announcer(mounted.container)).toContain('新到达 1 条消息')
    expect(announcer(mounted.container)).not.toContain('LIVE-BEFORE-FAILURE')
    expect(mounted.container.querySelector('#message-log')?.getAttribute('aria-live')).toBe('off')
  })

  it('does not announce a WS replay that is already part of the initial history snapshot', async () => {
    const initial = deferred<Awaited<ReturnType<typeof mockApi.listMessages>>>()
    mockApi.listMessages.mockImplementationOnce(() => initial.promise)
    mounted = mountChat()
    await waitFor(() => !!mounted!.container.querySelector('.conversation-header'), 'initial chat shell')
    const socket = FakeWebSocket.instances[0]
    socket.open()
    const replay = message('000000000000000000000000C6', room.id, 'INITIAL-SNAPSHOT-ROW')
    socket.message({ type: 'message', message: replay })
    await flushPromises()
    expect(announcer(mounted.container)).toBe('')
    initial.resolve([replay])
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 1, 'initial snapshot row')
    await flushPromises()
    expect(announcer(mounted.container)).toBe('')
  })

  it('does not re-announce a previous room live arrival after switching away and back', async () => {
    mockApi.listRooms.mockResolvedValue([room, roomB])
    mounted = mountChat()
    await waitFor(() => mounted!.container.querySelectorAll('.room-item').length === 2, 'both rooms')
    await waitFor(() => mounted!.container.textContent?.includes('暂无消息') === true, 'empty room A')
    const socket = FakeWebSocket.instances[0]
    socket.open(['room-a', 'room-b'])
    socket.message({ type: 'message', message: message('000000000000000000000000C5', room.id, 'ROOM-A-ONLY') })
    await waitFor(() => announcer(mounted!.container).includes('新到达 1 条消息'), 'room A live announcement')

    const roomItems = (): HTMLButtonElement[] => [...mounted!.container.querySelectorAll<HTMLButtonElement>('.room-item')]
    roomItems().find((item) => item.textContent?.includes('Room B'))!.click()
    await waitFor(() => mounted!.container.querySelector('.conversation-header h1')?.textContent?.includes('Room B') === true,
      'room B selected')
    expect(announcer(mounted.container)).toBe('')
    roomItems().find((item) => item.textContent?.includes('Room A'))!.click()
    await waitFor(() => mounted!.container.querySelector('.conversation-header h1')?.textContent?.includes('Room A') === true,
      'room A reselected')
    await flushPromises()
    expect(announcer(mounted.container)).toBe('')
    expect(mounted.container.querySelectorAll('.message-row').length).toBe(1)
  })

  it('does not announce messages that only arrive through REST history merges', async () => {
    await mountReady()
    const calls = mockApi.listMessages.mock.calls.length
    const pending = deferred<Awaited<ReturnType<typeof mockApi.listMessages>>>()
    mockApi.listMessages.mockImplementationOnce(() => pending.promise)
    clickButton('刷新当前消息', mounted.container)
    await waitFor(() => mockApi.listMessages.mock.calls.length === calls + 1, 'pending refresh read')
    pending.resolve([
      message('000000000000000000000000C3', room.id, 'HISTORY-ONLY-1'),
      message('000000000000000000000000C4', room.id, 'HISTORY-ONLY-2'),
    ])
    await waitFor(() => mounted!.container.querySelectorAll('.message-row').length === 2, 'history rows')
    expect(announcer(mounted.container)).toBe('')
  })
})
