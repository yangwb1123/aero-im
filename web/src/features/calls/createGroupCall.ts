import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import { SFU_CAPABILITY, SfuGroupController, type SfuSubscription } from '../../../sfu_calls.js'
import type { CallMediaOwner } from './callMediaOwner'
import { captureCallInputs, type CallDeviceSelection } from './callDeviceSelection'
import { createActiveGroupCalls } from './createActiveGroupCalls'
import {
  decodeGroupCall, decodeGroupMedia, groupCallEnd, GROUP_CALL_CAPABILITY, GROUP_CALL_EVENTS, GROUP_MEDIA_EVENTS, groupWireId,
  type GroupCallCommand, type GroupCallFrame, type GroupCallLeg, type GroupMediaFrame,
} from './groupCallWire'
import type { GroupCallKind, GroupCallRemoteStream, GroupCallView } from './groupCallView'

const DEVICE_WAIT_MS = 45_000
const CONTROL_WAIT_MS = 10_000
const MEDIA_WAIT_MS = 25_000
const DISCONNECTED_WAIT_MS = 8_000

interface GroupSocket {
  connectionId: number
  on: (event: string, handler: (frame?: unknown) => void) => () => void
  send: (frame: GroupCallCommand) => boolean
  supports: (capability: string) => boolean
  isAcceptedReady: () => boolean
  callSfuOffer(callId: string, roomId: string, sdp: string): boolean
  callSfuIce(callId: string, roomId: string, generation: number, candidate: RTCIceCandidateInit): boolean
  callSfuSubscribe(callId: string, roomId: string, generation: number, revision: number,
    tracks: Pick<SfuSubscription, 'publisher' | 'pub_mid' | 'out_mid'>[]): boolean
}

interface MediaPlatform {
  available: () => boolean
  capture: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  peer: (configuration: RTCConfiguration) => RTCPeerConnection
  stream: (tracks: MediaStreamTrack[]) => MediaStream
  requestId: () => string
}

interface Context {
  actor: Accessor<string>
  room: Accessor<{ id: string; kind?: string } | undefined>
  socket: GroupSocket
  mediaOwner: CallMediaOwner
  devices?: CallDeviceSelection
  readConfig: (signal: AbortSignal) => Promise<RTCConfiguration>
  readCalls?: (roomId: string, signal: AbortSignal) => Promise<unknown>
  media?: MediaPlatform
}

interface Attempt {
  readonly actor: string
  readonly connection: number
  readonly roomId: string
  readonly kind: GroupCallKind
  readonly target?: string
  readonly abort: AbortController
  phase: GroupCallView['phase']
  timer?: ReturnType<typeof setTimeout>
  joinRequest?: string
  leaveRequest?: string
  leg?: GroupCallLeg
  rtc?: RTCConfiguration
  local?: MediaStream
  sfu?: SfuGroupController
  terminal?: { phase: 'ended' | 'failed'; text: string }
}

const browserMedia: MediaPlatform = {
  available: () => typeof globalThis.RTCPeerConnection === 'function' && typeof navigator.mediaDevices?.getUserMedia === 'function',
  capture: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  peer: (configuration) => new RTCPeerConnection(configuration),
  stream: (tracks) => new MediaStream(tracks),
  requestId: () => crypto.randomUUID(),
}

function deviceError(error: unknown, selectedDevice: boolean): string {
  switch (error instanceof DOMException || error instanceof Error ? error.name : '') {
    case 'NotAllowedError': case 'SecurityError': return '麦克风或摄像头权限未获准。'
    case 'NotFoundError': case 'OverconstrainedError': return selectedDevice
      ? '本次通话选择的设备不可用，请在通话设备中重新选择。' : '找不到群通话需要的设备。'
    case 'NotReadableError': return '无法读取通话设备，请检查是否被占用。'
    default: return '群通话准备失败，请检查设备和连接。'
  }
}

function sameLeg(leg: GroupCallLeg | undefined, frame: GroupCallLeg): boolean {
  return leg?.call_id === frame.call_id && leg.room_id === frame.room_id && leg.leg_generation === frame.leg_generation
}

