import { createEffect, createUniqueId, For, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger,
} from '@iris-ui-kit/solid'
import { createCreatorLive } from './createCreatorLive'
import { CreatorLiveChatSettings } from './CreatorLiveChatSettings'
import type { CreatorStatus, CreatorStream, StreamCredentials } from './creatorStreams'
import './creator_live.css'

const statusText: Record<CreatorStatus, string> = { idle: '等待推流', live: '直播中', ended: '已结束' }

function CreatorStreamRow(props: { stream: CreatorStream; onSelect: (stream: CreatorStream) => void }): JSX.Element {
  const title = createUniqueId()
  return <li data-creator-stream-id={props.stream.id} data-creator-status={props.stream.status}>
    <div>
      <strong id={title}>{props.stream.title}</strong>
      <p>{props.stream.protocol.toUpperCase()} · {statusText[props.stream.status]}</p>
    </div>
    <IrisButton type="button" size="sm" variant="outline" aria-describedby={title}
      onClick={() => props.onSelect(props.stream)}>管理</IrisButton>
  </li>
}

function CreatorCredentials(props: { credentials: StreamCredentials; onCopy: (field: keyof StreamCredentials) => void; onHide: () => void }): JSX.Element {
  return <section class="creator-live-credentials" aria-label="推流凭据" data-creator-credentials="">
    <p>向外部推流器提供这些凭据。离开此页面会清除显示。</p>
    <label>完整推流地址<input type="text" readOnly autocomplete="off" spellcheck={false} value={props.credentials.ingestUrl} /></label>
    <label>推流密钥<input type="text" readOnly autocomplete="off" spellcheck={false} value={props.credentials.key} /></label>
    <div class="creator-live-actions">
      <IrisButton type="button" size="sm" variant="outline" onClick={() => props.onCopy('ingestUrl')}>复制推流地址</IrisButton>
      <IrisButton type="button" size="sm" variant="outline" onClick={() => props.onCopy('key')}>复制推流密钥</IrisButton>
      <IrisButton type="button" size="sm" variant="ghost" onClick={props.onHide}>隐藏推流凭据</IrisButton>
    </div>
  </section>
}

