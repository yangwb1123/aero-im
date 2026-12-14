import { createEffect, createSignal, onCleanup, onMount, untrack, type Accessor } from 'solid-js'
import { api, ApiError } from '../../api'
import type { ActionItemsPreview, PollDetail } from './api'
import { isId, previewTitles, taskMatchesPatch, validPoll, validPreview, validTally, validTask } from './contracts'
import { createCollaborationHistory, readCollaborationHistory, type CollaborationList } from './history'
import { clearWriteIntent, loadWriteIntent, stageWriteIntent, type WriteIntent } from './write_intent'

interface Context {
  participantId: Accessor<string>; roomId: Accessor<string>; open: Accessor<boolean>
  subscribe: (event: string, callback: (frame: { room_id?: string }) => void) => () => void
  onConfirmed?: (kind: WriteIntent['kind']) => void
}
export function createRoomCollaboration(context: Context) {
  const history = createCollaborationHistory()
  const [detail, setDetail] = createSignal<PollDetail | null>(null)
  const [selectedPoll, setSelectedPoll] = createSignal('')
  const [loading, setLoading] = createSignal(false)
  const [writing, setWriting] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  const [forbidden, setForbidden] = createSignal(false)
  const [pending, setPending] = createSignal<WriteIntent | null>(null)
  const [storageError, setStorageError] = createSignal(false)
  const [preview, setPreview] = createSignal<ActionItemsPreview | null>(null)
  const [titles, setTitles] = createSignal('')
  const [extracting, setExtracting] = createSignal(false)
  const [extractRetry, setExtractRetry] = createSignal<string | null>(null)
  const [listStamp, setListStamp] = createSignal(0)
  const [editRecheckAt, setEditRecheckAt] = createSignal(-1)
  const [editRecheckId, setEditRecheckId] = createSignal('')
  const [editRejectedId, setEditRejectedId] = createSignal('')
  let generation = 0
  let detailGeneration = 0
  let listGeneration = 0
  let listAbort: AbortController | undefined
  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  const unsubscribe: Array<() => void> = []
  const current = (attempt: number, room: string, actor: string): boolean =>
    !disposed && context.open() && generation === attempt && context.roomId() === room && context.participantId() === actor
  const readPending = (): void => {
    try {
      const intent = loadWriteIntent(context.participantId(), context.roomId())
      setPending(intent); setStorageError(false)
      if (intent?.kind === 'edit') { setEditRecheckId(intent.id); setEditRecheckAt(listStamp()) }
    }
    catch (e) { setStorageError(true); setError(e instanceof Error ? e.message : '存储错误') }
  }
  const fail = (reason: unknown): void => {
    setError(reason instanceof Error ? reason.message : '请求失败，请重试')
    if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) {
      listGeneration += 1; detailGeneration += 1; listAbort?.abort()
      history.reset(); setDetail(null); setPreview(null); setTitles(''); setForbidden(true)
      setLoading(false)
    }
  }
  const showPoll = async (id: string): Promise<void> => {
    const room = context.roomId(); const actor = context.participantId(); const attempt = generation; const revision = ++detailGeneration
    if (selectedPoll() !== id) setDetail(null)
    setSelectedPoll(id)
    try {
      const value = await api.pollDetail(id)
      if (!current(attempt, room, actor) || revision !== detailGeneration) return
      if (!validTally(value, room, id)) throw new Error('投票详情或房间归属无效')
      setDetail(value)
    } catch (e) { if (current(attempt, room, actor) && revision === detailGeneration) fail(e) }
  }
  const refresh = async (force = false, cursors = history.cursors()): Promise<void> => {
    if (!context.open() || disposed || (loading() && !force)) return
    const room = context.roomId(); const actor = context.participantId(); const attempt = generation; const revision = ++listGeneration
    listAbort?.abort()
    const controller = new AbortController(); listAbort = controller
    setLoading(true)
    try {
      const pages = await readCollaborationHistory(room, cursors, controller.signal)
      if (!current(attempt, room, actor) || revision !== listGeneration) return
      history.install(cursors, pages); setForbidden(false); setListStamp(revision)
      if (selectedPoll() && pages.polls.items.some((p) => p.id === selectedPoll())) await showPoll(selectedPoll())
      else { setSelectedPoll(''); setDetail(null); detailGeneration += 1 }
    } catch (e) { if (current(attempt, room, actor) && revision === listGeneration) fail(e) }
    finally { if (current(attempt, room, actor) && revision === listGeneration) setLoading(false) }
  }
  const navigatePage = (kind: CollaborationList, direction: 'older' | 'latest'): void => {
    if (loading() || writing() || forbidden()) return
    const cursors = history.destination(kind, direction)
    if (cursors) { setError(''); void refresh(false, cursors) }
  }
  createEffect(() => {
    const room = context.roomId(); const visible = context.open()
    void context.participantId()
    generation += 1; detailGeneration += 1; listGeneration += 1; listAbort?.abort()
    history.reset(); setDetail(null); setSelectedPoll(''); setPreview(null); setTitles('')
    setLoading(false); setWriting(false); setExtracting(false); setExtractRetry(null); setError(''); setNotice(''); setForbidden(false)
    setPending(null); setStorageError(false); setListStamp(0); setEditRecheckAt(-1); setEditRecheckId(''); setEditRejectedId('')
    if (visible && room) untrack(() => { readPending(); void refresh() })
  })
  const extract = async (originalId?: string): Promise<void> => {
    if (extracting() || forbidden()) return
    const room = context.roomId(); const actor = context.participantId(); const attempt = generation; const id = originalId ?? crypto.randomUUID()
    setExtracting(true); setError(''); setPreview(null); setTitles(''); setExtractRetry(null)
    try {
      const result = await api.extractActionItems(room, id)
      if (!current(attempt, room, actor)) return
      if (!validPreview(result)) throw new Error('行动项预览或引用无效')
      setPreview(result)
      const parsed = previewTitles(result.action_items)
      setTitles(parsed.titles.join('\n'))
      setNotice(parsed.truncated ? '仅取前 20 条，请核对原文并编辑后确认。' : '请核对并编辑列表；预览尚未创建任务。')
    } catch (e) {
      if (current(attempt, room, actor)) {
        fail(e)
        if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.status === 429 || e.status === 409) setExtractRetry(id)
      }
    } finally { if (current(attempt, room, actor)) setExtracting(false) }
  }
  const replayWrite = async (intent: WriteIntent): Promise<void> => {
    if (writing() || forbidden() || intent.roomId !== context.roomId() || intent.participantId !== context.participantId()) return
    if (intent.kind === 'edit' && editNeedsRecheck()) {
      setError(''); setNotice('请先刷新协作列表核对当前授权与状态；核对完成前不会重试编辑。')
      return
    }
    if (intent.kind === 'edit' && editBlocked()) return
    const attempt = generation; const room = intent.roomId; const actor = intent.participantId
    let serverConfirmed = false
    setWriting(true); setError(''); setNotice('')
    try {
      switch (intent.kind) {
        case 'task': {
          const task = await api.createTask(room, intent.body, intent.id)
          if (!validTask(task, room) || task.creator_id !== intent.participantId
            || (intent.body.source_message_id !== undefined && task.source_message_id != null
              && task.source_message_id !== intent.body.source_message_id)) {
            throw new Error('任务创建响应无效')
          }
          break
        }
        case 'batch': {
          const batch = await api.confirmTaskBatch(room, intent.titles, intent.id)
          if (!batch || batch.room_id !== room || !Array.isArray(batch.task_ids) || batch.task_ids.length !== intent.titles.length
            || !batch.task_ids.every(isId) || new Set(batch.task_ids).size !== batch.task_ids.length) throw new Error('批量确认响应无效')
          break
        }
        case 'poll': {
          const poll = await api.createPoll(room, intent.body, intent.id)
          if (!validPoll(poll, room) || poll.created_by !== intent.participantId) throw new Error('投票创建响应无效')
          break
        }
        case 'status': {
          const task = await api.updateTask(intent.taskId, { status: intent.status })
          if (!validTask(task, room) || task.id !== intent.taskId) throw new Error('任务更新响应无效')
          break
        }
        case 'edit': {
          const body = {
            expected_updated_at: intent.expected_updated_at,
            ...(intent.title !== undefined ? { title: intent.title } : {}),
            ...(intent.assignee_id !== undefined ? { assignee_id: intent.assignee_id } : {}),
            ...(intent.clear_assignee === true ? { clear_assignee: intent.clear_assignee } : {}),
            ...(intent.due_at !== undefined ? { due_at: intent.due_at } : {}),
            ...(intent.clear_due_at === true ? { clear_due_at: intent.clear_due_at } : {}),
          }
          const task = await api.updateTask(intent.taskId, body)
          if (!validTask(task, room) || task.id !== intent.taskId || task.updated_at === body.expected_updated_at || !taskMatchesPatch(task, body)) {
            throw new Error('任务编辑响应无效')
          }
          break
        }
        case 'delete': await api.deleteTask(intent.taskId); break
        case 'vote': {
          const vote = await api.votePoll(intent.pollId, intent.options)
          if (!vote || vote.poll_id !== intent.pollId || vote.voted !== true || !Array.isArray(vote.counts)
            || vote.counts.length < 2 || vote.counts.length > 10 || !vote.counts.every((n) => Number.isSafeInteger(n) && n >= 0)
            || vote.total !== vote.counts.reduce((a, b) => a + b, 0)) throw new Error('投票回执无效')
          break
        }
        case 'close': {
          const closed = await api.closePoll(intent.pollId)
          if (!closed || closed.poll_id !== intent.pollId || closed.closed !== true) throw new Error('关闭投票回执无效')
          break
        }
      }
      serverConfirmed = true
      clearWriteIntent(intent.participantId, room, intent.id)
      if (current(attempt, room, actor)) {
        readPending(); context.onConfirmed?.(intent.kind)
        setNotice(intent.kind === 'edit' ? '服务器已确认原编辑。' : '服务器已确认原操作。')
        if (intent.kind === 'batch') { setPreview(null); setTitles('') }
        await refresh(true)
      } else if (intent.kind === 'edit' && !disposed && intent.participantId === context.participantId()
        && room === context.roomId() && pending()?.id === intent.id) {
        // An A→B→A or close/reopen generation may have re-read the same fixed
        // edit intent before this older request finally succeeded. Reconcile
        // the stale local signal with the now-cleared stored intent so the user
        // cannot replay an edit that has already committed.
        readPending()
      }
    } catch (e) {
      if (current(attempt, room, actor)) {
        if (!serverConfirmed && intent.kind === 'edit' && e instanceof ApiError && [400, 404, 409, 422].includes(e.status)) {
          setEditRejectedId(intent.id)
          setNotice(e.status === 409 ? '任务已更新，未应用本次请求。'
            : e.status === 404 ? '服务器找不到这项任务，未应用本次请求。' : '服务器拒绝了本次修改，请核对输入。')
          if (e.status === 400 || e.status === 422) setError(e.message)
          await refresh(true)
          return
        }
        fail(e)
        if (!serverConfirmed && intent.kind === 'edit') { setEditRecheckId(intent.id); setEditRecheckAt(listGeneration) }
        setNotice(serverConfirmed ? '服务器已确认，但本地记录清理失败；重试仍使用原输入和键。'
          : '原操作结果未确认；先刷新核对，重试将保留原输入和写入键。')
      }
    } finally { if (current(attempt, room, actor)) setWriting(false) }
  }
  const write = (input: Parameters<typeof stageWriteIntent>[2]): boolean => {
    if (writing() || pending() || storageError() || forbidden()) return false
    try { const intent = stageWriteIntent(context.participantId(), context.roomId(), input); setPending(intent); void replayWrite(intent); return true }
    catch (e) { fail(e); return false }
  }
  const editNeedsRecheck = (): boolean => {
    const intent = pending()
    return intent?.kind === 'edit' && intent.id === editRecheckId() && listStamp() <= editRecheckAt()
  }
  const editBlocked = (): string => {
    const intent = pending()
    if (intent?.kind !== 'edit') return ''
    if (intent.version !== 2 || !intent.expected_updated_at) return '旧的本地编辑记录缺少版本。请先刷新核对，再从当前任务重新编辑。'
    if (editNeedsRecheck()) return ''
    const task = history.tasks().find((row) => row.id === intent.taskId)
    if (!task) return '当前列表中找不到这项任务。请核对后处理本地记录。'
    if (intent.id !== editRejectedId() && task.updated_at === intent.expected_updated_at) return ''
    if (task.updated_at === intent.expected_updated_at) return '请核对服务器的拒绝原因，放弃原重试后重新编辑。'
    if (taskMatchesPatch(task, intent)) return '服务器当前字段与本地修改一致，无法确认是否由原请求写入。请核对后处理本地记录。'
    return '服务器当前版本已有变化。请核对任务和下方保留的修改，放弃原重试后，可从当前版本重新编辑。'
  }
  const abandon = (): void => {
    if (writing() || !window.confirm('放弃本地重试不会撤销服务器上的操作。请先刷新列表核对；重新创建可能重复。仍要放弃？')) return
    try { clearWriteIntent(context.participantId(), context.roomId()); setPending(null); setStorageError(false); setError(''); setNotice('已放弃本地记录，未撤销服务器写入。') }
    catch (e) { fail(e) }
  }
  const schedule = (frame: { room_id?: string } = {}): void => {
    if (!context.open() || document.visibilityState === 'hidden' || (frame.room_id && frame.room_id !== context.roomId()) || debounce !== undefined) return
    debounce = setTimeout(() => { debounce = undefined; void refresh() }, 500)
  }
  onMount(() => {
    for (const event of ['poll', 'open']) unsubscribe.push(context.subscribe(event, schedule))
    timer = setInterval(() => { if (context.open() && document.visibilityState !== 'hidden') void refresh() }, 15000)
  })
  onCleanup(() => {
    disposed = true; generation += 1; detailGeneration += 1; listAbort?.abort()
    if (timer !== undefined) clearInterval(timer)
    if (debounce !== undefined) clearTimeout(debounce)
    for (const off of unsubscribe) off()
  })
  return { tasks: history.tasks, polls: history.polls, hasOlder: history.hasOlder, atLatest: history.atLatest, navigatePage,
    detail, selectedPoll, loading, writing, error, notice, forbidden, pending, storageError,
    preview, titles, setTitles, extracting, extractRetry, extract, refresh, showPoll, write, replayWrite, abandon, editNeedsRecheck, editBlocked }
}
