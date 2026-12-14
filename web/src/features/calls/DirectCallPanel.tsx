import { createEffect, createMemo, createSignal, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { CallDevicePicker } from './CallDevicePicker'
import type { CallDeviceSelection } from './callDeviceSelection'
import type { DirectCallKind } from './directCallWire'
import type { DirectCallPhase, DirectCallView } from './directCallView'
import './direct_call.css'

const status: Record<DirectCallPhase, string> = {
  idle: '', preparing: '等待设备权限', starting: '正在发起通话', ringing: '等待对方接听', incoming: '来电，等待接听',
  accepting: '正在接听，请允许使用设备', connecting: '正在连接音视频', active: '通话中', ending: '正在结束通话',
  ended: '通话已结束', failed: '通话失败',
}

export function DirectCallActions(props: {
  available: boolean
  disabled?: boolean
  devices?: CallDeviceSelection
  onDial: (kind: DirectCallKind) => void
}): JSX.Element {
  return <Show when={props.available}>
    <div class="direct-call-actions" role="group" aria-label="私聊通话">
      <IrisButton type="button" variant="outline" size="sm" disabled={props.disabled}
        onClick={() => props.onDial('audio')}>语音通话</IrisButton>
      <IrisButton type="button" variant="outline" size="sm" disabled={props.disabled}
        onClick={() => props.onDial('video')}>视频通话</IrisButton>
      <Show when={props.devices}>{(devices) => <CallDevicePicker devices={devices()} disabled={props.disabled} />}</Show>
    </div>
  </Show>
}

export function DirectCallPanel(props: {
  view: DirectCallView
  localStream?: MediaStream
  remoteStream?: MediaStream
  peerName: (id: string) => string
  muted: boolean
  cameraOff: boolean
  onAccept: () => void
  acceptDisabled?: boolean
  devices?: CallDeviceSelection
  onDecline: () => void
  onEnd: () => void
  onDismiss: () => void
  onToggleMute: () => void
  onToggleCamera: () => void
}): JSX.Element {
  const phase = () => props.view.phase
  const peer = createMemo(() => props.view.peerId ? props.peerName(props.view.peerId).trim() : '')
  const video = () => props.view.kind === 'video'
  const terminal = () => phase() === 'ended' || phase() === 'failed'
  const connectedMedia = () => phase() === 'connecting' || phase() === 'active'
  const liveLocal = () => connectedMedia() || phase() === 'accepting' || phase() === 'starting' || phase() === 'ringing'
  const canEnd = () => liveLocal() || phase() === 'preparing'
  const cameraTrack = () => props.localStream?.getVideoTracks().some((track) => track.readyState === 'live') ?? false
  const microphoneTrack = () => props.localStream?.getAudioTracks().some((track) => track.readyState === 'live') ?? false
  let panel: HTMLElement | undefined
  let focusedAction: HTMLButtonElement | undefined

  // Announce an incoming call without taking focus from the conversation. If
  // the user's focused call action disappears, keep the next action reachable.
  createEffect(() => {
    if (phase() === 'idle') { focusedAction = undefined; return }
    const previous = focusedAction
    const currentPanel = panel
    if (previous) queueMicrotask(() => {
      if (!previous.isConnected && document.activeElement === document.body && panel === currentPanel
        && currentPanel?.isConnected && !currentPanel.closest('[hidden], [inert]')) {
        (currentPanel.querySelector<HTMLElement>('[data-direct-call-primary]:not(:disabled)') ?? currentPanel).focus()
      }
    })
  })

  return <Show when={phase() !== 'idle'}>
    <section class="direct-call-panel" aria-label="一对一通话" data-direct-call-state={phase()} tabIndex={-1}
      ref={(element) => { panel = element }}
      onFocusIn={(event) => { if (event.target instanceof HTMLButtonElement) focusedAction = event.target }}>
      <header class="direct-call-heading">
        <h2>{video() ? '视频通话' : '语音通话'}</h2>
        <div role={phase() === 'incoming' || phase() === 'failed' ? 'alert' : 'status'} aria-atomic="true">
          <p>{peer() ? `${peer()} · ` : ''}{status[phase()]}</p>
          <Show when={props.view.reason}><p class="direct-call-reason">{props.view.reason}</p></Show>
        </div>
      </header>
      <Show when={(connectedMedia() && props.remoteStream) || (liveLocal() && video() && props.localStream)}>
        <div class="direct-call-media">
          <Show when={connectedMedia() && props.remoteStream}>{(stream) =>
            <RemoteMedia stream={stream()} video={video()} />
          }</Show>
          <Show when={liveLocal() && video() && props.localStream}>{(stream) =>
            <LocalVideo stream={stream()} cameraOff={props.cameraOff || !cameraTrack()} />
          }</Show>
        </div>
      </Show>
      <Show when={canEnd() || phase() === 'incoming' || terminal()}>
        <div class="direct-call-actions" role="group" aria-label="当前通话操作">
          <Show when={phase() === 'incoming'}>
            <IrisButton type="button" size="sm" data-direct-call-primary="" disabled={props.acceptDisabled}
              onClick={props.onAccept}>接听通话</IrisButton>
            <IrisButton type="button" size="sm" variant="outline" onClick={props.onDecline}>拒绝通话</IrisButton>
            <Show when={props.devices}>{(devices) => <CallDevicePicker devices={devices()} disabled={props.acceptDisabled} />}</Show>
          </Show>
          <Show when={connectedMedia() && microphoneTrack()}>
            <IrisButton type="button" size="sm" variant="outline" onClick={props.onToggleMute}>
              {props.muted ? '取消麦克风静音' : '将麦克风静音'}
            </IrisButton>
          </Show>
          <Show when={connectedMedia() && video() && cameraTrack()}>
            <IrisButton type="button" size="sm" variant="outline" onClick={props.onToggleCamera}>
              {props.cameraOff ? '打开摄像头' : '关闭摄像头'}
            </IrisButton>
          </Show>
          <Show when={canEnd()}>
            <IrisButton type="button" size="sm" variant="danger" data-direct-call-primary="" onClick={props.onEnd}>结束通话</IrisButton>
          </Show>
          <Show when={terminal()}>
            <IrisButton type="button" size="sm" variant="outline" data-direct-call-primary="" onClick={props.onDismiss}>关闭通话提示</IrisButton>
          </Show>
        </div>
      </Show>
    </section>
  </Show>
}

function LocalVideo(props: { stream: MediaStream; cameraOff: boolean }): JSX.Element {
  let video!: HTMLVideoElement
  createEffect(() => {
    const stream = props.stream
    video.defaultMuted = true
    video.muted = true
    video.srcObject = stream
    onCleanup(() => { if (video.srcObject === stream) video.srcObject = null })
  })
  return <figure class="direct-call-local">
    <video ref={video} data-direct-call-media="local" aria-label="本地视频预览" autoplay playsinline muted hidden={props.cameraOff} />
    <figcaption>{props.cameraOff ? '本地摄像头已关闭' : '本地视频预览'}</figcaption>
  </figure>
}

function RemoteMedia(props: { stream: MediaStream; video: boolean }): JSX.Element {
  const [element, setElement] = createSignal<HTMLMediaElement>()
  const [needsPlayback, setNeedsPlayback] = createSignal(false)
  let revision = 0
  const play = (target: HTMLMediaElement, stream: MediaStream): void => {
    const attempt = ++revision
    const update = (needsPlayback: boolean): void => {
      if (revision === attempt && target.srcObject === stream) setNeedsPlayback(needsPlayback)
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
    onCleanup(() => { revision += 1; if (target.srcObject === stream) target.srcObject = null })
  })
  return <div class="direct-call-remote">
    <Show when={props.video} fallback={<audio ref={setElement} data-direct-call-media="remote" aria-label="对方音频" autoplay />}>
      <video ref={setElement} data-direct-call-media="remote" aria-label="对方视频" autoplay playsinline />
    </Show>
    <Show when={needsPlayback()}>
      <IrisButton type="button" size="sm" variant="outline" onClick={() => {
        const target = element()
        if (target?.srcObject === props.stream) play(target, props.stream)
      }}>播放通话音视频</IrisButton>
    </Show>
  </div>
}
