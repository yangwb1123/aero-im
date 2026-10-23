// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { createUnread } from '../src/features/messaging/createUnread'
import type { Message } from '../src/api'
const api = vi.hoisted(() => ({ unreadSummary: vi.fn(), markRead: vi.fn(), markUnread: vi.fn(), roomAccess: vi.fn() }))
vi.mock('../src/api', () => ({ api }))
const cleanups: Array<() => void> = []
let previousConfirm: typeof window.confirm
async function flush() { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
function mount() {
  const callbacks = new Map<string, () => void>()
  const off = vi.fn()
  const onAccessLost = vi.fn()
  let unread!: ReturnType<typeof createUnread>
  let setRoom!: (id: string) => void
  let setMessages!: (value: Message[]) => void
  let setOwner!: (id: string) => void
  let setWorkspace!: (id: string) => void
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => {
    const [room, roomSetter] = createSignal('room-a')
    const [owner, ownerSetter] = createSignal('me')
    const [workspace, workspaceSetter] = createSignal('ws-a')
    const [epoch, epochSetter] = createSignal(0)
    const [messages, setter] = createSignal<Message[]>([])
    // Every real ChatShell room activation advances its open generation.
    setRoom = (id) => { epochSetter((value) => value + 1); roomSetter(id) }
    setMessages = setter; setOwner = ownerSetter; setWorkspace = workspaceSetter
    unread = createUnread({ participantId: 'me', owner, workspaceId: workspace, roomEpoch: epoch,
      currentRoomId: room, messages, onAccessLost,
      subscribe: (event, callback) => { callbacks.set(event, callback); return off } })
    return <span>{unread.notice()}</span>
  }, container)
  cleanups.push(() => { dispose(); container.remove() })
  return { unread, setRoom, setMessages, setOwner, setWorkspace, callbacks, off, onAccessLost }
}
const row = (id: string): Message => ({ id, room_id: 'room-a', sender_id: 'person', blocks: [] })
const ulid = (suffix: string): string => suffix.padStart(26, '0')
const first = ulid('1')
const second = ulid('2')
const third = ulid('3')
const unreadReceipt = (last: string | null, room = 'room-a') => ({ ok: true, room_id: room, last_read_message_id: last })
beforeEach(() => {
  vi.resetAllMocks()
  previousConfirm = window.confirm
  window.confirm = vi.fn(() => true)
  api.unreadSummary.mockResolvedValue({ rooms: [{ room_id: 'room-a', unread_count: 3 }] })
  api.markUnread.mockResolvedValue(unreadReceipt(first))
  api.roomAccess.mockResolvedValue({ count: 0 })
})
afterEach(() => { window.confirm = previousConfirm; for (const dispose of cleanups.splice(0)) dispose(); vi.useRealTimers() })

describe('business read state', () => {
  it('loads authoritative counts and never marks messages read merely by receiving them', async () => {
    const view = mount()
    await flush()
    expect(view.unread.counts().get('room-a')).toBe(3)
    view.setMessages([row('message-1')])
    expect(api.markRead).not.toHaveBeenCalled()
  })
  it('marks through the latest server message, not an optimistic delivery ID', async () => {
    api.markRead.mockResolvedValue({ room_id: 'room-a', participant_id: 'me', last_read_message_id: 'message-2' })
    const view = mount()
    await flush()
    view.setMessages([row('message-1'), row('message-2'), { ...row('pending:zzz'), delivery_status: 'waiting' }])
    await view.unread.markRead()
    expect(api.markRead).toHaveBeenCalledWith('room-a', 'message-2')
    expect(view.unread.notice()).toContain('已读标记已更新')
    view.setRoom('room-b')
    expect(view.unread.notice()).toBe('')
  })
  it('rejects a foreign receipt and leaves failures retryable', async () => {
    api.markRead.mockResolvedValue({ room_id: 'wrong-room', participant_id: 'me', last_read_message_id: 'message-1' })
    const view = mount()
    await flush()
    view.setMessages([row('message-1')])
    await view.unread.markRead()
    expect(view.unread.notice()).toContain('响应无效')
    expect(view.unread.reading()).toBe(false)
  })
  it('coalesces duplicate events and cancels timers/subscriptions on disposal', async () => {
    vi.useFakeTimers()
    const view = mount()
    await flush()
    view.callbacks.get('message')!(); view.callbacks.get('message')!(); view.callbacks.get('read')!()
    await vi.advanceTimersByTimeAsync(500)
    expect(api.unreadSummary).toHaveBeenCalledTimes(2)
    cleanups.pop()!()
    expect(view.off).toHaveBeenCalledTimes(5)
    await vi.advanceTimersByTimeAsync(60000)
    expect(api.unreadSummary).toHaveBeenCalledTimes(2)
  })
})

