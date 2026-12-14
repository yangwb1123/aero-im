import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkedPublicStreams } from '../src/features/live/publicStreams'
import { startWhep, whepResource } from '../src/features/live/whep'

vi.mock('../src/features/calls/directCallConfig', () => ({
  readDirectCallConfig: async () => ({ iceServers: [], iceTransportPolicy: 'all' }),
}))

const STREAM = '01M9DNQCPXC3PVB4X3C56C20ZE'
const OWNER = '01M9DNQCERJ8C202M6CE9HS0PM'
const VIEWER = '01M9DNQETBTE3F6D08Y867HZPJ'
const PLAYLIST = `/hls/${STREAM}/index.m3u8`
const RESOURCE = `/whep/resource/${STREAM}/${VIEWER}`

const publicRow = {
  id: STREAM, owner_id: OWNER, title: 'Live studio', room_id: null, protocol: 'rtmp', status: 'live',
  hls_path: PLAYLIST, started_at: '2026-12-09T00:00:00Z',
}

afterEach(() => vi.unstubAllGlobals())

describe('public live playback boundaries', () => {
  it('projects safe metadata, requires normal scope and never uses a foreign playlist', () => {
    const scoped = checkedPublicStreams({ streams: [{ ...publicRow, stream_key: 'never-render' }] })
    expect(scoped[0]).toMatchObject({ id: STREAM, hls_path: PLAYLIST })
    expect(scoped[0]).not.toHaveProperty('stream_key')
    expect(checkedPublicStreams({ streams: [{ ...publicRow, hls_path: `https://example.test${PLAYLIST}` }] })[0]?.hls_path).toBeNull()
    expect(checkedPublicStreams({ streams: [{ ...publicRow, hls_path: `/hls/${VIEWER}/index.m3u8` }] })[0]?.hls_path).toBeNull()
    expect(() => checkedPublicStreams({ streams: [{ ...publicRow, room_id: VIEWER }] })).toThrow()
    expect(() => checkedPublicStreams({ streams: [publicRow, publicRow] })).toThrow()
  })

  it('accepts only the selected stream’s exact WHEP resource', () => {
    expect(whepResource(STREAM, RESOURCE)).toBe(RESOURCE)
    expect(whepResource(STREAM, `${RESOURCE}?unexpected=1`)).toBeNull()
    expect(whepResource(STREAM, `/whep/resource/${OWNER}/${VIEWER}`)).toBeNull()
    expect(whepResource(STREAM, `https://example.test${RESOURCE}`)).toBeNull()
    expect(whepResource(STREAM, `/${RESOURCE}`)).toBeNull()
  })

  it('deletes a late committed resource without applying it to a disposed peer', async () => {
    const close = vi.fn()
    const setRemoteDescription = vi.fn()
    const setCodecPreferences = vi.fn()
    const h264 = { mimeType: 'video/H264', clockRate: 90000, sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' }
    class BrowserPeer {
      iceGatheringState = 'complete'
      localDescription = { sdp: 'offer' }
      addTransceiver() { return { setCodecPreferences } }
      async createOffer() { return this.localDescription }
      async setLocalDescription() { return undefined }
      getReceivers() { return [] }
      close = close
      setRemoteDescription = setRemoteDescription
    }
    let confirm!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => { confirm = resolve })
    const fetch = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('RTCPeerConnection', BrowserPeer)
    vi.stubGlobal('RTCRtpReceiver', { getCapabilities: () => ({ codecs: [h264, { mimeType: 'video/VP8', clockRate: 90000 }] }) })
    vi.stubGlobal('fetch', fetch)
    const failed = vi.fn()
    const stop = startWhep(STREAM, vi.fn(), failed)
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(`/whep/${STREAM}`, expect.objectContaining({ method: 'POST', credentials: 'omit' })))
    expect(setCodecPreferences).toHaveBeenCalledWith([h264])
    stop()
    confirm(new Response('answer', { status: 201, headers: { location: RESOURCE, 'content-type': 'application/sdp' } }))
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith(RESOURCE, expect.objectContaining({ method: 'DELETE', credentials: 'omit' })))
    expect(close).toHaveBeenCalledOnce()
    expect(setRemoteDescription).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()
  })
})