export function CreatorLivePanel(props: { participantId: string }): JSX.Element {
  const live = createCreatorLive(() => props.participantId)
  let container: HTMLElement | undefined
  let previousId: string | undefined

  const focus = (pick: () => HTMLElement | null | undefined): void => {
    const actor = props.participantId
    const scope = live.selected()?.id
    queueMicrotask(() => {
      if (live.open() && props.participantId === actor && live.selected()?.id === scope && container?.isConnected) pick()?.focus()
    })
  }

  createEffect(() => {
    const current = live.selected()?.id
    if (current === previousId) return
    const original = previousId
    previousId = current
    if (current) focus(() => container?.querySelector('[data-creator-heading]'))
    else if (original) focus(() => {
      const row = [...(container?.querySelectorAll<HTMLElement>('[data-creator-stream-id]') ?? [])]
        .find((item) => item.dataset.creatorStreamId === original)
      return row?.querySelector('button') ?? container?.querySelector('[data-creator-refresh]')
    })
  })

  return <IrisDialog open={live.open()} onOpenChange={live.changeOpen}>
    <IrisDialogTrigger class="workspace-trigger">管理我的直播</IrisDialogTrigger>
    <IrisDialogContent width="42rem">
      <IrisDialogTitle>我的公开直播</IrisDialogTitle>
      <IrisDialogDescription>创建公开直播并通过外部推流器开播。</IrisDialogDescription>
      <div class="creator-live-content" ref={(element) => { container = element }}>
        <Show when={live.notice()}>{(message) => <p role="status">{message()}</p>}</Show>
        <Show when={live.error()}>{(message) => <p role="alert">{message()}</p>}</Show>
        <Show when={live.selected()} fallback={<>
          <form class="creator-live-form" aria-label="创建公开直播" onSubmit={(event) => { event.preventDefault(); live.create() }}>
            <label>直播标题<input type="text" autocomplete="off" required maxlength={400} value={live.title()}
              disabled={Boolean(live.intent() || live.writing())} onInput={(event) => live.setTitle(event.currentTarget.value)} /></label>
            <label>推流协议<select value={live.protocol()} disabled={Boolean(live.intent() || live.writing())}
              onChange={(event) => live.changeProtocol(event.currentTarget.value)}>
              <option value="rtmp">RTMP</option><option value="srt">SRT</option><option value="whip">WHIP</option>
            </select></label>
            <Show when={live.intent()} fallback={<IrisButton type="submit" size="sm" disabled={live.catalogue() !== 'ready'}>
              创建公开直播
            </IrisButton>}>
              <IrisButton type="button" size="sm" disabled={Boolean(live.writing() || live.catalogue() === 'loading')}
                onClick={live.reconcile}>核对原创建结果</IrisButton>
            </Show>
          </form>
          <Show when={live.writing() === 'create'}><p role="status">正在等待创建回执…</p></Show>
          <Show when={live.catalogue() === 'loading'}><p role="status">正在读取我的直播…</p></Show>
          <Show when={live.catalogue() === 'ready'}>
            <Show when={live.streams().length} fallback={<p role="status">暂无公开直播。</p>}>
              <ul class="creator-live-list" aria-label="我的公开直播">
                <For each={live.streams()}>{(stream) => <CreatorStreamRow stream={stream} onSelect={live.select} />}</For>
              </ul>
            </Show>
          </Show>
        </>}>
          {(stream) => <section class="creator-live-detail" data-creator-stream-detail={stream().id} data-creator-status={stream().status}>
            <h3 data-creator-heading="" tabIndex={-1}>{stream().title}</h3>
            <p>{stream().protocol.toUpperCase()} · {statusText[stream().status]}</p>
            <Show when={live.credentials()}>{(credentials) => <CreatorCredentials credentials={credentials()} onCopy={live.copy}
              onHide={() => { live.hide(); focus(() => container?.querySelector('[data-creator-rotate]')) }} />}</Show>
            <Show when={live.writing() === 'rotate'}><p role="status">正在等待密钥轮换回执…</p></Show>
            <Show when={live.confirming()} fallback={<IrisButton type="button" size="sm" variant="outline" data-creator-rotate=""
              disabled={Boolean(live.writing() || live.catalogue() !== 'ready')} onClick={() => {
                live.showConfirm(); focus(() => container?.querySelector('[data-creator-confirm]'))
              }}>轮换推流密钥</IrisButton>}>
              <section class="creator-live-confirm" aria-label="确认密钥轮换">
                <p>轮换会使旧密钥失效。后续连接请使用新密钥。</p>
                <div class="creator-live-actions">
                  <IrisButton type="button" size="sm" variant="danger" data-creator-confirm="" disabled={live.catalogue() !== 'ready'}
                    onClick={() => { void live.rotate() }}>确认轮换推流密钥</IrisButton>
                  <IrisButton type="button" size="sm" variant="ghost" onClick={() => {
                    live.cancelConfirm(); focus(() => container?.querySelector('[data-creator-rotate]'))
                  }}>取消轮换</IrisButton>
                </div>
              </section>
            </Show>
            <CreatorLiveChatSettings streamId={stream().id} participantId={props.participantId} />
            <IrisButton type="button" size="sm" variant="ghost" onClick={live.back}>返回我的直播</IrisButton>
          </section>}
        </Show>
        <div class="creator-live-actions">
          <IrisButton type="button" size="sm" variant="outline" data-creator-refresh=""
            aria-disabled={Boolean(live.writing() || live.catalogue() === 'loading')} onClick={() => { void live.refresh() }}>刷新我的直播</IrisButton>
          <IrisDialogClose class="session-close">关闭创作者面板</IrisDialogClose>
        </div>
      </div>
    </IrisDialogContent>
  </IrisDialog>
}
