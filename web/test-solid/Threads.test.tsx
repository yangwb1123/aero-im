import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { ApiError, type Message } from '../src/api'
import { createThread } from '../src/features/threads/createThread'
import { validThreadPage } from '../src/features/threads/contracts'
import { mergeRoomMessages } from '../src/room_state'
const api = vi.hoisted(() => ({ getMessage: vi.fn(), threadMessage: vi.fn(), threadPage: vi.fn(), threadFollowing: vi.fn(), threadLevel: vi.fn(), threadUnread: vi.fn(), setThreadFollowing: vi.fn(), setThreadLevel: vi.fn(), readWholeThread: vi.fn(), threadMuted: vi.fn(), setThreadMuted: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const id = (n: number): string => String(n).padStart(26, '0')
const root: Message = { id: id(10), room_id: id(2), sender_id: id(1), blocks: [{ type: 'text', content: 'root' }] }
const reply = (n: number): Message => ({ ...root, id: id(n), reply_to: root.id, blocks: [{ type: 'text', content: `reply-${n}` }] })
const page = (replies: Message[]) => ({ replies, summary: { root_id: root.id, reply_count: 100, last_reply_at: null } })
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
function setup() {
  return createRoot((dispose) => {
    cleanups.push(dispose)
    const [roomId, setRoom] = createSignal(root.room_id)
    const [selectedId, select] = createSignal(root.id)
    const [messages, setMessages] = createSignal<Message[]>([])
    const [owner, setOwner] = createSignal(0)
    const [ready, setReady] = createSignal(true)
    const ingest = vi.fn((_room: string, rows: Message[]) => setMessages((current) => mergeRoomMessages(current, rows)))
    const onAccessLost = vi.fn()
    const listeners = new Map<string, (frame?: { room_id?: string }) => void>()
    const released = vi.fn()
    const state = createThread({ roomId, selectedId, messages, ingest, onAccessLost, owner, ready, subscribe: (event, callback) => { listeners.set(event, callback); return released } })
    return { state, select, setRoom, setOwner, setReady, ingest, messages, setMessages, onAccessLost, listeners, released, dispose }
  })
}
beforeEach(() => {
  vi.resetAllMocks()
  api.getMessage.mockResolvedValue(root); api.threadMessage.mockResolvedValue(root); api.threadPage.mockResolvedValue(page([reply(20)]))
  api.threadFollowing.mockResolvedValue({ following: false }); api.threadLevel.mockResolvedValue({ level: 'all' }); api.threadUnread.mockResolvedValue({ unread: 2 })
  api.setThreadFollowing.mockResolvedValue({ following: true }); api.readWholeThread.mockResolvedValue({ read: true })
  api.threadMuted.mockResolvedValue({ root_message_id: root.id, muted: false }); api.setThreadMuted.mockResolvedValue({ root_message_id: root.id, muted: true })
})
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); vi.useRealTimers() })
describe('authorized direct-reply threads', () => {
  it('resolves a reply to its canonical root without implicitly reading it', async () => {
    api.threadMessage.mockImplementation(async (key: string) => key === id(20) ? reply(20) : root)
    const view = setup(); view.select(id(20)); await flush()
    expect(view.state.rootId()).toBe(root.id); expect(view.state.replies()[0].id).toBe(id(20))
    expect(api.readWholeThread).not.toHaveBeenCalled()
  })
  it('pages by exclusive server IDs and keeps only one fifty-row window', async () => {
    api.threadPage.mockResolvedValueOnce(page(Array.from({ length: 50 }, (_, i) => reply(i + 20)))).mockResolvedValueOnce(page([reply(70)]))
    const view = setup(); await flush(); expect(view.state.hasNext()).toBe(true)
    view.state.next(); await flush()
    expect(api.threadPage).toHaveBeenLastCalledWith(root.id, id(69), expect.any(AbortSignal)); expect(view.state.replies()).toHaveLength(1)
    expect(view.state.pageNumber()).toBe(2); expect(view.state.hasNext()).toBe(false)
  })
  it('rejects other-room rows, duplicate IDs and non-progressing pages', async () => {
    expect(validThreadPage(page([reply(20), reply(20)]), root.room_id, root.id)).toBe(false)
    expect(validThreadPage(page([reply(20)]), root.room_id, root.id, id(20))).toBe(false)
    api.threadPage.mockResolvedValue(page([{ ...reply(20), room_id: id(3), blocks: [{ type: 'text', content: 'foreign-secret' }] }]))
    const view = setup(); await flush()
    expect(view.state.error()).toContain('归属无效'); expect(view.state.live()).toBe(false)
    expect(view.messages().some((m) => m.room_id === id(3))).toBe(false)
  })
  it('bounds cyclic parent lookups and never reads an infinite chain', async () => {
    api.threadMessage.mockResolvedValue({ ...root, reply_to: root.id })
    const view = setup(); await flush()
    expect(view.state.error()).toContain('引用链无效'); expect(api.threadMessage.mock.calls.length).toBeLessThan(3)
    expect(api.threadPage).not.toHaveBeenCalled()
  })
  it('ignores a late old-room response after selection changes', async () => {
    let finish!: (value: Message) => void
    api.threadMessage.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const view = setup(); view.select(''); view.setRoom(id(3)); finish(root); await flush()
    expect(view.state.root()).toBeNull(); expect(view.ingest).not.toHaveBeenCalled()
  })
  it('keeps the original setting on an uncertain result and applies reads only explicitly', async () => {
    const view = setup(); await flush()
    api.setThreadLevel.mockRejectedValueOnce(new ApiError(0, null, 'lost response')).mockResolvedValueOnce({ root_message_id: root.id, level: 'mentions' })
    await view.state.mutate({ kind: 'level', level: 'mentions' })
    expect(view.state.retry()).toEqual({ kind: 'level', level: 'mentions' })
    await view.state.mutate(view.state.retry()!); expect(api.setThreadLevel.mock.calls[1]).toEqual(api.setThreadLevel.mock.calls[0])
    await view.state.mutate({ kind: 'read' }); expect(api.readWholeThread).toHaveBeenCalledWith(root.id)
  })
  it('clears private thread state and forces the parent access-loss path without draft confirmation', async () => {
    const view = setup(); await flush()
    api.threadPage.mockRejectedValueOnce(new ApiError(403, null, 'revoked'))
    view.state.newest(); await flush()
    expect(view.state.root()).toBeNull(); expect(view.state.replies()).toEqual([])
    expect(view.onAccessLost).toHaveBeenCalledWith(403)
  })
  it('keeps a newer WS recall from being overwritten by an old GET snapshot', async () => {
    const view = setup(); await flush()
    view.setMessages([{ ...root, recalled_at: '2026-06-01T00:00:00Z', version: 2 }, reply(20)])
    view.state.newest(); await flush()
    expect(view.state.live()).toBe(false)
  })
  it('removes the loaded thread controls when history revalidation marks its root unavailable', async () => {
    const view = setup(); await flush()
    expect(view.state.live()).toBe(true)
    expect(view.state.replies()).toHaveLength(1)
    view.setMessages([{ ...root, blocks: [], cache_unavailable: true }, reply(20)])
    expect(view.state.live()).toBe(false)
    expect(view.state.replies()).toEqual([])
    expect(view.state.error()).toContain('原消息已不可用')
    await view.state.mutate({ kind: 'read' })
    expect(api.readWholeThread).not.toHaveBeenCalled()
  })
  it('reads only caller-private mute state and retries an original fixed mute without changing follow or level', async () => {
    const view = setup(); await flush(); expect(api.threadMuted).toHaveBeenCalledWith(root.id, expect.any(AbortSignal))
    api.setThreadMuted.mockRejectedValueOnce(new ApiError(0, null, 'lost'))
    await view.state.mutate({ kind: 'mute', muted: true }); expect(view.state.retry()).toEqual({ kind: 'mute', muted: true })
    api.threadMuted.mockResolvedValue({ root_message_id: root.id, muted: true })
    await view.state.mutate(view.state.retry()!); expect(view.state.muted()).toBe(true)
    expect(api.setThreadMuted.mock.calls[0]).toEqual(api.setThreadMuted.mock.calls[1])
    expect(api.setThreadFollowing).not.toHaveBeenCalled(); expect(api.setThreadLevel).not.toHaveBeenCalled(); expect(api.readWholeThread).not.toHaveBeenCalled()
  })
  it('rejects another-root private mute snapshot and does not silently guess an unmuted state', async () => {
    api.threadMuted.mockResolvedValue({ root_message_id: id(99), muted: false })
    const view = setup(); await flush(); expect(view.state.live()).toBe(false); expect(view.state.error()).toContain('归属无效')
  })
  it('releases the single-connection subscriptions and poll timer on unmount', async () => {
    vi.useFakeTimers(); const view = setup(); await flush()
    expect([...view.listeners.keys()]).toEqual(['message', 'open'])
    view.dispose(); expect(view.released).toHaveBeenCalledTimes(2)
    const calls = api.threadPage.mock.calls.length; await vi.advanceTimersByTimeAsync(30000)
    expect(api.threadPage).toHaveBeenCalledTimes(calls)
  })
})
