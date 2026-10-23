import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { ApiError, type Message } from '../../src/api'
import { createThread } from '../../src/features/threads/createThread'
import { mergeRoomMessages } from '../../src/room_state'

const api = vi.hoisted(() => ({
  getMessage: vi.fn(),
  threadMessage: vi.fn(),
  threadPage: vi.fn(),
  threadFollowing: vi.fn(),
  threadLevel: vi.fn(),
  threadUnread: vi.fn(),
  setThreadFollowing: vi.fn(),
  setThreadLevel: vi.fn(),
  readWholeThread: vi.fn(),
  threadMuted: vi.fn(),
  setThreadMuted: vi.fn(),
}))
vi.mock('../../src/api', async () => ({ ...(await vi.importActual('../../src/api')), api }))

const id = (n: number): string => String(n).padStart(26, '0')
const root: Message = { id: id(10), room_id: id(2), sender_id: id(1), blocks: [{ type: 'text', content: 'root' }] }
const reply = (n: number): Message => ({ ...root, id: id(n), reply_to: root.id, blocks: [{ type: 'text', content: `reply-${n}` }] })
const page = (replies: Message[]) => ({ replies, summary: { root_id: root.id, reply_count: 100, last_reply_at: null } })

const cleanups: Array<() => void> = []
async function flush(): Promise<void> {
  for (let index = 0; index < 120; index += 1) await Promise.resolve()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function abortAware<T>(signals: Array<AbortSignal | undefined>): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    const signal = generatedSignal
    signals.push(signal)
    if (!signal) return
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
  })
}
// The mock ignores TypeScript narrowing; each call receives the signal only if
// the implementation passed one through the shared thread API.
let generatedSignal: AbortSignal | undefined
const captureSignal = (value: unknown, index: number): void => {
  if (index === 0) generatedSignal = value instanceof AbortSignal ? value : undefined
}

function setup(initialReady = true) {
  return createRoot((dispose) => {
    cleanups.push(dispose)
    const [roomId, setRoom] = createSignal(root.room_id)
    const [selectedId, select] = createSignal(root.id)
    const [messages, setMessages] = createSignal<Message[]>([])
    const [owner, setOwner] = createSignal(0)
    const [ready, setReady] = createSignal(initialReady)
    const ingest = vi.fn((_room: string, rows: Message[]) => setMessages((current) => mergeRoomMessages(current, rows)))
    const onAccessLost = vi.fn()
    const released = vi.fn()
    const state = createThread({
      roomId, selectedId, messages, ingest, onAccessLost, owner, ready,
      subscribe: (_event, _callback) => released,
    })
    return { state, select, setRoom, setOwner, setReady, ingest, messages, setMessages, onAccessLost, released, dispose }
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  generatedSignal = undefined
  api.getMessage.mockResolvedValue(root)
  api.threadMessage.mockResolvedValue(root)
  api.threadPage.mockResolvedValue(page([reply(20)]))
  api.threadFollowing.mockResolvedValue({ following: false })
  api.threadLevel.mockResolvedValue({ level: 'all' })
  api.threadUnread.mockResolvedValue({ unread: 2 })
  api.threadMuted.mockResolvedValue({ root_message_id: root.id, muted: false })
  api.setThreadFollowing.mockResolvedValue({ following: true })
  api.setThreadLevel.mockResolvedValue({ root_message_id: root.id, level: 'mentions' })
  api.setThreadMuted.mockResolvedValue({ root_message_id: root.id, muted: true })
  api.readWholeThread.mockResolvedValue({ read: true })
})
afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  vi.useRealTimers()
})

