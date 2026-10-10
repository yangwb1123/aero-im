import { createEffect, createMemo, createSignal, For, Show, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger, IrisInput } from '@iris-ui-kit/solid'
import { ApiError, type Room } from '../../api'
import { createWebhooks } from './createWebhooks'
import { incomingInput, outgoingInput } from './webhook_contracts'
import { WEBHOOK_EVENTS, type HookDirection } from './webhook_api'
import './governance.css'

export function WebhookPanel(props: { room: Room; participantId: string; onAccessLost?: (room: string, error: ApiError) => void }): JSX.Element {
  const roomId = createMemo(() => props.room.id); const workspaceId = createMemo(() => props.room.workspace_id ?? '')
  const [open, setOpen] = createSignal(false)
  const [incomingLabel, setIncomingLabel] = createSignal(''); const [botName, setBotName] = createSignal('Webhook')
  const [outgoingLabel, setOutgoingLabel] = createSignal(''); const [url, setUrl] = createSignal('')
  const [events, setEvents] = createSignal<string[]>(['message']); const [allEvents, setAllEvents] = createSignal(false)
  const [inputError, setInputError] = createSignal('')
  const state = createWebhooks({ roomId, workspaceId, participantId: props.participantId, open, onRoomAccessLost: props.onAccessLost })
  createEffect(() => { void roomId(); void workspaceId(); setOpen(false) })
  createEffect(() => {
    if (!open()) { setIncomingLabel(''); setBotName('Webhook'); setOutgoingLabel(''); setUrl(''); setEvents(['message']); setAllEvents(false); setInputError('') }
  })
  const changeOpen = (next: boolean): void => {
    if (!next && (state.secret() || state.pending() || state.writing()) && !window.confirm('关闭会清除本面板明文凭据、草稿和原操作记录，无法再次取回凭据；不会撤销服务器可能已执行的操作。继续？')) return
    setOpen(next)
  }
  const disabled = (): boolean => state.writing() || state.loading() || !!state.pending() || !state.access()
  const createIncoming = (event: Event): void => {
    event.preventDefault(); if (disabled()) return
    try {
      const body = incomingInput(incomingLabel(), botName()); setInputError('')
      if (window.confirm('创建房间共享入站 Webhook 和专用 Bot？持有 URL 的任何人都可向本房间发消息。凭据仅首次显示，关闭/隐藏后无法取回；DM/标记群 DM 由服务器拒绝。')) state.createIncoming(body)
    } catch (reason) { setInputError(reason instanceof Error ? reason.message : '输入无效') }
  }
  const createOutgoing = (event: Event): void => {
    event.preventDefault(); if (disabled()) return
    try {
      if (!allEvents() && events().length === 0) throw new Error('选择至少一个事件，或明确勾选全部事件。')
      const body = outgoingInput(outgoingLabel(), url(), allEvents() ? [] : events()); setInputError('')
      if (window.confirm(`创建房间共享出站 Webhook？${allEvents() ? '全部' : events().join(', ')}事件将外发到该地址，可能含消息/身份信息。服务端检查 DNS/SSRF，HMAC 密钥仅首次显示，接收方需验签及稳定去重。`)) state.createOutgoing(body)
    } catch (reason) { setInputError(reason instanceof Error ? reason.message : '输入无效') }
  }
  const nextDisabled = (direction: HookDirection): boolean => state.loading() || state.writing() || state.page()?.[direction].length !== 50
  return <IrisDialog open={open()} onOpenChange={changeOpen}>
    <IrisDialogTrigger class="workspace-trigger" disabled={!workspaceId()}>房间 Webhook</IrisDialogTrigger>
    <IrisDialogContent class="webhook-dialog">
      <IrisDialogTitle>房间 Webhook</IrisDialogTitle>
      <IrisDialogDescription>有效房间成员可管理共享 Hook；仅有效 Owner/Admin 可读取投递日志和重排 DLQ。不是按创建者授权，也不把 UI 显隐当成权限。</IrisDialogDescription>
      <Show when={inputError()}><p role="alert" class="feature-error">{inputError()}</p></Show>
      <Show when={state.error()}><p role="alert" class="feature-error">{state.error()}</p></Show>
      <Show when={state.notice()}><p role="status">{state.notice()}</p></Show>
      <Show when={state.loading()}><p role="status">重新鉴权读取 Hook…</p></Show>
      <Show when={state.pending()}>
        <p>原操作结果未确认，仅本面板内存保留。刷新不会自动重发；关闭/放弃不撤销服务端操作。创建重放只返回原 ID，不重新提供 token/密钥。</p>
        <div class="feature-actions"><IrisButton size="sm" disabled={state.writing() || state.loading() || !state.access()} onClick={state.retry}>重试原 Webhook 操作</IrisButton>
          <IrisButton size="sm" variant="outline" disabled={state.writing()} onClick={state.abandon}>放弃本地 Webhook 记录</IrisButton></div>
      </Show>
      <Show when={state.secret()}>{(secret) => <section class="webhook-secret">
        <h3>仅本次明文凭据 · {secret().id}</h3><p>请通过安全渠道交给接收方，不放入日志、截图或浏览器存储。5 分钟/隐藏/关闭/切房后清除；无法重新显示。</p>
        <Show when={secret().token}><label>入站 URL（URL 即凭据）<textarea aria-label="入站 Webhook URL" readonly value={secret().url ?? ''} /></label></Show>
        <Show when={secret().secret}><label>出站 HMAC 密钥<textarea aria-label="出站 Webhook 密钥" readonly value={secret().secret ?? ''} /></label></Show>
        <IrisButton size="sm" variant="outline" onClick={state.clearSecret}>清除 Webhook 明文</IrisButton>
      </section>}</Show>
      <div class="feature-actions"><IrisButton size="sm" variant="outline" disabled={state.loading() || state.writing()} onClick={() => void state.refresh()}>刷新 Webhook 核对</IrisButton>
        <IrisButton size="sm" variant="outline" disabled={state.loading() || state.writing()} onClick={() => void state.first()}>返回首批 Webhook</IrisButton></div>
      <p>每个方向只保留当前 50 条窗口，按服务器 ID 倒序；生成的 token/HMAC 不在列表显示。出站地址会向房间成员展示，不要在路径/查询参数中放凭据。关闭面板不删除服务器资源，出站撤销无法召回已开始的外部调用。</p>
      <section><h3>入站 Webhook</h3>
        <Show when={props.room.kind !== 'direct'} fallback={<p>1:1 DM 不允许入站 Bot；标记群 DM 的限制由服务器再次检查。</p>}>
          <form class="webhook-form" onSubmit={createIncoming}><fieldset disabled={disabled()}>
            <label>标签<IrisInput aria-label="入站 Webhook 标签" maxlength={128} value={incomingLabel()} onInput={(event) => setIncomingLabel(event.currentTarget.value)} /></label>
            <label>Bot 名称<IrisInput aria-label="入站 Webhook Bot 名称" maxlength={128} value={botName()} onInput={(event) => setBotName(event.currentTarget.value)} /></label>
            <IrisButton size="sm" type="submit">创建入站 Webhook</IrisButton>
          </fieldset></form>
        </Show>
        <Show when={state.access() && state.page()?.incoming.length === 0}><p>当前窗口没有入站 Hook。</p></Show>
        <ul class="webhook-list"><For each={state.page()?.incoming ?? []}>{(hook) => <li data-webhook-id={hook.id}>
          <strong>{hook.label ?? '未命名入站'}</strong><span>{hook.revoked ? '已撤销' : '可用'} · {hook.id}</span><small>Bot：{hook.bot_id}</small>
          <IrisButton size="sm" variant="outline" disabled={disabled() || hook.revoked} onClick={() => state.revoke('incoming', hook.id)}>撤销入站 Webhook</IrisButton>
        </li>}</For></ul>
        <IrisButton size="sm" variant="outline" disabled={nextDisabled('incoming')} onClick={() => void state.next('incoming')}>更早入站 Webhook</IrisButton>
      </section>
      <section><h3>出站 Webhook</h3>
        <form class="webhook-form" onSubmit={createOutgoing}><fieldset disabled={disabled()}>
          <label>标签<IrisInput aria-label="出站 Webhook 标签" maxlength={128} value={outgoingLabel()} onInput={(event) => setOutgoingLabel(event.currentTarget.value)} /></label>
          <label>接收地址<IrisInput aria-label="出站 Webhook URL" maxlength={2048} value={url()} placeholder="https://receiver.example/hook" onInput={(event) => setUrl(event.currentTarget.value)} /></label>
          <label><input type="checkbox" checked={allEvents()} onChange={(event) => setAllEvents(event.currentTarget.checked)} />明确发送全部事件（空过滤列表）</label>
          <div class="webhook-events"><For each={WEBHOOK_EVENTS}>{(kind) => <label><input type="checkbox" disabled={allEvents()} checked={events().includes(kind)} onChange={(event) => setEvents((previous) => event.currentTarget.checked ? [...new Set([...previous, kind])] : previous.filter((value) => value !== kind))} />{kind}</label>}</For></div>
          <IrisButton size="sm" type="submit">创建出站 Webhook</IrisButton>
        </fieldset></form>
        <Show when={state.access() && state.page()?.outgoing.length === 0}><p>当前窗口没有出站 Hook。</p></Show>
        <ul class="webhook-list"><For each={state.page()?.outgoing ?? []}>{(hook) => <li data-webhook-id={hook.id}>
          <strong>{hook.label ?? '未命名出站'}</strong><span>{hook.revoked ? '已撤销' : '可用'} · {hook.id}</span><span>{hook.url}</span><small>事件：{hook.events.length ? hook.events.join(', ') : '全部'}</small>
          <div class="feature-actions"><IrisButton size="sm" variant="outline" disabled={disabled() || hook.revoked} onClick={() => state.revoke('outgoing', hook.id)}>撤销出站 Webhook</IrisButton>
            <Show when={state.admin()}><IrisButton size="sm" variant="outline" disabled={state.loading() || state.writing()} onClick={() => state.select(hook.id)}>投递日志 / DLQ</IrisButton></Show></div>
        </li>}</For></ul>
        <IrisButton size="sm" variant="outline" disabled={nextDisabled('outgoing')} onClick={() => void state.next('outgoing')}>更早出站 Webhook</IrisButton>
      </section>
      <Show when={state.admin() && state.selected()}>
        <section class="webhook-deliveries"><h3>投递日志 · {state.selected()}</h3>
          <p>只显示元数据；不返回原 body/headers/claim token。event_id 是不透明相关标识，不自动导航。状态和重试次数不证明外部 exactly-once。</p>
          <label><input aria-label="仅显示 Webhook DLQ" type="checkbox" checked={state.deadOnly()} disabled={state.deliveryLoading() || state.writing()} onChange={(event) => state.filterDead(event.currentTarget.checked)} />仅 dead/DLQ</label>
          <Show when={state.deliveryLoading()}><p role="status">读取投递日志…</p></Show>
          <ul class="webhook-list"><For each={state.deliveries()}>{(delivery) => <li data-delivery-id={delivery.id}>
            <strong>{delivery.status} · 尝试 {delivery.attempts} 次</strong><span>{delivery.id}</span><span>HTTP：{delivery.last_status_code ?? '无'} · 事件：{delivery.event_id?.slice(0, 256) ?? '无相关标识'}</span>
            <Show when={delivery.last_error}><pre>{delivery.last_error}</pre></Show><span>下次计划：{delivery.next_attempt_at ?? '无'}</span>
            <Show when={delivery.status === 'dead'}><IrisButton size="sm" variant="outline" disabled={disabled() || !delivery.requeueable || state.page()?.outgoing.find((hook) => hook.id === state.selected())?.revoked} onClick={() => state.requeue(delivery.id)}>重排这一条 DLQ</IrisButton></Show>
          </li>}</For></ul>
          <Show when={!state.deliveryLoading() && state.deliveries().length === 0}><p>当前日志窗口为空。</p></Show>
          <div class="feature-actions"><IrisButton size="sm" variant="outline" disabled={state.deliveryLoading() || state.writing()} onClick={() => void state.firstDeliveries()}>刷新首批投递</IrisButton>
            <IrisButton size="sm" variant="outline" disabled={state.deliveryLoading() || state.writing() || state.deliveries().length !== 50} onClick={() => void state.nextDeliveries()}>更早投递日志</IrisButton></div>
        </section>
      </Show>
      <IrisButton size="sm" variant="outline" onClick={() => changeOpen(false)}>关闭</IrisButton>
    </IrisDialogContent>
  </IrisDialog>
}