describe('explicit mark unread from a real message', () => {
  it('requires confirmation, submits the natural message id, and refreshes the server projection', async () => {
    api.unreadSummary.mockReset()
      .mockResolvedValueOnce({ rooms: [{ room_id: 'room-a', unread_count: 3 }] })
      .mockResolvedValueOnce({ rooms: [{ room_id: 'room-a', unread_count: 2 }] })
    const view = mount()
    await flush()
    view.setMessages([row(first), row(second)])
    const confirm = window.confirm as unknown as ReturnType<typeof vi.fn>
    confirm.mockReturnValueOnce(false)
    await view.unread.markUnread(row(second))
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(String(confirm.mock.calls[0][0])).toContain(second)
    expect(api.markUnread).not.toHaveBeenCalled()
    await view.unread.markUnread(row(second))
    expect(api.markUnread).toHaveBeenCalledWith(second)
    expect(api.unreadSummary).toHaveBeenCalledTimes(2)
    expect(view.unread.counts().get('room-a')).toBe(2)
    expect(view.unread.actionNotice()?.roomId).toBe('room-a')
    expect(view.unread.actionNotice()?.text).toContain('已从该消息起标记未读')
  })

  it('refuses pending, terminal, foreign-room, and non-natural targets without asking for confirmation', async () => {
    const view = mount()
    await flush()
    const targets: Message[] = [
      { ...row(first), delivery_status: 'waiting' },
      { ...row(second), deleted_at: '2026-05-01T00:00:00Z' },
      { ...row(third), recalled_at: '2026-05-01T00:00:00Z' },
      { ...row(ulid('4')), room_id: 'room-b' },
      row('pending:abc'),
      row('message-1'),
    ]
    view.setMessages(targets)
    for (const target of targets) await view.unread.markUnread(target)
    expect(window.confirm).not.toHaveBeenCalled()
    expect(api.markUnread).not.toHaveBeenCalled()
  })

  it('accepts a null predecessor for the first message and takes the new count from the server', async () => {
    api.markUnread.mockResolvedValue(unreadReceipt(null))
    api.unreadSummary.mockReset()
      .mockResolvedValueOnce({ rooms: [{ room_id: 'room-a', unread_count: 0 }] })
      .mockResolvedValueOnce({ rooms: [{ room_id: 'room-a', unread_count: 4 }] })
    const view = mount()
    await flush()
    view.setMessages([row(first)])
    await view.unread.markUnread(row(first))
    expect(api.markUnread).toHaveBeenCalledWith(first)
    expect(view.unread.counts().get('room-a')).toBe(4)
    expect(view.unread.actionNotice()?.text).toContain('首条')
  })

  it('keeps one fixed original target for an unknown result and only retries after a warning confirmation', async () => {
    api.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 0 }))
      .mockResolvedValueOnce(unreadReceipt(first))
    const view = mount()
    await flush()
    view.setMessages([row(first), row(second), row(third)])
    await view.unread.markUnread(row(second))
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(view.unread.unknownTarget()).toMatchObject({ roomId: 'room-a', messageId: second })
    expect(view.unread.actionNotice()).toBeUndefined()
    await flush()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    await view.unread.markUnread(row(third))
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(view.unread.unknownTarget()?.messageId).toBe(second)
    expect(view.unread.actionNotice()?.text).toContain('未确认')
    const confirm = window.confirm as unknown as ReturnType<typeof vi.fn>
    confirm.mockReturnValueOnce(false)
    await view.unread.retryMarkUnread()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(String(confirm.mock.calls.at(-1)?.[0])).toContain('覆盖之后的阅读进度')
    await view.unread.retryMarkUnread()
    expect(api.markUnread).toHaveBeenCalledTimes(2)
    expect(api.markUnread.mock.calls[1]).toEqual([second])
    expect(view.unread.unknownTarget()).toBeUndefined()
    expect(view.unread.actionNotice()?.text).toContain('已从该消息起标记未读')
  })

  it('treats a malformed success payload as an unknown result rather than a committed receipt', async () => {
    api.markUnread.mockResolvedValueOnce(unreadReceipt(third))
    const view = mount()
    await flush()
    view.setMessages([row(first), row(second), row(third)])
    await view.unread.markUnread(row(second))
    expect(view.unread.unknownTarget()).toMatchObject({ roomId: 'room-a', messageId: second })
    expect(view.unread.actionNotice()).toBeUndefined()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
  })

  it('bounds summary reads to one running plus one queued cycle', async () => {
    let resolveFirst!: (value: unknown) => void
    api.unreadSummary.mockReset().mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
    const view = mount()
    await flush()
    api.unreadSummary.mockResolvedValue({ rooms: [{ room_id: 'room-a', unread_count: 1 }] })
    const readers = [view.unread.refresh(), view.unread.refresh(), view.unread.refresh(), view.unread.refresh()]
    await flush()
    expect(api.unreadSummary).toHaveBeenCalledTimes(1)
    resolveFirst({ rooms: [{ room_id: 'room-a', unread_count: 0 }] })
    await Promise.all(readers)
    expect(api.unreadSummary).toHaveBeenCalledTimes(2)
    expect(view.unread.counts().get('room-a')).toBe(1)
  })

  it('never lets a pre-write summary response overwrite the post-write projection', async () => {
    let resolveStale!: (value: unknown) => void
    api.unreadSummary.mockReset().mockImplementationOnce(() => new Promise((resolve) => { resolveStale = resolve }))
    const view = mount()
    await flush()
    api.unreadSummary.mockResolvedValueOnce({ rooms: [{ room_id: 'room-a', unread_count: 5 }] })
    view.setMessages([row(first), row(second)])
    const writing = view.unread.markUnread(row(second))
    await flush()
    // Reads are serialized: the post-write read starts only after the stale one ends.
    expect(api.unreadSummary).toHaveBeenCalledTimes(1)
    resolveStale({ rooms: [{ room_id: 'room-a', unread_count: 0 }] })
    await writing
    expect(api.unreadSummary).toHaveBeenCalledTimes(2)
    expect(view.unread.counts().get('room-a')).toBe(5)
  })

  it('rechecks fresh access before cleaning up a late 403 across a room ABA', async () => {
    let rejectRequest!: (reason: unknown) => void
    api.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    const writing = view.unread.markUnread(row(second))
    await flush()
    view.setRoom('room-b')
    view.setRoom('room-a')
    rejectRequest(Object.assign(new Error('forbidden'), { status: 403 }))
    await writing
    expect(api.roomAccess).toHaveBeenCalledWith('room-a')
    expect(view.onAccessLost).not.toHaveBeenCalled()
    expect(view.unread.unknownTarget()).toBeUndefined()
    // The room was reopened (new generation), so stale feedback is not painted.
    expect(view.unread.actionNotice()).toBeUndefined()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
  })

  it('never applies a delayed recheck 403 over a re-acquired room epoch', async () => {
    let rejectRequest!: (reason: unknown) => void
    let rejectRecheck!: (reason: unknown) => void
    api.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    api.roomAccess.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRecheck = reject }))
    const view = mount()
    await flush()
    view.setMessages([row(first), row(second)])
    const writing = view.unread.markUnread(row(second))
    await flush()
    rejectRequest(Object.assign(new Error('forbidden'), { status: 403 }))
    await flush()
    expect(api.roomAccess).toHaveBeenCalledWith('room-a')
    // Real user path: A -> B -> A, access re-granted, fresh state loaded, all
    // before the delayed canonical probe settles.
    view.setRoom('room-b')
    view.setRoom('room-a')
    view.setMessages([{ ...row(first), version: 2 }, { ...row(second), version: 2 }])
    rejectRecheck(Object.assign(new Error('forbidden'), { status: 403 }))
    await writing
    expect(view.onAccessLost).not.toHaveBeenCalled()
    expect(view.unread.unknownTarget()).toBeUndefined()
    expect(view.unread.actionNotice()).toBeUndefined()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
  })

  it('forces cleanup through the owner callback only after a fresh recheck proves true access loss', async () => {
    let rejectRequest!: (reason: unknown) => void
    api.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    api.roomAccess.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    const writing = view.unread.markUnread(row(second))
    await flush()
    rejectRequest(Object.assign(new Error('forbidden'), { status: 403 }))
    await writing
    expect(api.roomAccess).toHaveBeenCalledWith('room-a')
    expect(view.onAccessLost).toHaveBeenCalledWith('room-a', 403)
    expect(view.unread.unknownTarget()).toBeUndefined()
    expect(view.unread.actionNotice()).toBeUndefined()
  })

  it('isolates a late forbidden result after the account owner switched', async () => {
    let rejectRequest!: (reason: unknown) => void
    api.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    const writing = view.unread.markUnread(row(second))
    await flush()
    view.setOwner('other-owner')
    rejectRequest(Object.assign(new Error('forbidden'), { status: 403 }))
    await writing
    expect(api.roomAccess).not.toHaveBeenCalled()
    expect(view.onAccessLost).not.toHaveBeenCalled()
    expect(view.unread.unknownTarget()).toBeUndefined()
  })

  it('never re-submits a terminal or unavailable fixed target on manual retry', async () => {
    api.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 500 }))
    const view = mount()
    await flush()
    view.setMessages([row(first), row(second)])
    await view.unread.markUnread(row(second))
    expect(view.unread.unknownTarget()).toMatchObject({ roomId: 'room-a', messageId: second })
    view.setMessages([row(first), { ...row(second), deleted_at: '2026-05-01T00:00:00Z' }])
    const confirm = window.confirm as unknown as ReturnType<typeof vi.fn>
    const confirmations = confirm.mock.calls.length
    expect(view.unread.unknownRetryState().available).toBe(false)
    expect(view.unread.unknownRetryState().reason).toContain('删除')
    await view.unread.retryMarkUnread()
    expect(confirm).toHaveBeenCalledTimes(confirmations)
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(view.unread.unknownTarget()).toBeDefined()
    view.setMessages([row(first)])
    await view.unread.retryMarkUnread()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(view.unread.unknownRetryState().reason).toContain('不在当前列表')
  })

  it('lets the user stop local tracking from another room without claiming or undoing the write', async () => {
    api.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 500 }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    await view.unread.markUnread(row(second))
    view.setRoom('room-b')
    expect(view.unread.unknownRetryState().available).toBe(false)
    expect(view.unread.unknownRetryState().reason).toContain('不在当前房间')
    const summaries = api.unreadSummary.mock.calls.length
    const confirm = window.confirm as unknown as ReturnType<typeof vi.fn>
    confirm.mockReturnValueOnce(false)
    await view.unread.stopTrackingUnknown()
    expect(view.unread.unknownTarget()).toBeDefined()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(String(confirm.mock.calls.at(-1)?.[0])).toContain('不会撤销')
    await view.unread.stopTrackingUnknown()
    expect(view.unread.unknownTarget()).toBeUndefined()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(api.unreadSummary.mock.calls.length).toBeGreaterThan(summaries)
  })

  it('keeps the unknown target out of other rooms without pretending retry is available', async () => {
    api.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 500 }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    await view.unread.markUnread(row(second))
    expect(view.unread.unknownTarget()).toMatchObject({ roomId: 'room-a', messageId: second })
    view.setRoom('room-b')
    const other = { ...row(third), room_id: 'room-b' }
    view.setMessages([other])
    const confirm = window.confirm as unknown as ReturnType<typeof vi.fn>
    const confirmations = confirm.mock.calls.length
    await view.unread.markUnread(other)
    expect(api.markUnread).toHaveBeenCalledTimes(1)
    expect(confirm).toHaveBeenCalledTimes(confirmations)
    const notice = view.unread.actionNotice()
    expect(notice?.roomId).toBe('room-b')
    expect(notice?.text).toContain('另一房间')
    expect(notice?.text).toContain('返回原房间')
    expect(notice?.text).toContain('停止本地跟踪')
    // The original target stays fixed and is never auto-submitted.
    expect(view.unread.unknownTarget()).toMatchObject({ roomId: 'room-a', messageId: second })
  })

  it('drops local tracking when the owner has proven the original room was lost', async () => {
    api.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 500 }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    await view.unread.markUnread(row(second))
    view.unread.forgetUnknownForRoom('room-a')
    expect(view.unread.unknownTarget()).toBeUndefined()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
  })

  it('does not report a missing target as a lost room and does not retain it as unknown', async () => {
    api.roomAccess.mockResolvedValue({ count: 0 })
    api.markUnread.mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    await view.unread.markUnread(row(second))
    expect(view.onAccessLost).not.toHaveBeenCalled()
    expect(view.unread.unknownTarget()).toBeUndefined()
    expect(view.unread.actionNotice()?.text).toContain('不存在')
  })

  it('ignores a late response after unmount and never calls access cleanup', async () => {
    let rejectRequest!: (reason: unknown) => void
    api.markUnread.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRequest = reject }))
    const view = mount()
    await flush()
    view.setMessages([row(second)])
    const writing = view.unread.markUnread(row(second))
    await flush()
    cleanups.pop()!()
    rejectRequest(Object.assign(new Error('forbidden'), { status: 403 }))
    await writing
    expect(view.onAccessLost).not.toHaveBeenCalled()
    expect(api.markUnread).toHaveBeenCalledTimes(1)
  })

  it('does not run the inverse cursor write while another read-state request is in flight', async () => {
    let resolveRead!: (value: unknown) => void
    api.markRead.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve }))
    const view = mount()
    await flush()
    view.setMessages([row(first), row(second)])
    const markingRead = view.unread.markRead()
    await flush()
    await view.unread.markUnread(row(second))
    expect(api.markUnread).not.toHaveBeenCalled()
    expect(view.unread.actionNotice()?.text).toContain('正在更新已读状态')
    resolveRead({ room_id: 'room-a', participant_id: 'me', last_read_message_id: second })
    await markingRead
  })

  it('does not advance the room cursor while an unread rollback is unresolved', async () => {
    api.markUnread.mockRejectedValueOnce(Object.assign(new Error('response lost'), { status: 500 }))
    const view = mount()
    await flush()
    view.setMessages([row(first), row(second)])
    await view.unread.markUnread(row(second))
    await view.unread.markRead()
    expect(api.markRead).not.toHaveBeenCalled()
    expect(view.unread.notice()).toContain('未确认')
  })
})
