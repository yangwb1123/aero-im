import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { createDirectCall } from '../src/features/calls/createDirectCall'
import { createCallDeviceSelection } from '../src/features/calls/callDeviceSelection'
import { rtcConfiguration } from '../src/features/calls/directCallConfig'
import { decodeDirectCall, DIRECT_CALL_CAPABILITY, type DirectCallCommand } from '../src/features/calls/directCallWire'

const actor = '01ARZ3NDEKTSV4RRFFQ69G5FAA'
const otherActor = '01ARZ3NDEKTSV4RRFFQ69G5FAB'
const peerId = '01ARZ3NDEKTSV4RRFFQ69G5FAC'
const roomId = '01ARZ3NDEKTSV4RRFFQ69G5FAD'
const callId = '01ARZ3NDEKTSV4RRFFQ69G5FAE'
const wrongCall = '01ARZ3NDEKTSV4RRFFQ69G5FAF'
const target = { call_id: callId, room_id: roomId, peer_id: peerId }
const offer = 'v=0\r\ns=Offer\r\n'
const answer = 'v=0\r\ns=Answer\r\n'
const candidate = { candidate: 'candidate:1 1 udp 2122260223 127.0.0.1 40001 typ host', sdpMid: '0' }
const rtc = { iceServers: [{ urls: 'turn:127.0.0.1:3478', username: 'fixture', credential: 'fixture' }], iceTransportPolicy: 'relay' } as RTCConfiguration
const disposers: (() => void)[] = []

class Socket {
  connectionId = 1
  accepted = false
  enabled = true
  writes: DirectCallCommand[] = []
  handlers = new Map<string, (value?: unknown) => void>()
  on(event: string, handler: (value?: unknown) => void): () => void {
    this.handlers.set(event, handler)
    return () => { this.handlers.delete(event) }
  }
  supports(capability: string): boolean { return this.enabled && capability === DIRECT_CALL_CAPABILITY }
  isAcceptedReady(): boolean { return this.accepted }
  send = (frame: DirectCallCommand): boolean => {
    if (!this.accepted) return false
    this.writes.push(frame)
    return true
  }
  emit(event: string, value?: unknown) { this.handlers.get(event)?.(value) }
  frame(value: { type: string } & Record<string, unknown>) { this.emit(`msg:${value.type}`, value) }
  open() { this.accepted = true; this.emit('accepted_ready') }
  close() { this.accepted = false; this.emit('status', 'down') }
}

function makeTrack(kind: 'audio' | 'video') {
  return { kind, readyState: 'live', enabled: true, stop: vi.fn(), addEventListener: vi.fn(),
    getSettings: () => ({ deviceId: `${kind}-device` }) }
}

function makeMedia(...tracks: ReturnType<typeof makeTrack>[]) {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
    addTrack: vi.fn((track: ReturnType<typeof makeTrack>) => tracks.push(track)),
  }
}

class Peer {
  connectionState = 'new'
  localDescription?: RTCSessionDescriptionInit
  onicecandidate?: ((value: { candidate: { candidate: string; toJSON: () => RTCIceCandidateInit } }) => void) | null
  onconnectionstatechange?: (() => void) | null
  ontrack?: ((value: { track: MediaStreamTrack }) => void) | null
  close = vi.fn()
  addTrack = vi.fn()
  addIceCandidate = vi.fn(async () => {})
  createOffer = vi.fn(async () => ({ type: 'offer', sdp: offer }))
  createAnswer = vi.fn(async () => ({ type: 'answer', sdp: answer }))
  setLocalDescription = vi.fn(async (value: RTCSessionDescriptionInit) => { this.localDescription = value })
  setRemoteDescription = vi.fn(async () => {})
  ice() { this.onicecandidate?.({ candidate: { candidate: candidate.candidate, toJSON: () => candidate } }) }
  connect() { this.connectionState = 'connected'; this.onconnectionstatechange?.() }
}

const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve() }

