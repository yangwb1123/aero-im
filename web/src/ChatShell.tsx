import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
  untrack,
  type JSX,
} from 'solid-js'
import {
  IrisAlert,
  IrisAvatar,
  IrisBadge,
  IrisButton,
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
  type Room,
} from './api'
import { CanvasPanel } from './CanvasPanel'
import { SessionPanel } from './features/settings/SessionPanel'
import { SecurityPanel } from './features/settings/SecurityPanel'
import { ProfilePanel } from './features/settings/ProfilePanel'
import { ParticipantCardDialog } from './features/identity/ParticipantCardDialog'
import { isUlid } from './core/api/validation'
import { EMPTY_COMPOSER_DRAFT, MessageComposer, type ComposerDraft } from './features/messaging/MessageComposer'
import { readScopePreference, saveScopePreference } from './core/cache/scope_preference'
import { ConversationHeader } from './features/messaging/ConversationHeader'
import { DirectCallActions, DirectCallPanel } from './features/calls/DirectCallPanel'
import { GroupCallActions, GroupCallPanel } from './features/calls/GroupCallPanel'
import { createCallMediaOwner } from './features/calls/callMediaOwner'
import { createCallDeviceSelection } from './features/calls/callDeviceSelection'
import { createDirectCall } from './features/calls/createDirectCall'
import { createGroupCall } from './features/calls/createGroupCall'
import { readDirectCallConfig, readDirectCallPeer } from './features/calls/directCallConfig'
import { canSourceTask, taskTitleFromMessage, type MessageTaskSource } from './features/collaboration/messageTaskSource'
import { ConversationWelcome } from './features/messaging/ConversationWelcome'
import { ThreadPanel } from './features/threads/ThreadPanel'
import { PublicLivePanel } from './features/live/PublicLivePanel'
import { CreatorLivePanel } from './features/live/CreatorLivePanel'
import { WorkspaceSearchPanel } from './features/research/WorkspaceSearchPanel'
import { NotificationPanel } from './features/notifications/NotificationPanel'
import { NotificationPreferencesPanel } from './features/notifications/NotificationPreferencesPanel'
import { createNotificationNavigation } from './features/notifications/navigation'
import { bindAccountScope } from './core/auth/account_scope'
import { WorkspaceSidebar } from './features/workspace/WorkspaceSidebar'
import { createNavigationDrawer } from './core/ui/createNavigationDrawer'
import { mergeRoomMessages, newestRoomMessage } from './room_state'
import { MessageTimeline } from './features/messaging/MessageTimeline'
import { createMessageActions } from './features/messaging/createMessageActions'
import { ConnectionBadge, ConnectionBanner } from './features/messaging/ConnectionBanner'
import { DeliveryCacheBanner } from './features/messaging/DeliveryCacheBanner'
import { createConnectionState } from './core/realtime/createConnectionState'
import { summarizePendingForRoom } from './features/messaging/pending_summary'
import { participantLabel } from './message_format'
import { createMessageEditing } from './features/messaging/createMessageEditing'
import { createRoomHistory } from './features/messaging/createRoomHistory'
import { createHistoryRevalidation, validatedHistoryRows } from './features/messaging/createHistoryRevalidation'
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

