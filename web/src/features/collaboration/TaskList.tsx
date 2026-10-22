import { For, Show, type JSX } from 'solid-js'
import { IrisButton, IrisInput } from '@iris-ui-kit/solid'
import type { Task, TaskStatus } from './api'
import type { WriteIntent } from './write_intent'
const statusLabel: Record<TaskStatus, string> = { open: '待办', in_progress: '进行中', done: '已完成' }
export interface TaskEditDraft { taskId: string; title: string; due: string; error: string }
export function TaskList(props: {
  tasks: Task[]; disabled: boolean; participantId: string; onLocate: (id: string) => void
  write: (input: { kind: 'status'; taskId: string; status: TaskStatus } | { kind: 'delete'; taskId: string }) => void
  pending: WriteIntent | null
  edit: TaskEditDraft | null
  onEditStart: (task: Task) => void
  onEditChange: (field: 'title' | 'due', value: string) => void
  onEditCancel: () => void
  onEditSave: () => void
}): JSX.Element {
  return <>
    <p>最近 100 条；房间成员可更新、编辑或删除。列表打开时每 15 秒重新读取。</p>
    <Show when={props.tasks.length} fallback={<p>此房间暂无任务。</p>}>
      <ul class="collaboration-list task-list"><For each={props.tasks}>{(task) => <li data-task-id={task.id}>
        <Show when={props.edit?.taskId === task.id ? props.edit : null} fallback={<>
          <strong>{task.title}</strong><span>{statusLabel[task.status]}</span>
          <p>{task.assignee_id === props.participantId ? '已分配给我' : task.assignee_id ? `负责人：${task.assignee_id.slice(0, 8)}` : '尚未分配'}
            <Show when={task.due_at}> · 截止：{task.due_at ? new Date(task.due_at).toLocaleString() : ''}</Show></p>
          <div class="collaboration-actions">
            <label>状态 <select aria-label={`任务状态：${task.title}`} value={task.status} disabled={props.disabled}
              onChange={(event) => {
                const status = event.currentTarget.value as TaskStatus
                event.currentTarget.value = task.status
                if (window.confirm(`将“${task.title}”改为“${statusLabel[status]}”？`)) props.write({ kind: 'status', taskId: task.id, status })
              }}><option value="open">待办</option><option value="in_progress">进行中</option><option value="done">已完成</option></select></label>
            <IrisButton size="sm" variant="ghost" disabled={props.disabled} onClick={() => props.onEditStart(task)}>编辑任务</IrisButton>
            <Show when={task.source_message_id}><IrisButton size="sm" variant="ghost" onClick={() => props.onLocate(task.source_message_id!)}>定位任务来源</IrisButton></Show>
            <IrisButton size="sm" variant="ghost" disabled={props.disabled} onClick={() => {
              if (window.confirm(`删除任务“${task.title}”？此操作不可撤销。`)) props.write({ kind: 'delete', taskId: task.id })
            }}>删除任务</IrisButton>
          </div>
        </>}>{(draft) => <form class="collaboration-form collaboration-edit-form" onSubmit={(event) => { event.preventDefault(); props.onEditSave() }}>
          <strong>编辑“{task.title}”</strong><span>{statusLabel[task.status]}</span>
          <p>只修改标题与截止时间；状态、负责人、来源消息和创建凭据保持原值。多人同时编辑时后保存会覆盖前一次，本页不做冲突检测。</p>
          <IrisInput aria-label={`编辑任务标题：${task.title}`} value={draft().title} disabled={props.disabled}
            onInput={(event) => props.onEditChange('title', event.currentTarget.value)} />
          <label>截止时间（本机时区；暂不支持清空）
            <input aria-label={`编辑任务截止时间：${task.title}`} type="datetime-local" step="1" value={draft().due} disabled={props.disabled}
              onInput={(event) => props.onEditChange('due', event.currentTarget.value)} />
          </label>
          <Show when={draft().error}><p role="alert">{draft().error}</p></Show>
          <div class="collaboration-actions">
            <IrisButton type="submit" size="sm" disabled={props.disabled}>保存修改</IrisButton>
            <IrisButton type="button" size="sm" variant="ghost" disabled={props.disabled} onClick={props.onEditCancel}>取消编辑</IrisButton>
          </div>
        </form>}</Show>
      </li>}</For></ul>
    </Show>
  </>
}
