import { createEffect, createSignal, For, on, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { ApiError } from '../../core/api/http'
import { readCallReport, type CallReportBoundary, type CallReportPage } from './callReportApi'

const BACK_LIMIT = 8
const formatTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' })

interface PageKey {
  after: string | null
  boundary?: CallReportBoundary
}

interface Destination {
  key: PageKey
  previous: readonly PageKey[]
}

type ReportState = { phase: 'loading' } | { phase: 'error'; message: string; retry: boolean }
  | { phase: 'ready'; page: CallReportPage }

const firstPage: Destination = { key: { after: null }, previous: [] }

export function CallReportPanel(props: {
  roomId: string
  callId: string
  participantId: string
  participantName?: (id: string) => string
  onAccessLost: (room: string, error: ApiError) => void
}): JSX.Element {
  const [state, setState] = createSignal<ReportState>({ phase: 'loading' })
  const [location, setLocation] = createSignal(firstPage)
  let pending: AbortController | undefined

  const load = async (destination: Destination): Promise<void> => {
    const { roomId, callId, participantId } = props
    pending?.abort()
    const controller = new AbortController()
    pending = controller
    setLocation(destination)
    setState({ phase: 'loading' })
    const current = () => pending === controller && !controller.signal.aborted
      && roomId === props.roomId && callId === props.callId && participantId === props.participantId
    try {
      const { after, boundary } = destination.key
      const page = await readCallReport(roomId, callId, after, controller.signal, boundary)
      if (!current()) return
      if (page.next_cursor && destination.previous.some((key) => key.after === page.next_cursor)) throw new Error('重复字幕游标。')
      setState({ phase: 'ready', page })
    } catch (error) {
      if (!current()) return
      const status = error instanceof ApiError ? error.status : undefined
      const message = status === 401 ? '登录会话已失效。' : status === 403 ? '当前会话不可访问。'
        : status === 404 ? '此通话的字幕与复盘已不可读。' : status === 409 ? '此通话尚未结束。' : '无法读取字幕与复盘，请重试。'
      setState({ phase: 'error', message, retry: status !== 401 && status !== 403 && status !== 404 && status !== 409 })
      if (status === 401 || status === 403) {
        setLocation(firstPage)
        props.onAccessLost(roomId, new ApiError(status, null, message))
      }
    } finally {
      if (pending === controller) pending = undefined
    }
  }

  createEffect(on([() => props.roomId, () => props.callId, () => props.participantId], () => { void load(firstPage) }))
  onCleanup(() => { pending?.abort(); pending = undefined })

  const page = (): CallReportPage | undefined => {
    const snapshot = state()
    if (snapshot.phase === 'ready') return snapshot.page
  }
  const failure = (): Extract<ReportState, { phase: 'error' }> | undefined => {
    const snapshot = state()
    if (snapshot.phase === 'error') return snapshot
  }

  const canNext = (): boolean => Boolean(page()?.next_cursor)
  const canPrevious = (): boolean => state().phase !== 'loading' && location().previous.length > 0
  const canFirst = (): boolean => state().phase !== 'loading' && location().key.after !== null

  const next = (): void => {
    const current = page()
    const last = current?.lines.at(-1)
    if (!current?.next_cursor || !last) return
    const { key, previous } = location()
    void load({ key: { after: current.next_cursor, boundary: { id: last.id, created_at: last.created_at } },
      previous: [...previous, key].slice(-BACK_LIMIT) })
  }
  const previous = (): void => {
    if (!canPrevious()) return
    const trail = location().previous
    const key = trail.at(-1)
    if (key) void load({ key, previous: trail.slice(0, -1) })
  }

  return <section class="call-report" data-call-report-id={props.callId} aria-label="已保存的通话内容">
    <Show when={state().phase === 'loading'}><p role="status">正在读取字幕与复盘…</p></Show>
    <Show when={failure()}>{(error) => <>
      <p role="alert">{error().message}</p>
      <Show when={error().retry}>
        <IrisButton type="button" size="sm" variant="outline" onClick={() => { void load(location()) }}>重试读取字幕与复盘</IrisButton>
      </Show>
    </>}</Show>
    <Show when={page()}>{(current) => <>
      <section class="call-report-section">
        <h3>复盘</h3>
        <Show when={current().recap} fallback={<p>暂无已保存复盘。</p>}>
          {(text) => <p class="call-report-text">{text()}</p>}
        </Show>
        <Show when={current().recap_truncated}><p>复盘内容已截断。</p></Show>
      </section>
      <section class="call-report-section">
        <h3>字幕</h3>
        <Show when={current().lines.length} fallback={<p>本页暂无已保存字幕。</p>}>
          <ol class="call-report-lines" aria-label="字幕条目">
            <For each={current().lines}>{(line) => <li data-call-caption-id={line.id}>
              <div class="call-history-heading">
                <strong>{props.participantName?.(line.speaker_id).trim() || line.speaker_id}</strong>
                <time dateTime={line.created_at}>{formatTime.format(new Date(line.created_at))}</time>
              </div>
              <p class="call-report-text">{line.text}</p>
              <Show when={line.text_truncated}><span>该条字幕已截断。</span></Show>
            </li>}</For>
          </ol>
        </Show>
      </section>
    </>}</Show>
    <nav class="feature-actions" aria-label="字幕分页">
      <IrisButton type="button" size="sm" variant="outline" aria-disabled={!canPrevious()} onClick={previous}>上一页字幕</IrisButton>
      <IrisButton type="button" size="sm" variant="outline" aria-disabled={!canNext()} onClick={next}>下一页字幕</IrisButton>
      <Show when={location().key.after !== null && location().previous.length === 0}>
        <IrisButton type="button" size="sm" variant="outline" aria-disabled={!canFirst()} onClick={() => {
          if (canFirst()) void load(firstPage)
        }}>返回最早字幕</IrisButton>
      </Show>
    </nav>
  </section>
}
