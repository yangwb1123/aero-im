import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, type Accessor, type JSX } from 'solid-js'
import { IrisBadge, IrisButton, IrisIcon, IrisInput, IrisSpinner } from '@iris-ui-kit/solid'
import type { DirectoryEntry, Room } from '../../api'
import { isUlid } from '../../core/api/validation'
import type { NavigationDrawer } from '../../core/ui/createNavigationDrawer'
import { ChannelDiscoveryPanel } from './ChannelDiscoveryPanel'
import { WorkspacePanel } from './WorkspacePanel'
import { matchesRoom, roomGroup, roomGroups, roomTitle } from './room_navigation'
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
  const [query, setQuery] = createSignal('')
  const [unreadOnly, setUnreadOnly] = createSignal(false)
  const visibleRooms = createMemo(() => props.rooms.filter((room) => matchesRoom(room, query())
    && (!unreadOnly() || (props.counts.get(room.id) ?? 0) > 0)))
  const filtering = (): boolean => !!query().trim() || unreadOnly()
  const hiddenCurrent = createMemo(() => props.rooms.find((room) => room.id === props.currentRoom?.id
    && !visibleRooms().some((visible) => visible.id === room.id)))
  let searchField: HTMLInputElement | undefined
  let nameField: HTMLInputElement | undefined
  let focusedRoom: HTMLButtonElement | undefined
  let focusFrame: number | undefined
  let disposed = false
  createEffect(on(props.workspaceId, () => {
    setName(''); setKind('group'); setShowNewRoom(false); setQuery(''); setUnreadOnly(false)
  }))
  onCleanup(() => { disposed = true; if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame) })
  createEffect(() => {
    void visibleRooms(); void props.loading
    const previous = focusedRoom; const workspace = props.workspaceId()
    // A live unread update may remove the focused row. Keep keyboard users in
    // the same navigation surface without changing their selected conversation.
    if (previous) queueMicrotask(() => {
      if (!disposed && workspace === props.workspaceId() && !previous.isConnected
        && document.activeElement === document.body && searchField?.isConnected
        && (!props.navigation.compact() || props.navigation.active()) && !props.navigation.layered()) searchField.focus()
    })
  })
  const clearFilters = (): void => {
    setQuery(''); setUnreadOnly(false)
    searchField?.focus()
  }
  const openCreate = (): void => {
    setShowNewRoom(true)
    if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame)
    focusFrame = window.requestAnimationFrame(() => {
      focusFrame = undefined
      if (!disposed && nameField?.isConnected && !nameField.closest('[hidden], [inert]')
        && (!props.navigation.compact() || props.navigation.active()) && !props.navigation.layered()) nameField.focus()
    })
  }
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
        <div><span class="eyebrow">团队会话</span><h2>房间</h2></div>
        <div class="feature-actions">
          <IrisButton variant="ghost" size="sm" disabled={props.loading} onClick={props.onRefresh}>刷新房间</IrisButton>
          <IrisButton variant="outline" size="sm" aria-label="新建房间" aria-expanded={showNewRoom()} disabled={!props.workspaceId()}
            onClick={() => { if (showNewRoom()) setShowNewRoom(false); else openCreate() }}><IrisIcon name="plus" size={16} /></IrisButton>
        </div>
      </div>
      <Show when={isUlid(props.workspaceId()) && props.workspaceId()} keyed>{(workspaceId) =>
        <div class="channel-discovery-entry"><ChannelDiscoveryPanel workspaceId={workspaceId}
          rooms={props.rooms} currentRoom={props.currentRoom} roomsLoading={props.loading} onRefreshRooms={props.onRefresh} onSelectRoom={(roomId) => {
            const selected = props.onSelectRoom(roomId)
            if (selected) props.navigation.close()
            return selected
          }} /></div>
      }</Show>
      <Show when={showNewRoom()}>
        <form class="new-room-form" onSubmit={(event) => void createRoom(event)}>
          <Show when={props.creationError}><p class="feature-error" role="alert">{props.creationError}</p></Show>
          <p class="muted">结果不明时先刷新房间核对；关闭导航不重发，也不撤销可能已执行的创建。</p>
          <IrisInput ref={(element) => { nameField = element }} value={name()} disabled={props.creating} maxlength={128} aria-label="新房间名称" placeholder="房间名称"
            onInput={(event) => setName(event.currentTarget.value)} />
          <select aria-label="新房间类型" value={kind()} disabled={props.creating}
            onChange={(event) => setKind(event.currentTarget.value as 'group' | 'channel')}>
            <option value="group">群聊</option><option value="channel">频道</option>
          </select>
          <IrisButton type="submit" size="sm" variant="solid" disabled={props.creating || !props.workspaceId() || !name().trim()}>
            {props.creating ? '创建中…' : '创建'}
          </IrisButton>
        </form>
      </Show>
      <div class="room-filters">
        <IrisInput ref={(element) => { searchField = element }} type="search" aria-label="搜索房间" placeholder="搜索房间名称"
          value={query()} maxlength={128} disabled={!props.workspaceId()} onInput={(event) => setQuery(event.currentTarget.value)} />
        <div class="room-filter-options" role="group" aria-label="筛选房间">
          <button type="button" aria-pressed={!unreadOnly()} onClick={() => setUnreadOnly(false)}>全部</button>
          <button type="button" aria-pressed={unreadOnly()} onClick={() => setUnreadOnly(true)}>未读</button>
          <Show when={filtering()}><button type="button" class="room-filter-clear" onClick={clearFilters}>清除筛选</button></Show>
        </div>
      </div>
      <Show when={!props.loading} fallback={<div class="sidebar-state" role="status"><IrisSpinner size="sm" />正在加载房间</div>}>
        <Show when={props.rooms.length > 0} fallback={<div class="sidebar-state room-empty-state">
          <strong>{props.workspaceId() ? '还没有可显示的房间' : '先选择一个工作区'}</strong>
          <p>{props.workspaceId() ? '创建频道来讨论项目，或在“工作区与成员”中找到同事，开始私聊。' : '在上方“工作区与成员”中创建工作区或接受邀请，开始与团队交流。'}</p>
          <Show when={props.workspaceId()}><IrisButton size="sm" variant="outline" onClick={openCreate}>创建第一个房间</IrisButton></Show>
        </div>}>
          <Show when={hiddenCurrent()}>{(room) => <div class="room-filter-current" role="status">
            <p>正在查看“{roomTitle(room())}”，它未显示在筛选结果中。</p>
            <button type="button" onClick={clearFilters}>显示当前房间</button>
          </div>}</Show>
          <p class="room-filter-summary" role="status" aria-live="polite">{filtering() ? `找到 ${visibleRooms().length} 个房间` : `共 ${props.rooms.length} 个房间`}</p>
          <Show when={visibleRooms().length > 0} fallback={<div class="sidebar-state room-empty-state">
            <strong>{query().trim() ? '没有匹配的房间' : '暂无未读房间'}</strong>
            <p>{query().trim() ? unreadOnly() ? '试试其他名称，或切换到全部房间。' : '试试更短的名称，或清除搜索查看全部房间。' : '当前列表没有未读会话，可以切换到全部继续聊天。'}</p>
            <IrisButton size="sm" variant="outline" onClick={clearFilters}>查看全部房间</IrisButton>
          </div>}>
          <nav class="room-list" aria-label="房间列表">
            <For each={roomGroups}>{(group) => {
              const grouped = createMemo(() => visibleRooms().filter((room) => roomGroup(room).kind === group.kind))
              return <Show when={grouped().length > 0}><section class="room-group" aria-label={group.label}>
                <h3 class="room-group-heading">{group.label}<span>{grouped().length}</span></h3>
                <For each={grouped()}>{(room) => <button type="button" class="room-item"
              classList={{ active: room.id === props.currentRoom?.id }} aria-current={room.id === props.currentRoom?.id ? 'page' : undefined}
              onFocus={(event) => { focusedRoom = event.currentTarget }} onBlur={(event) => { if (event.relatedTarget) focusedRoom = undefined }}
              onClick={() => { if (props.onSelectRoom(room.id)) props.navigation.close() }}>
              <span class="room-icon" aria-hidden="true">{group.icon}</span>
              <span class="room-copy"><strong>{roomTitle(room)}</strong><small>{room.id === props.currentRoom?.id ? '当前会话' : group.label}</small></span>
              <Show when={(props.counts.get(room.id) ?? 0) > 0}><IrisBadge tone="primary" variant="subtle">{props.counts.get(room.id)} 未读</IrisBadge></Show>
                </button>}</For>
              </section></Show>
            }}</For>
          </nav>
          </Show>
        </Show>
      </Show>
    </aside>
  </>
}
