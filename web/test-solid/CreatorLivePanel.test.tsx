// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CreatorLivePanel } from '../src/features/live/CreatorLivePanel'
import { checkedIngestUrl, creatorStreamList, creatorStreamReceipt } from '../src/features/live/creatorStreams'

const owner = '01ARZ3NDEKTSV4RRFFQ69G5FAA'
const otherOwner = '01ARZ3NDEKTSV4RRFFQ69G5FAB'
const streamId = '01ARZ3NDEKTSV4RRFFQ69G5FAC'
const key = '1234567890abcdef1234567890abcdef'
const replacement = '0123456789abcdef0123456789abcdef'
const channel = { id: streamId, title: '合奏直播', protocol: 'rtmp' as const, status: 'idle' as const }
const privateRow = { ...channel, owner_id: owner, room_id: null, created_at: '2026-12-09T10:00:00Z',
  started_at: null, ended_at: null, hls_path: null }
const ingest = (secret = key) => `rtmp://edge.media.test:11935/live/${secret}`
const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
})

let dispose: (() => void) | undefined
const storage = { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('localStorage', storage)
})

afterEach(() => { dispose?.(); dispose = undefined; vi.unstubAllGlobals() })

function mount() {
  const target = document.createElement('div')
  document.body.append(target)
  const [participantId, setAccount] = createSignal(owner)
  const stop = render(() => <CreatorLivePanel participantId={participantId()} />, target)
  dispose = () => { stop(); target.remove() }
  return { setAccount }
}

function button(label: string): HTMLButtonElement {
  const candidate = [...document.querySelectorAll('button')].find((element) => element.textContent?.trim() === label)
  if (!candidate) throw new Error(`Missing button ${label}`)
  return candidate
}

