import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { createMessageActions } from '../src/features/messaging/createMessageActions'
import type { Message } from '../src/api'

const api = vi.hoisted(() => ({ reactionsBatch: vi.fn(), toggleReaction: vi.fn(), getMessage: vi.fn(), deleteMessage: vi.fn(), recallMessage: vi.fn() }))
vi.mock('../src/api', () => ({ api }))
const cleanups: Array<() => void> = []
const message: Message = { id: 'message-a', room_id: 'room-a', sender_id: 'actor', blocks: [{ type: 'text', content: 'Before' }], version: 1, created_at: '2026-06-01T00:00:00Z' }
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function setup() {
  return createRoot(dispose => {
    cleanups.push(dispose)
    const [scope, setScope] = createSignal('actor:workspace-a')
    const [room, setRoom] = createSignal('room-a')
    const merge = vi.fn(); const logout = vi.fn(async () => {})
    const actions = createMessageActions({ participantId: 'actor', scope, currentRoomId: room, messagesByRoom: () => ({ 'room-a': [message] }), mergeRoomMessage: merge, onLogout: logout })
    return { actions, merge, logout, setScope, setRoom, dispose }
  })
}
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'confirm').mockReturnValue(true)
  api.reactionsBatch.mockResolvedValue({}); api.deleteMessage.mockResolvedValue(undefined)
  api.toggleReaction.mockResolvedValue({ message_id: message.id, emoji: '👍', op: 'add' })
})
afterEach(() => { for (const dispose of cleanups.splice(0)) dispose(); vi.restoreAllMocks() })

