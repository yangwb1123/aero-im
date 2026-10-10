import { createEffect, createSignal, onCleanup, untrack, type Accessor } from 'solid-js'
import { api, ApiError } from '../../api'
import { isUlid } from '../../core/api/validation'
import { createdHook, deliveryPage, hookPage } from './webhook_contracts'
import type { CreatedHook, HookDelivery, HookDirection, HookPage, IncomingInput, OutgoingInput } from './webhook_api'

type Intent = Readonly<{ room: string; workspace: string; actor: string } & (
  { kind: 'incoming'; body: IncomingInput & { client_create_id: string } }
  | { kind: 'outgoing'; body: OutgoingInput & { client_create_id: string } }
  | { kind: 'revoke'; direction: HookDirection; id: string }
  | { kind: 'requeue'; id: string; key: string; hook: string }
)>
export function createWebhooks(options: {
  roomId: Accessor<string>; workspaceId: Accessor<string>; participantId: string; open: Accessor<boolean>
  onRoomAccessLost?: (room: string, reason: ApiError) => void
}) {
  const [page, setPage] = createSignal<HookPage>()
  const [incomingBefore, setIncomingBefore] = createSignal<string>()
  const [outgoingBefore, setOutgoingBefore] = createSignal<string>()
  const [admin, setAdmin] = createSignal(false)
  const [access, setAccess] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [writing, setWriting] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [pending, setPending] = createSignal<Intent>()
  const [secret, setSecret] = createSignal<CreatedHook>()
  const [selected, setSelected] = createSignal('')
  const [deadOnly, setDeadOnly] = createSignal(false)
  const [deliveries, setDeliveries] = createSignal<HookDelivery[]>([])
  const [deliveryBefore, setDeliveryBefore] = createSignal<string>()
  const [deliveryLoading, setDeliveryLoading] = createSignal(false)
  let generation = 0; let listRevision = 0; let detailRevision = 0; let disposed = false
  let readAbort: AbortController | undefined; let writeAbort: AbortController | undefined; let detailAbort: AbortController | undefined
  let secretTimer: ReturnType<typeof setTimeout> | undefined
  const active = (attempt: number, room: string, workspace: string): boolean => !disposed && options.open()
    && generation === attempt && options.roomId() === room && options.workspaceId() === workspace
  const clearSecret = (): void => { if (secretTimer !== undefined) clearTimeout(secretTimer); secretTimer = undefined; setSecret(undefined) }
  const clearDetails = (): void => { detailRevision += 1; detailAbort?.abort(); setSelected(''); setDeliveries([]); setDeliveryBefore(undefined); setDeliveryLoading(false) }
  const invalidate = (): void => { setPage(undefined); setAccess(false); setAdmin(false); setPending(undefined); clearSecret(); clearDetails() }
  const fail = (reason: unknown, roomFailure = false, detailsFailure = false): void => {
    setError(reason instanceof Error ? reason.message : 'Webhook 操作失败')
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
      if (detailsFailure) { setAdmin(false); clearDetails(); setPending(undefined) }
      else { invalidate(); if (roomFailure) options.onRoomAccessLost?.(options.roomId(), reason) }
    }
  }
  const loadDetails = async (cursor?: string, quiet = false): Promise<void> => {
    const hook = selected(); if (!hook || !admin()) return
    const attempt = generation; const revision = ++detailRevision; const room = options.roomId(); const workspace = options.workspaceId(); const dead = deadOnly()
    detailAbort?.abort(); detailAbort = new AbortController(); const signal = detailAbort.signal
    setDeliveryLoading(true); if (!quiet) { setDeliveries([]); setError('') }
    try {
      const rows = deliveryPage(await api.listHookDeliveries(hook, dead, cursor, signal), hook, dead, cursor)
      if (!active(attempt, room, workspace) || revision !== detailRevision || hook !== selected() || dead !== deadOnly() || !admin() || signal.aborted) return
      setDeliveries(rows); setDeliveryBefore(cursor)
    } catch (reason) {
      if (active(attempt, room, workspace) && revision === detailRevision && !signal.aborted) { setDeliveries([]); fail(reason, false, true) }
    } finally { if (active(attempt, room, workspace) && revision === detailRevision) setDeliveryLoading(false) }
  }
  const load = async (incoming = incomingBefore(), outgoing = outgoingBefore(), quiet = false): Promise<void> => {
    const attempt = generation; const revision = ++listRevision; const room = options.roomId(); const workspace = options.workspaceId()
    if (!isUlid(room) || !isUlid(workspace)) { invalidate(); setError('当前房间/工作区归属无效'); return }
    readAbort?.abort(); readAbort = new AbortController(); const signal = readAbort.signal
    setLoading(true); setAccess(false); if (!quiet) { setPage(undefined); setError(''); setNotice('') }
    try {
      const [result, membership] = await Promise.allSettled([
        api.listRoomWebhooks(room, incoming, outgoing, signal), api.workspaceMembership(workspace),
      ])
      if (!active(attempt, room, workspace) || revision !== listRevision || signal.aborted) return
      if (result.status === 'rejected') { invalidate(); fail(result.reason, true); return }
      const rows = hookPage(result.value, room, workspace, incoming, outgoing)
      const role = membership.status === 'fulfilled' ? membership.value : undefined
      const canAdmin = role?.workspace_id === workspace && role.participant_id === options.participantId && ['owner', 'admin'].includes(role.role)
      setAdmin(canAdmin); if (!canAdmin) { clearDetails(); if (pending()?.kind === 'requeue') setPending(undefined) }
      setPage(rows); setIncomingBefore(incoming); setOutgoingBefore(outgoing); setAccess(true)
      if (selected() && !rows.outgoing.some((hook) => hook.id === selected())) clearDetails()
      if (selected() && !deliveryLoading()) await loadDetails(deliveryBefore(), true)
    } catch (reason) { if (active(attempt, room, workspace) && revision === listRevision) { invalidate(); fail(reason) } }
    finally { if (active(attempt, room, workspace) && revision === listRevision) setLoading(false) }
  }
  const execute = async (intent: Intent): Promise<void> => {
    if (writing() || !access() || intent.room !== options.roomId() || intent.workspace !== options.workspaceId() || intent.actor !== options.participantId) return
    if (intent.kind === 'requeue' && !admin()) { setError('需要重新确认当前有效管理员身份'); return }
    const attempt = generation; writeAbort?.abort(); writeAbort = new AbortController(); const signal = writeAbort.signal
    setPending(intent); setWriting(true); setError(''); setNotice(''); clearSecret()
    try {
      let result: unknown
      if (intent.kind === 'incoming') result = await api.createIncomingHook(intent.room, intent.body, signal)
      else if (intent.kind === 'outgoing') result = await api.createOutgoingHook(intent.room, intent.body, signal)
      else if (intent.kind === 'revoke') result = await api.revokeHook(intent.direction, intent.id, signal)
      else result = await api.requeueHookDelivery(intent.id, intent.key, signal)
      if (!active(attempt, intent.room, intent.workspace) || signal.aborted) return
      if (intent.kind === 'incoming' || intent.kind === 'outgoing') {
        const receipt = createdHook(result, intent.kind, intent.room)
        if (!receipt.replayed && !document.hidden) { setSecret(receipt); secretTimer = setTimeout(clearSecret, 300_000) }
        setNotice(receipt.replayed ? `原请求已确认为 ${receipt.id}；明文凭据不能再次取回。核对/撤销旧 Hook 后才能决定是否另建。`
          : document.hidden ? `已创建 ${receipt.id}；返回时页面不可见，明文未展示且不能再次取回。请核对后决定是否撤销。`
            : `已创建 ${receipt.id}。明文仅本次显示，5 分钟/隐藏/关闭后清除。`)
      } else setNotice(intent.kind === 'revoke' ? '服务器已确认撤销；不删除历史消息，也不能撤回已开始的外部 HTTP。' : '服务器已确认一次持久重排；仍遵守退避/重试上限，外部结果不保证 exactly-once。')
      setPending(undefined)
      await load(incomingBefore(), outgoingBefore(), true)
    } catch (reason) {
      if (!active(attempt, intent.room, intent.workspace) || signal.aborted) return
      const unknown = !(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500 || reason.status === 429 || reason.status === 413
      if (!unknown) setPending(undefined)
      fail(reason, reason instanceof ApiError && [401, 403].includes(reason.status) && intent.kind !== 'requeue', intent.kind === 'requeue')
      if (unknown) setNotice('服务器结果未确认；先刷新核对。原操作只在本面板内存保留，重试保留目标/输入/UUID，不会再次暴露已创建凭据。关闭或放弃不撤销服务端操作。')
    } finally { if (active(attempt, intent.room, intent.workspace)) setWriting(false) }
  }
  const scope = () => ({ room: options.roomId(), workspace: options.workspaceId(), actor: options.participantId })
  const createIncoming = (body: IncomingInput): void => {
    if (pending() || writing() || !access()) return
    try { void execute(Object.freeze({ ...scope(), kind: 'incoming', body: Object.freeze({ ...body, client_create_id: crypto.randomUUID() }) })) }
    catch { setError('无法生成稳定请求 UUID，尚未发送') }
  }
  const createOutgoing = (body: OutgoingInput): void => {
    if (pending() || writing() || !access()) return
    try { void execute(Object.freeze({ ...scope(), kind: 'outgoing', body: Object.freeze({ ...body, events: Object.freeze([...body.events]), client_create_id: crypto.randomUUID() }) })) }
    catch { setError('无法生成稳定请求 UUID，尚未发送') }
  }
  const revoke = (direction: HookDirection, id: string): void => {
    if (pending() || writing() || !access() || !page()?.[direction].some((hook) => hook.id === id)) return
    if (window.confirm('撤销这个房间共享 Webhook？入站会移除专用 Bot 成员边，历史消息保留；出站不保证取消已开始的 HTTP。')) void execute(Object.freeze({ ...scope(), kind: 'revoke', direction, id }))
  }
  const requeue = (id: string): void => {
    if (pending() || writing() || !admin() || !deliveries().some((row) => row.id === id && row.status === 'dead' && row.requeueable)) return
    if (!window.confirm('将这一条 DLQ 持久重排一次？原外部调用可能已经成功，接收方需稳定去重；不承诺 exactly-once。')) return
    try { void execute(Object.freeze({ ...scope(), kind: 'requeue', id, key: crypto.randomUUID(), hook: selected() })) }
    catch { setError('无法生成稳定重排 UUID，尚未发送') }
  }
  const retry = (): void => { const intent = pending(); if (intent && window.confirm('重试结果未确认的原操作？保持原输入/目标/UUID；创建重放只返回原 ID，不补发凭据。')) void execute(intent) }
  const abandon = (): void => { if (!writing() && window.confirm('仅放弃本地原操作记录？服务端可能已经执行；这不是撤销。')) { setPending(undefined); setNotice('本地记录已放弃。请核对服务器资源后再决定是否创建新的操作。') } }
  createEffect(() => {
    void options.roomId(); void options.workspaceId(); const visible = options.open()
    generation += 1; listRevision += 1; readAbort?.abort(); writeAbort?.abort(); invalidate()
    setIncomingBefore(undefined); setOutgoingBefore(undefined); setDeadOnly(false); setLoading(false); setWriting(false); setError(''); setNotice('')
    if (visible) untrack(() => { void load(undefined, undefined) })
  })
  const refresh = (): void => {
    if (document.hidden) { clearSecret(); return }
    if (options.open() && !loading() && !writing() && !disposed) void load(incomingBefore(), outgoingBefore(), true)
  }
  const timer = window.setInterval(refresh, 15_000)
  document.addEventListener('visibilitychange', refresh)
  onCleanup(() => { disposed = true; generation += 1; readAbort?.abort(); writeAbort?.abort(); invalidate(); window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh) })
  return { page, admin, access, loading, writing, error, notice, pending, secret, selected, deadOnly, deliveries, deliveryLoading,
    incomingBefore, outgoingBefore, deliveryBefore, clearSecret, createIncoming, createOutgoing, revoke, requeue, retry, abandon,
    refresh: () => load(incomingBefore(), outgoingBefore()), first: () => load(undefined, undefined),
    next: (direction: HookDirection) => load(direction === 'incoming' ? page()?.incoming.at(-1)?.id : incomingBefore(), direction === 'outgoing' ? page()?.outgoing.at(-1)?.id : outgoingBefore()),
    select: (id: string) => { if (admin() && page()?.outgoing.some((hook) => hook.id === id)) { clearDetails(); setSelected(id); void loadDetails() } },
    filterDead: (dead: boolean) => { setDeadOnly(dead); void loadDetails() }, firstDeliveries: () => loadDetails(),
    nextDeliveries: () => loadDetails(deliveries().at(-1)?.id),
  }
}
