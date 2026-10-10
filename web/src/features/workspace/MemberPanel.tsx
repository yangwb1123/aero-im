import { createEffect, createSignal, For, onCleanup, Show, untrack, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { api, ApiError, type WorkspaceRole } from '../../api'
import { membershipList } from './contracts'
import type { WorkspaceRosterMember } from './api'
import { isUlid } from '../../core/api/validation'
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const roles: WorkspaceRole[] = ['member', 'admin', 'owner']
const rank = (role: WorkspaceRole): number => ['guest', ...roles].indexOf(role)
interface Intent { workspace: string; participant: string; expected: WorkspaceRole; kind: 'role' | 'remove'; role?: WorkspaceRole }
interface Props {
  workspaceId: string; participantId: string
  onRole: (role: WorkspaceRole | '') => void
  onAccessLost: () => void
}

export function rosterPage(value: unknown, workspace: string, after?: string): WorkspaceRosterMember[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error('成员分页响应无效')
  let previous = after ?? ''
  for (const item of value) {
    if (!isRecord(item) || item.workspace_id !== workspace || !isUlid(item.participant_id)
      || item.participant_id <= previous || !['guest', ...roles].includes(item.role as WorkspaceRole)
      || typeof item.joined_at !== 'string' || !Number.isFinite(Date.parse(item.joined_at))
      || typeof item.display_name !== 'string' || item.display_name.length > 512
      || !['human', 'bot', 'agent'].includes(String(item.kind)) || typeof item.effective_access !== 'boolean') {
      throw new Error('成员分页响应、归属或游标无效')
    }
    previous = item.participant_id
  }
  return value as WorkspaceRosterMember[]
}

/** Natural-ID writes retain their original role snapshot; a conflict needs new confirmation. */
export function MemberPanel(props: Props): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [rows, setRows] = createSignal<WorkspaceRosterMember[]>([])
  const [actorRole, setActorRole] = createSignal<WorkspaceRole | ''>('')
  const [loading, setLoading] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [after, setAfter] = createSignal<string>()
  const [more, setMore] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [retry, setRetry] = createSignal<Readonly<Intent>>()
  let generation = 0; let revision = 0; let disposed = false
  const active = (attempt: number, workspace: string): boolean => !disposed && open() && attempt === generation && workspace === props.workspaceId
  const mayManage = (row: WorkspaceRosterMember): boolean => Boolean(actorRole()) && rank(actorRole() as WorkspaceRole) >= 2
    && rank(actorRole() as WorkspaceRole) >= rank(row.role) && row.role !== 'guest'
  const mayRemove = (row: WorkspaceRosterMember): boolean => row.participant_id === props.participantId
    ? row.role !== 'owner' : mayManage(row)

  const load = async (cursor?: string): Promise<void> => {
    const attempt = generation; const request = ++revision; const workspace = props.workspaceId
    setLoading(true); setError('')
    try {
      // Own authority is independent of this page, and read afresh each time.
      const member = membershipList([await api.workspaceMembership(workspace)], workspace)[0]
      if (member.participant_id !== props.participantId) throw new Error('本人有效成员响应无效')
      const page = rosterPage(await api.listWorkspaceMembers(workspace, cursor), workspace, cursor)
      if (!active(attempt, workspace) || request !== revision) return
      setActorRole(member.role); props.onRole(member.role)
      setRows(page); setAfter(cursor); setMore(page.length === 50)
    } catch (reason) {
      if (!active(attempt, workspace) || request !== revision) return
      setError(reason instanceof Error ? reason.message : '成员加载失败')
      setActorRole(''); props.onRole('')
      if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
        setRows([]); setRetry(undefined); setActorRole(''); setMore(false)
        props.onRole(''); props.onAccessLost()
      }
    } finally { if (active(attempt, workspace) && request === revision) setLoading(false) }
  }
  createEffect(() => {
    const workspace = props.workspaceId; const visible = open()
    generation += 1; revision += 1
    setRows([]); setActorRole(''); setRetry(undefined); setError(''); setNotice(''); setAfter(undefined); setMore(false); setLoading(false); setBusy(false)
    if (visible && workspace) untrack(() => { void load() })
  })
  const timer = window.setInterval(() => {
    if (open() && !document.hidden && !loading() && !busy()) void load(after())
  }, 15_000)
  onCleanup(() => { disposed = true; generation += 1; revision += 1; window.clearInterval(timer) })

  const execute = async (intent: Readonly<Intent>): Promise<void> => {
    if (busy() || loading() || intent.workspace !== props.workspaceId) return
    const authority = actorRole()
    if (!authority || ((intent.kind === 'role' || intent.participant !== props.participantId) && (rank(authority) < 2 || rank(authority) < rank(intent.expected)))) {
      setError('需要先刷新复检当前有效成员管理权限。'); return
    }
    const attempt = generation; const workspace = props.workspaceId
    if (!window.confirm(intent.kind === 'remove'
      ? `移除 ${intent.participant}（${intent.expected}）的工作区成员资格及房间成员边？不会删除其历史消息；Owner 不能自行离开。`
      : `将 ${intent.participant} 从 ${intent.expected} 改为 ${intent.role}？管理员不能修改 Owner；最后一名有效 Owner 受服务端保护。`)) return
    setBusy(true); setError(''); setNotice('')
    try {
      if (intent.kind === 'remove') await api.removeWorkspaceMember(workspace, intent.participant, intent.expected)
      else await api.changeWorkspaceMemberRole(workspace, intent.participant, intent.role!, intent.expected)
      if (!active(attempt, workspace)) return
      setRetry(undefined); setNotice('服务器已确认成员变更。')
      if (intent.kind === 'remove' && intent.participant === props.participantId) {
        setRows([]); setActorRole(''); props.onRole(''); props.onAccessLost(); return
      }
      await load(after())
    } catch (reason) {
      if (!active(attempt, workspace)) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) {
        setRows([]); setActorRole(''); setRetry(undefined); props.onRole(''); props.onAccessLost()
        setError('当前成员管理权限已变化，请刷新复检。')
      } else if (reason instanceof ApiError && [404, 409].includes(reason.status)) {
        setRetry(undefined)
        setError(`成员状态冲突或已不存在：${reason.message}。请刷新核对后重新确认；不会自动重试或重建成员。`)
      } else {
        setRetry(Object.freeze({ ...intent }))
        setError('服务器结果未确认；请先刷新核对。原操作重试保留目标、输入与旧角色，冲突时必须重新确认。')
      }
    } finally { if (active(attempt, workspace)) setBusy(false) }
  }
  const change = (row: WorkspaceRosterMember, next: WorkspaceRole): void => {
    if (!roles.includes(next) || !mayManage(row) || rank(next) > rank(actorRole() as WorkspaceRole) || next === row.role || retry()) return
    void execute(Object.freeze({ workspace: props.workspaceId, participant: row.participant_id, expected: row.role, role: next, kind: 'role' }))
  }
  return <section class="workspace-section member-panel">
    <IrisButton size="sm" variant="outline" onClick={() => setOpen(!open())}>{open() ? '收起成员角色' : '成员角色与移除'}</IrisButton>
    <Show when={open()}>
      <p>当前有效身份：{actorRole() || '待复检'}。每页最多 50 人；角色是成员边快照，有效访问还受停用与 2FA 限制。Guest 角色请使用专用治理入口。</p>
      <Show when={error()}><p class="feature-error" role="alert">{error()}</p></Show>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <Show when={retry()}>{(intent) => <div role="status">
        <p>原目标 {intent().participant} 的结果未确认；关闭页面或放弃重试不会撤销服务端操作。</p>
        <IrisButton size="sm" disabled={busy() || loading() || !actorRole()} onClick={() => void execute(intent())}>原成员操作重试</IrisButton>
        <IrisButton size="sm" variant="outline" disabled={busy()} onClick={() => {
          if (window.confirm('已刷新核对过服务器状态？放弃本地重试不撤销服务器操作。')) setRetry(undefined)
        }}>放弃成员操作重试</IrisButton>
      </div>}</Show>
      <IrisButton size="sm" variant="outline" disabled={busy() || loading()} onClick={() => void load(after())}>刷新成员核对</IrisButton>
      <Show when={loading()}><p role="status">加载成员…</p></Show>
      <Show when={!loading() && rows().length === 0 && !error()}><p>这一页没有成员。</p></Show>
      <ul class="member-list"><For each={rows()}>{(row) => <li data-member-id={row.participant_id}>
        <div><strong>{row.display_name || row.participant_id.slice(0, 8)}</strong> {row.participant_id === props.participantId ? '（我）' : ''}
          <small>{row.participant_id}</small><span>{row.role} · {row.effective_access ? '具有效访问' : '当前不具有效访问'}</span></div>
        <Show when={mayManage(row)}>
          <label>角色<select aria-label={`${row.display_name}的工作区角色`} value={row.role} disabled={busy() || loading() || Boolean(retry())}
            onChange={(event) => { const next = event.currentTarget.value as WorkspaceRole; event.currentTarget.value = row.role; change(row, next) }}>
            <For each={roles.filter((item) => rank(item) <= rank(actorRole() as WorkspaceRole))}>{(role) => <option value={role} selected={row.role === role}>{role}</option>}</For>
          </select></label>
        </Show>
        <Show when={mayRemove(row)}><IrisButton size="sm" variant="outline" disabled={busy() || loading() || Boolean(retry())}
          onClick={() => void execute(Object.freeze({ workspace: props.workspaceId, participant: row.participant_id, expected: row.role, kind: 'remove' }))}>
          {row.participant_id === props.participantId ? '离开工作区' : '移除工作区成员'}
        </IrisButton></Show>
      </li>}</For></ul>
      <IrisButton size="sm" variant="outline" disabled={busy() || loading() || !after()} onClick={() => void load()}>返回首批成员</IrisButton>
      <IrisButton size="sm" variant="outline" disabled={busy() || loading() || !more()} onClick={() => void load(rows().at(-1)?.participant_id)}>下一批成员</IrisButton>
    </Show>
  </section>
}
