import { createSignal, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton, IrisInput } from '@iris-ui-kit/solid'
import { ApiError } from '../../core/api/http'
import { channelDiscoveryApi, channelId, type OwnJoinStatus } from './channel_discovery_api'

const requestLabels = { pending: '等待审批', approved: '申请已批准', denied: '申请已拒绝' } as const

export function OwnChannelJoinRequest(props: {
  workspaceId: string
  member: (room: string) => boolean
  roomsLoading: boolean
  onRefreshRooms: () => void
  onSelectRoom: (room: string) => void
}): JSX.Element {
  const [input, setInput] = createSignal('')
  const [status, setStatus] = createSignal<OwnJoinStatus>()
  const [busy, setBusy] = createSignal<'lookup' | 'submit'>()
  const [error, setError] = createSignal('')
  let controller: AbortController | undefined
  onCleanup(() => controller?.abort())

  const updateInput = (value: string): void => {
    if (busy() === 'submit') return
    controller?.abort()
    setInput(value)
    setStatus(undefined)
    setBusy(undefined)
    setError('')
  }

  const refreshStatus = async (room: string, submitFrom?: OwnJoinStatus): Promise<void> => {
    const attempt = new AbortController()
    controller?.abort()
    controller = attempt
    setBusy(submitFrom ? 'submit' : 'lookup')
    setError('')
    try {
      const next = submitFrom
        ? await channelDiscoveryApi.apply(props.workspaceId, room, submitFrom.request?.id ?? null, attempt.signal)
        : await channelDiscoveryApi.status(props.workspaceId, room, attempt.signal)
      if (attempt.signal.aborted) return
      setStatus(next)
      if (next.is_member !== props.member(room)) props.onRefreshRooms()
    } catch (reason) {
      if (attempt.signal.aborted) return
      setStatus(undefined)
      if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
        setError('无法在当前工作区读取或申请此频道。请核对频道 ID 和访问权限。')
      } else {
        setError(submitFrom ? '申请结果未确认。请先查看申请状态，再决定是否提交。' : '无法查看申请状态，请重试。')
      }
    } finally {
      if (!attempt.signal.aborted) setBusy(undefined)
    }
  }

  const lookup = (): void => {
    if (busy()) return
    try { void refreshStatus(channelId(input())) } catch (reason) { setError((reason as Error).message) }
  }

  const submit = (original: OwnJoinStatus): void => {
    if (busy() || status() !== original || original.is_member || original.request?.status === 'pending') return
    const prompt = original.request ? '提交一份新的加入申请？' : '提交加入该频道的申请？'
    if (window.confirm(prompt)) void refreshStatus(original.room_id, original)
  }

  return <section class="workspace-section" aria-label="申请加入频道">
    <h3>申请加入频道</h3>
    <form class="workspace-form" onSubmit={(event) => { event.preventDefault(); lookup() }}>
      <IrisInput aria-label="频道 ID" placeholder="输入已知的频道 ID" value={input()} maxlength={32}
        disabled={busy() === 'submit'} spellcheck={false} autocapitalize="characters"
        onInput={(event) => updateInput(event.currentTarget.value)} />
      <IrisButton type="submit" size="sm" disabled={!!busy()}>查看申请状态</IrisButton>
    </form>
    <Show when={busy()}><p role="status">{busy() === 'submit' ? '正在提交申请…' : '正在查看申请状态…'}</p></Show>
    <Show when={error()}><p class="feature-error" role="alert">{error()}</p></Show>
    <Show when={!busy() && status()}>{(current) => <>
      <p role="status">{current().request ? requestLabels[current().request!.status]
        : current().is_member ? '你已加入此频道。' : '尚未提交加入申请。'}</p>
      <Show when={current().is_member} fallback={
        <Show when={current().request?.status !== 'pending'}>
          <Show when={current().request?.status === 'approved'}><p>当前成员资格已失效，可以重新提交申请。</p></Show>
          <IrisButton type="button" variant="outline" size="sm" onClick={() => submit(current())}>
            {current().request ? '再次申请加入' : '提交加入申请'}
          </IrisButton>
        </Show>
      }>
        <Show when={props.member(current().room_id)} fallback={
          <IrisButton type="button" variant="outline" size="sm" disabled={props.roomsLoading} onClick={props.onRefreshRooms}>刷新我的房间</IrisButton>
        }>
          <IrisButton type="button" variant="outline" size="sm" onClick={() => props.onSelectRoom(current().room_id)}>打开已加入频道</IrisButton>
        </Show>
      </Show>
    </>}</Show>
  </section>
}
