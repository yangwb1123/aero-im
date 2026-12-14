import { createComputed, createMemo, createSignal, on, onCleanup, onMount, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisTextarea,
} from '@iris-ui-kit/solid'
import { ApiError, request } from '../../core/api/http'

interface Visibility {
  workspace_id: string
  room_id: string
  is_private: boolean
  is_archived: boolean
  topic?: string | null
}

function visibility(value: unknown, workspace: string, room: string): Visibility {
  const snapshot = value as Visibility | null
  if (!snapshot || snapshot.workspace_id !== workspace || snapshot.room_id !== room
    || typeof snapshot.is_private !== 'boolean' || typeof snapshot.is_archived !== 'boolean'
    || (snapshot.topic !== undefined && snapshot.topic !== null && typeof snapshot.topic !== 'string')) {
    throw new Error('频道可见性响应无效')
  }
  return snapshot
}

export function ChannelVisibilityPanel(props: { workspace: string; room: string; onTopicChanged?: () => void }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const scope = createMemo(() => `${props.workspace}/${props.room}`)
  createComputed(on(scope, () => setOpen(false), { defer: true }))
  return <IrisDialog open={open()} onOpenChange={setOpen}>
    <IrisDialogTrigger class="workspace-trigger">频道设置</IrisDialogTrigger>
    <IrisDialogContent class="workspace-dialog">
      <IrisDialogTitle>频道设置</IrisDialogTitle>
      <IrisDialogDescription>工作区成员可以发现并加入未归档的公开频道。将频道设为私有后，现有成员仍可访问。</IrisDialogDescription>
      <Show when={open()}><VisibilityControls workspace={props.workspace} room={props.room} onTopicChanged={props.onTopicChanged} /></Show>
      <IrisDialogClose class="session-close">关闭</IrisDialogClose>
    </IrisDialogContent>
  </IrisDialog>
}

const TOPIC_MAX_CHARS = 250

