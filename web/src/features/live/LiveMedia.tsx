import { createEffect, createSignal, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { attachHls } from './hls'
import type { PublicStream } from './publicStreams'
import { startWhep } from './whep'
import './live_media.css'

type Phase = 'loading' | 'playing' | 'paused' | 'buffering' | 'play-required' | 'error'
const WAIT_MS = 20000

const STATE: Record<Phase, string> = {
  loading: '正在连接直播…', playing: '直播播放中', paused: '直播已暂停', buffering: '直播缓冲中…',
  'play-required': '浏览器等待开始播放。', error: '暂时无法播放此直播。',
}

export function LiveMedia(props: { stream: PublicStream }): JSX.Element {
  const [phase, setPhase] = createSignal<Phase>('loading')
  const [muted, setMuted] = createSignal(true)
  const [retry, setRetry] = createSignal(0)
  const [mode, setMode] = createSignal<'hls' | 'whep'>(props.stream.protocol === 'whip' && !props.stream.hls_path ? 'whep' : 'hls')
  let video!: HTMLVideoElement

  const play = () => { void video.play().catch(() => {}) }

  createEffect(() => {
    retry()
    const stream = props.stream
    const playback = mode()
    const attempt = new AbortController()
    const { signal } = attempt
    let stopWhep: (() => void) | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined

    const clearWait = () => {
      clearTimeout(timeout)
      timeout = undefined
    }
    const clear = () => {
      attempt.abort()
      clearWait()
      stopWhep?.()
      video.pause()
      video.srcObject = null
      video.removeAttribute('src')
      video.load()
    }
    const fail = () => {
      if (signal.aborted) return
      clear()
      setPhase('error')
    }
    const wait = () => {
      clearWait()
      timeout = setTimeout(fail, WAIT_MS)
    }
    const tryPlay = () => {
      if (signal.aborted) return
      void video.play().catch(() => {
        if (signal.aborted || !video.paused) return
        clearWait()
        setPhase('play-required')
      })
    }

    onCleanup(() => { if (!signal.aborted) clear() })
    setMuted(true)
    video.defaultMuted = true
    video.muted = true
    setPhase('loading')
    video.addEventListener('playing', () => { clearWait(); setPhase('playing') }, { signal })
    video.addEventListener('pause', () => {
      if (video.readyState > HTMLMediaElement.HAVE_NOTHING) { clearWait(); setPhase('paused') }
    }, { signal })
    video.addEventListener('play', wait, { signal })
    video.addEventListener('waiting', () => {
      if (video.paused) return
      setPhase('buffering')
      if (timeout === undefined) wait()
    }, { signal })
    video.addEventListener('volumechange', () => setMuted(video.muted), { signal })
    video.addEventListener('error', fail, { signal })
    video.addEventListener('ended', () => { clearWait(); setPhase('paused') }, { signal })
    wait()

    if (stream.protocol === 'whip' && playback === 'whep') {
      stopWhep = startWhep(stream.id, (track) => {
        if (signal.aborted) return
        video.srcObject = new MediaStream([track])
        track.addEventListener('ended', fail, { signal, once: true })
        tryPlay()
      }, fail)
    } else if (stream.hls_path) {
      void attachHls(video, stream.hls_path, signal, tryPlay, fail).catch(fail)
    } else {
      fail()
    }
  })

  return <div class="live-media" data-live-playback={phase()} data-live-playback-mode={mode()}>
    <video ref={video} data-live-player controls playsinline muted aria-label="直播播放器" />
    <p role={phase() === 'error' ? 'alert' : 'status'}>{STATE[phase()]}</p>
    <Show when={props.stream.protocol === 'whip'}><p class="muted">此直播当前只提供视频。</p></Show>
    <div class="live-media-actions">
      <Show when={phase() === 'play-required'}>
        <IrisButton type="button" size="sm" onClick={play}>播放直播</IrisButton>
      </Show>
      <Show when={props.stream.protocol !== 'whip' && (phase() === 'playing' || phase() === 'paused')}>
        <IrisButton type="button" size="sm" variant="outline" onClick={() => {
          video.muted = !video.muted
          if (!video.muted && video.paused) play()
        }}>{muted() ? '打开直播声音' : '静音直播'}</IrisButton>
      </Show>
      <Show when={phase() === 'error'}>
        <IrisButton type="button" size="sm" onClick={() => setRetry((value) => value + 1)}>重试播放</IrisButton>
      </Show>
      <Show when={props.stream.protocol === 'whip' && props.stream.hls_path}>
        <IrisButton type="button" size="sm" variant="outline" onClick={() => setMode(mode() === 'hls' ? 'whep' : 'hls')}>
          {mode() === 'hls' ? '切换低延迟播放' : '切换 HLS 播放'}
        </IrisButton>
      </Show>
    </div>
  </div>
}
