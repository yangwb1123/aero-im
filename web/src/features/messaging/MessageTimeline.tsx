import { createEffect, createSignal, For, onCleanup, Show, type Accessor, type JSX } from 'solid-js'
import { IrisButton, IrisSpinner } from '@iris-ui-kit/solid'
import { MessageRow } from '../../MessageRow'
import type { Message, Participant } from '../../api'
import type { createMessageActions } from './createMessageActions'
import type { createMessageEditing } from './createMessageEditing'
import { focusLocatedMessage } from './history_scroll'

interface MessageTimelineProps {
  roomId: string
  liveArrival: Accessor<Readonly<{ roomId: string; messageId: string }> | undefined>
  messages: Message[]
  participant: Participant
  participantName: (id: string) => string
  editing: ReturnType<typeof createMessageEditing>
  actions: ReturnType<typeof createMessageActions>
  pendingRevision: Accessor<number>
  locatedId: Accessor<string>
  loading: boolean
  loadingOlder: boolean
  refreshing: boolean
  revalidating: boolean
  revalidationRemaining: number
  revalidationError: string
  canLoadOlder: boolean
  olderError: string
  error: string
  onLoadOlder: () => void
  onRefresh: () => void
  onContinueRevalidation: () => void
  onScrollElement: (element: HTMLElement | undefined, previous?: HTMLElement) => void
  replyParent: (message: Message) => Message | undefined
  onReply: (message: Message) => void
  onCreateTaskFromMessage: (message: Message, trigger: HTMLButtonElement) => void
  onMarkUnread: (message: Message) => void
  markUnreadBusy: Accessor<boolean>
  onThread: (message: Message) => void
  onViewParticipant: (id: string, returnFocus?: HTMLElement) => void
  onRetry: (clientMessageId: string) => void
}

type HistoryState = 'idle' | 'loading' | 'loaded' | 'error'
const MAX_ANNOUNCED_LIVE = 512

/** Presentation only: keep server cursors, merge/conflict rules, drafts and the one socket outside.
 * The historical message log is not a live region. Older pages, read failures, completion and
 * newly-arrived server messages get their own accessible projections; the live announcement never
 * keeps a copy of message body text. */
