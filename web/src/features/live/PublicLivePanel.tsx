import { batch, createComputed, createSignal, createUniqueId, For, on, onCleanup, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger,
} from '@iris-ui-kit/solid'
import { ApiError } from '../../core/api/http'
import { LiveMedia } from './LiveMedia'
import { PublicLiveChat } from './PublicLiveChat'
import { createPublicLivePresence, type WatchSocket } from './createPublicLivePresence'
import { readPublicStreams, type PublicStream } from './publicStreams'
import './public_live.css'

type Catalogue = { phase: 'idle' | 'loading' } | { phase: 'error'; message: string }
  | { phase: 'ready'; participantId: string; streams: readonly PublicStream[] }

const formatStartTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

function PublicStreamRow(props: { stream: PublicStream; onWatch: (stream: PublicStream) => void }): JSX.Element {
  const title = createUniqueId()
  return <li class="public-live-stream" data-public-stream-id={props.stream.id}>
    <div>
      <strong id={title}>{props.stream.title}</strong>
      <Show when={props.stream.started_at}>{(started) =>
        <time dateTime={started()}>{formatStartTime.format(new Date(started()))}</time>
      }</Show>
    </div>
    <IrisButton type="button" size="sm" variant="outline" aria-describedby={title}
      onClick={() => props.onWatch(props.stream)}>观看</IrisButton>
  </li>
}

function PublicLiveStage(props: { participantId: string; stream: PublicStream; onWatchable: (watchable: boolean) => void }): JSX.Element {
  const [status, setStatus] = createSignal<'idle' | 'live' | 'ended'>(props.stream.status)
  const [playbackRetired, retirePlayback] = createSignal(false)
  const [accessLost, setAccessLost] = createSignal(false)
  const updateStatus = (current: 'idle' | 'live' | 'ended') => {
    if (current === 'ended') retirePlayback(true)
    setStatus(current)
    props.onWatchable(!accessLost() && current === 'live' && !playbackRetired())
  }
  const showMedia = () => !accessLost() && status() === 'live' && !playbackRetired()
  return <>
    <Show when={showMedia()}>
      <LiveMedia stream={props.stream} />
    </Show>
    <Show when={!accessLost() && status() === 'live' && playbackRetired()}>
      <p role="status">直播已重新开始，请返回列表后重新选择观看。</p>
    </Show>
    <PublicLiveChat participantId={props.participantId} streamId={props.stream.id} onStatus={updateStatus}
      onAccessLost={() => { setAccessLost(true); props.onWatchable(false) }} />
  </>
}

