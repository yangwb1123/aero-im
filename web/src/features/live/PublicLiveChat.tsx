import { createEffect, createUniqueId, For, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import type { ApiError } from '../../core/api/http'
import { createPublicLiveChat } from './createPublicLiveChat'
import { chatBodyBytes, PUBLIC_CHAT_BODY_BYTES, trimChatBody, type PublicChatLine, type PublicChatStatus } from './publicLiveChatApi'
import './public_live_chat.css'

const formatTime = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium' })

function ChatRow(props: { line: PublicChatLine }): JSX.Element {
  return <li data-public-chat-id={props.line.id} data-public-chat-ordinal={props.line.ordinal}>
    <div class="public-live-chat-meta">
      <strong>{props.line.sender_name.trim() || props.line.sender_id}</strong>
      <Show when={props.line.is_subscriber}><span>订阅者</span></Show>
      <time dateTime={props.line.created_at}>{formatTime.format(new Date(props.line.created_at))}</time>
    </div>
    <p>{props.line.body}</p>
  </li>
}

export function PublicLiveChat(props: {
  participantId: string
  streamId?: string
  onStatus: (status: PublicChatStatus) => void
  onAccessLost?: (streamId: string, error: ApiError) => void
}): JSX.Element {
  const chat = createPublicLiveChat({ participantId: () => props.participantId, streamId: () => props.streamId,
    onStatus: (status) => props.onStatus(status), onAccessLost: (stream, error) => props.onAccessLost?.(stream, error) })
  const headingId = createUniqueId()
  const historyHeadingId = createUniqueId()
  const inputId = createUniqueId()
  const countId = createUniqueId()
  let list: HTMLOListElement | undefined
  let heading: HTMLHeadingElement | undefined
  let historyHeading: HTMLHeadingElement | undefined
  let followingTail = true

  const scrollTail = () => {
    const target = list
    if (target && followingTail) queueMicrotask(() => {
      if (list === target && target.isConnected && followingTail) target.scrollTop = target.scrollHeight
    })
  }

  createEffect(() => {
    if (!chat.lines().length) { followingTail = true; return }
    scrollTail()
  })

  return <Show when={props.streamId}>
    <section class="public-live-chat" aria-labelledby={headingId}>
      <h4 id={headingId} ref={(element) => { heading = element }} tabIndex={-1}>直播聊天</h4>
      <Show when={chat.reading() && chat.status() === undefined}><p role="status">正在读取直播聊天…</p></Show>
      <Show when={chat.readError()}>{(message) => <p role="alert">{message()}</p>}</Show>
      <Show when={chat.status() === 'idle'}><p role="status">直播尚未开始。</p></Show>
      <Show when={chat.status() === 'ended'}><p role="status">直播已结束，聊天记录仍可查看。</p></Show>
      <Show when={chat.history()} fallback={<>
        <Show when={chat.status() && !chat.lines().length}><p>暂无聊天消息。</p></Show>
        <Show when={chat.historyAnchor()}>
          <div><IrisButton type="button" size="sm" variant="outline" onClick={() => {
            chat.openHistory(); queueMicrotask(() => { if (chat.history() && historyHeading?.isConnected) historyHeading.focus() })
          }}>查看更早聊天</IrisButton></div>
        </Show>
        <Show when={chat.lines().length}>
          <ol class="public-live-chat-list" aria-label="直播聊天消息" tabIndex={0}
            ref={(element) => { list = element; scrollTail() }} onScroll={(event) => {
              const { scrollTop, scrollHeight, clientHeight } = event.currentTarget
              followingTail = scrollHeight - scrollTop - clientHeight <= 24
            }}>
            <For each={chat.lines()}>{(line) => <ChatRow line={line} />}</For>
          </ol>
        </Show>
      </>}>
        {(history) => <section class="public-live-chat-history" aria-labelledby={historyHeadingId} data-public-chat-history="">
          <h5 id={historyHeadingId} ref={(element) => { historyHeading = element }} tabIndex={-1}>更早的聊天消息</h5>
          <Show when={history().pending}><p role="status">正在读取更早的聊天消息…</p></Show>
          <Show when={history().error}>{(message) => <p role="alert">{message()}</p>}</Show>
          <Show when={history().page}>{(page) => <Show when={page().lines.length} fallback={<p>没有更早的聊天消息。</p>}>
            <ol class="public-live-chat-list" aria-label="更早的聊天消息" tabIndex={0}>
              <For each={page().lines}>{(line) => <ChatRow line={line} />}</For>
            </ol>
          </Show>}</Show>
          <div class="feature-actions">
            <Show when={history().error || history().page?.next_before}>
              <IrisButton type="button" size="sm" variant="outline" disabled={history().pending} onClick={chat.olderHistory}>
                {history().error ? '重试读取历史' : '上一页聊天'}
              </IrisButton>
            </Show>
            <IrisButton type="button" size="sm" variant="outline" onClick={() => {
              followingTail = true; chat.closeHistory(); queueMicrotask(() => { if (heading?.isConnected) heading.focus() })
            }}>返回最新聊天</IrisButton>
          </div>
        </section>}
      </Show>
      <Show when={chat.intent() || (chat.status() === 'live' && !chat.history())}>
        <form class="public-live-chat-form" aria-label="发送直播聊天" onSubmit={(event) => { event.preventDefault(); chat.send() }}>
          <label for={inputId}>聊天消息</label>
          <textarea id={inputId} data-public-chat-input="" aria-describedby={countId} rows={2} maxLength={PUBLIC_CHAT_BODY_BYTES}
            value={chat.draft()} readOnly={Boolean(chat.intent())} onInput={(event) => chat.setDraft(event.currentTarget.value)} />
          <span id={countId}>{chatBodyBytes(trimChatBody(chat.draft()))} / {PUBLIC_CHAT_BODY_BYTES} 字节</span>
          <div class="feature-actions">
            <Show when={chat.status() === 'live'}>
              <IrisButton type="submit" size="sm" disabled={!chat.canSend()}>发送聊天</IrisButton>
            </Show>
            <Show when={chat.intent() && !chat.sending()}>
              <IrisButton type="button" size="sm" variant="outline" onClick={chat.verify}>核对原消息</IrisButton>
            </Show>
          </div>
        </form>
      </Show>
      <Show when={chat.sending()}><p role="status">正在提交原消息…</p></Show>
      <Show when={chat.sendError()}>{(message) => <p role="alert">{message()}</p>}</Show>
    </section>
  </Show>
}
