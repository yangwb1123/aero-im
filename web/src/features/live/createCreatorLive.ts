import { batch, createComputed, createSignal, on, onCleanup, type Accessor } from 'solid-js'
import { ApiError } from '../../core/api/http'
import {
  createCreatorStream, creatorProtocol, readCreatorStreams, rotateCreatorStream, streamTitle,
  type CreateStreamInput, type CreatorProtocol, type CreatorStream, type StreamCredentials,
} from './creatorStreams'

type CreateIntent = { actor: string; requestId: string; input: CreateStreamInput }
type CredentialView = StreamCredentials & { streamId: string }
type Write = 'create' | 'rotate'
type Catalogue = 'idle' | 'loading' | 'ready' | 'error'
const CREATE_UNKNOWN = '创建结果未确认。核对将使用原标题、协议和请求标识。'
const ROTATE_UNKNOWN = '密钥轮换结果未确认。再次确认轮换会生成新的推流密钥。'

function ambiguous(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status === 0 || error.status === 408 || error.status >= 500
}

export function createCreatorLive(actor: Accessor<string>) {
  const [open, setOpen] = createSignal(false)
  const [title, setTitle] = createSignal('')
  const [protocol, setProtocol] = createSignal<CreatorProtocol>('rtmp')
  const [catalogue, setCatalogue] = createSignal<Catalogue>('idle')
  const [streams, setStreams] = createSignal<readonly CreatorStream[]>([])
  const [selected, setSelected] = createSignal<CreatorStream>()
  const [credentials, setCredentials] = createSignal<CredentialView>()
  const [intent, setIntent] = createSignal<CreateIntent>()
  const [writing, setWriting] = createSignal<Write>()
  const [confirming, setConfirming] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  const [error, setError] = createSignal('')
  let read: AbortController | undefined
  let write: AbortController | undefined
  let unconfirmedRotation: string | undefined
  let disposed = false

  const showKnownFields = (pending: CreateIntent | undefined): void => {
    setTitle(pending?.input.title ?? '')
    setProtocol(pending?.input.protocol ?? 'rtmp')
  }

  const clear = (): void => {
    read?.abort()
    write?.abort()
    read = undefined
    write = undefined
    setCatalogue('idle')
    setStreams([])
    setSelected(undefined)
    setCredentials(undefined)
    setWriting(undefined)
    setConfirming(false)
    setNotice('')
    setError('')
    showKnownFields(intent())
  }

  const refresh = async (): Promise<void> => {
    const owner = actor()
    if (!open() || disposed || !owner || read || write) return
    const controller = new AbortController()
    read = controller
    if (catalogue() === 'error') setError('')
    setCatalogue('loading')
    const current = () => read === controller && !disposed && open() && owner === actor()
    try {
      const list = await readCreatorStreams(owner, controller.signal)
      if (!current()) return
      setStreams(list)
      setCatalogue('ready')
      const item = selected()
      if (item) {
        const updated = list.find((row) => row.id === item.id)
        if (updated) setSelected(updated)
        else {
          setSelected(undefined)
          setCredentials(undefined)
          setConfirming(false)
          setNotice('原直播已不在当前管理列表中。')
        }
      }
      if (intent() && !notice()) setNotice(CREATE_UNKNOWN)
    } catch (reason) {
      if (!current()) return
      setStreams([])
      setCatalogue('error')
      setSelected(undefined)
      setCredentials(undefined)
      setConfirming(false)
      setError(reason instanceof ApiError && reason.status === 401 ? '登录会话已失效。' : '无法读取我的直播，请刷新重试。')
    } finally {
      if (read === controller) read = undefined
    }
  }

  const changeOpen = (visible: boolean): void => {
    if (open() === visible) return
    batch(() => {
      setOpen(visible)
      if (!visible) clear()
    })
    if (visible) {
      if (intent()) setNotice(CREATE_UNKNOWN)
      void refresh()
    }
  }

  const submit = async (pending: CreateIntent): Promise<void> => {
    if (disposed || read || write || !open() || selected() || pending !== intent() || pending.actor !== actor()) return
    const controller = new AbortController()
    write = controller
    setWriting('create')
    setError('')
    setNotice('')
    const current = () => write === controller && !disposed && open() && actor() === pending.actor && intent() === pending
    try {
      const receipt = await createCreatorStream(pending.input, pending.requestId, controller.signal)
      if (!current()) return
      batch(() => {
        setIntent(undefined)
        showKnownFields(undefined)
        setStreams((list) => [receipt.stream, ...list.filter((item) => item.id !== receipt.stream.id)].slice(0, 50))
        setSelected(receipt.stream)
        setCredentials(receipt.credentials ? { streamId: receipt.stream.id, ...receipt.credentials } : undefined)
        setNotice(receipt.credentials ? '公开直播已创建。' : '公开直播已确认创建。请确认轮换以取得推流凭据。')
      })
    } catch (reason) {
      if (!current()) return
      if (ambiguous(reason) || (reason instanceof ApiError && reason.status === 409)) setError(CREATE_UNKNOWN)
      else {
        setIntent(undefined)
        setError('服务器拒绝创建直播，请检查输入和登录状态。')
      }
    } finally {
      if (write === controller) { write = undefined; setWriting(undefined) }
    }
  }

  const create = (): void => {
    const clean = streamTitle(title())
    if (disposed || !open() || read || write || intent() || selected() || catalogue() !== 'ready' || !actor()) return
    if (!clean) { setError('请输入 1 至 200 字的直播标题。'); return }
    if (typeof crypto.randomUUID !== 'function') { setError('当前浏览器无法生成创建请求标识。'); return }
    const pending = { actor: actor(), requestId: crypto.randomUUID(), input: { title: clean, protocol: protocol() } }
    setIntent(pending)
    showKnownFields(pending)
    void submit(pending)
  }

  const select = (stream: CreatorStream): void => {
    if (!open() || write || catalogue() !== 'ready' || !streams().includes(stream)) return
    setSelected(stream)
    setCredentials(undefined)
    setConfirming(false)
    setNotice(unconfirmedRotation === stream.id ? ROTATE_UNKNOWN : '')
    setError('')
  }

  const back = (): void => {
    if (!selected()) return
    const rotating = writing() === 'rotate'
    if (rotating) {
      write?.abort()
      write = undefined
      setWriting(undefined)
    }
    setSelected(undefined)
    setCredentials(undefined)
    setConfirming(false)
    setNotice(rotating ? ROTATE_UNKNOWN : intent() ? CREATE_UNKNOWN : '')
    setError('')
  }

  const rotate = async (): Promise<void> => {
    const stream = selected()
    const owner = actor()
    if (!open() || disposed || !owner || !stream || !confirming() || read || write || catalogue() !== 'ready') return
    const controller = new AbortController()
    write = controller
    unconfirmedRotation = stream.id
    setWriting('rotate')
    setConfirming(false)
    setCredentials(undefined)
    setNotice('')
    setError('')
    const current = () => write === controller && !disposed && open() && owner === actor() && selected()?.id === stream.id
    try {
      const receipt = await rotateCreatorStream(stream, controller.signal)
      if (!current()) return
      unconfirmedRotation = undefined
      setCredentials({ streamId: stream.id, ...receipt })
      setNotice('推流密钥已轮换。')
    } catch (reason) {
      if (!current()) return
      if (reason instanceof ApiError && (reason.status === 403 || reason.status === 404)) {
        unconfirmedRotation = undefined
        setStreams((list) => list.filter((entry) => entry.id !== stream.id))
        setSelected(undefined)
        setError('此直播已不可管理。')
      } else {
        if (!ambiguous(reason)) unconfirmedRotation = undefined
        setError(ambiguous(reason) ? ROTATE_UNKNOWN : '服务器拒绝轮换推流密钥。')
      }
    } finally {
      if (write === controller) { write = undefined; setWriting(undefined) }
    }
  }

  const copy = async (field: keyof StreamCredentials): Promise<void> => {
    const current = credentials()
    if (!open() || !current || current.streamId !== selected()?.id) return
    try {
      await navigator.clipboard.writeText(current[field])
      if (open() && credentials() === current) setNotice(field === 'key' ? '已复制推流密钥。' : '已复制推流地址。')
    } catch {
      if (open() && credentials() === current) setError('无法访问剪贴板，请手动复制。')
    }
  }

  createComputed(on(actor, () => {
    unconfirmedRotation = undefined
    setIntent(undefined)
    if (open()) changeOpen(false)
    else clear()
  }, { defer: true }))
  onCleanup(() => { disposed = true; read?.abort(); write?.abort() })

  return {
    open, title, protocol, catalogue, streams, selected, credentials, intent, writing, confirming, notice, error,
    changeOpen, refresh, create, select, back, rotate, copy, setTitle,
    changeProtocol: (value: string) => { if (creatorProtocol(value)) setProtocol(value) },
    reconcile: () => { const pending = intent(); if (pending) void submit(pending) },
    showConfirm: () => { if (selected() && !writing()) setConfirming(true) },
    cancelConfirm: () => setConfirming(false),
    hide: () => { setCredentials(undefined); setNotice('已隐藏推流凭据。') },
  }
}
