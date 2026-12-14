import { createComputed, createSignal, on, onCleanup, type Accessor } from 'solid-js'
import { ApiError, request } from '../../core/api/http'
import type { Room } from '../../core/api/types'
import { isUlid } from '../../core/api/validation'

type Subscribe = (event: string, callback: (frame: { room_id?: string }) => void) => () => void
type TopicResponse = { workspace_id: string; room_id: string; topic: string | null }

export function createChannelTopic(
  room: Accessor<Room>, participant: Accessor<string>, subscribe: Subscribe,
): { topic: Accessor<string | null | undefined>; refresh: () => void } {
  const [latest, setLatest] = createSignal<string | null>()
  let refreshCurrent: (() => void) | undefined

  createComputed(on([() => room().id, () => room().workspace_id, () => room().kind, participant],
    ([id, workspace, kind]) => {
      setLatest(undefined)
      if (kind !== 'channel' || !isUlid(id) || !isUlid(workspace)) return
      const lifetime = new AbortController()
      let reading = false
      let queued = false
      const recheck = (): void => {
        if (lifetime.signal.aborted || document.hidden) return
        if (reading) { queued = true; return }
        reading = true
        void request<TopicResponse>('GET', `/api/rooms/${id}/channel-topic`, {
          signal: lifetime.signal, maxResponseBytes: 8192,
        }).then((value) => {
          if (lifetime.signal.aborted || value?.room_id !== id || value.workspace_id !== workspace) return
          if (value.topic === null || typeof value.topic === 'string') setLatest(value.topic)
        }).catch((reason: unknown) => {
          if (!lifetime.signal.aborted && reason instanceof ApiError && [401, 403].includes(reason.status)) setLatest(null)
        }).finally(() => {
          reading = false
          if (queued) { queued = false; recheck() }
        })
      }
      refreshCurrent = recheck
      const stopHint = subscribe('channel_topic_changed', (frame) => { if (frame.room_id === id) recheck() })
      const stopOpen = subscribe('open', recheck)
      document.addEventListener('visibilitychange', recheck)
      onCleanup(() => {
        refreshCurrent = undefined
        lifetime.abort()
        stopHint()
        stopOpen()
        document.removeEventListener('visibilitychange', recheck)
      })
      recheck()
    }))

  return {
    topic: () => latest() === undefined ? room().topic : latest(),
    refresh: () => refreshCurrent?.(),
  }
}
