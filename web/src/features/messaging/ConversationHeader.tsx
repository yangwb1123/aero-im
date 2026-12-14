import { createComputed, createMemo, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger } from '@iris-ui-kit/solid'
import { api, ApiError, type Room } from '../../api'
import { isUlid } from '../../core/api/validation'
import { WebhookPanel } from '../governance/WebhookPanel'
import { ChannelVisibilityPanel } from '../governance/ChannelVisibilityPanel'
import type { ChannelJoinRequest, JoinDecision, JoinRequestPage } from '../governance/api'
import { joinDecisionReceipt, joinRequestPage } from '../governance/contracts'
import { RoomNotificationPanel } from '../notifications/RoomNotificationPanel'
import { RoomResearchPanel } from '../research/RoomResearchPanel'
import { RoomCollaborationPanel } from '../collaboration/RoomCollaborationPanel'
import type { MessageTaskSource } from '../collaboration/messageTaskSource'
import { CallHistoryPanel } from '../calls/CallHistoryPanel'
import { createChannelTopic } from './createChannelTopic'
import '../governance/governance.css'

type QueueScope = Readonly<{ room: string; workspace: string; actor: string }>
type JoinIntent = Readonly<{ epoch: number; scope: QueueScope; row: ChannelJoinRequest; decision: JoinDecision }>

