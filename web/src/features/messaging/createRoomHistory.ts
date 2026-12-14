import { createSignal, onCleanup, type Accessor } from 'solid-js'
import { api, type Message } from '../../api'

export function messagePage(value: unknown, roomId: string): Message[] {
  if (!Array.isArray(value) || value.length > 100 || !value.every((item) => item
    && typeof item === 'object' && typeof item.id === 'string' && item.id
    && item.room_id === roomId && typeof item.sender_id === 'string'
    && (item.blocks === undefined || Array.isArray(item.blocks)))) throw new Error('消息分页响应或房间归属无效')
  return value as Message[]
}
function oldestId(rows: Message[]): string | undefined {
  return rows.reduce<string | undefined>((oldest, message) => oldest === undefined || message.id < oldest ? message.id : oldest, undefined)
}
interface HistoryContext {
  currentRoomId: Accessor<string>
  scope: () => string
  joinRoom: (roomId: string) => void
  ingest: (roomId: string, messages: Message[]) => void
  onError: (roomId: string, reason: unknown) => void
  beforePrepend: () => () => void
  afterRefresh: (roomId: string, messages: Message[]) => void
}

/** Backward keysets are derived from server pages, never optimistic local IDs. */
export function createRoomHistory(context: HistoryContext) {
  const [loadingMessages, setLoadingMessages] = createSignal(false)
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  const [refreshingMessages, setRefreshingMessages] = createSignal(false)
  const [canLoadOlder, setCanLoadOlder] = createSignal(false)
  const [olderError, setOlderError] = createSignal('')
  const [historyError, setHistoryError] = createSignal('')
  let cursor: string | undefined
  let generation = 0
  let queuedRefresh: string | undefined
  let disposed = false
  onCleanup(() => { disposed = true; generation += 1 })

  const reset = (): void => {
    generation += 1
    queuedRefresh = undefined
    cursor = undefined
    setLoadingMessages(false)
    setLoadingOlder(false)
    setRefreshingMessages(false)
    setCanLoadOlder(false)
    setOlderError('')
    setHistoryError('')
  }
  const loadMessages = async (roomId: string, refresh = false): Promise<void> => {
    const attempt = ++generation
    const scope = context.scope()
    const current = () => !disposed && attempt === generation && roomId === context.currentRoomId()
    setLoadingMessages(!refresh)
    setRefreshingMessages(refresh)
    setLoadingOlder(false)
    if (!refresh) setCanLoadOlder(false)
    setOlderError('')
    setHistoryError('')
    context.joinRoom(roomId)
    try {
      const rows = messagePage(await api.listMessages(roomId), roomId)
      if (!current() || (refresh && scope !== context.scope())) return
      // A head refresh must not move an already paged backward cursor forward.
      if (!refresh || !cursor) {
        cursor = oldestId(rows)
        setCanLoadOlder(rows.length === 100 && Boolean(cursor))
      }
      const restore = refresh ? context.beforePrepend() : undefined
      context.ingest(roomId, rows)
      restore?.()
      if (refresh) context.afterRefresh(roomId, rows)
    } catch (reason) {
      if (current() && (!refresh || scope === context.scope())) {
        setHistoryError(reason instanceof Error ? reason.message : '本次消息读取未完成，请检查连接后刷新。')
        context.onError(roomId, reason)
      }
    } finally {
      if (current()) {
        setLoadingMessages(false); setRefreshingMessages(false)
        runQueuedRefresh()
      }
    }
  }
  const refreshMessages = async (coalesce = false): Promise<void> => {
    const roomId = context.currentRoomId()
    if (disposed || !roomId) return
    if (loadingMessages() || loadingOlder() || refreshingMessages()) {
      if (coalesce) queuedRefresh = context.scope()
      return
    }
    queuedRefresh = undefined
    await loadMessages(roomId, true)
  }
  const runQueuedRefresh = (): void => {
    if (queuedRefresh === context.scope()) void refreshMessages()
    else queuedRefresh = undefined
  }
  const loadOlder = async (): Promise<void> => {
    const roomId = context.currentRoomId()
    const before = cursor
    if (!roomId || !before || !canLoadOlder() || loadingMessages() || loadingOlder() || refreshingMessages()) return
    const attempt = generation
    const scope = context.scope()
    setLoadingOlder(true)
    setOlderError('')
    try {
      const rows = messagePage(await api.listMessages(roomId, before), roomId)
      if (disposed || attempt !== generation || roomId !== context.currentRoomId() || scope !== context.scope()) return
      if (rows.some((message) => message.id >= before)) throw new Error('历史游标未前进，请重新加载房间')
      const restore = context.beforePrepend()
      context.ingest(roomId, rows)
      cursor = oldestId(rows) ?? cursor
      setCanLoadOlder(rows.length === 100)
      restore()
    } catch (reason) {
      if (!disposed && attempt === generation && roomId === context.currentRoomId() && scope === context.scope()) {
        setOlderError(reason instanceof Error ? reason.message : '更早消息加载失败，请重试。')
        const status = Number((reason as { status?: unknown } | null)?.status)
        if (status === 401 || status === 403 || status === 404) context.onError(roomId, reason)
      }
    } finally {
      if (!disposed && attempt === generation && roomId === context.currentRoomId()) {
        setLoadingOlder(false)
        runQueuedRefresh()
      }
    }
  }
  return { loadingMessages, loadingOlder, refreshingMessages, canLoadOlder, olderError, historyError, reset, loadMessages, loadOlder, refreshMessages }
}