export function ChatShell(props: ChatShellProps): JSX.Element {
  onCleanup(bindAccountScope(props.participant.id))
  const navigation = createNavigationDrawer()
  const [workspaceRevision, setWorkspaceRevision] = createSignal(0)
  const [rooms, setRooms] = createSignal<Room[]>([])
  const [workspaceId, setWorkspaceId] = createSignal('')
  const [participantNames, setParticipantNames] = createSignal<Record<string, string>>({})
  const [draftsByRoom, setDraftsByRoom] = createSignal<Record<string, ComposerDraft>>({})
  const [creatingRoom, setCreatingRoom] = createSignal(false)
  const [roomCreationError, setRoomCreationError] = createSignal('')
  createEffect(() => { workspaceId(); setRoomCreationError('') })
  const [currentRoomId, setCurrentRoomId] = createSignal('')
  const [identityTarget, setIdentityTarget] = createSignal<Readonly<{ id: string; scope: string; returnFocus?: HTMLElement }>>()
  const identityScope = (): string => `${props.participant.id}:${workspaceId()}:${currentRoomId()}`
  const viewParticipant = (id: string, returnFocus?: HTMLElement): void => {
    if (isUlid(id)) setIdentityTarget(Object.freeze({ id, scope: identityScope(), returnFocus }))
  }
  createEffect(() => { if (identityTarget()?.scope !== identityScope()) setIdentityTarget(undefined) })
  const attachmentQueue = createAttachmentQueue({ currentRoomId, workspaceId })
  const [messagesByRoom, setMessagesByRoom] = createSignal<Record<string, Message[]>>({})
  const [replyToId, setReplyToId] = createSignal('')
  const [threadId, setThreadId] = createSignal('')
  const [locatedMessageId, setLocatedMessageId] = createSignal('')
  const [liveArrival, setLiveArrival] = createSignal<Readonly<{ roomId: string; messageId: string }> | undefined>(undefined)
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
  const [draft, setDraft] = createSignal<ComposerDraft>(EMPTY_COMPOSER_DRAFT)
  const hasDraftContent = (): boolean => Boolean(draft().text.trim()) || draft().mentions.length > 0
  const [loadingRooms, setLoadingRooms] = createSignal(true)
  const [roomLoadFailed, setRoomLoadFailed] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  const [error, setError] = createSignal('')
  const [canvasDraftDirty, setCanvasDraftDirty] = createSignal(false)
  const editing = createMessageEditing({
    participantId: props.participant.id,
    currentRoomId,
    mergeRoomMessage: (roomId, message) => mergeRoomMessage(roomId, message),
    onLogout: () => props.onLogout(),
  })
  const { hasUnsavedMessageEdit, clearMessageEdit } = editing
  const messageActions = createMessageActions({
    participantId: props.participant.id, scope: () => `${props.participant.id}:${workspaceId()}`, currentRoomId, messagesByRoom,
    mergeRoomMessage: (roomId, message) => mergeRoomMessage(roomId, message), onLogout: () => props.onLogout(),
  })
  const { refreshReactions, markMessageDeleted, recallFeedback } = messageActions
  const wsClient = new WsClient({ cursorScope: 'cache', directCall: true, groupCall: true, publicLiveView: true })
  const [cacheState, setCacheState] = createSignal('initializing')
  const [cacheReady, setCacheReady] = createSignal(false)
  // A new volatile cache owner is not the same authority even when the room and
  // thread IDs are unchanged. `lost` fences the old owner; `initializing` marks
  // the new one so old private snapshots/reads can never be adopted.
  const [cacheOwnerEpoch, setCacheOwnerEpoch] = createSignal(0)
  const abandonMessageCache = (): void => { wsClient.invalidateDeliveryCache() }
  const connection = createConnectionState({ subscribe: (event, callback) => wsClient.on(event, callback), retryConnection: () => wsClient.retryConnection() })
  const pendingSummary = createMemo(() => { pendingRevision(); return summarizePendingForRoom(pendingByTempId.values(), currentRoomId()) })
  let roomOpenEpoch = 0
  const historyScope = (): string => `${identityScope()}:${roomOpenEpoch}:${cacheOwnerEpoch()}`
  const [taskFromMessage, setTaskFromMessage] = createSignal<MessageTaskSource>()
  let taskSourceRequest: AbortController | undefined
  createEffect(() => {
    historyScope()
    taskSourceRequest?.abort()
    taskSourceRequest = undefined
    setTaskFromMessage(undefined)
  })
  onCleanup(() => taskSourceRequest?.abort())
  const unread = createUnread({
    participantId: props.participant.id, owner: () => props.participant.id, workspaceId, roomEpoch: () => roomOpenEpoch,
    currentRoomId,
    messages: () => messagesByRoom()[currentRoomId()] ?? [],
    subscribe: (event, callback) => wsClient.on(event === 'message' || event === 'open' ? event : `msg:${event}`, callback),
    onAccessLost: (roomId, status) => handleRoomReadError(roomId,
      new ApiError(status, null, '房间访问权限已变化，已清理该房间显示缓存。')),
  })
  let messageScroll: HTMLElement | undefined
  const revalidation = createHistoryRevalidation({
    scope: historyScope, roomId: currentRoomId,
    messages: (roomId) => messagesByRoom()[roomId] ?? [],
    apply: (roomId, sent, received) => applyHistoryRevalidation(roomId, sent, received),
    onAccessLost: (roomId, reason) => handleRoomReadError(roomId, reason),
  })
  const {
    loadingMessages, loadingOlder, refreshingMessages, canLoadOlder, olderError, historyError, loadMessages, loadOlder, refreshMessages, reset: resetHistory,
  } = createRoomHistory({
    currentRoomId,
    scope: historyScope,
    joinRoom: (roomId) => { setError(''); wsClient.joinRoom(roomId) },
    ingest: (roomId, history) => ingestHistory(roomId, history),
    beforePrepend: () => preserveHistoryAnchor(messageScroll, currentRoomId(), currentRoomId),
    afterRefresh: (roomId, rows) => revalidation.start(roomId, rows),
    onError: (roomId, reason) => handleRoomReadError(roomId, reason),
  })
  const unsubscribe: Array<() => void> = []
  let roomLoadGeneration = 0
  let disposeReliableDelivery: (() => void) | undefined
  let sendResetTimer: number | undefined
  let disposed = false

  const selectedRoom = (): Room | undefined =>
    rooms().find((room) => room.id === currentRoomId())
  const callMediaOwner = createCallMediaOwner()
  const callDevices = createCallDeviceSelection(() => props.participant.id)
  const callRoom = () => {
    const room = selectedRoom()
    return room ? { id: room.id, kind: room.kind ?? undefined } : undefined
  }
  const directCall = createDirectCall({ actor: () => props.participant.id,
    room: callRoom, socket: wsClient, mediaOwner: callMediaOwner, devices: callDevices, readPeer: readDirectCallPeer, readConfig: readDirectCallConfig })
  const groupCall = createGroupCall({ actor: () => props.participant.id,
    room: () => cacheReady() ? callRoom() : undefined,
    socket: wsClient, mediaOwner: callMediaOwner, devices: callDevices, readConfig: readDirectCallConfig })

  const replyTarget = (): Message | undefined => {
    const replyId = replyToId()
    return replyId ? (messagesByRoom()[currentRoomId()] ?? []).find((message) => message.id === replyId) : undefined
  }

  const replyParent = (message: Message): Message | undefined => {
    const replyId = message.reply_to
    return replyId ? (messagesByRoom()[message.room_id] ?? []).find((item) => item.id === replyId) : undefined
  }

  const beginReply = (message: Message): void => {
    if (message.room_id !== currentRoomId() || message.deleted_at || message.recalled_at || message.cache_unavailable) return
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
    roomOpenEpoch += 1
    if (previous) setDraftsByRoom((current) => ({ ...current, [previous]: draft() }))
    setDraft(draftsByRoom()[roomId] ?? EMPTY_COMPOSER_DRAFT)
    setCurrentRoomId(roomId)
    if (workspaceId()) saveScopePreference(props.participant.id, workspaceId(), roomId || undefined)
  }

  const loadRooms = async (preferredRoomId?: string): Promise<boolean> => {
    const scope = workspaceId()
    const generation = ++roomLoadGeneration
    setLoadingRooms(true)
    setRoomLoadFailed(false)
    setError('')
    try {
      const result = scope ? await api.listRooms(scope) : await api.listRooms()
      if (disposed || generation !== roomLoadGeneration || workspaceId() !== scope) return false
      if (!Array.isArray(result) || !result.every((room) => room && typeof room.id === 'string'
        && (!scope || room.workspace_id === scope))) throw new Error('房间响应格式或工作区归属无效')
      const accessible = new Set(result.map((room) => room.id))
      const unknown = unread.unknownTarget()
      if (unknown && unknown.workspace === scope && !accessible.has(unknown.roomId)) unread.forgetUnknownForRoom(unknown.roomId)
      if (Object.entries(messagesByRoom()).some(([id, rows]) => rows.length > 0 && !accessible.has(id))) abandonMessageCache()
      setMessagesByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => accessible.has(id))))
      setDraftsByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => accessible.has(id))))
      if (currentRoomId() && !accessible.has(currentRoomId())) {
        resetHistory(); clearMessageEdit(); cancelReply(); attachmentQueue.clear()
        roomOpenEpoch += 1
        setCurrentRoomId(''); setDraft(EMPTY_COMPOSER_DRAFT); setOnline([])
      }
      setRooms(result)
      const saved = readScopePreference(props.participant.id)
      const desired = preferredRoomId ?? (currentRoomId() || (saved?.workspace_id === scope ? saved.room_id : undefined)) ?? ''
      activateRoom(result.some((room) => room.id === desired) ? desired : result[0]?.id ?? '')
      if (scope) saveScopePreference(props.participant.id, scope, currentRoomId() || undefined)
      return !preferredRoomId || currentRoomId() === preferredRoomId
    } catch (reason) {
      if (!disposed && generation === roomLoadGeneration && workspaceId() === scope) {
        setRoomLoadFailed(true)
        if (reason instanceof ApiError && (reason.status === 403 || reason.status === 404)) {
          abandonMessageCache()
          resetHistory(); clearMessageEdit(); cancelReply(); attachmentQueue.clear()
          roomOpenEpoch += 1
          setCurrentRoomId(''); setDraft(EMPTY_COMPOSER_DRAFT); setDraftsByRoom({}); setRooms([])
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
    if (!force && (hasUnsavedChanges() || hasDraftContent())
      && !window.confirm('切换工作区或私聊会离开未保存的 Canvas、编辑或发送草稿（含附件），是否继续？')) return false
    clearMessageEdit()
    cancelReply()
    if (force) navigation.close()
    if (id !== workspaceId()) {
      if (Object.values(messagesByRoom()).some((rows) => rows.length > 0)) abandonMessageCache()
      resetHistory()
      roomOpenEpoch += 1
      setCurrentRoomId('')
      setDraft(EMPTY_COMPOSER_DRAFT)
      setDraftsByRoom({})
      setMessagesByRoom({})
      setParticipantNames({})
      setRooms([])
      setOnline([])
      setWorkspaceId(id)
    }
    const ready = await loadRooms(targetRoom?.id)
    if (ready && !navigation.layered()) navigation.close()
    return ready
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

  const applyHistoryRevalidation = (roomId: string, sent: Map<string, Message>, received: Map<string, Message>, preserveScroll = true): string[] => {
    const cached = messagesByRoom()[roomId] ?? []
    const changes = new Map<string, Message>()
    const retry: string[] = []
    for (const row of cached) {
      if (!sent.has(row.id) || row.deleted_at) continue
      if (sent.get(row.id) !== row) {
        retry.push(row.id)
        continue
      }
      const incoming = received.get(row.id)
      if (!incoming) {
        if (!row.cache_unavailable) changes.set(row.id, {
          id: row.id, room_id: roomId, sender_id: '', created_at: row.created_at,
          version: row.version, blocks: [], cache_unavailable: true,
        })
        continue
      }
      const baseline = row.cache_unavailable ? { ...row, cache_unavailable: undefined } : row
      if (newestRoomMessage(baseline, incoming) !== incoming) retry.push(row.id)
      else if (JSON.stringify(row) !== JSON.stringify(incoming)) changes.set(row.id, incoming)
    }
    if (!changes.size) return retry

    const scope = historyScope()
    const restore = preserveScroll ? preserveHistoryAnchor(messageScroll, roomId, () => historyScope() === scope ? currentRoomId() : '') : undefined
    setMessagesByRoom((current) => ({ ...current, [roomId]: cached.map((row) => changes.get(row.id) ?? row) }))
    const unavailable = (id: string): boolean => {
      const row = changes.get(id)
      return !!(row?.cache_unavailable || row?.recalled_at)
    }
    if (unavailable(editing.editingMessageId())) clearMessageEdit()
    if (unavailable(replyToId())) cancelReply()
    if (unavailable(threadId())) setThreadId('')
    if (unavailable(locatedMessageId())) setLocatedMessageId('')
    restore?.()
    return retry
  }

  const taskSourceAvailable = (source: MessageTaskSource): boolean => source.scope === historyScope()
    && source.roomId === currentRoomId()
    && (source.expiresAt == null || Date.parse(source.expiresAt) > Date.now())
    && canSourceTask(messagesByRoom()[source.roomId]?.find((row) => row.id === source.messageId), source.roomId)

  const beginTaskFromMessage = async (message: Message, trigger: HTMLButtonElement): Promise<void> => {
    const roomId = currentRoomId()
    const cached = messagesByRoom()[roomId]?.find((row) => row.id === message.id)
    if (!canSourceTask(cached, roomId)) return
    const scope = historyScope()
    taskSourceRequest?.abort()
    const request = new AbortController()
    taskSourceRequest = request
    const active = (): boolean => !disposed && taskSourceRequest === request && scope === historyScope()
      && trigger.isConnected && !trigger.closest('[inert]')
    setError('')
    try {
      const value = await api.revalidateRoomMessages(roomId, [cached.id], request.signal)
      if (!active()) return
      const found = validatedHistoryRows(value, roomId, [cached.id])
      const fresh = found.get(cached.id)
      if (messagesByRoom()[roomId]?.find((row) => row.id === cached.id) !== cached) {
        setError('消息状态已变化，请重新选择来源。')
        return
      }
      if (!canSourceTask(fresh, roomId)) {
        applyHistoryRevalidation(roomId, new Map([[cached.id, cached]]), found)
        setError('原消息已不可用，未开始创建任务。')
        return
      }
      setTaskFromMessage({ roomId, messageId: fresh.id, scope, title: taskTitleFromMessage(fresh), expiresAt: fresh.expires_at })
    } catch (reason) {
      if (!active()) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) handleRoomReadError(roomId, reason)
      else setError('无法核对来源消息，请重试。')
    } finally {
      if (taskSourceRequest === request) taskSourceRequest = undefined
    }
  }

  const mergeRoomMessage = (roomId: string, incoming: Message): void => {
    // The unique WS is global: every canonically authorized replay must be
    // retained by this cache owner, not silently skipped for another UI room.
    if (disposed || incoming.room_id !== roomId) return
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

  const settlePendingMessage = (message: Message, clientMessageId?: string): boolean => {
    if (disposed || !message.id || !message.room_id) return false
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
    return Boolean(pendingKey)
  }

  const handleRoomReadError = (roomId: string, reason: unknown): void => {
    // A late failure for a room the user already left must still clear that
    // room's cache, but must not repaint an unrelated current room's alert.
    if (currentRoomId() === roomId) setError(reason instanceof Error ? reason.message : '消息加载失败')
    const status = Number((reason as { status?: unknown } | null)?.status)
    if (![401, 403, 404].includes(status)) return
    directCall.onAccessLost(roomId)
    groupCall.onAccessLost(roomId)
    abandonMessageCache()
    setMessagesByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== roomId)))
    setDraftsByRoom((current) => Object.fromEntries(Object.entries(current).filter(([id]) => id !== roomId)))
    setRooms((current) => current.filter((room) => room.id !== roomId))
    unread.forgetUnknownForRoom(roomId)
    if (currentRoomId() === roomId) {
      resetHistory(); clearMessageEdit(); cancelReply(); attachmentQueue.clear()
      roomOpenEpoch += 1
      setCurrentRoomId(''); setDraft(EMPTY_COMPOSER_DRAFT); setThreadId(''); setOnline([])
    }
    if (status === 401) void props.onLogout()
  }
  const hasUnsavedChanges = (): boolean => canvasDraftDirty()
    || threadDraftDirty() || hasUnsavedMessageEdit() || Boolean(replyToId()) || attachmentQueue.items().length > 0

  createEffect(() => { void currentRoomId(); setThreadId(''); setLocatedMessageId('') })
  const openThread = (message: Message): void => {
    if (message.room_id !== currentRoomId() || message.delivery_status || message.deleted_at || message.recalled_at || message.cache_unavailable) return
    if (threadDraftDirty() && !window.confirm('切换线程会丢弃尚未发送的线程草稿，是否继续？')) return
    setThreadId(message.id)
  }

  const handleFrame = (frame: ServerFrame): boolean => {
    if (disposed || cacheState() === 'lost') return false
    if (frame.type === 'message') {
      if (typeof frame.message?.room_id !== 'string' || !frame.message.room_id || frame.message.room_id.length > 128
        || typeof frame.message.id !== 'string' || !frame.message.id || frame.message.id.length > 128
        || typeof frame.message.sender_id !== 'string' || !frame.message.sender_id || !Array.isArray(frame.message.blocks)) return false
      const incoming = frame.message
      const known = (messagesByRoom()[incoming.room_id] ?? []).some((item) => item.id === incoming.id)
      const settled = settlePendingMessage(incoming, frame.client_message_id ?? incoming.client_message_id)
      // The unique WS path is the only source of live-arrival announcements. A
      // duplicate/replayed id, our own optimistic ACK, an edit/delete or a frame
      // for another room is not a new arrival in the visible timeline.
      if (!settled && !known && incoming.room_id === currentRoomId()
        && !incoming.deleted_at && !incoming.recalled_at && !incoming.delivery_status) {
        setLiveArrival({ roomId: incoming.room_id, messageId: incoming.id })
      }
      return true
    }
    if (frame.type === 'recalled' && frame.message?.room_id) {
      mergeRoomMessage(frame.message.room_id, frame.message)
      return true
    }
    if (frame.type === 'edited' && frame.event?.room_id) {
      mergeRoomMessage(frame.event.room_id, frame.event)
      return true
    }
    if (frame.type === 'deleted' && frame.room_id && frame.id) {
      markMessageDeleted(frame.room_id, frame.id)
      return true
    }
    if (frame.type === 'reaction' && frame.room_id && frame.message_id && frame.emoji) {
      const message = (messagesByRoom()[frame.room_id] ?? [])
        .find((item) => item.id === frame.message_id)
      if (message && !message.deleted_at && !message.recalled_at) {
        void refreshReactions([frame.message_id])
      }
      return true
    }
    if (frame.type === 'presence' && frame.room_id === currentRoomId()) {
      setOnline(Array.isArray(frame.online) ? frame.online : [])
    }
    return true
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

  const selectRoom = (roomId: string): boolean => {
    if (!rooms().some((room) => room.id === roomId)) return false
    if (roomId === currentRoomId()) return true
    if (hasUnsavedChanges()
      && !window.confirm('切换房间会离开未保存的 Canvas、消息编辑草稿、附件或回复上下文，是否继续？')) return false
    clearMessageEdit()
    cancelReply()
    activateRoom(roomId)
    return true
  }

  let locateGeneration = 0
  let lastInteractionTarget: HTMLElement | undefined
  const rememberInteraction = (event: Event): void => {
    if (event.target instanceof HTMLElement) lastInteractionTarget = event.target
  }
  const locateOrigin = (): HTMLElement | undefined => {
    // The click that started this locate is the only reliable panel-instance
    // signal available without changing the typed panel props. Keyboard Enter
    // and Space also emit a click on the activated control. If no connected
    // interaction target can be confirmed, the locate is not treated as active.
    return lastInteractionTarget?.isConnected ? lastInteractionTarget : undefined
  }
  const locateMessage = async (messageId: string, stillActive?: () => boolean, explicitOrigin?: HTMLElement): Promise<boolean> => {
    const generation = ++locateGeneration
    const roomId = currentRoomId()
    const roomEpoch = roomOpenEpoch
    const cacheEpoch = cacheOwnerEpoch()
    const cachedAtRequest = messagesByRoom()[roomId]?.find((row) => row.id === messageId)
    const origin = explicitOrigin ?? locateOrigin()
    const originInstance = origin?.closest<HTMLElement>('[role="dialog"]') ?? origin
    // A closed dialog unmounts its content, so its concrete DOM instance is a UI
    // cancel fence. It never replaces the server authorization check, and a
    // successor locate or room/cache-owner change invalidates this generation.
    const currentOwner = (): boolean => !disposed && generation === locateGeneration
      && currentRoomId() === roomId && roomOpenEpoch === roomEpoch && cacheOwnerEpoch() === cacheEpoch
      && (!stillActive || stillActive()) && Boolean(originInstance?.isConnected)
      && (!explicitOrigin || explicitOrigin.isConnected)
    if (!currentOwner()) return false
    const message = await api.getMessage(messageId)
    if (!currentOwner() || message?.room_id !== roomId || message.id !== messageId
      || message.deleted_at || message.recalled_at || !Array.isArray(message.blocks)) return false
    if (cachedAtRequest?.cache_unavailable) {
      applyHistoryRevalidation(roomId, new Map([[messageId, cachedAtRequest]]), new Map([[messageId, message]]), false)
    } else mergeRoomMessage(roomId, message)
    if (!currentOwner() || messagesByRoom()[roomId]?.some((row) => row.id === messageId && row.cache_unavailable)) return false
    setLocatedMessageId(messageId)
    return revealLocatedMessage(() => messageScroll, messageId,
      () => currentOwner() && locatedMessageId() === messageId)
  }
  // A room or volatile-cache owner change invalidates both the late read and the
  // explicit keyboard landing point even when the same room/message IDs return.
  // A room switch also drops the previous room's pending live arrival so it
  // cannot be re-announced if the user later returns to that room.
  let locatedRoom = currentRoomId()
  createEffect(() => {
    const room = currentRoomId()
    if (room !== locatedRoom) { locatedRoom = room; setLiveArrival(undefined) }
    cacheOwnerEpoch()
    setLocatedMessageId('')
  })

  const createRoom = async (kind: 'group' | 'channel', input: string): Promise<boolean> => {
    const scope = workspaceId()
    const name = input.trim()
    if (creatingRoom()) return false
    setRoomCreationError('')
    if (!scope || !name || new TextEncoder().encode(name).length > 128) {
      setRoomCreationError('请先选择工作区，并输入不超过 128 UTF-8 字节的房间名称。')
      setError(roomCreationError())
      return false
    }
    setCreatingRoom(true)
    try {
      const room = await api.createRoom(kind, name, scope)
      if (disposed || scope !== workspaceId()) return false
      if (!room || typeof room.id !== 'string' || room.workspace_id !== scope) throw new Error('新房间工作区归属无效')
      const shouldSelect = !hasUnsavedChanges()
        || window.confirm('新房间已创建。切换过去会离开未保存的 Canvas、消息编辑草稿或回复上下文，是否继续？')
      setRooms((current) => [...current.filter((item) => item.id !== room.id), room])
      if (shouldSelect) {
        clearMessageEdit()
        cancelReply()
        activateRoom(room.id)
        navigation.close()
      }
      return true
    } catch (reason) {
      if (!disposed && scope === workspaceId()) {
        setRoomCreationError(reason instanceof Error ? reason.message : '创建房间失败')
        setError(roomCreationError())
      }
      return false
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
    if (!root || root.reply_to || root.deleted_at || root.recalled_at || root.cache_unavailable || !text.trim() || text.length > 8000) return false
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
    const { text: body, mentions } = draft()
    const text = body.trim()
    if (!roomId || (!hasDraftContent() && attachmentQueue.items().length === 0) || sending() || !attachmentQueue.allReady()) return
    const blocks: MessageBlock[] = [
      ...mentions.map((member) => ({ type: 'mention', participant: member.id })),
      ...(text ? [{ type: 'text', content: text }] : []), ...attachmentQueue.blocks(),
    ]
    if (!queueMessage(roomId, blocks, replyToId() || null)) return
    setSending(true)
    setDraft(EMPTY_COMPOSER_DRAFT)
    attachmentQueue.clear()
    cancelReply()
    if (sendResetTimer !== undefined) window.clearTimeout(sendResetTimer)
    sendResetTimer = window.setTimeout(() => {
      sendResetTimer = undefined
      if (!disposed) setSending(false)
    }, 250)
  }

  onMount(() => {
    document.addEventListener('pointerdown', rememberInteraction, true)
    document.addEventListener('click', rememberInteraction, true)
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
      wsClient.on('cache_state', (state: string) => {
        if (state === 'lost' || state === 'initializing') setCacheOwnerEpoch((epoch) => epoch + 1)
        setCacheState(state)
        setCacheReady(state === 'ready')
      }),
      wsClient.on('accepted_ready', () => {
        joinCurrentRoom()
        // Reuse the history reader: a resumed transport is not an access/sync proof.
        if (connection.recoveries() > 0) void refreshMessages(true)
      }),
      wsClient.on('message', (frame) => handleFrame(frame as ServerFrame)),
      wsClient.on('auth_expired', () => {
        setError('登录已过期，请重新登录。')
      }),
    )
    void loadRooms()
    connect()
  })

  onCleanup(() => {
    disposed = true
    document.removeEventListener('pointerdown', rememberInteraction, true)
    document.removeEventListener('click', rememberInteraction, true)
    roomLoadGeneration += 1
    roomOpenEpoch += 1
    if (sendResetTimer !== undefined) window.clearTimeout(sendResetTimer)
    for (const off of unsubscribe) off()
    disposeReliableDelivery?.()
    wsClient.close()
  })

  createEffect(() => {
    const roomId = currentRoomId()
    if (roomId) {
      setOnline([])
      untrack(() => { void loadMessages(roomId) })
    }
  })

  return (
    <div class="chat-page">
      <header class="topbar" inert={navigation.active()}>
        <button type="button" class="mobile-navigation-trigger" ref={navigation.setTrigger} aria-label="工作区与房间导航"
          aria-controls={navigation.contentId} aria-expanded={navigation.active()} aria-haspopup="dialog" onClick={() => navigation.open()}>
          工作区与房间
        </button>
        <div class="brand-lockup compact">
          <div class="brand-mark">A</div>
          <div>
            <strong>Aero IM</strong>
            <span>团队沟通与 AI 协作</span>
          </div>
        </div>
        <div class="topbar-actions">
          <ConnectionBadge state={connection} />
          <IrisAvatar name={props.participant.display_name ?? props.participant.email ?? 'A'} size={30} />
          <SessionPanel />
          <NotificationPreferencesPanel participantId={props.participant.id} onAuthError={() => void props.onLogout()} />
          <NotificationPanel participantId={props.participant.id} onOpenMessage={openNotificationMessage}
            subscribe={(event, callback) => wsClient.on(event === 'notify' ? 'msg:notify' : event, callback)} />
          <WorkspaceSearchPanel participantId={props.participant.id} workspaceId={workspaceId()}
            roomName={(roomId) => rooms().find((room) => room.id === roomId)?.name ?? ''}
            onLocate={(target, origin, stillActive) => openNotificationMessage(target.messageId, target.roomId, stillActive,
              { expectedWorkspace: target.workspaceId, origin })} />
          <PublicLivePanel participantId={props.participant.id} socket={wsClient} />
          <CreatorLivePanel participantId={props.participant.id} />
          <SecurityPanel onChanged={() => setWorkspaceRevision((value) => value + 1)} />
          <ProfilePanel participant={props.participant} onIdentityChanged={(identity) => props.onIdentityChanged?.(identity)} />
          <Show when={props.onToggleTheme}><IrisButton variant="ghost" size="sm" onClick={() => props.onToggleTheme?.()}>切换明暗主题</IrisButton></Show>
          <IrisButton variant="ghost" size="sm" onClick={() => void logoutManually()}>
            退出
          </IrisButton>
        </div>
      </header>

      <div class="chat-layout">
        <WorkspaceSidebar participantId={props.participant.id} workspaceId={workspaceId} refreshRevision={workspaceRevision()}
          currentRoom={selectedRoom()} rooms={rooms()} counts={unread.counts()} loading={loadingRooms()} creating={creatingRoom()} creationError={roomCreationError()}
          navigation={navigation} onRefresh={() => void loadRooms()} onSelectRoom={selectRoom} onCreateRoom={createRoom}
          onSelectWorkspace={(id, force) => selectWorkspace(id, undefined, force)} onOpenRoom={openDirectRoom}
          onMembers={rememberMembers} onViewParticipant={viewParticipant} />

        <main class="conversation" inert={navigation.active()}>
          <ConnectionBanner state={connection} pending={pendingSummary()} onLogin={() => props.onLogout()} />
          <DeliveryCacheBanner state={cacheState()} onRetryStorage={() => { wsClient.retryDeliveryCacheStorage() }} onInitialize={() => {
            setMessagesByRoom({}); resetHistory(); revalidation.clear()
            if (wsClient.initializeDeliveryCache() && currentRoomId()) void loadMessages(currentRoomId())
          }} />
          <Show when={error() && !selectedRoom()}><IrisAlert tone="danger" class="inline-alert">{error()}</IrisAlert></Show>
          <Show when={unread.unknownTarget()} keyed>
            {(target) => (
              <div class="inline-alert unread-action-feedback" role="status" data-testid="mark-unread-unknown">
                <span>
                  标记未读结果未确认；原目标消息 {target.messageId}（{rooms().find((room) => room.id === target.roomId)?.name ?? target.roomId}）已保留，不会自动重试。
                  重试可能覆盖之后的阅读进度；停止跟踪不会撤销可能已提交的服务器更改。
                </span>
                <Show when={unread.unknownRetryState().available}
                  fallback={<span data-testid="mark-unread-retry-unavailable">{unread.unknownRetryState().reason}</span>}>
                  <IrisButton
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="mark-unread-retry"
                    disabled={unread.markingUnread()}
                    onClick={() => void unread.retryMarkUnread()}
                  >{unread.markingUnread() ? '重试中…' : '手动重试原目标'}</IrisButton>
                </Show>
                <IrisButton
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="mark-unread-stop"
                  disabled={unread.markingUnread()}
                  onClick={() => void unread.stopTrackingUnknown()}
                >停止本地跟踪并刷新</IrisButton>
              </div>
            )}
          </Show>
          <Show when={selectedRoom()} fallback={<ConversationWelcome loading={loadingRooms()} failed={roomLoadFailed()}
            hasWorkspace={Boolean(workspaceId())} roomCount={rooms().length} onRetry={() => void loadRooms()} onBrowse={() => {
              if (navigation.compact()) navigation.open()
              else document.getElementById(navigation.contentId)?.querySelector<HTMLElement>('select[aria-label="切换工作区"]:not(:disabled), [data-workspace-management]')?.focus()
            }} />}>
            {(room) => (
              <>
                <ConversationHeader room={room()} participantId={props.participant.id} onLocate={locateMessage} onAccessLost={handleRoomReadError}
                  callParticipantName={nameForParticipant}
                  callActions={<>
                    <DirectCallActions available={directCall.available()} disabled={!directCall.canDial()} devices={callDevices}
                      onDial={(kind) => { void directCall.dial(kind) }} />
                    <GroupCallActions available={groupCall.available()} disabled={!groupCall.canStart()} calls={groupCall.calls()} devices={callDevices}
                      discoveryStatus={groupCall.discoveryStatus()} onStart={(kind) => { void groupCall.start(kind) }}
                      onJoin={(callId) => { void groupCall.join(callId) }} onRefresh={() => { void groupCall.refresh() }} />
                  </>}
                  taskFromMessage={taskFromMessage()} taskSourceAvailable={taskSourceAvailable}
                  subscribe={(event, callback) => wsClient.on(event === 'open' ? event : `msg:${event}`, callback)}
                  readDisabled={unread.reading() || unread.markingUnread()
                    || unread.unknownTarget()?.roomId === currentRoomId() || !unread.latestServerMessage()}
                  onRead={() => void unread.markRead()}
                  readNotice={unread.notice()} readError={unread.error()} />

                <Show when={unread.actionNotice()} keyed>
                  {(feedback) => (
                    <Show when={feedback.roomId === currentRoomId()}>
                      <p class="inline-alert unread-action-feedback" role="status">{feedback.text}</p>
                    </Show>
                  )}
                </Show>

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

                <MessageTimeline roomId={currentRoomId()} messages={messages()} participant={props.participant} participantName={nameForParticipant}
                  liveArrival={liveArrival}
                  editing={editing} actions={messageActions} pendingRevision={pendingRevision} locatedId={locatedMessageId}
                  loading={loadingMessages()} loadingOlder={loadingOlder()} refreshing={refreshingMessages()} canLoadOlder={canLoadOlder()} olderError={olderError()} error={historyError()}
                  revalidating={revalidation.running()} revalidationRemaining={revalidation.remaining()} revalidationError={revalidation.error()}
                  onContinueRevalidation={() => void revalidation.resume()}
                  onLoadOlder={() => void loadOlder()} onRefresh={() => void refreshMessages()}
                  onScrollElement={(element, previous) => { if (element || messageScroll === previous) messageScroll = element }}
                  replyParent={replyParent} onReply={beginReply} onThread={openThread} onViewParticipant={viewParticipant}
                  onCreateTaskFromMessage={(message, trigger) => void beginTaskFromMessage(message, trigger)}
                  onMarkUnread={(message) => void unread.markUnread(message)} markUnreadBusy={unread.markingUnread}
                  onRetry={(id) => { retryPendingMessage(id) }} />

                <AttachmentQueueView queue={attachmentQueue} disabled={!workspaceId() || !currentRoomId()} />
                <MessageComposer draft={draft} scope={identityScope()} roomId={currentRoomId()} replyId={replyToId} replyTarget={replyTarget}
                  participantName={nameForParticipant} disabled={(!hasDraftContent() && attachmentQueue.items().length === 0)
                    || sending() || !attachmentQueue.allReady() || connection.phase() === 'auth'} queueing={connection.phase() !== 'connected'}
                  onChange={(text) => setDraft((current) => ({ ...current, text }))} onAccessLost={handleRoomReadError}
                  onMentionsChange={(mentions) => {
                    setDraft((current) => ({ ...current, mentions }))
                    setParticipantNames((names) => ({ ...names, ...Object.fromEntries(mentions.map((member) => [member.id, member.display_name])) }))
                  }} onSubmit={sendMessage} onCancelReply={cancelReply} />
              </>
            )}
          </Show>
        </main>

        <aside class="presence-sidebar" inert={navigation.active()}>
          <div class="sidebar-heading">
            <div>
              <span class="eyebrow">PRESENCE</span>
              <h2>{connection.phase() === 'connected' && !connection.browserOffline() ? '在线成员' : '上次在线名单'}</h2>
            </div>
            <IrisBadge tone="neutral" variant="subtle">{online().length}</IrisBadge>
          </div>
          <Show when={connection.phase() !== 'connected' || connection.browserOffline()}><p class="muted" role="status">实时连接未确认；名单可能过期，不代表当前在线状态。</p></Show>
          <Show when={online().length > 0} fallback={<p class="muted">加入房间后显示在线成员</p>}>
            <ul class="presence-list">
              <For each={online()}>
                {(id) => <li><span class="online-dot" />{nameForParticipant(id)}</li>}
              </For>
            </ul>
          </Show>
        </aside>
        <ParticipantCardDialog subjectId={identityTarget()?.scope === identityScope() ? identityTarget()?.id ?? '' : ''}
          scope={identityScope()} returnFocus={identityTarget()?.returnFocus} onClose={() => setIdentityTarget(undefined)} onAuthError={() => void props.onLogout()} />
        <DirectCallPanel view={directCall.view()} localStream={directCall.localStream()} remoteStream={directCall.remoteStream()} devices={callDevices}
          peerName={nameForParticipant} muted={directCall.muted()} cameraOff={directCall.cameraOff()}
          acceptDisabled={!directCall.canAccept()} onAccept={() => { void directCall.accept() }}
          onDecline={directCall.decline} onEnd={directCall.end} onDismiss={directCall.dismiss}
          onToggleMute={directCall.toggleMute} onToggleCamera={directCall.toggleCamera} />
        <GroupCallPanel view={groupCall.view()} localStream={groupCall.localStream()} remoteStreams={groupCall.remoteStreams()} devices={callDevices}
          participantName={nameForParticipant} muted={groupCall.muted()} cameraOff={groupCall.cameraOff()}
          onToggleMute={groupCall.toggleMute} onToggleCamera={groupCall.toggleCamera} onLeave={groupCall.leave}
          onRejoin={() => { void groupCall.rejoin() }} onDismiss={groupCall.dismiss} />
        <ThreadPanel roomId={currentRoomId} selectedId={threadId} messages={messages} ingest={(room, rows) => {
          if (room === currentRoomId()) ingestHistory(room, rows)
        }} participantName={nameForParticipant} onClose={() => setThreadId('')} onSend={sendThreadReply}
          onRetry={retryPendingMessage} onDraftChange={setThreadDraftDirty}
          owner={() => cacheOwnerEpoch()} ready={() => cacheReady()}
          onAccessLost={(status) => handleRoomReadError(currentRoomId(), new ApiError(status, null, '房间访问权限已变化，已清理显示缓存。'))}
          subscribe={(event, callback) => wsClient.on(event, callback)} />
      </div>
    </div>
  )
}