// Private to the current header: no new WS, browser PII storage, profile lookups,
// or generic administration surface. Server authority decides whether it opens.
function JoinRequestPanel(props: { room: Room; participantId: string }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [page, setPage] = createSignal<JoinRequestPage>()
  const [before, setBefore] = createSignal<string>()
  const [loading, setLoading] = createSignal(false)
  const [writing, setWriting] = createSignal(false)
  const [access, setAccess] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [intent, setIntent] = createSignal<JoinIntent>()
  const [retryReady, setRetryReady] = createSignal(false)
  let generation = 0; let disposed = false
  // Aborted slots are released only by their own finally, even across scopes.
  let readSlot: AbortController | undefined; let writeSlot: AbortController | undefined
  const scope = (): QueueScope => ({ room: props.room.id, workspace: props.room.workspace_id ?? '', actor: props.participantId })
  const active = (epoch: number, owner: QueueScope): boolean => !disposed && open() && generation === epoch
    && owner.room === props.room.id && owner.workspace === props.room.workspace_id && owner.actor === props.participantId
  const clear = (): void => {
    generation += 1; readSlot?.abort(); writeSlot?.abort()
    setPage(undefined); setBefore(undefined); setIntent(undefined); setRetryReady(false)
    setLoading(false); setWriting(false); setAccess(false); setError(''); setNotice('')
  }
  const failure = (reason: unknown, decisionFailure = false): void => {
    setPage(undefined); setAccess(false)
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
      setIntent(undefined); setRetryReady(false)
      setNotice('')
      setError(reason.status === 403 ? decisionFailure
        ? '决定被拒绝；请刷新核对管理权限与申请者资格，这不代表整个房间失权。'
        : '当前无待审管理权限；这不代表失去整个房间访问权。'
        : reason.status === 401 ? '需要重新验证登录；本队列已清除。' : '原申请或频道不可读取，不能推断决定结果。')
    } else setError('读取或校验失败；没有可用的当前队列，请显式刷新核对。')
  }
  const load = async (cursor?: string, quiet = false): Promise<void> => {
    if (!open() || disposed) return
    if (readSlot || writeSlot) { setNotice('上一次操作正在结束；结束后可显式刷新，关闭不等于服务器撤销。'); return }
    const owner = scope(); const epoch = generation
    if (![owner.room, owner.workspace, owner.actor].every(isUlid)) { clear(); setError('当前频道、工作区或账户标识无效。'); return }
    const controller = new AbortController(); readSlot = controller
    setLoading(true); setBefore(cursor); setAccess(false); setPage(undefined); setError(''); if (!quiet) setNotice('')
    try {
      const value = await api.listJoinRequests(owner.room, cursor, controller.signal)
      if (!active(epoch, owner) || controller.signal.aborted) return
      setPage(joinRequestPage(value, owner.room, owner.workspace, cursor)); setBefore(cursor); setAccess(true)
    } catch (reason) { if (active(epoch, owner) && !controller.signal.aborted) failure(reason) }
    finally {
      if (readSlot === controller) readSlot = undefined
      if (active(epoch, owner)) setLoading(false)
    }
  }
  const reconcile = async (original = intent()): Promise<void> => {
    if (!original || readSlot || !active(original.epoch, original.scope)) return
    const epoch = original.epoch; const controller = new AbortController(); readSlot = controller
    setLoading(true); setRetryReady(false); setError('')
    try {
      const value = await api.getJoinRequest(original.scope.room, original.row.id, controller.signal)
      if (!active(epoch, original.scope) || controller.signal.aborted || intent() !== original) return
      const row = joinDecisionReceipt(value, original.scope.room, original.row)
      setAccess(true)
      if (row.status === 'pending') {
        setRetryReady(true); setNotice('原申请仍待审；需人工重新确认原决定，不会自动重发。')
      } else {
        setIntent(undefined)
        setPage((previous) => previous ? { ...previous, requests: previous.requests.filter((item) => item.id !== row.id) } : undefined)
        setNotice(`原申请已${row.status === 'approved' ? '批准' : '拒绝'}；已终结，不能反转或复活。`)
      }
    } catch (reason) {
      if (!active(epoch, original.scope) || controller.signal.aborted) return
      // A missing id is NOT a terminal receipt. Retain the uncertain operation,
      // except when authority is gone, which must clear all queue PII.
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) failure(reason)
      else { setError('原申请结果仍不明；只能继续核对，不能重发决定。'); setNotice('') }
    } finally {
      if (readSlot === controller) readSlot = undefined
      if (active(epoch, original.scope)) setLoading(false)
    }
  }
  const execute = async (original: JoinIntent): Promise<void> => {
    if (writeSlot || readSlot || !access() || !active(original.epoch, original.scope)) return
    const epoch = original.epoch; const controller = new AbortController(); writeSlot = controller
    setIntent(original); setRetryReady(false); setWriting(true); setError(''); setNotice('')
    try {
      const value = await api.decideJoinRequest(original.scope.room, original.row.id, original.decision, controller.signal)
      if (!active(epoch, original.scope) || controller.signal.aborted) return
      joinDecisionReceipt(value, original.scope.room, original.row, original.decision)
      setIntent(undefined)
      setPage((previous) => previous ? { ...previous, requests: previous.requests.filter((row) => row.id !== original.row.id) } : undefined)
      setNotice(`服务器已确认${original.decision === 'approved' ? '批准并授予成员访问' : '拒绝且未授予成员访问'}。`)
    } catch (reason) {
      if (!active(epoch, original.scope) || controller.signal.aborted) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) failure(reason, true)
      else {
        setNotice('原决定结果未确认，先核对原申请 ID；不会自动重发。')
        await reconcile(original)
      }
    } finally {
      if (writeSlot === controller) writeSlot = undefined
      if (active(epoch, original.scope)) setWriting(false)
    }
  }
  const decide = (row: ChannelJoinRequest, decision: JoinDecision): void => {
    if (!access() || intent() || loading() || writing() || readSlot || writeSlot || !page()?.requests.includes(row)) return
    const original = Object.freeze({ epoch: generation, scope: Object.freeze(scope()), row: Object.freeze({ ...row }), decision })
    if (window.confirm(`${decision === 'approved' ? '批准该原申请并授予频道成员访问' : '拒绝该原申请且不授予成员访问'}？申请 ID：${row.id}。决定后不能反转。`)) void execute(original)
  }
  const retry = (): void => {
    const original = intent()
    if (original && retryReady() && !loading() && !writing() && window.confirm(`已核对为 pending。重新确认原申请 ${original.row.id} 的${original.decision === 'approved' ? '批准' : '拒绝'}决定？竞争决定仍以服务器终态为准。`)) void execute(original)
  }
  const scopeKey = createMemo(() => JSON.stringify([props.room.id, props.room.workspace_id, props.participantId]))
  createComputed(on(scopeKey, () => { clear(); setOpen(false) }))
  createComputed(on(open, (visible) => { clear(); if (visible) void load(undefined) }))
  const refresh = (): void => {
    if (document.hidden || !open() || loading() || writing() || readSlot || writeSlot || disposed) return
    if (intent()) void reconcile(); else void load(before(), true)
  }
  const timer = window.setInterval(refresh, 15_000)
  document.addEventListener('visibilitychange', refresh)
  onCleanup(() => { disposed = true; clear(); window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh) })
  const disabled = (): boolean => loading() || writing() || !access() || !!intent()
  return <IrisDialog open={open()} onOpenChange={setOpen}>
    <IrisDialogTrigger class="workspace-trigger">加入申请</IrisDialogTrigger>
    <IrisDialogContent class="join-request-dialog">
      <IrisDialogTitle>当前频道加入申请</IrisDialogTitle>
      <IrisDialogDescription>仅有效工作区成员中的频道创建者或工作区 Admin/Owner 可处理。每页最多 50 条；只保留当前页。关闭不撤销服务器可能已执行的决定。</IrisDialogDescription>
      <Show when={loading()}><p role="status">重新鉴权读取加入申请…</p></Show>
      <Show when={writing()}><p role="status">提交原申请决定…</p></Show>
      <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <Show when={intent()}><section class="join-request-uncertain">
        <p>原申请结果需核对；只保留一个原操作，不能改为其他决定。</p>
        <p>原申请 ID：{intent()?.row.id} · 原决定：{intent()?.decision === 'approved' ? '批准' : '拒绝'}</p>
        <IrisButton size="sm" variant="outline" disabled={loading() || writing()} onClick={() => void reconcile()}>核对原申请状态</IrisButton>
        <IrisButton size="sm" disabled={!retryReady() || loading() || writing()} onClick={retry}>重新确认原决定</IrisButton>
      </section></Show>
      <Show when={access() && page()?.requests.length === 0 && !intent()}><p>当前页没有待审申请。</p></Show>
      <ul class="join-request-list"><For each={page()?.requests ?? []}>{(row) => <li data-join-request-id={row.id}>
        <strong>申请者：{row.requester_id}</strong><small>申请 ID：{row.id}</small><time dateTime={row.created_at}>{row.created_at}</time>
        <div class="feature-actions"><IrisButton size="sm" disabled={disabled()} onClick={() => decide(row, 'approved')}>批准加入</IrisButton>
          <IrisButton size="sm" variant="outline" disabled={disabled()} onClick={() => decide(row, 'denied')}>拒绝加入</IrisButton></div>
      </li>}</For></ul>
      <div class="feature-actions">
        <IrisButton size="sm" variant="outline" disabled={loading() || writing() || !!intent()} onClick={() => void load(before())}>刷新待审页</IrisButton>
        <IrisButton size="sm" variant="outline" disabled={loading() || writing() || !!intent()} onClick={() => void load(undefined)}>返回待审首批</IrisButton>
        <IrisButton size="sm" variant="outline" disabled={disabled() || !page()?.next_cursor} onClick={() => void load(page()?.next_cursor ?? undefined)}>更早加入申请</IrisButton>
        <IrisButton size="sm" variant="outline" onClick={() => setOpen(false)}>关闭</IrisButton>
      </div>
    </IrisDialogContent>
  </IrisDialog>
}

