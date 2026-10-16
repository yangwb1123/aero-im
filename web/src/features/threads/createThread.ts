import { createEffect, createMemo, createSignal, onCleanup, onMount, untrack, type Accessor } from 'solid-js'
import { api, ApiError, type Message } from '../../api'
import { isCount, isUlid } from '../../core/api/validation'
import type { ThreadLevel, ThreadSummary } from './api'
import { validLevel, validThreadMessage, validThreadPage } from './contracts'

interface Context {
  roomId: Accessor<string>; selectedId: Accessor<string>; messages: Accessor<Message[]>
  ingest: (room: string, messages: Message[]) => void
  onAccessLost: (status: number) => void
  subscribe: (event: string, callback: (frame?: { room_id?: string; message?: Message }) => void) => () => void
}
type Mutation = Readonly<{ kind: 'follow'; following: boolean } | { kind: 'level'; level: ThreadLevel } | { kind: 'mute'; muted: boolean } | { kind: 'read' }>
export function createThread(context: Context) {
  const [rootId, setRootId] = createSignal('')
  const [rootSnapshot, setRootSnapshot] = createSignal<Message | null>(null)
  const [snapshots, setSnapshots] = createSignal<Message[]>([])
  const [summary, setSummary] = createSignal<ThreadSummary | null>(null)
  const [following, setFollowing] = createSignal(false)
  const [muted, setMuted] = createSignal(false)
  const [level, setLevel] = createSignal<ThreadLevel>('all')
  const [unread, setUnread] = createSignal(0)
  const [loading, setLoading] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [retry, setRetry] = createSignal<Mutation | null>(null)
  const [after, setAfter] = createSignal<string | undefined>()
  const [hasNext, setHasNext] = createSignal(false)
  const [pageNumber, setPageNumber] = createSignal(1)
  let generation = 0; let loadGeneration = 0; let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  const off: Array<() => void> = []
  const active = (attempt: number, room: string): boolean => !disposed && generation === attempt && context.roomId() === room && !!context.selectedId()
  const root = createMemo(() => context.messages().find((m) => m.id === rootId()) ?? rootSnapshot())
  const replies = createMemo(() => snapshots().map((snapshot) => context.messages().find((m) => m.id === snapshot.id) ?? snapshot))
  const pending = createMemo(() => context.messages().filter((m) => !!m.delivery_status && m.reply_to === rootId()))
  const live = createMemo(() => !!root() && !root()!.deleted_at && !root()!.recalled_at)
  const failure = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : '线程操作失败')
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
      setRootSnapshot(null); setRootId(''); setSnapshots([]); setSummary(null); setRetry(null)
      setFollowing(false); setMuted(false); setLevel('all'); setUnread(0)
      if (reason.status !== 404) context.onAccessLost(reason.status)
    }
  }
  const load = async (cursor?: string, resolving = false, quiet = false): Promise<void> => {
    const room = context.roomId(); const attempt = generation; const revision = ++loadGeneration
    setLoading(true); if (!quiet) setError('')
    try {
      let id = rootId()
      if (resolving) {
        id = context.selectedId()
        const visited = new Set<string>()
        for (let depth = 0; depth < 16; depth += 1) {
          if (!isUlid(id) || visited.has(id)) throw new Error('线程引用链无效')
          visited.add(id)
          const message = await api.getMessage(id)
          if (!active(attempt, room) || revision !== loadGeneration) return
          if (!validThreadMessage(message, room) || message.id !== id || message.deleted_at || message.recalled_at) throw new Error('线程消息无效或状态已变化')
          context.ingest(room, [message])
          if (!message.reply_to) { setRootId(id); setRootSnapshot(message); break }
          id = message.reply_to
          if (depth === 15) throw new Error('线程引用链超过 16 层，请从原始消息打开')
        }
      }
      if (!id) return
      const [message, page, follow, prefs, count, mute] = await Promise.all([
        api.getMessage(id), api.threadPage(id, cursor), api.threadFollowing(id), api.threadLevel(id), api.threadUnread(id), api.threadMuted(id),
      ])
      if (!active(attempt, room) || revision !== loadGeneration) return
      if (!validThreadMessage(message, room) || message.id !== id || message.reply_to || message.deleted_at || message.recalled_at
        || !validThreadPage(page, room, id, cursor) || typeof follow?.following !== 'boolean' || !validLevel(prefs?.level) || !isCount(count?.unread) || mute?.root_message_id !== id || typeof mute.muted !== 'boolean') {
        setRootSnapshot(null); setRootId(''); setSnapshots([]); setSummary(null)
        throw new Error('线程响应或归属无效')
      }
      context.ingest(room, [message, ...page.replies])
      setRootSnapshot(message); setSnapshots(page.replies); setSummary(page.summary)
      setFollowing(follow.following); setMuted(mute.muted); setLevel(prefs.level); setUnread(count.unread)
      if (cursor !== after()) setPageNumber(cursor ? pageNumber() + 1 : 1)
      setAfter(cursor); setHasNext(page.replies.length === 50)
    } catch (e) { if (active(attempt, room) && revision === loadGeneration) failure(e) }
    finally { if (active(attempt, room) && revision === loadGeneration) setLoading(false) }
  }
  createEffect(() => {
    const selected = context.selectedId(); void context.roomId()
    generation += 1; loadGeneration += 1
    setRootId(''); setRootSnapshot(null); setSnapshots([]); setSummary(null); setRetry(null)
    setLoading(false); setSaving(false); setFollowing(false); setMuted(false); setUnread(0); setLevel('all'); setError(''); setNotice('')
    setAfter(undefined); setPageNumber(1); setHasNext(false)
    if (selected) untrack(() => { void load(undefined, true) })
  })
  createEffect(() => {
    const message = root()
    if (message?.deleted_at || message?.recalled_at) {
      setSnapshots([]); setSummary(null); setRetry(null); setError('原消息已删除或撤回，线程操作不可用。')
    }
  })
  const newest = (): void => { if (loading()) return; void load(undefined, !rootId()) }
  const next = (): void => {
    if (loading() || !hasNext() || !snapshots().length) return
    const cursor = snapshots().at(-1)!.id
    if (after() && cursor <= after()!) { setError('线程游标未前进'); return }
    void load(cursor)
  }
  const mutate = async (intent: Mutation): Promise<void> => {
    if (saving() || loading() || !live() || (retry() && intent !== retry())) return
    intent = Object.freeze({ ...intent })
    const id = rootId(); const room = context.roomId(); const attempt = generation
    setSaving(true); setError(''); setNotice(''); setRetry(null)
    try {
      if (intent.kind === 'follow') {
        const result = await api.setThreadFollowing(id, intent.following)
        if (typeof result?.following !== 'boolean' || result.following !== intent.following) throw new Error('线程关注响应无效')
      } else if (intent.kind === 'mute') {
        const result = await api.setThreadMuted(id, intent.muted)
        if (result?.root_message_id !== id || result.muted !== intent.muted) throw new Error('线程静音回执或归属无效')
      } else if (intent.kind === 'level') {
        const result = await api.setThreadLevel(id, intent.level)
        if (result?.root_message_id !== id || result.level !== intent.level) throw new Error('线程通知设置响应无效')
      } else {
        const result = await api.readWholeThread(id)
        if (result?.read !== true) throw new Error('线程已读响应无效')
      }
      if (active(attempt, room)) { setNotice('线程设置已确认。'); await load(after()) }
    } catch (e) {
      if (active(attempt, room)) {
        failure(e)
        if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 429) setRetry(intent)
      }
    } finally { if (active(attempt, room)) setSaving(false) }
  }
  const schedule = (frame: { room_id?: string; message?: Message } = {}): void => {
    const room = frame.room_id ?? frame.message?.room_id
    if (!context.selectedId() || !rootId() || loading() || document.visibilityState === 'hidden' || (room && room !== context.roomId()) || debounce !== undefined) return
    debounce = setTimeout(() => { debounce = undefined; void load(after(), false, true) }, 500)
  }
  onMount(() => {
    for (const event of ['message', 'open']) off.push(context.subscribe(event, schedule))
    timer = setInterval(() => { if (context.selectedId() && !loading() && !saving() && document.visibilityState !== 'hidden') void load(after(), false, true) }, 15000)
  })
  onCleanup(() => {
    disposed = true; generation += 1; loadGeneration += 1
    if (timer !== undefined) clearInterval(timer)
    if (debounce !== undefined) clearTimeout(debounce)
    for (const unsubscribe of off) unsubscribe()
  })
  return { root, rootId, replies, pending, summary, following, muted, level, unread, loading, saving, live,
    error, notice, retry, hasNext, pageNumber, newest, next, mutate }
}
