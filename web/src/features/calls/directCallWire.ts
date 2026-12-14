import { isUlid } from '../../core/api/validation'

export const DIRECT_CALL_CAPABILITY = 'direct_call_v1'
export type DirectCallKind = 'audio' | 'video'
export type DirectCallOperation = 'start' | 'accept' | 'ice' | 'end'
export type DirectCallEndReason = 'hangup' | 'declined' | 'no_answer' | 'media_failed' | 'canceled'

type DirectPair = { room_id: string; peer_id: string }
export type DirectCallIdentity = DirectPair & { call_id: string }
type RequestRef = { request_id: string }

export type DirectCallCommand =
  | (DirectPair & RequestRef & { type: 'direct_call_start'; kind: DirectCallKind; sdp: string })
  | (DirectCallIdentity & RequestRef & { type: 'direct_call_accept'; sdp: string })
  | (DirectCallIdentity & { type: 'direct_call_ice'; candidate: RTCIceCandidateInit })
  | (DirectCallIdentity & RequestRef & { type: 'direct_call_end'; reason: DirectCallEndReason })

export type DirectCallFrame =
  | (DirectCallIdentity & RequestRef & { type: 'direct_call_started'; call_kind: DirectCallKind })
  | (DirectCallIdentity & RequestRef & { type: 'direct_call_accepted' })
  | (DirectCallIdentity & { type: 'direct_call_invite'; call_kind: DirectCallKind; sdp: string })
  | (DirectCallIdentity & { type: 'direct_call_answer'; sdp: string })
  | (DirectCallIdentity & { type: 'direct_call_ice'; candidate: RTCIceCandidateInit })
  | (DirectCallIdentity & { type: 'direct_call_taken' })
  | (DirectCallIdentity & { type: 'direct_call_ended'; reason: string; request_id?: string })
  | (DirectPair & { type: 'direct_call_error'; phase: DirectCallOperation; code: string; call_id?: string; request_id?: string })

export const DIRECT_CALL_EVENTS = [
  'direct_call_started', 'direct_call_accepted', 'direct_call_invite', 'direct_call_answer',
  'direct_call_ice', 'direct_call_taken', 'direct_call_ended', 'direct_call_error',
] as const

const encoder = new TextEncoder()
const wireId = (value: unknown): value is string => isUlid(value) && value[0] <= '7'
const requestId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
const kind = (value: unknown): value is DirectCallKind => value === 'audio' || value === 'video'
const code = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value)

function fields(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function validSdp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 * 1024 && value.trimStart().startsWith('v=0')
    && encoder.encode(value).length <= 64 * 1024
}

export function iceCandidate(value: unknown): RTCIceCandidateInit | undefined {
  const row = fields(value)
  if (!row || typeof row.candidate !== 'string' || row.candidate.length > 8 * 1024
    || !/^(?:a=)?candidate:/.test(row.candidate)) return
  const { sdpMid, sdpMLineIndex, usernameFragment } = row
  if ((sdpMid == null && sdpMLineIndex == null) || (sdpMid != null && (typeof sdpMid !== 'string' || sdpMid.length > 1024))
    || (sdpMLineIndex != null && (typeof sdpMLineIndex !== 'number' || !Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0 || sdpMLineIndex > 65535))
    || (usernameFragment != null && (typeof usernameFragment !== 'string' || usernameFragment.length > 1024))) return
  const candidate = { candidate: row.candidate.replace(/^a=/, ''), sdpMid, sdpMLineIndex, usernameFragment }
  return encoder.encode(JSON.stringify(candidate)).length <= 8 * 1024 ? candidate : undefined
}

/** Only the additive direct-call protocol is admitted into this controller. */
export function decodeDirectCall(value: unknown): DirectCallFrame | undefined {
  const row = fields(value)
  if (!row || !wireId(row.room_id) || !wireId(row.peer_id)) return
  const pair = { room_id: row.room_id, peer_id: row.peer_id }
  if (row.type === 'direct_call_error') {
    const { phase, code: reason, request_id, call_id } = row
    if ((phase !== 'start' && phase !== 'accept' && phase !== 'ice' && phase !== 'end') || !code(reason)
      || (request_id != null && !requestId(request_id)) || (call_id != null && !wireId(call_id))) return
    return { ...pair, type: row.type, phase, code: reason, request_id: request_id ?? undefined, call_id: call_id ?? undefined }
  }
  if (!wireId(row.call_id)) return
  const identity = { ...pair, call_id: row.call_id }
  switch (row.type) {
    case 'direct_call_started':
      if (requestId(row.request_id) && kind(row.call_kind)) return { ...identity, type: row.type, request_id: row.request_id, call_kind: row.call_kind }
      return
    case 'direct_call_accepted':
      return requestId(row.request_id) ? { ...identity, type: row.type, request_id: row.request_id } : undefined
    case 'direct_call_invite':
      if (kind(row.call_kind) && validSdp(row.sdp)) return { ...identity, type: row.type, call_kind: row.call_kind, sdp: row.sdp }
      return
    case 'direct_call_answer':
      return validSdp(row.sdp) ? { ...identity, type: row.type, sdp: row.sdp } : undefined
    case 'direct_call_ice': {
      const candidate = iceCandidate(row.candidate)
      return candidate ? { ...identity, type: row.type, candidate } : undefined
    }
    case 'direct_call_taken': return { ...identity, type: row.type }
    case 'direct_call_ended':
      if (code(row.reason) && (row.request_id == null || requestId(row.request_id))) {
        return { ...identity, type: row.type, reason: row.reason, request_id: row.request_id ?? undefined }
      }
      return
    default: return
  }
}
