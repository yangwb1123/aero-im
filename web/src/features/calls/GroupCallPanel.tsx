import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { CallDevicePicker } from './CallDevicePicker'
import type { CallDeviceSelection } from './callDeviceSelection'
import type {
  ActiveGroupCall, GroupCallDiscoveryStatus, GroupCallKind, GroupCallPhase, GroupCallRemoteStream, GroupCallView,
} from './groupCallView'
import './group_call.css'

const phaseText: Record<GroupCallPhase, string> = {
  idle: '', preparing: '等待设备权限', joining: '正在加入群通话', connecting: '正在连接音视频',
  active: '群通话中', leaving: '正在离开群通话', interrupted: '群通话连接已中断',
  ended: '已离开群通话', failed: '群通话失败',
}

const formatStartTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

function GroupCallChoice(props: { call: ActiveGroupCall; disabled?: boolean; onJoin: (id: string) => void }): JSX.Element {
  const description = createUniqueId()
  return <li data-group-call-id={props.call.id}>
    <span id={description}>{props.call.kind === 'video' ? '群视频' : '群语音'} · <time dateTime={props.call.started_at}>
      {formatStartTime.format(new Date(props.call.started_at))}
    </time></span>
    <IrisButton type="button" size="sm" variant="outline" aria-describedby={description} disabled={props.disabled}
      onClick={() => props.onJoin(props.call.id)}>加入群通话</IrisButton>
  </li>
}

export function GroupCallActions(props: {
  available: boolean
  disabled?: boolean
  devices?: CallDeviceSelection
  calls: readonly ActiveGroupCall[]
  discoveryStatus: GroupCallDiscoveryStatus
  onStart: (kind: GroupCallKind) => void
  onJoin: (callId: string) => void
  onRefresh: () => void
}): JSX.Element {
  return <Show when={props.available}>
    <div class="group-call-discovery" role="group" aria-label="群通话">
      <div class="group-call-actions">
        <IrisButton type="button" size="sm" variant="outline" disabled={props.disabled}
          onClick={() => props.onStart('audio')}>发起群语音</IrisButton>
        <IrisButton type="button" size="sm" variant="outline" disabled={props.disabled}
          onClick={() => props.onStart('video')}>发起群视频</IrisButton>
        <IrisButton type="button" size="sm" variant="outline" disabled={props.discoveryStatus === 'loading'}
          onClick={props.onRefresh}>刷新活动群通话</IrisButton>
        <Show when={props.devices}>{(devices) => <CallDevicePicker devices={devices()} disabled={props.disabled} />}</Show>
      </div>
      <Show when={props.discoveryStatus === 'loading'}><p role="status">正在查找群通话…</p></Show>
      <Show when={props.discoveryStatus === 'error'}><p role="status">无法读取活动群通话，请刷新重试。</p></Show>
      <Show when={props.discoveryStatus === 'ready' && props.calls.length === 0}><p role="status">当前没有活动群通话。</p></Show>
      <Show when={props.discoveryStatus === 'ready' && props.calls.length > 0}>
        <ul class="group-call-choices" aria-label="当前会话的活动群通话">
          <For each={props.calls}>{(call) => <GroupCallChoice call={call} disabled={props.disabled} onJoin={props.onJoin} />}</For>
        </ul>
      </Show>
    </div>
  </Show>
}