export function PublicLivePanel(props: { participantId: string; socket?: WatchSocket }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [catalogue, setCatalogue] = createSignal<Catalogue>({ phase: 'idle' })
  const [selected, setSelected] = createSignal<PublicStream>()
  const [watchTarget, setWatchTarget] = createSignal<string>()
  const presence = createPublicLivePresence({ actor: () => props.participantId, stream: watchTarget, socket: props.socket })
  let pending: AbortController | undefined
  let dialog: HTMLElement | undefined
  let playerHeading: HTMLElement | undefined
  let focusEpoch = 0

  const list = (): readonly PublicStream[] | undefined => {
    const current = catalogue()
    if (current.phase === 'ready' && current.participantId === props.participantId) return current.streams
  }
  const failure = (): string | undefined => {
    const current = catalogue()
    if (current.phase === 'error') return current.message
  }

  const clear = (): void => {
    focusEpoch += 1
    pending?.abort()
    pending = undefined
    setSelected(undefined)
    setWatchTarget(undefined)
    setCatalogue({ phase: 'idle' })
  }

  const load = async (): Promise<void> => {
    if (!open() || pending || selected() || !props.participantId) return
    const participantId = props.participantId
    const controller = new AbortController()
    pending = controller
    setCatalogue({ phase: 'loading' })
    const current = () => pending === controller && !controller.signal.aborted && open() && props.participantId === participantId
    try {
      const streams = await readPublicStreams(controller.signal)
      if (current()) setCatalogue({ phase: 'ready', streams, participantId })
    } catch (error) {
      if (current()) setCatalogue({ phase: 'error', message: error instanceof ApiError && error.status === 401
        ? '登录会话已失效。' : '无法读取直播列表，请刷新重试。' })
    } finally {
      if (pending === controller) pending = undefined
    }
  }

  const changeOpen = (visible: boolean): void => {
    if (visible === open()) return
    batch(() => {
      setOpen(visible)
      if (!visible) clear()
    })
    if (visible) void load()
  }

  const watch = (stream: PublicStream): void => {
    if (!open() || selected() || !list()?.includes(stream)) return
    const epoch = ++focusEpoch
    batch(() => { setSelected(stream); setWatchTarget(stream.id) })
    queueMicrotask(() => {
      if (epoch === focusEpoch && open() && selected() === stream && playerHeading?.isConnected) playerHeading.focus()
    })
  }

  const backToList = (): void => {
    const previous = selected()
    if (!previous) return
    const epoch = ++focusEpoch
    batch(() => { setSelected(undefined); setWatchTarget(undefined) })
    queueMicrotask(() => {
      if (epoch !== focusEpoch || !open() || selected() || !dialog?.isConnected) return
      const row = [...dialog.querySelectorAll<HTMLElement>('[data-public-stream-id]')]
        .find((entry) => entry.dataset.publicStreamId === previous.id)
      const target = row?.querySelector<HTMLButtonElement>('button')
        ?? dialog.querySelector<HTMLButtonElement>('[data-public-live-refresh]')
      target?.focus()
    })
  }

  createComputed(on(() => props.participantId, () => changeOpen(false), { defer: true }))
  onCleanup(() => { focusEpoch += 1; pending?.abort(); pending = undefined })

  return <IrisDialog open={open()} onOpenChange={changeOpen}>
    <IrisDialogTrigger class="workspace-trigger">观看直播</IrisDialogTrigger>
    <IrisDialogContent width="44rem">
      <IrisDialogTitle>公开直播</IrisDialogTitle>
      <IrisDialogDescription>选择一场正在进行的直播。</IrisDialogDescription>
      <div class="public-live-content" ref={(element) => { dialog = element }}>
        <Show when={selected()} keyed fallback={<>
          <Show when={catalogue().phase === 'loading'}><p role="status">正在读取直播列表…</p></Show>
          <Show when={failure()}>{(message) => <p role="alert">{message()}</p>}</Show>
          <Show when={list()}>{(streams) => <Show when={streams().length} fallback={<p role="status">暂无公开直播。</p>}>
            <ul class="public-live-list" aria-label="正在直播">
              <For each={streams()}>{(stream) => <PublicStreamRow stream={stream} onWatch={watch} />}</For>
            </ul>
          </Show>}</Show>
          <IrisButton type="button" size="sm" variant="outline" data-public-live-refresh=""
            aria-disabled={catalogue().phase === 'loading'} onClick={() => { void load() }}>刷新直播列表</IrisButton>
        </>}>
          {(stream) => <section class="public-live-player" aria-label={stream.title}>
            <h3 ref={(element) => { playerHeading = element }} tabIndex={-1}>{stream.title}</h3>
            <Show when={presence().phase !== 'hidden'}>
              <p class="public-live-viewers" data-public-live-viewers="" role="status">{(() => {
                const count = presence()
                return count.phase === 'count' ? `当前页面观看 ${count.viewers} 人`
                  : count.phase === 'checking' ? '正在确认观看人数…' : '观看人数暂不可用。'
              })()}</p>
            </Show>
            <PublicLiveStage stream={stream} participantId={props.participantId} onWatchable={(watchable) => {
              if (selected() === stream) setWatchTarget(watchable ? stream.id : undefined)
            }} />
            <IrisButton type="button" size="sm" variant="outline" onClick={backToList}>返回直播列表</IrisButton>
          </section>}
        </Show>
        <IrisDialogClose class="session-close">关闭直播面板</IrisDialogClose>
      </div>
    </IrisDialogContent>
  </IrisDialog>
}
