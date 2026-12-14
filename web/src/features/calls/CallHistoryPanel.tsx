import { createComputed, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger,
} from '@iris-ui-kit/solid'
import { ApiError } from '../../core/api/http'
import { CALL_HISTORY_LIMIT, readCallHistory, type CallHistoryEntry } from './callHistoryApi'
import { CallReportPanel } from './CallReportPanel'
import './call_history.css'

type HistoryState = { phase: 'idle' | 'loading' } | { phase: 'error'; message: string }
  | { phase: 'loaded'; calls: CallHistoryEntry[] }

const formatTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })

function callStatus(entry: CallHistoryEntry): string {
  if (!entry.ended_at) return '尚未结束'
  switch (entry.end_reason) {
    case 'hangup': return '已挂断'
    case 'declined': return '已拒绝'
    case 'busy': return '对方忙线'
    case 'no_answer': return '未接听'
    case 'canceled': return '已取消'
    case 'media_failed': return '音视频连接失败'
    case 'signaling_failed': return '通话信令失败'
    case 'disconnected': return '信令连接断开'
    case 'timeout': return '通话连接超时'
    case 'forbidden': return '通话权限已变化'
    case 'shutdown': return '服务停止后结束'
    default: return '已结束'
  }
}

function CallTime(props: { value: string }): JSX.Element {
  return <time dateTime={props.value}>{formatTime.format(new Date(props.value))}</time>
}

export function CallHistoryPanel(props: {
  roomId: string
  participantId: string
  participantName?: (id: string) => string
  onAccessLost?: (room: string, reason: ApiError) => void
}): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [state, setState] = createSignal<HistoryState>({ phase: 'idle' })
  const [selected, setSelected] = createSignal<CallHistoryEntry>()
  let pending: AbortController | undefined
  let content: HTMLElement | undefined
  let focusEpoch = 0

  const clear = (): void => {
    pending?.abort()
    pending = undefined
    focusEpoch += 1
    setSelected(undefined)
    setState({ phase: 'idle' })
  }

  const load = async (): Promise<void> => {
    if (!open() || selected() || pending) return
    const room = props.roomId
    const actor = props.participantId
    const controller = new AbortController()
    pending = controller
    setState({ phase: 'loading' })
    const current = () => pending === controller && open() && props.roomId === room && props.participantId === actor
    try {
      const calls = await readCallHistory(room, controller.signal)
      if (current()) setState({ phase: 'loaded', calls })
    } catch (reason) {
      if (!current()) return
      const status = reason instanceof ApiError ? reason.status : undefined
      const message = status === 401 ? '登录会话已失效。'
        : status === 403 || status === 404 ? '当前会话不可访问。' : '无法读取通话记录，请刷新重试。'
      setState({ phase: 'error', message })
      if (status === 401 || status === 403 || status === 404) props.onAccessLost?.(room, new ApiError(status, null, message))
    } finally {
      if (pending === controller) pending = undefined
    }
  }

  const changeOpen = (visible: boolean): void => {
    if (open() === visible) return
    setOpen(visible)
    if (visible) void load()
    else clear()
  }

  createComputed(on([() => props.roomId, () => props.participantId], () => changeOpen(false), { defer: true }))
  onCleanup(() => { pending?.abort(); pending = undefined; focusEpoch += 1 })

  const calls = (): CallHistoryEntry[] | undefined => {
    const snapshot = state()
    return snapshot.phase === 'loaded' ? snapshot.calls : undefined
  }
  const error = (): string | undefined => {
    const snapshot = state()
    return snapshot.phase === 'error' ? snapshot.message : undefined
  }
  const showReport = (call: CallHistoryEntry): void => {
    if (!open() || selected() || !call.ended_at || !calls()?.includes(call)) return
    const epoch = ++focusEpoch
    setSelected(call)
    queueMicrotask(() => {
      if (epoch !== focusEpoch || !open() || selected() !== call) return
      content?.closest('[role="dialog"]')?.querySelector<HTMLElement>('[data-call-history-title]')?.focus()
    })
  }
  const back = (): void => {
    const call = selected()
    if (!call) return
    const epoch = ++focusEpoch
    setSelected(undefined)
    queueMicrotask(() => {
      if (epoch !== focusEpoch || !open() || selected() || !content?.isConnected) return
      const row = [...content.querySelectorAll<HTMLElement>('[data-call-history-id]')]
        .find((item) => item.dataset.callHistoryId === call.id)
      const target = row?.querySelector<HTMLButtonElement>('button')
        ?? content.querySelector<HTMLButtonElement>('[data-call-history-refresh]')
      target?.focus()
    })
  }
  const reportAccessLost = (room: string, reason: ApiError): void => {
    if (!open() || !selected() || props.roomId !== room) return
    setState({ phase: 'error', message: reason.message })
    props.onAccessLost?.(room, reason)
  }

  return <IrisDialog open={open()} onOpenChange={changeOpen}>
    <IrisDialogTrigger class="workspace-trigger">通话记录</IrisDialogTrigger>
    <IrisDialogContent class="call-history-dialog">
      <IrisDialogTitle data-call-history-title="" tabIndex={-1}><span>{selected() ? '字幕与复盘' : '当前会话通话记录'}</span></IrisDialogTitle>
      <IrisDialogDescription>
        <Show when={selected()?.ended_at} fallback={<>按开始时间显示最近 {CALL_HISTORY_LIMIT} 条通话。</>}>
          {(endedAt) => <>通话结束于 <CallTime value={endedAt()} />。</>}
        </Show>
      </IrisDialogDescription>
      <div ref={(element) => { content = element }}>
        <Show when={selected()} keyed fallback={<>
          <Show when={state().phase === 'loading'}><p role="status">正在读取通话记录…</p></Show>
          <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
          <Show when={calls()}>{(items) => <Show when={items().length} fallback={<p>当前会话没有通话记录。</p>}>
            <ul class="call-history-list"><For each={items()}>{(item) => <li data-call-history-id={item.id}>
              <div class="call-history-heading"><strong>{item.kind === 'audio' ? '语音通话' : '视频通话'}</strong><span>{callStatus(item)}</span></div>
              <dl id={`call-history-meta-${item.id}`}>
                <dt>发起者</dt><dd title={item.initiator}>{props.participantName?.(item.initiator).trim() || item.initiator}</dd>
                <dt>开始</dt><dd><CallTime value={item.started_at} /></dd>
                <dt>结束</dt><dd><Show when={item.ended_at} fallback="—">{(value) => <CallTime value={value()} />}</Show></dd>
              </dl>
              <Show when={item.ended_at}>
                <IrisButton type="button" size="sm" variant="outline" aria-describedby={`call-history-meta-${item.id}`}
                  onClick={() => showReport(item)}>字幕与复盘</IrisButton>
              </Show>
            </li>}</For></ul>
          </Show>}</Show>
        </>}>
          {(call) => <CallReportPanel roomId={props.roomId} callId={call.id} participantId={props.participantId}
            participantName={props.participantName} onAccessLost={reportAccessLost} />}
        </Show>
        <div class="feature-actions">
          <Show when={selected()} fallback={<IrisButton type="button" size="sm" variant="outline" data-call-history-refresh=""
            disabled={state().phase === 'loading'} onClick={() => { void load() }}>刷新通话记录</IrisButton>}>
            <IrisButton type="button" size="sm" variant="outline" onClick={back}>返回通话记录</IrisButton>
          </Show>
          <IrisDialogClose class="session-close">关闭通话记录</IrisDialogClose>
        </div>
      </div>
    </IrisDialogContent>
  </IrisDialog>
}
