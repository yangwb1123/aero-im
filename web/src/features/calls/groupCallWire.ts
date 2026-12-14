import { isCount, isDate, isUlid } from '../../core/api/validation'
import { validSdp } from './directCallWire'
import type { ActiveGroupCall, GroupCallKind } from './groupCallView'

export const GROUP_CALL_CAPABILITY = 'group_call_control_v1'
export const GROUP_CALL_LIMIT = 20

export type GroupCallLeg = { call_id: string; room_id: string; leg_generation: number }
type Request = { request_id: string }

export type GroupCallCommand =
  | (Request & { type: 'group_call_join'; room_id: string; kind: GroupCallKind; call_id?: string })
  | (Request & GroupCallLeg & { type: 'group_call_leave' })

export type GroupCallFrame =
  | (Request & GroupCallLeg & { type: 'group_call_joined'; call_kind: GroupCallKind })
  | (Request & GroupCallLeg & { type: 'group_call_left' })
  | (GroupCallLeg & { type: 'group_call_revoked'; reason: string })
  | { type: 'group_call_error'; room_id: string; phase: 'join' | 'leave'; code: string; request_id?: string; call_id?: string }

export const GROUP_CALL_EVENTS = ['group_call_joined', 'group_call_left', 'group_call_revoked', 'group_call_error'] as const
export const GROUP_MEDIA_EVENTS = ['call_sfu_answer', 'call_sfu_renegotiate', 'call_sfu_subscribed'] as const

interface MediaScope {
  call_id: string
  room_id?: string
  leg_generation?: number
  revision: number
}

type GroupTopology = {
  publishers: { participant: string; tracks: { mid: string; media_kind: GroupCallKind }[] }[]
  required_recv_slots: number
}

export type GroupMediaFrame = MediaScope & (
  | (GroupTopology & { type: 'call_sfu_answer'; sdp: string; session_generation: number })
  | (GroupTopology & { type: 'call_sfu_renegotiate' })
  | { type: 'call_sfu_subscribed'; session_generation: number }
)

export const groupWireId = (value: unknown): value is string => isUlid(value) && value[0] <= '7'
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
const kind = (value: unknown): value is GroupCallKind => value === 'audio' || value === 'video'
const token = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value)

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function decodeGroupCall(value: unknown): GroupCallFrame | undefined {
  const row = record(value)
  if (!row || !groupWireId(row.room_id)) return
  const { type, room_id, call_id, request_id, leg_generation } = row
  if (type === 'group_call_error') {
    const { phase, code } = row
    if ((phase === 'join' || phase === 'leave') && token(code)
      && (call_id == null || groupWireId(call_id)) && (request_id == null || uuid(request_id))) {
      return { type, room_id, phase, code, call_id: call_id ?? undefined, request_id: request_id ?? undefined }
    }
    return
  }
  if (!groupWireId(call_id) || !isCount(leg_generation) || leg_generation === 0) return
  const leg = { room_id, call_id, leg_generation }
  if (type === 'group_call_joined' && uuid(request_id) && kind(row.call_kind)) return { type, ...leg, request_id, call_kind: row.call_kind }
  if (type === 'group_call_left' && uuid(request_id)) return { type, ...leg, request_id }
  if (type === 'group_call_revoked' && token(row.reason)) return { type, ...leg, reason: row.reason }
}

function topology(row: Record<string, unknown>): GroupTopology | undefined {
  if (!Array.isArray(row.publishers) || row.publishers.length > 64 || !isCount(row.required_recv_slots)
    || row.required_recv_slots > 64) return
  const publishers: GroupTopology['publishers'] = []
  for (const value of row.publishers) {
    const publisher = record(value)
    if (!publisher || !groupWireId(publisher.participant) || !Array.isArray(publisher.tracks) || publisher.tracks.length > 64) return
    const tracks: GroupTopology['publishers'][number]['tracks'] = []
    for (const value of publisher.tracks) {
      const track = record(value)
      if (!track || typeof track.mid !== 'string' || !track.mid.length || track.mid.length > 64 || !kind(track.media_kind)) return
      tracks.push({ mid: track.mid, media_kind: track.media_kind })
    }
    publishers.push({ participant: publisher.participant, tracks })
  }
  return { publishers, required_recv_slots: row.required_recv_slots }
}

export function decodeGroupMedia(value: unknown): GroupMediaFrame | undefined {
  const row = record(value)
  if (!row || !groupWireId(row.call_id) || !isCount(row.revision)
    || (row.room_id != null && !groupWireId(row.room_id))
    || (row.leg_generation != null && (!isCount(row.leg_generation) || row.leg_generation === 0))) return
  const { type, call_id, room_id, leg_generation, revision, session_generation, sdp } = row
  const scope = { call_id, room_id: room_id ?? undefined, leg_generation: leg_generation ?? undefined, revision }
  if (type === 'call_sfu_subscribed' && isCount(session_generation)) return { ...scope, type, session_generation }
  if (type !== 'call_sfu_answer' && type !== 'call_sfu_renegotiate') return
  const current = topology(row)
  if (!current) return
  if (type === 'call_sfu_renegotiate') return { ...scope, ...current, type }
  if (isCount(session_generation) && validSdp(sdp)) return { ...scope, ...current, type, session_generation, sdp }
}

export function activeGroupCalls(value: unknown, roomId: string): ActiveGroupCall[] {
  const row = record(value)
  const invalid = () => new Error('群通话响应格式或房间归属无效。')
  if (!row || row.room_id !== roomId || !Array.isArray(row.calls) || row.calls.length > GROUP_CALL_LIMIT) throw invalid()
  const seen = new Set<string>()
  return row.calls.map((value: unknown) => {
    const call = record(value)
    if (!call || !groupWireId(call.id) || seen.has(call.id) || !kind(call.kind) || !isDate(call.started_at)) throw invalid()
    seen.add(call.id)
    return { id: call.id, kind: call.kind, started_at: call.started_at }
  })
}

/** Room Call events are hints to reread the authorized active roster. */
export function groupDiscoveryHint(value: unknown): string | undefined {
  const row = record(value)
  const event = record(row?.event)
  if ((event?.op === 'join' || event?.op === 'leave' || event?.op === 'end'
    || (event?.op === 'sfu_publisher' && event.active === false)) && groupWireId(event.room_id)) {
    return event.room_id
  }
}

export function groupCallEnd(value: unknown): { roomId: string; callId: string } | undefined {
  const event = record(record(value)?.event)
  if (event?.op === 'end' && groupWireId(event.room_id) && groupWireId(event.call_id)) {
    return { roomId: event.room_id, callId: event.call_id }
  }
}
