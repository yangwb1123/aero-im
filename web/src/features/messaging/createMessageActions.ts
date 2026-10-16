import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import { api, type Message, type ReactionSummary } from '../../api'
import { recallErrorToast, type RecallErrorNotice } from '../../recall_errors.js'
import { newestRoomMessage } from '../../room_state'

function normalizeReactionSummaries(value: unknown): ReactionSummary[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): ReactionSummary[] => {
    if (!item || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    if (typeof row.emoji !== 'string' || !row.emoji
      || !Number.isSafeInteger(row.count) || Number(row.count) < 1
      || !Array.isArray(row.participants)) return []
    return [{
      emoji: row.emoji,
      count: Number(row.count),
      participants: [...new Set(row.participants.filter((id): id is string => typeof id === 'string'))],
    }]
  })
}

interface MessageActionsContext {
  participantId: string
  scope: Accessor<string>
  currentRoomId: Accessor<string>
  messagesByRoom: Accessor<Record<string, Message[]>>
  mergeRoomMessage: (roomId: string, message: Message) => void
  onLogout: () => Promise<void>
}

/** Authorized HTTP operations; unknown toggle/delete results are read back, not blindly repeated. */
export function createMessageActions(context: MessageActionsContext) {
  const [recallingMessages, setRecallingMessages] = createSignal<Record<string, boolean>>({})
  const [recallFeedback, setRecallFeedback] = createSignal<Record<string, RecallErrorNotice>>({})
  const [deletingMessages, setDeletingMessages] = createSignal<Record<string, boolean>>({})
  const [deleteFeedback, setDeleteFeedback] = createSignal<Record<string, string>>({})
  const [reactionsByMessage, setReactionsByMessage] = createSignal<Record<string, ReactionSummary[]>>({})
  const [reacting, setReacting] = createSignal<Record<string, boolean>>({})
  const [reactionFeedback, setReactionFeedback] = createSignal<Record<string, string>>({})
  const reactionGenerations = new Map<string, number>()
  let epoch = 0
  let disposed = false
  createEffect(() => {
    context.scope()
    epoch += 1
    reactionGenerations.clear()
    setRecallingMessages({}); setRecallFeedback({}); setDeletingMessages({}); setDeleteFeedback({})
    setReactionsByMessage({}); setReacting({}); setReactionFeedback({})
  })
  onCleanup(() => { disposed = true; epoch += 1; reactionGenerations.clear() })
  const current = (attempt: number): boolean => !disposed && attempt === epoch
  const reactionKey = (id: string, emoji: string): string => `${id}\u0000${emoji}`

  const refreshReactions = async (messageIds: string[]): Promise<boolean> => {
    if (disposed) return false
    const ids = [...new Set(messageIds.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, 256)
    if (ids.length === 0) return true
    const attempt = epoch
    const generations = new Map<string, number>()
    for (const id of ids) {
      const generation = (reactionGenerations.get(id) ?? 0) + 1
      reactionGenerations.set(id, generation)
      generations.set(id, generation)
    }
    try {
      const summaries = await api.reactionsBatch(ids)
      if (!current(attempt)) return false
      setReactionsByMessage((existing) => {
        const next = { ...existing }
        for (const id of ids) {
          if (reactionGenerations.get(id) !== generations.get(id)) continue
          const value = summaries && Object.prototype.hasOwnProperty.call(summaries, id) ? summaries[id] : []
          next[id] = normalizeReactionSummaries(value)
        }
        return next
      })
      return true
    } catch { return false }
  }

  const clearReactionFeedback = (id: string): void => {
    setReactionFeedback((existing) => {
      if (!existing[id]) return existing
      const next = { ...existing }; delete next[id]; return next
    })
  }
  const toggleReaction = async (message: Message, emoji: string): Promise<void> => {
    if (disposed || message.room_id !== context.currentRoomId() || !message.id || !emoji
      || message.deleted_at || message.recalled_at) return
    const key = reactionKey(message.id, emoji)
    if (reacting()[key]) return
    const attempt = epoch
    clearReactionFeedback(message.id)
    setReacting((existing) => ({ ...existing, [key]: true }))
    try {
      const result = await api.toggleReaction(message.id, emoji)
      if (!current(attempt)) return
      if (result.message_id !== message.id || result.emoji !== emoji || (result.op !== 'add' && result.op !== 'remove')) {
        throw new Error('服务器返回了无效的表情回应结果')
      }
      const synced = await refreshReactions([message.id])
      if (!current(attempt) || context.currentRoomId() !== message.room_id) return
      if (synced) clearReactionFeedback(message.id)
      else setReactionFeedback((existing) => ({ ...existing, [message.id]: '反应已提交，但状态同步失败；请稍后刷新。' }))
    } catch (reason) {
      if (!current(attempt)) return
      const status = Number((reason as { status?: unknown } | null)?.status)
      if (status === 401) { await context.onLogout(); return }
      if (status === 0 || status >= 500 || !reason || typeof reason !== 'object' || !('status' in reason)) {
        const synced = await refreshReactions([message.id])
        if (!current(attempt) || context.currentRoomId() !== message.room_id) return
        setReactionFeedback((existing) => ({
          ...existing,
          [message.id]: synced ? '请求结果不确定，已同步当前回应状态；请确认后再操作。' : '请求结果不确定且状态同步失败，请勿盲目重试。',
        }))
      } else if (context.currentRoomId() === message.room_id) {
        const detail = reason instanceof Error ? reason.message : '请求失败'
        setReactionFeedback((existing) => ({ ...existing, [message.id]: `表情回应失败：${detail}` }))
      }
    } finally {
      if (current(attempt)) setReacting((existing) => { const next = { ...existing }; delete next[key]; return next })
    }
  }

  const clearDeleteFeedback = (id: string): void => {
    setDeleteFeedback((existing) => {
      if (!existing[id]) return existing
      const next = { ...existing }; delete next[id]; return next
    })
  }
  const markMessageDeleted = (roomId: string, id: string, fallback?: Message): void => {
    if (disposed) return
    const existing = (context.messagesByRoom()[roomId] ?? []).find((item) => item.id === id)
    const message = existing && fallback ? newestRoomMessage(existing, fallback) : existing ?? fallback
    if (message) context.mergeRoomMessage(roomId, { ...message, deleted_at: message.deleted_at ?? new Date().toISOString(), blocks: [] })
    clearDeleteFeedback(id)
  }
  const clearRecallFeedback = (roomId: string): void => {
    setRecallFeedback((existing) => {
      if (!existing[roomId]) return existing
      const next = { ...existing }; delete next[roomId]; return next
    })
  }
  const refreshMessage = async (roomId: string, id: string): Promise<void> => {
    const attempt = epoch
    try {
      const fresh = await api.getMessage(id)
      if (!current(attempt) || fresh.id !== id || fresh.room_id !== roomId) return
      context.mergeRoomMessage(roomId, fresh)
    } catch {
      if (current(attempt)) setRecallFeedback((existing) => ({
        ...existing, [roomId]: { type: 'error', text: '消息状态已变化，但同步失败；请重新加载消息。' },
      }))
    }
  }
  const recallMessage = async (message: Message): Promise<void> => {
    const roomId = message.room_id
    if (disposed || roomId !== context.currentRoomId() || !message.id || message.deleted_at || message.recalled_at
      || recallingMessages()[message.id] || deletingMessages()[message.id]) return
    if (!window.confirm('确定撤回这条消息吗？')) return
    const attempt = epoch
    clearRecallFeedback(roomId)
    setRecallingMessages((existing) => ({ ...existing, [message.id]: true }))
    try {
      const recalled = await api.recallMessage(message.id)
      if (!current(attempt)) return
      if (recalled.id !== message.id || recalled.room_id !== roomId || !recalled.recalled_at) throw new Error('服务器返回了无效的撤回结果')
      context.mergeRoomMessage(roomId, recalled)
      clearRecallFeedback(roomId)
    } catch (reason) {
      if (!current(attempt)) return
      if ((reason as { status?: unknown } | null)?.status === 401) { await context.onLogout(); return }
      const notice = recallErrorToast(reason)
      if (notice) setRecallFeedback((existing) => ({ ...existing, [roomId]: notice }))
      else await refreshMessage(roomId, message.id)
    } finally {
      if (current(attempt)) setRecallingMessages((existing) => { const next = { ...existing }; delete next[message.id]; return next })
    }
  }

  const deleteMessage = async (message: Message): Promise<void> => {
    const roomId = message.room_id
    if (disposed || roomId !== context.currentRoomId() || !message.id || message.sender_id !== context.participantId
      || message.deleted_at || message.recalled_at || deletingMessages()[message.id] || recallingMessages()[message.id]) return
    if (!window.confirm('确定删除这条消息吗？删除后它会从房间消息中隐藏。')) return
    const attempt = epoch
    clearDeleteFeedback(message.id)
    setDeletingMessages((existing) => ({ ...existing, [message.id]: true }))
    const showFeedback = (text: string): void => {
      if (current(attempt) && context.currentRoomId() === roomId) setDeleteFeedback((existing) => ({ ...existing, [message.id]: text }))
    }
    const reconcile = async (): Promise<void> => {
      try {
        const latest = await api.getMessage(message.id)
        if (!current(attempt) || latest.id !== message.id || latest.room_id !== roomId) return
        if (latest.deleted_at) { markMessageDeleted(roomId, message.id, latest); return }
        context.mergeRoomMessage(roomId, latest)
        showFeedback('消息仍存在，删除尚未完成；你可以重试。')
      } catch (reason) {
        if (!current(attempt)) return
        const status = Number((reason as { status?: unknown } | null)?.status)
        if (status === 401) { await context.onLogout(); return }
        if (status === 404) { markMessageDeleted(roomId, message.id, message); return }
        showFeedback('删除结果无法确认；消息和本地状态均已保留，请重试。')
      }
    }
    try {
      await api.deleteMessage(message.id)
      if (current(attempt)) markMessageDeleted(roomId, message.id, message)
    } catch (reason) {
      if (!current(attempt)) return
      const status = Number((reason as { status?: unknown } | null)?.status)
      if (status === 401) { await context.onLogout(); return }
      if (status === 404) { markMessageDeleted(roomId, message.id, message); return }
      if (status === 409 || status === 0 || status >= 500 || !reason || typeof reason !== 'object' || !('status' in reason)) {
        await reconcile(); return
      }
      const detail = reason instanceof Error ? reason.message : '请求失败'
      showFeedback(`删除消息失败：${detail}`)
    } finally {
      if (current(attempt)) setDeletingMessages((existing) => { const next = { ...existing }; delete next[message.id]; return next })
    }
  }
  return {
    recallingMessages, recallFeedback, deletingMessages, deleteFeedback, reactionsByMessage, reactionFeedback,
    isReacting: (id: string, emoji: string) => Boolean(reacting()[reactionKey(id, emoji)]),
    refreshReactions, toggleReaction, markMessageDeleted, recallMessage, deleteMessage,
  }
}
