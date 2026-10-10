import {
  createEffect,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from 'solid-js'
import {
  IrisAlert,
  IrisAvatar,
  IrisBadge,
  IrisButton,
  IrisIcon,
  IrisInput,
  IrisSpinner,
} from '@iris-ui-kit/solid'
import {
  api,
  ApiError,
  rotatedAccessTokenForReconnect,
  sessionStorage,
  type DirectoryEntry,
  type Message,
  type MessageBlock,
  type Participant,
  type ReactionSummary,
  type Room,
} from './api'
import { recallErrorToast } from './recall_errors.js'
import type { RecallErrorNotice } from './recall_errors.js'
import { CanvasPanel } from './CanvasPanel'
import { SessionPanel } from './features/settings/SessionPanel'
import { SecurityPanel } from './features/settings/SecurityPanel'
import { ProfilePanel } from './features/settings/ProfilePanel'
import { MessageComposer } from './features/messaging/MessageComposer'
import { readScopePreference, saveScopePreference } from './core/cache/scope_preference'
import { ConversationHeader } from './features/messaging/ConversationHeader'
import { ThreadPanel } from './features/threads/ThreadPanel'
import { NotificationPanel } from './features/notifications/NotificationPanel'
import { createNotificationNavigation } from './features/notifications/navigation'
import { bindAccountScope } from './core/auth/account_scope'
import { WorkspacePanel } from './features/workspace/WorkspacePanel'
import { mergeRoomMessages, newestRoomMessage } from './room_state'
import { MessageRow } from './MessageRow'
import { participantLabel } from './message_format'
import { createMessageEditing } from './features/messaging/createMessageEditing'
import { createRoomHistory } from './features/messaging/createRoomHistory'
import { preserveHistoryAnchor, revealLocatedMessage } from './features/messaging/history_scroll'
import { createAttachmentQueue } from './features/messaging/createAttachmentQueue'
import { AttachmentQueueView } from './features/messaging/AttachmentQueueView'
import { createUnread } from './features/messaging/createUnread'
import { WsClient } from '../ws.js'
import { refreshWsAccessToken } from '../ws_auth.js'
import type { PendingDelivery } from '../delivery.js'
import {
  clearPendingDelivery,
  discardPersistedDeliveries,
  findPendingMatch,
  initReliableDelivery,
  pendingTempId,
  retryPendingMessage,
  sendOptimistically,
} from '../delivery.js'

interface ChatShellProps {
  participant: Participant
  onLogout: () => Promise<void>
  onToggleTheme?: () => void
  onIdentityChanged?: (participant: Participant) => void
}

type SocketStatus = 'connecting' | 'online' | 'offline'

type PendingOutbound = {
  kind: 'blocks'
  roomId: string
  blocks: MessageBlock[]
  replyTo?: string | null
}

type PendingMessage = Message & {
  client_message_id: string
  delivery_status: NonNullable<Message['delivery_status']>
  attempts: number
  outbound: PendingOutbound
  retryable: boolean
  persistence_warning?: boolean
  last_connection_id?: number | string
  _ackTimer?: ReturnType<typeof setTimeout> | null
}

interface ServerFrame {
  type?: string
  room_id?: string
  participant?: string
  online?: string[]
  message?: Message
  event?: Message
  id?: string
  message_id?: string
  client_message_id?: string
  emoji?: string
  op?: string
  blocks?: Message['blocks']
}

function roomLabel(room: Room): string {
  return room.name?.trim() || `${room.kind ?? 'room'} · ${room.id.slice(0, 8)}`
}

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

export function ChatShell(props: ChatShellProps): JSX.Element {
  onCleanup(bindAccountScope(props.participant.id))
  const [workspaceRevision, setWorkspaceRevision] = createSignal(0)
  const [rooms, setRooms] = createSignal<Room[]>([])
  const [workspaceId, setWorkspaceId] = createSignal('')
  const [participantNames, setParticipantNames] = createSignal<Record<string, string>>({})
  const [draftsByRoom, setDraftsByRoom] = createSignal<Record<string, string>>({})
  const [creatingRoom, setCreatingRoom] = createSignal(false)
  const [currentRoomId, setCurrentRoomId] = createSignal('')
  const attachmentQueue = createAttachmentQueue({ currentRoomId, workspaceId })
  const [messagesByRoom, setMessagesByRoom] = createSignal<Record<string, Message[]>>({})
  const [replyToId, setReplyToId] = createSignal('')
  const [threadId, setThreadId] = createSignal('')
  const [locatedMessageId, setLocatedMessageId] = createSignal('')
  const [threadDraftDirty, setThreadDraftDirty] = createSignal(false)
  const pendingByTempId = new Map<string, PendingDelivery>()
  const [pendingRevision, setPendingRevision] = createSignal(0)
  const messages = (): Message[] => {
    pendingRevision()
    const roomId = currentRoomId()
    const pending = [...pendingByTempId.values()].filter((message) => message.room_id === roomId)
    return mergeRoomMessages(messagesByRoom()[roomId] ?? [], pending)
  }
  const [online, setOnline] = createSignal<string[]>([])
  const [draft, setDraft] = createSignal('')
  const [newRoomName, setNewRoomName] = createSignal('')
  const [newRoomKind, setNewRoomKind] = createSignal<'group' | 'channel'>('group')
  const [loadingRooms, setLoadingRooms] = createSignal(true)
  const [sending, setSending] = createSignal(false)
  const [socketStatus, setSocketStatus] = createSignal<SocketStatus>('connecting')
  const [error, setError] = createSignal('')
  const [showNewRoom, setShowNewRoom] = createSignal(false)
  const [canvasDraftDirty, setCanvasDraftDirty] = createSignal(false)
  const [recallingMessages, setRecallingMessages] = createSignal<Record<string, boolean>>({})
  const [recallFeedback, setRecallFeedback] = createSignal<Record<string, RecallErrorNotice>>({})
  const [deletingMessages, setDeletingMessages] = createSignal<Record<string, boolean>>({})
  const [deleteFeedback, setDeleteFeedback] = createSignal<Record<string, string>>({})
  const [reactionsByMessage, setReactionsByMessage] = createSignal<Record<string, ReactionSummary[]>>({})
  const [reacting, setReacting] = createSignal<Record<string, boolean>>({})
  const [reactionFeedback, setReactionFeedback] = createSignal<Record<string, string>>({})
  const {
    editingMessageId, editDraft, setEditDraft, editOriginal, editSaving, editError, editConflict,
    hasUnsavedMessageEdit, clearMessageEdit, beginMessageEdit, loadLatestEditVersion,
    rebaseEditOnLatestVersion, saveMessageEdit,
  } = createMessageEditing({
    participantId: props.participant.id,
    currentRoomId,
    mergeRoomMessage: (roomId, message) => mergeRoomMessage(roomId, message),
    onLogout: () => props.onLogout(),
  })
  const wsClient = new WsClient()
  const unread = createUnread({
    participantId: props.participant.id, currentRoomId,
    messages: () => messagesByRoom()[currentRoomId()] ?? [],
    subscribe: (event, callback) => wsClient.on(event === 'message' || event === 'open' ? event : `msg:${event}`, callback),
  })
  let messageScroll: HTMLElement | undefined
  const {
    loadingMessages, loadingOlder, canLoadOlder, olderError, loadMessages, loadOlder, reset: resetHistory,
  } = createRoomHistory({
    currentRoomId,
    joinRoom: (roomId) => { setError(''); wsClient.joinRoom(roomId) },
    ingest: (roomId, history) => ingestHistory(roomId, history),
    beforePrepend: () => preserveHistoryAnchor(messageScroll, currentRoomId(), currentRoomId),
    onError: (roomId, reason) => handleRoomReadError(roomId, reason),
  })
  const unsubscribe: Array<() => void> = []
  let roomLoadGeneration = 0
  const reactionGenerations = new Map<string, number>()
  let disposeReliableDelivery: (() => void) | undefined
  let sendResetTimer: number | undefined
  let disposed = false

  const selectedRoom = (): Room | undefined =>
    rooms().find((room) => room.id === currentRoomId())

  const replyTarget = (): Message | undefined => {
    const replyId = replyToId()
    return replyId ? (messagesByRoom()[currentRoomId()] ?? []).find((message) => message.id === replyId) : undefined
  }

  const replyParent = (message: Message): Message | undefined => {
    const replyId = message.reply_to
    return replyId ? (messagesByRoom()[message.room_id] ?? []).find((item) => item.id === replyId) : undefined
  }

  const beginReply = (message: Message): void => {
    if (message.room_id !== currentRoomId() || message.deleted_at || message.recalled_at) return
    setReplyToId(message.id)
  }

  const cancelReply = (): void => {
    setReplyToId('')
  }

  const joinCurrentRoom = (): void => {
    const roomId = currentRoomId()
    if (roomId) wsClient.joinRoom(roomId)
  }

  const nameForParticipant = (id: string): string => id === props.participant.id
    ? participantLabel(id, props.participant)
    : participantNames()[id]?.trim() || participantLabel(id, props.participant)

  const rememberMembers = (entries: DirectoryEntry[]): void => {
    setParticipantNames((current) => ({
      ...current,
      ...Object.fromEntries(entries.map((entry) => [entry.participant_id, entry.display_name])),
    }))
  }

  const activateRoom = (roomId: string): void => {
    const previous = currentRoomId()
    if (previous === roomId) return
    if (previous) setDraftsByRoom((current) => ({ ...current, [previous]: draft() }))
    setDraft(draftsByRoom()[roomId] ?? '')
    setCurrentRoomId(roomId)
    if (workspaceId()) saveScopePreference(props.participant.id, workspaceId(), roomId || undefined)
  }

  const loadRooms = async (preferredRoomId?: string): Promise<boolean> => {
    const scope = workspaceId()
    const generation = ++roomLoadGeneration
    setLoadingRooms(true)
    setError('')
    try {
      const result = scope ? await api.listRooms(scope) : await api.listRooms()
      if (disposed || generation !== roomLoadGeneration || workspaceId() !== scope) return false
      if (!Array.isArray(result) || !result.every((room) => room && typeof room.id === 'string'
        && (!scope || room.workspace_id === scope))) throw new Error('房间响应格式或工作区归属无效')
      const accessible = new Set(result.map((room) => room.id))
      setMessagesByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => accessible.has(id))))
      setDraftsByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => accessible.has(id))))
      if (currentRoomId() && !accessible.has(currentRoomId())) {
        resetHistory(); clearMessageEdit(); cancelReply(); attachmentQueue.clear()
        setCurrentRoomId(''); setDraft(''); setOnline([])
      }
      setRooms(result)
      const saved = readScopePreference(props.participant.id)
      const desired = preferredRoomId ?? (currentRoomId() || (saved?.workspace_id === scope ? saved.room_id : undefined)) ?? ''
      activateRoom(result.some((room) => room.id === desired) ? desired : result[0]?.id ?? '')
      if (scope) saveScopePreference(props.participant.id, scope, currentRoomId() || undefined)
      return !preferredRoomId || currentRoomId() === preferredRoomId
    } catch (reason) {
      if (!disposed && generation === roomLoadGeneration && workspaceId() === scope) {
        if (reason instanceof ApiError && (reason.status === 403 || reason.status === 404)) {
          resetHistory(); clearMessageEdit(); cancelReply(); attachmentQueue.clear()
          setCurrentRoomId(''); setDraft(''); setDraftsByRoom({}); setRooms([])
          setMessagesByRoom({}); setParticipantNames({}); setOnline([])
        }
        setError(reason instanceof Error ? reason.message : '房间加载失败')
      }
      return false
    } finally {
      if (!disposed && generation === roomLoadGeneration) setLoadingRooms(false)
    }
  }

  const selectWorkspace = async (id: string, targetRoom?: Room, force = false): Promise<boolean> => {
    if (disposed) return false
    if (id === workspaceId() && (!targetRoom || targetRoom.id === currentRoomId())) return true
    if (!force && (hasUnsavedChanges() || Boolean(draft().trim()))
      && !window.confirm('切换工作区或私聊会离开未保存的 Canvas、编辑或发送草稿（含附件），是否继续？')) return false
    clearMessageEdit()
    cancelReply()
    if (id !== workspaceId()) {
      resetHistory()
      setCurrentRoomId('')
      setDraft('')
      setDraftsByRoom({})
      setMessagesByRoom({})
      setParticipantNames({})
      setRooms([])
      setOnline([])
      setWorkspaceId(id)
    }
    return loadRooms(targetRoom?.id)
  }

  const openDirectRoom = (room: Room): Promise<boolean> => {
    if (!room.workspace_id) return Promise.resolve(false)
    return selectWorkspace(room.workspace_id, room)
  }

  const ingestHistory = (roomId: string, history: Message[]): void => {
    for (const message of history) {
      if (message.client_message_id) settlePendingMessage(message, message.client_message_id)
    }
    setMessagesByRoom((current) => ({
      ...current,
      [roomId]: mergeRoomMessages(history, current[roomId] ?? []),
    }))
    if (history.length > 0) void refreshReactions(history.map((message) => message.id))
  }

  const mergeRoomMessage = (roomId: string, incoming: Message): void => {
    if (incoming.room_id !== roomId || (workspaceId() && !rooms().some((room) => room.id === roomId))) return
    setMessagesByRoom((current) => {
      const roomMessages = current[roomId] ?? []
      const existing = roomMessages.find((message) => message.id === incoming.id)
      const newest = newestRoomMessage(existing, incoming)
      return {
        ...current,
        [roomId]: mergeRoomMessages(roomMessages, [newest]),
      }
    })
  }

  const bumpPendingRevision = (): void => {
    setPendingRevision((revision) => revision + 1)
  }

  const addPendingMessage = (
    roomId: string,
    blocks: MessageBlock[],
    replyTo: string | null,
    delivery: Pick<PendingMessage, 'client_message_id' | 'delivery_status' | 'attempts'
      | 'outbound' | 'retryable' | 'last_connection_id'>
      & Partial<Pick<PendingMessage, 'failure_message'>>,
  ): PendingMessage => {
    const pending: PendingMessage = {
      id: pendingTempId(delivery.client_message_id),
      room_id: roomId,
      sender_id: props.participant.id,
      blocks,
      reply_to: replyTo,
      created_at: new Date().toISOString(),
      failure_message: null,
      ...delivery,
    }
    pendingByTempId.set(pending.id, pending)
    bumpPendingRevision()
    return pending
  }

  const restorePendingMessage = (item: PendingDelivery): PendingMessage | null => {
    if (!item.outbound) return null
    const restored = { ...item, id: pendingTempId(item.client_message_id) } as PendingMessage
    pendingByTempId.set(restored.id, restored)
    bumpPendingRevision()
    return restored
  }

  const settlePendingMessage = (message: Message, clientMessageId?: string): void => {
    if (disposed || !message.id || !message.room_id) return
    const exactKey = clientMessageId ? pendingTempId(clientMessageId) : ''
    const exactPending = exactKey ? pendingByTempId.get(exactKey) : undefined
    const exactMatch = Boolean(clientMessageId && exactPending
      && exactPending.client_message_id === clientMessageId
      && exactPending.sender_id === message.sender_id
      && exactPending.room_id === message.room_id)
    const pendingKey = exactMatch
      ? exactKey
      : clientMessageId ? '' : findPendingMatch(message, pendingByTempId, props.participant.id)
    if (pendingKey) {
      const pending = pendingByTempId.get(pendingKey)
      if (pending) clearPendingDelivery(pending)
      pendingByTempId.delete(pendingKey)
      bumpPendingRevision()
    }
    mergeRoomMessage(message.room_id, message)
  }

  const refreshReactions = async (messageIds: string[]): Promise<boolean> => {
    const ids = [...new Set(messageIds.filter((id) => typeof id === 'string' && id.length > 0))]
      .slice(0, 256)
    if (ids.length === 0) return true
    const generations = new Map<string, number>()
    for (const id of ids) {
      const generation = (reactionGenerations.get(id) ?? 0) + 1
      reactionGenerations.set(id, generation)
      generations.set(id, generation)
    }
    try {
      const summaries = await api.reactionsBatch(ids)
      if (disposed) return false
      setReactionsByMessage((current) => {
        const next = { ...current }
        for (const id of ids) {
          if (reactionGenerations.get(id) !== generations.get(id)) continue
          const value = summaries && Object.prototype.hasOwnProperty.call(summaries, id)
            ? summaries[id]
            : []
          next[id] = normalizeReactionSummaries(value)
        }
        return next
      })
      return true
    } catch {
      return false
    }
  }

  const clearReactionFeedback = (messageId: string): void => {
    setReactionFeedback((current) => {
      if (!current[messageId]) return current
      const next = { ...current }
      delete next[messageId]
      return next
    })
  }

  const reactionKey = (messageId: string, emoji: string): string => `${messageId}\u0000${emoji}`

  const toggleReaction = async (message: Message, emoji: string): Promise<void> => {
    if (disposed || message.room_id !== currentRoomId() || !message.id || !emoji
      || message.deleted_at || message.recalled_at) return
    const key = reactionKey(message.id, emoji)
    if (reacting()[key]) return
    clearReactionFeedback(message.id)
    setReacting((current) => ({ ...current, [key]: true }))
    try {
      const result = await api.toggleReaction(message.id, emoji)
      if (disposed) return
      if (result.message_id !== message.id || result.emoji !== emoji
        || (result.op !== 'add' && result.op !== 'remove')) {
        throw new Error('服务器返回了无效的表情回应结果')
      }
      const synced = await refreshReactions([message.id])
      if (disposed || currentRoomId() !== message.room_id) return
      if (synced) clearReactionFeedback(message.id)
      else {
        setReactionFeedback((current) => ({
          ...current,
          [message.id]: '反应已提交，但状态同步失败；请稍后刷新。',
        }))
      }
    } catch (reason) {
      if (disposed) return
      const status = Number((reason as { status?: unknown } | null)?.status)
      if (status === 401) {
        await props.onLogout()
        return
      }
      if (status === 0 || status >= 500 || !reason || typeof reason !== 'object' || !('status' in reason)) {
        const synced = await refreshReactions([message.id])
        if (disposed || currentRoomId() !== message.room_id) return
        setReactionFeedback((current) => ({
          ...current,
          [message.id]: synced
            ? '请求结果不确定，已同步当前回应状态；请确认后再操作。'
            : '请求结果不确定且状态同步失败，请勿盲目重试。',
        }))
      } else if (currentRoomId() === message.room_id) {
        const detail = reason instanceof Error ? reason.message : '请求失败'
        setReactionFeedback((current) => ({ ...current, [message.id]: `表情回应失败：${detail}` }))
      }
    } finally {
      if (!disposed) {
        setReacting((current) => {
          const next = { ...current }
          delete next[key]
          return next
        })
      }
    }
  }

  const clearDeleteFeedback = (messageId: string): void => {
    setDeleteFeedback((current) => {
      if (!current[messageId]) return current
      const next = { ...current }
      delete next[messageId]
      return next
    })
  }

  const markMessageDeleted = (roomId: string, messageId: string, fallback?: Message): void => {
    const existing = (messagesByRoom()[roomId] ?? []).find((message) => message.id === messageId)
    const current = existing ?? fallback
    if (current) {
      mergeRoomMessage(roomId, {
        ...current,
        deleted_at: current.deleted_at ?? new Date().toISOString(),
        blocks: [],
      })
    }
    clearDeleteFeedback(messageId)
  }

  const clearRecallFeedback = (roomId: string): void => {
    setRecallFeedback((current) => {
      if (!current[roomId]) return current
      const next = { ...current }
      delete next[roomId]
      return next
    })
  }

  const refreshMessage = async (roomId: string, messageId: string): Promise<void> => {
    try {
      const fresh = await api.getMessage(messageId)
      if (disposed || fresh.id !== messageId || fresh.room_id !== roomId) return
      mergeRoomMessage(roomId, fresh)
    } catch {
      if (!disposed) {
        setRecallFeedback((current) => ({
          ...current,
          [roomId]: { type: 'error', text: '消息状态已变化，但同步失败；请重新加载消息。' },
        }))
      }
    }
  }

  const recallMessage = async (message: Message): Promise<void> => {
    const roomId = message.room_id
    if (disposed || roomId !== currentRoomId() || !message.id
      || message.deleted_at || message.recalled_at || recallingMessages()[message.id]
      || deletingMessages()[message.id]) return
    if (!window.confirm('确定撤回这条消息吗？')) return
    clearRecallFeedback(roomId)
    setRecallingMessages((current) => ({ ...current, [message.id]: true }))
    try {
      const recalled = await api.recallMessage(message.id)
      if (disposed) return
      if (recalled.id !== message.id || recalled.room_id !== roomId || !recalled.recalled_at) {
        throw new Error('服务器返回了无效的撤回结果')
      }
      mergeRoomMessage(roomId, recalled)
      clearRecallFeedback(roomId)
    } catch (reason) {
      if (disposed) return
      if ((reason as { status?: unknown } | null)?.status === 401) {
        await props.onLogout()
        return
      }
      const notice = recallErrorToast(reason)
      if (notice) {
        setRecallFeedback((current) => ({ ...current, [roomId]: notice }))
      } else {
        await refreshMessage(roomId, message.id)
      }
    } finally {
      if (!disposed) {
        setRecallingMessages((current) => {
          const next = { ...current }
          delete next[message.id]
          return next
        })
      }
    }
  }

  const deleteMessage = async (message: Message): Promise<void> => {
    const roomId = message.room_id
    if (disposed || roomId !== currentRoomId() || !message.id
      || message.sender_id !== props.participant.id
      || message.deleted_at || message.recalled_at || deletingMessages()[message.id]
      || recallingMessages()[message.id]) return
    if (!window.confirm('确定删除这条消息吗？删除后它会从房间消息中隐藏。')) return
    clearDeleteFeedback(message.id)
    setDeletingMessages((current) => ({ ...current, [message.id]: true }))

    const showFeedback = (text: string): void => {
      if (disposed || currentRoomId() !== roomId) return
      setDeleteFeedback((current) => ({ ...current, [message.id]: text }))
    }
    const reconcile = async (): Promise<void> => {
      try {
        const latest = await api.getMessage(message.id)
        if (disposed || latest.id !== message.id || latest.room_id !== roomId) return
        if (latest.deleted_at) {
          markMessageDeleted(roomId, message.id, latest)
          return
        }
        mergeRoomMessage(roomId, latest)
        showFeedback('消息仍存在，删除尚未完成；你可以重试。')
      } catch (reason) {
        if (disposed) return
        const status = Number((reason as { status?: unknown } | null)?.status)
        if (status === 401) {
          await props.onLogout()
          return
        }
        if (status === 404) {
          markMessageDeleted(roomId, message.id, message)
          return
        }
        showFeedback('删除结果无法确认；消息和本地状态均已保留，请重试。')
      }
    }

    try {
      await api.deleteMessage(message.id)
      if (disposed) return
      markMessageDeleted(roomId, message.id, message)
    } catch (reason) {
      if (disposed) return
      const status = Number((reason as { status?: unknown } | null)?.status)
      if (status === 401) {
        await props.onLogout()
        return
      }
      if (status === 404) {
        markMessageDeleted(roomId, message.id, message)
        return
      }
      if (status === 409 || status === 0 || status >= 500
        || !reason || typeof reason !== 'object' || !('status' in reason)) {
        await reconcile()
        return
      }
      const detail = reason instanceof Error ? reason.message : '请求失败'
      showFeedback(`删除消息失败：${detail}`)
    } finally {
      if (!disposed) {
        setDeletingMessages((current) => {
          const next = { ...current }
          delete next[message.id]
          return next
        })
      }
    }
  }

  const handleRoomReadError = (roomId: string, reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : '消息加载失败')
    const status = Number((reason as { status?: unknown } | null)?.status)
    if (![401, 403, 404].includes(status)) return
    setMessagesByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== roomId)))
    setDraftsByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== roomId)))
    setRooms((current) => current.filter((room) => room.id !== roomId))
    if (currentRoomId() === roomId) { resetHistory(); clearMessageEdit(); cancelReply(); attachmentQueue.clear(); setCurrentRoomId(''); setDraft(''); setThreadId(''); setOnline([]) }
    if (status === 401) void props.onLogout()
  }
  const hasUnsavedChanges = (): boolean => canvasDraftDirty()
    || threadDraftDirty() || hasUnsavedMessageEdit() || Boolean(replyToId()) || attachmentQueue.items().length > 0

  createEffect(() => { void currentRoomId(); setThreadId(''); setLocatedMessageId('') })
  const openThread = (message: Message): void => {
    if (message.room_id !== currentRoomId() || message.delivery_status || message.deleted_at || message.recalled_at) return
    if (threadDraftDirty() && !window.confirm('切换线程会丢弃尚未发送的线程草稿，是否继续？')) return
    setThreadId(message.id)
  }

  const handleFrame = (frame: ServerFrame): void => {
    if (frame.type === 'message' && frame.message?.room_id) {
      settlePendingMessage(frame.message, frame.client_message_id ?? frame.message.client_message_id)
      return
    }
    if (frame.type === 'recalled' && frame.message?.room_id) {
      mergeRoomMessage(frame.message.room_id, frame.message)
      return
    }
    if (frame.type === 'edited' && frame.event?.room_id) {
      mergeRoomMessage(frame.event.room_id, frame.event)
      return
    }
    if (frame.type === 'deleted' && frame.room_id && frame.id) {
      markMessageDeleted(frame.room_id, frame.id)
      return
    }
    if (frame.type === 'reaction' && frame.room_id && frame.message_id && frame.emoji) {
      const message = (messagesByRoom()[frame.room_id] ?? [])
        .find((item) => item.id === frame.message_id)
      if (message && !message.deleted_at && !message.recalled_at) {
        void refreshReactions([frame.message_id])
      }
      return
    }
    if (frame.type === 'presence' && frame.room_id === currentRoomId()) {
      setOnline(Array.isArray(frame.online) ? frame.online : [])
    }
  }

  const connect = (): void => {
    const token = sessionStorage.token
    if (!token) return
    const auth = {
      getRefresh: () => sessionStorage.refresh,
      setSession: (access: string, refresh: string, participantId: string) => {
        sessionStorage.set({
          access_token: access,
          refresh_token: refresh,
          participant: { id: participantId },
        })
      },
    }
    setSocketStatus('connecting')
    wsClient.connect(token, props.participant.id, {
      // Share the REST client's single-flight rotation: a reconnect that raced
      // a 401 replay must not re-present the refresh token the server already
      // blacklisted, which past the grace window revokes the whole family.
      refreshAccessToken: () => refreshWsAccessToken(
        api,
        auth,
        { me: props.participant, rotateShared: rotatedAccessTokenForReconnect },
      ),
    })
  }

  const selectRoom = (roomId: string): void => {
    if (roomId === currentRoomId()) return
    if (hasUnsavedChanges()
      && !window.confirm('切换房间会离开未保存的 Canvas、消息编辑草稿、附件或回复上下文，是否继续？')) return
    clearMessageEdit()
    cancelReply()
    activateRoom(roomId)
  }

  const locateMessage = async (messageId: string, stillActive: () => boolean = () => true): Promise<boolean> => {
    const roomId = currentRoomId()
    const message = await api.getMessage(messageId)
    if (disposed || !stillActive() || currentRoomId() !== roomId || message?.room_id !== roomId
      || message.id !== messageId || message.deleted_at || message.recalled_at || !Array.isArray(message.blocks)) return false
    mergeRoomMessage(roomId, message)
    setLocatedMessageId(messageId)
    return revealLocatedMessage(() => messageScroll, messageId, () => !disposed && stillActive() && currentRoomId() === roomId)
  }

  const createRoom = async (event: Event): Promise<void> => {
    event.preventDefault()
    const scope = workspaceId()
    const name = newRoomName().trim()
    if (creatingRoom()) return
    if (!scope || !name || new TextEncoder().encode(name).length > 128) {
      setError('请先选择工作区，并输入不超过 128 UTF-8 字节的房间名称。')
      return
    }
    setCreatingRoom(true)
    try {
      const room = await api.createRoom(newRoomKind(), name, scope)
      if (disposed || scope !== workspaceId()) return
      if (!room || typeof room.id !== 'string' || room.workspace_id !== scope) throw new Error('新房间工作区归属无效')
      const shouldSelect = !hasUnsavedChanges()
        || window.confirm('新房间已创建。切换过去会离开未保存的 Canvas、消息编辑草稿或回复上下文，是否继续？')
      setRooms((current) => [...current.filter((item) => item.id !== room.id), room])
      setNewRoomName('')
      setShowNewRoom(false)
      if (shouldSelect) {
        clearMessageEdit()
        cancelReply()
        activateRoom(room.id)
      }
    } catch (reason) {
      if (!disposed && scope === workspaceId()) setError(reason instanceof Error ? reason.message : '创建房间失败')
    } finally {
      if (!disposed) setCreatingRoom(false)
    }
  }

  const logoutManually = async (): Promise<void> => {
    disposeReliableDelivery?.()
    disposeReliableDelivery = undefined
    wsClient.close()
    pendingByTempId.clear()
    bumpPendingRevision()
    discardPersistedDeliveries(props.participant.id)
    await props.onLogout()
  }

  const queueMessage = (roomId: string, blocks: MessageBlock[], replyTo: string | null): boolean => {
    if (disposed || roomId !== currentRoomId()) return false
    if (blocks.some((block) => block.type === 'text' && typeof block.content === 'string' && new TextEncoder().encode(block.content).length > 8192)) {
      setError('每段消息文本不能超过 8192 UTF-8 字节；尚未发送，请缩短内容。')
      return false
    }
    if (pendingByTempId.size >= 50) {
      setError('待发送消息队列已满；请检查连接并处理失败消息后重试。')
      return false
    }
    const accepted = sendOptimistically(
      (clientMessageId) => wsClient.sendMessage(roomId, blocks, replyTo, clientMessageId),
      (delivery) => {
        const outbound = delivery.outbound
        if (!outbound || outbound.kind !== 'blocks') return null
        return addPendingMessage(roomId, blocks, replyTo, { ...delivery, outbound })
      },
      { kind: 'blocks', roomId, blocks, replyTo },
    )
    if (!accepted) setError('实时连接尚未建立，消息未发送。')
    else setError('')
    return !!accepted
  }
  const sendThreadReply = (text: string, rootId: string): boolean => {
    const root = messages().find((message) => message.id === rootId)
    if (!root || root.reply_to || root.deleted_at || root.recalled_at || !text.trim() || text.length > 8000) return false
    return queueMessage(currentRoomId(), [{ type: 'text', content: text.trim() }], rootId)
  }
  const openNotificationMessage = createNotificationNavigation({
    roomId: currentRoomId, workspaceId, disposed: () => disposed,
    select: (workspace, room) => selectWorkspace(workspace, { id: room, workspace_id: workspace }),
    selected: () => setWorkspaceRevision((revision) => revision + 1), locate: locateMessage,
  })

  const sendMessage = (event: Event): void => {
    event.preventDefault()
    const roomId = currentRoomId()
    const text = draft().trim()
    if (!roomId || (!text && attachmentQueue.items().length === 0) || sending() || !attachmentQueue.allReady()) return
    const blocks: MessageBlock[] = [
      ...(text ? [{ type: 'text', content: text }] : []), ...attachmentQueue.blocks(),
    ]
    if (!queueMessage(roomId, blocks, replyToId() || null)) return
    setSending(true)
    setDraft('')
    attachmentQueue.clear()
    cancelReply()
    if (sendResetTimer !== undefined) window.clearTimeout(sendResetTimer)
    sendResetTimer = window.setTimeout(() => {
      sendResetTimer = undefined
      if (!disposed) setSending(false)
    }, 250)
  }

  onMount(() => {
    disposeReliableDelivery = initReliableDelivery({
      ws: wsClient,
      getPendingMap: () => pendingByTempId,
      onCanonical: settlePendingMessage,
      onRestore: restorePendingMessage,
      onPendingChanged: bumpPendingRevision,
      onFailure: () => {},
      onNotice: () => {},
    })
    unsubscribe.push(
      wsClient.on('status', (status) => {
        if (status === 'up') setSocketStatus('online')
        else if (status === 'connecting' || status === 'wait') setSocketStatus('connecting')
        else setSocketStatus('offline')
      }),
      wsClient.on('open', joinCurrentRoom),
      wsClient.on('message', (frame) => handleFrame(frame as ServerFrame)),
      wsClient.on('auth_expired', () => {
        setSocketStatus('offline')
        setError('登录已过期，请重新登录。')
      }),
    )
    void loadRooms()
    connect()
  })

  onCleanup(() => {
    disposed = true
    roomLoadGeneration += 1
    if (sendResetTimer !== undefined) window.clearTimeout(sendResetTimer)
    for (const off of unsubscribe) off()
    disposeReliableDelivery?.()
    wsClient.close()
  })

  createEffect(() => {
    const roomId = currentRoomId()
    if (roomId) {
      setOnline([])
      void loadMessages(roomId)
    }
  })

  return (
    <div class="chat-page">
      <header class="topbar">
        <div class="brand-lockup compact">
          <div class="brand-mark">A</div>
          <div>
            <strong>Aero IM</strong>
            <span>SolidJS / Iris UI</span>
          </div>
        </div>
        <div class="topbar-actions">
          <IrisBadge tone={socketStatus() === 'online' ? 'success' : 'warning'} variant="subtle">
            {socketStatus() === 'online' ? '实时在线' : socketStatus() === 'connecting' ? '连接中' : '重连中'}
          </IrisBadge>
          <IrisAvatar name={props.participant.display_name ?? props.participant.email ?? 'A'} size={30} />
          <SessionPanel />
          <NotificationPanel participantId={props.participant.id} onOpenMessage={openNotificationMessage}
            subscribe={(event, callback) => wsClient.on(event === 'notify' ? 'msg:notify' : event, callback)} />
          <SecurityPanel onChanged={() => setWorkspaceRevision((value) => value + 1)} />
          <ProfilePanel participant={props.participant} onIdentityChanged={(identity) => props.onIdentityChanged?.(identity)} />
          <Show when={props.onToggleTheme}><IrisButton variant="ghost" size="sm" onClick={() => props.onToggleTheme?.()}>切换明暗主题</IrisButton></Show>
          <IrisButton variant="ghost" size="sm" onClick={() => void logoutManually()}>
            退出
          </IrisButton>
        </div>
      </header>

      <div class="chat-layout">
        <aside class="room-sidebar">
          <WorkspacePanel participantId={props.participant.id} workspaceId={workspaceId} refreshRevision={workspaceRevision()}
            currentRoom={selectedRoom()} onSelectWorkspace={(id, force) => selectWorkspace(id, undefined, force)}
            onOpenRoom={openDirectRoom} onMembers={rememberMembers} />
          <div class="sidebar-heading">
            <div>
              <span class="eyebrow">WORKSPACE</span>
              <h2>房间</h2>
            </div>
            <div class="feature-actions">
              <IrisButton variant="ghost" size="sm" disabled={loadingRooms()} onClick={() => void loadRooms()}>刷新房间</IrisButton>
              <IrisButton variant="outline" size="sm" aria-label="新建房间" onClick={() => setShowNewRoom(!showNewRoom())}>
                <IrisIcon name="plus" size={16} />
              </IrisButton>
            </div>
          </div>

          <Show when={showNewRoom()}>
            <form class="new-room-form" onSubmit={createRoom}>
              <IrisInput
                value={newRoomName()}
                maxlength={128}
                placeholder="房间名称"
                onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => setNewRoomName(event.currentTarget.value)}
              />
              <select value={newRoomKind()} onChange={(event) => setNewRoomKind(event.currentTarget.value as 'group' | 'channel')}>
                <option value="group">群组</option>
                <option value="channel">频道</option>
              </select>
              <IrisButton type="submit" size="sm" variant="solid" disabled={creatingRoom() || !workspaceId() || !newRoomName().trim()}>
                {creatingRoom() ? '创建中…' : '创建'}
              </IrisButton>
            </form>
          </Show>

          <Show when={!loadingRooms()} fallback={<div class="sidebar-state"><IrisSpinner size="sm" /></div>}>
            <Show when={rooms().length > 0} fallback={<div class="sidebar-state">还没有房间</div>}>
              <nav class="room-list" aria-label="房间列表">
                <For each={rooms()}>
                  {(room) => (
                    <button
                      type="button"
                      class="room-item"
                      classList={{ active: room.id === currentRoomId() }}
                      onClick={() => selectRoom(room.id)}
                    >
                      <span class="room-icon">{room.kind === 'channel' ? '#' : '◉'}</span>
                      <span class="room-copy">
                        <strong>{roomLabel(room)}</strong>
                        <small>{room.kind ?? 'group'}</small>
                      </span>
                      <Show when={(unread.counts().get(room.id) ?? 0) > 0}>
                        <IrisBadge tone="primary" variant="subtle">{unread.counts().get(room.id)}</IrisBadge>
                      </Show>
                    </button>
                  )}
                </For>
              </nav>
            </Show>
          </Show>
        </aside>

        <main class="conversation">
          <Show when={error() && !selectedRoom()}><IrisAlert tone="danger" class="inline-alert">{error()}</IrisAlert></Show>
          <Show when={selectedRoom()} fallback={<div class="empty-state">选择一个房间开始聊天</div>}>
            {(room) => (
              <>
                <ConversationHeader room={room()} participantId={props.participant.id} onLocate={locateMessage} onAccessLost={handleRoomReadError}
                  subscribe={(event, callback) => wsClient.on(event === 'open' ? event : `msg:${event}`, callback)}
                  readDisabled={unread.reading() || !unread.latestServerMessage()} onRead={() => void unread.markRead()}
                  readNotice={unread.notice()} readError={unread.error()} />

                <Show when={error()}>
                  <IrisAlert tone="danger" class="inline-alert">{error()}</IrisAlert>
                </Show>
                <Show when={recallFeedback()[currentRoomId()]}>
                  <IrisAlert
                    tone={recallFeedback()[currentRoomId()]?.type === 'info' ? 'info' : 'danger'}
                    class="inline-alert recall-feedback"
                    role="status"
                  >
                    {recallFeedback()[currentRoomId()]?.text}
                  </IrisAlert>
                </Show>

                <CanvasPanel
                  roomId={() => currentRoomId()}
                  ws={wsClient}
                  participantId={props.participant.id}
                  onDraftStateChange={setCanvasDraftDirty}
                />

                <section ref={messageScroll} class="message-scroll" aria-live="polite">
                  <Show when={canLoadOlder()}>
                    <IrisButton type="button" size="sm" variant="outline" disabled={loadingOlder()}
                      onClick={() => void loadOlder()}>{loadingOlder() ? '正在加载历史…' : '加载更早消息'}</IrisButton>
                  </Show>
                  <Show when={olderError()}><p class="feature-error" role="alert">{olderError()}</p></Show>
                  <Show when={!loadingMessages()} fallback={<div class="empty-state"><IrisSpinner /></div>}>
                    <Show when={messages().length > 0} fallback={<div class="empty-state">暂无消息，发起第一条消息吧。</div>}>
                      <For each={messages()}>
                        {(message) => (
                          <MessageRow
                            message={message}
                            participant={props.participant}
                            participantName={nameForParticipant}
                            isEditing={() => editingMessageId() === message.id}
                            editDraft={editDraft}
                            editOriginal={editOriginal}
                            editSaving={editSaving}
                            editError={editError}
                            editConflict={editConflict}
                            isRecalling={() => Boolean(recallingMessages()[message.id])}
                            isDeleting={() => Boolean(deletingMessages()[message.id])}
                            deleteFeedback={() => deleteFeedback()[message.id]}
                            reactions={() => reactionsByMessage()[message.id] ?? []}
                            isReacting={(emoji) => Boolean(reacting()[reactionKey(message.id, emoji)])}
                            reactionFeedback={() => reactionFeedback()[message.id]}
                            deliveryStatus={() => {
                              pendingRevision()
                              return message.delivery_status
                            }}
                            failureMessage={() => {
                              pendingRevision()
                              return message.failure_message
                            }}
                            persistenceWarning={() => {
                              pendingRevision()
                              return Boolean((message as Message & { persistence_warning?: boolean }).persistence_warning)
                            }}
                            clientMessageId={() => message.client_message_id}
                            replyParent={replyParent}
                            onBeginEdit={beginMessageEdit}
                            onRecall={(target) => void recallMessage(target)}
                            onDelete={(target) => void deleteMessage(target)}
                            onBeginReply={beginReply}
                            onOpenThread={openThread}
                            located={message.id === locatedMessageId()}
                            onToggleReaction={(target, emoji) => void toggleReaction(target, emoji)}
                            onRetryDelivery={(clientMessageId) => { retryPendingMessage(clientMessageId) }}
                            onEditDraftChange={setEditDraft}
                            onEditSubmit={(event, target) => void saveMessageEdit(event, target)}
                            onLoadLatest={loadLatestEditVersion}
                            onRebase={rebaseEditOnLatestVersion}
                            onCancelEdit={clearMessageEdit}
                          />
                        )}
                      </For>
                    </Show>
                  </Show>
                </section>

                <AttachmentQueueView queue={attachmentQueue} disabled={!workspaceId() || !currentRoomId()} />
                <MessageComposer draft={draft} replyId={replyToId} replyTarget={replyTarget} participantName={nameForParticipant}
                  disabled={(!draft().trim() && attachmentQueue.items().length === 0) || sending() || !attachmentQueue.allReady()}
                  onChange={setDraft} onSubmit={sendMessage} onCancelReply={cancelReply} />
              </>
            )}
          </Show>
        </main>

        <aside class="presence-sidebar">
          <div class="sidebar-heading">
            <div>
              <span class="eyebrow">PRESENCE</span>
              <h2>在线成员</h2>
            </div>
            <IrisBadge tone="neutral" variant="subtle">{online().length}</IrisBadge>
          </div>
          <Show when={online().length > 0} fallback={<p class="muted">加入房间后显示在线成员</p>}>
            <ul class="presence-list">
              <For each={online()}>
                {(id) => <li><span class="online-dot" />{nameForParticipant(id)}</li>}
              </For>
            </ul>
          </Show>
        </aside>
        <ThreadPanel roomId={currentRoomId} selectedId={threadId} messages={messages} ingest={(room, rows) => {
          if (room === currentRoomId()) ingestHistory(room, rows)
        }} participantName={nameForParticipant} onClose={() => setThreadId('')} onSend={sendThreadReply}
          onRetry={retryPendingMessage} onDraftChange={setThreadDraftDirty}
          onAccessLost={(status) => handleRoomReadError(currentRoomId(), new ApiError(status, null, '房间访问权限已变化，已清理显示缓存。'))}
          subscribe={(event, callback) => wsClient.on(event, callback)} />
      </div>
    </div>
  )
}
