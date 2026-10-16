import { createSignal, onCleanup, Show, type JSX } from 'solid-js'
import { IrisBadge, IrisButton } from '@iris-ui-kit/solid'
import type { ConnectionState } from '../../core/realtime/createConnectionState'
import type { PendingSummary } from './pending_summary'
import './messaging.css'

function connectionLabel(state: ConnectionState): string {
  if (state.phase() === 'auth') return '登录需恢复'
  if (state.phase() === 'storage_blocked') return '本地存储阻塞'
  if (state.browserOffline()) return '浏览器离线提示'
  if (state.phase() === 'connected') return '实时已连接'
  return state.phase() === 'connecting' ? '正在连接' : '正在重连'
}
export function ConnectionBadge(props: { state: ConnectionState }): JSX.Element {
  return <IrisBadge tone={props.state.phase() === 'connected' && !props.state.browserOffline() ? 'success' : 'warning'} variant="subtle">
    {connectionLabel(props.state)}
  </IrisBadge>
}
export function ConnectionBanner(props: {
  state: ConnectionState
  pending: PendingSummary
  onLogin: () => Promise<void>
}): JSX.Element {
  const [reauthing, setReauthing] = createSignal(false)
  const [loginError, setLoginError] = createSignal('')
  let disposed = false
  onCleanup(() => { disposed = true })
  const login = async (): Promise<void> => {
    if (reauthing()) return
    setReauthing(true)
    setLoginError('')
    try { await props.onLogin() } catch {
      if (!disposed) setLoginError('无法完成退出，请重试；未把待发消息视为成功。')
    } finally { if (!disposed) setReauthing(false) }
  }
  return <Show when={props.state.phase() !== 'connected' || props.state.browserOffline() || props.pending.total > 0}>
    <section class="connection-banner" data-connection-phase={props.state.phase()} role="status" aria-live="polite" aria-atomic="true">
      <strong>{connectionLabel(props.state)}</strong>
      <Show when={props.state.browserOffline()}>
        <p>浏览器网络状态只是提示；已有连接可能尚未断开，以服务器确认结果为准。</p>
      </Show>
      <Show when={props.state.phase() === 'auth'} fallback={
        <Show when={props.state.phase() === 'storage_blocked'} fallback={
          <Show when={props.state.phase() !== 'connected'}>
            <p>草稿不会因断线清空。消息可加入原待发送队列，恢复连接后沿用原消息 ID 重试；入队或写入连接都不代表服务器已确认。</p>
          </Show>
        }>
          <p>已暂停自动重连，请先恢复本地存储，再用下方消息缓存的恢复操作。草稿保留；原队列不会提前发送。</p>
        </Show>
      }>
        <p>登录失效时不继续发送。重新登录后核对原账户的待发消息；不把结果未确认显示为成功。</p>
        <IrisButton type="button" size="sm" variant="outline" disabled={reauthing()} onClick={() => void login()}>
          {reauthing() ? '正在退出旧登录…' : '重新登录'}
        </IrisButton>
      </Show>
      <Show when={loginError()}><p role="alert">{loginError()}</p></Show>
      <Show when={props.pending.total > 0}>
        <p class="connection-pending-summary">本房间待处理 {props.pending.total}：等待连接 {props.pending.waiting} · 待确认 {props.pending.sending} · 重试中 {props.pending.retrying} · 失败或未确认 {props.pending.failed}</p>
        <p>重连不保证全部历史已同步；失败或不明结果请先核对，再用原消息的“重试发送”，不要另发一条。</p>
      </Show>
      <Show when={props.pending.persistenceWarnings > 0}><p class="message-persistence-warning">有 {props.pending.persistenceWarnings} 条消息未可靠保存到本地；刷新或关闭页面可能丢失。</p></Show>
      <Show when={props.state.canRetry()}>
        <IrisButton type="button" size="sm" variant="outline" onClick={() => props.state.retry()}>立即重连</IrisButton>
      </Show>
    </section>
  </Show>
}
