import { createEffect, createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton, IrisInput, IrisSpinner } from '@iris-ui-kit/solid'
import { api, type DirectoryEntry, type Room } from '../../api'
import { directoryPage } from './contracts'

interface DirectoryPanelProps {
  workspaceId: string
  participantId: string
  roomId?: string
  onMembers: (entries: DirectoryEntry[]) => void
  onOpenRoom: (room: Room) => Promise<boolean>
  onViewParticipant?: (id: string) => void
}

export function DirectoryPanel(props: DirectoryPanelProps): JSX.Element {
  const [query, setQuery] = createSignal('')
  const [appliedQuery, setAppliedQuery] = createSignal('')
  const [offset, setOffset] = createSignal(0)
  const [entries, setEntries] = createSignal<DirectoryEntry[]>([])
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [busy, setBusy] = createSignal('')
  let generation = 0
  let disposed = false

  const load = async (search: string, nextOffset: number): Promise<void> => {
    const workspaceId = props.workspaceId
    const attempt = ++generation
    setLoading(true)
    setError('')
    setNotice('')
    setEntries([])
    setAppliedQuery(search)
    setOffset(nextOffset)
    try {
      const result = directoryPage(await api.directory(workspaceId, search, nextOffset))
      if (disposed || attempt !== generation || props.workspaceId !== workspaceId) return
      setEntries(result)
      props.onMembers(result)
    } catch (reason) {
      if (!disposed && attempt === generation && props.workspaceId === workspaceId) {
        setError(reason instanceof Error ? reason.message : '目录加载失败')
      }
    } finally {
      if (!disposed && attempt === generation) setLoading(false)
    }
  }

  createEffect(() => {
    const workspaceId = props.workspaceId
    setQuery('')
    setBusy('')
    if (workspaceId) void load('', 0)
  })
  onCleanup(() => { disposed = true; generation += 1 })

  const openDm = async (entry: DirectoryEntry): Promise<void> => {
    if (busy() || entry.participant_id === props.participantId) return
    const workspaceId = props.workspaceId
    const attempt = generation
    setBusy(entry.participant_id)
    setError('')
    setNotice('')
    try {
      const room = await api.openDm(entry.participant_id)
      if (disposed || attempt !== generation || workspaceId !== props.workspaceId) return
      if (!room || typeof room.id !== 'string' || !room.workspace_id || room.kind !== 'direct') {
        throw new Error('私聊响应格式无效')
      }
      if (!await props.onOpenRoom(room) && !disposed) setNotice('私聊已准备好；为保留草稿，未切换当前房间。')
    } catch (reason) {
      if (!disposed && attempt === generation && workspaceId === props.workspaceId) {
        setError(reason instanceof Error ? reason.message : '无法打开私聊')
      }
    } finally {
      if (!disposed && attempt === generation) setBusy('')
    }
  }

  const addToRoom = async (entry: DirectoryEntry): Promise<void> => {
    const roomId = props.roomId
    if (!roomId || busy()) return
    const workspaceId = props.workspaceId
    const attempt = generation
    if (!window.confirm(`将 ${entry.display_name} 添加至当前房间？这会授予该房间的访问权限。`)) return
    setBusy(entry.participant_id)
    setError('')
    setNotice('')
    try {
      await api.addRoomMember(roomId, entry.participant_id)
      if (!disposed && attempt === generation && workspaceId === props.workspaceId && roomId === props.roomId) {
        setNotice(`已将 ${entry.display_name} 添加至当前房间。`)
      }
    } catch (reason) {
      if (!disposed && attempt === generation && workspaceId === props.workspaceId && roomId === props.roomId) {
        setError(reason instanceof Error ? reason.message : '添加成员失败')
      }
    } finally {
      if (!disposed && attempt === generation) setBusy('')
    }
  }

  return (
    <section class="workspace-section" aria-label="成员目录">
      <h3>成员目录</h3>
      <p class="muted">私聊属于默认工作区，双方需有该工作区的有效访问权限。</p>
      <form class="workspace-form" onSubmit={(event) => { event.preventDefault(); void load(query().trim(), 0) }}>
        <IrisInput aria-label="搜索成员姓名" value={query()} maxlength={128}
          onInput={(event) => setQuery(event.currentTarget.value)} placeholder="搜索姓名" />
        <IrisButton type="submit" size="sm" disabled={loading() || Boolean(busy())}>搜索成员</IrisButton>
      </form>
      <Show when={loading()}><p role="status"><IrisSpinner size="sm" />目录加载中…</p></Show>
      <Show when={error()}>
        <div role="alert" class="feature-error">{error()}
          <IrisButton size="sm" variant="outline" onClick={() => void load(appliedQuery(), offset())}>重试目录</IrisButton>
        </div>
      </Show>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <Show when={!loading() && !error() && entries().length === 0}><p class="muted">未找到成员。</p></Show>
      <ul class="directory-list">
        <For each={entries()}>{(entry) => (
          <li>
            <div><Show when={props.onViewParticipant} fallback={<strong>{entry.display_name}</strong>}>
              <button type="button" class="participant-details-trigger" aria-label={`查看 ${entry.display_name} 的身份详情`} onClick={() => props.onViewParticipant?.(entry.participant_id)}>{entry.display_name}</button>
            </Show><small>{entry.title || entry.kind}</small></div>
            <Show when={entry.participant_id !== props.participantId}>
              <IrisButton size="sm" variant="outline" disabled={Boolean(busy())} onClick={() => void openDm(entry)}
                aria-label={`与 ${entry.display_name} 私聊`}>私聊</IrisButton>
              <Show when={props.roomId}>
                <IrisButton size="sm" variant="ghost" disabled={Boolean(busy())} onClick={() => void addToRoom(entry)}
                  aria-label={`添加 ${entry.display_name} 至当前房间`}>添加至房间</IrisButton>
              </Show>
            </Show>
          </li>
        )}</For>
      </ul>
      <Show when={props.roomId}><p class="muted">添加成员需要当前房间管理权限，最终由服务端确认。</p></Show>
      <div class="feature-actions">
        <IrisButton size="sm" variant="outline" disabled={offset() === 0 || loading() || Boolean(busy())}
          onClick={() => void load(appliedQuery(), Math.max(0, offset() - 50))}>上一页成员</IrisButton>
        <span>第 {Math.floor(offset() / 50) + 1} 页</span>
        <IrisButton size="sm" variant="outline" disabled={entries().length < 50 || loading() || Boolean(busy())}
          onClick={() => void load(appliedQuery(), offset() + 50)}>下一页成员</IrisButton>
      </div>
    </section>
  )
}
