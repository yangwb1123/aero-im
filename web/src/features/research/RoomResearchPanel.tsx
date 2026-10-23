import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisInput,
} from '@iris-ui-kit/solid'
import { api, ApiError } from '../../api'
import { isUlid } from '../../core/api/validation'
import { replyPreview } from '../../message_format'
import {
  SAVED_SEARCH_NAME_MAX, SAVED_SEARCH_PAGE_LIMIT, SAVED_SEARCH_QUERY_MAX,
  savedSearchCreated, savedSearchDeleted, savedSearchMonitorReceipt, savedSearchPage, savedSearchReceiptOverflow,
  type AiAnswer, type SavedSearch, type SearchMode, type SearchResponse,
} from './api'
import './research.css'

type AiIntent = { kind: 'ask' | 'summary' | 'search'; roomId: string; question: string; mode: SearchMode; id: string }
type SavedIntent = Readonly<{ kind: 'delete'; id: string; name: string }>
  | Readonly<{ kind: 'monitor'; id: string; name: string; enabled: boolean }>
type CreateIntent = Readonly<{ name: string; query: string }>
type MonitorConfirmation = Readonly<{ id: string; enabled: boolean }>

const charCount = (value: string): number => [...value].length

export function RoomResearchPanel(props: {
  roomId: string
  workspaceId?: string | null
  participantId: string
  onLocate: (id: string) => Promise<boolean>
  onAccessLost?: (room: string, error: ApiError) => void
}): JSX.Element {
  const roomId = createMemo(() => props.roomId)
  const workspaceId = createMemo(() => props.workspaceId ?? '')
  const savedScopeValid = createMemo(() => isUlid(roomId()) && isUlid(workspaceId()) && isUlid(props.participantId))
  const [open, setOpen] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [mode, setMode] = createSignal<SearchMode>('fts')
  const [question, setQuestion] = createSignal('')
  const [results, setResults] = createSignal<SearchResponse['results']>([])
  const [answer, setAnswer] = createSignal<AiAnswer | null>(null)
  const [summary, setSummary] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [searched, setSearched] = createSignal(false)
  const [error, setError] = createSignal('')
  const [retry, setRetry] = createSignal<AiIntent | null>(null)
  const [savedName, setSavedName] = createSignal('')
  const [savedRows, setSavedRows] = createSignal<SavedSearch[]>([])
  const [savedBefore, setSavedBefore] = createSignal<string>()
  const [savedLoading, setSavedLoading] = createSignal(false)
  const [savedWriting, setSavedWriting] = createSignal(false)
  const [savedAccess, setSavedAccess] = createSignal(false)
  const [savedError, setSavedError] = createSignal('')
  const [savedNotice, setSavedNotice] = createSignal('')
  const [savedPending, setSavedPending] = createSignal<SavedIntent>()
  const [createUnknown, setCreateUnknown] = createSignal(false)
  const [monitorConfirmed, setMonitorConfirmed] = createSignal<MonitorConfirmation>()
  let scope = 0
  let aiAttempt = 0
  let disposed = false
  let readSlot: AbortController | undefined
  let writeSlot: AbortController | undefined

  const inScope = (epoch: number, room: string, workspace: string, actor: string): boolean =>
    !disposed && open() && scope === epoch && roomId() === room && workspaceId() === workspace
    && props.participantId === actor
  const inAi = (epoch: number, attempt: number, room: string, workspace: string, actor: string): boolean =>
    inScope(epoch, room, workspace, actor) && aiAttempt === attempt
  const clearAi = (): void => {
    aiAttempt += 1
    setResults([]); setAnswer(null); setSummary(''); setError(''); setBusy(false); setSearched(false); setRetry(null)
  }
  const clearMonitor = (id: string): void => {
    if (monitorConfirmed()?.id === id) setMonitorConfirmed(undefined)
  }
  const clearSaved = (): void => {
    readSlot?.abort(); writeSlot?.abort(); readSlot = undefined; writeSlot = undefined
    setSavedRows([]); setSavedBefore(undefined); setSavedLoading(false); setSavedWriting(false); setSavedAccess(false)
    setSavedError(''); setSavedNotice(''); setSavedPending(undefined); setCreateUnknown(false); setMonitorConfirmed(undefined)
  }
  const resetScope = (): void => {
    scope += 1
    clearAi(); clearSaved()
    setQuery(''); setQuestion(''); setSavedName('')
  }
  // One cleanup path for close, room/workspace/account switch, unmount and a
  // final 401/403. It aborts reads/writes and fences late results by generation.
  const lost = (reason: ApiError): void => {
    const room = roomId()
    resetScope(); setOpen(false)
    props.onAccessLost?.(room, reason)
  }
  const visibility = (value: boolean): void => { resetScope(); setOpen(value) }
  createEffect(() => {
    void roomId(); void workspaceId(); void props.participantId
    untrack(() => { resetScope(); setOpen(false) })
  })
  onCleanup(() => { disposed = true; scope += 1; aiAttempt += 1; readSlot?.abort(); writeSlot?.abort() })

  const loadSaved = async (before?: string, quiet = false): Promise<SavedSearch[] | null> => {
    if (!open() || disposed) return null
    if (!savedScopeValid()) return null
    if (writeSlot) { setSavedNotice('上一次写入正在结束；结束后再核对列表。'); return null }
    const epoch = scope; const room = roomId(); const workspace = workspaceId(); const actor = props.participantId
    readSlot?.abort()
    const controller = new AbortController(); readSlot = controller
    const active = (): boolean => inScope(epoch, room, workspace, actor) && !controller.signal.aborted
    setSavedLoading(true); setMonitorConfirmed(undefined)
    if (!quiet) {
      setSavedRows([]); setSavedBefore(undefined); setSavedAccess(false); setSavedError(''); setSavedNotice('')
    }
    try {
      const value = await api.listSavedSearches(workspace, before, controller.signal)
      if (!active()) return null
      const rows = savedSearchPage(value, workspace, actor)
      setSavedRows(rows); setSavedBefore(before); setSavedAccess(true); setSavedError('')
      return rows
    } catch (reason) {
      if (!active()) return null
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) { lost(reason); return null }
      setSavedRows([]); setSavedBefore(undefined); setSavedAccess(false)
      setSavedError(reason instanceof ApiError && reason.status === 404
        ? '保存搜索工作区不可读取；不能据此推断整个房间失权，请重新核对。'
        : reason instanceof Error ? reason.message : '保存搜索读取失败或响应无效，请显式刷新。')
      return null
    } finally {
      if (readSlot === controller) readSlot = undefined
      if (active()) setSavedLoading(false)
    }
  }
  createEffect(() => {
    if (open()) untrack(() => { void loadSaved(undefined) })
  })

  const search = (event: Event): void => {
    event.preventDefault()
    const text = query().trim()
    if (busy() || !text) return
    if (charCount(text) > SAVED_SEARCH_QUERY_MAX) { setError(`查询不超过 ${SAVED_SEARCH_QUERY_MAX} 个字符`); return }
    setResults([]); setSearched(false)
    void runAi({ kind: 'search', roomId: roomId(), question: text, mode: mode(), id: crypto.randomUUID() })
  }
  const runAi = async (intent: AiIntent): Promise<void> => {
    if (busy() || intent.roomId !== roomId()) return
    const epoch = scope; const attempt = ++aiAttempt
    const room = intent.roomId; const workspace = workspaceId(); const actor = props.participantId
    const active = (): boolean => inAi(epoch, attempt, room, workspace, actor)
    setBusy(true); setError(''); setRetry(null)
    try {
      if (intent.kind === 'search') {
        const value = await api.searchRoom(intent.roomId, intent.question, intent.mode, intent.id)
        if (!active()) return
        if (!value || !Array.isArray(value.results) || value.results.length > 30
          || !value.results.every((hit) => hit && Number.isFinite(hit.score) && hit.message
            && hit.message.room_id === intent.roomId && typeof hit.message.id === 'string' && Array.isArray(hit.message.blocks))) {
          throw new Error('搜索结果无效或来自其他房间')
        }
        setResults(value.results.filter((hit) => !hit.message.deleted_at && !hit.message.recalled_at))
        setSearched(true)
      } else if (intent.kind === 'summary') {
        const value = await api.summarizeRoom(intent.roomId, intent.id)
        if (!active()) return
        if (typeof value?.summary !== 'string' || value.summary.length > 128000) throw new Error('摘要响应无效')
        setSummary(value.summary)
      } else {
        const value = await api.askRoom(intent.roomId, intent.question, intent.id)
        if (!active()) return
        if (typeof value?.answer !== 'string' || value.answer.length > 128000 || !Array.isArray(value.citations)
          || value.citations.length > 100 || !value.citations.every((id) => typeof id === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) {
          throw new Error('问答响应或引用格式无效')
        }
        setAnswer(value)
      }
    } catch (reason) {
      if (!active()) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) { lost(reason); return }
      setError(reason instanceof Error ? reason.message : 'AI 请求失败')
      // Uncertain transport/5xx can replay the same provider operation, never mint a second paid ID.
      if (!(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500 || reason.status === 429) setRetry(intent)
    } finally { if (active()) setBusy(false) }
  }
  const startAi = (kind: 'ask' | 'summary'): void => {
    if (busy()) return
    if (kind === 'ask' && (!question().trim() || question().length > 4000)) {
      setError('问题必填且不超过 4000 个字符'); return
    }
    setAnswer(null); setSummary('')
    void runAi({ kind, roomId: roomId(), question: question().trim(), mode: mode(), id: crypto.randomUUID() })
  }
  const locate = async (id: string): Promise<void> => {
    if (busy()) return
    const epoch = scope; const room = roomId(); const workspace = workspaceId(); const actor = props.participantId
    const active = (): boolean => inScope(epoch, room, workspace, actor)
    setBusy(true); setError('')
    try {
      const located = await props.onLocate(id)
      if (!active()) return
      if (located) visibility(false)
      else setError('无法定位原消息：访问权限或消息状态已变化。')
    } catch (reason) {
      if (!active()) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) { lost(reason); return }
      setError(reason instanceof ApiError && reason.status === 404
        ? '原消息不可见（可能已删除或不属于当前房间）；未据此判断整个房间失权。'
        : '原消息加载失败，请重试')
    }
    finally { if (active()) setBusy(false) }
  }

  const intentDescription = (intent: SavedIntent): string => intent.kind === 'delete'
    ? `原删除：${intent.name}（${intent.id}）`
    : `原监控：${intent.name}（${intent.id}）→ ${intent.enabled ? '启用' : '停用'}`
  const intentRetryLabel = (intent: SavedIntent): string => intent.kind === 'delete' ? '重试原删除' : '重试原监控设置'
  const savedBlocked = (): boolean => savedWriting() || savedLoading() || !!savedPending() || !savedAccess()
  const createSaved = (event: Event): void => {
    event.preventDefault()
    if (!savedScopeValid() || savedBlocked()) return
    const name = savedName().trim()
    const text = query().trim()
    if (!name || charCount(name) > SAVED_SEARCH_NAME_MAX) {
      setSavedError(`保存名称必填且不超过 ${SAVED_SEARCH_NAME_MAX} 个字符`); return
    }
    if (!text || charCount(text) > SAVED_SEARCH_QUERY_MAX) {
      setSavedError(`保存查询必填且不超过 ${SAVED_SEARCH_QUERY_MAX} 个字符`); return
    }
    if (createUnknown() && !window.confirm('上一次保存结果未确认。再次保存会新建另一条记录，服务器没有创建幂等键。继续？')) return
    setSavedError(''); setSavedNotice('')
    void executeCreate(Object.freeze({ name, query: text }))
  }
  const executeCreate = async (intent: CreateIntent): Promise<void> => {
    if (!savedScopeValid() || savedWriting() || writeSlot) return
    const epoch = scope; const room = roomId(); const workspace = workspaceId(); const actor = props.participantId
    const controller = new AbortController(); writeSlot = controller
    const active = (): boolean => inScope(epoch, room, workspace, actor) && !controller.signal.aborted
    setSavedWriting(true); setSavedError(''); setSavedNotice(''); setCreateUnknown(false)
    let created: SavedSearch | undefined
    let uncertain = false
    let overflow = false
    try {
      const value = await api.createSavedSearch(workspace, intent.name, intent.query, controller.signal)
      if (!active()) return
      created = savedSearchCreated(value, workspace, actor, intent.name, intent.query)
      setSavedName('')
      setSavedNotice(`服务器已确认保存搜索 ${created.id}。`)
    } catch (reason) {
      if (!active()) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) { lost(reason); return }
      if (savedSearchReceiptOverflow(reason)) {
        uncertain = true
        overflow = true
        setCreateUnknown(true)
        setSavedError('保存请求可能已提交，但成功回执超过客户端读取上限；结果未确认。')
      } else if (reason instanceof ApiError && [400, 404, 409, 413, 422].includes(reason.status)) {
        setSavedError(reason.message || '保存搜索被服务器拒绝'); return
      } else {
        uncertain = true
        setCreateUnknown(true)
        setSavedError(reason instanceof Error ? reason.message : '保存搜索结果未确认')
      }
      setSavedNotice('结果未确认；不会自动再次保存。核对列表不能证明记录是否由本次提交创建。')
    } finally {
      if (writeSlot === controller) writeSlot = undefined
      if (active()) setSavedWriting(false)
    }
    if (!active()) return
    if (created) {
      await loadSaved(undefined, true)
      if (active()) setSavedNotice(`服务器已确认保存搜索 ${created.id}；列表已核对到最新页。`)
    } else if (uncertain) {
      const rows = await loadSaved(undefined, true)
      if (!active()) return
      const found = rows?.find((row) => row.name === intent.name && row.query === intent.query)
      // The quiet reconcile clears the error slot; keep the overflow branch
      // visible so the user can distinguish it from a generic ambiguous result.
      const overflowHint = overflow ? '成功回执超过客户端读取上限；' : ''
      setSavedNotice(rows === null
        ? `${overflowHint}保存结果仍不明；一次列表核对也未成功，不能自动重发。`
        : found
          ? `${overflowHint}已核对一次最新页：存在同名同查询记录 ${found.id}，但这不能证明是本次提交；未自动重发。`
          : `${overflowHint}已核对一次最新页：未找到同名同查询记录，也不能证明未提交；未自动重发。`)
    }
  }
  const requestDelete = (row: SavedSearch): void => {
    if (savedBlocked() || !savedRows().some((item) => item.id === row.id)) return
    if (!window.confirm(`删除保存搜索“${row.name}”（${row.id}）？只删除保存项，不删除消息；结果不明时不会自动重发。`)) return
    void executeSaved(Object.freeze({ kind: 'delete', id: row.id, name: row.name }))
  }
  const requestMonitor = (row: SavedSearch, enabled: boolean): void => {
    if (savedBlocked() || !savedRows().some((item) => item.id === row.id)) return
    if (!window.confirm(enabled
      ? `将保存搜索“${row.name}”（${row.id}）的监控设置为启用？首次启用只从启用后开始，不补发历史；服务端最多 50 个监控。`
      : `将保存搜索“${row.name}”（${row.id}）的监控设置为停用？只停用监控，不删除保存项。`)) return
    void executeSaved(Object.freeze({ kind: 'monitor', id: row.id, name: row.name, enabled }))
  }
  const executeSaved = async (intent: SavedIntent, retryOriginal = false): Promise<void> => {
    if (!savedScopeValid() || savedWriting() || writeSlot || (!retryOriginal && !savedAccess())) return
    if (savedPending() && !retryOriginal) return
    const epoch = scope; const room = roomId(); const workspace = workspaceId(); const actor = props.participantId
    const controller = new AbortController(); writeSlot = controller
    const active = (): boolean => inScope(epoch, room, workspace, actor) && !controller.signal.aborted
    setSavedWriting(true); setSavedError(''); setSavedNotice(''); setSavedPending(intent)
    try {
      if (intent.kind === 'delete') {
        const value = await api.deleteSavedSearch(intent.id, controller.signal)
        if (!active()) return
        savedSearchDeleted(value)
        setSavedRows((previous) => previous.filter((row) => row.id !== intent.id))
        setSavedPending(undefined); clearMonitor(intent.id)
        setSavedNotice(`服务器已确认删除保存搜索 ${intent.id}；不删除历史消息。`)
      } else {
        const value = await api.setSavedSearchMonitor(intent.id, intent.enabled, controller.signal)
        if (!active()) return
        savedSearchMonitorReceipt(value, intent.id, intent.enabled)
        setSavedPending(undefined)
        setMonitorConfirmed(Object.freeze({ id: intent.id, enabled: intent.enabled }))
        setSavedNotice(`服务器已确认本次${intent.enabled ? '启用' : '停用'}监控。这只代表该次命令，重载后当前状态仍为未知。`)
      }
    } catch (reason) {
      if (!active()) return
      if (reason instanceof ApiError && [401, 403].includes(reason.status)) { lost(reason); return }
      clearMonitor(intent.id)
      if (savedSearchReceiptOverflow(reason)) {
        setSavedNotice(`${intent.kind === 'delete' ? '删除' : '监控'}成功回执超过客户端读取上限；服务器可能已执行，结果未确认。原资源 ID 与目标值只保留在本面板，不会自动重发。`)
      } else if (reason instanceof ApiError && reason.status === 404) {
        setSavedPending(undefined)
        if (intent.kind === 'delete') setSavedRows((previous) => previous.filter((row) => row.id !== intent.id))
        setSavedNotice('原保存搜索已不可见（可能已在其他设备删除或不属于本人）；没有据此推断房间失权。请刷新核对。')
      } else if (reason instanceof ApiError && [400, 409, 413, 422].includes(reason.status)) {
        setSavedPending(undefined)
        setSavedError(reason.message || '保存搜索操作被服务器拒绝')
      } else {
        setSavedNotice('结果未确认；原资源 ID 和目标值只在本面板内存保留，不会自动重发。核对或人工重试均不保证 exactly-once。')
      }
    } finally {
      if (writeSlot === controller) writeSlot = undefined
      if (active()) setSavedWriting(false)
    }
  }
  const retrySaved = (): void => {
    const intent = savedPending()
    if (!intent || savedWriting() || savedLoading()) return
    const target = intent.kind === 'delete' ? `原删除（${intent.id}）`
      : `原监控设置（${intent.id}，${intent.enabled ? '启用' : '停用'}）`
    if (window.confirm(`重试${target}？固定原资源与目标值，不会改为其他对象。`)) void executeSaved(intent, true)
  }
  const abandonSaved = (): void => {
    if (savedWriting()) return
    setSavedPending(undefined); setMonitorConfirmed(undefined)
    setSavedNotice('已放弃本地原操作记录；服务器可能已执行。当前监控状态仍未知，刷新不会自动重发。')
  }

  return (
    <IrisDialog open={open()} onOpenChange={visibility}>
      <IrisDialogTrigger class="session-trigger">搜索与 AI</IrisDialogTrigger>
      <IrisDialogContent class="research-dialog">
        <IrisDialogTitle>房间搜索与 AI</IrisDialogTitle>
        <IrisDialogDescription>仅查询当前房间。引用定位会重新校验原消息；AI 输出需核对，未配置 provider 时为确定性退化结果。保存搜索只管理当前工作区内的本人记录。</IrisDialogDescription>
        <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
        <section>
          <h3>搜索消息</h3>
          <form class="workspace-form" onSubmit={(event) => void search(event)}>
            <IrisInput aria-label="搜索当前房间" value={query()} maxlength={SAVED_SEARCH_QUERY_MAX} onInput={(event) => setQuery(event.currentTarget.value)} />
            <select aria-label="搜索方式" value={mode()} onChange={(event) => setMode(event.currentTarget.value as SearchMode)}>
              <option value="fts">全文</option><option value="hybrid">混合</option><option value="vector">语义</option>
            </select>
            <IrisButton type="submit" size="sm" disabled={busy() || !query().trim()}>搜索当前房间</IrisButton>
          </form>
          <Show when={searched() && results().length === 0}><p>没有匹配消息。</p></Show>
          <ul class="research-results"><For each={results()}>{(hit) => <li>
            <p>{replyPreview(hit.message, hit.message.id)}</p>
            <IrisButton size="sm" variant="outline" disabled={busy()} onClick={() => void locate(hit.message.id)}>定位原消息</IrisButton>
          </li>}</For></ul>
        </section>
        <section aria-label="保存搜索">
          <h3>我的保存搜索</h3>
          <p>仅当前工作区、仅本人；每页最多 {SAVED_SEARCH_PAGE_LIMIT} 条且只保留当前页。列表不返回监控当前值，因此重载后每行都是未知；启用/停用按钮是显式命令，不代表当前状态。</p>
          <Show when={savedScopeValid()} fallback={<p>当前房间未绑定有效工作区，保存搜索不可用；不会猜测默认租户。</p>}>
            <form class="workspace-form" onSubmit={createSaved}>
              <IrisInput aria-label="保存搜索名称" placeholder="保存名称" value={savedName()} maxlength={SAVED_SEARCH_NAME_MAX}
                onInput={(event) => setSavedName(event.currentTarget.value)} />
              <IrisButton type="submit" size="sm" disabled={savedBlocked() || !savedName().trim() || !query().trim()}>
                {createUnknown() ? '再次保存（会新建一条）' : '保存当前查询'}
              </IrisButton>
            </form>
            <p>查询取自上方搜索框，最多 {SAVED_SEARCH_QUERY_MAX} 个字符；名称最多 {SAVED_SEARCH_NAME_MAX} 个字符。首次启用监控只从启用后开始，不补发历史；服务端原子检查每账户最多 50 个监控。</p>
            <Show when={createUnknown()}><p role="alert" class="research-uncertain">上一次保存结果未确认；再次保存会新建记录且没有幂等键。请先核对列表并人工决定。</p></Show>
            <Show when={savedError()}><p role="alert" class="feature-error">{savedError()}</p></Show>
            <Show when={savedNotice()}><p role="status">{savedNotice()}</p></Show>
            <Show when={savedLoading()}><p role="status">重新鉴权读取本人保存搜索…</p></Show>
            <Show when={savedPending()}>{(intent) => <section class="research-uncertain" aria-label="未确认的保存搜索操作">
              <p>原操作结果未确认，仅本面板内存保留；刷新不会自动重发，也不代表服务器回滚。</p>
              <p>{intentDescription(intent())}</p>
              <div class="feature-actions">
                <IrisButton size="sm" disabled={savedWriting() || savedLoading()} onClick={retrySaved}>
                  {intentRetryLabel(intent())}
                </IrisButton>
                <IrisButton size="sm" variant="outline" disabled={savedWriting()} onClick={abandonSaved}>放弃本地记录</IrisButton>
              </div>
            </section>}</Show>
            <Show when={savedAccess() && savedRows().length === 0 && !savedLoading()}><p>当前页没有保存搜索。</p></Show>
            <ul class="research-results saved-search-list">
              <For each={savedRows()}>{(row) => {
                const confirmation = (): MonitorConfirmation | undefined => {
                  const value = monitorConfirmed()
                  return value?.id === row.id ? value : undefined
                }
                const pendingMonitor = (): (SavedIntent & { kind: 'monitor' }) | undefined => {
                  const value = savedPending()
                  return value?.id === row.id && value.kind === 'monitor' ? value : undefined
                }
                return <li data-saved-search-id={row.id}>
                  <strong>{row.name}</strong>
                  <small>ID：{row.id}</small>
                  <p class="saved-search-query">{row.query}</p>
                  <small>创建：{row.created_at}</small>
                  <Show when={confirmation()}>{(value) => <p role="status" class="saved-search-confirmed">
                    本次设置已确认：{value().enabled ? '已启用监控' : '已停用监控'}。只代表该次命令，重载后当前值未知。
                  </p>}</Show>
                  <Show when={pendingMonitor()}>{(value) => <p role="status" class="research-uncertain">
                    监控结果未确认：目标{value().enabled ? '启用' : '停用'}；当前状态未知。只能重试原布尔值或刷新核对。
                  </p>}</Show>
                  <div class="feature-actions">
                    <IrisButton size="sm" disabled={savedBlocked()} onClick={() => requestMonitor(row, true)}>启用监控</IrisButton>
                    <IrisButton size="sm" variant="outline" disabled={savedBlocked()} onClick={() => requestMonitor(row, false)}>停用监控</IrisButton>
                    <IrisButton size="sm" variant="ghost" disabled={savedBlocked()} onClick={() => requestDelete(row)}>删除保存搜索</IrisButton>
                  </div>
                </li>
              }}</For>
            </ul>
            <div class="feature-actions">
              <IrisButton size="sm" variant="outline" disabled={savedLoading() || savedWriting()} onClick={() => void loadSaved(savedBefore())}>刷新当前保存页</IrisButton>
              <IrisButton size="sm" variant="outline" disabled={savedLoading() || savedWriting()} onClick={() => void loadSaved(undefined)}>返回最新保存页</IrisButton>
              <IrisButton size="sm" variant="outline" disabled={savedLoading() || savedWriting() || savedRows().length !== SAVED_SEARCH_PAGE_LIMIT}
                onClick={() => { const last = savedRows().at(-1); if (last) void loadSaved(last.id) }}>更早保存搜索</IrisButton>
            </div>
          </Show>
        </section>
        <section>
          <h3>AI 助手</h3>
          <IrisButton size="sm" disabled={busy()} onClick={() => startAi('summary')}>摘要最近 50 条消息</IrisButton>
          <form class="workspace-form" onSubmit={(event) => { event.preventDefault(); startAi('ask') }}>
            <IrisInput aria-label="向当前房间提问" value={question()} maxlength={4000} onInput={(event) => setQuestion(event.currentTarget.value)} />
            <IrisButton type="submit" size="sm" disabled={busy() || !question().trim()}>向当前房间提问</IrisButton>
          </form>
          <Show when={retry()}>{(intent) => <IrisButton size="sm" variant="outline" disabled={busy()}
            onClick={() => void runAi(intent())}>{intent().kind === 'search' ? '重试原搜索请求' : '重试原 AI 请求'}</IrisButton>}</Show>
          <Show when={summary()}><pre class="research-text">{summary()}</pre></Show>
          <Show when={answer()}>{(value) => <div>
            <pre class="research-text">{value().answer}</pre>
            <p>原消息引用（不是模型保证）：</p>
            <For each={value().citations}>{(id) => <IrisButton size="sm" variant="outline" disabled={busy()}
              onClick={() => void locate(id)}>查看引用 {id.slice(0, 8)}</IrisButton>}</For>
            <Show when={value().citations.length === 0}><p>此回答没有可定位的引用，请自行核对。</p></Show>
          </div>}</Show>
        </section>
        <IrisDialogClose class="session-close">关闭</IrisDialogClose>
      </IrisDialogContent>
    </IrisDialog>
  )
}
