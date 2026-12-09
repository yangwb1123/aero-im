import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Accessor, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisInput,
} from '@iris-ui-kit/solid'
import { api, ApiError, type DirectoryEntry, type Room, type Workspace, type WorkspaceRole } from '../../api'
import { acceptedInvitation, invitationToken, membershipList, workspaceList } from './contracts'
import { DirectoryPanel } from './DirectoryPanel'
import { InvitationPanel } from './InvitationPanel'
import { MemberPanel } from './MemberPanel'
import { AuditPanel } from '../governance/AuditPanel'
import { WorkspaceNotificationPanel } from '../notifications/WorkspaceNotificationPanel'
import { readScopePreference } from '../../core/cache/scope_preference'
import './workspace.css'

interface WorkspacePanelProps {
  participantId: string
  workspaceId: Accessor<string>
  refreshRevision?: number
  currentRoom?: Room
  onSelectWorkspace: (id: string, force?: boolean) => Promise<boolean>
  onOpenRoom: (room: Room) => Promise<boolean>
  onMembers: (entries: DirectoryEntry[]) => void
  onViewParticipant?: (id: string, returnFocus?: HTMLElement) => void
}

export function WorkspacePanel(props: WorkspacePanelProps): JSX.Element {
  const [workspaces, setWorkspaces] = createSignal<Workspace[]>([])
  const [loading, setLoading] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  const [role, setRole] = createSignal<WorkspaceRole | ''>('')
  const [roleError, setRoleError] = createSignal('')
  const [loadError, setLoadError] = createSignal('')
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [name, setName] = createSignal('')
  const [slug, setSlug] = createSignal('')
  const [token, setToken] = createSignal(new URLSearchParams(window.location.hash.slice(1)).get('invite') ?? '')
  const [busy, setBusy] = createSignal(false)
  // Own the conditional computation here: event/async handlers read this prop
  // outside the render owner, so a compiler-created memo in its getter leaks.
  const mutableRoomId = createMemo(() => props.currentRoom?.kind !== 'direct' ? props.currentRoom?.id : undefined)
  let generation = 0
  let roleGeneration = 0
  let disposed = false
  let managementTrigger: HTMLElement | undefined

  const reload = async (preferredId?: string, quiet = false): Promise<void> => {
    const attempt = ++generation
    if (!quiet) setLoading(true)
    setLoadError('')
    try {
      const rows = workspaceList(await api.listWorkspaces())
      if (disposed || attempt !== generation) return
      setWorkspaces(rows)
      const current = props.workspaceId()
      const saved = readScopePreference(props.participantId)?.workspace_id
      const next = preferredId && rows.some((row) => row.id === preferredId) ? preferredId
        : rows.some((row) => row.id === current) ? current
          : saved && rows.some((row) => row.id === saved) ? saved
          : (rows.find((row) => row.id === '00000000000000000000000000') ?? rows[0])?.id ?? ''
      if (next !== current) {
        const force = Boolean(current) && !rows.some((row) => row.id === current)
        if (force) setNotice('工作区访问权限已变化，已清理该工作区的显示缓存。')
        await props.onSelectWorkspace(next, force)
      }
    } catch {
      if (!disposed && attempt === generation) setLoadError('工作区加载失败，请重试。')
    } finally {
      if (!disposed && attempt === generation) setLoading(false)
    }
  }
  onMount(() => { void reload(); if (token()) setOpen(true) })
  createEffect(() => { if ((props.refreshRevision ?? 0) > 0) void reload() })

  const loadRole = async (workspaceId: string, quiet = false): Promise<void> => {
    const attempt = ++roleGeneration
    if (!quiet) setRole('')
    setRoleError('')
    try {
      const member = membershipList([await api.workspaceMembership(workspaceId)], workspaceId)[0]
      if (member.participant_id !== props.participantId) throw new Error('本人有效成员响应无效')
      if (!disposed && attempt === roleGeneration && workspaceId === props.workspaceId() && open()) setRole(member.role)
    } catch (reason) {
      if (!disposed && attempt === roleGeneration) {
        setRole(''); setRoleError('无法确认当前工作区角色，成员与邀请管理暂不可用。')
        if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) void reload(undefined, true)
      }
    }
  }
  createEffect(() => {
    const workspaceId = props.workspaceId()
    const visible = open()
    roleGeneration += 1
    setRole('')
    setRoleError('')
    if (visible && workspaceId) void loadRole(workspaceId)
  })
  let checkingAccess = false
  const recheckAccess = (): void => {
    if (checkingAccess || document.hidden || busy() || loading() || disposed) return
    checkingAccess = true
    const checks = [reload(undefined, true)]
    if (open() && props.workspaceId()) checks.push(loadRole(props.workspaceId(), true))
    void Promise.allSettled(checks).finally(() => { checkingAccess = false })
  }
  const accessTimer = window.setInterval(recheckAccess, 15_000)
  document.addEventListener('visibilitychange', recheckAccess)
  onCleanup(() => { disposed = true; generation += 1; roleGeneration += 1; window.clearInterval(accessTimer); document.removeEventListener('visibilitychange', recheckAccess) })

  const create = async (event: Event): Promise<void> => {
    event.preventDefault()
    if (busy()) return
    if (!name().trim() || new TextEncoder().encode(name().trim()).length > 128 || !/^[a-z0-9-]{1,64}$/.test(slug().trim())) {
      setError('名称必填且不超过 128 UTF-8 字节；标识需为 1–64 位小写字母、数字或连字符。')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = workspaceList([await api.createWorkspace(name(), slug())])[0]
      if (disposed) return
      setName('')
      setSlug('')
      setNotice('工作区已创建；创建者获得 Owner 身份。请创建房间并邀请同事。')
      await reload(result.id)
    } catch (reason) {
      if (!disposed) setError(reason instanceof Error ? reason.message : '创建工作区失败')
    } finally { if (!disposed) setBusy(false) }
  }

  const accept = async (event: Event): Promise<void> => {
    event.preventDefault()
    if (busy()) return
    setError('')
    setNotice('')
    let plaintext: string
    try { plaintext = invitationToken(token()) } catch (reason) {
      setError(reason instanceof Error ? reason.message : '邀请无效')
      return
    }
    setBusy(true)
    try {
      const result = acceptedInvitation(await api.acceptInvitation(plaintext))
      if (disposed) return
      setToken('')
      const url = new URL(window.location.href)
      const fragment = new URLSearchParams(url.hash.slice(1))
      if (fragment.get('invite') === plaintext) {
        fragment.delete('invite')
        url.hash = fragment.toString()
        window.history.replaceState(null, '', url)
      }
      if (result.membership_active) {
        setNotice(result.already_accepted ? '邀请已兑换，当前成员资格有效。' : '已加入工作区。若尚无房间，请联系管理员添加。')
        await reload(result.workspace_id)
      } else {
        setNotice('邀请曾成功兑换，但成员资格已移除；请联系管理员重新邀请。')
        await reload()
      }
    } catch (reason) {
      if (!disposed) setError(reason instanceof Error ? reason.message : '接受邀请失败')
    } finally { if (!disposed) setBusy(false) }
  }

  return (
    <div class="workspace-controls">
      <label class="workspace-label">工作区
        <select aria-label="切换工作区" value={props.workspaceId()} disabled={loading() || busy() || workspaces().length === 0}
          onChange={async (event) => {
            const select = event.currentTarget
            if (!await props.onSelectWorkspace(select.value) && !disposed) select.value = props.workspaceId()
          }}>
          <option value="" disabled>选择工作区</option>
          <For each={workspaces()}>{(workspace) => <option value={workspace.id} selected={workspace.id === props.workspaceId()}>{workspace.name}</option>}</For>
        </select>
      </label>
      <Show when={loadError()}>
        <div class="feature-error" role="alert">{loadError()}
          <IrisButton size="sm" variant="outline" onClick={() => void reload()}>重试工作区</IrisButton>
        </div>
      </Show>
      <Show when={workspaces().find((workspace) => workspace.id === props.workspaceId())}>{(workspace) =>
        <WorkspaceNotificationPanel workspace={workspace()} participantId={props.participantId} onAccessLost={() => {
          setRole(''); void reload(undefined, true)
        }} />
      }</Show>
      <IrisDialog open={open()} onOpenChange={setOpen}>
        <IrisDialogTrigger class="workspace-trigger" data-workspace-management="" ref={(element) => { managementTrigger = element }}>工作区与成员</IrisDialogTrigger>
        <IrisDialogContent class="workspace-dialog">
          <IrisDialogTitle>工作区与成员</IrisDialogTitle>
          <IrisDialogDescription>创建或加入工作区，搜索同事并开始协作。房间与邀请权限均由服务端校验。</IrisDialogDescription>
          <Show when={error()}><p class="feature-error" role="alert">{error()}</p></Show>
          <Show when={notice()}><p role="status">{notice()}</p></Show>
          <section class="workspace-section">
            <h3>加入工作区</h3>
            <form class="workspace-form" onSubmit={(event) => void accept(event)}>
              <IrisInput aria-label="邀请 token 或链接" value={token()} maxlength={2048} placeholder="粘贴邀请 token 或链接"
                onInput={(event) => setToken(event.currentTarget.value)} />
              <IrisButton type="submit" size="sm" disabled={busy() || !token().trim()}>接受邀请</IrisButton>
            </form>
          </section>
          <details class="workspace-section">
            <summary>创建工作区</summary>
            <form class="workspace-form" onSubmit={(event) => void create(event)}>
              <IrisInput aria-label="工作区名称" value={name()} maxlength={128} placeholder="工作区名称"
                onInput={(event) => setName(event.currentTarget.value)} />
              <IrisInput aria-label="工作区标识" value={slug()} maxlength={64} placeholder="如 acme-team"
                onInput={(event) => setSlug(event.currentTarget.value)} />
              <IrisButton type="submit" size="sm" disabled={busy() || !name().trim() || !slug().trim()}>创建工作区</IrisButton>
            </form>
          </details>
          <Show when={props.workspaceId()}>
            <Show when={roleError()}><p class="feature-error" role="alert">{roleError()}</p></Show>
            <Show when={role() === 'owner' || role() === 'admin'}>
              <AuditPanel workspaceId={props.workspaceId()} onAccessLost={() => {
                roleGeneration += 1; setRole(''); setNotice('工作区管理权限已变化，已清理管理数据并重新复检。')
                void reload(undefined, true); void loadRole(props.workspaceId(), true)
              }} />
              <InvitationPanel workspaceId={props.workspaceId()} onAccessLost={() => { setRole(''); setRoleError('当前邀请管理权限已变化；重新打开以复检角色。') }} />
            </Show>
            <Show when={open()}>
              <MemberPanel workspaceId={props.workspaceId()} participantId={props.participantId}
                onRole={(value) => { roleGeneration += 1; setRole(value) }}
                onAccessLost={() => { setRole(''); void reload(undefined, true); void loadRole(props.workspaceId(), true) }} />
              <DirectoryPanel workspaceId={props.workspaceId()} participantId={props.participantId}
                roomId={mutableRoomId()}
                onMembers={props.onMembers} onViewParticipant={props.onViewParticipant ? (id) => { setOpen(false); props.onViewParticipant?.(id, managementTrigger) } : undefined} onOpenRoom={async (room) => {
                  const selected = await props.onOpenRoom(room)
                  if (selected && !disposed) setOpen(false)
                  return selected
                }} />
            </Show>
          </Show>
          <IrisDialogClose class="session-close">关闭</IrisDialogClose>
        </IrisDialogContent>
      </IrisDialog>
    </div>
  )
}