function setup() {
  const socket = new Socket()
  const browserPeer = new Peer()
  const microphone = makeTrack('audio')
  const camera = makeTrack('video')
  const [actorId, setActor] = createSignal(actor)
  const [room, setRoom] = createSignal({ id: roomId, kind: 'direct' })
  let sequence = 0
  const media = {
    available: () => true,
    capture: vi.fn(async (constraints: MediaStreamConstraints) => (constraints.video
      ? makeMedia(microphone, camera) : makeMedia(microphone)) as unknown as MediaStream),
    peer: vi.fn(() => browserPeer as unknown as RTCPeerConnection),
    stream: () => makeMedia() as unknown as MediaStream,
    requestId: () => `11111111-2222-4333-8444-${String(++sequence).padStart(12, '0')}`,
  }
  const { controller, devices } = createRoot((dispose) => {
    disposers.push(dispose)
    const devices = createCallDeviceSelection(actorId)
    const controller = createDirectCall({ socket, actor: actorId, room, media, devices, readPeer: async () => peerId, readConfig: async () => rtc })
    return { controller, devices }
  })
  return { controller, devices, socket, media, browserPeer, microphone, camera, setRoom, setActor }
}

function invite(socket: Socket) {
  socket.frame({ ...target, type: 'direct_call_invite', call_kind: 'video', sdp: offer })
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); vi.useRealTimers() })