function VisibilityControls(props: { workspace: string; room: string; onTopicChanged?: () => void }): JSX.Element {
  const [snapshot, setSnapshot] = createSignal<Visibility>()
  const [busy, setBusy] = createSignal<'read' | 'write' | 'topic'>()
  const [notice, setNotice] = createSignal('')
  const [error, setError] = createSignal('')
  const [topicDraft, setTopicDraft] = createSignal<string>()
  let active: AbortController | undefined
  onCleanup(() => active?.abort())

  const begin = (kind: 'read' | 'write' | 'topic'): AbortController => {
    active?.abort()
    active = new AbortController()
    setBusy(kind)
    setError('')
    setNotice('')
    return active
  }

  const path = `/api/rooms/${encodeURIComponent(props.room)}/channel`
  const denied = (reason: unknown): boolean => reason instanceof ApiError && [401, 403, 404].includes(reason.status)

  const read = async (controller: AbortController): Promise<Visibility | undefined> => {
    try {
      const result = visibility(await request('GET', path, {
        signal: controller.signal, maxResponseBytes: 8192,
      }), props.workspace, props.room)
      if (controller.signal.aborted) return
      setSnapshot(result)
      return result
    } catch (reason) {
      if (!controller.signal.aborted) {
        setSnapshot(undefined)
        if (denied(reason)) setTopicDraft(undefined)
        setError(denied(reason) ? '当前无法管理此频道。请核对访问权限。' : '无法读取频道设置，请刷新后重试。')
      }
    }
  }

  const load = async (): Promise<void> => {
    if (busy()) return
    const controller = begin('read')
    try { await read(controller) } finally { if (!controller.signal.aborted) setBusy(undefined) }
  }
  onMount(() => void load())

  const save = async (original: Visibility): Promise<void> => {
    if (busy() || snapshot() !== original) return
    const isPrivate = !original.is_private
    if (!window.confirm(isPrivate ? '确认将此频道设为私有？' : '确认将此频道设为公开？')) return
    const controller = begin('write')
    let outcome: 'confirmed' | 'conflict' | 'uncertain' = 'confirmed'
    try {
      try {
        const result = await request<{ updated?: boolean } | null>('PATCH', path, {
          body: { is_private: isPrivate, expected_is_private: original.is_private },
          signal: controller.signal, maxResponseBytes: 8192,
        })
        if (result?.updated !== true) throw new Error('频道可见性未确认')
      } catch (reason) {
        if (controller.signal.aborted) return
        if (denied(reason)) {
          setSnapshot(undefined)
          setTopicDraft(undefined)
          setError('当前无法管理此频道。请核对访问权限。')
          return
        }
        outcome = reason instanceof ApiError && reason.status === 409 ? 'conflict' : 'uncertain'
      }

      if (controller.signal.aborted) return
      const current = await read(controller)
      if (controller.signal.aborted) return
      if (outcome === 'conflict') {
        setNotice('频道可见性已变化。请核对当前状态后重新确认。')
      } else if (outcome === 'uncertain') {
        setNotice(current ? '已重新读取当前可见性。原操作结果未确认，请核对后再决定是否修改。'
          : '原操作结果未确认。请先刷新可见性。')
      } else if (current?.is_private === isPrivate) {
        setNotice('频道可见性已更新。')
      } else {
        setNotice(current ? '已重新读取当前可见性，请核对。' : '服务器已接收修改，请刷新核对当前可见性。')
      }
    } finally {
      if (!controller.signal.aborted) setBusy(undefined)
    }
  }

  const normalizedTopic = (): string | null => (topicDraft() ?? snapshot()?.topic ?? '').trim() || null
  const validTopic = (): boolean => {
    const value = normalizedTopic()
    return value === null || (!value.includes('\0') && Array.from(value).length <= TOPIC_MAX_CHARS)
  }

  const saveTopic = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault()
    const baseline = snapshot()?.topic
    const desired = normalizedTopic()
    if (busy() || baseline === undefined || topicDraft() === undefined || desired === baseline || !validTopic()) return
    const controller = begin('topic')
    let outcome: 'confirmed' | 'conflict' | 'uncertain' = 'confirmed'
    try {
      try {
        const receipt = await request<{ updated?: boolean } | null>('PATCH', path, {
          body: { topic: desired, expected_topic: baseline }, signal: controller.signal, maxResponseBytes: 8192,
        })
        if (receipt?.updated !== true) throw new Error('频道主题未确认')
      } catch (reason) {
        if (controller.signal.aborted) return
        if (denied(reason)) {
          setSnapshot(undefined)
          setTopicDraft(undefined)
          setError('当前无法管理此频道。请核对访问权限。')
          return
        }
        outcome = reason instanceof ApiError && reason.status === 409 ? 'conflict' : 'uncertain'
      }
      const current = await read(controller)
      if (controller.signal.aborted || (!current && topicDraft() === undefined)) return
      if (current) props.onTopicChanged?.()
      if (current?.topic === desired) {
        setTopicDraft(undefined)
        setNotice(outcome === 'confirmed' ? '频道主题已保存。' : '已核对，当前频道主题与提交的内容一致。')
      } else if (outcome === 'conflict' && current) {
        setNotice('频道主题刚被修改。已保留你的草稿，请核对当前主题后再次保存。')
      } else if (outcome === 'uncertain') {
        setNotice('保存结果未确认。请核对当前主题后再决定是否保存。')
      } else {
        setNotice('已收到保存回执，请核对当前主题。')
      }
    } finally {
      if (!controller.signal.aborted) setBusy(undefined)
    }
  }

  return <>
    <Show when={busy()}><p role="status">{busy() === 'read' ? '正在读取频道设置…' : '正在保存并核对频道设置…'}</p></Show>
    <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
    <Show when={notice()}><p role="status">{notice()}</p></Show>
    <Show when={snapshot()}>{(current) => <>
      <p role="status">{current().is_private ? '当前为私有频道' : '当前为公开频道'}</p>
      <Show when={current().is_archived}><p>频道已归档，在取消归档前不会出现在公开频道目录。</p></Show>
    </>}</Show>
    <div class="feature-actions">
      <Show when={snapshot()}>{(current) =>
        <IrisButton type="button" size="sm" disabled={!!busy()} onClick={() => void save(current())}>
          {current().is_private ? '设为公开' : '设为私有'}
        </IrisButton>
      }</Show>
      <IrisButton type="button" size="sm" variant="outline" disabled={!!busy()} onClick={() => void load()}>刷新频道设置</IrisButton>
    </div>
    <Show when={snapshot()?.topic !== undefined}>
      <form class="workspace-section" onSubmit={(event) => void saveTopic(event)}>
        <label for="channel-topic-editor">频道主题</label>
        <IrisTextarea id="channel-topic-editor" rows={2} maxLength={2 * TOPIC_MAX_CHARS}
          value={topicDraft() ?? snapshot()?.topic ?? ''} disabled={!!busy()} onChange={setTopicDraft} />
        <p>当前主题：{snapshot()?.topic ?? '未设置'}</p>
        <Show when={!validTopic()}><p class="feature-error" role="alert">主题最多 {TOPIC_MAX_CHARS} 个字符。</p></Show>
        <div class="feature-actions">
          <IrisButton type="submit" size="sm" disabled={!!busy() || topicDraft() === undefined || !validTopic() || normalizedTopic() === snapshot()?.topic}>保存主题</IrisButton>
          <Show when={topicDraft() !== undefined}>
            <IrisButton type="button" size="sm" variant="outline" disabled={!!busy()} onClick={() => setTopicDraft(undefined)}>放弃主题草稿</IrisButton>
          </Show>
        </div>
      </form>
    </Show>
  </>
}
