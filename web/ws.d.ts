export class WsClient {
  constructor(options?: { cursorStorage?: Storage | null; cursorScope?: 'session' | 'cache'; directCall?: boolean; groupCall?: boolean; publicLiveView?: boolean })
  readonly cursorScope: 'session' | 'cache'
  invalidateDeliveryCache(): void
  initializeDeliveryCache(): boolean
  retryDeliveryCacheStorage(): boolean
  isAcceptedReady(): boolean
  readonly ws: WebSocket | null
  token: string | null
  connectionId: number
  connect(
    token: string,
    participantId?: string | null,
    options?: { refreshAccessToken?: (() => Promise<string>) | null },
  ): void
  on(event: string, callback: (...args: any[]) => unknown): () => void
  send(frame: Record<string, unknown>): boolean
  callSfuOffer(callId: string, roomId: string, sdp: string): boolean
  callSfuIce(callId: string, roomId: string, generation: number, candidate: RTCIceCandidateInit): boolean
  callSfuSubscribe(callId: string, roomId: string, generation: number, revision: number,
    tracks: { publisher: string; pub_mid: string; out_mid: string }[]): boolean
  sendMessage(roomId: string, blocks: unknown[], replyTo?: string | null, clientMessageId?: string | null): boolean
  sendMarkdown(
    roomId: string,
    markdown: string,
    replyTo?: string | null,
    expiresAfterSecs?: number | null,
    clientMessageId?: string | null,
  ): boolean
  joinRoom(roomId: string): boolean
  retryConnection(): boolean
  close(): void
  supports(capability: string): boolean
  pauseDeliveryAcks(): (success: boolean) => void
}

export function accessTokenNeedsRefresh(token: string | null, now?: number): boolean
export function reconnectDelay(attempts: number, closeCode?: number | null): number
