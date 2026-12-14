// @vitest-environment jsdom
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GroupCallActions, GroupCallPanel } from '../src/features/calls/GroupCallPanel'
import type { ActiveGroupCall, GroupCallDiscoveryStatus, GroupCallRemoteStream, GroupCallView } from '../src/features/calls/groupCallView'

const mounted: Array<() => void> = []

function mount(view: Parameters<typeof render>[0]) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(view, container)
  mounted.push(() => { dispose(); container.remove() })
  return container
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label)
  if (!found) throw new Error(`Missing button: ${label}`)
  return found
}

function media(scope: 'local' | 'remote', participant?: string): HTMLMediaElement | null {
  const owner = participant ? `[data-group-call-participant="${participant}"]` : ''
  return document.querySelector(`[data-group-call-media="${scope}"]${owner}`)
}

function fakeStream() {
  const audio = { readyState: 'live', enabled: false, stop: vi.fn() }
  const video = { readyState: 'live', enabled: true, stop: vi.fn() }
  const stream = { getAudioTracks: () => [audio], getVideoTracks: () => [video] } as unknown as MediaStream
  return { stream, audio, video }
}

function panel(initial: GroupCallView) {
  const [view, setView] = createSignal(initial)
  const [local, setLocal] = createSignal<MediaStream | null>(null)
  const [remotes, setRemotes] = createSignal<readonly GroupCallRemoteStream[]>([])
  const [muted, setMuted] = createSignal(true)
  const [cameraOff, setCameraOff] = createSignal(false)
  const controls = {
    onLeave: vi.fn(), onRejoin: vi.fn(), onDismiss: vi.fn(),
    onToggleMute: vi.fn(() => setMuted((value) => !value)),
    onToggleCamera: vi.fn(() => setCameraOff((value) => !value)),
  }
  mount(() => <GroupCallPanel view={view()} localStream={local()} remoteStreams={remotes()}
    participantName={(id) => id === 'alice' ? '小林' : '小扬'} muted={muted()} cameraOff={cameraOff()} {...controls} />)
  return { setView, setLocal, setRemotes, ...controls }
}

afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  vi.restoreAllMocks()
})

