import { createEffect, createMemo, createSignal, Show, untrack, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger } from '@iris-ui-kit/solid'
import { api, type ApiError, type Room } from '../../api'
import { createPreferenceEditor } from './createPreferenceEditor'
import { notificationLevel, object, roomPreferences } from './preferences_contracts'
import type { NotificationLevel, RoomNotificationPreferences } from './preferences_api'
import './notifications.css'
type Intent = Readonly<{ kind: 'level'; level: NotificationLevel } | { kind: 'mute'; muted: boolean }>
export function RoomNotificationPanel(props: { room: Room; participantId: string; onAccessLost?: (room: string, reason: ApiError) => void }): JSX.Element {
  const room = createMemo(() => props.room.id); const workspace = createMemo(() => props.room.workspace_id)
  const scope = createMemo(() => `${props.participantId}:${workspace()}:${room()}`)
  const [open, setOpen] = createSignal(false); const [draft, setDraft] = createSignal<NotificationLevel>('all')
  const editor = createPreferenceEditor<RoomNotificationPreferences, Intent>({
    open, scope, read: (signal) => api.roomNotificationPreferences(room(), signal), validate: (value) => roomPreferences(value, props.participantId, room()),
    write: (intent, signal) => intent.kind === 'level' ? api.setRoomNotificationLevel(room(), intent.level, signal) : api.setRoomNotificationMute(room(), intent.muted, signal),
    verify: (value, intent) => {
      if (!object(value) || value.participant_id !== props.participantId || value.room_id !== room()
        || (intent.kind === 'level' ? value.level !== intent.level : value.muted !== intent.muted)) throw new Error('房间通知设置回执或归属无效，结果未确认')
    }, onDenied: (reason) => props.onAccessLost?.(room(), reason),
  })
  let previous: RoomNotificationPreferences | undefined
  createEffect(() => { const snapshot = editor.snapshot(); if (snapshot) untrack(() => {
    if (!previous || draft() === previous.level) setDraft(snapshot.level); previous = snapshot
  }) })
  createEffect(() => { void scope(); setOpen(false) })
  createEffect(() => { if (!open()) { previous = undefined; setDraft('all') } })
  const blocked = (): boolean => editor.saving() || editor.loading() || !editor.authorized() || !!editor.pending()
  const changeOpen = (value: boolean): void => {
    if (!value && (editor.pending() || editor.saving() || (editor.snapshot() && draft() !== editor.snapshot()!.level)) && !window.confirm('关闭会丢弃未保存通知草稿/本地原操作记录，不撤销服务器可能已执行的设置。继续？')) return
    setOpen(value)
  }
  const level = (): void => { if (!blocked() && notificationLevel(draft()) && window.confirm('保存当前房间的通知筛选？“全部”只保留已有提及/回复等通知候选，不将每条消息都变成通知；独立静音/DND 仍优先。')) editor.submit(Object.freeze({ kind: 'level', level: draft() })) }
  const mute = (): void => { if (!blocked() && window.confirm('切换本人房间静音？不会隐藏消息/清除未读/改变投递 ACK；不改已保存的房间或线程通知级别。')) editor.submit(Object.freeze({ kind: 'mute', muted: !editor.snapshot()!.muted })) }
  return <IrisDialog open={open()} onOpenChange={changeOpen}>
    <IrisDialogTrigger class="workspace-trigger">房间通知</IrisDialogTrigger>
    <IrisDialogContent class="room-notification-dialog">
      <IrisDialogTitle>当前房间通知</IrisDialogTitle>
      <IrisDialogDescription>只修改本人在这一房间的通知偏好。静音、通知级别、工作区/线程静音和账户 DND 是独立开关；任一抑制条件都可能挡住后续消息通知，其他系统提醒可能不受同一筛选控制。</IrisDialogDescription>
      <Show when={editor.loading()}><p role="status">重新鉴权读取房间通知偏好…</p></Show>
      <Show when={editor.error()}><p role="alert">{editor.error()}</p></Show><Show when={editor.notice()}><p role="status">{editor.notice()}</p></Show>
      <Show when={editor.snapshot()}>{(snapshot) => <section class="notification-saved-state">
        <p>服务器静音：{snapshot().muted ? '已静音' : '未静音'} · 保存级别：{snapshot().explicit ?? `未显式设置（默认 ${snapshot().level}）`}</p>
        <p>“仅提及”按服务器 mention 分类筛选（包含广播/关键词类提醒），不含普通线程回复；“全部”不扩大通知候选集合。已有通知不删除，打开设置不标已读。</p>
      </section>}</Show>
      <fieldset disabled={blocked()}><legend>本人设置</legend>
        <label>房间通知级别<select aria-label="房间通知级别" value={draft()} onChange={(event) => { if (notificationLevel(event.currentTarget.value)) setDraft(event.currentTarget.value) }}>
          <option value="all">全部已有通知候选</option><option value="mentions">仅提及类</option><option value="none">不通知</option></select></label>
        <div class="feature-actions"><IrisButton size="sm" disabled={draft() === editor.snapshot()?.level} onClick={level}>保存房间通知级别</IrisButton>
          <IrisButton size="sm" variant="outline" onClick={mute}>{editor.snapshot()?.muted ? '取消房间静音' : '静音当前房间'}</IrisButton></div>
      </fieldset>
      <Show when={editor.pending()}><p>原操作结果未确认，只保留本面板内存；刷新不自动重发。人工重试保持目标/输入，但可能覆盖其他设备的新设置。</p>
        <div class="feature-actions"><IrisButton size="sm" disabled={editor.saving() || editor.loading() || !editor.authorized()} onClick={editor.retry}>重试原房间通知设置</IrisButton><IrisButton size="sm" variant="outline" disabled={editor.saving()} onClick={editor.abandon}>放弃本地房间通知记录</IrisButton></div></Show>
      <div class="feature-actions"><IrisButton size="sm" variant="outline" disabled={editor.loading() || editor.saving()} onClick={() => void editor.refresh()}>刷新房间通知核对</IrisButton><IrisButton size="sm" variant="outline" onClick={() => changeOpen(false)}>关闭</IrisButton></div>
    </IrisDialogContent>
  </IrisDialog>
}
