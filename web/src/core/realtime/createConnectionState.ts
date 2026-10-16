import { createSignal, onCleanup } from 'solid-js'

export type ConnectionPhase = 'connecting' | 'connected' | 'reconnecting' | 'storage_blocked' | 'auth'
interface ConnectionContext {
  subscribe: (event: string, callback: (value?: unknown) => void) => () => void
  retryConnection: () => boolean
}

/** Read-only transport projection. Browser online/offline is a hint, never a send ACK.
 * No socket, timer, token rotation, or automatic retry policy is owned here. */
export function createConnectionState(context: ConnectionContext) {
  const [phase, setPhase] = createSignal<ConnectionPhase>('connecting')
  const [browserOffline, setBrowserOffline] = createSignal(typeof navigator !== 'undefined' && navigator.onLine === false)
  const [recoveries, setRecoveries] = createSignal(0)
  const [retryAvailable, setRetryAvailable] = createSignal(false)
  let connectedOnce = false
  let failedOnce = false
  let disposed = false
  const off = context.subscribe('status', (status) => {
    if (disposed || phase() === 'auth') return
    setRetryAvailable(status === 'down' || status === 'wait')
    if (status === 'up') {
      if (connectedOnce) setRecoveries((count) => count + 1)
      connectedOnce = true
      setPhase('connected')
    } else if (status === 'auth') setPhase('auth')
    else if (status === 'storage_blocked') setPhase('storage_blocked')
    else {
      if (status !== 'connecting') failedOnce = true
      setPhase(failedOnce || connectedOnce ? 'reconnecting' : 'connecting')
    }
  })
  const offAuth = context.subscribe('auth_expired', () => { if (!disposed) { setPhase('auth'); setRetryAvailable(false) } })
  const networkHint = (): void => { if (!disposed) setBrowserOffline(navigator.onLine === false) }
  if (typeof window !== 'undefined') {
    window.addEventListener('online', networkHint)
    window.addEventListener('offline', networkHint)
  }
  onCleanup(() => {
    disposed = true
    off(); offAuth()
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', networkHint)
      window.removeEventListener('offline', networkHint)
    }
  })
  const canRetry = (): boolean => !disposed && retryAvailable() && !browserOffline() && phase() !== 'auth'
  return {
    phase, browserOffline, recoveries, canRetry,
    retry: (): boolean => canRetry() && context.retryConnection(),
  }
}
export type ConnectionState = ReturnType<typeof createConnectionState>
