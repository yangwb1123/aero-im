import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import type { CallMediaOwner } from './callMediaOwner'
import { captureCallInputs, type CallCaptureInputs, type CallDeviceSelection } from './callDeviceSelection'
import type { DirectCallView } from './directCallView'
import {
  decodeDirectCall, DIRECT_CALL_CAPABILITY, DIRECT_CALL_EVENTS, iceCandidate, validSdp,
  type DirectCallCommand, type DirectCallEndReason, type DirectCallFrame, type DirectCallIdentity, type DirectCallKind,
} from './directCallWire'

const DEVICE_WAIT_MS = 45_000
const ACK_WAIT_MS = 10_000
const RING_WAIT_MS = 55_000
const MEDIA_WAIT_MS = 25_000
const DISCONNECTED_WAIT_MS = 8_000
const MAX_ICE_CANDIDATES = 64

interface CallSocket {
  connectionId: number
  on: (event: string, handler: (frame?: unknown) => void) => () => void
  send: (frame: DirectCallCommand) => boolean
  supports: (capability: string) => boolean
  isAcceptedReady: () => boolean
}

interface MediaPlatform {
  available: () => boolean
  capture: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  peer: (configuration: RTCConfiguration) => RTCPeerConnection
  stream: () => MediaStream
  requestId: () => string
}

interface Context {
  actor: Accessor<string>
  room: Accessor<{ id: string; kind?: string } | undefined>
  socket: CallSocket
  readPeer: (roomId: string, actor: string, signal: AbortSignal) => Promise<string | undefined>
  readConfig: (signal: AbortSignal) => Promise<RTCConfiguration>
  mediaOwner?: CallMediaOwner
  devices?: CallDeviceSelection
  media?: MediaPlatform
}

const browserMedia: MediaPlatform = {
  available: () => typeof globalThis.RTCPeerConnection === 'function' && typeof navigator.mediaDevices?.getUserMedia === 'function',
  capture: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
  peer: (configuration) => new RTCPeerConnection(configuration),
  stream: () => new MediaStream(),
  requestId: () => crypto.randomUUID(),
}

type Phase = DirectCallView['phase']
type Terminal = 'ended' | 'failed'

interface Attempt {
  readonly actor: string
  readonly connection: number
  readonly roomId: string
  readonly direction: 'incoming' | 'outgoing'
  readonly kind: DirectCallKind
  readonly abort: AbortController
  readonly localIce: RTCIceCandidateInit[]
  readonly remoteIce: RTCIceCandidateInit[]
  readonly seenLocalIce: Set<string>
  readonly seenRemoteIce: Set<string>
  phase: Phase
  peerId?: string
  callId?: string
  startRequest?: string
  acceptRequest?: string
  endRequest?: string
  endResult?: { phase: Terminal; reason: string }
  offer?: string
  peer?: RTCPeerConnection
  local?: MediaStream
  remote?: MediaStream
  deadline?: ReturnType<typeof setTimeout>
  remoteReady: boolean
  sendingIce: boolean
  drainingIce: boolean
  accepted: boolean
}

type LateStart = { actor: string; connection: number; roomId: string; peerId: string; requestId: string; owner: Attempt }

function identity(attempt: Attempt): DirectCallIdentity | undefined {
  const { callId, roomId, peerId } = attempt
  return callId && peerId ? { call_id: callId, room_id: roomId, peer_id: peerId } : undefined
}

function terminalText(reason: string): string {
  switch (reason) {
    case 'declined': return '来电已被拒绝。'
    case 'busy': return '对方正在通话。'
    case 'no_answer': return '未接通。'
    case 'canceled': return '呼叫已取消。'
    case 'disconnected': return '信令连接已断开。'
    case 'forbidden': return '已无法访问此通话。'
    case 'media_failed': return '音视频连接失败。'
    case 'signaling_failed': return '服务器未接受本次通话操作。'
    default: return '通话已结束。'
  }
}

