import { createEffect, createSignal, createUniqueId, For, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { api, ApiError } from '../../api'
import { checkedMemberPage, type RoomMemberIdentity, type RoomMemberPage } from '../collaboration/api'
import { MAX_ATTACHMENTS } from './createAttachmentQueue'

// The server accepts up to 50 message blocks. Reserve space for the text and
// attachment queue even when a draft currently has neither.
const MAX_MENTIONS = 50 - 1 - MAX_ATTACHMENTS

const memberName = (member: RoomMemberIdentity): string => member.display_name.trim() || member.id.slice(0, 8)

export function ComposerMentions(props: {
  scope: string; roomId: string; members: readonly RoomMemberIdentity[]
  onChange: (members: readonly RoomMemberIdentity[]) => void
  onAccessLost: (roomId: string, reason: ApiError) => void
}): JSX.Element {
  const panelId = createUniqueId()
  const [open, setOpen] = createSignal(false)
  const [page, setPage] = createSignal<RoomMemberPage>()
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  let controller: AbortController | undefined

  const close = (): void => {
    controller?.abort()
    controller = undefined
    setOpen(false); setPage(undefined); setLoading(false); setError('')
  }
  createEffect(() => { void props.scope; close() })
  onCleanup(() => controller?.abort())

  const load = async (after: string | null): Promise<void> => {
    controller?.abort()
    const request = new AbortController()
    controller = request
    const roomId = props.roomId
    const scope = props.scope
    const current = (): boolean => controller === request && !request.signal.aborted && props.scope === scope && open()
    setPage(undefined); setLoading(true); setError('')
    try {
      const result = await api.listRoomMembers(roomId, after, request.signal)
      if (current()) setPage(checkedMemberPage(result, roomId, after))
    } catch (reason) {
      if (!current()) return
      if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
        close()
        props.onAccessLost(roomId, reason)
      } else setError('无法读取房间成员，请重新读取。')
    } finally {
      if (current()) setLoading(false)
    }
  }

  const toggle = (): void => {
    if (open()) close()
    else {
      setOpen(true)
      void load(null)
    }
  }
  const add = (candidate: RoomMemberIdentity): void => {
    const selected = props.members
    if (!open() || page()?.room_id !== props.roomId || !page()?.members.includes(candidate)
      || selected.length >= MAX_MENTIONS || selected.some((member) => member.id === candidate.id)) return
    props.onChange([...selected, candidate])
  }

  return <div class="composer-mentions">
    <IrisButton type="button" size="sm" variant="ghost" aria-expanded={open()} aria-controls={panelId}
      disabled={!props.roomId} onClick={toggle}>{open() ? '关闭成员选择' : '@ 提及成员'}</IrisButton>
    <Show when={props.members.length}>
      <ul class="composer-mention-selection" aria-label="已提及成员"><For each={props.members}>{(member) => <li>
        <IrisButton type="button" size="sm" variant="ghost" aria-label={`移除提及 ${memberName(member)} · ${member.id.slice(-6)}`}
          onClick={() => props.onChange(props.members.filter((selected) => selected.id !== member.id))}>@{memberName(member)} ×</IrisButton>
      </li>}</For></ul>
    </Show>
    <Show when={open()}><section id={panelId} class="composer-member-picker" aria-label="选择要提及的房间成员">
      <Show when={loading()}><p role="status">正在读取房间成员…</p></Show>
      <Show when={error()}><p role="alert">{error()}</p></Show>
      <Show when={page()}>{(current) => <Show when={current().members.length} fallback={<p>本页暂无可选成员。</p>}>
        <ul class="composer-member-options"><For each={current().members}>{(candidate) => <li>
          <IrisButton type="button" size="sm" variant="outline"
            disabled={props.members.length >= MAX_MENTIONS || props.members.some((member) => member.id === candidate.id)}
            onClick={() => add(candidate)}>提及 {memberName(candidate)} · {candidate.id.slice(-6)}</IrisButton>
        </li>}</For></ul>
      </Show>}</Show>
      <div class="composer-mention-actions">
        <IrisButton type="button" size="sm" variant="ghost" disabled={loading()} onClick={() => { void load(null) }}>重新读取成员首页</IrisButton>
        <IrisButton type="button" size="sm" variant="ghost" disabled={!page()?.next_after || loading()}
          onClick={() => { const after = page()?.next_after; if (after) void load(after) }}>成员下一页</IrisButton>
      </div>
      <Show when={props.members.length >= MAX_MENTIONS}><p role="status">每条消息最多提及 {MAX_MENTIONS} 位成员。</p></Show>
    </section></Show>
  </div>
}
