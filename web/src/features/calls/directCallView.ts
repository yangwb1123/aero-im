import type { DirectCallKind } from './directCallWire'

export type DirectCallPhase = 'idle' | 'preparing' | 'starting' | 'ringing' | 'incoming'
  | 'accepting' | 'connecting' | 'active' | 'ending' | 'ended' | 'failed'

export interface DirectCallView {
  phase: DirectCallPhase
  direction?: 'incoming' | 'outgoing'
  kind?: DirectCallKind
  roomId?: string
  peerId?: string
  reason?: string
}
