import { For, onCleanup, Show, type Accessor, type JSX } from 'solid-js'
import { IrisButton, IrisSpinner } from '@iris-ui-kit/solid'
import { MessageRow } from '../../MessageRow'
import type { Message, Participant } from '../../api'
import type { createMessageActions } from './createMessageActions'
import type { createMessageEditing } from './createMessageEditing'

interface MessageTimelineProps {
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
  canLoadOlder: boolean
  olderError: string
  error: string
  onLoadOlder: () => void
  onRefresh: () => void
  onScrollElement: (element: HTMLElement | undefined, previous?: HTMLElement) => void
  replyParent: (message: Message) => Message | undefined
  onReply: (message: Message) => void
  onMarkUnread: (message: Message) => void
  markUnreadBusy: Accessor<boolean>
  onThread: (message: Message) => void
  onViewParticipant: (id: string, returnFocus?: HTMLElement) => void
  onRetry: (clientMessageId: string) => void
}

/** Presentation only: keep server cursors, merge/conflict rules, drafts and the one socket outside. */
export function MessageTimeline(props: MessageTimelineProps): JSX.Element {
  let scroll: HTMLElement | undefined
  onCleanup(() => props.onScrollElement(undefined, scroll))
  return <section ref={(element) => { scroll = element; props.onScrollElement(element) }} class="message-scroll"
    role="log" aria-label="消息记录" aria-live="polite" aria-relevant="additions text" aria-atomic="false" aria-busy={props.loading || props.loadingOlder || props.refreshing}>
    <div class="message-history-controls">
      <Show when={props.canLoadOlder}>
        <IrisButton type="button" size="sm" variant="outline" disabled={props.loadingOlder || props.loading || props.refreshing}
          onClick={props.onLoadOlder}>{props.loadingOlder ? '正在加载历史…' : '加载更早消息'}</IrisButton>
      </Show>
      <IrisButton type="button" size="sm" variant="ghost" disabled={props.loading || props.loadingOlder || props.refreshing}
        onClick={props.onRefresh}>{props.refreshing ? '刷新中…' : '刷新当前消息'}</IrisButton>
    </div>
    <Show when={props.olderError}><p class="feature-error" role="alert">{props.olderError}</p></Show>
    <Show when={props.error}><p class="feature-error" role="alert">本次读取失败：{props.error}。已有消息仅为缓存，不代表最新同步。</p></Show>
    <Show when={!props.loading} fallback={<div class="empty-state" role="status"><IrisSpinner /><span>正在加载消息…</span></div>}>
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
          onMarkUnread={props.onMarkUnread} markUnreadBusy={props.markUnreadBusy}
          onOpenThread={props.onThread} onViewParticipant={props.onViewParticipant} located={message.id === props.locatedId()}
          onToggleReaction={(target, emoji) => void props.actions.toggleReaction(target, emoji)} onRetryDelivery={props.onRetry}
          onEditDraftChange={props.editing.setEditDraft} onEditSubmit={(event, target) => void props.editing.saveMessageEdit(event, target)}
          onLoadLatest={props.editing.loadLatestEditVersion} onRebase={props.editing.rebaseEditOnLatestVersion}
          onCancelEdit={props.editing.clearMessageEdit}
        />}</For>
      </Show>
    </Show>
  </section>
}