function fillTitle(value: string): void {
  const input = document.querySelector<HTMLInputElement>('form[aria-label="创建公开直播"] input')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const credentials = () => document.querySelector('[data-creator-credentials]')
const inputs = () => [...(credentials()?.querySelectorAll('input') ?? [])].map((input) => input.value)
const entry = () => document.querySelector(`[data-creator-stream-id="${streamId}"]`)
const untilLoaded = () => vi.waitFor(() => expect(button('创建公开直播').disabled).toBe(false))

describe('current creator public live panel', () => {
  it('creates through the owner route and copies only from this explicit credential view', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ streams: [] }))
      .mockResolvedValueOnce(json({ ...channel, stream_key: key, ingest_url: ingest() }, 201))
      .mockResolvedValueOnce(json({ streams: [privateRow] }))
    const copy = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText: copy } })
    vi.stubGlobal('fetch', fetch)
    mount()
    expect(fetch).not.toHaveBeenCalled()
    button('管理我的直播').click()
    await untilLoaded()
    fillTitle('  合奏直播  ')
    button('创建公开直播').click()
    await vi.waitFor(() => expect(inputs()).toEqual([ingest(), key]))
    expect(fetch.mock.calls[1]).toEqual(['/api/live/my-streams', expect.objectContaining({ method: 'POST',
      body: JSON.stringify({ title: channel.title, protocol: channel.protocol }),
      headers: expect.objectContaining({ 'Idempotency-Key': expect.stringMatching(/^[a-f0-9-]{36}$/) }),
    })])
    expect(credentials()?.querySelector('a')).toBeNull()
    expect(copy).not.toHaveBeenCalled()
    button('复制推流地址').click(); button('复制推流密钥').click()
    expect(copy.mock.calls).toEqual([[ingest()], [key]])
    button('隐藏推流凭据').click()
    expect(credentials()).toBeNull()
    button('返回我的直播').click()
    expect(entry()?.getAttribute('data-creator-status')).toBe('idle')
    button('关闭创作者面板').click(); button('管理我的直播').click()
    await vi.waitFor(() => expect(entry()).not.toBeNull())
    button('管理').click()
    expect(credentials()).toBeNull()
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it('retains the exact create attempt when the response is lost and recovers credentials by confirmed rotation only', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ streams: [] }))
      .mockRejectedValueOnce(new TypeError('failed to receive response'))
      .mockResolvedValueOnce(json({ streams: [privateRow] }))
      .mockResolvedValueOnce(json({ ...channel, stream_key: null, ingest_url: null }))
      .mockResolvedValueOnce(json({ stream_key: replacement, ingest_url: ingest(replacement) }))
    vi.stubGlobal('fetch', fetch)
    mount(); button('管理我的直播').click(); await untilLoaded()
    fillTitle(channel.title); button('创建公开直播').click()
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('创建结果未确认'))
    expect(fetch).toHaveBeenCalledTimes(2)
    button('关闭创作者面板').click(); button('管理我的直播').click()
    await vi.waitFor(() => expect(button('核对原创建结果').disabled).toBe(false))
    expect(fetch).toHaveBeenCalledTimes(3)
    button('核对原创建结果').click()
    await vi.waitFor(() => expect(document.querySelector('[data-creator-stream-detail]')?.getAttribute('data-creator-stream-detail')).toBe(streamId))
    const [, first] = fetch.mock.calls[1]
    const [, replay] = fetch.mock.calls[3]
    expect(first.body).toBe(replay.body)
    expect(first.headers['Idempotency-Key']).toBe(replay.headers['Idempotency-Key'])
    expect(credentials()).toBeNull()
    button('轮换推流密钥').click()
    expect(fetch).toHaveBeenCalledTimes(4)
    button('确认轮换推流密钥').click()
    await vi.waitFor(() => expect(inputs()).toEqual([ingest(replacement), replacement]))
    expect(fetch.mock.calls[4]).toEqual([`/api/live/my-streams/${streamId}/rotate-key`, expect.objectContaining({ method: 'POST' })])
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it('releases a pending secret response on account change and does not replay a rotation', async () => {
    let respond!: (value: Response) => void
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ streams: [privateRow] }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve }))
      .mockResolvedValueOnce(json({ streams: [] }))
    vi.stubGlobal('fetch', fetch)
    const panel = mount()
    button('管理我的直播').click(); await vi.waitFor(() => expect(entry()).not.toBeNull())
    button('管理').click(); button('轮换推流密钥').click(); button('确认轮换推流密钥').click()
    const signal = fetch.mock.calls[1][1].signal as AbortSignal
    panel.setAccount(otherOwner)
    expect(signal.aborted).toBe(true)
    button('管理我的直播').click(); await untilLoaded()
    const response = json({ stream_key: key, ingest_url: ingest() })
    respond(response)
    await vi.waitFor(() => expect(response.bodyUsed).toBe(true))
    expect(credentials()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('verifies a lost slow-mode response with a read and does not repeat the save', async () => {
    const policy = { stream_id: streamId, slow_mode_secs: 0, follower_only: false, subscriber_only: false }
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ streams: [privateRow] }))
      .mockResolvedValueOnce(json(policy))
      .mockRejectedValueOnce(new TypeError('response lost'))
      .mockResolvedValueOnce(json({ ...policy, slow_mode_secs: 60 }))
    vi.stubGlobal('fetch', fetch)
    mount(); button('管理我的直播').click(); await vi.waitFor(() => expect(entry()).not.toBeNull())
    button('管理').click(); button('聊天慢速设置').click()
    const seconds = () => document.querySelector<HTMLInputElement>('[data-creator-slow-seconds]')
    await vi.waitFor(() => expect(seconds()?.value).toBe('0'))
    seconds()!.value = '60'
    seconds()!.dispatchEvent(new Event('input', { bubbles: true }))
    button('保存聊天慢速').click()
    await vi.waitFor(() => expect(document.querySelector('[data-creator-chat-settings] [role=alert]')?.textContent).toContain('未确认'))
    expect(button('保存聊天慢速').disabled).toBe(true)
    button('核对当前聊天设置').click()
    await vi.waitFor(() => expect(document.querySelector('[data-creator-chat-settings] [role=status]')?.textContent).toContain('已确认'))
    expect(seconds()?.value).toBe('60')
    expect(fetch.mock.calls[2][1].body).toBe(JSON.stringify({ slow_mode_secs: 60, expected_slow_mode_secs: 0 }))
    expect(fetch.mock.calls.map(([, options]) => options.method)).toEqual(['GET', 'GET', 'PUT', 'GET'])
  })

  it('rejects leaked directory credentials, invalid receipt scopes and mismatched ingest addresses', () => {
    expect(checkedIngestUrl(ingest(), 'rtmp', key)).toBe(ingest())
    expect(checkedIngestUrl(`srt://[2001:db8::42]:11936?streamid=${key}`, 'srt', key)).toContain(':11936?')
    expect(checkedIngestUrl(`https://ingest.media.test/whip/${key}`, 'whip', key)).toContain('/whip/')
    for (const value of [ingest(replacement), `rtmp://user@edge.media.test:11935/live/${key}`, `${ingest()}?trace=yes`,
      `rtmp://edge.media.test:11935/live/other/../${key}`, `${ingest()}#now`, `javascript://edge.media.test/live/${key}`]) {
      expect(checkedIngestUrl(value, 'rtmp', key)).toBeUndefined()
    }
    expect(() => creatorStreamList({ streams: [{ ...privateRow, room_id: streamId }] }, owner)).toThrow()
    expect(() => creatorStreamList({ streams: [{ ...privateRow, stream_key: key }] }, owner)).toThrow()
    expect(() => creatorStreamList({ streams: [privateRow] }, otherOwner)).toThrow()
    expect(() => creatorStreamReceipt({ ...channel, title: '其他直播', stream_key: key, ingest_url: ingest() }, channel)).toThrow()
  })
})
