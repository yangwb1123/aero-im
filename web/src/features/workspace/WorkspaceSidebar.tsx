import { createEffect, createSignal, For, on, onCleanup, Show, type Accessor, type JSX } from 'solid-js'
import { IrisBadge, IrisButton, IrisIcon, IrisInput, IrisSpinner } from '@iris-ui-kit/solid'
import type { DirectoryEntry, Room } from '../../api'
import type { NavigationDrawer } from '../../core/ui/createNavigationDrawer'
import { WorkspacePanel } from './WorkspacePanel'
import './navigation.css'

interface WorkspaceSidebarProps {
  participantId: string
  workspaceId: Accessor<string>
  refreshRevision: number
  currentRoom?: Room
  rooms: Room[]
  loading: boolean
  creating: boolean
  creationError?: string
  counts: ReadonlyMap<string, number>
  navigation: NavigationDrawer
  onRefresh: () => void
  onSelectRoom: (id: string) => boolean
  onCreateRoom: (kind: 'group' | 'channel', name: string) => Promise<boolean>
  onSelectWorkspace: (id: string, force?: boolean) => Promise<boolean>
  onOpenRoom: (room: Room) => Promise<boolean>
  onMembers: (entries: DirectoryEntry[]) => void
  onViewParticipant: (id: string, returnFocus?: HTMLElement) => void
}

export function WorkspaceSidebar(props: WorkspaceSidebarProps): JSX.Element {
  const [showNewRoom, setShowNewRoom] = createSignal(false)
  const [name, setName] = createSignal('')
  const [kind, setKind] = createSignal<'group' | 'channel'>('group')
  let disposed = false
  createEffect(on(props.workspaceId, () => { setName(''); setKind('group'); setShowNewRoom(false) }))
  onCleanup(() => { disposed = true })
  const createRoom = async (event: Event): Promise<void> => {
    event.preventDefault()
    if (props.creating) return
    const scope = props.workspaceId()
    const confirmed = await props.onCreateRoom(kind(), name())
    if (confirmed && !disposed && scope === props.workspaceId()) { setName(''); setShowNewRoom(false) }
  }

  return <>
    <Show when={props.navigation.active()}>
      <div class="navigation-backdrop" aria-hidden="true" onPointerDown={() => props.navigation.close()} />
    </Show>
    <aside class="room-sidebar" data-navigation-panel="" id={props.navigation.contentId} ref={props.navigation.setContainer}
      hidden={props.navigation.compact() && !props.navigation.active()} inert={props.navigation.layered()}
      aria-hidden={props.navigation.layered() ? true : undefined} tabindex={-1}
      role={props.navigation.active() && !props.navigation.layered() ? 'dialog' : undefined}
      aria-modal={props.navigation.active() && !props.navigation.layered() ? true : undefined}
      aria-label="工作区与房间" aria-labelledby={props.navigation.compact() ? props.navigation.titleId : undefined}
      data-state={props.navigation.active() ? 'open' : 'closed'}>
      <Show when={props.navigation.compact()}>
        <div class="navigation-heading">
          <h2 id={props.navigation.titleId}>工作区与房间</h2>
          <IrisButton variant="ghost" size="sm" data-navigation-close="" onClick={() => props.navigation.close()}>关闭工作区与房间</IrisButton>
        </div>
      </Show>
      {/* One permanent owner, also while the mobile surface is hidden. */}
      <WorkspacePanel participantId={props.participantId} workspaceId={props.workspaceId} refreshRevision={props.refreshRevision}
        currentRoom={props.currentRoom} onSelectWorkspace={props.onSelectWorkspace} onOpenRoom={async (room) => {
          const selected = await props.onOpenRoom(room)
          if (selected && !disposed) props.navigation.close()
          return selected
        }} onMembers={props.onMembers} onViewParticipant={props.onViewParticipant} />
      <div class="sidebar-heading">
        <div><span class="eyebrow">WORKSPACE</span><h2>房间</h2></div>
        <div class="feature-actions">
          <IrisButton variant="ghost" size="sm" disabled={props.loading} onClick={props.onRefresh}>刷新房间</IrisButton>
          <IrisButton variant="outline" size="sm" aria-label="新建房间" aria-expanded={showNewRoom()}
            onClick={() => setShowNewRoom(!showNewRoom())}><IrisIcon name="plus" size={16} /></IrisButton>
        </div>
      </div>
      <Show when={showNewRoom()}>
        <form class="new-room-form" onSubmit={(event) => void createRoom(event)}>
          <Show when={props.creationError}><p class="feature-error" role="alert">{props.creationError}</p></Show>
          <p class="muted">结果不明时先刷新房间核对；关闭导航不重发，也不撤销可能已执行的创建。</p>
          <IrisInput value={name()} disabled={props.creating} maxlength={128} aria-label="新房间名称" placeholder="房间名称"
            onInput={(event) => setName(event.currentTarget.value)} />
          <select aria-label="新房间类型" value={kind()} disabled={props.creating}
            onChange={(event) => setKind(event.currentTarget.value as 'group' | 'channel')}>
            <option value="group">群组</option><option value="channel">频道</option>
          </select>
          <IrisButton type="submit" size="sm" variant="solid" disabled={props.creating || !props.workspaceId() || !name().trim()}>
            {props.creating ? '创建中…' : '创建'}
          </IrisButton>
        </form>
      </Show>
      <Show when={!props.loading} fallback={<div class="sidebar-state" role="status"><IrisSpinner size="sm" />正在加载房间</div>}>
        <Show when={props.rooms.length > 0} fallback={<div class="sidebar-state">还没有房间</div>}>
          <nav class="room-list" aria-label="房间列表">
            <For each={props.rooms}>{(room) => <button type="button" class="room-item"
              classList={{ active: room.id === props.currentRoom?.id }} aria-current={room.id === props.currentRoom?.id ? 'page' : undefined}
              onClick={() => { if (props.onSelectRoom(room.id)) props.navigation.close() }}>
              <span class="room-icon" aria-hidden="true">{room.kind === 'channel' ? '#' : '◉'}</span>
              <span class="room-copy"><strong>{room.name?.trim() || `${room.kind ?? 'room'} · ${room.id.slice(0, 8)}`}</strong><small>{room.kind ?? 'group'}</small></span>
              <Show when={(props.counts.get(room.id) ?? 0) > 0}><IrisBadge tone="primary" variant="subtle">{props.counts.get(room.id)} 未读</IrisBadge></Show>
            </button>}</For>
          </nav>
        </Show>
      </Show>
    </aside>
  </>
}