export function ConversationHeader(props: {
  room: Room; participantId: string; readDisabled: boolean; onRead: () => void
  readNotice: string; readError: string; onLocate: (id: string) => Promise<boolean>
  onAccessLost?: (room: string, error: ApiError) => void
  taskFromMessage?: MessageTaskSource
  taskSourceAvailable: (source: MessageTaskSource) => boolean
  callActions?: JSX.Element
  callParticipantName?: (id: string) => string
  subscribe: (event: string, callback: (frame: { room_id?: string }) => void) => () => void
}): JSX.Element {
  const channelTopic = createChannelTopic(() => props.room, () => props.participantId, props.subscribe)
  return <>
    <header class="conversation-header">
      <div><span class="eyebrow">{props.room.kind ?? 'ROOM'}</span>
        <h1>{props.room.name?.trim() || `${props.room.kind ?? 'room'} · ${props.room.id.slice(0, 8)}`}</h1>
        <p>{channelTopic.topic() ?? '与团队实时交流'}</p></div>
      <div class="feature-actions">
        {props.callActions}
        <CallHistoryPanel roomId={props.room.id} participantId={props.participantId}
          participantName={props.callParticipantName} onAccessLost={props.onAccessLost} />
        <RoomResearchPanel roomId={props.room.id} workspaceId={props.room.workspace_id ?? ''} participantId={props.participantId} onLocate={props.onLocate} onAccessLost={props.onAccessLost} />
        <Show when={props.room.kind === 'channel'}><JoinRequestPanel room={props.room} participantId={props.participantId} /></Show>
        <Show when={props.room.kind === 'channel' && isUlid(props.room.workspace_id) && isUlid(props.room.id)}>
          <ChannelVisibilityPanel workspace={props.room.workspace_id!} room={props.room.id} onTopicChanged={channelTopic.refresh} />
        </Show>
        <WebhookPanel room={props.room} participantId={props.participantId} onAccessLost={props.onAccessLost} />
        <RoomNotificationPanel room={props.room} participantId={props.participantId} onAccessLost={props.onAccessLost} />
        <RoomCollaborationPanel roomId={props.room.id} participantId={props.participantId} onLocate={props.onLocate} subscribe={props.subscribe}
          taskFromMessage={props.taskFromMessage} taskSourceAvailable={props.taskSourceAvailable} />
        <IrisButton type="button" size="sm" variant="outline" disabled={props.readDisabled} onClick={props.onRead}>标记当前房间已读</IrisButton>
        <span class="room-id">{props.room.id.slice(0, 12)}…</span>
      </div>
    </header>
    <Show when={props.readNotice}><p role="status" class="inline-alert">{props.readNotice}</p></Show>
    <Show when={props.readError}><p class="muted inline-alert">{props.readError}</p></Show>
  </>
}
