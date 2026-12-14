const HELPER_TIMEOUT_MS = 12000
const MANIFEST_BYTES = 32 * 1024

async function hasSegment(playlist: string, signal: AbortSignal): Promise<boolean> {
  const response = await fetch(playlist, { signal, mode: 'same-origin', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { Range: `bytes=0-${MANIFEST_BYTES - 1}` } })
  if (response.status === 404) { await response.body?.cancel(); return false }
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('无法读取直播播放列表') }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let length = 0
  let text = ''
  try {
    while (length < MANIFEST_BYTES) {
      const { done, value } = await reader.read()
      if (done) return false
      const bounded = value.subarray(0, MANIFEST_BYTES - length)
      length += bounded.byteLength
      text += decoder.decode(bounded, { stream: true })
      if (text.startsWith('#EXTM3U') && /\n#EXTINF:\d/.test(text)) return true
    }
    return false
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function waitForNextPlaylist(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return }
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, 750)
    signal.addEventListener('abort', done, { once: true })
  })
}

export async function attachHls(
  media: HTMLVideoElement,
  playlist: string,
  signal: AbortSignal,
  onReady: () => void,
  onFailure: () => void,
): Promise<void> {
  // Ingest updates the live row before the first complete segment appears.
  let ready = false
  for (let attempt = 0; attempt < 12 && !signal.aborted; attempt++) {
    if (await hasSegment(playlist, signal)) { ready = true; break }
    await waitForNextPlaylist(signal)
  }
  if (signal.aborted) return
  if (!ready) { onFailure(); return }
  const { default: Hls } = await import('hls.js/light')
  if (signal.aborted) return
  if (!Hls.isSupported()) {
    if (media.canPlayType('application/vnd.apple.mpegurl')) {
      media.src = playlist
      onReady()
    } else onFailure()
    return
  }

  const directory = playlist.slice(0, playlist.lastIndexOf('/') + 1)
  const player = new Hls({
    // The gateway's strict CSP need not allow blob workers.
    enableWorker: false,
    maxBufferLength: 30,
    backBufferLength: 15,
    manifestLoadPolicy: {
      default: { maxTimeToFirstByteMs: HELPER_TIMEOUT_MS, maxLoadTimeMs: HELPER_TIMEOUT_MS,
        timeoutRetry: null, errorRetry: null,
      },
    },
    xhrSetup: (_xhr, rawUrl) => {
      const url = new URL(rawUrl, window.location.origin)
      if (url.origin !== window.location.origin || !url.pathname.startsWith(directory)) {
        throw new Error('直播片段超出当前播放范围')
      }
    },
  })
  signal.addEventListener('abort', () => player.destroy(), { once: true })
  player.on(Hls.Events.MEDIA_ATTACHED, () => { if (!signal.aborted) player.loadSource(playlist) })
  player.on(Hls.Events.MANIFEST_PARSED, () => { if (!signal.aborted) onReady() })
  player.on(Hls.Events.ERROR, (_event, detail) => { if (!signal.aborted && detail.fatal) onFailure() })
  player.attachMedia(media)
}
