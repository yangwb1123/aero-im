import { createEffect, createSignal, For, onCleanup, onMount, Show, untrack, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { api, ApiError } from '../../api'
import { isCount, isDate, isUlid } from '../../core/api/validation'
import type { InvitationInfo } from './api'
/**
 * Strict, single-source row validation for both the list and the panel's bounded
 * exact-ID recheck: workspace scope, ULID ordering fields, no token/token_hash leak.
 */
export function validInvitation(row: InvitationInfo, workspace: string): boolean {
  return !!row && isUlid(row.id) && row.workspace_id === workspace && ['owner', 'admin', 'member', 'guest'].includes(row.role)
    && (row.email === null || (typeof row.email === 'string' && row.email.length <= 320))
    && (row.created_by === null || isUlid(row.created_by)) && isCount(row.use_count)
    && (row.max_uses === null || (isCount(row.max_uses) && row.max_uses > 0)) && isDate(row.created_at)
    && (row.expires_at === null || isDate(row.expires_at)) && (row.revoked_at === null || isDate(row.revoked_at))
    && !Object.hasOwn(row, 'token') && !Object.hasOwn(row, 'token_hash')
}
export function InvitationList(props: { workspaceId: string; revision: number; onRevoked: (id: string) => void; onAccessLost: () => void }): JSX.Element {
  const [rows, setRows] = createSignal<InvitationInfo[]>([])
  const [loading, setLoading] = createSignal(false)
  const [revoking, setRevoking] = createSignal(false)
  const [retryId, setRetryId] = createSignal('')
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [cursor, setCursor] = createSignal<string | undefined>()
  const [hasOlder, setHasOlder] = createSignal(false)
  let generation = 0; let listRevision = 0; let disposed = false; let workspaceScope = ''
  let timer: ReturnType<typeof setInterval> | undefined
  const active = (attempt: number, workspace: string): boolean => !disposed && attempt === generation && workspace === props.workspaceId
  const failure = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : '邀请操作失败')
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) { setRows([]); setRetryId(''); props.onAccessLost() }
  }
  const load = async (before?: string): Promise<void> => {
    const attempt = generation; const revision = ++listRevision; const workspace = props.workspaceId
    setLoading(true); setError('')
    try {
      const page = await api.listInvitations(workspace, before)
      if (!active(attempt, workspace) || revision !== listRevision) return
      if (!Array.isArray(page) || page.length > 50 || !page.every((row, i) => validInvitation(row, workspace)
        && (!before || row.id < before) && (i === 0 || row.id < page[i - 1].id))) throw new Error('邀请列表响应、归属或游标无效')
      setRows(page); setCursor(before); setHasOlder(page.length === 50)
      // A row observed revoked (here or in another session) fences the parent's late create result too.
      for (const row of page) if (row.revoked_at) props.onRevoked(row.id)
    } catch (e) { if (active(attempt, workspace) && revision === listRevision) { setRows([]); setHasOlder(false); failure(e) } }
    finally { if (active(attempt, workspace) && revision === listRevision) setLoading(false) }
  }
  createEffect(() => {
    const workspace = props.workspaceId
    void props.revision
    const workspaceChanged = workspace !== workspaceScope
    if (workspaceChanged) { workspaceScope = workspace; generation += 1 }
    listRevision += 1
    setRows([]); setCursor(undefined); setRetryId(''); setError(''); setNotice(''); setLoading(false); setHasOlder(false)
    // A plain list refresh must not invalidate an in-flight revocation for this workspace.
    if (workspaceChanged) setRevoking(false)
    untrack(() => { void load() })
  })
  const revoke = async (id: string): Promise<void> => {
    if (revoking() || !isUlid(id)) return
    const attempt = generation; const workspace = props.workspaceId
    setRevoking(true); setError(''); setNotice(''); setRetryId('')
    try {
      await api.revokeInvitation(id)
      if (!active(attempt, workspace)) return
      props.onRevoked(id); setNotice('邀请已撤销；不会移除已经加入的成员。')
      await load(cursor())
    } catch (e) {
      if (active(attempt, workspace)) {
        failure(e)
        if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 429) { setRetryId(id); setNotice('撤销结果未确认；先刷新核对，重试仍使用同一个邀请 ID。') }
      }
    } finally { if (active(attempt, workspace)) setRevoking(false) }
  }
  onMount(() => { timer = setInterval(() => { if (!loading() && !revoking() && document.visibilityState !== 'hidden') void load(cursor()) }, 15000) })
  onCleanup(() => { disposed = true; generation += 1; listRevision += 1; if (timer !== undefined) clearInterval(timer) })
  const status = (row: InvitationInfo): string => row.revoked_at ? '已撤销' : row.expires_at && Date.parse(row.expires_at) <= Date.now() ? '已过期'
    : row.max_uses !== null && row.use_count >= row.max_uses ? '已用尽' : '可使用'
  return <section aria-label="邀请列表">
    <h4>邀请列表与撤销</h4><p class="muted">列表不包含 token 或原分享链接；按邀请 ID 分页，每页最多 50 条。撤销不移除既有成员。</p>
    <IrisButton size="sm" variant="outline" disabled={loading() || revoking()} onClick={() => { void load() }}>刷新邀请 / 最新页</IrisButton>
    <Show when={error()}><p role="alert">{error()}</p></Show><Show when={notice()}><p role="status">{notice()}</p></Show>
    <Show when={loading()}><p role="status">正在读取邀请…</p></Show>
    <Show when={!loading() && rows().length === 0}><p>这一页暂无邀请。</p></Show>
    <Show when={retryId()}><IrisButton size="sm" variant="outline" disabled={revoking()} onClick={() => { void revoke(retryId()) }}>重试原邀请撤销</IrisButton></Show>
    <ul class="invitation-list"><For each={rows()}>{(row) => <li data-invitation-id={row.id}>
      <strong>{row.role} · {status(row)}</strong><span>{row.email || '开放分享链接'} · 已使用 {row.use_count}/{row.max_uses ?? '不限'}</span>
      <span>创建 {new Date(row.created_at).toLocaleString()} · 到期 {row.expires_at ? new Date(row.expires_at).toLocaleString() : '不过期'}</span>
      <IrisButton size="sm" variant="outline" disabled={revoking() || !!row.revoked_at} onClick={() => {
        if (window.confirm('撤销此邀请后，未兑换者不能再用它加入；已加入成员保持不变。确认？')) void revoke(row.id)
      }}>撤销此邀请</IrisButton>
    </li>}</For></ul>
    <Show when={hasOlder()}><IrisButton size="sm" variant="outline" disabled={loading() || revoking()} onClick={() => { void load(rows().at(-1)?.id) }}>更早邀请</IrisButton></Show>
  </section>
}
