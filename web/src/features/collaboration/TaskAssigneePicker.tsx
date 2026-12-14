import { For, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import type { RoomMemberIdentity } from './api'

export interface TaskAssigneeMembers {
  members: RoomMemberIdentity[]; next: string | null; loading: boolean; error: string; participantId: string
  load: (after: string | null) => void
}

export function TaskAssigneePicker(props: {
  label: string; selected: RoomMemberIdentity | null; onChange: (member: RoomMemberIdentity | null) => void
  disabled: boolean; page: TaskAssigneeMembers
}): JSX.Element {
  const ownMember = () => props.page.members.find((member) => member.id === props.page.participantId)
  return <>
    <label>{props.label}<select aria-label={props.label} value={props.selected?.id ?? ''} disabled={props.disabled || props.page.loading}
      onChange={(event) => {
        const id = event.currentTarget.value
        if (!id) props.onChange(null)
        else {
          const member = props.page.members.find((candidate) => candidate.id === id)
          if (member) props.onChange(member)
        }
      }}>
      <option value="" selected={!props.selected}>不指定负责人</option>
      <Show when={props.selected && !props.page.members.some((member) => member.id === props.selected?.id) ? props.selected : null}>{(member) =>
        <option value={member().id} selected>{member().display_name || member().id.slice(0, 8)}（已选择）</option>}
      </Show>
      <For each={props.page.members}>{(member) => <option value={member.id} selected={props.selected?.id === member.id}>
        {member.display_name || '未命名成员'} · {member.id.slice(-6)}</option>}</For>
    </select></label>
    <IrisButton type="button" size="sm" variant="ghost" disabled={props.disabled || props.page.loading || !ownMember()}
      onClick={() => { const member = ownMember(); if (member) props.onChange(member) }}>分配给我</IrisButton>
    <IrisButton type="button" size="sm" variant="ghost" disabled={props.disabled || !props.selected}
      onClick={() => props.onChange(null)}>清除负责人选择</IrisButton>
    <Show when={props.page.loading}><p role="status">正在读取房间成员…</p></Show>
    <Show when={props.page.error}><p role="alert">{props.page.error}</p></Show>
    <Show when={!props.page.loading && !props.page.error && props.page.members.length === 0}><p role="status">本页暂无可选成员。</p></Show>
    <div class="collaboration-actions">
      <IrisButton type="button" size="sm" variant="outline" disabled={props.disabled || props.page.loading} onClick={() => props.page.load(null)}>重新读取成员首页</IrisButton>
      <IrisButton type="button" size="sm" variant="outline" disabled={props.disabled || props.page.loading || !props.page.next} onClick={() => props.page.load(props.page.next)}>成员下一页</IrisButton>
    </div>
  </>
}
