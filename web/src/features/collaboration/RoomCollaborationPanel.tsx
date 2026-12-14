import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisInput, IrisTextarea,
} from '@iris-ui-kit/solid'
import { createRoomCollaboration } from './createRoomCollaboration'
import { CollaborationPager } from './CollaborationPager'
import { confirmedTitles, editPatch, isId, toLocalInput, utf8Length } from './contracts'
import { TaskList, type TaskEditDraft } from './TaskList'
import { TaskAssigneePicker, type TaskAssigneeMembers } from './TaskAssigneePicker'
import { api, ApiError } from '../../api'
import { checkedMemberPage, type RoomMemberIdentity, type Task } from './api'
import { PollBallot } from './PollBallot'
import { loadWriteIntent, type WriteIntent } from './write_intent'
import type { MessageTaskSource } from './messageTaskSource'
import './collaboration.css'

function intentLabel(intent: WriteIntent): string {
  switch (intent.kind) {
    case 'task': return `创建任务：${intent.body.title}`
    case 'batch': return `确认 ${intent.titles.length} 条任务：${intent.titles.join('；')}`
    case 'poll': return `创建投票：${intent.body.question}（${intent.body.options.join('；')}）`
    case 'status': return `更新任务 ${intent.taskId} 为 ${intent.status}`
    case 'edit': return [`编辑任务 ${intent.taskId.slice(0, 8)}`, intent.title,
      intent.clear_assignee ? '取消分配' : intent.assignee_id && `负责人 ${intent.assignee_id.slice(0, 8)}`,
      intent.clear_due_at ? '清空截止时间' : intent.due_at && `截止 ${new Date(intent.due_at).toLocaleString()}`].filter(Boolean).join(' · ')
    case 'delete': return `删除任务 ${intent.taskId}`
    case 'vote': return `投票 ${intent.pollId}，选项序号 ${intent.options.map((n) => n + 1).join('、')}`
    case 'close': return `关闭投票 ${intent.pollId}`
  }
}
export function RoomCollaborationPanel(props: {
  roomId: string; participantId: string; onLocate: (id: string) => Promise<boolean>
  taskFromMessage?: MessageTaskSource
  taskSourceAvailable?: (source: MessageTaskSource) => boolean
  subscribe: (event: string, callback: (frame: { room_id?: string }) => void) => () => void
}): JSX.Element {
  const roomId = createMemo(() => props.roomId)
  const participantId = createMemo(() => props.participantId)
  const [open, setOpen] = createSignal(false)
  const [title, setTitle] = createSignal('')
  const [assignee, setAssignee] = createSignal<RoomMemberIdentity | null>(null)
  const [members, setMembers] = createSignal<RoomMemberIdentity[]>([])
  const [nextMember, setNextMember] = createSignal<string | null>(null)
  const [membersLoading, setMembersLoading] = createSignal(false)
  const [membersError, setMembersError] = createSignal('')
  const [source, setSource] = createSignal('')
  const [boundSource, setBoundSource] = createSignal<MessageTaskSource>()
  const [due, setDue] = createSignal('')
  const [question, setQuestion] = createSignal('')
  const [options, setOptions] = createSignal('')
  const [multi, setMulti] = createSignal(false)
  const [anonymous, setAnonymous] = createSignal(false)
  const [inputError, setInputError] = createSignal('')
  const [editTitle, setEditTitle] = createSignal('')
  const [editDue, setEditDue] = createSignal('')
  const [editAssignee, setEditAssignee] = createSignal<RoomMemberIdentity | null>(null)
  const [editError, setEditError] = createSignal('')
  const [editBaseline, setEditBaseline] = createSignal<Task | null>(null)
  let titleInput: HTMLInputElement | undefined
  const currentAssignee = (task: Task | null): RoomMemberIdentity | null => {
    const id = task?.assignee_id
    return id ? members().find((member) => member.id === id) ?? { id, display_name: '' } : null
  }
  let locateRevision = 0
  onCleanup(() => { locateRevision += 1 })
  createEffect(() => { void roomId(); void open(); void props.participantId; locateRevision += 1 })
  const state = createRoomCollaboration({ participantId, roomId, open, subscribe: props.subscribe,
    onConfirmed: (kind) => {
      if (kind === 'task') { setTitle(''); setAssignee(null); setSource(''); setDue(''); setBoundSource(undefined) }
      if (kind === 'poll') { setQuestion(''); setOptions('') }
    },
  })
  let memberGeneration = 0
  let memberAbort: AbortController | undefined
  let memberDisposed = false
  const loadMembers = async (after: string | null): Promise<void> => {
    if (memberDisposed || !open() || state.forbidden()) return
    memberAbort?.abort()
    const controller = new AbortController(); memberAbort = controller
    const revision = ++memberGeneration; const room = roomId(); const actor = participantId()
    const current = (): boolean => !memberDisposed && !controller.signal.aborted && revision === memberGeneration
      && room === roomId() && actor === participantId() && open() && !state.forbidden()
    setMembers([]); setNextMember(null); setMembersLoading(true); setMembersError('')
    try {
      const value = await api.listRoomMembers(room, after, controller.signal)
      if (!current()) return
      const page = checkedMemberPage(value, room, after)
      setMembers(page.members); setNextMember(page.next_after)
    } catch (error) {
      if (!current()) return
      setAssignee(null); setEditAssignee(currentAssignee(editBaseline())); setMembers([]); setNextMember(null)
      setMembersError(error instanceof ApiError && [401, 403, 404].includes(error.status)
        ? '当前房间成员访问不可用，已清除选择；请恢复权限后重新读取。'
        : '房间成员读取失败或响应无效，请重新读取；未提交选择已清除。')
    } finally { if (current()) setMembersLoading(false) }
  }
  createEffect(() => {
    void roomId(); void participantId()
    const active = open() && !state.forbidden()
    memberGeneration += 1; memberAbort?.abort(); memberAbort = undefined
    setMembers([]); setNextMember(null); setAssignee(null); setMembersLoading(false); setMembersError('')
    if (active) untrack(() => { void loadMembers(null) })
    onCleanup(() => { memberGeneration += 1; memberAbort?.abort() })
  })
  onCleanup(() => { memberDisposed = true; memberGeneration += 1; memberAbort?.abort() })
  const assigneeMembers = createMemo<TaskAssigneeMembers>(() => ({
    members: members(), next: nextMember(), loading: membersLoading(), error: membersError(), participantId: participantId(),
    load: (after) => { void loadMembers(after) },
  }))
  const editDraft = createMemo<TaskEditDraft | null>(() => {
    const baseline = editBaseline()
    return baseline ? { taskId: baseline.id, title: editTitle(), due: editDue(), assignee: editAssignee(), updatedAt: baseline.updated_at, error: editError() } : null
  })
  const cancelEdit = (): void => {
    setEditTitle(''); setEditDue(''); setEditAssignee(null); setEditError(''); setEditBaseline(null)
  }
  createEffect(() => { if (state.forbidden()) cancelEdit() })
  const disabled = (): boolean => state.writing() || !!state.pending() || state.storageError() || state.forbidden()
  const loadEdit = (task: Task): void => {
    setInputError(''); setEditError(''); setEditBaseline(task)
    setEditTitle(task.title); setEditDue(toLocalInput(task.due_at)); setEditAssignee(currentAssignee(task))
  }
  const startEdit = (task: Task): void => {
    if (disabled() || editBaseline()?.id === task.id) return
    if (editBaseline() && !window.confirm('放弃另一个任务上未保存的编辑？')) return
    loadEdit(task)
  }
  const saveEdit = (): void => {
    setInputError(''); setEditError('')
    const baseline = editBaseline()
    if (!baseline) return
    const current = state.tasks().find((task) => task.id === baseline.id)
    if (!current) {
      setEditError('任务已不在当前列表中；请刷新核对，不会改换目标')
      return
    }
    if (current.updated_at !== baseline.updated_at) return
    try {
      const patch = editPatch(baseline, editTitle(), editDue(), editAssignee()?.id ?? '')
      if (Object.keys(patch).length === 0) { setEditError('没有需要保存的修改'); return }
      if (!window.confirm(`保存任务“${baseline.title}”的修改？`)) return
      if (state.write({ kind: 'edit', taskId: baseline.id, expected_updated_at: baseline.updated_at, ...patch })) cancelEdit()
      else setEditError(state.error() || '修改尚未发送')
    } catch (e) { setEditError(e instanceof Error ? e.message : '修改无效') }
  }
  createEffect(() => {
    void roomId(); void props.participantId; setOpen(false); setTitle(''); setAssignee(null); setSource(''); setDue(''); setQuestion(''); setOptions(''); setInputError(''); setBoundSource(undefined); cancelEdit()
  })
  createEffect(on(() => props.taskFromMessage, (origin) => {
    if (!origin || !props.taskSourceAvailable?.(origin)) return
    try {
      if (loadWriteIntent(participantId(), roomId())) {
        setOpen(true)
        setInputError('请先核对原操作。此消息尚未带入新的任务草稿。')
        return
      }
    } catch {
      setOpen(true)
      return
    }
    if ((title().trim() || source().trim() || assignee() || due() || editBaseline())
      && !window.confirm('用这条消息替换尚未提交的任务草稿？')) return
    cancelEdit()
    setTitle(origin.title); setSource(origin.messageId); setBoundSource(origin)
    setAssignee(null); setDue(''); setInputError(''); setOpen(true)
    queueMicrotask(() => {
      if (open() && boundSource() === origin && props.taskSourceAvailable?.(origin)
        && titleInput?.isConnected && !titleInput.closest('[inert]')) titleInput.focus()
    })
  }))
  createEffect(() => {
    const origin = boundSource()
    if (!origin || (!state.forbidden() && props.taskSourceAvailable?.(origin))) return
    setBoundSource(undefined); setTitle(''); setSource('')
    setInputError('原消息已不可用，已清除带入的标题和来源。')
  })
  const locate = async (id: string): Promise<void> => {
    const revision = locateRevision; const scope = roomId(); const actor = participantId()
    try {
      const located = await props.onLocate(id)
      if (revision !== locateRevision || scope !== roomId() || actor !== participantId() || !open()) return
      if (located) setOpen(false)
      else setInputError('无法定位原消息：访问权限或消息状态已变化。')
    } catch { if (revision === locateRevision && scope === roomId() && actor === participantId() && open()) setInputError('原消息加载失败，请重试') }
  }
  const task = (event: Event): void => {
    event.preventDefault(); setInputError('')
    try {
      const name = title().trim()
      if (!name || utf8Length(name) > 512) throw new Error('任务标题必填且不超过 512 UTF-8 字节')
      const origin = boundSource()
      if (origin && !props.taskSourceAvailable?.(origin)) throw new Error('原消息已不可用，请重新选择来源')
      if (source().trim() && !isId(source().trim())) throw new Error('来源消息 ID 无效')
      const dueAt = due() ? new Date(due()).toISOString() : undefined
      if (!window.confirm(`创建任务“${name}”？`)) return
      state.write({ kind: 'task', body: { title: name,
        ...(assignee() ? { assignee_id: assignee()!.id } : {}),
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
  return <IrisDialog open={open()} onOpenChange={(value) => { setInputError(''); if (!value) cancelEdit(); setOpen(value) }}>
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
          <p>{intentLabel(intent())}</p><p>{intent().kind === 'edit'
            ? '已保存原修改。结果不明时先刷新核对，任务仍是原版本时可以手动重试。'
            : '原输入和键已保存在此账户/房间；重载后仍可重试。不会自动发送。'}</p>
          <div class="collaboration-actions"><IrisButton size="sm" disabled={state.writing() || (intent().kind === 'edit' && (state.editNeedsRecheck() || !!state.editBlocked()))} onClick={() => { void state.replayWrite(intent()) }}>重试原写入</IrisButton>
            <IrisButton size="sm" variant="ghost" disabled={state.writing()} onClick={state.abandon}>放弃本地重试</IrisButton></div>
          <Show when={intent().kind === 'edit' && state.editNeedsRecheck()}><p role="status">编辑结果尚未核对：请先刷新协作列表；刷新成功前重试按钮不会发送请求。</p></Show>
          <Show when={state.editBlocked()}>{(message) => <p role="status">{message()}</p>}</Show>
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
          <Show when={!editDraft()}><form class="collaboration-form" onSubmit={task}>
            <IrisInput ref={(element) => { titleInput = element }} aria-label="新任务标题" placeholder="新任务标题" value={title()} disabled={disabled()} onInput={(event) => setTitle(event.currentTarget.value)} />
            <TaskAssigneePicker label="任务负责人" page={assigneeMembers()} selected={assignee()} onChange={setAssignee} disabled={disabled()} />
            <IrisInput aria-label="任务来源消息 ID" placeholder="可选：当前房间来源消息 ID" value={source()} disabled={disabled()}
              readOnly={!!boundSource()} onInput={(event) => { if (!boundSource()) setSource(event.currentTarget.value) }} />
            <label>截止时间（本机时区）<input aria-label="任务截止时间" type="datetime-local" value={due()} disabled={disabled()} onInput={(event) => setDue(event.currentTarget.value)} /></label>
            <IrisButton type="submit" size="sm" disabled={disabled() || !title().trim()}>创建任务</IrisButton>
          </form></Show>
          <Show when={editBaseline() && !state.tasks().some((row) => row.id === editBaseline()?.id)}>
            <p role="status">正在编辑的任务已不在当前列表中。</p>
            <IrisButton type="button" size="sm" variant="ghost" onClick={cancelEdit}>取消编辑</IrisButton>
          </Show>
          <TaskList tasks={state.tasks()} participantId={props.participantId} disabled={disabled()} write={state.write}
            atLatest={state.atLatest('tasks')}
            edit={editDraft()} assigneeMembers={assigneeMembers()} onEditAssignee={setEditAssignee}
            onEditStart={startEdit} onEditRestart={(current) => { if (window.confirm('载入当前版本并放弃现有草稿？')) loadEdit(current) }}
            onEditCancel={cancelEdit} onEditSave={saveEdit}
            onEditChange={(field, value) => { if (field === 'title') setEditTitle(value); else setEditDue(value) }}
            onLocate={(id) => { void locate(id) }} />
          <CollaborationPager label="任务" atLatest={state.atLatest('tasks')} hasOlder={state.hasOlder('tasks')}
            disabled={state.loading() || state.writing()} onOlder={() => state.navigatePage('tasks', 'older')}
            onLatest={() => state.navigatePage('tasks', 'latest')} />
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
          <p>只读取选中投票的详情。实时事件会刷新当前页。</p>
          <Show when={state.polls().length} fallback={<p>{state.atLatest('polls') ? '此房间暂无投票。' : '当前页暂无投票。'}</p>}><ul class="collaboration-list poll-list"><For each={state.polls()}>{(item) => <li>
            <strong>{item.question}</strong><span>{item.closed_at ? '已关闭' : '开放中'}</span>
            <IrisButton size="sm" variant="ghost" onClick={() => { void state.showPoll(item.id) }}>查看投票</IrisButton>
          </li>}</For></ul></Show>
          <CollaborationPager label="投票" atLatest={state.atLatest('polls')} hasOlder={state.hasOlder('polls')}
            disabled={state.loading() || state.writing()} onOlder={() => state.navigatePage('polls', 'older')}
            onLatest={() => state.navigatePage('polls', 'latest')} />
          <Show when={state.detail()}>{(detail) => <PollBallot detail={detail()} participantId={props.participantId} disabled={disabled()}
            onVote={(pollId, options) => state.write({ kind: 'vote', pollId, options })} onClose={(pollId) => state.write({ kind: 'close', pollId })} />}</Show>
        </section>
      </Show>
    </IrisDialogContent>
  </IrisDialog>
}
