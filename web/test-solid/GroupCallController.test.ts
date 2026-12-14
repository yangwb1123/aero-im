import { createRoot, createSignal } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCallMediaOwner } from '../src/features/calls/callMediaOwner'
import { createCallDeviceSelection } from '../src/features/calls/callDeviceSelection'
import { createDirectCall } from '../src/features/calls/createDirectCall'
import { createGroupCall } from '../src/features/calls/createGroupCall'
import { activeGroupCalls, decodeGroupCall, decodeGroupMedia, GROUP_CALL_CAPABILITY } from '../src/features/calls/groupCallWire'

const actor = '01ARZ3NDEKTSV4RRFFQ69G5FAA'
const peerId = '01ARZ3NDEKTSV4RRFFQ69G5FAB'
const roomId = '01ARZ3NDEKTSV4RRFFQ69G5FAC'
const callId = '01ARZ3NDEKTSV4RRFFQ69G5FAD'
const otherRoom = '01ARZ3NDEKTSV4RRFFQ69G5FAE'
const anotherCall = '01ARZ3NDEKTSV4RRFFQ69G5FAF'
const uuid = '11111111-2222-4333-8444-000000000099'
const description = 'v=0\r\ns=Fixture\r\n'
const rtc: RTCConfiguration = { iceTransportPolicy: 'relay' }
const discoveredCall = { id: callId, kind: 'video', started_at: '2026-12-09T00:00:00Z' }
const disposers: (() => void)[] = []

class Socket {
  connectionId = 1
  accepted = false
  caps = new Set([GROUP_CALL_CAPABILITY, 'call_sfu_v2', 'direct_call_v1'])
  writes: Record<string, unknown>[] = []
  handlers = new Map<string, Set<(value?: unknown) => void>>()
  on(event: string, handler: (value?: unknown) => void): () => void {
    const handlers = this.handlers.get(event) ?? new Set()
    handlers.add(handler)
    this.handlers.set(event, handlers)
    return () => { handlers.delete(handler) }
  }
  supports = (capability: string) => this.caps.has(capability)
  isAcceptedReady = () => this.accepted
  send = (frame: Record<string, unknown>): boolean => {
    if (!this.accepted) return false
    this.writes.push(frame)
    return true
  }
  emit(event: string, value?: unknown) { for (const handler of this.handlers.get(event) ?? []) handler(value) }
  frame(value: { type: string } & Record<string, unknown>) { this.emit(`msg:${value.type}`, value) }
  callSfuOffer = (id: string, room: string, sdp: string) => this.send({ type: 'call_sfu_offer', call_id: id, room_id: room, sdp })
  callSfuIce = (id: string, room: string, generation: number, candidate: RTCIceCandidateInit) => this.send({ type: 'call_sfu_ice', call_id: id, room_id: room, session_generation: generation, candidate })
  callSfuSubscribe = (id: string, room: string, generation: number, revision: number, tracks: unknown) => this.send({ type: 'call_sfu_subscribe', call_id: id, room_id: room, session_generation: generation, revision, tracks })
  open() { this.accepted = true; this.emit('accepted_ready') }
  close() { this.accepted = false; this.emit('status', 'down') }
}

function makeTrack(kind: 'audio' | 'video') {
  return { kind, readyState: 'live', enabled: true, stop: vi.fn(), addEventListener: vi.fn(),
    getSettings: () => ({ deviceId: `${kind}-device` }) }
}

function stream(tracks: ReturnType<typeof makeTrack>[]) {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((track) => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter((track) => track.kind === 'video'),
  } as unknown as MediaStream
}

