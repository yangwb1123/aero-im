import { IrisButton } from '@iris-ui-kit/solid'
import { createEffect, createSignal, createUniqueId, on, onCleanup, Show, type JSX } from 'solid-js'
import { ApiError, request } from '../../core/api/http'
import { MAX_SLOW_MODE_SECONDS } from './publicLiveChatApi'

const REQUEST_TIMEOUT_MS = 8000

interface Settings {
  stream_id: string
  slow_mode_secs: number
  follower_only: boolean
  subscriber_only: boolean
}

function isInterval(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_SLOW_MODE_SECONDS
}

function intervalFromInput(text: string): number | undefined {
  if (!/^\d{1,5}$/.test(text)) return
  const interval = Number(text)
  if (isInterval(interval)) return interval
}

function readReceipt(value: unknown, stream: string): Settings {
  const row = value as Partial<Settings> | null
  if (row?.stream_id !== stream || !isInterval(row.slow_mode_secs)
    || typeof row.follower_only !== 'boolean' || typeof row.subscriber_only !== 'boolean') {
    throw new Error('直播聊天设置回执无效。')
  }
  return { stream_id: stream, slow_mode_secs: row.slow_mode_secs, follower_only: row.follower_only, subscriber_only: row.subscriber_only }
}

interface ChatSettingsProps { streamId: string; participantId: string }

export function CreatorLiveChatSettings(props: ChatSettingsProps): JSX.Element {
  const [open, setOpen] = createSignal(false)
  return <Show when={open()} fallback={<IrisButton type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
    聊天慢速设置
  </IrisButton>}>
    <ChatSettingsEditor streamId={props.streamId} participantId={props.participantId} />
  </Show>
}

function ChatSettingsEditor(props: ChatSettingsProps): JSX.Element {
  const heading = createUniqueId()
  const [settings, setSettings] = createSignal<Settings>()
  const [draft, setDraft] = createSignal('')
  const [operation, setOperation] = createSignal<'read' | 'save'>()
  const [verify, setVerify] = createSignal<number>()
  const [notice, setNotice] = createSignal('')
  const [problem, setProblem] = createSignal('')
  const interval = () => intervalFromInput(draft())
  let active: AbortController | undefined

  function cancel() {
    const controller = active
    active = undefined
    controller?.abort()
  }

  async function submit(action: 'read' | 'save') {
    if (active) return
    const current = settings()
    const desired = interval()
    if (action === 'save' && (!current || desired === undefined || desired === current.slow_mode_secs
      || verify() !== undefined)) return

    const stream = props.streamId
    const participant = props.participantId
    const checking = verify()
    const controller = new AbortController()
    active = controller
    const sameScope = () => active === controller && props.streamId === stream && props.participantId === participant
    setOperation(action)
    setNotice('')
    setProblem('')
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const result = readReceipt(await request<unknown>(action === 'read' ? 'GET' : 'PUT',
        `/api/live/my-streams/${encodeURIComponent(stream)}/chat-settings`, {
          signal: controller.signal,
          maxResponseBytes: 4096,
          body: action === 'save' ? { slow_mode_secs: desired, expected_slow_mode_secs: current?.slow_mode_secs } : undefined,
        }), stream)
      if (!sameScope()) return
      if (action === 'save' && result.slow_mode_secs !== desired) throw new Error('未能核对慢速设置。')
      setSettings(result)
      setDraft(String(result.slow_mode_secs))
      setVerify(undefined)
      if (action === 'save') setNotice('聊天慢速已保存。')
      if (checking !== undefined) {
        setNotice(result.slow_mode_secs === checking ? '已确认服务器采用这次设置。' : '已读取服务器当前设置。')
      }
    } catch (error) {
      if (!sameScope()) return
      const status = error instanceof ApiError ? error.status : 0
      if (status === 401 || status === 403 || status === 404) {
        setSettings(undefined)
        setVerify(undefined)
        setProblem('当前直播聊天设置不可管理。')
      } else if (action === 'save' && (status === 0 || status === 409 || status >= 500)) {
        setVerify(desired)
        setProblem('保存结果未确认，请核对当前聊天设置。')
      } else {
        setProblem(action === 'read' ? '无法读取聊天设置。' : '无法保存聊天慢速。')
      }
    } finally {
      clearTimeout(timer)
      if (sameScope()) {
        active = undefined
        setOperation(undefined)
      }
    }
  }

  createEffect(on(() => [props.participantId, props.streamId], () => {
    cancel()
    setSettings(undefined)
    setDraft('')
    setVerify(undefined)
    void submit('read')
  }))
  onCleanup(cancel)

  return <section class="creator-live-chat-settings" aria-labelledby={heading} data-creator-chat-settings="">
    <h4 id={heading}>聊天慢速</h4>
    <Show when={operation()}>{(pending) => <p role="status">{pending() === 'read' ? '正在读取聊天设置…' : '正在保存聊天慢速…'}</p>}</Show>
    <Show when={notice()}>{(message) => <p role="status">{message()}</p>}</Show>
    <Show when={problem()}>{(message) => <p role="alert">{message()}</p>}</Show>
    <Show when={settings()}>{(profile) => <form class="creator-live-form" onSubmit={(event) => { event.preventDefault(); void submit('save') }}>
      <label>发言间隔（秒，0 为关闭）<input type="number" min="0" max={MAX_SLOW_MODE_SECONDS} step="1" required
        data-creator-slow-seconds="" value={draft()} disabled={Boolean(operation() || verify() !== undefined)}
        onInput={(event) => { setNotice(''); setDraft(event.currentTarget.value) }} /></label>
      <Show when={profile().follower_only}><p>仅关注者可发言。</p></Show>
      <Show when={profile().subscriber_only}><p>仅订阅者可发言。</p></Show>
      <IrisButton type="submit" size="sm" disabled={Boolean(operation() || verify() !== undefined
        || interval() === undefined || interval() === profile().slow_mode_secs)}>保存聊天慢速</IrisButton>
    </form>}</Show>
    <Show when={!operation() && (verify() !== undefined || !settings())}>
      <IrisButton type="button" size="sm" variant="outline" onClick={() => { void submit('read') }}>核对当前聊天设置</IrisButton>
    </Show>
  </section>
}