describe('thread private snapshots and cache-owner reads', () => {
  it('clears established root/reply snapshots when the cache owner changes', async () => {
    const view = setup()
    await flush()
    expect(view.state.root()?.id).toBe(root.id)
    expect(view.state.replies().map((message) => message.id)).toEqual([id(20)])
    expect(view.state.rootId()).toBe(root.id)

    view.setReady(false)
    view.setOwner(1)
    await flush()
    expect(view.state.root()).toBeNull()
    expect(view.state.replies()).toEqual([])
    expect(view.state.rootId()).toBe('')
    expect(view.state.summary()).toBeNull()
  })

  it('never installs an in-flight old-owner /thread GET200 after the owner changes', async () => {
    const oldPage = deferred<ReturnType<typeof page>>()
    const view = setup()
    await flush()
    expect(api.threadPage).toHaveBeenCalledTimes(1)

    api.threadPage.mockReturnValueOnce(oldPage.promise)
    view.state.newest()
    await flush()
    expect(api.threadPage).toHaveBeenCalledTimes(2)

    view.setReady(false)
    view.setOwner(1)
    await flush()
    expect(view.state.root()).toBeNull()
    expect(view.state.replies()).toEqual([])

    // The old fetch ignores the cancellation signal and delivers a real 200
    // afterwards. It must be fenced by the ticket captured at read start.
    oldPage.resolve(page([reply(20)]))
    await flush()
    expect(view.state.root()).toBeNull()
    expect(view.state.rootId()).toBe('')
    expect(view.state.replies()).toEqual([])
    expect(view.ingest).not.toHaveBeenCalledWith(root.room_id, [reply(20)])
  })

  it('actually enters the thread page branch for a late 403 and does not clear the new owner', async () => {
    const oldPage = deferred<ReturnType<typeof page>>()
    const view = setup()
    await flush()
    api.threadPage.mockReturnValueOnce(oldPage.promise)
    view.state.newest()
    await flush()
    expect(api.threadPage).toHaveBeenCalledTimes(2)

    view.setReady(false)
    view.setOwner(1)
    await flush()
    oldPage.reject(new ApiError(403, null, 'revoked by old owner'))
    await flush()
    expect(view.onAccessLost).not.toHaveBeenCalled()
    expect(view.state.error()).toBe('')
    expect(view.state.root()).toBeNull()
    expect(view.state.replies()).toEqual([])
  })

  it('cancels and settles every remaining read when one member fails early', async () => {
    const view = setup()
    await flush()
    const signals: Array<AbortSignal | undefined> = []
    const late = deferred<{ unread: number }>()
    api.threadPage.mockRejectedValueOnce(new ApiError(500, null, 'server exploded'))
    api.threadMessage.mockImplementation((...args: unknown[]) => {
      captureSignal(args[args.length - 1], 0)
      return abortAware<Message>(signals)
    })
    api.getMessage.mockImplementation((...args: unknown[]) => {
      captureSignal(args[args.length - 1], 0)
      return abortAware<Message>(signals)
    })
    api.threadFollowing.mockImplementation((...args: unknown[]) => {
      captureSignal(args[args.length - 1], 0)
      return abortAware<{ following: boolean }>(signals)
    })
    api.threadLevel.mockImplementation((...args: unknown[]) => {
      captureSignal(args[args.length - 1], 0)
      return abortAware<{ level: 'all' }>(signals)
    })
    api.threadMuted.mockImplementation((...args: unknown[]) => {
      captureSignal(args[args.length - 1], 0)
      return abortAware<{ root_message_id: string; muted: boolean }>(signals)
    })
    // This member deliberately does not reject on abort: the loader must keep
    // the cancellation ownership until the whole batch actually settles.
    api.threadUnread.mockImplementation((...args: unknown[]) => {
      captureSignal(args[args.length - 1], 0)
      signals.push(generatedSignal)
      return late.promise
    })

    view.state.newest()
    await flush()
    expect(api.threadPage).toHaveBeenCalledTimes(2)
    expect(signals.length).toBeGreaterThanOrEqual(4)
    expect(signals.every((signal) => signal instanceof AbortSignal && signal.aborted)).toBe(true)
    expect(view.state.loading()).toBe(true)

    late.resolve({ unread: 3 })
    await flush()
    expect(view.state.loading()).toBe(false)
    expect(view.state.error()).toContain('server exploded')
  })

  it('keeps the new batch loading until its own settlement, even when the old batch finishes later', async () => {
    const oldPage = deferred<ReturnType<typeof page>>()
    const newPage = deferred<ReturnType<typeof page>>()
    const view = setup()
    await flush()
    api.threadPage.mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(newPage.promise)

    view.state.newest()
    await flush()
    expect(api.threadPage).toHaveBeenCalledTimes(2)
    expect(view.state.loading()).toBe(true)

    view.setOwner(1)
    await flush()
    expect(api.threadPage).toHaveBeenCalledTimes(3)
    expect(view.state.loading()).toBe(true)

    oldPage.resolve(page([reply(20)]))
    await flush()
    expect(view.state.loading()).toBe(true)
    expect(view.state.replies()).toEqual([])

    newPage.resolve(page([reply(30)]))
    await flush()
    expect(view.state.loading()).toBe(false)
    expect(view.state.replies().map((message) => message.id)).toEqual([id(30)])
  })

  it('does not let an old-owner mutation finally release the new owner saving slot', async () => {
    const oldMutation = deferred<{ following: boolean }>()
    const newMutation = deferred<{ following: boolean }>()
    const view = setup()
    await flush()
    api.setThreadFollowing.mockReturnValueOnce(oldMutation.promise)
    const oldDone = view.state.mutate({ kind: 'follow', following: true })
    await flush()
    expect(view.state.saving()).toBe(true)

    view.setOwner(1)
    await flush()
    expect(view.state.saving()).toBe(false)
    expect(view.state.loading()).toBe(false)

    api.setThreadFollowing.mockReturnValueOnce(newMutation.promise)
    const newDone = view.state.mutate({ kind: 'follow', following: true })
    await flush()
    expect(view.state.saving()).toBe(true)

    oldMutation.resolve({ following: true })
    await flush()
    expect(view.state.saving()).toBe(true)

    newMutation.resolve({ following: true })
    await flush()
    expect(view.state.saving()).toBe(false)
    await Promise.all([oldDone, newDone])
  })

  it('keeps same-cache readiness pauses non-destructive and resumes without a new owner', async () => {
    const view = setup()
    await flush()
    view.setReady(false)
    await flush()
    expect(view.state.root()?.id).toBe(root.id)
    expect(view.state.replies().map((message) => message.id)).toEqual([id(20)])

    view.setReady(true)
    await flush()
    expect(view.state.root()?.id).toBe(root.id)
    expect(view.state.replies().map((message) => message.id)).toEqual([id(20)])
  })
})
