// @vitest-environment jsdom
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublicStream } from '../src/features/live/publicStreams'
import { PublicLivePanel } from '../src/features/live/PublicLivePanel'

const catalogue = vi.hoisted(() => vi.fn<(signal: AbortSignal) => Promise<readonly PublicStream[]>>())
const mediaLifecycle = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }))
const chatStatus = vi.hoisted(() => ({ initial: 'live' as 'live' | undefined,
  report: undefined as ((status: 'idle' | 'live' | 'ended') => void) | undefined }))
vi.mock('../src/features/live/publicStreams', () => ({ readPublicStreams: catalogue }))
vi.mock('../src/features/live/PublicLiveChat', async () => {
  const { createEffect, onCleanup } = await import('solid-js')
  return { PublicLiveChat: (props: { onStatus: NonNullable<typeof chatStatus.report> }) => {
    chatStatus.report = props.onStatus
    createEffect(() => { if (chatStatus.initial) props.onStatus(chatStatus.initial) })
    onCleanup(() => { chatStatus.report = undefined })
    return <div>直播聊天</div>
  } }
})
vi.mock('../src/features/live/LiveMedia', async () => {
  const { onCleanup } = await import('solid-js')
  return { LiveMedia: (props: { stream: PublicStream }) => {
    const id = props.stream.id
    mediaLifecycle.start(id)
    onCleanup(() => mediaLifecycle.stop(id))
    return <video data-viewed-stream={id} />
  } }
})

const actor = '01ARZ3NDEKTSV4RRFFQ69G5FAA'
const anotherActor = '01ARZ3NDEKTSV4RRFFQ69G5FAB'
const stream: PublicStream = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAC', owner_id: actor, title: '周五直播',
  status: 'live', protocol: 'rtmp', started_at: '2026-12-09T10:00:00Z', hls_path: null }
const anotherStream: PublicStream = { ...stream, id: '01ARZ3NDEKTSV4RRFFQ69G5FAD', owner_id: anotherActor,
  title: '周末直播', protocol: 'whip', started_at: null }

let cleanup: (() => void) | undefined

function mount() {
  const target = document.createElement('div')
  document.body.append(target)
  const [account, setAccount] = createSignal(actor)
  const dispose = render(() => <PublicLivePanel participantId={account()} />, target)
  cleanup = () => { dispose(); target.remove() }
  return { setAccount }
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  const target = [...scope.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label)
  if (!target) throw new Error(`Missing button ${label}`)
  return target
}

const row = (id: string) => document.querySelector<HTMLElement>(`[data-public-stream-id="${id}"]`)
const viewed = () => document.querySelector('video[data-viewed-stream]')

beforeEach(() => {
  catalogue.mockReset()
  mediaLifecycle.start.mockReset()
  mediaLifecycle.stop.mockReset()
  chatStatus.initial = 'live'
})
afterEach(() => { cleanup?.(); cleanup = undefined })

describe('current public live catalogue and viewer', () => {
  it('opens on demand and mounts only the selected public stream, releasing it and restoring focus on return', async () => {
    catalogue.mockResolvedValue([stream, anotherStream])
    mount()
    expect(catalogue).not.toHaveBeenCalled()
    const trigger = button('观看直播')
    trigger.focus(); trigger.click()
    await vi.waitFor(() => expect(row(stream.id)).not.toBeNull())
    expect(mediaLifecycle.start).not.toHaveBeenCalled()
    button('观看', row(anotherStream.id)!).click()
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe(anotherStream.title))
    expect(viewed()?.getAttribute('data-viewed-stream')).toBe(anotherStream.id)
    expect(row(stream.id)).toBeNull()
    button('返回直播列表').click()
    expect(mediaLifecycle.stop).toHaveBeenCalledExactlyOnceWith(anotherStream.id)
    expect(viewed()).toBeNull()
    await vi.waitFor(() => expect(document.activeElement).toBe(button('观看', row(anotherStream.id)!)))
    button('观看', row(stream.id)!).click()
    expect(viewed()?.getAttribute('data-viewed-stream')).toBe(stream.id)
    button('关闭直播面板').click()
    expect(mediaLifecycle.stop.mock.calls).toEqual([[anotherStream.id], [stream.id]])
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it.each(['close', 'account'])('aborts the old catalogue on %s and ignores its late result', async (event) => {
    let reply!: (streams: readonly PublicStream[]) => void
    catalogue.mockImplementationOnce(() => new Promise((resolve) => { reply = resolve }))
      .mockResolvedValueOnce([anotherStream])
    const panel = mount()
    button('观看直播').click()
    const pending = catalogue.mock.calls[0][0]
    if (event === 'close') button('关闭直播面板').click()
    else panel.setAccount(anotherActor)
    expect(pending.aborted).toBe(true)
    button('观看直播').click()
    await vi.waitFor(() => expect(row(anotherStream.id)).not.toBeNull())
    reply([stream])
    await Promise.resolve()
    expect(row(stream.id)).toBeNull()
    expect(mediaLifecycle.start).not.toHaveBeenCalled()
  })

  it('keeps the refresh control available when a catalogue read fails and releases the player on account change', async () => {
    catalogue.mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValueOnce([stream])
    const panel = mount()
    button('观看直播').click()
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('无法读取直播列表'))
    button('刷新直播列表').click()
    await vi.waitFor(() => expect(row(stream.id)).not.toBeNull())
    button('观看', row(stream.id)!).click()
    panel.setAccount(anotherActor)
    expect(mediaLifecycle.stop).toHaveBeenCalledExactlyOnceWith(stream.id)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('starts from the authorized catalogue, releases the player on end, and keeps chat visible', async () => {
    chatStatus.initial = undefined
    catalogue.mockResolvedValue([stream])
    mount()
    button('观看直播').click()
    await vi.waitFor(() => expect(row(stream.id)).not.toBeNull())
    button('观看', row(stream.id)!).click()
    expect(viewed()?.getAttribute('data-viewed-stream')).toBe(stream.id)
    chatStatus.report?.('ended')
    expect(mediaLifecycle.stop).toHaveBeenCalledExactlyOnceWith(stream.id)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('直播聊天')
    chatStatus.report?.('live')
    expect(mediaLifecycle.start).toHaveBeenCalledExactlyOnceWith(stream.id)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('返回列表后重新选择观看')
  })
})
