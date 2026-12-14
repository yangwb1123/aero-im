export const SFU_CAPABILITY: 'call_sfu_v2'

export type SfuSubscription = {
  publisher: string
  pub_mid: string
  out_mid: string
  media_kind: 'audio' | 'video'
  transceiver?: RTCRtpTransceiver
}

interface SfuSocket {
  callSfuOffer(callId: string, roomId: string, sdp: string): boolean
  callSfuIce(callId: string, roomId: string, generation: number, candidate: RTCIceCandidateInit): boolean
  callSfuSubscribe(callId: string, roomId: string, generation: number, revision: number,
    tracks: Pick<SfuSubscription, 'publisher' | 'pub_mid' | 'out_mid'>[]): boolean
}

export class SfuGroupController {
  constructor(options: {
    ws: SfuSocket
    getCall: () => { id: string; roomId: string; localStream: MediaStream }
    getSelfId: () => string
    rtcConfig: () => RTCConfiguration
    onSubscriptions: (subscriptions: SfuSubscription[]) => void
    onConnectionState: (state: RTCPeerConnectionState) => void
    onError: (error: unknown) => void
    peerConnectionFactory?: (configuration: RTCConfiguration) => RTCPeerConnection
    confirmSubscriptions?: boolean
  })
  start(): void
  close(): void
  handleAnswer(frame: SfuTopology & { sdp: string; session_generation: number }): Promise<void>
  handleTopology(frame: SfuTopology): Promise<void>
  handleSubscribed(frame: { call_id: string; revision: number; session_generation: number }): void
}

interface SfuTopology {
  call_id: string
  revision: number
  required_recv_slots: number
  publishers: { participant: string; tracks: { mid: string; media_kind: 'audio' | 'video' }[] }[]
}
