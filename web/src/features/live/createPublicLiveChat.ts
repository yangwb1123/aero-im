import { batch, createComputed, createSignal, on, onCleanup, type Accessor } from 'solid-js'
import { ApiError } from '../../core/api/http'
import {
  compareChatOrdinals, isPublicChatId, normalizedChatBody, postPublicChat, PUBLIC_CHAT_PAGE_SIZE, readPublicChat, readPublicChatHistory,
  slowModeWaitSeconds, type PublicChatHistory, type PublicChatIntent, type PublicChatLine, type PublicChatStatus,
} from './publicLiveChatApi'

const POLL_INTERVAL = 4000
const MAX_PAGES_PER_POLL = 4
const MAX_VISIBLE_LINES = 100
const UNKNOWN_MESSAGE = '发送结果未确认。可用原消息核对。'

interface ChatContext {
  participantId: Accessor<string>
  streamId: Accessor<string | undefined>
  onStatus: (status: PublicChatStatus) => void
  onAccessLost?: (streamId: string, error: ApiError) => void
}

type Scope = Pick<PublicChatIntent, 'streamId' | 'participantId'>

interface HistoryView {
  before: string
  page?: PublicChatHistory
  pending: boolean
  error?: string
}

function mergeLines(previous: readonly PublicChatLine[], incoming: readonly PublicChatLine[]): readonly PublicChatLine[] {
  if (!incoming.length) return previous
  const byId = new Map(previous.map((line) => [line.id, line]))
  const byOrdinal = new Map(previous.map((line) => [line.ordinal, line.id]))
  for (const line of incoming) {
    const former = byId.get(line.id)
    const ordinalOwner = byOrdinal.get(line.ordinal)
    if ((former && former.ordinal !== line.ordinal) || (ordinalOwner && ordinalOwner !== line.id)) {
      throw new Error('直播聊天顺序无效。')
    }
    byId.set(line.id, line)
    byOrdinal.set(line.ordinal, line.id)
  }
  return [...byId.values()].sort((left, right) => compareChatOrdinals(left.ordinal, right.ordinal)).slice(-MAX_VISIBLE_LINES)
}