export function GroupCallPanel(props: {
  view: GroupCallView
  localStream: MediaStream | null
  remoteStreams: readonly GroupCallRemoteStream[]
  participantName: (id: string) => string
  muted: boolean
  cameraOff: boolean
  devices?: CallDeviceSelection
  onToggleMute: () => void
  onToggleCamera: () => void
  onLeave: () => void
  onRejoin: () => void
  onDismiss: () => void
}): JSX.Element {
  const phase = () => props.view.phase
  const video = () => props.view.kind === 'video'
  const mediaAttached = () => phase() === 'connecting' || phase() === 'active'
  const canLeave = () => phase() === 'preparing' || phase() === 'joining' || mediaAttached()
  const canRetryLeave = () => phase() === 'leaving' && props.view.canRetryLeave === true
  const dismissible = () => phase() === 'interrupted' || phase() === 'ended' || phase() === 'failed'
  const remotes = createMemo(() => new Map(props.remoteStreams.map(({ participantId, stream }) => [participantId, stream])))
  const microphone = () => props.localStream?.getAudioTracks().some((track) => track.readyState === 'live') ?? false
  const camera = () => props.localStream?.getVideoTracks().some((track) => track.readyState === 'live') ?? false
  let panel: HTMLElement | undefined
  let focusedAction: HTMLButtonElement | undefined

  createEffect(() => {
    if (phase() === 'idle') { focusedAction = undefined; return }
    const previous = focusedAction
    const section = panel
    if (previous && section) queueMicrotask(() => {
      const active = document.activeElement
      if (!previous.isConnected && (active === document.body || active === section) && panel === section
        && section.isConnected && !section.closest('[hidden], [inert]')) {
        (section.querySelector<HTMLElement>('[data-group-call-primary]:not(:disabled)') ?? section).focus()
      }
    })
  })

  return <Show when={phase() !== 'idle'}>
    <section class="group-call-panel" aria-label="当前群通话" data-group-call-state={phase()} tabIndex={-1}
      ref={(element) => { panel = element }}
      onFocusIn={(event) => { if (event.target instanceof HTMLButtonElement) focusedAction = event.target }}>
      <header class="group-call-heading">
        <h2>{props.view.kind ? video() ? '群视频' : '群语音' : '群通话'}</h2>
        <div role={phase() === 'interrupted' || phase() === 'failed' ? 'alert' : 'status'} aria-atomic="true">
          <p>{phaseText[phase()]}</p>
          <Show when={props.view.reason}>{(reason) => <p>{reason()}</p>}</Show>
        </div>
      </header>
      <Show when={(mediaAttached() && remotes().size > 0) || (canLeave() && video() && props.localStream)}>
        <div class="group-call-media">
          <Show when={canLeave() && video() && props.localStream}>{(stream) =>
            <GroupLocalVideo stream={stream()} cameraOff={props.cameraOff || !camera()} />
          }</Show>
          <Show when={mediaAttached()}>
            <For each={[...remotes().keys()]}>{(id) => <Show when={remotes().get(id)}>{(stream) =>
              <GroupRemoteMedia participantId={id} stream={stream()} name={props.participantName(id).trim() || id} video={video()} />
            }</Show>}</For>
          </Show>
        </div>
      </Show>
      <Show when={canLeave() || canRetryLeave() || dismissible()}>
        <div class="group-call-actions" role="group" aria-label="当前群通话操作">
          <Show when={mediaAttached() && microphone()}>
            <IrisButton type="button" size="sm" variant="outline" onClick={props.onToggleMute}>
              {props.muted ? '取消群通话麦克风静音' : '将群通话麦克风静音'}
            </IrisButton>
          </Show>
          <Show when={mediaAttached() && video() && camera()}>
            <IrisButton type="button" size="sm" variant="outline" onClick={props.onToggleCamera}>
              {props.cameraOff ? '打开群通话摄像头' : '关闭群通话摄像头'}
            </IrisButton>
          </Show>
          <Show when={canLeave()}>
            <IrisButton type="button" size="sm" variant="danger" data-group-call-primary="" onClick={props.onLeave}>离开群通话</IrisButton>
          </Show>
          <Show when={canRetryLeave()}>
            <IrisButton type="button" size="sm" variant="outline" data-group-call-primary="" onClick={props.onLeave}>重试退出群通话</IrisButton>
          </Show>
          <Show when={phase() === 'interrupted'}>
            <IrisButton type="button" size="sm" data-group-call-primary="" disabled={!props.view.canRejoin}
              onClick={props.onRejoin}>重新加入群通话</IrisButton>
            <Show when={props.devices}>{(devices) => <CallDevicePicker devices={devices()} disabled={!props.view.canRejoin} />}</Show>
          </Show>
          <Show when={dismissible()}>
            <IrisButton type="button" size="sm" variant="outline" data-group-call-primary="" onClick={props.onDismiss}>关闭群通话提示</IrisButton>
          </Show>
        </div>
      </Show>
    </section>
  </Show>
}

function GroupLocalVideo(props: { stream: MediaStream; cameraOff: boolean }): JSX.Element {
  let video!: HTMLVideoElement
  createEffect(() => {
    const stream = props.stream
    video.defaultMuted = true
    video.muted = true
    video.srcObject = stream
    onCleanup(() => { if (video.srcObject === stream) video.srcObject = null })
  })
  return <figure>
    <video ref={video} data-group-call-media="local" aria-label="群通话本地视频预览" autoplay playsinline muted hidden={props.cameraOff} />
    <figcaption>{props.cameraOff ? '本地摄像头已关闭' : '本地视频预览'}</figcaption>
  </figure>
}

function GroupRemoteMedia(props: { participantId: string; stream: MediaStream; name: string; video: boolean }): JSX.Element {
  const [element, setElement] = createSignal<HTMLMediaElement>()
  const [needsPlayback, setNeedsPlayback] = createSignal(false)
  let caption: HTMLElement | undefined
  let playback = 0
  const play = (target: HTMLMediaElement, stream: MediaStream, button?: HTMLButtonElement): void => {
    const attempt = ++playback
    const update = (blocked: boolean): void => {
      if (attempt !== playback || target.srcObject !== stream) return
      if (!blocked && button && document.activeElement === button) caption?.focus()
      setNeedsPlayback(blocked)
    }
    try { void Promise.resolve(target.play()).then(() => update(false), () => update(true)) }
    catch { update(true) }
  }

  createEffect(() => {
    const target = element()
    const stream = props.stream
    if (!target) return
    setNeedsPlayback(false)
    target.srcObject = stream
    play(target, stream)
    onCleanup(() => { playback += 1; if (target.srcObject === stream) target.srcObject = null })
  })

  return <figure>
    <Show when={props.video} fallback={<audio ref={setElement} data-group-call-media="remote" data-group-call-participant={props.participantId}
      aria-label={`${props.name}的群通话音频`} autoplay />}>
      <video ref={setElement} data-group-call-media="remote" data-group-call-participant={props.participantId}
        aria-label={`${props.name}的群通话视频`} autoplay playsinline />
    </Show>
    <figcaption ref={(element) => { caption = element }} tabIndex={-1}>{props.name}</figcaption>
    <Show when={needsPlayback()}>
      <IrisButton type="button" size="sm" variant="outline" aria-label={`播放${props.name}的通话音视频`} onClick={(event) => {
        const target = element()
        const button = event.currentTarget
        if (target?.srcObject === props.stream) play(target, props.stream, button instanceof HTMLButtonElement ? button : undefined)
      }}>播放音视频</IrisButton>
    </Show>
  </figure>
}
