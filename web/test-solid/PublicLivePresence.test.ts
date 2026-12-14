import { createRoot, createSignal } from 'solid-js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPublicLivePresence, type WatchSocket } from '../src/features/live/createPublicLivePresence'
import { checkedViewerCount, type LiveWatchCommand } from '../src/features/live/publicLivePresence'

const A = '01ARZ3NDEKTSV4RRFFQ69G5FAC'
const B = '01ARZ3NDEKTSV4RRFFQ69G5FAD'
const W1 = '0b1a0000-0000-4000-8000-000000000001'
const W2 = '0b1a0000-0000-4000-8000-000000000002'

function setup(read = vi.fn<typeof import('../src/features/live/publicLivePresence').readViewerCount>(), supported = true) {
  const sent: LiveWatchCommand[] = []
  const handlers = new Map<string, (value?: unknown) => void>()
  const socket: WatchSocket = {
    connectionId: 0,
    on: (type, callback) => { handlers.set(type, callback); return () => { handlers.delete(type) } },
    send: (frame) => { sent.push(frame); return true },
    isAcceptedReady: () => socket.connectionId > 0,
    supports: () => supported,
  }
  let nextConnection = 0
  let nextId = 0
  const key = () => `9a100000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`
  const emit = (type: string, value?: unknown) => handlers.get(type)?.(value)
  let cleanup!: () => void
  const root = createRoot((dispose) => {
    cleanup = dispose
    const [stream, select] = createSignal<string>()
    const [actor, setActor] = createSignal(A)
    const view = createPublicLivePresence({ actor, stream, socket, read, requestId: key })
    return { select, setActor, view }
  })
  dispose = cleanup
  return { ...root, sent, read, emit,
    reconnect: () => { Object.assign(socket, { connectionId: ++nextConnection }); emit('accepted_ready') },
    down: () => { Object.assign(socket, { connectionId: 0 }); emit('status', 'down') },
    ready: (request: LiveWatchCommand, watch: string) => emit('msg:public_live_ready', {
      type: 'public_live_ready', request_id: request.request_id, stream_id: request.stream_id, watch_id: watch, status: 'live',
    }),
  }
}

let dispose: (() => void) | undefined
afterEach(() => { dispose?.(); dispose = undefined; vi.useRealTimers() })

describe('selected public live viewer registration', () => {
  it('cleans a late confirmed watch after close before requesting the next stream', () => {
    const p = setup()
    p.select(A)
    expect(p.sent).toEqual([])
    p.reconnect()
    const original = p.sent[0]
    p.select(undefined)
    p.select(B)
    expect(p.sent).toEqual([original])
    p.ready(original, W1)
    expect(p.sent[1]).toMatchObject({ type: 'unwatch_public_live', stream_id: A, watch_id: W1 })
    expect(p.sent[2]).toMatchObject({ type: 'watch_public_live', stream_id: B })
    expect(p.read).not.toHaveBeenCalled()
  })

  it('does not let a stale lookup or prior watch end affect the current connection', async () => {
    let late!: (value: unknown) => void
    const p = setup(vi.fn().mockImplementationOnce(() => new Promise((resolve) => { late = resolve }))
      .mockResolvedValueOnce({ stream_id: A, status: 'live', viewers: 3 }))
    p.select(A); p.reconnect(); p.ready(p.sent[0], W1)
    const previous = p.read.mock.calls[0][1]
    p.down()
    expect(previous.aborted).toBe(true)
    p.reconnect(); p.ready(p.sent[1], W2)
    await vi.waitFor(() => expect(p.view()).toEqual({ phase: 'count', viewers: 3 }))
    late({ stream_id: A, status: 'live', viewers: 75 })
    p.emit('msg:public_live_watch_ended', { type: 'public_live_watch_ended', stream_id: A, watch_id: W1, reason: 'ended' })
    expect(p.view()).toEqual({ phase: 'count', viewers: 3 })
    p.select(undefined)
    expect(p.sent.at(-1)).toMatchObject({ type: 'unwatch_public_live', stream_id: A, watch_id: W2 })
    expect(p.view()).toEqual({ phase: 'hidden' })
  })

  it('keeps sampling a live watch whose count is unknown and never substitutes zero', async () => {
    vi.useFakeTimers()
    const p = setup(vi.fn().mockResolvedValueOnce({ stream_id: A, status: 'live', viewers: null })
      .mockResolvedValueOnce({ stream_id: A, status: 'live', viewers: 2 }))
    p.select(A); p.reconnect(); p.ready(p.sent[0], W1)
    await vi.advanceTimersByTimeAsync(0)
    expect(p.view()).toEqual({ phase: 'unavailable' })
    await vi.advanceTimersByTimeAsync(12000)
    expect(p.view()).toEqual({ phase: 'count', viewers: 2 })
    p.emit('msg:public_live_watch_ended', { type: 'public_live_watch_ended', stream_id: A, watch_id: W1, reason: 'ended' })
    await vi.advanceTimersByTimeAsync(12000)
    expect(p.view()).toEqual({ phase: 'hidden' })
    expect(p.read).toHaveBeenCalledTimes(2)
  })

  it('requires the capability and ignores a count outside the watch scope', () => {
    const p = setup(undefined, false)
    p.select(A); p.reconnect()
    expect(p.sent).toEqual([])
    expect(() => checkedViewerCount({ stream_id: B, status: 'live', viewers: 1 }, A)).toThrow()
    expect(() => checkedViewerCount({ stream_id: A, status: 'live', viewers: -1 }, A)).toThrow()
  })
})