class Peer extends EventTarget {
  connectionState = 'new'
  signalingState = 'stable'
  localDescription?: RTCSessionDescriptionInit
  transceivers: { mid: string; direction: string; receiver: { track: ReturnType<typeof makeTrack> } }[] = []
  getTransceivers = () => this.transceivers
  addTransceiver = (media: 'audio' | 'video' | MediaStreamTrack, options: RTCRtpTransceiverInit) => {
    const kind = typeof media === 'string' ? media : media.kind as 'audio' | 'video'
    const transceiver = { mid: String(this.transceivers.length), direction: options.direction!, receiver: { track: makeTrack(kind) } }
    this.transceivers.push(transceiver)
    return transceiver
  }
  close = vi.fn()
  createOffer = vi.fn(async () => ({ type: 'offer', sdp: description }))
  setLocalDescription = vi.fn(async (value: RTCSessionDescriptionInit) => { this.localDescription = value })
  setRemoteDescription = vi.fn(async (_value: RTCSessionDescriptionInit) => {})
  connect() { this.connectionState = 'connected'; this.dispatchEvent(new Event('connectionstatechange')) }
}

const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve() }

function setup() {
  const socket = new Socket()
  const browserPeer = new Peer()
  const microphone = makeTrack('audio')
  const camera = makeTrack('video')
  const [actorId, setActor] = createSignal(actor)
  const [room, setRoom] = createSignal({ id: roomId, kind: 'group' })
  let sequence = 0
  const media = {
    available: () => true,
    capture: vi.fn(async (constraints: MediaStreamConstraints) => stream(constraints.video ? [microphone, camera] : [microphone])),
    peer: vi.fn(() => browserPeer as unknown as RTCPeerConnection),
    stream: (tracks: MediaStreamTrack[]) => stream(tracks as unknown as ReturnType<typeof makeTrack>[]),
    requestId: () => `11111111-2222-4333-8444-${String(++sequence).padStart(12, '0')}`,
  }
  const readCalls = vi.fn(async (currentRoom: string) => ({ room_id: currentRoom, calls: currentRoom === roomId ? [discoveredCall] : [] }))
  const { group, direct, mediaOwner, devices } = createRoot((dispose) => {
    disposers.push(dispose)
    const mediaOwner = createCallMediaOwner()
    const devices = createCallDeviceSelection(actorId)
    const context = { socket, actor: actorId, room, mediaOwner, devices, readConfig: async () => rtc }
    return {
      group: createGroupCall({ ...context, media, readCalls }),
      direct: createDirectCall({ ...context, readPeer: async () => peerId, media: { ...media, stream: () => stream([]) } }),
      mediaOwner,
      devices,
    }
  })
  return { group, direct, mediaOwner, devices, socket, browserPeer, microphone, camera, media, readCalls, setRoom, setActor }
}

const joined = (socket: Socket, kind = 'video', generation = 1) => ({ type: 'group_call_joined', room_id: roomId,
  request_id: socket.writes.findLast(({ type }) => type === 'group_call_join')?.request_id, call_id: callId,
  call_kind: kind, leg_generation: generation })

beforeEach(() => vi.useFakeTimers())
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); vi.useRealTimers() })