export function createPublicLiveChat(context: ChatContext) {
  const [status, setStatus] = createSignal<PublicChatStatus>()
  const [lines, setLines] = createSignal<readonly PublicChatLine[]>([])
  const [draft, setDraft] = createSignal('')
  const [intent, setIntent] = createSignal<PublicChatIntent>()
  const [reading, setReading] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  const [readError, setReadError] = createSignal('')
  const [sendError, setSendError] = createSignal('')
  const [slowModeWaiting, setSlowModeWaiting] = createSignal(false)
  const [history, setHistory] = createSignal<HistoryView>()
  const [blocked, setBlocked] = createSignal(false)
  let cursor: string | null = null
  let read: AbortController | undefined
  let write: AbortController | undefined
  let historyRead: AbortController | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let latestStatusRequest = 0

  const matches = (scope: Scope, epoch: number): boolean => generation === epoch && !blocked()
    && context.streamId() === scope.streamId && context.participantId() === scope.participantId

  const closeHistory = (): void => {
    historyRead?.abort()
    historyRead = undefined
    setHistory(undefined)
  }

  const clear = (): void => {
    generation += 1
    clearInterval(timer)
    timer = undefined
    clearTimeout(retryTimer)
    retryTimer = undefined
    read?.abort()
    write?.abort()
    read = undefined
    write = undefined
    cursor = null
    latestStatusRequest = 0
    batch(() => {
      closeHistory()
      setStatus(undefined); setLines([]); setDraft(''); setIntent(undefined)
      setReading(false); setSending(false); setReadError(''); setSendError(''); setBlocked(false); setSlowModeWaiting(false)
    })
  }

  const readHistory = async (before: string): Promise<void> => {
    const streamId = context.streamId()
    const participantId = context.participantId()
    if (historyRead || !isPublicChatId(streamId) || !isPublicChatId(participantId) || blocked()) return
    const scope = { streamId, participantId }
    const epoch = generation
    const controller = new AbortController()
    const previous = history()?.page
    historyRead = controller
    setHistory({ before, page: previous, pending: true })
    const current = () => historyRead === controller && !controller.signal.aborted && matches(scope, epoch)
    try {
      const page = await readPublicChatHistory(streamId, before, controller.signal)
      if (current()) setHistory({ before, page, pending: false })
    } catch (error) {
      if (!current()) return
      if (error instanceof ApiError && [401, 403, 404, 409].includes(error.status)) loseAccess(scope, error)
      else setHistory({ before, page: previous, pending: false, error: '无法读取更早的聊天消息。' })
    } finally {
      if (historyRead === controller) historyRead = undefined
    }
  }

  const historyAnchor = (): string | undefined => {
    const first = lines()[0]?.ordinal
    if (first && first !== '1') return first
  }

  const openHistory = (): void => {
    const before = historyAnchor()
    if (!history() && before) void readHistory(before)
  }

  const olderHistory = (): void => {
    const current = history()
    const before = current?.error ? current.before : current?.page?.next_before
    if (before) void readHistory(before)
  }

  const loseAccess = (scope: Scope, error: ApiError): void => {
    clear()
    setBlocked(true)
    setReadError(error.status === 401 || error.status === 409 ? '登录会话已变化。' : '当前直播聊天不可访问。')
    context.onAccessLost?.(scope.streamId, error)
  }

  const publishStatus = (value: PublicChatStatus, requestId: number): void => {
    if (requestId !== latestStatusRequest || status() === value) return
    setStatus(value)
    context.onStatus(value)
  }

  const poll = async (scope: Scope, epoch: number): Promise<void> => {
    if (read || !matches(scope, epoch)) return
    const controller = new AbortController()
    read = controller
    setReading(true)
    const current = () => read === controller && !controller.signal.aborted && matches(scope, epoch)
    try {
      for (let index = 0; index < MAX_PAGES_PER_POLL; index += 1) {
        const after = cursor
        const requestId = ++latestStatusRequest
        const page = await readPublicChat(scope.streamId, after, controller.signal)
        if (!current()) return
        const merged = mergeLines(lines(), page.lines)
        cursor = page.next_after ?? '0'
        batch(() => {
          setLines(merged)
          setReadError('')
          publishStatus(page.status, requestId)
        })
        if (!current() || after === null || page.lines.length < PUBLIC_CHAT_PAGE_SIZE) return
      }
    } catch (error) {
      if (!current()) return
      if (error instanceof ApiError && [401, 403, 404, 409].includes(error.status)) loseAccess(scope, error)
      else setReadError('无法读取直播聊天，稍后会自动刷新。')
    } finally {
      if (read === controller) { read = undefined; setReading(false) }
    }
  }

  const submit = async (original: PublicChatIntent): Promise<void> => {
    const epoch = generation
    if (write || original !== intent() || !matches(original, epoch)) return
    const controller = new AbortController()
    write = controller
    const requestId = ++latestStatusRequest
    batch(() => { setSending(true); setSendError('') })
    const current = () => write === controller && !controller.signal.aborted && matches(original, epoch) && original === intent()
    try {
      const receipt = await postPublicChat(original, controller.signal)
      if (!current()) return
      const merged = mergeLines(lines(), [receipt.line])
      batch(() => {
        // POST confirms only this line. Only a validated GET page moves the read cursor.
        setLines(merged)
        setIntent(undefined)
        setDraft('')
        publishStatus(receipt.status, requestId)
      })
    } catch (error) {
      if (!current()) return
      if (error instanceof ApiError && (error.status === 401 || error.status === 404 || (error.status === 409 && error.body === null))) {
        loseAccess(original, error)
      } else if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        const waitSeconds = slowModeWaitSeconds(error.status, error.body)
        batch(() => {
          setIntent(undefined)
          if (error.status === 409 && requestId === latestStatusRequest && status() === 'live') setStatus(undefined)
          if (waitSeconds !== undefined) {
            setSlowModeWaiting(true)
            setSendError(`直播开启了聊天慢速，约 ${waitSeconds} 秒后可重试。`)
            retryTimer = setTimeout(() => {
              retryTimer = undefined
              if (!matches(original, epoch)) return
              batch(() => { setSlowModeWaiting(false); setSendError(status() === 'live' ? '可以重试发送聊天。' : '') })
            }, waitSeconds * 1000)
          } else setSendError(error.status === 403 ? '当前无法发送直播聊天。'
            : error.status === 429 ? '发送过快，请稍后再试。'
            : error.status === 409 ? '服务器未接收原消息，请等待直播状态刷新。' : '服务器拒绝了这条消息。')
        })
      } else setSendError(UNKNOWN_MESSAGE)
    } finally {
      if (write === controller) { write = undefined; setSending(false) }
    }
  }

  const canSend = (): boolean => !blocked() && status() === 'live' && !intent() && !history() && !slowModeWaiting() && Boolean(normalizedChatBody(draft()))
  const send = (): void => {
    const streamId = context.streamId()
    const participantId = context.participantId()
    const body = normalizedChatBody(draft())
    if (!streamId || !body || !canSend() || write) return
    if (typeof globalThis.crypto?.randomUUID !== 'function') { setSendError('当前浏览器无法生成消息标识。'); return }
    const original = { streamId, participantId, body, requestId: crypto.randomUUID() }
    setIntent(original)
    void submit(original)
  }

  const verify = (): void => {
    const original = intent()
    if (original) void submit(original)
  }

  createComputed(on([context.streamId, context.participantId], ([streamId, participantId]) => {
    clear()
    if (!isPublicChatId(streamId) || !isPublicChatId(participantId)) return
    const scope = { streamId, participantId }
    const epoch = generation
    timer = setInterval(() => { void poll(scope, epoch) }, POLL_INTERVAL)
    void poll(scope, epoch)
  }))
  onCleanup(clear)

  return {
    status, lines, draft, intent, reading, sending, readError, sendError, canSend, send, verify,
    history, historyAnchor, openHistory, olderHistory, closeHistory,
    setDraft: (value: string) => { if (!intent() && !blocked()) setDraft(value) },
  }
}
