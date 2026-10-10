import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisInput, IrisTextarea,
} from '@iris-ui-kit/solid'
import { createRoomCollaboration } from './createRoomCollaboration'
import { confirmedTitles, isId, utf8Length } from './contracts'
import { TaskList } from './TaskList'
import { PollBallot } from './PollBallot'
import type { WriteIntent } from './write_intent'
import './collaboration.css'

function intentLabel(intent: WriteIntent): string {
  switch (intent.kind) {
    case 'task': return `创建任务：${intent.body.title}`
    case 'batch': return `确认 ${intent.titles.length} 条任务：${intent.titles.join('；')}`
    case 'poll': return `创建投票：${intent.body.question}（${intent.body.options.join('；')}）`
    case 'status': return `更新任务 ${intent.taskId} 为 ${intent.status}`
    case 'delete': return `删除任务 ${intent.taskId}`
    case 'vote': return `投票 ${intent.pollId}，选项序号 ${intent.options.map((n) => n + 1).join('、')}`
    case 'close': return `关闭投票 ${intent.pollId}`
  }
}
export function RoomCollaborationPanel(props: {
  roomId: string; participantId: string; onLocate: (id: string) => Promise<boolean>
  subscribe: (event: string, callback: (frame: { room_id?: string }) => void) => () => void
}): JSX.Element {
  const roomId = createMemo(() => props.roomId)
  const [open, setOpen] = createSignal(false)
  const [title, setTitle] = createSignal('')
  const [assignee, setAssignee] = createSignal('')
  const [source, setSource] = createSignal('')
  const [due, setDue] = createSignal('')
  const [question, setQuestion] = createSignal('')
  const [options, setOptions] = createSignal('')
  const [multi, setMulti] = createSignal(false)
  const [anonymous, setAnonymous] = createSignal(false)
  const [inputError, setInputError] = createSignal('')
  let locateRevision = 0
  onCleanup(() => { locateRevision += 1 })
  createEffect(() => { void roomId(); void open(); locateRevision += 1 })
  const state = createRoomCollaboration({ participantId: props.participantId, roomId, open, subscribe: props.subscribe,
    onConfirmed: (kind) => {
      if (kind === 'task') { setTitle(''); setAssignee(''); setSource(''); setDue('') }
      if (kind === 'poll') { setQuestion(''); setOptions('') }
    },
  })
  const disabled = (): boolean => state.writing() || !!state.pending() || state.storageError() || state.forbidden()
  createEffect(() => {
    void roomId(); setOpen(false); setTitle(''); setAssignee(''); setSource(''); setDue(''); setQuestion(''); setOptions(''); setInputError('')
  })
  const locate = async (id: string): Promise<void> => {
    const revision = locateRevision; const scope = roomId()
    try {
      const located = await props.onLocate(id)
      if (revision !== locateRevision || scope !== roomId() || !open()) return
      if (located) setOpen(false)
      else setInputError('无法定位原消息：访问权限或消息状态已变化。')
    } catch { if (revision === locateRevision && open()) setInputError('原消息加载失败，请重试') }
  }
  const task = (event: Event): void => {
    event.preventDefault(); setInputError('')
    try {
      const name = title().trim()
      if (!name || utf8Length(name) > 512) throw new Error('任务标题必填且不超过 512 UTF-8 字节')
      if (assignee().trim() && !isId(assignee().trim())) throw new Error('负责人 ID 无效，请使用当前房间成员 ID')
      if (source().trim() && !isId(source().trim())) throw new Error('来源消息 ID 无效')
      const dueAt = due() ? new Date(due()).toISOString() : undefined
      if (!window.confirm(`创建任务“${name}”？`)) return
      state.write({ kind: 'task', body: { title: name,
        ...(assignee().trim() ? { assignee_id: assignee().trim() } : {}),
        ...(source().trim() ? { source_message_id: source().trim() } : {}), ...(dueAt ? { due_at: dueAt } : {}),
      } })
    } catch (e) { setInputError(e instanceof Error ? e.message : '输入无效') }
  }
  const poll = (event: Event): void => {
    event.preventDefault(); setInputError('')
    const name = question().trim(); const labels = options().split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    if (!name || utf8Length(name) > 512 || labels.length < 2 || labels.length > 10 || labels.some((s) => utf8Length(s) > 256)) {
      setInputError('问题不超过 512 UTF-8 字节；填写 2–10 个选项，每个不超过 256 UTF-8 字节'); return
    }
    if (window.confirm(`创建${anonymous() ? '匿名' : '非匿名'}${multi() ? '多选' : '单选'}投票“${name}”？`)) {
      state.write({ kind: 'poll', body: { question: name, options: labels, multi: multi(), anonymous: anonymous() } })
    }
  }
  const confirmBatch = (): void => {
    setInputError('')
    try {
      const titles = confirmedTitles(state.titles())
      if (window.confirm(`将当前编辑的 ${titles.length} 条列表创建为任务？不会再次调用 AI；负责人和日期需另行填写。`)) state.write({ kind: 'batch', titles })
    } catch (e) { setInputError(e instanceof Error ? e.message : '确认列表无效') }
  }
  return <IrisDialog open={open()} onOpenChange={(value) => { setInputError(''); setOpen(value) }}>
    <IrisDialogTrigger class="session-trigger">任务与投票</IrisDialogTrigger>
    <IrisDialogContent class="collaboration-dialog">
      <IrisDialogTitle>当前房间协作</IrisDialogTitle>
      <IrisDialogDescription>任务、行动项预览与投票。写入均需确认；关闭面板不会取消已发出的请求。</IrisDialogDescription>
      <div class="collaboration-actions"><IrisButton size="sm" variant="outline" disabled={state.loading()} onClick={() => { void state.refresh() }}>刷新协作列表</IrisButton><IrisDialogClose class="session-close">关闭</IrisDialogClose></div>
      <Show when={state.loading()}><p role="status">正在读取当前房间…</p></Show>
      <Show when={state.error() || inputError()}><p role="alert">{inputError() || state.error()}</p></Show>
      <Show when={state.notice()}><p role="status">{state.notice()}</p></Show>
      <Show when={!state.forbidden()} fallback={<p>当前访问不可用，已清理私有内容。请恢复权限后刷新。</p>}>
        <Show when={state.pending()}>{(intent) => <section aria-label="未确认的原操作">
          <p>{intentLabel(intent())}</p><p>原输入和键已保存在此账户/房间；重载后仍可重试。不会自动发送。</p>
          <div class="collaboration-actions"><IrisButton size="sm" disabled={state.writing()} onClick={() => { void state.replayWrite(intent()) }}>重试原写入</IrisButton>
            <IrisButton size="sm" variant="ghost" disabled={state.writing()} onClick={state.abandon}>放弃本地重试</IrisButton></div>
        </section>}</Show>
        <Show when={state.storageError()}><IrisButton size="sm" variant="ghost" onClick={state.abandon}>放弃损坏的本地记录</IrisButton></Show>
        <section aria-label="行动项预览"><h3>AI 行动项</h3>
          <p>AI 输出需核对；无真实 provider 时只能验证流程。引用不保证内容准确，确认不会自动分配负责人或绑定来源。</p>
          <IrisButton size="sm" disabled={disabled() || state.extracting()} onClick={() => { void state.extract() }}>提取行动项预览</IrisButton>
          <Show when={state.extractRetry()}>{(id) => <IrisButton size="sm" variant="outline" disabled={state.extracting()} onClick={() => { void state.extract(id()) }}>重试原提取请求</IrisButton>}</Show>
          <Show when={state.preview()}>{(preview) => <>
            <pre class="collaboration-text">{preview().action_items}</pre>
            <div class="collaboration-actions"><For each={preview().citations}>{(id) => <IrisButton size="sm" variant="ghost" onClick={() => { void locate(id) }}>定位引用 {id.slice(0, 8)}</IrisButton>}</For></div>
            <label for={`confirmed-titles-${roomId()}`}>确认列表（每行一条，可编辑，最多 20 条）</label>
            <IrisTextarea id={`confirmed-titles-${roomId()}`} value={state.titles()} disabled={disabled()} onChange={state.setTitles} maxLength={11000} />
            <IrisButton size="sm" disabled={disabled() || !state.titles().trim()} onClick={confirmBatch}>确认并创建任务</IrisButton>
          </>}</Show>
        </section>
        <section aria-label="任务管理"><h3>任务</h3>
          <form class="collaboration-form" onSubmit={task}>
            <IrisInput aria-label="新任务标题" placeholder="新任务标题" value={title()} disabled={disabled()} onInput={(event) => setTitle(event.currentTarget.value)} />
            <IrisInput aria-label="任务负责人 ID" placeholder="可选：当前房间成员 ID" value={assignee()} disabled={disabled()} onInput={(event) => setAssignee(event.currentTarget.value)} />
            <IrisButton type="button" size="sm" variant="ghost" disabled={disabled()} onClick={() => setAssignee(props.participantId)}>分配给我</IrisButton>
            <IrisInput aria-label="任务来源消息 ID" placeholder="可选：当前房间来源消息 ID" value={source()} disabled={disabled()} onInput={(event) => setSource(event.currentTarget.value)} />
            <label>截止时间（本机时区）<input aria-label="任务截止时间" type="datetime-local" value={due()} disabled={disabled()} onInput={(event) => setDue(event.currentTarget.value)} /></label>
            <IrisButton type="submit" size="sm" disabled={disabled() || !title().trim()}>创建任务</IrisButton>
          </form>
          <TaskList tasks={state.tasks()} participantId={props.participantId} disabled={disabled()} pending={state.pending()} write={state.write} onLocate={(id) => { void locate(id) }} />
        </section>
        <section aria-label="投票管理"><h3>投票</h3>
          <form class="collaboration-form" onSubmit={poll}>
            <IrisInput aria-label="新投票问题" placeholder="投票问题" value={question()} disabled={disabled()} onInput={(event) => setQuestion(event.currentTarget.value)} />
            <label for={`poll-options-${roomId()}`}>新投票选项（每行一个，2–10 项）</label>
            <IrisTextarea id={`poll-options-${roomId()}`} placeholder="每行一个选项（2–10 项）" value={options()} disabled={disabled()} onChange={setOptions} maxLength={2700} />
            <label><input type="checkbox" checked={multi()} disabled={disabled()} onChange={(event) => setMulti(event.currentTarget.checked)} />允许多选</label>
            <label><input type="checkbox" checked={anonymous()} disabled={disabled()} onChange={(event) => setAnonymous(event.currentTarget.checked)} />匿名投票（只显示总数）</label>
            <IrisButton type="submit" size="sm" disabled={disabled() || !question().trim()}>创建投票</IrisButton>
          </form>
          <p>最近 100 个投票；只读取选中投票的详情，实时事件触发重新鉴权刷新。</p>
          <Show when={state.polls().length} fallback={<p>此房间暂无投票。</p>}><ul class="collaboration-list poll-list"><For each={state.polls()}>{(item) => <li>
            <strong>{item.question}</strong><span>{item.closed_at ? '已关闭' : '开放中'}</span>
            <IrisButton size="sm" variant="ghost" onClick={() => { void state.showPoll(item.id) }}>查看投票</IrisButton>
          </li>}</For></ul></Show>
          <Show when={state.detail()}>{(detail) => <PollBallot detail={detail()} participantId={props.participantId} disabled={disabled()}
            onVote={(pollId, options) => state.write({ kind: 'vote', pollId, options })} onClose={(pollId) => state.write({ kind: 'close', pollId })} />}</Show>
        </section>
      </Show>
    </IrisDialogContent>
  </IrisDialog>
}
