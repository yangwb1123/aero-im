import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import { request } from '../../core/api/http'
import { activeGroupCalls, groupDiscoveryHint } from './groupCallWire'
import type { ActiveGroupCall, GroupCallDiscoveryStatus } from './groupCallView'

interface DiscoveryContext {
  actor: Accessor<string>
  room: Accessor<string | undefined>
  accepted: Accessor<boolean>
  connection: () => number
  read?: (roomId: string, signal: AbortSignal) => Promise<unknown>
  onAccessLost: (roomId: string) => void
}

const readActiveCalls = (roomId: string, signal: AbortSignal): Promise<unknown> => request(
  'GET', `/api/rooms/${encodeURIComponent(roomId)}/calls/active`, { signal, maxResponseBytes: 16 * 1024 },
)

export function createActiveGroupCalls(context: DiscoveryContext) {
  const [calls, setCalls] = createSignal<ActiveGroupCall[]>([])
  const [status, setStatus] = createSignal<GroupCallDiscoveryStatus>('idle')
  const [confirmed, setConfirmed] = createSignal<{ room: string; actor: string; connection: number }>()
  let pending: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const clear = (): void => {
    clearTimeout(timer)
    timer = undefined
    pending?.abort()
    pending = undefined
    setCalls([])
    setStatus('idle')
    setConfirmed(undefined)
  }

  const refresh = async (): Promise<void> => {
    clearTimeout(timer)
    timer = undefined
    const room = context.room()
    if (!room || !context.accepted()) return
    const actor = context.actor()
    const connection = context.connection()
    pending?.abort()
    const abort = new AbortController()
    pending = abort
    setStatus('loading')
    const current = () => pending === abort && context.accepted() && context.actor() === actor
      && context.room() === room && context.connection() === connection
    try {
      const value = await (context.read ?? readActiveCalls)(room, abort.signal)
      if (!current()) return
      setCalls(activeGroupCalls(value, room))
      setConfirmed({ room, actor, connection })
      setStatus('ready')
    } catch (error) {
      if (!current()) return
      const failure = error as { status?: unknown } | null
      if (failure?.status === 401 || failure?.status === 403 || failure?.status === 404) {
        context.onAccessLost(room)
        return
      }
      setCalls([])
      setConfirmed(undefined)
      setStatus('error')
    } finally {
      if (pending === abort) pending = undefined
    }
  }

  const hint = (value: unknown): void => {
    const room = groupDiscoveryHint(value)
    if (!room || room !== context.room() || !context.accepted() || timer !== undefined) return
    timer = setTimeout(() => { void refresh() }, 150)
  }

  createEffect(() => {
    context.actor()
    context.room()
    context.accepted()
    clear()
    void refresh()
  })
  onCleanup(clear)

  const authorized = (): boolean => {
    const scope = confirmed()
    return Boolean(scope && context.accepted() && scope.actor === context.actor()
      && scope.room === context.room() && scope.connection === context.connection())
  }

  return { calls, status, authorized, refresh, hint, clear }
}
