import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import {
  checkedViewerCount, decodeLiveWatch, LIVE_VIEW_CAPABILITY, LIVE_WATCH_EVENTS, liveViewStreamId, readViewerCount,
  type LiveWatchCommand, type LiveWatchEvent,
} from './publicLivePresence'

const READY_MS = 8000
const SAMPLE_MS = 12000
const SAMPLE_TIMEOUT_MS = 5000

export interface WatchSocket {
  readonly connectionId: number
  on: (event: string, callback: (value?: unknown) => void) => () => void
  send: (frame: LiveWatchCommand) => boolean
  isAcceptedReady: () => boolean
  supports: (name: string) => boolean
}

interface PresenceContext {
  actor: Accessor<string>
  stream: Accessor<string | undefined>
  socket?: WatchSocket
  read?: typeof readViewerCount
  requestId?: () => string
}

type SocketOwner = Readonly<{ actor: string; connection: number }>
type Pending = { socket: SocketOwner; stream: string; selection: number; request: string }
type Active = Pending & { watch: string }
type PresenceView = { phase: 'hidden' | 'checking' | 'unavailable' } | { phase: 'count'; viewers: number }

export function createPublicLivePresence(context: PresenceContext) {
  const [view, setView] = createSignal<PresenceView>({ phase: 'hidden' })
  const { socket } = context
  if (!socket) return view

  const requestId = context.requestId ?? (() => crypto.randomUUID())
  let accepted: SocketOwner | undefined
  let desired: string | undefined
  let selection = 0
  let suppressed = -1
  let pending: Pending | undefined
  let active: Active | undefined
  let readyTimer: ReturnType<typeof setTimeout> | undefined
  let sampleTimer: ReturnType<typeof setTimeout> | undefined
  let reading: AbortController | undefined

  const current = (owner: SocketOwner) => accepted === owner && owner.actor === context.actor()
    && owner.connection === socket.connectionId && socket.isAcceptedReady() && socket.supports(LIVE_VIEW_CAPABILITY)
  const selected = (owner: Pending) => current(owner.socket) && desired === owner.stream && selection === owner.selection

  const stopSampling = () => {
    clearTimeout(sampleTimer)
    sampleTimer = undefined
    reading?.abort()
    reading = undefined
  }

  const release = (watch: Active) => {
    if (!current(watch.socket)) return
    socket.send({ type: 'unwatch_public_live', stream_id: watch.stream, watch_id: watch.watch, request_id: requestId() })
  }

  const resetConnection = () => {
    accepted = undefined
    clearTimeout(readyTimer)
    pending = undefined
    active = undefined
    suppressed = -1
    stopSampling()
    setView({ phase: 'hidden' })
  }

  const sample = async (watch: Active): Promise<void> => {
    if (active !== watch || !selected(watch)) return
    const abort = new AbortController()
    reading = abort
    const timeout = setTimeout(() => abort.abort(), SAMPLE_TIMEOUT_MS)
    try {
      const count = checkedViewerCount(await (context.read ?? readViewerCount)(watch.stream, abort.signal), watch.stream)
      if (reading !== abort || active !== watch || !selected(watch)) return
      if (count.status !== 'live') {
        active = undefined
        suppressed = selection
        release(watch)
        setView({ phase: 'hidden' })
        return
      }
      setView(count.viewers === null ? { phase: 'unavailable' } : { phase: 'count', viewers: count.viewers })
    } catch {
      if (reading === abort && active === watch && selected(watch)) setView({ phase: 'unavailable' })
    } finally {
      clearTimeout(timeout)
      if (reading === abort) reading = undefined
      if (active === watch && selected(watch)) sampleTimer = setTimeout(() => { void sample(watch) }, SAMPLE_MS)
    }
  }

  const synchronize = () => {
    if (active && !selected(active)) {
      const old = active
      active = undefined
      stopSampling()
      release(old)
    }
    if (!desired || !accepted || !current(accepted)) {
      setView({ phase: 'hidden' })
      return
    }
    if (active) return
    if (suppressed === selection || pending) {
      if (!pending || !selected(pending)) setView({ phase: 'unavailable' })
      return
    }

    const owner = accepted
    const stream = desired
    let id: string
    try { id = requestId() } catch { setView({ phase: 'unavailable' }); return }
    const attempt = { socket: owner, stream, selection, request: id }
    pending = attempt
    setView({ phase: 'checking' })
    const sent = socket.send({ type: 'watch_public_live', request_id: id, stream_id: stream })
    if (!sent && pending === attempt) {
      pending = undefined
      suppressed = selection
      setView({ phase: 'unavailable' })
    } else if (pending === attempt) {
      // Retain this one correlated request so an acknowledgement received
      // after closing the panel can still release its exact watch.
      readyTimer = setTimeout(() => {
        if (pending === attempt && selected(attempt)) setView({ phase: 'unavailable' })
      }, READY_MS)
    }
  }

  const receive = (frame: LiveWatchEvent): void => {
    if (frame.type === 'public_live_watch_ended') {
      if (active && selected(active) && active.stream === frame.stream_id && active.watch === frame.watch_id) {
        active = undefined
        suppressed = selection
        stopSampling()
        setView({ phase: frame.reason === 'ended' ? 'hidden' : 'unavailable' })
      }
      return
    }
    const attempt = pending
    if (!attempt || !current(attempt.socket) || frame.request_id !== attempt.request || frame.stream_id !== attempt.stream) return
    if (frame.type !== 'public_live_ready' && !(frame.type === 'public_live_view_error' && frame.phase === 'watch')) return
    pending = undefined
    clearTimeout(readyTimer)
    if (frame.type === 'public_live_ready') {
      const watch = { ...attempt, watch: frame.watch_id }
      if (selected(attempt)) {
        active = watch
        void sample(watch)
      } else release(watch)
    } else if (selected(attempt)) {
      suppressed = selection
      setView({ phase: 'unavailable' })
    }
    synchronize()
  }

  const acceptedReady = () => {
    if (!socket.isAcceptedReady() || !socket.supports(LIVE_VIEW_CAPABILITY)) return
    if (accepted?.connection === socket.connectionId) return
    resetConnection()
    accepted = { actor: context.actor(), connection: socket.connectionId }
    synchronize()
  }

  const listeners = LIVE_WATCH_EVENTS.map((event) => socket.on(`msg:${event}`, (value) => {
    const frame = decodeLiveWatch(value)
    if (frame?.type === event) receive(frame)
  }))
  listeners.push(socket.on('accepted_ready', acceptedReady), socket.on('auth_expired', resetConnection),
    socket.on('status', (value) => { if (value !== 'up') resetConnection() }),
    socket.on('cache_state', (value) => {
      if (value === 'initializing' || value === 'lost' || value === 'storage_blocked') resetConnection()
    }))
  createEffect(() => {
    const stream = context.stream()
    desired = liveViewStreamId(stream) ? stream : undefined
    selection += 1
    synchronize()
  })
  onCleanup(() => {
    if (active) release(active)
    resetConnection()
    for (const unsubscribe of listeners) unsubscribe()
  })
  return view
}
