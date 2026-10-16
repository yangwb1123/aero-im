import { createEffect, createMemo, createSignal, Show, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger } from '@iris-ui-kit/solid'
import { api, type ApiError, type Workspace } from '../../api'
import { createPreferenceEditor } from './createPreferenceEditor'
import { workspacePreferences } from './preferences_contracts'
import type { WorkspaceNotificationPreferences } from './preferences_api'
import './notifications.css'

type Intent = Readonly<{ workspace: string; muted: boolean }>

export function WorkspaceNotificationPanel(props: {
  workspace: Workspace; participantId: string; onAccessLost: (reason: ApiError) => void
}): JSX.Element {
  const workspace = createMemo(() => props.workspace.id)
  const scope = createMemo(() => `${props.participantId}:${workspace()}`)
  const [open, setOpen] = createSignal(false)
  const editor = createPreferenceEditor<WorkspaceNotificationPreferences, Intent>({
    open, scope,
    read: (signal) => api.workspaceNotificationPreferences(workspace(), signal),
    validate: (value) => workspacePreferences(value, props.participantId, workspace()),
    write: (intent, signal) => api.setWorkspaceNotificationMute(intent.workspace, intent.muted, signal),
    verify: (value, intent) => {
      const result = workspacePreferences(value, props.participantId, intent.workspace)
      if (result.muted !== intent.muted) throw new Error('工作区静音回执不符合原操作，结果未确认')
    },
    onDenied: props.onAccessLost,
  })
  createEffect(() => { void scope(); setOpen(false) })
  const blocked = (): boolean => editor.loading() || editor.saving() || !editor.authorized() || !!editor.pending()
  const changeOpen = (value: boolean): void => {
    if (!value && (editor.pending() || editor.saving()) && !window.confirm('关闭丢弃本面板原操作记录，不撤销服务端可能已执行的工作区静音。继续？')) return
    setOpen(value)
  }
  const toggle = (): void => {
    if (blocked() || !window.confirm('切换本人在当前工作区的独立静音？只抑制后续消息通知，不隐藏消息、不退出工作区、不清除未读或其他静音/DND 设置。')) return
    editor.submit(Object.freeze({ workspace: workspace(), muted: !editor.snapshot()!.muted }))
  }
  return <IrisDialog open={open()} onOpenChange={changeOpen}>
    <IrisDialogTrigger class="workspace-trigger">工作区通知</IrisDialogTrigger>
    <IrisDialogContent class="workspace-notification-dialog">
      <IrisDialogTitle>工作区通知 · {props.workspace.name}</IrisDialogTitle>
      <IrisDialogDescription>只修改本人的工作区级静音，只抑制后续消息通知，不隐藏消息、不清除未读。房间/线程静音、各自通知级别和账户 DND/一次性暂停保持独立；取消这里的静音不保证恢复通知，也不影响其他系统提醒。</IrisDialogDescription>
      <Show when={editor.loading()}><p role="status">读取本人工作区静音…</p></Show>
      <Show when={editor.error()}><p role="alert">{editor.error()}</p></Show>
      <Show when={editor.notice()}><p role="status">{editor.notice()}</p></Show>
      <Show when={editor.snapshot()}>{(saved) => <section class="notification-saved-state">
        <p>服务器工作区静音：{saved().muted ? '已静音' : '未静音'}</p>
        <p>状态只是本人偏好，不授予成员身份或房间访问。关闭不撤销服务器设置，打开不标记任何内容已读。</p>
      </section>}</Show>
      <IrisButton size="sm" variant="outline" disabled={blocked()} onClick={toggle}>{editor.snapshot()?.muted ? '取消工作区静音' : '静音当前工作区'}</IrisButton>
      <Show when={editor.pending()}><p>结果未确认，仅保留面板内存；刷新不会重发。人工重试保留原目标/静音值，可能覆盖另一设备的新设置。</p>
        <div class="feature-actions">
          <IrisButton size="sm" disabled={editor.saving() || editor.loading() || !editor.authorized()} onClick={editor.retry}>重试原工作区静音</IrisButton>
          <IrisButton size="sm" variant="outline" disabled={editor.saving()} onClick={editor.abandon}>放弃本地工作区静音记录</IrisButton>
        </div>
      </Show>
      <div class="feature-actions">
        <IrisButton size="sm" variant="outline" disabled={editor.loading() || editor.saving()} onClick={() => void editor.refresh()}>刷新工作区静音核对</IrisButton>
        <IrisButton size="sm" variant="outline" onClick={() => changeOpen(false)}>关闭</IrisButton>
      </div>
    </IrisDialogContent>
  </IrisDialog>
}
