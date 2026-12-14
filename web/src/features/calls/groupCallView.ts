export type GroupCallKind = 'audio' | 'video'
export type GroupCallPhase = 'idle' | 'preparing' | 'joining' | 'connecting' | 'active'
  | 'leaving' | 'interrupted' | 'ended' | 'failed'
export type GroupCallDiscoveryStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface GroupCallView {
  phase: GroupCallPhase
  roomId?: string
  callId?: string
  kind?: GroupCallKind
  reason?: string
  canRejoin?: boolean
  canRetryLeave?: boolean
}

export interface ActiveGroupCall {
  id: string
  kind: GroupCallKind
  started_at: string
}

export interface GroupCallRemoteStream {
  participantId: string
  stream: MediaStream
}
