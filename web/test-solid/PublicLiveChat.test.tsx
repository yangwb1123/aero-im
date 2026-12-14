// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PublicLiveChat } from '../src/features/live/PublicLiveChat'
import { checkedPublicChatHistory, checkedPublicChatPage, slowModeWaitSeconds, type PublicChatLine, type PublicChatStatus } from '../src/features/live/publicLiveChatApi'

const STREAM = '01ARZ3NDEKTSV4RRFFQ69G5FAA'
const OTHER_STREAM = '01ARZ3NDEKTSV4RRFFQ69G5FAB'
const ACTOR = '01ARZ3NDEKTSV4RRFFQ69G5FAC'
const OTHER_ACTOR = '01ARZ3NDEKTSV4RRFFQ69G5FAD'
const ORDINAL_BASE = 9007199254740990n
const CHAT = `/api/live/public-streams/${STREAM}/chat`
const urlAt = (after: string) => `${CHAT}?limit=50&after=${after}`
const historyAt = (before: string) => `${CHAT}/history?limit=50&before=${before}`
const ordinalAt = (index: number) => (ORDINAL_BASE + BigInt(index)).toString()
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function line(index: number, overrides: Partial<PublicChatLine> = {}): PublicChatLine {
  return { id: `${STREAM.slice(0, 24)}${alphabet[index >>> 5]}${alphabet[index & 31]}`,
    stream_id: STREAM, sender_id: OTHER_ACTOR, sender_name: '直播观众', body: `消息 ${index}`,
    is_subscriber: false, created_at: '2026-12-09T10:00:00.123456Z', ordinal: ordinalAt(index), ...overrides }
}

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
})
const page = (entries: PublicChatLine[], after: string | null = null, status: PublicChatStatus = 'live', streamId = STREAM) => ({
  stream_id: streamId, status, lines: entries, next_after: entries.at(-1)?.ordinal ?? after,
})
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-public-chat-id]')]
const renderedOrdinals = () => rows().map((row) => row.dataset.publicChatOrdinal)
const button = (label: string) => [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)

let dispose: (() => void) | undefined

beforeEach(() => {
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
})

afterEach(() => { dispose?.(); dispose = undefined; vi.useRealTimers(); vi.unstubAllGlobals() })

function mount() {
  const [stream, setStream] = createSignal<string | undefined>(STREAM)
  const [actor, setActor] = createSignal(ACTOR)
  const onStatus = vi.fn()
  const onAccessLost = vi.fn()
  const target = document.createElement('div')
  document.body.append(target)
  const stop = render(() => <PublicLiveChat streamId={stream()} participantId={actor()} onStatus={onStatus} onAccessLost={onAccessLost} />, target)
  dispose = () => { stop(); target.remove() }
  return { setStream, setActor, onStatus, onAccessLost }
}

function send(body: string): void {
  const input = document.querySelector<HTMLTextAreaElement>('[data-public-chat-input]')!
  input.value = body
  input.dispatchEvent(new Event('input', { bubbles: true }))
  expect(button('发送聊天')?.disabled).toBe(false)
  button('发送聊天')!.click()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((accept) => { resolve = accept })
  return { resolve, promise }
}

