// @vitest-environment jsdom
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DirectCallActions, DirectCallPanel } from '../src/features/calls/DirectCallPanel'
import type { DirectCallView } from '../src/features/calls/directCallView'

const cleanups: Array<() => void> = []
function mount(view: Parameters<typeof render>[0]) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view, container)
  cleanups.push(() => { dispose(); container.remove() })
  return container
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label)
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}

function media(scope: 'local' | 'remote'): HTMLMediaElement | null {
  return document.querySelector(`[data-direct-call-media="${scope}"]`)
}

function fakeStream(video = false) {
  const stop = vi.fn()
  const track = { readyState: 'live', stop }
  const stream = {
    getAudioTracks: () => [track],
    getVideoTracks: () => video ? [track] : [],
  } as unknown as MediaStream
  return { stream, stop }
}

function panel(initial: DirectCallView) {
  const [view, setView] = createSignal(initial)
  const [local, setLocal] = createSignal<MediaStream>()
  const [remote, setRemote] = createSignal<MediaStream>()
  const [muted, setMuted] = createSignal(false)
  const [cameraOff, setCameraOff] = createSignal(false)
  const controls = {
    onAccept: vi.fn(), onDecline: vi.fn(), onEnd: vi.fn(), onDismiss: vi.fn(),
    onToggleMute: vi.fn(() => setMuted(!muted())), onToggleCamera: vi.fn(() => setCameraOff(!cameraOff())),
  }
  mount(() => <DirectCallPanel view={view()} localStream={local()} remoteStream={remote()} peerName={() => '小林'}
    muted={muted()} cameraOff={cameraOff()} {...controls} />)
  return { setView, setLocal, setRemote, ...controls }
}

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  vi.restoreAllMocks()
})

describe('direct call presentation', () => {
  it('hides unavailable dial actions and emits only explicit activations', () => {
    const [available, setAvailable] = createSignal(false)
    const [disabled, setDisabled] = createSignal(false)
    const dial = vi.fn()
    const root = mount(() => <DirectCallActions available={available()} disabled={disabled()} onDial={dial} />)
    expect(root.querySelector('button')).toBeNull()
    setAvailable(true)
    setDisabled(true)
    button('语音通话').click()
    expect(dial).not.toHaveBeenCalled()
    setDisabled(false)
    button('语音通话').click()
    button('视频通话').click()
    expect(dial.mock.calls).toEqual([['audio'], ['video']])
    setAvailable(false)
    expect(root.querySelector('button')).toBeNull()
  })

  it('announces a named incoming call without accepting or pulling focus into it', async () => {
    const view = panel({ phase: 'idle' })
    const root = mount(() => <input aria-label="消息草稿" />)
    const input = root.querySelector('input')!
    input.focus()
    view.setView({ phase: 'incoming', kind: 'audio', peerId: 'peer' })
    expect(document.activeElement).toBe(input)
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('小林 · 来电，等待接听')
    expect(view.onAccept).not.toHaveBeenCalled()
    expect(view.onDecline).not.toHaveBeenCalled()
    const answer = button('接听通话')
    answer.focus()
    view.onAccept.mockImplementationOnce(() => view.setView({ phase: 'accepting', kind: 'audio', peerId: 'peer' }))
    answer.click()
    await Promise.resolve()
    expect(view.onAccept).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(button('结束通话'))
    button('结束通话').click()
    expect(view.onEnd).toHaveBeenCalledOnce()
    view.setView({ phase: 'incoming', kind: 'audio', peerId: 'peer' })
    button('拒绝通话').click()
    expect(view.onDecline).toHaveBeenCalledOnce()
  })

  it('shows device preparation and failure, exposing no live controls after termination', () => {
    const view = panel({ phase: 'preparing', kind: 'video', direction: 'outgoing' })
    expect(document.body.textContent).toContain('等待设备权限')
    expect(media('local')).toBeNull()
    expect(media('remote')).toBeNull()
    button('结束通话').click()
    expect(view.onEnd).toHaveBeenCalledOnce()
    view.setView({ phase: 'failed', kind: 'video', reason: '实时连接已断开。' })
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('实时连接已断开。')
    expect(document.querySelector('[data-direct-call-state="failed"]')).not.toBeNull()
    expect(document.querySelector('[data-direct-call-media]')).toBeNull()
    button('关闭通话提示').click()
    expect(view.onDismiss).toHaveBeenCalledOnce()
    view.setView({ phase: 'idle' })
    expect(document.querySelector('[data-direct-call-state]')).toBeNull()
  })

  it('binds video inline and keeps local playback muted independently of microphone controls', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    const view = panel({ phase: 'active', kind: 'video' })
    const local = fakeStream(true); const remote = fakeStream(true)
    view.setLocal(local.stream); view.setRemote(remote.stream)
    const preview = media('local') as HTMLVideoElement
    const playback = media('remote') as HTMLVideoElement
    expect(preview.srcObject).toBe(local.stream)
    expect(preview.muted).toBe(true)
    expect(preview.playsInline).toBe(true)
    expect(playback.srcObject).toBe(remote.stream)
    expect(playback.muted).toBe(false)
    expect(playback.playsInline).toBe(true)
    button('将麦克风静音').click()
    expect(view.onToggleMute).toHaveBeenCalledOnce()
    expect(button('取消麦克风静音')).not.toBeNull()
    expect(preview.muted).toBe(true)
    button('关闭摄像头').click()
    expect(view.onToggleCamera).toHaveBeenCalledOnce()
    expect(preview.hidden).toBe(true)
    view.setView({ phase: 'ended', kind: 'video' })
    await Promise.resolve()
    expect(preview.srcObject).toBeNull()
    expect(playback.srcObject).toBeNull()
    expect(local.stop).not.toHaveBeenCalled()
    expect(remote.stop).not.toHaveBeenCalled()
  })

  it('offers a manual audio playback fallback and ignores an older stream’s delayed failure', async () => {
    let rejectOld!: (error: Error) => void
    const stale = new Promise<void>((_, reject) => { rejectOld = reject })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockReturnValueOnce(stale)
      .mockRejectedValueOnce(new Error('Autoplay blocked')).mockResolvedValue(undefined)
    const view = panel({ phase: 'connecting', kind: 'audio' })
    view.setRemote(fakeStream().stream)
    const current = fakeStream().stream
    view.setRemote(current)
    await Promise.resolve()
    expect(media('remote')).toBeInstanceOf(HTMLAudioElement)
    expect(media('remote')?.srcObject).toBe(current)
    button('播放通话音视频').click()
    await Promise.resolve()
    rejectOld(new Error('Delayed stale stream failure'))
    await Promise.resolve()
    expect(document.body.textContent).not.toContain('播放通话音视频')
    expect(play).toHaveBeenCalledTimes(3)
  })
})
