import { createSignal, For, onCleanup, onMount, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisInput,
} from '@iris-ui-kit/solid'
import type { Room } from '../../core/api/types'
import { ApiError } from '../../core/api/http'
import { channelDiscoveryApi, channelQuery, MAX_CHANNEL_QUERY_CHARS, VISIBLE_CHANNELS } from './channel_discovery_api'
import { OwnChannelJoinRequest } from './OwnChannelJoinRequest'
import './channel_discovery.css'

export function ChannelDiscoveryPanel(props: {
  workspaceId: string
  rooms: Room[]
  currentRoom?: Room
  roomsLoading: boolean
  onRefreshRooms: () => void
  onSelectRoom: (room: string) => boolean
}): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const member = (room: string): boolean => props.rooms.some((entry) => entry.id === room
    && entry.workspace_id === props.workspaceId && entry.kind === 'channel')
  const currentChannel = (): string | undefined => {
    const current = props.currentRoom
    if (current?.kind === 'channel' && current.workspace_id === props.workspaceId && member(current.id)) return current.id
  }
  const select = (room: string): void => {
    if (member(room) && props.onSelectRoom(room)) setOpen(false)
  }

  return <IrisDialog open={open()} onOpenChange={setOpen}>
    <IrisDialogTrigger asChild><IrisButton variant="outline" size="sm">发现频道</IrisButton></IrisDialogTrigger>
    <IrisDialogContent class="workspace-dialog channel-discovery">
      <IrisDialogTitle>发现频道</IrisDialogTitle>
      <IrisDialogDescription>浏览当前工作区的公开频道，或用已知的频道 ID 提交加入申请。</IrisDialogDescription>
      <Show when={open()}>
        <Show when={currentChannel()}>{(room) => <label class="channel-id-share">
          当前频道 ID
          <IrisInput aria-label="当前频道 ID" readOnly value={room()} onFocus={(event) => event.currentTarget.select()} />
        </label>}</Show>
        <PublicChannelDirectory workspaceId={props.workspaceId} member={member} roomsLoading={props.roomsLoading}
          onRefreshRooms={props.onRefreshRooms} onSelectRoom={select} />
        <OwnChannelJoinRequest workspaceId={props.workspaceId} member={member} roomsLoading={props.roomsLoading}
          onRefreshRooms={props.onRefreshRooms} onSelectRoom={select} />
      </Show>
      <IrisDialogClose class="session-close">关闭</IrisDialogClose>
    </IrisDialogContent>
  </IrisDialog>
}

function PublicChannelDirectory(props: {
  workspaceId: string
  member: (room: string) => boolean
  roomsLoading: boolean
  onRefreshRooms: () => void
  onSelectRoom: (room: string) => void
}): JSX.Element {
  const [query, setQuery] = createSignal('')
  const [channels, setChannels] = createSignal<Room[]>()
  const [loading, setLoading] = createSignal(false)
  const [joining, setJoining] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [error, setError] = createSignal('')
  let searchController: AbortController | undefined
  let joinController: AbortController | undefined
  onCleanup(() => { searchController?.abort(); joinController?.abort() })

  const load = async (): Promise<void> => {
    if (joining()) return
    let name: string
    try { name = channelQuery(query()) } catch (reason) {
      setError((reason as Error).message)
      return
    }
    searchController?.abort()
    const controller = new AbortController()
    searchController = controller
    setLoading(true)
    setChannels(undefined)
    setError('')
    try {
      const rows = await channelDiscoveryApi.list(props.workspaceId, name, controller.signal)
      if (!controller.signal.aborted) setChannels(rows)
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof ApiError && reason.status === 413
        ? '公开频道结果较多，请输入更具体的频道名称。' : '无法读取当前工作区的公开频道，请重试。')
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }
  onMount(() => void load())

  const join = async (room: Room): Promise<void> => {
    if (loading() || joining() || props.roomsLoading || props.member(room.id)) return
    const controller = new AbortController()
    joinController = controller
    setJoining(room.id)
    setError('')
    setNotice('')
    try {
      await channelDiscoveryApi.join(room.id, controller.signal)
      if (controller.signal.aborted) return
      setNotice(`已加入“${room.name || '未命名频道'}”。`)
      props.onRefreshRooms()
    } catch (reason) {
      if (controller.signal.aborted) return
      if (reason instanceof ApiError && [401, 403, 404, 409].includes(reason.status)) {
        setChannels(undefined)
        setError('当前无法加入该频道。请重新搜索，核对频道及访问权限。')
      } else {
        setError('加入结果未确认。请核对会话列表，或手动再次加入。')
      }
      props.onRefreshRooms()
    } finally {
      if (!controller.signal.aborted) setJoining('')
    }
  }

  return <section class="workspace-section" aria-label="公开频道">
    <h3>公开频道</h3>
    <form class="workspace-form" onSubmit={(event) => { event.preventDefault(); void load() }}>
      <IrisInput type="search" aria-label="搜索公开频道" placeholder="搜索公开频道名称" value={query()} maxlength={MAX_CHANNEL_QUERY_CHARS * 2}
        onInput={(event) => setQuery(event.currentTarget.value)} />
      <IrisButton type="submit" size="sm" disabled={!!joining()}>搜索</IrisButton>
    </form>
    <Show when={loading()}><p role="status">正在读取公开频道…</p></Show>
    <Show when={notice()}><p role="status">{notice()}</p></Show>
    <Show when={error()}><p class="feature-error" role="alert">{error()}</p></Show>
    <Show when={notice() || (error() && channels())}>
      <IrisButton type="button" size="sm" variant="outline" disabled={props.roomsLoading || !!joining()}
        onClick={props.onRefreshRooms}>刷新会话列表</IrisButton>
    </Show>
    <Show when={channels()}>{(rows) => <>
      <Show when={rows().length === 0}><p>没有匹配的公开频道。</p></Show>
      <Show when={rows().length > VISIBLE_CHANNELS}><p>仅显示前 {VISIBLE_CHANNELS} 个频道。可按名称缩小搜索范围。</p></Show>
      <ul class="directory-list">
        <For each={rows().slice(0, VISIBLE_CHANNELS)}>{(room) => <li data-discovery-channel={room.id}>
          <div><strong id={`discover-name-${room.id}`}>{room.name || '未命名频道'}</strong></div>
          <Show when={props.member(room.id)} fallback={
            <IrisButton type="button" size="sm" variant="outline" disabled={!!joining() || props.roomsLoading}
              aria-describedby={`discover-name-${room.id}`}
              onClick={() => void join(room)}>{joining() === room.id ? '正在加入…' : '加入频道'}</IrisButton>
          }>
            <IrisButton type="button" size="sm" variant="outline" aria-describedby={`discover-name-${room.id}`}
              onClick={() => props.onSelectRoom(room.id)}>打开频道</IrisButton>
          </Show>
        </li>}</For>
      </ul>
    </>}</Show>
  </section>
}
