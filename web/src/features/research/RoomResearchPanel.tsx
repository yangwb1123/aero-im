import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisInput,
} from '@iris-ui-kit/solid'
import { api, ApiError } from '../../api'
import { replyPreview } from '../../message_format'
import type { AiAnswer, SearchMode, SearchResponse } from './api'
import './research.css'

type Intent = { kind: 'ask' | 'summary' | 'search'; roomId: string; question: string; mode: SearchMode; id: string }
export function RoomResearchPanel(props: { roomId: string; onLocate: (id: string) => Promise<boolean> }): JSX.Element {
  const roomId = createMemo(() => props.roomId)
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
  const [retry, setRetry] = createSignal<Intent | null>(null)
  let generation = 0
  let disposed = false
  const clear = (): void => {
    generation += 1
    setResults([]); setAnswer(null); setSummary(''); setError(''); setBusy(false); setSearched(false); setRetry(null)
  }
  createEffect(() => { void roomId(); clear(); setOpen(false); setQuestion(''); setQuery('') })
  onCleanup(() => { disposed = true; generation += 1 })
  const current = (attempt: number, scope: string): boolean => !disposed && open() && generation === attempt && roomId() === scope
  const visibility = (value: boolean): void => { clear(); setOpen(value) }
  const search = (event: Event): void => {
    event.preventDefault()
    if (busy() || !query().trim()) return
    setResults([]); setSearched(false)
    void runAi({ kind: 'search', roomId: roomId(), question: query().trim(), mode: mode(), id: crypto.randomUUID() })
  }
  const runAi = async (intent: Intent): Promise<void> => {
    if (busy() || intent.roomId !== roomId()) return
    const attempt = ++generation
    setBusy(true); setError(''); setRetry(null)
    try {
      if (intent.kind === 'search') {
        const value = await api.searchRoom(intent.roomId, intent.question, intent.mode, intent.id)
        if (!current(attempt, intent.roomId)) return
        if (!value || !Array.isArray(value.results) || value.results.length > 30
          || !value.results.every((hit) => hit && Number.isFinite(hit.score) && hit.message
            && hit.message.room_id === intent.roomId && typeof hit.message.id === 'string' && Array.isArray(hit.message.blocks))) {
          throw new Error('搜索结果无效或来自其他房间')
        }
        setResults(value.results.filter((hit) => !hit.message.deleted_at && !hit.message.recalled_at))
        setSearched(true)
      } else if (intent.kind === 'summary') {
        const value = await api.summarizeRoom(intent.roomId, intent.id)
        if (!current(attempt, intent.roomId)) return
        if (typeof value?.summary !== 'string' || value.summary.length > 128000) throw new Error('摘要响应无效')
        setSummary(value.summary)
      } else {
        const value = await api.askRoom(intent.roomId, intent.question, intent.id)
        if (!current(attempt, intent.roomId)) return
        if (typeof value?.answer !== 'string' || value.answer.length > 128000 || !Array.isArray(value.citations)
          || value.citations.length > 100 || !value.citations.every((id) => typeof id === 'string' && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) {
          throw new Error('问答响应或引用格式无效')
        }
        setAnswer(value)
      }
    } catch (reason) {
      if (current(attempt, intent.roomId)) {
        setError(reason instanceof Error ? reason.message : 'AI 请求失败')
        // Uncertain transport/5xx can replay the same provider operation, never mint a second paid ID.
        if (!(reason instanceof ApiError) || reason.status === 0 || reason.status >= 500 || reason.status === 429) setRetry(intent)
      }
    } finally { if (current(attempt, intent.roomId)) setBusy(false) }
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
    const scope = roomId()
    const attempt = generation
    setBusy(true); setError('')
    try {
      const located = await props.onLocate(id)
      if (!current(attempt, scope)) return
      if (located) visibility(false)
      else setError('无法定位原消息：访问权限或消息状态已变化。')
    } catch { if (current(attempt, scope)) setError('原消息加载失败，请重试') }
    finally { if (current(attempt, scope)) setBusy(false) }
  }
  return (
    <IrisDialog open={open()} onOpenChange={visibility}>
      <IrisDialogTrigger class="session-trigger">搜索与 AI</IrisDialogTrigger>
      <IrisDialogContent class="research-dialog">
        <IrisDialogTitle>房间搜索与 AI</IrisDialogTitle>
        <IrisDialogDescription>仅查询当前房间。引用定位会重新校验原消息；AI 输出需核对，未配置 provider 时为确定性退化结果。</IrisDialogDescription>
        <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
        <section>
          <h3>搜索消息</h3>
          <form class="workspace-form" onSubmit={(event) => void search(event)}>
            <IrisInput aria-label="搜索当前房间" value={query()} maxlength={500} onInput={(event) => setQuery(event.currentTarget.value)} />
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