describe('current direct call controller', () => {
  it('captures the devices selected at dial time and keeps device IDs out of the control frame', async () => {
    const { controller, devices, socket, media } = setup()
    devices.choose(actor, 'microphone', 'audio-device')
    devices.choose(actor, 'camera', 'video-device')
    socket.open()
    const pending = controller.dial('video')
    devices.choose(actor, 'camera', 'next-camera')
    await pending
    expect(media.capture).toHaveBeenCalledExactlyOnceWith({ audio: { deviceId: { exact: 'audio-device' } }, video: { deviceId: { exact: 'video-device' } } })
    expect(socket.writes.map(({ type }) => type)).toEqual(['direct_call_start'])
    expect(JSON.stringify(socket.writes)).not.toContain('video-device')
  })

  it('uses the selection at accept and never retries with a default after capture fails', async () => {
    const { controller, devices, socket, media } = setup()
    socket.open(); invite(socket)
    expect(media.capture).not.toHaveBeenCalled()
    devices.choose(actor, 'camera', 'missing-camera')
    media.capture.mockRejectedValueOnce(new DOMException('Device removed', 'OverconstrainedError'))
    await controller.accept()
    expect(media.capture).toHaveBeenCalledExactlyOnceWith({ audio: true, video: { deviceId: { exact: 'missing-camera' } } })
    expect(media.peer).not.toHaveBeenCalled()
    expect(controller.view().reason).toContain('选择的设备不可用')
    expect(socket.writes.map(({ type }) => type)).toEqual(['direct_call_end'])
  })

  it('dials only in an accepted DM, uses relay config, and attaches only the canonical answered call', async () => {
    const { controller, socket, media, browserPeer, microphone } = setup()
    await controller.dial('audio')
    expect(media.capture).not.toHaveBeenCalled()
    socket.open()
    await controller.dial('audio')
    expect(media.peer).toHaveBeenCalledWith(rtc)
    expect(media.capture).toHaveBeenCalledWith({ audio: true, video: false })
    const started = socket.writes[0]!
    expect(started).toMatchObject({ type: 'direct_call_start', room_id: roomId, peer_id: peerId, kind: 'audio', sdp: offer })
    if (started.type !== 'direct_call_start') throw new Error('missing start')
    expect(controller.view().phase).toBe('starting')
    browserPeer.ice()
    socket.frame({ ...target, type: 'direct_call_started', call_kind: 'audio', request_id: '11111111-2222-4333-8444-000000000099' })
    expect(controller.view().phase).toBe('starting')
    socket.frame({ ...target, type: 'direct_call_started', call_kind: 'audio', request_id: started.request_id })
    expect(controller.view().phase).toBe('ringing')
    expect(socket.writes).toHaveLength(1)
    socket.frame({ ...target, call_id: wrongCall, type: 'direct_call_ice', candidate })
    socket.frame({ ...target, type: 'direct_call_ice', candidate })
    expect(browserPeer.addIceCandidate).not.toHaveBeenCalled()
    socket.frame({ ...target, call_id: wrongCall, type: 'direct_call_answer', sdp: answer })
    expect(browserPeer.setRemoteDescription).not.toHaveBeenCalled()
    socket.frame({ ...target, type: 'direct_call_answer', sdp: answer })
    await flush()
    expect(browserPeer.setRemoteDescription).toHaveBeenCalledExactlyOnceWith({ type: 'answer', sdp: answer })
    expect(browserPeer.addIceCandidate).toHaveBeenCalledTimes(1)
    expect(socket.writes[1]).toMatchObject({ ...target, type: 'direct_call_ice', candidate })
    expect(controller.view().phase).toBe('connecting')
    browserPeer.connect()
    expect(controller.view().phase).toBe('active')
    controller.toggleMute()
    expect(microphone.enabled).toBe(false)
    controller.end()
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(browserPeer.close).toHaveBeenCalledOnce()
    const ended = socket.writes.at(-1)!
    if (ended.type !== 'direct_call_end') throw new Error('missing end')
    expect(controller.view().phase).toBe('ending')
    socket.frame({ ...target, type: 'direct_call_ended', request_id: started.request_id, reason: 'hangup' })
    expect(controller.view().phase).toBe('ending')
    socket.frame({ ...target, type: 'direct_call_ended', request_id: ended.request_id, reason: 'hangup' })
    expect(controller.view().phase).toBe('ended')
    expect(controller.localStream()).toBeUndefined()
  })

  it('does not start capture on ringing, declines explicitly and ignores legacy call or SFU events', async () => {
    const { controller, socket, media } = setup()
    socket.open()
    socket.frame({ ...target, type: 'call_invite', sdp: offer })
    socket.frame({ ...target, type: 'call_sfu_answer', sdp: answer })
    expect(controller.view().phase).toBe('idle')
    invite(socket)
    expect(controller.view().phase).toBe('incoming')
    expect(media.capture).not.toHaveBeenCalled()
    controller.decline()
    expect(socket.writes[0]).toMatchObject({ ...target, type: 'direct_call_end', reason: 'declined' })
    expect(media.capture).not.toHaveBeenCalled()
  })

  it('buffers callee ICE until accept is acknowledged, then clears both streams on signaling loss', async () => {
    const { controller, socket, browserPeer, microphone, camera } = setup()
    socket.open(); invite(socket)
    await controller.accept()
    const accepted = socket.writes[0]!
    if (accepted.type !== 'direct_call_accept') throw new Error('missing accept')
    browserPeer.ice()
    expect(socket.writes).toHaveLength(1)
    socket.frame({ ...target, type: 'direct_call_accepted', request_id: accepted.request_id })
    expect(socket.writes[1]).toMatchObject({ ...target, type: 'direct_call_ice' })
    const remote = makeTrack('video')
    browserPeer.ontrack?.({ track: remote as unknown as MediaStreamTrack })
    expect(controller.remoteStream()?.getTracks()).toContain(remote)
    browserPeer.connect(); socket.close()
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(camera.stop).toHaveBeenCalledOnce()
    expect(remote.stop).toHaveBeenCalledOnce()
    expect(controller.remoteStream()).toBeUndefined()
    expect(controller.view().phase).toBe('ended')
    socket.connectionId += 1; socket.open()
    expect(controller.view().phase).toBe('ended')
    expect(socket.writes).toHaveLength(2)
  })

  it('stops a late getUserMedia result when the call was taken on another device', async () => {
    const { controller, socket, media, browserPeer, microphone, camera } = setup()
    let finish!: (value: MediaStream) => void
    media.capture.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    socket.open(); invite(socket)
    const attempt = controller.accept(); await flush()
    socket.frame({ ...target, type: 'direct_call_taken' })
    finish(makeMedia(microphone, camera) as unknown as MediaStream); await attempt
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(camera.stop).toHaveBeenCalledOnce()
    expect(browserPeer.createAnswer).not.toHaveBeenCalled()
    expect(socket.writes).toHaveLength(0)
    expect(controller.view()).toMatchObject({ phase: 'ended', reason: '已在另一设备接听。' })
  })

  it('declines when the callee ends during its permission prompt and stops every late track', async () => {
    const { controller, socket, media, browserPeer, microphone, camera } = setup()
    let finish!: (value: MediaStream) => void
    media.capture.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    socket.open(); invite(socket)
    const attempt = controller.accept(); await flush()
    controller.end()
    expect(socket.writes[0]).toMatchObject({ ...target, type: 'direct_call_end', reason: 'declined' })
    finish(makeMedia(microphone, camera) as unknown as MediaStream); await attempt
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(camera.stop).toHaveBeenCalledOnce()
    expect(browserPeer.createAnswer).not.toHaveBeenCalled()
    expect(socket.writes).toHaveLength(1)
  })

  it('applies a correlated start publication error after its ACK without trusting an unrelated call ID', async () => {
    const { controller, socket, microphone } = setup()
    socket.open(); await controller.dial('audio')
    const started = socket.writes[0]!
    if (started.type !== 'direct_call_start') throw new Error('missing start')
    socket.frame({ ...target, type: 'direct_call_started', call_kind: 'audio', request_id: started.request_id })
    const failure = { ...target, type: 'direct_call_error', phase: 'start', request_id: started.request_id, code: 'signaling_failed' }
    socket.frame({ ...failure, call_id: wrongCall })
    expect(controller.view().phase).toBe('ringing')
    socket.frame(failure)
    expect(controller.view().phase).toBe('failed')
    expect(microphone.stop).toHaveBeenCalledOnce()
  })

  it('applies a correlated accept publication error while connecting and leaves unrelated errors untouched', async () => {
    const { controller, socket, microphone } = setup()
    socket.open(); invite(socket); await controller.accept()
    const accepted = socket.writes[0]!
    if (accepted.type !== 'direct_call_accept') throw new Error('missing accept')
    socket.frame({ ...target, type: 'direct_call_accepted', request_id: accepted.request_id })
    const failure = { ...target, type: 'direct_call_error', phase: 'accept', request_id: accepted.request_id, code: 'signaling_failed' }
    socket.frame({ ...failure, request_id: '22222222-2222-4333-8444-000000000001' })
    expect(controller.view().phase).toBe('connecting')
    socket.frame(failure)
    expect(controller.view().phase).toBe('failed')
    expect(microphone.stop).toHaveBeenCalledOnce()
  })

  it('releases canceled media immediately and ends a matching late started ACK on the original socket', async () => {
    const { controller, socket, microphone } = setup()
    socket.open(); await controller.dial('audio')
    const started = socket.writes[0]!
    if (started.type !== 'direct_call_start') throw new Error('missing start')
    controller.end()
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(controller.canDial()).toBe(false)
    socket.frame({ ...target, peer_id: wrongCall, type: 'direct_call_started', call_kind: 'audio', request_id: started.request_id })
    expect(socket.writes).toHaveLength(1)
    socket.frame({ ...target, type: 'direct_call_started', call_kind: 'audio', request_id: started.request_id })
    expect(socket.writes[1]).toMatchObject({ ...target, type: 'direct_call_end', reason: 'canceled' })
    expect(controller.canDial()).toBe(true)
    expect(controller.view().phase).toBe('ended')
  })

  it('never adopts the previous account’s offer on the same transport', async () => {
    const { controller, socket, setActor } = setup()
    socket.open(); invite(socket)
    setActor(otherActor)
    expect(controller.view().phase).toBe('idle')
    socket.open(); invite(socket)
    expect(controller.view().phase).toBe('idle')
    expect(controller.canDial()).toBe(false)
    socket.close(); socket.connectionId += 1; socket.open(); invite(socket)
    expect(controller.view().phase).toBe('incoming')
  })

  it('stops media granted after leaving the pending outgoing room and sends no offer', async () => {
    const { controller, socket, media, microphone, setRoom } = setup()
    let finish!: (value: MediaStream) => void
    media.capture.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    socket.open(); const attempt = controller.dial('audio'); await flush()
    setRoom({ id: wrongCall, kind: 'channel' })
    finish(makeMedia(microphone) as unknown as MediaStream); await attempt
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(socket.writes).toHaveLength(0)
    expect(controller.available()).toBe(false)
  })

  it('preserves relay-only configuration and rejects uncorrelated or malformed wire data', () => {
    expect(rtcConfiguration({ ice_transport_policy: 'relay', ice_servers: [{ urls: ['turn:127.0.0.1:3478'], username: 'u', credential: 'p' }] }).iceTransportPolicy)
      .toBe('relay')
    expect(() => rtcConfiguration({ ice_transport_policy: 'relay', ice_servers: [{ urls: ['stun:example.test:3478'] }] })).toThrow()
    expect(decodeDirectCall({ ...target, type: 'direct_call_ice', candidate: { candidate: 'candidate:bad' } })).toBeUndefined()
    expect(decodeDirectCall({ ...target, type: 'call_sfu_answer', sdp: answer })).toBeUndefined()
  })
})