describe('group call discovery and controls', () => {
  it('lists only the current discovery result and sends the selected call or media kind on an explicit click', () => {
    const [available, setAvailable] = createSignal(false)
    const [occupied, setOccupied] = createSignal(false)
    const [status, setStatus] = createSignal<GroupCallDiscoveryStatus>('ready')
    const calls: ActiveGroupCall[] = [
      { id: 'audio-call', kind: 'audio', started_at: '2026-12-09T10:00:00Z' },
      { id: 'video-call', kind: 'video', started_at: '2026-12-09T10:45:00Z' },
    ]
    const onStart = vi.fn(); const onJoin = vi.fn(); const onRefresh = vi.fn()
    const root = mount(() => <GroupCallActions available={available()} disabled={occupied()} discoveryStatus={status()} calls={calls}
      onStart={onStart} onJoin={onJoin} onRefresh={onRefresh} />)
    expect(root.querySelector('button')).toBeNull()
    setAvailable(true)
    const row = root.querySelector('[data-group-call-id="video-call"]')!
    const join = button('加入群通话', row)
    expect(document.getElementById(join.getAttribute('aria-describedby')!)?.textContent).toContain('群视频')
    expect(row.querySelector('time')?.dateTime).toBe(calls[1].started_at)
    expect(onJoin).not.toHaveBeenCalled()
    setOccupied(true)
    expect(join.disabled).toBe(true)
    expect(button('发起群语音').disabled).toBe(true)
    join.click()
    expect(onJoin).not.toHaveBeenCalled()
    button('刷新活动群通话').click()
    expect(onRefresh).toHaveBeenCalledOnce()
    setOccupied(false)
    join.click(); button('发起群语音').click(); button('发起群视频').click()
    expect(onJoin).toHaveBeenCalledExactlyOnceWith('video-call')
    expect(onStart.mock.calls).toEqual([['audio'], ['video']])
    setStatus('loading')
    expect(root.querySelector('[data-group-call-id]')).toBeNull()
    expect(button('刷新活动群通话').disabled).toBe(true)
    setStatus('error')
    expect(root.querySelector('[role="status"]')?.textContent).toContain('请刷新重试')
    expect(button('刷新活动群通话').disabled).toBe(false)
  })

  it('does not move focus on status announcements and keeps leave and rejoin explicit', async () => {
    const root = mount(() => <input aria-label="消息草稿" />)
    const draft = root.querySelector('input')!
    draft.focus()
    const view = panel({ phase: 'idle' })
    view.setView({ phase: 'preparing', kind: 'audio' })
    expect(document.activeElement).toBe(draft)
    expect(document.querySelector('[role="status"]')?.textContent).toContain('等待设备权限')
    const leave = button('离开群通话')
    leave.focus()
    expect(leave.type).toBe('button')
    leave.click()
    expect(view.onLeave).toHaveBeenCalledOnce()
    view.setView({ phase: 'leaving', kind: 'audio' })
    await Promise.resolve()
    expect(document.activeElement).toBe(document.querySelector('[data-group-call-state="leaving"]'))
    expect(document.querySelector('[data-group-call-primary]')).toBeNull()
    view.setView({ phase: 'leaving', kind: 'audio', canRetryLeave: true })
    await Promise.resolve()
    expect(document.activeElement).toBe(button('重试退出群通话'))
    expect(view.onLeave).toHaveBeenCalledOnce()
    button('重试退出群通话').click()
    expect(view.onLeave).toHaveBeenCalledTimes(2)
    view.setView({ phase: 'interrupted', kind: 'audio', canRejoin: false })
    await Promise.resolve()
    expect(document.activeElement).toBe(button('关闭群通话提示'))
    expect(button('重新加入群通话').disabled).toBe(true)
    expect(view.onRejoin).not.toHaveBeenCalled()
    view.setView({ phase: 'interrupted', kind: 'audio', canRejoin: true })
    button('重新加入群通话').click()
    expect(view.onRejoin).toHaveBeenCalledOnce()
    button('关闭群通话提示').click()
    expect(view.onDismiss).toHaveBeenCalledOnce()
  })

  it('binds separate remote streams by participant and detaches all media when interrupted', () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    const view = panel({ phase: 'active', kind: 'video' })
    const local = fakeStream()
    const first = fakeStream()
    const second = fakeStream()
    view.setLocal(local.stream)
    view.setRemotes([{ participantId: 'alice', stream: first.stream }, { participantId: 'bob', stream: second.stream }])
    const preview = media('local')!
    const alice = media('remote', 'alice')!
    const bob = media('remote', 'bob')!
    expect(preview.muted).toBe(true)
    expect(preview.srcObject).toBe(local.stream)
    expect(alice.srcObject).toBe(first.stream)
    expect(bob.srcObject).toBe(second.stream)
    expect(alice.getAttribute('aria-label')).toContain('小林')
    expect(view.onToggleMute).not.toHaveBeenCalled()
    expect(local.audio.enabled).toBe(false)
    button('取消群通话麦克风静音').click()
    expect(view.onToggleMute).toHaveBeenCalledOnce()
    expect(button('将群通话麦克风静音')).toBeTruthy()
    button('关闭群通话摄像头').click()
    expect(view.onToggleCamera).toHaveBeenCalledOnce()
    expect(preview.hidden).toBe(true)
    const replacement = fakeStream()
    view.setRemotes([{ participantId: 'alice', stream: replacement.stream }])
    expect(media('remote', 'alice')).toBe(alice)
    expect(alice.srcObject).toBe(replacement.stream)
    expect(bob.srcObject).toBeNull()
    view.setView({ phase: 'interrupted', kind: 'video', canRejoin: true })
    expect(media('local')).toBeNull()
    expect(media('remote')).toBeNull()
    expect(preview.srcObject).toBeNull()
    expect(alice.srcObject).toBeNull()
    expect(local.audio.stop).not.toHaveBeenCalled()
    expect(local.video.stop).not.toHaveBeenCalled()
    expect(view.onRejoin).not.toHaveBeenCalled()
  })

  it('offers manual playback if a participant’s audio is blocked', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValueOnce(new DOMException('autoplay blocked', 'NotAllowedError')).mockResolvedValue(undefined)
    const view = panel({ phase: 'active', kind: 'audio' })
    view.setRemotes([{ participantId: 'alice', stream: fakeStream().stream }])
    await vi.waitFor(() => expect(document.querySelector('[aria-label="播放小林的通话音视频"]')).not.toBeNull())
    const playButton = button('播放音视频')
    playButton.focus(); playButton.click()
    await vi.waitFor(() => expect(document.querySelector('[aria-label="播放小林的通话音视频"]')).toBeNull())
    expect(play).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(media('remote', 'alice')?.closest('figure')?.querySelector('figcaption'))
  })
})
