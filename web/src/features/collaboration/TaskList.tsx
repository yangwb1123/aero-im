import { For, Show, type JSX } from 'solid-js'
import { IrisButton, IrisInput } from '@iris-ui-kit/solid'
import type { RoomMemberIdentity, Task, TaskStatus } from './api'
import { TaskAssigneePicker, type TaskAssigneeMembers } from './TaskAssigneePicker'
const statusLabel: Record<TaskStatus, string> = { open: '待办', in_progress: '进行中', done: '已完成' }
export interface TaskEditDraft { taskId: string; title: string; due: string; assignee: RoomMemberIdentity | null; updatedAt: string; error: string }
export function TaskList(props: {
  tasks: Task[]; disabled: boolean; participantId: string; onLocate: (id: string) => void
  atLatest: boolean
  write: (input: { kind: 'status'; taskId: string; status: TaskStatus } | { kind: 'delete'; taskId: string }) => void
  edit: TaskEditDraft | null
  assigneeMembers: TaskAssigneeMembers
  onEditAssignee: (member: RoomMemberIdentity | null) => void
  onEditStart: (task: Task) => void
  onEditRestart: (task: Task) => void
  onEditChange: (field: 'title' | 'due', value: string) => void
  onEditCancel: () => void
  onEditSave: () => void
}): JSX.Element {
  return <>
    <p>房间成员可更新、编辑或删除。列表打开时每 15 秒刷新当前页。</p>
    <Show when={props.tasks.length} fallback={<p>{props.atLatest ? '此房间暂无任务。' : '当前页暂无任务。'}</p>}>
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
          <Show when={task.updated_at !== draft().updatedAt}>
            <p role="alert">任务已有更新。请查看当前版本后重新编辑。</p>
          </Show>
          <IrisInput aria-label={`编辑任务标题：${task.title}`} value={draft().title} disabled={props.disabled}
            onInput={(event) => props.onEditChange('title', event.currentTarget.value)} />
          <TaskAssigneePicker label="编辑任务负责人" page={props.assigneeMembers} selected={draft().assignee}
            onChange={props.onEditAssignee} disabled={props.disabled} />
          <label>截止时间（本机时区）
            <input aria-label={`编辑任务截止时间：${task.title}`} type="datetime-local" step="1" value={draft().due} disabled={props.disabled}
              onInput={(event) => props.onEditChange('due', event.currentTarget.value)} />
          </label>
          <IrisButton type="button" size="sm" variant="ghost" disabled={props.disabled || !draft().due}
            onClick={() => props.onEditChange('due', '')}>清空截止时间</IrisButton>
          <Show when={draft().error}><p role="alert">{draft().error}</p></Show>
          <div class="collaboration-actions">
            <IrisButton type="submit" size="sm" disabled={props.disabled || task.updated_at !== draft().updatedAt}>保存修改</IrisButton>
            <Show when={task.updated_at !== draft().updatedAt}><IrisButton type="button" size="sm" variant="outline" disabled={props.disabled}
              onClick={() => props.onEditRestart(task)}>载入当前版本</IrisButton></Show>
            <IrisButton type="button" size="sm" variant="ghost" disabled={props.disabled} onClick={props.onEditCancel}>取消编辑</IrisButton>
          </div>
        </form>}</Show>
      </li>}</For></ul>
    </Show>
  </>
}
