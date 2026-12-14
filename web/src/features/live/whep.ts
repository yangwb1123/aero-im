import { readDirectCallConfig } from '../calls/directCallConfig'

const GATHER_MS = 3000
const NETWORK_MS = 10000
const DISCONNECTED_MS = 8000
const MAX_SDP_BYTES = 64 * 1024
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/

export function whepResource(stream: string, location: string | null): string | null {
  if (!ULID.test(stream) || !location) return null
  const prefix = `/whep/resource/${stream}/`
  return location.startsWith(prefix) && ULID.test(location.slice(prefix.length)) ? location : null
}

function gatherCandidates(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
  if (signal.aborted || peer.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const release = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', release)
      peer.removeEventListener('icegatheringstatechange', changed)
      resolve()
    }
    const changed = () => { if (peer.iceGatheringState === 'complete') release() }
    const timer = setTimeout(release, GATHER_MS)
    signal.addEventListener('abort', release, { once: true })
    peer.addEventListener('icegatheringstatechange', changed)
  })
}

async function readSdp(response: Response): Promise<string> {
  if (!/^application\/sdp(?:$|;)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error('直播媒体响应无效')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let sdp = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return sdp + decoder.decode()
      bytes += value.byteLength
      if (bytes > MAX_SDP_BYTES) throw new Error('直播媒体响应超过大小上限')
      sdp += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

export function startWhep(
  stream: string,
  onTrack: (track: MediaStreamTrack) => void,
  onFailure: () => void,
): () => void {
  const lifetime = new AbortController()
  let peer: RTCPeerConnection | undefined
  let resource: string | null = null
  let disconnected: ReturnType<typeof setTimeout> | undefined

  const removeResource = (): void => {
    if (!resource) return
    const path = resource
    resource = null
    void fetch(path, { method: 'DELETE', mode: 'same-origin', redirect: 'error', credentials: 'omit', keepalive: true })
      .catch(() => {})
  }

  const stop = (): void => {
    lifetime.abort()
    clearTimeout(disconnected)
    if (peer) {
      peer.ontrack = null
      peer.onconnectionstatechange = null
      for (const receiver of peer.getReceivers()) receiver.track.stop()
      peer.close()
      peer = undefined
    }
    removeResource()
  }

  const fail = (): void => {
    if (lifetime.signal.aborted) return
    stop()
    onFailure()
  }

  const connect = async (): Promise<void> => {
    if (!ULID.test(stream)) throw new Error('直播标识无效')
    const rtc = await readDirectCallConfig(lifetime.signal)
    if (lifetime.signal.aborted) return
    const connection = peer = new RTCPeerConnection(rtc)
    connection.ontrack = ({ track }) => {
      if (!lifetime.signal.aborted && track.kind === 'video') onTrack(track)
    }
    connection.onconnectionstatechange = () => {
      clearTimeout(disconnected)
      if (connection.connectionState === 'failed') fail()
      if (connection.connectionState === 'disconnected') disconnected = setTimeout(fail, DISCONNECTED_MS)
    }
    // The gateway packetizes H.264 with FU-A/STAP-A. An unrestricted browser
    // offer can negotiate another codec or an incompatible H.264 mode.
    const video = connection.addTransceiver('video', { direction: 'recvonly' })
    const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.('video')?.codecs ?? []
    const h264 = codecs.filter((codec) => codec.mimeType.toLowerCase() === 'video/h264'
      && /(?:^|;)\s*packetization-mode=1(?:;|$)/i.test(codec.sdpFmtpLine ?? ''))
    if (!h264.length || typeof video.setCodecPreferences !== 'function') throw new Error('浏览器缺少直播所需的视频解码能力')
    video.setCodecPreferences(h264)
    await connection.setLocalDescription(await connection.createOffer())
    await gatherCandidates(connection, lifetime.signal)
    if (lifetime.signal.aborted) return
    const offer = connection.localDescription?.sdp
    if (!offer || offer.length > MAX_SDP_BYTES) throw new Error('无法生成直播媒体请求')

    // Do not discard a committed resource if the viewer has already left the
    // panel. Let this one bounded POST deliver its Location for exact DELETE.
    const network = new AbortController()
    const timeout = setTimeout(() => network.abort(), NETWORK_MS)
    try {
      const response = await fetch(`/whep/${stream}`, { method: 'POST', body: offer, credentials: 'omit',
        mode: 'same-origin', cache: 'no-store', redirect: 'follow', headers: { 'Content-Type': 'application/sdp' }, signal: network.signal })
      resource = response.status === 201 ? whepResource(stream, response.headers.get('location')) : null
      if (lifetime.signal.aborted || !resource) {
        removeResource()
        await response.body?.cancel().catch(() => {})
        if (!lifetime.signal.aborted) throw new Error('直播媒体服务未确认观看请求')
        return
      }
      const answer = await readSdp(response)
      if (!lifetime.signal.aborted) await connection.setRemoteDescription({ type: 'answer', sdp: answer })
    } finally {
      clearTimeout(timeout)
    }
  }

  void connect().catch(fail)
  return stop
}
