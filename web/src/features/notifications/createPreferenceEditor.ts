import { createEffect, createSignal, onCleanup, untrack, type Accessor } from 'solid-js'
import { ApiError } from '../../api'
// Owner/resource-scoped UI state only. Authentication/rotation/HTTP stay in core.
// Natural settings are last-write-wins; retry is explicit, never exactly-once.
export function createPreferenceEditor<T, I>(options: {
  open: Accessor<boolean>; scope: Accessor<string>
  read: (signal: AbortSignal) => Promise<unknown>; validate: (value: unknown) => T
  write: (intent: I, signal: AbortSignal) => Promise<unknown>; verify: (value: unknown, intent: I) => void
  onDenied?: (reason: ApiError) => void
}) {
  const [snapshot, setSnapshot] = createSignal<T>(); const [pending, setPending] = createSignal<I>()
  const [authorized, setAuthorized] = createSignal(false); const [loading, setLoading] = createSignal(false); const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal(''); const [notice, setNotice] = createSignal('')
  let generation = 0; let revision = 0; let disposed = false; let readAbort: AbortController | undefined; let writeAbort: AbortController | undefined
  const active = (attempt: number, scope: string): boolean => !disposed && options.open() && generation === attempt && options.scope() === scope
  const failure = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : '通知设置操作失败')
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
      setSnapshot(undefined); setPending(undefined); setAuthorized(false); options.onDenied?.(reason)
    }
  }
  const read = async (quiet = false): Promise<void> => {
    const attempt = generation; const scope = options.scope(); const current = ++revision
    readAbort?.abort(); readAbort = new AbortController(); const signal = readAbort.signal
    setLoading(true); setAuthorized(false); if (!quiet) { setError(''); setNotice('') }
    try {
      const value = await options.read(signal)
      if (!active(attempt, scope) || current !== revision || signal.aborted) return
      setSnapshot(() => options.validate(value)); setAuthorized(true)
    } catch (reason) {
      if (active(attempt, scope) && current === revision && !signal.aborted) { setSnapshot(undefined); failure(reason) }
    } finally { if (active(attempt, scope) && current === revision) setLoading(false) }
  }
  const write = async (intent: I): Promise<void> => {
    if (!authorized() || saving() || loading()) return
    const attempt = generation; const scope = options.scope()
    writeAbort?.abort(); writeAbort = new AbortController(); const signal = writeAbort.signal
    setPending(() => intent); setSaving(true); setError(''); setNotice('')
    try {
      const value = await options.write(intent, signal)
      if (!active(attempt, scope) || signal.aborted) return
      options.verify(value, intent); setPending(undefined); setNotice('服务器已确认通知设置。不会删除已有通知或更改消息阅读/投递游标。')
      await read(true)
    } catch (reason) {
      if (!active(attempt, scope) || signal.aborted) return
      const unknown = !(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500 || reason.status === 429 || reason.status === 413
      if (!unknown) setPending(undefined)
      failure(reason)
      if (unknown) setNotice('服务器结果未确认。先刷新核对；只在本面板内存保留原目标/输入，人工重试可能覆盖另一设备的新设置。关闭/放弃不是撤销。')
    } finally { if (active(attempt, scope)) setSaving(false) }
  }
  createEffect(() => {
    void options.scope(); const open = options.open(); generation += 1; revision += 1
    readAbort?.abort(); writeAbort?.abort(); setSnapshot(undefined); setPending(undefined); setAuthorized(false)
    setLoading(false); setSaving(false); setError(''); setNotice('')
    if (open) untrack(() => { void read() })
  })
  const poll = (): void => { if (!disposed && options.open() && !document.hidden && !loading() && !saving()) void read(true) }
  const timer = window.setInterval(poll, 15000); document.addEventListener('visibilitychange', poll)
  onCleanup(() => { disposed = true; generation += 1; revision += 1; readAbort?.abort(); writeAbort?.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', poll) })
  return { snapshot, pending, authorized, loading, saving, error, notice, refresh: () => read(),
    submit: (intent: I) => { if (!pending()) void write(intent) },
    retry: () => { const intent = pending(); if (intent && window.confirm('重试原通知设置？保持原目标/输入；可能覆盖另一设备的新设置。固定暂停到期时间不重新计时，已过期的原请求会被拒绝。')) void write(intent) },
    abandon: () => { if (!saving() && window.confirm('仅放弃本地原设置记录？这不撤销服务端可能已执行的设置。')) setPending(undefined) },
  }
}
