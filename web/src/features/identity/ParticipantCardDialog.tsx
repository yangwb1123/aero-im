import { createEffect, createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogContent, IrisDialogDescription, IrisDialogTitle } from '@iris-ui-kit/solid'
import { createParticipantCard } from './createParticipantCard'
import { statusActive } from './contracts'
import './identity.css'

const labels = [
  ['title', '职位'], ['pronouns', '称谓'], ['timezone', '时区'], ['phone', '联系电话'],
] as const
const kindName = { human: '人类账户', bot: 'Bot', agent: 'Agent' }

export function ParticipantCardDialog(props: {
  subjectId: string; scope: string; returnFocus?: HTMLElement; onClose: () => void; onAuthError?: () => void
}): JSX.Element {
  const state = createParticipantCard({ subject: () => props.subjectId, scope: () => props.scope, onAuthError: props.onAuthError })
  const [clock, setClock] = createSignal(Date.now())
  let expiryTimer: number | undefined
  let focusFrame: number | undefined
  const close = (): void => {
    const target = props.returnFocus
    const scope = props.scope
    props.onClose()
    if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame)
    focusFrame = window.requestAnimationFrame(() => {
      focusFrame = undefined
      const remaining = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')
      if (!props.subjectId && props.scope === scope && target?.isConnected && !target.closest('[hidden], [inert]')
        && (!remaining || remaining.contains(target))) target.focus()
    })
  }
  createEffect(() => {
    const until = state.card()?.status_expires_at
    if (expiryTimer !== undefined) window.clearTimeout(expiryTimer)
    expiryTimer = undefined
    const expire = (): void => {
      setClock(Date.now())
      if (until && Date.parse(until) > Date.now()) {
        expiryTimer = window.setTimeout(expire, Math.min(Date.parse(until) - Date.now(), 2_147_483_647))
      }
    }
    expire()
  })
  onCleanup(() => {
    if (expiryTimer !== undefined) window.clearTimeout(expiryTimer)
    if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame)
  })
  return <IrisDialog open={!!props.subjectId} onOpenChange={(open) => { if (!open) close() }}>
    <IrisDialogContent class="participant-card-dialog">
      <IrisDialogTitle>身份详情</IrisDialogTitle>
      <IrisDialogDescription>这是已登录用户可读取的公开目录资料，由本人填写，非已验证身份或当前工作区角色。页面不读取登录邮箱或远程头像，不将电话/状态写入浏览器存储。</IrisDialogDescription>
      <Show when={state.loading()}><p role="status">读取当前身份资料…</p></Show>
      <Show when={state.error()}><p role="alert">{state.error()}</p></Show>
      <Show when={state.card()}>{(card) => <section class="participant-card-data">
        <h3>{card().display_name}</h3>
        <p>{kindName[card().kind]} · <code>{card().participant_id}</code></p>
        <dl><For each={labels}>{([field, label]) => <div><dt>{label}</dt><dd>{card()[field] || '未设置'}</dd></div>}</For></dl>
        <section aria-label="自定义状态">
          <h4>自定义状态</h4>
          <Show when={statusActive(card(), clock()) && (card().status_text || card().status_emoji)} fallback={<p>未设置或已到期</p>}>
            <p>{card().status_emoji} {card().status_text}</p>
          </Show>
          <Show when={card().status_expires_at}><p>期限：{new Date(card().status_expires_at!).toLocaleString()}（不是在线状态）</p></Show>
        </section>
        <p>资料更新时间：{card().updated_at ? new Date(card().updated_at!).toLocaleString() : '尚未保存资料'}</p>
      </section>}</Show>
      <div class="feature-actions">
        <IrisButton size="sm" variant="outline" disabled={state.loading()} onClick={() => void state.refresh()}>刷新身份详情</IrisButton>
        <IrisButton size="sm" variant="outline" onClick={close}>关闭</IrisButton>
      </div>
    </IrisDialogContent>
  </IrisDialog>
}
