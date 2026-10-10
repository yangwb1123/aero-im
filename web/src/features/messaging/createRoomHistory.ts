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
  joinRoom: (roomId: string) => void
  ingest: (roomId: string, messages: Message[]) => void
  onError: (roomId: string, reason: unknown) => void
  beforePrepend: () => () => void
}

/** Backward keysets are derived from server pages, never optimistic local IDs. */
export function createRoomHistory(context: HistoryContext) {
  const [loadingMessages, setLoadingMessages] = createSignal(false)
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  const [canLoadOlder, setCanLoadOlder] = createSignal(false)
  const [olderError, setOlderError] = createSignal('')
  let cursor: string | undefined
  let generation = 0
  let disposed = false
  onCleanup(() => { disposed = true; generation += 1 })

  const reset = (): void => {
    generation += 1
    cursor = undefined
    setLoadingMessages(false)
    setLoadingOlder(false)
    setCanLoadOlder(false)
    setOlderError('')
  }
  const loadMessages = async (roomId: string): Promise<void> => {
    const attempt = ++generation
    setLoadingMessages(true)
    setLoadingOlder(false)
    setCanLoadOlder(false)
    setOlderError('')
    context.joinRoom(roomId)
    try {
      const rows = messagePage(await api.listMessages(roomId), roomId)
      if (disposed || attempt !== generation || roomId !== context.currentRoomId()) return
      cursor = oldestId(rows)
      setCanLoadOlder(rows.length === 100 && Boolean(cursor))
      context.ingest(roomId, rows)
    } catch (reason) {
      if (!disposed && attempt === generation && roomId === context.currentRoomId()) context.onError(roomId, reason)
    } finally {
      if (!disposed && attempt === generation && roomId === context.currentRoomId()) setLoadingMessages(false)
    }
  }
  const loadOlder = async (): Promise<void> => {
    const roomId = context.currentRoomId()
    const before = cursor
    if (!roomId || !before || !canLoadOlder() || loadingMessages() || loadingOlder()) return
    const attempt = generation
    setLoadingOlder(true)
    setOlderError('')
    try {
      const rows = messagePage(await api.listMessages(roomId, before), roomId)
      if (disposed || attempt !== generation || roomId !== context.currentRoomId()) return
      if (rows.some((message) => message.id >= before)) throw new Error('历史游标未前进，请重新加载房间')
      const restore = context.beforePrepend()
      context.ingest(roomId, rows)
      cursor = oldestId(rows) ?? cursor
      setCanLoadOlder(rows.length === 100)
      restore()
    } catch (reason) {
      if (!disposed && attempt === generation && roomId === context.currentRoomId()) {
        setOlderError(reason instanceof Error ? reason.message : '更早消息加载失败，请重试。')
        const status = Number((reason as { status?: unknown } | null)?.status)
        if (status === 401 || status === 403 || status === 404) context.onError(roomId, reason)
      }
    } finally {
      if (!disposed && attempt === generation && roomId === context.currentRoomId()) setLoadingOlder(false)
    }
  }
  return { loadingMessages, loadingOlder, canLoadOlder, olderError, reset, loadMessages, loadOlder }
}
