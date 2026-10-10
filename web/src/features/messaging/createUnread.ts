import { createEffect, createSignal, onCleanup, onMount, type Accessor } from 'solid-js'
import { api, type Message } from '../../api'

interface UnreadContext {
  participantId: string
  currentRoomId: Accessor<string>
  messages: Accessor<Message[]>
  subscribe: (event: string, callback: () => void) => () => void
}

/** Business read receipts remain distinct from delivery ACKs and device cursors. */
export function createUnread(context: UnreadContext) {
  const [counts, setCounts] = createSignal<ReadonlyMap<string, number>>(new Map())
  const [reading, setReading] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  const [error, setError] = createSignal('')
  let disposed = false
  let generation = 0
  let debounce: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let loading = false
  const unsubscribe: Array<() => void> = []
  createEffect(() => { void context.currentRoomId(); setNotice('') })

  const refresh = async (): Promise<void> => {
    if (disposed || loading) return
    loading = true
    const attempt = ++generation
    try {
      const result = await api.unreadSummary()
      if (disposed || attempt !== generation) return
      if (!result || !Array.isArray(result.rooms) || !result.rooms.every((row) => row
        && typeof row.room_id === 'string' && Number.isSafeInteger(row.unread_count) && row.unread_count >= 0)) {
        throw new Error('未读响应无效')
      }
      setCounts(new Map(result.rooms.map((row) => [row.room_id, row.unread_count])))
      setError('')
    } catch {
      if (!disposed && attempt === generation) setError('未读计数暂不可用，已有消息不受影响。')
    } finally { if (!disposed && attempt === generation) loading = false }
  }
  const schedule = (): void => {
    if (disposed || debounce !== undefined || document.visibilityState === 'hidden') return
    debounce = setTimeout(() => { debounce = undefined; void refresh() }, 500)
  }
  const latestServerMessage = (): Message | undefined => context.messages().filter((message) => !message.delivery_status
    && message.room_id === context.currentRoomId() && !message.deleted_at && !message.recalled_at)
    .reduce<Message | undefined>((latest, message) => !latest || message.id > latest.id ? message : latest, undefined)
  const markRead = async (): Promise<void> => {
    const message = latestServerMessage()
    const roomId = context.currentRoomId()
    if (!message || reading() || disposed) return
    setReading(true)
    setNotice('')
    try {
      const result = await api.markRead(roomId, message.id)
      if (disposed || context.currentRoomId() !== roomId) return
      if (!result || result.room_id !== roomId || result.participant_id !== context.participantId
        || typeof result.last_read_message_id !== 'string' || result.last_read_message_id < message.id) {
        throw new Error('已读回执响应无效')
      }
      setNotice('已读标记已更新至当前已加载的最新消息。')
      await refresh()
    } catch (reason) {
      if (!disposed && roomId === context.currentRoomId()) setNotice(reason instanceof Error ? reason.message : '更新已读失败，请重试')
    } finally { if (!disposed) setReading(false) }
  }
  const visibility = (): void => { if (document.visibilityState !== 'hidden') void refresh() }
  onMount(() => {
    void refresh()
    for (const event of ['message', 'read', 'deleted', 'recalled', 'open']) unsubscribe.push(context.subscribe(event, schedule))
    document.addEventListener('visibilitychange', visibility)
    timer = setInterval(() => { if (document.visibilityState !== 'hidden') void refresh() }, 30000)
  })
  onCleanup(() => {
    disposed = true
    generation += 1
    if (debounce !== undefined) clearTimeout(debounce)
    if (timer !== undefined) clearInterval(timer)
    for (const off of unsubscribe) off()
    document.removeEventListener('visibilitychange', visibility)
  })
  return { counts, reading, notice, error, refresh, markRead, latestServerMessage }
}