describe('current group call controller', () => {
  it('uses the shared exact microphone for a voice call without acquiring the configured camera', async () => {
    const { group, devices, socket, media, microphone } = setup()
    devices.choose(actor, 'microphone', 'audio-device')
    devices.choose(actor, 'camera', 'unavailable-camera')
    socket.open(); await flush(); await group.start('audio')
    expect(media.capture).toHaveBeenCalledExactlyOnceWith({ audio: { deviceId: { exact: 'audio-device' } }, video: false })
    expect(microphone.enabled).toBe(false)
    expect(socket.writes[0]).toMatchObject({ type: 'group_call_join', kind: 'audio' })
  })

  it('stops media and refuses to join if the browser returns a different input than requested', async () => {
    const { group, devices, socket, media, microphone, camera, mediaOwner } = setup()
    devices.choose(actor, 'camera', 'required-camera')
    socket.open(); await flush(); await group.join(callId)
    expect(media.capture).toHaveBeenCalledExactlyOnceWith({ audio: true, video: { deviceId: { exact: 'required-camera' } } })
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(camera.stop).toHaveBeenCalledOnce()
    expect(mediaOwner.available()).toBe(true)
    expect(socket.writes).toEqual([])
    expect(group.view().reason).toContain('选择的设备不可用')
  })

  it('waits for the exact join and subscription receipts, then publishes grouped remote tracks', async () => {
    const { group, socket, media, microphone, browserPeer } = setup()
    await group.start('video')
    expect(media.capture).not.toHaveBeenCalled()
    socket.open(); await flush()
    expect(group.calls()).toEqual([discoveredCall])
    await group.join(callId)
    expect(socket.writes[0]).toMatchObject({ type: 'group_call_join', room_id: roomId, call_id: callId, kind: 'video' })
    expect(group.view().phase).toBe('joining')
    expect(microphone.enabled).toBe(false)
    expect(group.muted()).toBe(true)
    const ack = joined(socket)
    socket.frame({ ...ack, request_id: uuid })
    socket.frame({ ...ack, room_id: otherRoom })
    socket.frame({ ...ack, call_id: anotherCall })
    expect(media.peer).not.toHaveBeenCalled()
    socket.frame(ack); await flush()
    expect(media.peer).toHaveBeenCalledWith({ ...rtc, bundlePolicy: 'max-bundle' })
    expect(socket.writes[1]).toMatchObject({ type: 'call_sfu_offer', room_id: roomId, call_id: callId })
    const publishers = [{ participant: peerId, tracks: [{ mid: 'a', media_kind: 'audio' }, { mid: 'v', media_kind: 'video' }] }]
    const answer = { type: 'call_sfu_answer', call_id: callId, sdp: description, session_generation: 5, revision: 7, publishers, required_recv_slots: 2 }
    socket.frame({ ...answer, leg_generation: 2 }); await flush()
    expect(browserPeer.setRemoteDescription).not.toHaveBeenCalled()
    socket.frame(answer); await flush()
    expect(socket.writes[2]).toMatchObject({ type: 'call_sfu_subscribe', session_generation: 5, revision: 7 })
    expect(group.remoteStreams()).toEqual([])
    const subscribed = { call_id: callId, type: 'call_sfu_subscribed', session_generation: 5, revision: 7 }
    socket.frame({ ...subscribed, revision: 6 })
    socket.frame({ ...subscribed, session_generation: 4 })
    expect(group.remoteStreams()).toEqual([])
    socket.frame(subscribed)
    browserPeer.connect()
    expect(group.view().phase).toBe('active')
    expect(group.remoteStreams().map(({ participantId, stream }) => [participantId, stream.getTracks().map((track) => track.kind)])).toEqual([[peerId, ['audio', 'video']]])
    group.toggleMute()
    expect(microphone.enabled).toBe(true)
    socket.frame({ type: 'call_sfu_renegotiate', call_id: callId, revision: 8, publishers: [], required_recv_slots: 0 })
    expect(group.remoteStreams()).toEqual([])
    socket.frame(subscribed)
    expect(group.remoteStreams()).toEqual([])
  })

  it('stops all devices granted after cancellation and never sends a group join', async () => {
    const { media, microphone, camera, group, socket, mediaOwner } = setup()
    let resolve!: (value: MediaStream) => void
    media.capture.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    socket.open(); await flush()
    const pending = group.start('video'); await flush()
    expect(mediaOwner.available()).toBe(false)
    group.leave()
    expect(group.view().phase).toBe('ended')
    expect(mediaOwner.available()).toBe(true)
    resolve(stream([microphone, camera])); await pending
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(camera.stop).toHaveBeenCalledOnce()
    expect(socket.writes).toEqual([])
  })

  it('leaves only the exact late join, allows safe retry of its leave, and releases shared ownership on receipt', async () => {
    const { group, socket, media, microphone, mediaOwner } = setup()
    socket.open(); await flush(); await group.start('video')
    group.leave()
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(group.view().phase).toBe('leaving')
    expect(mediaOwner.available()).toBe(false)
    socket.frame(joined(socket))
    expect(media.peer).not.toHaveBeenCalled()
    const leave = socket.writes.at(-1)!
    expect(leave).toMatchObject({ type: 'group_call_leave', room_id: roomId, call_id: callId, leg_generation: 1 })
    socket.frame({ ...leave, type: 'group_call_left', leg_generation: 2 })
    expect(group.view().phase).toBe('leaving')
    vi.advanceTimersByTime(10_000)
    expect(group.view().canRetryLeave).toBe(true)
    group.leave()
    expect(socket.writes.at(-1)).toEqual(leave)
    socket.frame({ ...leave, type: 'group_call_left' })
    expect(group.view().phase).toBe('ended')
    expect(mediaOwner.available()).toBe(true)
  })

  it('rejoins the same call only by user action and ignores old media and revocation legs', async () => {
    const { group, socket, browserPeer, microphone } = setup()
    socket.open(); await flush(); await group.start('video')
    socket.frame(joined(socket)); await flush()
    socket.close()
    expect(browserPeer.close).toHaveBeenCalledOnce()
    expect(microphone.stop).toHaveBeenCalledOnce()
    expect(group.view()).toMatchObject({ phase: 'interrupted', canRejoin: false, callId })
    socket.connectionId += 1
    socket.open(); await flush()
    expect(group.view().canRejoin).toBe(true)
    expect(socket.writes.filter(({ type }) => type === 'group_call_join')).toHaveLength(1)
    await group.rejoin()
    expect(socket.writes.at(-1)).toMatchObject({ type: 'group_call_join', call_id: callId })
    socket.frame(joined(socket, 'video', 2)); await flush()
    const revocation = { type: 'group_call_revoked', room_id: roomId, call_id: callId, reason: 'access_lost' }
    socket.frame({ ...revocation, leg_generation: 1 })
    expect(group.view().phase).toBe('connecting')
    socket.frame({ ...revocation, leg_generation: 2 })
    expect(group.view().phase).toBe('ended')
  })

  it('blocks direct dialing or accepting while the group controller owns capture', async () => {
    const { group, direct, socket, media, setRoom } = setup()
    socket.open(); await flush(); await group.start('video')
    setRoom({ id: otherRoom, kind: 'direct' })
    expect(direct.canDial()).toBe(false)
    await direct.dial('audio')
    socket.frame({ type: 'direct_call_invite', room_id: otherRoom, call_id: anotherCall, peer_id: peerId, call_kind: 'audio', sdp: description })
    expect(direct.view().phase).toBe('incoming')
    expect(direct.canAccept()).toBe(false)
    await direct.accept()
    expect(media.capture).toHaveBeenCalledOnce()
    expect(socket.writes).toHaveLength(1)
    group.leave(); socket.frame(joined(socket))
    socket.frame({ ...socket.writes.at(-1), type: 'group_call_left' })
    expect(direct.canAccept()).toBe(true)
  })

  it('drops previous room and account discovery responses and requires both capabilities', async () => {
    const { group, socket, readCalls, setRoom, setActor } = setup()
    let resolve!: (page: { room_id: string; calls: typeof discoveredCall[] }) => void
    readCalls.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    socket.caps.delete('call_sfu_v2'); socket.open()
    expect(group.available()).toBe(false)
    expect(readCalls).not.toHaveBeenCalled()
    socket.caps.add('call_sfu_v2'); socket.open(); await flush()
    expect(readCalls).toHaveBeenCalledWith(roomId, expect.any(AbortSignal))
    setRoom({ id: otherRoom, kind: 'group' }); await flush()
    expect(readCalls).toHaveBeenLastCalledWith(otherRoom, expect.any(AbortSignal))
    resolve({ room_id: roomId, calls: [discoveredCall] }); await flush()
    expect(group.calls()).toEqual([])
    setActor(peerId); socket.open(); await flush()
    expect(group.available()).toBe(false)
  })

  it('rejects malformed topology, unsafe wire IDs and discovery for another room', () => {
    expect(decodeGroupCall({ type: 'group_call_left', request_id: uuid, room_id: roomId, call_id: callId, leg_generation: 0 })).toBeUndefined()
    expect(decodeGroupMedia({ type: 'call_sfu_renegotiate', call_id: callId, revision: 8, publishers: [], required_recv_slots: 65 })).toBeUndefined()
    expect(() => activeGroupCalls({ room_id: otherRoom, calls: [] }, roomId)).toThrow()
    expect(() => activeGroupCalls({ room_id: roomId, calls: [discoveredCall, discoveredCall] }, roomId)).toThrow()
  })
})