function negotiationError(error: unknown, selectedDevice: boolean): string {
  const name = error instanceof DOMException || error instanceof Error ? error.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return '麦克风或摄像头权限未获准。'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return selectedDevice
    ? '本次通话选择的设备不可用，请在通话设备中重新选择。' : '找不到本次通话需要的设备。'
  if (name === 'NotReadableError') return '无法读取通话设备，请检查是否被占用。'
  return '通话准备失败，请检查设备和连接。'
}

/** One memory-only P2P attempt on one authenticated socket. The protocol
 * confirms mutations, and the peer connection confirms media connectivity. */
export function createDirectCall(context: Context) {
  const media = context.media ?? browserMedia
  const [view, setView] = createSignal<DirectCallView>({ phase: 'idle' })
  const [capable, setCapable] = createSignal(false)
  const [localStream, setLocalStream] = createSignal<MediaStream>()
  const [remoteStream, setRemoteStream] = createSignal<MediaStream>()
  const [muted, setMuted] = createSignal(false)
  const [cameraOff, setCameraOff] = createSignal(false)
  const [waitingForCanceledStart, setWaitingForCanceledStart] = createSignal(false)
  let active: Attempt | undefined
  let lateStart: LateStart | undefined
  let actor = context.actor()
  let negotiated: { actor: string; connection: number } | undefined
  let disposed = false

  const ready = (): boolean => !disposed && negotiated?.actor === context.actor()
    && negotiated.connection === context.socket.connectionId && context.socket.isAcceptedReady()
    && context.socket.supports(DIRECT_CALL_CAPABILITY)
  const owned = (attempt: Attempt): boolean => active === attempt && attempt.actor === context.actor()
    && attempt.connection === context.socket.connectionId && ready()
  const working = (attempt: Attempt): boolean => owned(attempt) && !attempt.abort.signal.aborted
  const available = (): boolean => capable() && context.room()?.kind === 'direct'
  const mediaAvailable = (): boolean => context.mediaOwner?.available() ?? true
  const canDial = (): boolean => available() && !waitingForCanceledStart() && mediaAvailable()
    && ['idle', 'ended', 'failed'].includes(view().phase)
  const canAccept = (): boolean => view().phase === 'incoming' && mediaAvailable()

  const late = (value: LateStart | undefined): void => {
    if (lateStart && !value) context.mediaOwner?.release(lateStart.owner)
    lateStart = value
    setWaitingForCanceledStart(value !== undefined)
  }

  const present = (attempt: Attempt, phase: Phase, reason?: string): void => {
    attempt.phase = phase
    setView({ phase, direction: attempt.direction, kind: attempt.kind, roomId: attempt.roomId, peerId: attempt.peerId, reason })
  }

  const disarm = (attempt: Attempt): void => {
    clearTimeout(attempt.deadline)
    attempt.deadline = undefined
  }

  const arm = (attempt: Attempt, delay: number, callback: () => void): void => {
    disarm(attempt)
    attempt.deadline = setTimeout(() => { if (owned(attempt)) callback() }, delay)
  }

  const release = (attempt: Attempt): void => {
    disarm(attempt)
    attempt.abort.abort()
    const peer = attempt.peer
    attempt.peer = undefined
    if (peer) {
      peer.onicecandidate = null; peer.onconnectionstatechange = null; peer.ontrack = null
      peer.close()
    }
    const tracks = new Set([...(attempt.local?.getTracks() ?? []), ...(attempt.remote?.getTracks() ?? [])])
    attempt.local = undefined; attempt.remote = undefined
    for (const track of tracks) track.stop()
    attempt.localIce.length = 0; attempt.remoteIce.length = 0
    attempt.seenLocalIce.clear(); attempt.seenRemoteIce.clear()
    setLocalStream(undefined); setRemoteStream(undefined); setMuted(false); setCameraOff(false)
  }

  const finish = (attempt: Attempt, phase: Terminal, reason: string): void => {
    if (active !== attempt) return
    active = undefined
    release(attempt)
    if (lateStart?.owner !== attempt) context.mediaOwner?.release(attempt)
    present(attempt, phase, reason)
  }

  const newAttempt = (direction: Attempt['direction'], roomId: string, kind: DirectCallKind): Attempt => ({
    actor: context.actor(), connection: context.socket.connectionId, abort: new AbortController(),
    direction, roomId, kind, phase: 'idle', localIce: [], remoteIce: [], seenLocalIce: new Set(), seenRemoteIce: new Set(),
    remoteReady: false, sendingIce: false, drainingIce: false, accepted: false,
  })

  const requestEnd = (attempt: Attempt, reason: DirectCallEndReason, phase: Terminal, text: string): void => {
    if (active !== attempt || attempt.phase === 'ending') return
    const target = identity(attempt)
    if (!target) {
      if (owned(attempt) && attempt.startRequest && attempt.peerId) {
        late({ actor: attempt.actor, connection: attempt.connection, roomId: attempt.roomId, peerId: attempt.peerId,
          requestId: attempt.startRequest, owner: attempt })
      }
      finish(attempt, phase, text)
      return
    }
    release(attempt)
    if (owned(attempt)) {
      attempt.endRequest = media.requestId()
      attempt.endResult = { phase, reason: text }
      present(attempt, 'ending', text)
      if (context.socket.send({ ...target, type: 'direct_call_end', request_id: attempt.endRequest, reason })) {
        arm(attempt, ACK_WAIT_MS, () => finish(attempt, phase, '已停止本机音视频，服务器尚未确认通话结束。'))
        return
      }
    }
    finish(attempt, phase, '已停止本机音视频，服务器尚未确认通话结束。')
  }

  const failMedia = (attempt: Attempt, message: string): void => requestEnd(attempt, 'media_failed', 'failed', message)

  const drainRemote = async (attempt: Attempt): Promise<void> => {
    if (!working(attempt) || !attempt.peer || !attempt.remoteReady || attempt.drainingIce) return
    const peer = attempt.peer
    attempt.drainingIce = true
    try {
      while (working(attempt) && attempt.remoteIce.length) {
        const candidate = attempt.remoteIce.shift()!
        try { await peer.addIceCandidate(candidate) } catch { /* Other candidates can still connect. */ }
      }
    } finally { attempt.drainingIce = false }
  }

  const flushLocal = (attempt: Attempt): void => {
    const target = identity(attempt)
    if (!working(attempt) || !target || !attempt.sendingIce) return
    for (const candidate of attempt.localIce.splice(0)) {
      if (!context.socket.send({ ...target, type: 'direct_call_ice', candidate })) {
        requestEnd(attempt, 'media_failed', 'failed', '当前连接无法发送通话信令。')
        break
      }
    }
  }

  const retainIce = (attempt: Attempt, candidate: RTCIceCandidateInit, side: 'local' | 'remote'): void => {
    const seen = side === 'local' ? attempt.seenLocalIce : attempt.seenRemoteIce
    const key = JSON.stringify(candidate)
    if (seen.has(key)) return
    if (seen.size >= MAX_ICE_CANDIDATES) { failMedia(attempt, '通话网络候选超过上限。'); return }
    seen.add(key)
    if (side === 'local') { attempt.localIce.push(candidate); flushLocal(attempt) }
    else { attempt.remoteIce.push(candidate); void drainRemote(attempt) }
  }

  const checkMedia = (attempt: Attempt): void => {
    if (!working(attempt) || !attempt.accepted || !attempt.peer) return
    switch (attempt.peer.connectionState) {
      case 'connected':
        disarm(attempt)
        present(attempt, 'active')
        break
      case 'failed':
      case 'closed':
        failMedia(attempt, '无法建立音视频连接。')
        break
      case 'disconnected':
        present(attempt, 'connecting', '音视频暂时中断。')
        arm(attempt, DISCONNECTED_WAIT_MS, () => failMedia(attempt, '未能恢复音视频连接。'))
        break
    }
  }

  const prepare = async (attempt: Attempt, inputs: CallCaptureInputs): Promise<RTCPeerConnection | undefined> => {
    if (!media.available()) throw new Error('media unavailable')
    const configuration = await context.readConfig(attempt.abort.signal)
    if (!working(attempt)) return
    const stream = await media.capture(inputs.constraints)
    if (!working(attempt)) { for (const track of stream.getTracks()) track.stop(); return }
    attempt.local = stream
    inputs.assertSelected(stream)
    if (!stream.getAudioTracks().some((track) => track.readyState === 'live')
      || (attempt.kind === 'video' && !stream.getVideoTracks().some((track) => track.readyState === 'live'))) {
      throw new Error('required media was not captured')
    }
    const peer = media.peer(configuration)
    attempt.peer = peer
    setLocalStream(stream)
    peer.onicecandidate = (event) => {
      if (working(attempt) && attempt.peer === peer && event.candidate?.candidate) {
        const candidate = iceCandidate(event.candidate.toJSON())
        if (candidate) retainIce(attempt, candidate, 'local')
      }
    }
    peer.ontrack = (event) => {
      if (!working(attempt) || attempt.peer !== peer) { event.track.stop(); return }
      const remote = attempt.remote ?? (attempt.remote = media.stream())
      if (!remote.getTracks().includes(event.track)) remote.addTrack(event.track)
      setRemoteStream(remote)
    }
    peer.onconnectionstatechange = () => checkMedia(attempt)
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (working(attempt)) failMedia(attempt, '通话设备已断开。')
      }, { once: true, signal: attempt.abort.signal })
      peer.addTrack(track, stream)
    }
    return peer
  }

  const dial = async (kind: DirectCallKind): Promise<void> => {
    const room = context.room()
    if (!room || !canDial() || !ready() || active) return
    const attempt = newAttempt('outgoing', room.id, kind)
    if (context.mediaOwner && !context.mediaOwner.acquire(attempt)) return
    const inputs = captureCallInputs(context.devices, kind === 'video')
    active = attempt
    present(attempt, 'preparing')
    arm(attempt, DEVICE_WAIT_MS, () => finish(attempt, 'failed', '通话准备超时。'))
    try {
      const peerId = await context.readPeer(room.id, attempt.actor, attempt.abort.signal)
      if (!working(attempt)) return
      if (!peerId || peerId === attempt.actor) { finish(attempt, 'failed', '未能确认这场私聊的通话对象。'); return }
      attempt.peerId = peerId
      present(attempt, 'preparing')
      const peer = await prepare(attempt, inputs)
      if (!peer || !working(attempt)) return
      const offer = await peer.createOffer()
      if (!working(attempt)) return
      await peer.setLocalDescription(offer)
      if (!working(attempt)) return
      const localDescription = peer.localDescription?.sdp
      if (!validSdp(localDescription)) throw new Error('invalid offer')
      const requestId = media.requestId()
      present(attempt, 'starting')
      if (!context.socket.send({ type: 'direct_call_start', request_id: requestId, room_id: room.id, peer_id: peerId, kind, sdp: localDescription })) {
        finish(attempt, 'failed', '通话信令未发送，请在连接恢复后重新发起。')
        return
      }
      attempt.startRequest = requestId
      arm(attempt, ACK_WAIT_MS, () => requestEnd(attempt, 'canceled', 'failed', '服务器尚未确认呼叫。'))
    } catch (error) {
      if (working(attempt)) finish(attempt, 'failed', negotiationError(error, inputs.explicit))
    }
  }

  const accept = async (): Promise<void> => {
    const attempt = active
    if (!attempt || !working(attempt) || attempt.phase !== 'incoming' || !attempt.offer) return
    if (context.mediaOwner && !context.mediaOwner.acquire(attempt)) return
    const inputs = captureCallInputs(context.devices, attempt.kind === 'video')
    const target = identity(attempt)!
    present(attempt, 'accepting')
    arm(attempt, DEVICE_WAIT_MS, () => requestEnd(attempt, 'declined', 'failed', '通话设备准备超时。'))
    try {
      const peer = await prepare(attempt, inputs)
      if (!peer || !working(attempt)) return
      await peer.setRemoteDescription({ type: 'offer', sdp: attempt.offer })
      if (!working(attempt)) return
      attempt.remoteReady = true
      void drainRemote(attempt)
      const answer = await peer.createAnswer()
      if (!working(attempt)) return
      await peer.setLocalDescription(answer)
      if (!working(attempt)) return
      const localDescription = peer.localDescription?.sdp
      if (!validSdp(localDescription)) throw new Error('invalid answer')
      attempt.acceptRequest = media.requestId()
      if (!context.socket.send({ ...target, type: 'direct_call_accept', request_id: attempt.acceptRequest, sdp: localDescription })) {
        requestEnd(attempt, 'declined', 'failed', '无法发送接听信令。')
        return
      }
      arm(attempt, ACK_WAIT_MS, () => requestEnd(attempt, 'declined', 'failed', '服务器尚未确认接听。'))
    } catch (error) {
      if (working(attempt)) failMedia(attempt, negotiationError(error, inputs.explicit))
    }
  }

  const connecting = (attempt: Attempt): void => {
    attempt.accepted = true
    attempt.sendingIce = true
    present(attempt, 'connecting')
    arm(attempt, MEDIA_WAIT_MS, () => failMedia(attempt, '建立音视频连接超时。'))
    flushLocal(attempt)
    void drainRemote(attempt)
    checkMedia(attempt)
  }

  const answer = async (attempt: Attempt, sdp: string): Promise<void> => {
    if (!attempt.peer || attempt.phase !== 'ringing') return
    present(attempt, 'connecting')
    arm(attempt, ACK_WAIT_MS, () => failMedia(attempt, '应用对方的通话信令超时。'))
    try {
      await attempt.peer.setRemoteDescription({ type: 'answer', sdp })
      if (!working(attempt)) return
      attempt.remoteReady = true
      connecting(attempt)
    } catch {
      if (working(attempt)) failMedia(attempt, '无法应用对方的通话信令。')
    }
  }

  const receive = (frame: DirectCallFrame): void => {
    if (!ready() || frame.peer_id === context.actor()) return
    if (frame.type === 'direct_call_started' && lateStart?.requestId === frame.request_id
      && lateStart.actor === context.actor() && lateStart.connection === context.socket.connectionId
      && lateStart.roomId === frame.room_id && lateStart.peerId === frame.peer_id) {
      late(undefined)
      context.socket.send({ type: 'direct_call_end', request_id: media.requestId(), call_id: frame.call_id,
        room_id: frame.room_id, peer_id: frame.peer_id, reason: 'canceled' })
      return
    }
    if (frame.type === 'direct_call_error' && frame.phase === 'start'
      && lateStart?.requestId && lateStart.requestId === frame.request_id
      && lateStart.actor === context.actor() && lateStart.connection === context.socket.connectionId
      && frame.room_id === lateStart.roomId && frame.peer_id === lateStart.peerId) {
      late(undefined)
      return
    }
    if (frame.type === 'direct_call_invite') {
      if (active || lateStart) return
      const incoming = newAttempt('incoming', frame.room_id, frame.call_kind)
      incoming.callId = frame.call_id; incoming.peerId = frame.peer_id; incoming.offer = frame.sdp
      active = incoming
      present(incoming, 'incoming')
      arm(incoming, RING_WAIT_MS, () => finish(incoming, 'ended', '来电已过期。'))
      return
    }
    const attempt = active
    if (!attempt || !owned(attempt) || frame.room_id !== attempt.roomId || frame.peer_id !== attempt.peerId) return
    if (frame.type === 'direct_call_started') {
      if (attempt.phase === 'starting' && frame.request_id === attempt.startRequest && frame.call_kind === attempt.kind) {
        attempt.callId = frame.call_id
        present(attempt, 'ringing')
        arm(attempt, RING_WAIT_MS, () => requestEnd(attempt, 'no_answer', 'ended', '对方未接听。'))
      }
      return
    }
    if (frame.type === 'direct_call_error') {
      if (attempt.callId && frame.call_id !== attempt.callId) return
      if ((frame.phase === 'start' && ['starting', 'ringing', 'connecting'].includes(attempt.phase)
          && attempt.startRequest && frame.request_id === attempt.startRequest)
        || (frame.phase === 'accept' && (attempt.phase === 'accepting' || attempt.phase === 'connecting')
          && attempt.acceptRequest && frame.request_id === attempt.acceptRequest)
        || (frame.phase === 'end' && attempt.phase === 'ending' && frame.request_id === attempt.endRequest)) {
        finish(attempt, 'failed', terminalText(frame.code === 'forbidden' ? frame.code : 'signaling_failed'))
      }
      return
    }
    if (frame.call_id !== attempt.callId) return
    if (frame.type === 'direct_call_ended') {
      if (!frame.request_id || frame.request_id === attempt.endRequest) {
        finish(attempt, attempt.endResult?.phase ?? 'ended', attempt.endResult?.reason ?? terminalText(frame.reason))
      }
      return
    }
    if (!working(attempt)) return
    if (frame.type === 'direct_call_taken' && attempt.direction === 'incoming') {
      finish(attempt, 'ended', '已在另一设备接听。')
    } else if (frame.type === 'direct_call_accepted' && attempt.phase === 'accepting'
      && attempt.acceptRequest === frame.request_id) {
      connecting(attempt)
    } else if (frame.type === 'direct_call_answer' && attempt.direction === 'outgoing') {
      void answer(attempt, frame.sdp)
    } else if (frame.type === 'direct_call_ice') {
      retainIce(attempt, frame.candidate, 'remote')
    }
  }

  const disconnected = (): void => {
    setCapable(false); late(undefined)
    if (active) finish(active, 'ended', '信令连接已断开，本机通话已结束。')
  }
  const connectionReady = (): void => {
    const connection = context.socket.connectionId
    if (!context.socket.isAcceptedReady() || (negotiated?.connection === connection && negotiated.actor !== context.actor())) {
      setCapable(false)
      return
    }
    negotiated = { actor: context.actor(), connection }
    setCapable(ready())
  }
  const subscriptions = DIRECT_CALL_EVENTS.map((event) => context.socket.on(`msg:${event}`, (value) => {
    const frame = decodeDirectCall(value)
    if (frame?.type === event) receive(frame)
  }))
  subscriptions.push(
    context.socket.on('accepted_ready', connectionReady),
    context.socket.on('status', (status) => { if (status === 'up') connectionReady(); else disconnected() }),
    context.socket.on('cache_state', (status) => {
      if (status === 'initializing' || status === 'lost' || status === 'storage_blocked') disconnected()
    }),
    context.socket.on('auth_expired', disconnected),
  )
  createEffect(() => {
    const currentActor = context.actor()
    const roomId = context.room()?.id
    if (actor !== currentActor) {
      actor = currentActor
      disconnected()
      setView({ phase: 'idle' })
    } else if (active?.direction === 'outgoing' && active.phase === 'preparing' && active.roomId !== roomId) {
      finish(active, 'ended', '已切换会话，呼叫未发送。')
    }
  })
  onCleanup(() => {
    disposed = true
    for (const unsubscribe of subscriptions) unsubscribe()
    disconnected()
  })

  const toggle = (kind: 'audio' | 'video'): void => {
    if (!active || !working(active) || !active.local) return
    const tracks = kind === 'audio' ? active.local.getAudioTracks() : active.local.getVideoTracks()
    if (!tracks.length) return
    const enable = !tracks.some((track) => track.enabled)
    for (const track of tracks) track.enabled = enable
    if (kind === 'audio') setMuted(!enable)
    else setCameraOff(!enable)
  }

  return {
    view, available, canDial, canAccept, localStream, remoteStream, muted, cameraOff, dial, accept,
    decline: () => { if (active?.phase === 'incoming') requestEnd(active, 'declined', 'ended', '已拒绝通话。') },
    end: () => {
      if (!active) return
      const reason = active.accepted ? 'hangup' : active.direction === 'incoming' ? 'declined' : 'canceled'
      requestEnd(active, reason, 'ended', '本机通话已结束。')
    },
    dismiss: () => { if (!active) setView({ phase: 'idle' }) },
    onAccessLost: (roomId: string) => {
      if (active?.roomId === roomId) finish(active, 'ended', '已无法访问此通话。')
      if (lateStart?.roomId === roomId) late(undefined)
    },
    toggleMute: () => toggle('audio'), toggleCamera: () => toggle('video'),
  }
}
