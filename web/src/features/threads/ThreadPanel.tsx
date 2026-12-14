import { createEffect, createSignal, For, Show, untrack, type Accessor, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription, IrisDialogTitle } from '@iris-ui-kit/solid'
import type { Message } from '../../api'
import { messageTime } from '../../message_format'
import { MessageBlocks } from '../messaging/MessageBlocks'
import { createThread } from './createThread'
import type { ThreadLevel } from './api'
import './threads.css'

export function ThreadPanel(props: {
  roomId: Accessor<string>; selectedId: Accessor<string>; messages: Accessor<Message[]>; participantName: (id: string) => string
  ingest: (room: string, messages: Message[]) => void; onClose: () => void; onAccessLost: (status: number) => void
  onSend: (text: string, rootId: string) => boolean; onRetry: (id: string) => void; onDraftChange: (dirty: boolean) => void
  subscribe: (event: string, callback: (frame?: { room_id?: string; message?: Message }) => void) => () => void
  owner: Accessor<number>; ready: Accessor<boolean>
}): JSX.Element {
  const state = createThread(props)
  const [draft, setDraft] = createSignal('')
  const [level, setLevel] = createSignal<ThreadLevel>('all')
  const [notice, setNotice] = createSignal('')
  createEffect(() => { void props.selectedId(); void props.roomId(); setDraft(''); setNotice('') })
  let previousLevel: ThreadLevel = 'all'
  createEffect(() => { const saved = state.level(); untrack(() => { if (level() === previousLevel) setLevel(saved); previousLevel = saved }) })
  const settingsBlocked = (): boolean => state.saving() || state.loading() || !!state.retry()
  createEffect(() => { props.onDraftChange(!!draft().trim()) })
  const close = (): void => {
    if ((draft().trim() || state.retry() || state.saving()) && !window.confirm('关闭线程会丢弃未发送草稿和本地原设置记录；不会撤销服务端可能已执行的设置。继续？')) return
    props.onClose()
  }
  const send = (event: Event): void => {
    event.preventDefault(); setNotice('')
    if (!state.live() || !draft().trim() || state.loading()) return
    if (props.onSend(draft().trim(), state.rootId())) setDraft('')
    else setNotice('线程回复未加入发送队列；请检查连接和队列容量。')
  }
  return <IrisDialog open={!!props.selectedId()} onOpenChange={(open) => { if (!open) close() }}>
    <IrisDialogContent class="thread-dialog">
      <IrisDialogTitle>消息线程</IrisDialogTitle>
      <IrisDialogDescription>按原始消息查看直接回复；线程回复复用已有可靠发送队列。发送确认与已读不同。</IrisDialogDescription>
      <div class="thread-actions"><IrisButton size="sm" variant="outline" disabled={state.loading() || state.saving() || !!state.root()?.cache_unavailable} onClick={state.newest}>刷新线程 / 回到第一页</IrisButton>
        <IrisDialogClose class="session-close">关闭</IrisDialogClose></div>
      <Show when={state.loading()}><p role="status">正在读取线程…</p></Show>
      <Show when={state.error()}><p role="alert">{state.error()}</p></Show>
      <Show when={state.notice() || notice()}><p role="status">{notice() || state.notice()}</p></Show>
      <Show when={state.root()}>{(root) => <section aria-label="线程原消息" class="thread-root">
        <Show when={!root().cache_unavailable} fallback={<em>消息已不可用</em>}>
          <strong>{props.participantName(root().sender_id)}</strong>
          <Show when={!root().deleted_at && !root().recalled_at} fallback={<em>原消息已删除或撤回</em>}>
            <MessageBlocks blocks={root().blocks ?? []} participantName={props.participantName} />
          </Show>
        </Show>
      </section>}</Show>
      <Show when={state.live()}>
        <div class="thread-actions">
          <IrisButton size="sm" variant="outline" disabled={settingsBlocked()} onClick={() => { void state.mutate({ kind: 'follow', following: !state.following() }) }}>
            {state.following() ? '取消关注线程' : '关注线程'}</IrisButton>
          <IrisButton size="sm" variant="outline" disabled={settingsBlocked()} onClick={() => { if (window.confirm('切换本人线程静音？不取消关注、不改变通知级别或已读；只抑制后续线程回复通知。')) void state.mutate({ kind: 'mute', muted: !state.muted() }) }}>{state.muted() ? '取消线程静音' : '静音此线程'}</IrisButton>
          <label>线程通知<select aria-label="线程通知级别" value={level()} disabled={settingsBlocked()} onChange={(event) => setLevel(event.currentTarget.value as ThreadLevel)}>
            <option value="all">全部</option><option value="mentions">仅提及</option><option value="none">不通知</option></select></label>
          <IrisButton size="sm" variant="ghost" disabled={settingsBlocked() || level() === state.level()} onClick={() => { void state.mutate({ kind: 'level', level: level() }) }}>保存线程通知</IrisButton>
          <IrisButton size="sm" variant="ghost" disabled={settingsBlocked()} onClick={() => {
            if (window.confirm('按服务端处理时刻，将此线程的全部历史回复标记已读，包括尚未加载的回复。确认？')) void state.mutate({ kind: 'read' })
          }}>标记线程全部已读</IrisButton>
        </div>
        <p>未读回复 {state.unread()} · 共 {state.summary()?.reply_count ?? 0} 条 · 第 {state.pageNumber()} 页（每页最多 50 条）</p>
        <p class="muted">线程独立静音：{state.muted() ? '已静音' : '未静音'}。关注/级别不会解除静音，通知仍受房间/工作区静音及 DND/一次性暂停限制。</p>
        <Show when={state.retry()}>{(intent) => <IrisButton size="sm" disabled={state.saving()} onClick={() => { if (window.confirm(intent().kind === 'read' ? '重试会按新的服务端处理时刻标记全部已读，可能包含新回复。确认？' : '重试原线程设置？保留原目标/输入，可能覆盖另一设备的新设置。')) void state.mutate(intent()) }}>重试原线程设置</IrisButton>}</Show>
        <ul class="thread-replies"><For each={state.replies()}>{(message) => <li data-thread-message-id={message.id}>
          <Show when={!message.cache_unavailable} fallback={<em>消息已不可用</em>}>
            <header><strong>{props.participantName(message.sender_id)}</strong><time>{messageTime(message.created_at)}</time></header>
            <Show when={!message.deleted_at && !message.recalled_at} fallback={<em>{message.deleted_at ? '消息已删除' : '消息已撤回'}</em>}>
              <MessageBlocks blocks={message.blocks ?? []} participantName={props.participantName} />
            </Show>
          </Show>
        </li>}</For></ul>
        <Show when={state.hasNext()}><IrisButton size="sm" variant="outline" disabled={state.loading() || state.saving()} onClick={state.next}>下一页回复</IrisButton></Show>
        <Show when={state.replies().length === 0 && !state.loading()}><p>这一页暂无回复。</p></Show>
        <For each={state.pending()}>{(message) => <article class="thread-pending">
          <MessageBlocks blocks={message.blocks ?? []} participantName={props.participantName} />
          <p role="status">{message.delivery_status === 'failed' ? `发送失败：${message.failure_message ?? '请重试'}` : '线程回复等待发送确认…'}</p>
          <Show when={message.delivery_status === 'failed' && message.client_message_id}><IrisButton size="sm" variant="ghost" onClick={() => props.onRetry(message.client_message_id!)}>重试线程回复</IrisButton></Show>
        </article>}</For>
        <form class="thread-composer" onSubmit={send}>
          <label>线程回复<textarea aria-label="线程回复" rows="2" maxlength="8000" value={draft()} disabled={!state.live()} onInput={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); event.currentTarget.form?.requestSubmit() } }} /></label>
          <IrisButton type="submit" size="sm" disabled={!draft().trim() || state.loading()}>发送线程回复</IrisButton>
        </form>
      </Show>
    </IrisDialogContent>
  </IrisDialog>
}