export function MessageTimeline(props: MessageTimelineProps): JSX.Element {
  let scroll: HTMLElement | undefined
  let locatedControl: HTMLButtonElement | undefined
  let disposed = false
  const [historyStatus, setHistoryStatus] = createSignal('')
  const [historyState, setHistoryState] = createSignal<HistoryState>('idle')
  const [arrivalNotice, setArrivalNotice] = createSignal('')
  let previousRows: string[] = []
  const announcedLive = new Map<string, true>()
  let previousRoomId = props.roomId
  let primed = false
  let wasLoading = props.loading
  let wasLoadingOlder = props.loadingOlder
  let wasRefreshing = props.refreshing
  let lastPrepend = 0
  let arrivalTotal = 0

  const resetHistoryProjection = (): void => {
    setHistoryStatus('')
    setHistoryState('idle')
    setArrivalNotice('')
    announcedLive.clear()
    lastPrepend = 0
    arrivalTotal = 0
  }

  const locatedTarget = (): Message | undefined => {
    const id = props.locatedId()
    return id ? props.messages.find((message) => message.id === id && !message.deleted_at
      && !message.recalled_at && !message.delivery_status && !message.cache_unavailable
      && Array.isArray(message.blocks)) : undefined
  }

  onCleanup(() => { disposed = true; props.onScrollElement(undefined, scroll) })

  // Classify row changes against the previous render for prepend and baseline
  // bookkeeping only. Arrival announcements come from the explicit WS source
  // below; initial loads, refreshes and cache/room replacements never announce
  // by row diff, and prepended history is never announced as new mail.
  createEffect(() => {
    const roomId = props.roomId
    const ids = props.messages.map((message) => message.id)
    const loading = props.loading
    if (roomId !== previousRoomId) {
      previousRoomId = roomId
      previousRows = ids
      primed = !loading
      wasLoading = loading
      resetHistoryProjection()
      return
    }
    if (!primed) {
      previousRows = ids
      if (loading) { wasLoading = true; return }
      primed = true
      wasLoading = false
      return
    }
    if (loading) {
      previousRows = ids
      wasLoading = true
      return
    }
    if (wasLoading) {
      wasLoading = false
      previousRows = ids
      return
    }
    const previous = previousRows
    const previousSet = new Set(previous)
    const indices = previous.map((id) => ids.indexOf(id))
    const retained = indices.filter((index) => index >= 0).length
    if (retained !== previous.length) {
      // A room/cache replacement or a removed row is not an arrival event.
      previousRows = ids
      return
    }
    const maxPreviousIndex = Math.max(-1, ...indices)
    const added = props.messages.filter((message) => !previousSet.has(message.id))
    const prepended = added.filter((message) => ids.indexOf(message.id) <= maxPreviousIndex).length
    if (!props.refreshing && prepended > 0) lastPrepend = prepended
    previousRows = ids
  })

  // Live announcements use the one WS arrival source, not a row diff. REST
  // history/refresh merges never enter this path, so a message that arrived
  // while a refresh was pending is still announced exactly once. Only bounded
  // IDs are retained; delete/recall/unavailable states cannot leave a body copy.
  let lastLiveArrival: Readonly<{ roomId: string; messageId: string }> | undefined
  createEffect(() => {
    const arrival = props.liveArrival()
    const loading = props.loading
    // A reconnect/reload can replay a message through the one WS just before
    // the initial REST snapshot lands. That is history, not a new arrival: do
    // not announce it, and do not revive it when loading flips to false.
    if (!arrival || arrival === lastLiveArrival) return
    lastLiveArrival = arrival
    if (loading || arrival.roomId !== props.roomId) return
    if (announcedLive.has(arrival.messageId)) return
    announcedLive.set(arrival.messageId, true)
    if (announcedLive.size > MAX_ANNOUNCED_LIVE) {
      const oldest = announcedLive.keys().next().value
      if (oldest !== undefined) announcedLive.delete(oldest)
    }
    arrivalTotal += 1
    setArrivalNotice(`新到达 ${arrivalTotal} 条消息。`)
  })

  createEffect(() => {
    const loadingOlder = props.loadingOlder
    const refreshing = props.refreshing
    if (loadingOlder && !wasLoadingOlder) {
      lastPrepend = 0
      setHistoryState('loading')
      setHistoryStatus('正在加载更早消息…')
    }
    if (!loadingOlder && wasLoadingOlder) {
      if (props.olderError) { setHistoryState('error'); setHistoryStatus('') }
      else if (lastPrepend > 0) { setHistoryState('loaded'); setHistoryStatus(`已加载 ${lastPrepend} 条更早消息。`) }
      else if (!props.canLoadOlder) { setHistoryState('loaded'); setHistoryStatus('已到已缓存历史开头。') }
      else { setHistoryState('loaded'); setHistoryStatus('没有更早的消息。') }
      lastPrepend = 0
    }
    if (refreshing && !wasRefreshing) {
      setHistoryState('loading')
      setHistoryStatus('正在刷新当前消息…')
    }
    if (!refreshing && wasRefreshing) {
      if (props.error) { setHistoryState('error'); setHistoryStatus('') }
      else { setHistoryState('loaded'); setHistoryStatus('当前消息已刷新。') }
    }
    wasLoadingOlder = loadingOlder
    wasRefreshing = refreshing
  })

  // Only the current, still-available location is marked. A deleted, recalled,
  // unavailable or replaced row loses both aria-current and the explicit focus path.
  createEffect(() => {
    const target = locatedTarget()
    for (const row of scroll?.querySelectorAll<HTMLElement>('[data-message-id]') ?? []) {
      if (row.dataset.messageId !== target?.id) row.removeAttribute('aria-current')
    }
    if (!target) return
    const row = [...(scroll?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])]
      .find((element) => element.dataset.messageId === target.id)
    if (row) {
      row.setAttribute('aria-current', 'true')
      row.tabIndex = -1
    }
  })

  const refreshBlocked = (): boolean => props.loading || props.loadingOlder || props.refreshing || props.revalidating
  const loadOlderBlocked = (): boolean => refreshBlocked() || !props.canLoadOlder
  const focusLocated = (): void => {
    const id = props.locatedId()
    if (!id || locatedTarget()?.id !== id) return
    focusLocatedMessage(() => scroll, id, () => !disposed && props.locatedId() === id && locatedTarget()?.id === id)
  }
  const onLogKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return
    const focused = event.target as HTMLElement | null
    if (!focused?.classList.contains('located-message')) return
    if (props.locatedId() !== focused.dataset.messageId) return
    event.preventDefault()
    if (locatedControl?.isConnected) locatedControl.focus()
  }

  return <section ref={(element) => { scroll = element; props.onScrollElement(element) }} class="message-scroll"
    aria-busy={refreshBlocked()}>
    <div class="message-history-controls" role="group" aria-label="消息记录操作">
      <IrisButton type="button" size="sm" variant="outline"
        aria-disabled={loadOlderBlocked() ? 'true' : undefined}
        onClick={() => { if (!loadOlderBlocked()) props.onLoadOlder() }}>
        {props.loadingOlder ? '正在加载历史…' : props.loading ? '正在加载消息…'
          : props.canLoadOlder ? '加载更早消息' : '没有更早消息'}
      </IrisButton>
      <IrisButton type="button" size="sm" variant="ghost"
        aria-disabled={refreshBlocked() ? 'true' : undefined}
        onClick={() => { if (!refreshBlocked()) props.onRefresh() }}>
        {props.refreshing ? '刷新中…' : '刷新当前消息'}
      </IrisButton>
      <Show when={props.revalidationRemaining > 0}>
        <IrisButton type="button" size="sm" variant="outline" aria-disabled={refreshBlocked() ? 'true' : undefined}
          onClick={() => { if (!refreshBlocked()) props.onContinueRevalidation() }}>继续复检已加载历史</IrisButton>
      </Show>
      <Show when={locatedTarget()}>
        {(message) => <IrisButton type="button" size="sm" variant="outline"
          ref={(element) => { locatedControl = element }}
          onClick={() => focusLocated()}>聚焦已定位消息</IrisButton>}
      </Show>
    </div>
    <Show when={props.olderError}><p class="feature-error" role="alert">{props.olderError}</p></Show>
    <Show when={props.error}><p class="feature-error" role="alert">本次读取失败：{props.error}。已有消息仅为缓存，不代表最新同步。</p></Show>
    <Show when={props.revalidationError}><p class="feature-error" role="alert">历史复检未完成：{props.revalidationError}</p></Show>
    <Show when={props.revalidationRemaining > 0}>
      <p class="message-history-status" role="status">{props.revalidating ? '正在复检已加载历史。' : `仍有 ${props.revalidationRemaining} 条已加载消息等待复检。`}</p>
    </Show>
    <p class="message-history-status" data-history-status data-history-state={historyState()} role="status"
      aria-live="polite" aria-atomic="true">{historyStatus()}</p>
    <p class="visually-hidden" data-message-announcer role="status" aria-live="polite"
      aria-atomic="true">{arrivalNotice()}</p>
    <Show when={!props.loading} fallback={<div class="empty-state" role="status"><IrisSpinner /><span>正在加载消息…</span></div>}>
      <div id="message-log" class="message-log" role="log" aria-label="消息记录" aria-live="off"
        aria-relevant="additions text" aria-atomic="false" onKeyDown={onLogKeyDown}>
        <Show when={props.messages.length > 0} fallback={<div class="empty-state">{props.error ? '尚未成功读取消息，不能据此判断房间为空；请刷新当前消息重试。' : '暂无消息，发起第一条消息吧。'}</div>}>
          <For each={props.messages}>{(message) => <MessageRow
            message={message} participant={props.participant} participantName={props.participantName}
            isEditing={() => props.editing.editingMessageId() === message.id}
            editDraft={props.editing.editDraft} editOriginal={props.editing.editOriginal} editSaving={props.editing.editSaving}
            editError={props.editing.editError} editConflict={props.editing.editConflict}
            isRecalling={() => Boolean(props.actions.recallingMessages()[message.id])}
            isDeleting={() => Boolean(props.actions.deletingMessages()[message.id])}
            deleteFeedback={() => props.actions.deleteFeedback()[message.id]}
            reactions={() => props.actions.reactionsByMessage()[message.id] ?? []}
            isReacting={(emoji) => props.actions.isReacting(message.id, emoji)}
            reactionFeedback={() => props.actions.reactionFeedback()[message.id]}
            deliveryStatus={() => { props.pendingRevision(); return message.delivery_status }}
            failureMessage={() => { props.pendingRevision(); return message.failure_message }}
            persistenceWarning={() => { props.pendingRevision(); return Boolean((message as Message & { persistence_warning?: boolean }).persistence_warning) }}
            clientMessageId={() => message.client_message_id} replyParent={props.replyParent}
            onBeginEdit={props.editing.beginMessageEdit} onRecall={(target) => void props.actions.recallMessage(target)}
            onDelete={(target) => void props.actions.deleteMessage(target)} onBeginReply={props.onReply}
            onCreateTaskFromMessage={props.onCreateTaskFromMessage}
            onMarkUnread={props.onMarkUnread} markUnreadBusy={props.markUnreadBusy}
            onOpenThread={props.onThread} onViewParticipant={props.onViewParticipant} located={message.id === props.locatedId()}
            onToggleReaction={(target, emoji) => void props.actions.toggleReaction(target, emoji)} onRetryDelivery={props.onRetry}
            onEditDraftChange={props.editing.setEditDraft} onEditSubmit={(event, target) => void props.editing.saveMessageEdit(event, target)}
            onLoadLatest={props.editing.loadLatestEditVersion} onRebase={props.editing.rebaseEditOnLatestVersion}
            onCancelEdit={props.editing.clearMessageEdit}
          />}</For>
        </Show>
      </div>
    </Show>
  </section>
}