export function createGroupCall(context: Context) {
  const { socket, mediaOwner } = context
  const media = context.media ?? browserMedia
  const [state, setState] = createSignal<GroupCallView>({ phase: 'idle' })
  const [capable, setCapable] = createSignal(false)
  const [blockedRoom, setBlockedRoom] = createSignal<string>()
  const [localStream, setLocalStream] = createSignal<MediaStream | null>(null)
  const [remoteStreams, setRemoteStreams] = createSignal<GroupCallRemoteStream[]>([])
  const [muted, setMuted] = createSignal(true)
  const [cameraOff, setCameraOff] = createSignal(false)
  let active: Attempt | undefined
  let negotiated: { actor: string; connection: number } | undefined
  let actor = context.actor()
  let disposed = false

  const roomId = (): string | undefined => {
    const room = context.room()
    if ((room?.kind === 'channel' || room?.kind === 'group') && room.id !== blockedRoom() && groupWireId(room.id)) return room.id
  }
  const ready = (): boolean => !disposed && negotiated?.actor === context.actor() && negotiated.connection === socket.connectionId
    && socket.isAcceptedReady() && socket.supports(GROUP_CALL_CAPABILITY) && socket.supports(SFU_CAPABILITY)
  const owned = (attempt: Attempt): boolean => active === attempt && ready() && attempt.actor === context.actor()
    && attempt.connection === socket.connectionId
  const working = (attempt: Attempt): boolean => owned(attempt) && !attempt.abort.signal.aborted
  const available = (): boolean => capable() && roomId() !== undefined
  const discovery = createActiveGroupCalls({ actor: context.actor, room: roomId, accepted: capable,
    connection: () => socket.connectionId, read: context.readCalls, onAccessLost: (room) => accessLost(room) })
  const canStart = (): boolean => available() && discovery.authorized() && mediaOwner.available()

  const setPhase = (attempt: Attempt, phase: GroupCallView['phase'], reason?: string): void => {
    attempt.phase = phase
    setState({ phase, reason, roomId: attempt.roomId, kind: attempt.kind, callId: attempt.leg?.call_id })
  }
  const disarm = (attempt: Attempt): void => {
    clearTimeout(attempt.timer)
    attempt.timer = undefined
  }
  const arm = (attempt: Attempt, wait: number, action: () => void): void => {
    disarm(attempt)
    attempt.timer = setTimeout(() => { if (owned(attempt)) action() }, wait)
  }
  const closeMedia = (attempt: Attempt): void => {
    disarm(attempt)
    attempt.abort.abort()
    attempt.sfu?.close()
    attempt.sfu = undefined
    for (const track of attempt.local?.getTracks() ?? []) track.stop()
    attempt.local = undefined
    setLocalStream(null)
    setRemoteStreams([])
    setMuted(true)
    setCameraOff(false)
  }
  const finish = (attempt: Attempt, phase: 'ended' | 'failed' | 'interrupted', text: string): void => {
    if (active !== attempt) return
    closeMedia(attempt)
    active = undefined
    mediaOwner.release(attempt)
    setPhase(attempt, phase, text)
  }
  const pendingLeave = '本机音视频已停止，服务器尚未确认退出。重连后可再次加入。'
  const leaveUnconfirmed = (attempt: Attempt): void => {
    setPhase(attempt, 'leaving', pendingLeave)
    if (attempt.leg) setState((current) => ({ ...current, canRetryLeave: true }))
  }
  const sendLeave = (attempt: Attempt): void => {
    if (!attempt.leg || !owned(attempt)) return
    const requestId = attempt.leaveRequest ?? media.requestId()
    attempt.leaveRequest = requestId
    setPhase(attempt, 'leaving', '本机音视频已停止，正在等待服务器确认退出。')
    if (!socket.send({ type: 'group_call_leave', request_id: requestId, ...attempt.leg })) {
      leaveUnconfirmed(attempt)
      return
    }
    if (active === attempt) arm(attempt, CONTROL_WAIT_MS, () => leaveUnconfirmed(attempt))
  }
  const leave = (attempt: Attempt, phase: 'ended' | 'failed', text: string): void => {
    if (active !== attempt || attempt.phase === 'leaving') return
    if (!owned(attempt) || (!attempt.leg && !attempt.joinRequest)) {
      finish(attempt, phase, text)
      return
    }
    closeMedia(attempt)
    attempt.terminal = { phase, text }
    setPhase(attempt, 'leaving', text)
    if (attempt.leg) sendLeave(attempt)
    else arm(attempt, CONTROL_WAIT_MS, () => leaveUnconfirmed(attempt))
  }

  const showSubscriptions = (attempt: Attempt, subscriptions: SfuSubscription[]): void => {
    if (!working(attempt)) return
    const byPublisher = new Map<string, MediaStreamTrack[]>()
    for (const route of subscriptions) {
      const track = route.transceiver?.receiver.track
      if (!track || track.readyState === 'ended') continue
      const tracks = byPublisher.get(route.publisher) ?? []
      tracks.push(track)
      byPublisher.set(route.publisher, tracks)
    }
    setRemoteStreams((previous) => Array.from(byPublisher, ([participantId, tracks]) => {
      const old = previous.find((entry) => entry.participantId === participantId)
      const oldTracks = old?.stream.getTracks()
      return old && oldTracks?.length === tracks.length && tracks.every((track) => oldTracks.includes(track))
        ? old : { participantId, stream: media.stream(tracks) }
    }))
  }

  const connectMedia = (attempt: Attempt, leg: GroupCallLeg, stream: MediaStream, rtc: RTCConfiguration): void => {
    const failed = (text = '无法建立群通话音视频连接。') => leave(attempt, 'failed', text)
    setPhase(attempt, 'connecting')
    arm(attempt, MEDIA_WAIT_MS, () => failed('建立群通话音视频连接超时。'))
    try {
      attempt.sfu = new SfuGroupController({
        ws: {
          callSfuOffer: (...args) => working(attempt) && socket.callSfuOffer(...args),
          callSfuIce: (...args) => working(attempt) && socket.callSfuIce(...args),
          callSfuSubscribe: (...args) => working(attempt) && socket.callSfuSubscribe(...args),
        },
        getCall: () => ({ id: leg.call_id, roomId: leg.room_id, localStream: stream }),
        getSelfId: () => attempt.actor,
        rtcConfig: () => ({ ...rtc, bundlePolicy: 'max-bundle' }),
        peerConnectionFactory: media.peer,
        confirmSubscriptions: true,
        onSubscriptions: (subscriptions) => showSubscriptions(attempt, subscriptions),
        onConnectionState: (status) => {
          if (!working(attempt)) return
          if (status === 'connected') { disarm(attempt); setPhase(attempt, 'active') }
          else if (status === 'failed' || status === 'closed') failed()
          else if (status === 'disconnected') {
            setPhase(attempt, 'connecting', '群通话音视频暂时中断。')
            arm(attempt, DISCONNECTED_WAIT_MS, () => failed('未能恢复群通话音视频连接。'))
          }
        },
        onError: () => { if (working(attempt)) failed() },
      })
      attempt.sfu.start()
    } catch {
      if (working(attempt)) failed()
    }
  }

  const begin = async (room: string, kind: GroupCallKind, target?: string): Promise<void> => {
    if (active || !ready() || !discovery.authorized() || room !== roomId()) return
    const attempt: Attempt = { actor: context.actor(), connection: socket.connectionId,
      roomId: room, target, kind, phase: 'idle', abort: new AbortController() }
    if (!mediaOwner.acquire(attempt)) return
    const inputs = captureCallInputs(context.devices, kind === 'video')
    active = attempt
    setPhase(attempt, 'preparing')
    arm(attempt, DEVICE_WAIT_MS, () => finish(attempt, 'failed', '群通话设备准备超时。'))
    try {
      if (!media.available()) throw new Error('media unavailable')
      const rtc = await context.readConfig(attempt.abort.signal)
      if (!working(attempt)) return
      const stream = await media.capture(inputs.constraints)
      if (!working(attempt)) { for (const track of stream.getTracks()) track.stop(); return }
      attempt.local = stream
      inputs.assertSelected(stream)
      if (!stream.getAudioTracks().some((track) => track.readyState === 'live')
        || (kind === 'video' && !stream.getVideoTracks().some((track) => track.readyState === 'live'))) {
        throw new Error('required media was not captured')
      }
      for (const track of stream.getAudioTracks()) track.enabled = false
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (working(attempt)) leave(attempt, 'failed', '群通话设备已断开。')
        }, { once: true, signal: attempt.abort.signal })
      }
      setLocalStream(stream)
      attempt.rtc = rtc
      const requestId = media.requestId()
      setPhase(attempt, 'joining')
      attempt.joinRequest = requestId
      if (!socket.send({ type: 'group_call_join', room_id: room, request_id: requestId, kind, call_id: target })) {
        finish(attempt, 'failed', '群通话请求未发送，请在连接恢复后重试。')
        return
      }
      if (attempt.phase === 'joining') arm(attempt, CONTROL_WAIT_MS, () => leave(attempt, 'failed', '服务器尚未确认加入。'))
    } catch (error) {
      if (working(attempt)) finish(attempt, 'failed', deviceError(error, inputs.explicit))
    }
  }

  const receive = (frame: GroupCallFrame): void => {
    const attempt = active
    if (!attempt || !owned(attempt) || attempt.roomId !== frame.room_id) return
    const terminal = attempt.terminal ?? { phase: 'ended', text: '已离开群通话。' }
    switch (frame.type) {
      case 'group_call_joined': {
        if (attempt.leg || attempt.joinRequest !== frame.request_id || (attempt.target && attempt.target !== frame.call_id)) return
        attempt.leg = { call_id: frame.call_id, leg_generation: frame.leg_generation, room_id: frame.room_id }
        if (attempt.phase === 'leaving') { sendLeave(attempt); return }
        const rtc = attempt.rtc
        if (!rtc || !attempt.local || frame.call_kind !== attempt.kind) {
          leave(attempt, 'failed', '服务器确认的群通话类型已变化，请重新选择。')
          return
        }
        connectMedia(attempt, attempt.leg, attempt.local, rtc)
        void discovery.refresh()
        return
      }
      case 'group_call_left':
        if (attempt.leaveRequest === frame.request_id && sameLeg(attempt.leg, frame)) {
          finish(attempt, terminal.phase, terminal.text)
          void discovery.refresh()
        }
        return
      case 'group_call_revoked':
        if (sameLeg(attempt.leg, frame)) {
          finish(attempt, 'ended', frame.reason === 'media_ended' ? '群通话媒体已断开。' : '已无法访问这场群通话。')
          void discovery.refresh()
        }
        return
      case 'group_call_error':
        if (!frame.request_id) return
        if (frame.phase === 'join' && attempt.joinRequest === frame.request_id && !attempt.leg
          && (!attempt.target || !frame.call_id || frame.call_id === attempt.target)) {
          const current = frame.code === 'forbidden' || frame.code === 'not_found' ? '此群通话已不可加入。' : '服务器未能确认加入群通话。'
          finish(attempt, attempt.terminal?.phase ?? 'failed', attempt.terminal?.text ?? current)
          void discovery.refresh()
        } else if (frame.phase === 'leave' && attempt.leaveRequest === frame.request_id
          && (!frame.call_id || frame.call_id === attempt.leg?.call_id)) {
          disarm(attempt)
          leaveUnconfirmed(attempt)
        }
    }
  }

  const receiveMedia = (frame: GroupMediaFrame): void => {
    const attempt = active
    const leg = attempt?.leg
    if (!attempt || !leg || !working(attempt) || !attempt.sfu || frame.call_id !== leg.call_id
      || (frame.room_id !== undefined && frame.room_id !== leg.room_id)
      || (frame.leg_generation !== undefined && frame.leg_generation !== leg.leg_generation)) return
    if (frame.type === 'call_sfu_answer') void attempt.sfu.handleAnswer(frame)
    else if (frame.type === 'call_sfu_renegotiate') void attempt.sfu.handleTopology(frame)
    else attempt.sfu.handleSubscribed(frame)
  }

  const disconnected = (): void => {
    setCapable(false)
    if (!active) return
    if (active.leg && active.phase !== 'leaving') finish(active, 'interrupted', '信令已断开，本机音视频已停止。')
    else finish(active, 'ended', '信令已断开，本机音视频已停止。')
  }
  const readyChanged = (): void => {
    const connection = socket.connectionId
    if (!socket.isAcceptedReady() || (negotiated?.connection === connection && negotiated.actor !== context.actor())) return
    if (active && active.connection !== connection) disconnected()
    negotiated = { actor: context.actor(), connection }
    setCapable(ready())
  }
  const listeners = GROUP_CALL_EVENTS.map((event) => socket.on(`msg:${event}`, (value) => {
    const frame = decodeGroupCall(value)
    if (frame?.type === event) receive(frame)
  }))
  for (const event of GROUP_MEDIA_EVENTS) listeners.push(socket.on(`msg:${event}`, (value) => {
    const frame = decodeGroupMedia(value)
    if (frame?.type === event) receiveMedia(frame)
  }))
  const receiveRoomCall = (value: unknown): void => {
    if (!ready()) return
    discovery.hint(value)
    const ended = groupCallEnd(value)
    if (active && owned(active) && active.roomId === ended?.roomId && active.leg?.call_id === ended.callId) {
      finish(active, 'ended', '群通话已结束。')
    } else if (ended && state().phase === 'interrupted' && state().roomId === ended.roomId && state().callId === ended.callId) {
      setState({ phase: 'ended', reason: '群通话已结束。' })
    }
  }
  listeners.push(
    socket.on('msg:call', receiveRoomCall), socket.on('accepted_ready', readyChanged),
    socket.on('status', (status) => { if (status === 'up') readyChanged(); else disconnected() }),
    socket.on('cache_state', (status) => {
      if (status === 'initializing' || status === 'lost' || status === 'storage_blocked') disconnected()
    }),
    socket.on('auth_expired', disconnected),
  )
  createEffect(() => {
    const currentActor = context.actor()
    const currentRoom = context.room()?.id
    if (actor !== currentActor) {
      actor = currentActor
      disconnected()
      setState({ phase: 'idle' })
      setBlockedRoom(undefined)
    } else if (active?.phase === 'preparing' && active.roomId !== currentRoom) {
      finish(active, 'ended', '已切换会话，群通话请求未发送。')
    }
    if (blockedRoom() && blockedRoom() !== currentRoom) setBlockedRoom(undefined)
  })
  onCleanup(() => {
    disposed = true
    for (const unsubscribe of listeners) unsubscribe()
    disconnected()
  })

  const toggle = (kind: GroupCallKind): void => {
    if (!active || !working(active) || !active.leg || !active.local) return
    const tracks = kind === 'audio' ? active.local.getAudioTracks() : active.local.getVideoTracks()
    if (!tracks.length) return
    const enable = !tracks.some((track) => track.enabled)
    for (const track of tracks) track.enabled = enable
    if (kind === 'audio') setMuted(!enable)
    else setCameraOff(!enable)
  }
  const view = (): GroupCallView => {
    const current = state()
    return current.phase === 'interrupted'
      ? { ...current, canRejoin: Boolean(current.callId && current.roomId === roomId() && canStart()) } : current
  }
  const accessLost = (room: string): void => {
    if (room === context.room()?.id) { setBlockedRoom(room); discovery.clear() }
    if (active?.roomId === room) finish(active, 'ended', '已无法访问这场群通话。')
    else if (state().roomId === room && state().phase === 'interrupted') setState({ phase: 'ended', reason: '已无法访问这场群通话。' })
  }

  return {
    view, available, canStart, localStream, remoteStreams, muted, cameraOff,
    calls: discovery.calls, discoveryStatus: discovery.status, refresh: discovery.refresh,
    start: (kind: GroupCallKind) => { const room = roomId(); if (room) return begin(room, kind) },
    join: (callId: string) => {
      const room = roomId()
      const call = discovery.calls().find((entry) => entry.id === callId)
      if (room && call && discovery.status() === 'ready') return begin(room, call.kind, call.id)
    },
    leave: () => {
      if (active?.phase === 'leaving' && state().canRetryLeave) sendLeave(active)
      else if (active) leave(active, 'ended', '已离开群通话。')
    },
    rejoin: () => {
      const current = view()
      if (current.canRejoin && current.roomId && current.callId && current.kind) return begin(current.roomId, current.kind, current.callId)
    },
    dismiss: () => { if (!active) setState({ phase: 'idle' }) },
    onAccessLost: accessLost,
    toggleMute: () => toggle('audio'), toggleCamera: () => toggle('video'),
  }
}
