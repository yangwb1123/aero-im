import { createEffect, createSignal, For, onCleanup, Show, untrack, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { api, ApiError } from '../../api'
import { leaseBlobUrl, type BlobUrlLease } from '../../core/cache/blob_urls'
import { AUDIT_RESPONSE_BYTES, type AuditEvent, type AuditFilters } from './api'
import { auditFilters, auditPage, detailPreview, emptyAuditDraft, type AuditDraft } from './contracts'
import './governance.css'

export function AuditPanel(props: { workspaceId: string; onAccessLost: () => void }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [draft, setDraft] = createSignal<AuditDraft>(emptyAuditDraft())
  const [applied, setApplied] = createSignal<Readonly<AuditFilters>>(Object.freeze({}))
  const [rows, setRows] = createSignal<AuditEvent[]>([])
  const [before, setBefore] = createSignal<string>()
  const [more, setMore] = createSignal(false)
  const [pageNumber, setPageNumber] = createSignal(1)
  const [loading, setLoading] = createSignal(false)
  const [exporting, setExporting] = createSignal(false)
  const [authorized, setAuthorized] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  let generation = 0; let revision = 0; let disposed = false
  let request: AbortController | undefined
  let download: BlobUrlLease | undefined; let releaseTimer: ReturnType<typeof setTimeout> | undefined
  const active = (attempt: number, workspace: string): boolean => !disposed && open() && attempt === generation && workspace === props.workspaceId
  const releaseDownload = (): void => {
    if (releaseTimer !== undefined) clearTimeout(releaseTimer)
    releaseTimer = undefined; download?.release(); download = undefined
  }
  const failure = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : '审计读取失败')
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
      setRows([]); setAuthorized(false); setMore(false); releaseDownload(); props.onAccessLost()
    }
  }
  const load = async (filters: Readonly<AuditFilters>, cursor?: string, page = 1, quiet = false): Promise<void> => {
    const attempt = generation; const current = ++revision; const workspace = props.workspaceId
    request?.abort(); request = new AbortController(); const signal = request.signal
    setLoading(true); setAuthorized(false)
    if (!quiet) { setRows([]); setMore(false); setError(''); setNotice('') }
    try {
      const result = auditPage(await api.listAudit(workspace, filters, cursor, signal), workspace, filters, cursor)
      if (!active(attempt, workspace) || current !== revision || signal.aborted) return
      setRows(result); setBefore(cursor); setPageNumber(page); setMore(result.length === 50); setAuthorized(true)
    } catch (reason) {
      if (active(attempt, workspace) && current === revision && !signal.aborted) { setRows([]); setMore(false); failure(reason) }
    }
    finally { if (active(attempt, workspace) && current === revision) setLoading(false) }
  }
  createEffect(() => {
    const workspace = props.workspaceId; const visible = open()
    generation += 1; revision += 1; request?.abort(); releaseDownload()
    setDraft(emptyAuditDraft()); setApplied(Object.freeze({})); setRows([]); setBefore(undefined); setMore(false); setPageNumber(1)
    setLoading(false); setExporting(false); setAuthorized(false); setError(''); setNotice('')
    if (visible && workspace) untrack(() => { void load(Object.freeze({})) })
  })
  // Parent also rechecks effective role; this poll only reads the current bounded page.
  const refresh = (): void => {
    if (open() && !document.hidden && !loading() && !exporting()) void load(applied(), before(), pageNumber(), true)
  }
  const timer = window.setInterval(refresh, 30_000)
  document.addEventListener('visibilitychange', refresh)
  onCleanup(() => {
    disposed = true; generation += 1; revision += 1; request?.abort(); releaseDownload()
    window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh)
  })
  const apply = (event: Event): void => {
    event.preventDefault(); if (loading() || exporting()) return
    try {
      const filters = auditFilters(draft()); setApplied(filters); void load(filters)
    } catch (reason) { setError(reason instanceof Error ? reason.message : '筛选无效') }
  }
  const exportPage = async (): Promise<void> => {
    if (!authorized() || loading() || exporting()) return
    if (!window.confirm('重新查询并下载当前已应用筛选/游标的最多 50 条审计，可能与显示页略有不同，并非完整导出。文件含敏感信息；保存到设备后不再由页面控制。继续？')) return
    const attempt = generation; const workspace = props.workspaceId; const filters = applied(); const cursor = before()
    request?.abort(); request = new AbortController(); const signal = request.signal
    setExporting(true); setError(''); setNotice('')
    try {
      const blob = await api.exportAudit(workspace, filters, cursor, signal)
      if (!active(attempt, workspace) || signal.aborted) return
      if (!(blob instanceof Blob) || blob.size > AUDIT_RESPONSE_BYTES || !/^text\/csv(?:;|$)/i.test(blob.type)) throw new Error('审计 CSV 响应格式或字节预算无效')
      releaseDownload(); download = leaseBlobUrl(blob, { pinned: true })
      const link = document.createElement('a'); link.href = download.url
      link.download = `aero-audit-${workspace.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}.csv`
      document.body.append(link); link.click(); link.remove()
      releaseTimer = setTimeout(releaseDownload, 1000)
      setNotice('已请求下载这一筛选页。CSV 公式前缀已按文本处理；页面不校验可选服务器签名。')
    } catch (reason) { if (active(attempt, workspace) && !signal.aborted) failure(reason) }
    finally { if (active(attempt, workspace)) setExporting(false) }
  }
  const field = (key: keyof AuditDraft, value: string): void => { setDraft((previous) => ({ ...previous, [key]: value })) }
  return <section class="workspace-section audit-panel">
    <IrisButton size="sm" variant="outline" onClick={() => setOpen(!open())}>{open() ? '收起审计记录' : '工作区审计'}</IrisButton>
    <Show when={open()}>
      <p>仅有效 Owner/Admin 可读。每页 50 条，操作/操作人/目标精确匹配，时间包含端点；不把目标解释成可访问的消息或链接。</p>
      <form class="audit-filter" onSubmit={apply}><fieldset disabled={loading() || exporting()}>
        <label>操作<input aria-label="审计操作筛选" value={draft().action} maxlength={128} placeholder="如 member.role_change" onInput={(event) => field('action', event.currentTarget.value)} /></label>
        <label>操作人 ID<input aria-label="审计操作人筛选" value={draft().actor} maxlength={26} placeholder="完整 ULID，空白包含系统" onInput={(event) => field('actor', event.currentTarget.value)} /></label>
        <label>目标<input aria-label="审计目标筛选" value={draft().target} maxlength={512} onInput={(event) => field('target', event.currentTarget.value)} /></label>
        <label>起始本地时间<input aria-label="审计起始时间" type="datetime-local" value={draft().after} onInput={(event) => field('after', event.currentTarget.value)} /></label>
        <label>截止本地时间<input aria-label="审计截止时间" type="datetime-local" value={draft().until} onInput={(event) => field('until', event.currentTarget.value)} /></label>
        <IrisButton size="sm" type="submit">应用审计筛选</IrisButton>
        <IrisButton size="sm" type="button" variant="outline" onClick={() => { setDraft(emptyAuditDraft()); setApplied(Object.freeze({})); void load(Object.freeze({})) }}>清除审计筛选</IrisButton>
      </fieldset></form>
      <p class="audit-applied">已应用：{JSON.stringify(applied())} · 第 {pageNumber()} 页；编辑表单不会改变当前查询或导出。</p>
      <Show when={error()}><p class="feature-error" role="alert">{error()}</p></Show>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <Show when={loading()}><p role="status">读取审计…</p></Show>
      <Show when={!loading() && authorized() && rows().length === 0}><p>当前筛选页没有记录。</p></Show>
      <div class="feature-actions">
        <IrisButton size="sm" variant="outline" disabled={loading() || exporting()} onClick={() => void load(applied(), before(), pageNumber())}>刷新审计核对</IrisButton>
        <IrisButton size="sm" variant="outline" disabled={loading() || exporting() || !authorized()} onClick={() => void exportPage()}>下载这一审计页 CSV</IrisButton>
      </div>
      <ul class="audit-list"><For each={rows()}>{(row) => {
        const preview = detailPreview(row.detail)
        return <li data-audit-id={row.id}>
          <strong>{row.action.slice(0, 256)}</strong><time datetime={row.created_at}>{new Date(row.created_at).toLocaleString()}</time>
          <span>操作人：{row.actor_id ?? '系统'}</span><span>目标：{row.target?.slice(0, 2048) ?? '无'}</span><small>事件 {row.id}</small>
          <details><summary>详情 JSON（最多显示 4096 字符）</summary><pre>{preview.text}</pre><Show when={preview.truncated}><p>详情已截断，不是完整证据；可缩小查询并导出或使用授权接口。</p></Show></details>
        </li>
      }}</For></ul>
      <div class="feature-actions">
        <IrisButton size="sm" variant="outline" disabled={loading() || exporting() || !before()} onClick={() => void load(applied())}>返回最新审计</IrisButton>
        <IrisButton size="sm" variant="outline" disabled={loading() || exporting() || !more()} onClick={() => void load(applied(), rows().at(-1)?.id, pageNumber() + 1)}>更早审计</IrisButton>
      </div>
    </Show>
  </section>
}
