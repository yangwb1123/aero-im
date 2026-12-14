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
  /** Monotonic identity of the current volatile body-cache owner. */
  owner: Accessor<number>
  /** Reads only start/install while the current cache owner is accepted ready. */
  ready: Accessor<boolean>
}
type Mutation = Readonly<{ kind: 'follow'; following: boolean } | { kind: 'level'; level: ThreadLevel } | { kind: 'mute'; muted: boolean } | { kind: 'read' }>
type ReadTicket = Readonly<{ room: string; selected: string; owner: number; attempt: number; revision: number }>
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
  let resumePending = false
  const reads = new Set<AbortController>()
  const off: Array<() => void> = []
  let observedOwner = untrack(context.owner)
  let observedReady = untrack(context.ready)
  const owned = (attempt: number, room: string, owner: number): boolean => !disposed && generation === attempt
    && context.roomId() === room && !!context.selectedId() && context.owner() === owner
  const ownsRead = (ticket: ReadTicket): boolean => owned(ticket.attempt, ticket.room, ticket.owner)
    && loadGeneration === ticket.revision && context.selectedId() === ticket.selected && context.ready()
  const fenceReads = (bumpOwner: boolean): void => {
    if (bumpOwner) generation += 1
    loadGeneration += 1
    if (debounce !== undefined) { clearTimeout(debounce); debounce = undefined }
    for (const controller of [...reads]) controller.abort()
  }
  const resetPrivate = (): void => {
    setRootId(''); setRootSnapshot(null); setSnapshots([]); setSummary(null); setRetry(null)
    setLoading(false); setSaving(false); setFollowing(false); setMuted(false); setUnread(0); setLevel('all')
    setError(''); setNotice(''); setAfter(undefined); setPageNumber(1); setHasNext(false)
  }
  const root = createMemo(() => context.messages().find((m) => m.id === rootId()) ?? rootSnapshot())
  const replies = createMemo(() => snapshots().map((snapshot) => context.messages().find((m) => m.id === snapshot.id) ?? snapshot))
  const pending = createMemo(() => context.messages().filter((m) => !!m.delivery_status && m.reply_to === rootId()))
  const live = createMemo(() => {
    const message = root()
    return Boolean(message && !message.deleted_at && !message.recalled_at && !message.cache_unavailable)
  })
  const failure = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : '线程操作失败')
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
      setRootSnapshot(null); setRootId(''); setSnapshots([]); setSummary(null); setRetry(null)
      setFollowing(false); setMuted(false); setLevel('all'); setUnread(0)
      if (reason.status !== 404) context.onAccessLost(reason.status)
    }
  }
  const load = async (cursor?: string, resolving = false, quiet = false): Promise<void> => {
    const room = context.roomId(); const selected = context.selectedId()
    if (!room || !selected || root()?.cache_unavailable) return
    // A non-ready cache owner must not start a private read; the readiness
    // effect resumes the original intent once the same/new owner is accepted.
    if (!context.ready()) { resumePending = true; return }
    const ticket: ReadTicket = {
      room, selected, owner: context.owner(), attempt: generation, revision: ++loadGeneration,
    }
    // One in-flight private read per owner intent. A superseding load invalidates
    // the previous ticket before its requests can settle.
    for (const pendingRead of [...reads]) pendingRead.abort()
    const controller = new AbortController(); reads.add(controller)
    const signal = controller.signal
    setLoading(true); if (!quiet) setError('')
    try {
      let id = rootId()
      if (resolving) {
        id = selected
        const visited = new Set<string>()
        for (let depth = 0; depth < 16; depth += 1) {
          if (!isUlid(id) || visited.has(id)) throw new Error('线程引用链无效')
          visited.add(id)
          const message = await api.threadMessage(id, signal)
          if (!ownsRead(ticket)) return
          if (!validThreadMessage(message, room) || message.id !== id || message.deleted_at || message.recalled_at) throw new Error('线程消息无效或状态已变化')
          context.ingest(room, [message])
          if (!ownsRead(ticket)) return
          if (!message.reply_to) { setRootId(id); setRootSnapshot(message); break }
          id = message.reply_to
          if (depth === 15) throw new Error('线程引用链超过 16 层，请从原始消息打开')
        }
      }
      if (!id) return
      let firstError: unknown
      const requests = [
        api.threadMessage(id, signal), api.threadPage(id, cursor, signal), api.threadFollowing(id, signal),
        api.threadLevel(id, signal), api.threadUnread(id, signal), api.threadMuted(id, signal),
      ]
      const observed = requests.map((request) => request.then(
        (value) => value,
        (reason) => {
          // Cancel the rest of THIS batch immediately, but keep its cancellation
          // ownership until every member settles below.
          if (firstError === undefined) { firstError = reason; controller.abort() }
          throw reason
        },
      ))
      const settled = await Promise.allSettled(observed)
      if (!ownsRead(ticket)) return
      if (firstError !== undefined) throw firstError
      const [message, page, follow, prefs, count, mute] = settled.map(
        (result) => (result as PromiseFulfilledResult<unknown>).value,
      ) as [Message, Awaited<ReturnType<typeof api.threadPage>>, Awaited<ReturnType<typeof api.threadFollowing>>,
        Awaited<ReturnType<typeof api.threadLevel>>, Awaited<ReturnType<typeof api.threadUnread>>, Awaited<ReturnType<typeof api.threadMuted>>]
      if (!validThreadMessage(message, room) || message.id !== id || message.reply_to || message.deleted_at || message.recalled_at
        || !validThreadPage(page, room, id, cursor) || typeof follow?.following !== 'boolean' || !validLevel(prefs?.level) || !isCount(count?.unread) || mute?.root_message_id !== id || typeof mute.muted !== 'boolean') {
        setRootSnapshot(null); setRootId(''); setSnapshots([]); setSummary(null)
        throw new Error('线程响应或归属无效')
      }
      context.ingest(room, [message, ...page.replies])
      if (!ownsRead(ticket)) return
      setRootSnapshot(message); setSnapshots(page.replies); setSummary(page.summary)
      setFollowing(follow.following); setMuted(mute.muted); setLevel(prefs.level); setUnread(count.unread)
      if (cursor !== after()) setPageNumber(cursor ? pageNumber() + 1 : 1)
      setAfter(cursor); setHasNext(page.replies.length === 50)
    } catch (e) { if (ownsRead(ticket)) failure(e) }
    finally {
      reads.delete(controller)
      // An old batch must never clear the loading state of a newer owner/batch.
      if (ownsRead(ticket)) setLoading(false)
    }
  }
  createEffect(() => {
    const selected = context.selectedId(); void context.roomId()
    fenceReads(true)
    resetPrivate()
    resumePending = !!selected
    if (selected) untrack(() => {
      if (context.ready()) { resumePending = false; void load(undefined, true) }
    })
  })
  // The volatile cache owner is a separate authority from room/thread IDs.
  // A new owner clears private snapshots and cancels old reads; a same-owner
  // reconnect/storage pause only pauses and resumes those reads.
  createEffect(() => {
    const owner = context.owner(); const ready = context.ready()
    untrack(() => {
      if (owner !== observedOwner) {
        observedOwner = owner
        fenceReads(true)
        resetPrivate()
        resumePending = !!context.selectedId()
      }
      if (observedReady !== ready) {
        observedReady = ready
        if (!ready) { fenceReads(false); setLoading(false); resumePending = !!context.selectedId() }
      }
      if (ready && resumePending && context.selectedId()) {
        resumePending = false
        void load(undefined, true)
      }
    })
  })
  createEffect(() => {
    const message = root()
    if (message?.deleted_at || message?.recalled_at || message?.cache_unavailable) {
      fenceReads(true)
      setRootSnapshot(null); setSnapshots([]); setSummary(null); setRetry(null)
      setLoading(false); setSaving(false)
      setError(message.cache_unavailable ? '原消息已不可用，线程操作已停止。' : '原消息已删除或撤回，线程操作不可用。')
    }
  })
  const newest = (): void => { if (loading() || !context.ready()) return; void load(undefined, !rootId()) }
  const next = (): void => {
    if (loading() || !context.ready() || !hasNext() || !snapshots().length) return
    const cursor = snapshots().at(-1)!.id
    if (after() && cursor <= after()!) { setError('线程游标未前进'); return }
    void load(cursor)
  }
  const mutate = async (intent: Mutation): Promise<void> => {
    if (saving() || loading() || !live() || (retry() && intent !== retry())) return
    intent = Object.freeze({ ...intent })
    const id = rootId(); const room = context.roomId(); const attempt = generation; const owner = context.owner()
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
      if (owned(attempt, room, owner)) { setNotice('线程设置已确认。'); await load(after()) }
    } catch (e) {
      if (owned(attempt, room, owner)) {
        failure(e)
        if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 429) setRetry(intent)
      }
    } finally { if (owned(attempt, room, owner)) setSaving(false) }
  }
  const schedule = (frame: { room_id?: string; message?: Message } = {}): void => {
    const room = frame.room_id ?? frame.message?.room_id
    if (!context.selectedId() || !context.ready() || !rootId() || loading() || document.visibilityState === 'hidden' || (room && room !== context.roomId()) || debounce !== undefined) return
    debounce = setTimeout(() => { debounce = undefined; void load(after(), false, true) }, 500)
  }
  onMount(() => {
    for (const event of ['message', 'open']) off.push(context.subscribe(event, schedule))
    timer = setInterval(() => { if (context.selectedId() && context.ready() && !loading() && !saving() && document.visibilityState !== 'hidden') void load(after(), false, true) }, 15000)
  })
  onCleanup(() => {
    disposed = true; fenceReads(true)
    if (timer !== undefined) clearInterval(timer)
    for (const unsubscribe of off) unsubscribe()
  })
  return { root, rootId, replies, pending, summary, following, muted, level, unread, loading, saving, live,
    error, notice, retry, hasNext, pageNumber, newest, next, mutate }
}