describe('scoped extracted message operations', () => {
  it('bounds reaction hydration and normalizes invalid summaries without exposing malformed participants', async () => {
    const view = setup()
    api.reactionsBatch.mockResolvedValue({ [message.id]: [
      { emoji: '👍', count: 2, participants: ['actor', 'actor', 5] },
      { emoji: '', count: 1, participants: [] }, { emoji: 'bad', count: -1, participants: [] },
    ] })
    await view.actions.refreshReactions([message.id, ...Array.from({ length: 400 }, (_, n) => `id-${n}`)])
    expect(api.reactionsBatch.mock.calls[0][0]).toHaveLength(256)
    expect(view.actions.reactionsByMessage()[message.id]).toEqual([{ emoji: '👍', count: 2, participants: ['actor'] }])
  })
  it('preserves one reaction mutation per in-flight intent and reads back an unknown result instead of toggling twice', async () => {
    const view = setup(); const request = deferred<never>(); api.toggleReaction.mockReturnValue(request.promise)
    const first = view.actions.toggleReaction(message, '👍')
    await view.actions.toggleReaction(message, '👍')
    expect(api.toggleReaction).toHaveBeenCalledOnce()
    request.reject({ status: 0 })
    await first
    expect(api.reactionsBatch).toHaveBeenCalledOnce()
    expect(view.actions.reactionFeedback()[message.id]).toContain('请求结果不确定')
    expect(view.actions.isReacting(message.id, '👍')).toBe(false)
  })
  it('does not let an older hydration overwrite a newer same-message read', async () => {
    const view = setup(); const old = deferred<Record<string, unknown>>()
    api.reactionsBatch.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ [message.id]: [{ emoji: '👍', count: 3, participants: ['actor'] }] })
    const first = view.actions.refreshReactions([message.id])
    await view.actions.refreshReactions([message.id])
    old.resolve({ [message.id]: [{ emoji: '👀', count: 1, participants: ['peer'] }] }); await first
    expect(view.actions.reactionsByMessage()[message.id][0].count).toBe(3)
    expect(view.actions.reactionsByMessage()[message.id][0].emoji).toBe('👍')
  })
  it('clears old-tenant reaction data and fences a late response even when the same id is requested in the new scope', async () => {
    const view = setup(); const old = deferred<Record<string, unknown>>()
    api.reactionsBatch.mockResolvedValueOnce({ [message.id]: [{ emoji: '👍', count: 1, participants: ['old-private-peer'] }] })
    await view.actions.refreshReactions([message.id])
    api.reactionsBatch.mockReturnValueOnce(old.promise)
    const pending = view.actions.refreshReactions([message.id])
    view.setScope('actor:workspace-b')
    expect(view.actions.reactionsByMessage()).toEqual({})
    api.reactionsBatch.mockResolvedValueOnce({ [message.id]: [{ emoji: '👀', count: 2, participants: ['current-peer'] }] })
    await view.actions.refreshReactions([message.id])
    old.resolve({ [message.id]: [{ emoji: '👍', count: 1, participants: ['old-private-peer'] }] }); await pending
    expect(JSON.stringify(view.actions.reactionsByMessage())).not.toContain('old-private-peer')
    expect(view.actions.reactionsByMessage()[message.id][0].emoji).toBe('👀')
  })
  it('reads back an unknown deletion and uses the terminal result without a second DELETE', async () => {
    const view = setup(); api.deleteMessage.mockRejectedValue({ status: 0 })
    api.getMessage.mockResolvedValue({ ...message, version: 8, deleted_at: '2026-06-02T00:00:00Z', blocks: [] })
    await view.actions.deleteMessage(message)
    expect(api.deleteMessage).toHaveBeenCalledOnce()
    expect(api.getMessage).toHaveBeenCalledWith(message.id)
    expect(view.merge).toHaveBeenCalledWith('room-a', expect.objectContaining({ version: 8, deleted_at: '2026-06-02T00:00:00Z', blocks: [] }))
    expect(view.actions.deleteFeedback()[message.id]).toBeUndefined()
  })
  it('preserves ownership/current-room/terminal guards and respects declined confirmation', async () => {
    const view = setup()
    await view.actions.deleteMessage({ ...message, sender_id: 'someone-else' })
    await view.actions.deleteMessage({ ...message, room_id: 'other-room' })
    await view.actions.recallMessage({ ...message, recalled_at: '2026-06-02T00:00:00Z' })
    vi.mocked(window.confirm).mockReturnValue(false)
    await view.actions.deleteMessage(message); await view.actions.recallMessage(message)
    expect(api.deleteMessage).not.toHaveBeenCalled(); expect(api.recallMessage).not.toHaveBeenCalled()
  })
  it('a scope change fences late delete/recall errors and never invokes logout for the old scope', async () => {
    const view = setup(); const deletion = deferred<void>(); const recall = deferred<Message>()
    api.deleteMessage.mockReturnValueOnce(deletion.promise); api.recallMessage.mockReturnValueOnce(recall.promise)
    const first = view.actions.deleteMessage(message)
    const second = view.actions.recallMessage({ ...message, id: 'other-id' })
    view.setScope('actor:workspace-b')
    deletion.reject({ status: 401 }); recall.reject({ status: 409, message: 'recall window expired' })
    await Promise.all([first, second])
    expect(view.actions.deleteFeedback()).toEqual({}); expect(view.actions.recallFeedback()).toEqual({})
    expect(view.actions.deletingMessages()).toEqual({}); expect(view.actions.recallingMessages()).toEqual({})
    expect(view.logout).not.toHaveBeenCalled(); expect(view.merge).not.toHaveBeenCalled()
  })
  it('disposal fences both late reads and late successful mutations', async () => {
    const view = setup(); const deletion = deferred<void>(); const hydration = deferred<Record<string, unknown>>()
    api.deleteMessage.mockReturnValueOnce(deletion.promise); api.reactionsBatch.mockReturnValueOnce(hydration.promise)
    const first = view.actions.deleteMessage(message); const second = view.actions.refreshReactions([message.id])
    view.dispose(); deletion.resolve(); hydration.resolve({ [message.id]: [{ emoji: '👍', count: 1, participants: ['peer'] }] })
    await Promise.all([first, second])
    expect(view.merge).not.toHaveBeenCalled(); expect(view.actions.reactionsByMessage()).toEqual({})
  })
})
