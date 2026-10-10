import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { createRoomHistory, messagePage } from '../src/features/messaging/createRoomHistory'
import { preserveHistoryAnchor } from '../src/features/messaging/history_scroll'
import { mergeRoomMessages } from '../src/room_state'
import type { Message } from '../src/api'

const api = vi.hoisted(() => ({ listMessages: vi.fn() }))
vi.mock('../src/api', () => ({ api }))
const cleanups: Array<() => void> = []
const row = (n: number, roomId = 'room-a'): Message => ({
  id: `message-${String(n).padStart(5, '0')}`, room_id: roomId, sender_id: 'person',
  blocks: [{ type: 'text', content: String(n) }], created_at: '2026-06-01T00:00:00Z', version: 1,
})
function setup() {
  return createRoot((dispose) => {
    cleanups.push(dispose)
    const [roomId, setRoomId] = createSignal('room-a')
    const received = vi.fn()
    const onError = vi.fn()
    const restore = vi.fn()
    const beforePrepend = vi.fn(() => restore)
    const history = createRoomHistory({ currentRoomId: roomId, joinRoom: vi.fn(), ingest: received, onError, beforePrepend })
    return { history, received, onError, restore, beforePrepend, setRoomId }
  })
}
beforeEach(() => { vi.resetAllMocks() })
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose() })

describe('backward history', () => {
  it('pages from the oldest server ID and stops at the end while preserving the visible anchor', async () => {
    api.listMessages.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => row(i + 100)))
      .mockResolvedValueOnce([row(99), row(98)])
    const view = setup()
    await view.history.loadMessages('room-a')
    expect(view.history.canLoadOlder()).toBe(true)
    await view.history.loadOlder()
    expect(api.listMessages).toHaveBeenLastCalledWith('room-a', row(100).id)
    expect(view.received).toHaveBeenLastCalledWith('room-a', [row(99), row(98)])
    expect(view.restore).toHaveBeenCalledOnce()
    expect(view.history.canLoadOlder()).toBe(false)
  })
  it('leaves the cursor retryable after failure and disallows overlapping page requests', async () => {
    api.listMessages.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => row(i + 100)))
      .mockRejectedValueOnce(new Error('temporarily unavailable'))
    const view = setup()
    await view.history.loadMessages('room-a')
    await view.history.loadOlder()
    expect(view.history.olderError()).toContain('temporarily unavailable')
    let finish!: (rows: Message[]) => void
    api.listMessages.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const retry = view.history.loadOlder()
    await view.history.loadOlder()
    expect(api.listMessages).toHaveBeenCalledTimes(3)
    expect(api.listMessages).toHaveBeenLastCalledWith('room-a', row(100).id)
    finish([])
    await retry
    expect(view.history.olderError()).toBe('')
    expect(view.history.canLoadOlder()).toBe(false)
  })
  it('ignores an old room page after selection changes', async () => {
    api.listMessages.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => row(i + 100)))
    const view = setup()
    await view.history.loadMessages('room-a')
    let finish!: (rows: Message[]) => void
    api.listMessages.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const oldRequest = view.history.loadOlder()
    view.setRoomId('room-b')
    api.listMessages.mockResolvedValueOnce([row(300, 'room-b')])
    await view.history.loadMessages('room-b')
    finish([row(99)])
    await oldRequest
    expect(view.received).toHaveBeenCalledTimes(2)
    expect(view.received).toHaveBeenLastCalledWith('room-b', [row(300, 'room-b')])
    expect(view.restore).not.toHaveBeenCalled()
  })
  it('rejects foreign-room or non-progressing pages without touching the cache', async () => {
    expect(() => messagePage([row(1, 'other-room')], 'room-a')).toThrow()
    expect(() => messagePage(Array(101).fill(row(1)), 'room-a')).toThrow()
    api.listMessages.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => row(i + 100)))
      .mockResolvedValueOnce([row(100)])
    const view = setup()
    await view.history.loadMessages('room-a')
    await view.history.loadOlder()
    expect(view.received).toHaveBeenCalledOnce()
    expect(view.history.olderError()).toContain('游标未前进')
  })
  it('routes authorization loss to cache invalidation instead of treating it as a retry-only failure', async () => {
    api.listMessages.mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => row(i + 100)))
      .mockRejectedValueOnce({ status: 403 })
    const view = setup()
    await view.history.loadMessages('room-a')
    await view.history.loadOlder()
    expect(view.onError).toHaveBeenCalledWith('room-a', { status: 403 })
  })
  it('preserves a newer live revision and a terminal tombstone when merging old pages', () => {
    const latest = { ...row(1), version: 3, blocks: [{ type: 'text', content: 'new' }] }
    const deleted = { ...row(2), deleted_at: '2026-06-02T00:00:00Z' }
    const result = mergeRoomMessages([row(1), row(2)], [latest, deleted])
    expect(result).toContainEqual(latest)
    expect(mergeRoomMessages(result, [row(2), row(1)]).find((message) => message.id === row(2).id)?.deleted_at).toBeTruthy()
  })
})

describe('history scroll anchor', () => {
  it('restores the same visible message after prepend and never adjusts a different room', async () => {
    const element = document.createElement('section')
    const message = document.createElement('article')
    message.dataset.messageId = 'message-1'
    element.append(message)
    document.body.append(element)
    let top = 100
    element.getBoundingClientRect = () => ({ top: 100 } as DOMRect)
    message.getBoundingClientRect = () => ({ top, bottom: top + 20 } as DOMRect)
    element.scrollTop = 50
    let active = 'room-a'
    const restore = preserveHistoryAnchor(element, 'room-a', () => active)
    top = 200
    restore()
    await Promise.resolve()
    expect(element.scrollTop).toBe(150)
    const stale = preserveHistoryAnchor(element, 'room-a', () => active)
    active = 'room-b'
    top = 500
    stale()
    await Promise.resolve()
    expect(element.scrollTop).toBe(150)
    element.remove()
  })
})
