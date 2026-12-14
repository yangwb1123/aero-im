import { createEffect, createSignal, onCleanup } from 'solid-js'
import { api, ApiError, type Message } from '../../api'
import { isUlid } from '../../core/api/validation'

const MAX_BATCH = 8
const MAX_BATCHES_PER_RUN = 8

export function validatedHistoryRows(value: unknown, roomId: string, ids: string[]): Map<string, Message> {
  const page = value as { room_id?: unknown; messages?: unknown[] } | null
  if (!page || page.room_id !== roomId || !Array.isArray(page.messages) || page.messages.length > ids.length) {
    throw new Error('历史复检响应或房间归属无效')
  }
  const rows = new Map<string, Message>()
  let previousIndex = -1
  for (const raw of page.messages) {
    const row = raw as Message | null
    const index = row ? ids.indexOf(row.id) : -1
    if (!row || index <= previousIndex || row.room_id !== roomId || !isUlid(row.sender_id)
      || !Array.isArray(row.blocks) || !Number.isSafeInteger(row.version) || row.version! < 1
      || typeof row.created_at !== 'string' || !Number.isFinite(Date.parse(row.created_at))
      || row.deleted_at != null || row.cache_unavailable || row.delivery_status
      || (row.recalled_at != null && (typeof row.recalled_at !== 'string' || !Number.isFinite(Date.parse(row.recalled_at))))) {
      throw new Error('历史复检消息或对应请求无效')
    }
    previousIndex = index
    rows.set(row.id, row)
  }
  return rows
}

interface Context {
  scope: () => string
  roomId: () => string
  messages: (roomId: string) => Message[]
  apply: (roomId: string, sent: Map<string, Message>, received: Map<string, Message>) => string[]
  onAccessLost: (roomId: string, reason: ApiError) => void
}
interface Plan { roomId: string; scope: string; pending: string[]; batchSize: number }

/** Revalidate only IDs already in this cache. Progress is local to the visible
 * room/cache generation and never reads or writes a delivery or read cursor. */
export function createHistoryRevalidation(context: Context) {
  const [running, setRunning] = createSignal(false)
  const [remaining, setRemaining] = createSignal(0)
  const [error, setError] = createSignal('')
  let plan: Plan | undefined
  let active: AbortController | undefined

  const clear = (): void => {
    plan = undefined
    active?.abort(); active = undefined
    setRunning(false); setRemaining(0); setError('')
  }
  createEffect(() => { context.scope(); clear() })
  onCleanup(clear)

  const resume = async (): Promise<void> => {
    const job = plan
    if (!job || active || !job.pending.length || job.scope !== context.scope()) return
    const request = new AbortController()
    active = request
    const current = (): boolean => active === request && plan === job && job.scope === context.scope()
    let processed = 0
    const retry: string[] = []
    setRunning(true); setError('')
    try {
      for (let count = 0; count < MAX_BATCHES_PER_RUN && processed < job.pending.length; count += 1) {
        if (!current()) return
        const ids = job.pending.slice(processed, processed + job.batchSize)
        const original = new Map(context.messages(job.roomId).filter((row) => ids.includes(row.id)).map((row) => [row.id, row]))
        const present = ids.filter((id) => original.has(id))
        if (present.length) {
          const value = await api.revalidateRoomMessages(job.roomId, present, request.signal)
          if (!current()) return
          retry.push(...context.apply(job.roomId, original, validatedHistoryRows(value, job.roomId, present)))
          if (!current()) return
        }
        processed += ids.length
        setRemaining(job.pending.length - processed + retry.length)
      }
    } catch (reason) {
      if (!current()) return
      if (reason instanceof ApiError && ([401, 403].includes(reason.status)
        || (reason.status === 404 && (reason.body as { code?: unknown } | null)?.code === 'not_found'))) {
        context.onAccessLost(job.roomId, reason)
      } else if (reason instanceof ApiError && reason.status === 413 && job.batchSize > 1) {
        job.batchSize = Math.floor(job.batchSize / 2)
        setError('复检响应过大。继续复检时会减少每批消息数量。')
      } else {
        setError(reason instanceof Error ? reason.message : '历史复检未完成，请重试。')
      }
    } finally {
      if (current()) {
        job.pending = [...job.pending.slice(processed), ...retry]
        active = undefined
        setRemaining(job.pending.length); setRunning(false)
      }
    }
  }

  const start = (roomId: string, head: Message[]): void => {
    if (roomId !== context.roomId()) return
    clear()
    const headIds = new Set(head.map((row) => row.id))
    const ids = context.messages(roomId).filter((row) => isUlid(row.id) && !row.deleted_at && !row.delivery_status
      && (row.cache_unavailable || !headIds.has(row.id))).map((row) => row.id).reverse()
    if (!ids.length) return
    plan = { scope: context.scope(), roomId, pending: ids, batchSize: MAX_BATCH }
    setRemaining(ids.length)
    void resume()
  }

  return { start, resume, running, remaining, error, clear }
}
