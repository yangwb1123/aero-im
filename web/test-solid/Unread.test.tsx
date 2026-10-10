// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { createUnread } from '../src/features/messaging/createUnread'
import type { Message } from '../src/api'
const api = vi.hoisted(() => ({ unreadSummary: vi.fn(), markRead: vi.fn() }))
vi.mock('../src/api', () => ({ api }))
const cleanups: Array<() => void> = []
async function flush() { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
function mount() {
  const callbacks = new Map<string, () => void>()
  const off = vi.fn()
  let unread!: ReturnType<typeof createUnread>
  let setRoom!: (id: string) => void
  let setMessages!: (value: Message[]) => void
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => {
    const [room, roomSetter] = createSignal('room-a')
    const [messages, setter] = createSignal<Message[]>([])
    setRoom = roomSetter; setMessages = setter
    unread = createUnread({ participantId: 'me', currentRoomId: room, messages,
      subscribe: (event, callback) => { callbacks.set(event, callback); return off } })
    return <span>{unread.notice()}</span>
  }, container)
  cleanups.push(() => { dispose(); container.remove() })
  return { unread, setRoom, setMessages, callbacks, off }
}
const row = (id: string): Message => ({ id, room_id: 'room-a', sender_id: 'person', blocks: [] })
beforeEach(() => { vi.resetAllMocks(); api.unreadSummary.mockResolvedValue({ rooms: [{ room_id: 'room-a', unread_count: 3 }] }) })
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); vi.useRealTimers() })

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
