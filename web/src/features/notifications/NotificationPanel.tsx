import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger } from '@iris-ui-kit/solid'
import { api } from '../../api'
import { isCount, isDate, isUlid } from '../../core/api/validation'
import type { InboxNotification } from './api'
import './notifications.css'

const labels: Record<string, string> = { mention: '提及', reply: '回复', reaction: '回应', saved_search: '保存的搜索', aggregate_reply: '聚合回复' }
function validNotification(row: InboxNotification, participant: string): boolean {
  return !!row && isUlid(row.id) && row.participant_id === participant && isUlid(row.room_id) && isUlid(row.message_id)
    && typeof row.kind === 'string' && row.kind.length <= 64 && (row.actor_id == null || isUlid(row.actor_id))
    && isDate(row.created_at) && (row.read_at === null || isDate(row.read_at))
    && Number.isFinite(row.importance_score) && row.importance_score >= 0 && row.importance_score <= 1
    && (row.aggregate_count == null || isCount(row.aggregate_count))
}
export function NotificationPanel(props: {
  participantId: string; onOpenMessage: (id: string, roomId: string, stillActive: () => boolean) => Promise<boolean>
  subscribe: (event: string, callback: () => void) => () => void
}): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [count, setCount] = createSignal<number | null>(null)
  const [rows, setRows] = createSignal<InboxNotification[]>([])
  const [unreadOnly, setUnreadOnly] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [locating, setLocating] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [hasOlder, setHasOlder] = createSignal(false)
  const [before, setBefore] = createSignal<string | undefined>()
  let generation = 0; let listRevision = 0; let countRevision = 0; let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let counting = false
  const off: Array<() => void> = []
  const active = (attempt: number): boolean => !disposed && open() && generation === attempt
  const refreshCount = async (): Promise<void> => {
    if (counting || disposed) return
    counting = true; const revision = ++countRevision
    try {
      const result = await api.notificationCount()
      if (!disposed && revision === countRevision) { if (!isCount(result?.unread)) throw new Error('通知计数无效'); setCount(result.unread) }
    } catch { if (!disposed && revision === countRevision) setCount(null) }
    finally { if (!disposed && revision === countRevision) counting = false }
  }
  const load = async (cursor?: string, quiet = false): Promise<void> => {
    const attempt = generation; const revision = ++listRevision; const filter = unreadOnly()
    setLoading(true); if (!quiet) setError('')
    try {
      const page = await api.listNotifications(filter, cursor)
      if (!active(attempt) || revision !== listRevision) return
      if (!Array.isArray(page) || page.length > 50 || !page.every((row, i) => validNotification(row, props.participantId)
        && (!cursor || row.id < cursor) && (i === 0 || row.id < page[i - 1].id) && (!filter || !row.read_at))) throw new Error('通知响应、接收人或游标无效')
      setRows(page); setBefore(cursor); setHasOlder(page.length === 50)
    } catch (e) { if (active(attempt) && revision === listRevision) { setRows([]); setHasOlder(false); setError(e instanceof Error ? e.message : '通知读取失败') } }
    finally { if (active(attempt) && revision === listRevision) setLoading(false) }
  }
  createEffect(() => {
    const visible = open(); void unreadOnly()
    generation += 1; listRevision += 1
    setRows([]); setBefore(undefined); setHasOlder(false); setLoading(false); setSaving(false); setLocating(false); setError(''); setNotice('')
    if (visible) untrack(() => { void load(); void refreshCount() })
  })
  const read = async (ids: string[]): Promise<void> => {
    if (saving() || !ids.length) return
    const attempt = generation
    setSaving(true); setError(''); setNotice('')
    try {
      const result = await api.readNotifications(ids)
      if (!active(attempt)) return
      if (!isCount(result?.updated) || result.updated > ids.length) throw new Error('通知已读回执无效')
      setNotice('已标记所选通知为已读；不会更改消息阅读或投递游标。')
      await Promise.all([load(before()), refreshCount()])
    } catch (e) { if (active(attempt)) setError(e instanceof Error ? e.message : '标记失败，可重试相同通知') }
    finally { if (active(attempt)) setSaving(false) }
  }
  const locate = async (row: InboxNotification): Promise<void> => {
    if (locating() || saving()) return
    const attempt = generation
    setLocating(true); setError('')
    try {
      const accepted = await props.onOpenMessage(row.message_id, row.room_id, () => active(attempt))
      if (!active(attempt)) return
      if (accepted) setOpen(false)
      else setError('无法打开原消息：权限/消息状态已变化，或已取消切换。')
    } catch { if (active(attempt)) setError('原消息不可访问，请刷新后重试。') }
    finally { if (active(attempt)) setLocating(false) }
  }
  const schedule = (): void => {
    if (disposed || document.visibilityState === 'hidden' || debounce !== undefined) return
    debounce = setTimeout(() => { debounce = undefined; void refreshCount(); if (open() && !loading() && !saving() && !locating()) void load(before(), true) }, 500)
  }
  onMount(() => {
    void refreshCount()
    for (const event of ['notify', 'open']) off.push(props.subscribe(event, schedule))
    timer = setInterval(schedule, 30000)
    document.addEventListener('visibilitychange', schedule)
  })
  onCleanup(() => {
    disposed = true; generation += 1; listRevision += 1; countRevision += 1
    if (timer !== undefined) clearInterval(timer)
    if (debounce !== undefined) clearTimeout(debounce)
    for (const unsubscribe of off) unsubscribe()
    document.removeEventListener('visibilitychange', schedule)
  })
  return <IrisDialog open={open()} onOpenChange={setOpen}>
    <IrisDialogTrigger class="session-trigger" aria-label="通知收件箱">通知 {count() === null ? '?' : count()}</IrisDialogTrigger>
    <IrisDialogContent class="notification-dialog">
      <IrisDialogTitle>通知收件箱</IrisDialogTitle>
      <IrisDialogDescription>仅此账户的提及、回复与回应。打开原消息会重新鉴权；打开通知不自动标记已读。</IrisDialogDescription>
      <div class="notification-actions"><IrisButton size="sm" variant="outline" disabled={loading() || saving()} onClick={() => { void load(); void refreshCount() }}>刷新 / 最新通知</IrisButton>
        <label><input type="checkbox" checked={unreadOnly()} disabled={saving()} onChange={(event) => setUnreadOnly(event.currentTarget.checked)} />仅未读</label>
        <IrisDialogClose class="session-close">关闭</IrisDialogClose></div>
      <Show when={error()}><p role="alert">{error()}</p></Show>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <Show when={loading()}><p role="status">正在读取通知…</p></Show>
      <Show when={!loading() && rows().length === 0}><p>当前页暂无通知。</p></Show>
      <IrisButton size="sm" variant="ghost" disabled={saving() || loading() || !rows().some((row) => !row.read_at)} onClick={() => {
        const ids = rows().filter((row) => !row.read_at).map((row) => row.id)
        if (window.confirm(`将这一页的 ${ids.length} 条未读通知标记已读？`)) void read(ids)
      }}>标记这一页已读</IrisButton>
      <ul class="notification-list"><For each={rows()}>{(row) => <li data-notification-id={row.id}>
        <strong>{labels[row.kind] ?? '其他通知'}{row.aggregate_count ? ` · ${row.aggregate_count} 条` : ''}</strong>
        <time datetime={row.created_at}>{new Date(row.created_at).toLocaleString()}</time>
        <span>{row.read_at ? '已读' : '未读'} · 房间 {row.room_id.slice(0, 8)}</span>
        <div class="notification-actions"><IrisButton size="sm" variant="outline" disabled={locating() || saving()} onClick={() => { void locate(row) }}>打开原消息</IrisButton>
          <Show when={!row.read_at}><IrisButton size="sm" variant="ghost" disabled={saving()} onClick={() => { void read([row.id]) }}>标记这条已读</IrisButton></Show></div>
      </li>}</For></ul>
      <Show when={hasOlder()}><IrisButton size="sm" variant="outline" disabled={loading() || saving()} onClick={() => { void load(rows().at(-1)?.id) }}>更早通知</IrisButton></Show>
    </IrisDialogContent>
  </IrisDialog>
}