describe('current public live chat', () => {
  it('anchors an empty initial tail at zero, drains at most four pages and keeps the latest 100 rows', async () => {
    vi.useFakeTimers()
    const entries = Array.from({ length: 205 }, (_, index) => line(index + 1))
    const fetch = vi.fn(async (path: string) => {
      const after = new URL(path, 'https://test.local').searchParams.get('after')
      if (after === null) return json(page([]))
      return json(page(entries.filter((row) => BigInt(row.ordinal) > BigInt(after)).slice(0, 50), after))
    })
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledExactlyOnceWith('live'))
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([`${CHAT}?limit=50`])
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([`${CHAT}?limit=50`, ...['0', ordinalAt(50), ordinalAt(100), ordinalAt(150)].map(urlAt)])
    expect(renderedOrdinals()).toEqual(entries.slice(100, 200).map((row) => row.ordinal))
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(urlAt(ordinalAt(200)))
    expect(renderedOrdinals()).toEqual(entries.slice(105).map((row) => row.ordinal))
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(urlAt(ordinalAt(205)))
    expect(renderedOrdinals()).toHaveLength(100)
  })

  it('renders the POST acknowledgement without skipping a preceding line in the GET feed', async () => {
    vi.useFakeTimers()
    const existing = line(1)
    const neighbor = line(2)
    const own = line(3, { sender_id: ACTOR, body: '自己的消息' })
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([existing])))
      .mockResolvedValueOnce(json({ stream_id: STREAM, status: 'live', line: own }))
      .mockResolvedValueOnce(json(page([neighbor, own], existing.ordinal)))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledExactlyOnceWith('live'))
    send(own.body)
    await vi.waitFor(() => expect(renderedOrdinals()).toEqual([existing.ordinal, own.ordinal]))
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch.mock.calls[2][0]).toBe(urlAt(existing.ordinal))
    expect(renderedOrdinals()).toEqual([existing.ordinal, neighbor.ordinal, own.ordinal])
  })

  it('keeps a slow-mode draft and waits for a manual retry after the confirmed relative delay', async () => {
    vi.useFakeTimers()
    const own = line(1, { sender_id: ACTOR, body: '慢速草稿' })
    const refusal = { code: 'forbidden', reason: 'slow_mode', retry_after_secs: 2 }
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([])))
      .mockResolvedValueOnce(json(refusal, 403))
      .mockResolvedValueOnce(json({ stream_id: STREAM, status: 'live', line: own }))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledWith('live'))
    send(own.body)
    await vi.waitFor(() => expect(document.querySelector('[role=alert]')?.textContent).toContain('2 秒后可重试'))
    const input = document.querySelector<HTMLTextAreaElement>('[data-public-chat-input]')!
    expect(input.value).toBe(own.body)
    expect(input.readOnly).toBe(false)
    expect(button('发送聊天')?.disabled).toBe(true)
    expect(button('核对原消息')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(2000)
    expect(button('发送聊天')?.disabled).toBe(false)
    expect(fetch).toHaveBeenCalledTimes(2)
    button('发送聊天')!.click()
    await vi.waitFor(() => expect(renderedOrdinals()).toEqual([own.ordinal]))
    const first = JSON.parse(fetch.mock.calls[1][1].body)
    const retry = JSON.parse(fetch.mock.calls[2][1].body)
    expect(retry.body).toBe(first.body)
    expect(retry.request_id).not.toBe(first.request_id)
    for (const retry_after_secs of [0, 1.5, '2', 86_401]) {
      expect(slowModeWaitSeconds(403, { ...refusal, retry_after_secs })).toBeUndefined()
    }
    expect(slowModeWaitSeconds(429, refusal)).toBeUndefined()
    expect(slowModeWaitSeconds(403, { ...refusal, reason: 'banned' })).toBeUndefined()
  })

  it('checks the original UUID and text only on explicit action, even after an ended status and a duplicate feed row', async () => {
    vi.useFakeTimers()
    const original = line(1, { sender_id: ACTOR, body: '仍保留原消息' })
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([])))
      .mockRejectedValueOnce(new TypeError('response lost'))
      .mockResolvedValueOnce(json(page([original], '0', 'ended')))
      .mockResolvedValueOnce(json({ stream_id: STREAM, status: 'ended', line: original }))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledWith('live'))
    send(`\u0085 ${original.body} \u0085`)
    await vi.waitFor(() => expect(button('核对原消息')).toBeTruthy())
    const firstIntent = JSON.parse(fetch.mock.calls[1][1].body)
    expect(firstIntent).toEqual({ request_id: expect.stringMatching(/^[a-f0-9-]{36}$/), body: original.body })
    await vi.advanceTimersByTimeAsync(4000)
    expect(view.onStatus.mock.calls).toEqual([['live'], ['ended']])
    expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1)
    expect(button('发送聊天')).toBeUndefined()
    const input = document.querySelector<HTMLTextAreaElement>('[data-public-chat-input]')!
    expect(input.readOnly).toBe(true)
    button('核对原消息')!.click()
    await vi.waitFor(() => expect(button('核对原消息')).toBeUndefined())
    expect(JSON.parse(fetch.mock.calls[3][1].body)).toEqual(firstIntent)
    expect(renderedOrdinals()).toEqual([original.ordinal])
  })

  it('does not restore a live status from a late acknowledgement after a newer GET confirms ended', async () => {
    vi.useFakeTimers()
    const acknowledgement = deferred<Response>()
    const own = line(1, { sender_id: ACTOR, body: '延迟回执' })
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([])))
      .mockReturnValueOnce(acknowledgement.promise)
      .mockResolvedValueOnce(json(page([], '0', 'ended')))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledWith('live'))
    send(own.body)
    await vi.advanceTimersByTimeAsync(4000)
    expect(view.onStatus.mock.calls).toEqual([['live'], ['ended']])
    acknowledgement.resolve(json({ stream_id: STREAM, status: 'live', line: own }))
    await vi.waitFor(() => expect(renderedOrdinals()).toEqual([own.ordinal]))
    expect(view.onStatus.mock.calls).toEqual([['live'], ['ended']])
    expect(button('发送聊天')).toBeUndefined()
  })

  it.each(['stream', 'account', 'close'])('clears and aborts in-flight chat requests when scope changes by %s', async (change) => {
    vi.useFakeTimers()
    const lateRead = deferred<Response>()
    const lateWrite = deferred<Response>()
    const own = line(2, { sender_id: ACTOR, body: '旧范围原消息' })
    const newStream = change === 'stream' ? OTHER_STREAM : STREAM
    const fresh = line(3, { stream_id: newStream, body: '新范围消息' })
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([line(1)])))
      .mockReturnValueOnce(lateWrite.promise)
      .mockReturnValueOnce(lateRead.promise)
      .mockResolvedValueOnce(json(page([fresh], null, 'idle', newStream)))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledWith('live'))
    send(own.body)
    await vi.advanceTimersByTimeAsync(4000)
    if (change === 'stream') view.setStream(OTHER_STREAM)
    else if (change === 'account') view.setActor(OTHER_ACTOR)
    else view.setStream(undefined)
    expect((fetch.mock.calls[1][1].signal as AbortSignal).aborted).toBe(true)
    expect((fetch.mock.calls[2][1].signal as AbortSignal).aborted).toBe(true)
    expect(rows()).toHaveLength(0)
    lateRead.resolve(json(page([line(2)], line(1).ordinal, 'ended')))
    lateWrite.resolve(json({ stream_id: STREAM, status: 'ended', line: own }))
    await vi.advanceTimersByTimeAsync(0)
    expect(renderedOrdinals()).toEqual(change === 'close' ? [] : [fresh.ordinal])
    expect(view.onStatus.mock.calls).toEqual(change === 'close' ? [['live']] : [['live'], ['idle']])
    expect(button('核对原消息')).toBeUndefined()
    expect(view.onAccessLost).not.toHaveBeenCalled()
  })

  it('keeps the feed after a write-only moderation denial, but clears it on a later read scope loss', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([line(1)])))
      .mockResolvedValueOnce(json({ code: 'forbidden' }, 403))
      .mockResolvedValueOnce(json({ code: 'not_found' }, 404))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledWith('live'))
    send('禁言范围')
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('无法发送'))
    expect(renderedOrdinals()).toEqual([line(1).ordinal])
    expect(view.onAccessLost).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4000)
    expect(rows()).toHaveLength(0)
    expect(button('发送聊天')).toBeUndefined()
    expect(view.onAccessLost).toHaveBeenCalledExactlyOnceWith(STREAM, expect.objectContaining({ status: 404 }))
    await vi.advanceTimersByTimeAsync(8000)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('pages older chat independently while the forward feed confirms the stream ended', async () => {
    vi.useFakeTimers()
    const older = Array.from({ length: 50 }, (_, index) => line(index + 2))
    const latest = line(52)
    const late = line(53)
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([latest])))
      .mockResolvedValueOnce(json({ stream_id: STREAM, lines: older, next_before: older[0].ordinal }))
      .mockResolvedValueOnce(json({ stream_id: STREAM, lines: [line(1)], next_before: null }))
      .mockResolvedValueOnce(json(page([late], latest.ordinal, 'ended')))
      .mockResolvedValueOnce(json({ stream_id: STREAM, lines: older, next_before: older[0].ordinal }))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledExactlyOnceWith('live'))
    button('查看更早聊天')!.click()
    await vi.waitFor(() => expect(renderedOrdinals()).toEqual(older.map((entry) => entry.ordinal)))
    expect(fetch.mock.calls[1][0]).toBe(historyAt(latest.ordinal))
    expect(button('发送聊天')).toBeUndefined()
    button('上一页聊天')!.click()
    await vi.waitFor(() => expect(renderedOrdinals()).toEqual([line(1).ordinal]))
    expect(fetch.mock.calls[2][0]).toBe(historyAt(older[0].ordinal))
    expect(button('上一页聊天')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(4000)
    expect(fetch.mock.calls[3][0]).toBe(urlAt(latest.ordinal))
    expect(renderedOrdinals()).toEqual([line(1).ordinal])
    expect(view.onStatus.mock.calls).toEqual([['live'], ['ended']])
    button('返回最新聊天')!.click()
    expect(renderedOrdinals()).toEqual([latest.ordinal, late.ordinal])
    expect(button('发送聊天')).toBeUndefined()
    button('查看更早聊天')!.click()
    await vi.waitFor(() => expect(renderedOrdinals()).toEqual(older.map((entry) => entry.ordinal)))
    expect(fetch.mock.calls[4][0]).toBe(historyAt(latest.ordinal))
  })

  it.each(['history', 'stream', 'account', 'close'])('ignores a late history page after leaving %s', async (scope) => {
    vi.useFakeTimers()
    const late = deferred<Response>()
    const newStream = scope === 'stream' ? OTHER_STREAM : STREAM
    const fresh = line(5, { stream_id: newStream })
    const first = line(4)
    const fetch = vi.fn()
      .mockResolvedValueOnce(json(page([first])))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(json(page([fresh], null, 'idle', newStream)))
    vi.stubGlobal('fetch', fetch)
    const view = mount()
    await vi.waitFor(() => expect(view.onStatus).toHaveBeenCalledWith('live'))
    button('查看更早聊天')!.click()
    if (scope === 'history') button('返回最新聊天')!.click()
    else if (scope === 'stream') view.setStream(OTHER_STREAM)
    else if (scope === 'account') view.setActor(OTHER_ACTOR)
    else view.setStream(undefined)
    expect((fetch.mock.calls[1][1].signal as AbortSignal).aborted).toBe(true)
    late.resolve(json({ stream_id: STREAM, lines: [line(2)], next_before: null }))
    await vi.advanceTimersByTimeAsync(0)
    expect(document.querySelector('[data-public-chat-history]')).toBeNull()
    expect(renderedOrdinals()).toEqual(scope === 'close' ? [] : [scope === 'history' ? first.ordinal : fresh.ordinal])
  })

  it('rejects inconsistent ordinals, cursors and stream identifiers', () => {
    const oldest = line(1)
    const newest = line(2, { ordinal: '9223372036854775807' })
    expect(checkedPublicChatPage(page([oldest, newest]), STREAM, null).next_after).toBe(newest.ordinal)
    expect(checkedPublicChatPage(page([], newest.ordinal), STREAM, newest.ordinal).next_after).toBe(newest.ordinal)
    for (const invalid of [page([newest, oldest]), page([oldest, { ...newest, id: oldest.id }]),
      page([{ ...oldest, stream_id: OTHER_STREAM }]), page([{ ...oldest, ordinal: '01' }]),
      page([{ ...oldest, ordinal: '9223372036854775808' }]), { ...page([oldest]), next_after: newest.ordinal }]) {
      expect(() => checkedPublicChatPage(invalid, STREAM, null)).toThrow()
    }
    const firstHistory = { stream_id: STREAM, lines: [oldest], next_before: null }
    expect(checkedPublicChatHistory(firstHistory, STREAM, newest.ordinal).lines[0].ordinal).toBe(oldest.ordinal)
    for (const invalid of [{ ...firstHistory, lines: [newest] }, { ...firstHistory, stream_id: OTHER_STREAM },
      { ...firstHistory, lines: [oldest, oldest] }, { ...firstHistory, next_before: oldest.ordinal },
      { ...firstHistory, next_before: newest.ordinal }]) {
      expect(() => checkedPublicChatHistory(invalid, STREAM, newest.ordinal)).toThrow()
    }
  })
})
