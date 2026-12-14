import { createComputed, createSignal, createUniqueId, For, on, onCleanup, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription, IrisDialogTitle,
  IrisDialogTrigger, IrisInput,
} from '@iris-ui-kit/solid'
import { ApiError } from '../../core/api/http'
import { isUlid } from '../../core/api/validation'
import {
  normalizeWorkspaceSearch, workspaceSearchApi, WORKSPACE_SEARCH_QUERY_MAX,
  type WorkspaceSearchHit, type WorkspaceSearchPage, type WorkspaceSearchScope,
} from './workspaceSearchApi'
import './research.css'

export interface WorkspaceSearchTarget {
  workspaceId: string
  roomId: string
  messageId: string
}

interface WorkspaceSearchRequest extends WorkspaceSearchScope {
  query: string
  cursor?: string
}

export function WorkspaceSearchPanel(props: {
  participantId: string
  workspaceId: string
  roomName?: (roomId: string) => string
  onLocate: (target: WorkspaceSearchTarget, origin: HTMLButtonElement, stillActive: () => boolean) => Promise<boolean>
}): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [draft, setDraft] = createSignal('')
  const [loading, setLoading] = createSignal(false)
  const [locating, setLocating] = createSignal(false)
  const [error, setError] = createSignal('')
  const [retry, setRetry] = createSignal<WorkspaceSearchRequest>()
  const [page, setPage] = createSignal<{ input: WorkspaceSearchRequest; result: WorkspaceSearchPage }>()
  let revision = 0
  let read: AbortController | undefined

  const scope = (): WorkspaceSearchScope => ({ participantId: props.participantId, workspaceId: props.workspaceId })
  const scopeValid = (): boolean => isUlid(props.participantId) && isUlid(props.workspaceId)
  const active = (attempt: number, intent: WorkspaceSearchScope): boolean => open() && attempt === revision
    && props.participantId === intent.participantId && props.workspaceId === intent.workspaceId
  const setVisibility = (visible: boolean): void => {
    revision += 1
    read?.abort()
    read = undefined
    setPage(undefined); setRetry(undefined); setDraft(''); setError('')
    setLoading(false); setLocating(false); setOpen(visible)
  }
  createComputed(on([() => props.participantId, () => props.workspaceId], () => setVisibility(false), { defer: true }))
  onCleanup(() => { revision += 1; read?.abort() })

  const load = async (intent: WorkspaceSearchRequest): Promise<void> => {
    if (!active(revision, intent) || !scopeValid() || loading() || locating()) return
    const attempt = ++revision
    const controller = new AbortController()
    read = controller
    setPage(undefined); setError(''); setRetry(undefined); setLoading(true)
    try {
      const result = await workspaceSearchApi.page(intent, intent.query, intent.cursor, controller.signal)
      if (active(attempt, intent)) setPage({ input: intent, result })
    } catch (reason) {
      if (!active(attempt, intent)) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) {
        setDraft(''); setError('当前账户无法搜索此工作区。')
      } else {
        setRetry(intent)
        setError(reason instanceof ApiError && reason.status === 409
          ? '搜索结果刚刚发生变化，请重试。'
          : reason instanceof Error ? reason.message : '搜索失败。')
      }
    } finally {
      if (read === controller) read = undefined
      if (active(attempt, intent)) setLoading(false)
    }
  }

  const search = (event: Event): void => {
    event.preventDefault()
    const raw = draft()
    const query = normalizeWorkspaceSearch(raw)
    if (!query || locating() || loading()) return
    if ([...raw].length > WORKSPACE_SEARCH_QUERY_MAX) {
      setError(`查询不能超过 ${WORKSPACE_SEARCH_QUERY_MAX} 个字符。`)
      return
    }
    void load({ ...scope(), query })
  }

  const locate = async (hit: WorkspaceSearchHit, origin: HTMLButtonElement): Promise<void> => {
    const current = page()
    const attempt = revision
    if (!current || locating() || loading() || !current.result.hits.includes(hit)) return
    const stillActive = (): boolean => active(attempt, current.input) && page() === current && origin.isConnected
    if (!stillActive()) return
    setLocating(true); setError('')
    try {
      const opened = await props.onLocate({
        workspaceId: current.input.workspaceId, roomId: hit.roomId, messageId: hit.id,
      }, origin, stillActive)
      if (!stillActive()) return
      if (!opened) {
        setError('无法打开原消息。消息可能已不可用，或已取消切换。')
        return
      }
      void workspaceSearchApi.recordClick(current.result.impression, hit.id).catch(() => undefined)
      setVisibility(false)
    } catch (reason) {
      if (!stillActive()) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) setPage(undefined)
      setError('原消息不可访问，请重新搜索。')
    } finally {
      if (active(attempt, current.input)) setLocating(false)
    }
  }

  return <IrisDialog open={open()} onOpenChange={setVisibility}>
    <IrisDialogTrigger class="session-trigger" disabled={!scopeValid()}>搜索工作区</IrisDialogTrigger>
    <IrisDialogContent class="feature-dialog research-dialog workspace-search-dialog">
      <IrisDialogTitle>搜索工作区</IrisDialogTitle>
      <IrisDialogDescription>搜索当前工作区中可访问的房间。可用 in:房间ID 或 from:成员ID 缩小范围。</IrisDialogDescription>
      <form class="workspace-form" onSubmit={search}>
        <IrisInput aria-label="搜索工作区消息" value={draft()} maxlength={2 * WORKSPACE_SEARCH_QUERY_MAX}
          onInput={(event) => setDraft(event.currentTarget.value)} />
        <IrisButton type="submit" size="sm" disabled={loading() || locating() || !normalizeWorkspaceSearch(draft())}>搜索工作区消息</IrisButton>
      </form>
      <Show when={loading()}><p role="status">正在搜索工作区…</p></Show>
      <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
      <Show when={retry()}>{(intent) => <IrisButton type="button" size="sm" onClick={() => void load(intent())}>重试此页</IrisButton>}</Show>
      <Show when={page()} keyed>{(current) => <>
        <Show when={current.result.hits.length === 0}><p role="status">当前页没有匹配消息。</p></Show>
        <ul class="research-results">
          <For each={current.result.hits}>{(hit) => {
            const label = createUniqueId()
            return <li data-workspace-search-result-id={hit.id} data-workspace-search-room-id={hit.roomId}>
              <strong id={`${label}-room`}>{props.roomName?.(hit.roomId) || `房间 ${hit.roomId}`}</strong>
              <p id={`${label}-preview`}>{hit.preview}</p>
              <time dateTime={hit.createdAt}>{new Date(hit.createdAt).toLocaleString('zh-CN')}</time>
              <IrisButton type="button" size="sm" variant="outline" disabled={locating()} aria-describedby={`${label}-room ${label}-preview`}
                onClick={(event) => {
                  if (event.currentTarget instanceof HTMLButtonElement) void locate(hit, event.currentTarget)
                }}>打开原消息</IrisButton>
            </li>
          }}</For>
        </ul>
        <div class="feature-actions">
          <Show when={current.input.cursor}><IrisButton type="button" size="sm" variant="outline" disabled={locating()}
            onClick={() => void load({ ...current.input, cursor: undefined })}>返回第一页</IrisButton></Show>
          <Show when={current.result.nextCursor}>{(cursor) => <IrisButton type="button" size="sm" variant="outline" disabled={locating()}
            onClick={() => void load({ ...current.input, cursor: cursor() })}>下一页</IrisButton>}</Show>
        </div>
      </>}</Show>
      <IrisDialogClose class="session-trigger">关闭</IrisDialogClose>
    </IrisDialogContent>
  </IrisDialog>
}
