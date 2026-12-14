import { Show, type Accessor, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import type { ApiError, Message } from '../../api'
import { replyPreview } from '../../message_format'
import type { RoomMemberIdentity } from '../collaboration/api'
import { ComposerMentions } from './ComposerMentions'

export interface ComposerDraft { text: string; mentions: readonly RoomMemberIdentity[] }
export const EMPTY_COMPOSER_DRAFT: ComposerDraft = { text: '', mentions: [] }

export function MessageComposer(props: {
  draft: Accessor<ComposerDraft>; replyId: Accessor<string>; replyTarget: Accessor<Message | undefined>
  scope: string; roomId: string
  participantName: (id: string) => string; disabled: boolean; queueing?: boolean
  onChange: (text: string) => void; onSubmit: (event: Event) => void; onCancelReply: () => void
  onMentionsChange: (members: readonly RoomMemberIdentity[]) => void
  onAccessLost: (roomId: string, reason: ApiError) => void
}): JSX.Element {
  return <form class="composer" onSubmit={props.onSubmit}>
    <Show when={props.replyId()}><div class="composer-reply-context" role="status"><div>
      <strong>{props.replyTarget() ? `回复 ${props.participantName(props.replyTarget()!.sender_id)}` : '回复消息'}:</strong>
      <span>{replyPreview(props.replyTarget(), props.replyId())}</span>
    </div><IrisButton type="button" variant="ghost" size="sm" aria-label="取消回复" onClick={props.onCancelReply}>取消</IrisButton></div></Show>
    <ComposerMentions scope={props.scope} roomId={props.roomId} members={props.draft().mentions}
      onChange={props.onMentionsChange} onAccessLost={props.onAccessLost} />
    <textarea aria-label="消息输入" value={props.draft().text} rows="2" maxlength="8000" placeholder="输入消息，Enter 发送，Shift+Enter 换行"
      onInput={(event) => props.onChange(event.currentTarget.value)} onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
      }} />
    <Show when={props.queueing}><p class="composer-queue-hint">连接尚未恢复：提交进入原待发队列，不代表服务器已确认。本地存储警告表示刷新可能丢失。</p></Show>
    <IrisButton type="submit" variant="solid" disabled={props.disabled}>{props.queueing ? '加入待发送队列' : '发送'}</IrisButton>
  </form>
}
