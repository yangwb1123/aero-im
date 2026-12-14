// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CallHistoryPanel } from '../src/features/calls/CallHistoryPanel'
import { callHistoryPage } from '../src/features/calls/callHistoryApi'
import { callReportPage } from '../src/features/calls/callReportApi'

const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const ANOTHER_ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const ACTOR = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
const ANOTHER_ACTOR = '01ARZ3NDEKTSV4RRFFQ69G5FAY'
const CALL = '01ARZ3NDEKTSV4RRFFQ69G5FAZ'
const OTHER_CALL = '01ARZ3NDEKTSV4RRFFQ69G5FB0'
const START = '2026-12-09T10:00:00.123456Z'
const END = '2026-12-09T10:18:00Z'
const OPAQUE = 'cursor+/|%=next'

const call = { id: CALL, room_id: ROOM, initiator: ACTOR, kind: 'video', started_at: START, ended_at: END, end_reason: 'declined' }
const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
})

let cleanup: (() => void) | undefined

function mount() {
  const target = document.createElement('div')
  document.body.append(target)
  const [room, setRoom] = createSignal(ROOM)
  const [actor, setActor] = createSignal(ACTOR)
  const accessLost = vi.fn()
  const dispose = render(() => <CallHistoryPanel roomId={room()} participantId={actor()}
    participantName={(id) => id === ACTOR ? '林可' : ''} onAccessLost={accessLost} />, target)
  cleanup = () => { dispose(); target.remove() }
  return { setRoom, setActor, accessLost }
}

function button(label: string) {
  const value = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label)
  if (!value) throw new Error(`Missing button ${label}`)
  return value
}

const entry = (id = CALL) => document.querySelector(`[data-call-history-id="${id}"]`)
const report = () => document.querySelector('[data-call-report-id]')
const caption = () => [...document.querySelectorAll('[data-call-caption-id]')]
const openReport = (id = CALL) => entry(id)?.querySelector('button')?.click()

function line(index: number, text = `字幕 ${index}`) {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
  const id = `${CALL.slice(0, -2)}${alphabet[Math.floor(index / 32)]}${alphabet[index % 32]}`
  return { id, speaker_id: ACTOR, text, text_truncated: false,
    created_at: `2026-12-09T10:00:00.${String(index).padStart(6, '0')}Z` }
}

function reportPage(lines = [line(1)], scope: { room?: string; call?: string; next?: string } = {}) {
  return { room_id: scope.room ?? ROOM, call_id: scope.call ?? CALL, lines, recap: null, recap_truncated: false,
    next_cursor: scope.next ?? null }
}

const reportPath = `/api/rooms/${ROOM}/calls/${CALL}/report`
const firstPage = () => Array.from({ length: 40 }, (_, index) => line(index + 1))

beforeEach(() => {
  vi.stubGlobal('Blob', NodeBlob)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
})

afterEach(() => {
  cleanup?.()
  vi.unstubAllGlobals()
})

describe('current conversation call history', () => {
  it('loads the room default page on demand and presents terminal and pending calls', async () => {
    const fetch = vi.fn(async () => json({ calls: [call, {
      ...call, id: OTHER_CALL, initiator: ANOTHER_ACTOR, kind: 'audio', ended_at: null, end_reason: undefined,
    }] }))
    vi.stubGlobal('fetch', fetch)
    mount()
    expect(fetch).not.toHaveBeenCalled()
    button('通话记录').click()
    await vi.waitFor(() => expect(entry()?.textContent).toContain('已拒绝'))
    expect(fetch.mock.calls).toEqual([[`/api/rooms/${ROOM}/calls`, expect.objectContaining({ method: 'GET' })]])
    expect(entry()?.textContent).toContain('视频通话')
    expect(entry()?.textContent).toContain('林可')
    expect([...entry()!.querySelectorAll('time')].map((value) => value.dateTime)).toEqual([START, END])
    expect(entry(OTHER_CALL)?.textContent).toContain('语音通话')
    expect(entry(OTHER_CALL)?.textContent).toContain('尚未结束')
    expect(entry(OTHER_CALL)?.querySelector('button')).toBeNull()
    expect(entry()?.querySelector('button')?.textContent).toBe('字幕与复盘')
    expect(entry(OTHER_CALL)?.textContent).toContain(ANOTHER_ACTOR)
    button('关闭通话记录').click()
    expect(entry()).toBeNull()
  })

  it.each([401, 403])('clears the prior page on %d of a fresh read', async (status) => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ calls: [call] }))
      .mockResolvedValueOnce(json({ msg: 'denied' }, status))
    vi.stubGlobal('fetch', fetch)
    const panel = mount()
    button('通话记录').click()
    await vi.waitFor(() => expect(entry()).not.toBeNull())
    button('刷新通话记录').click()
    expect(entry()).toBeNull()
    await vi.waitFor(() => expect(panel.accessLost).toHaveBeenCalledExactlyOnceWith(ROOM, expect.objectContaining({ status })))
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(status === 401 ? '登录会话已失效。' : '当前会话不可访问。')
    expect(entry()).toBeNull()
  })

  it.each(['room', 'actor', 'close'])('ignores an in-flight response after the %s changes', async (action) => {
    let respond!: (value: Response) => void
    const fetch = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve }))
      .mockResolvedValueOnce(json({ calls: [] }))
    vi.stubGlobal('fetch', fetch)
    const panel = mount()
    button('通话记录').click()
    const firstSignal = fetch.mock.calls[0][1].signal as AbortSignal
    if (action === 'room') panel.setRoom(ANOTHER_ROOM)
    else if (action === 'actor') panel.setActor(ANOTHER_ACTOR)
    else button('关闭通话记录').click()
    expect(firstSignal.aborted).toBe(true)
    button('通话记录').click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('当前会话没有通话记录。'))
    const lateResponse = json({ calls: [call] })
    respond(lateResponse)
    await vi.waitFor(() => expect(lateResponse.bodyUsed).toBe(true))
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(entry()).toBeNull()
    expect(fetch.mock.calls[1][0]).toBe(`/api/rooms/${action === 'room' ? ANOTHER_ROOM : ROOM}/calls`)
    expect(panel.accessLost).not.toHaveBeenCalled()
  })

  it('rejects wrong-room, duplicate, malformed and oversized history pages', () => {
    for (const calls of [[{ ...call, room_id: ANOTHER_ROOM }], [call, call], [{ ...call, started_at: 'bad' }], Array(51).fill(call)]) {
      expect(() => callHistoryPage({ calls }, ROOM)).toThrow('通话记录响应格式或房间归属无效')
    }
  })
})

describe('stored call captions and recap', () => {
  it('opens an ended call in the original dialog, treats stored text as plain text, and restores row focus', async () => {
    const literal = '<img src=x onerror=alert(1)>\n转录原文'
    const fetch = vi.fn().mockResolvedValueOnce(json({ calls: [call] }))
      .mockResolvedValueOnce(json({ ...reportPage([{ ...line(1, literal), text_truncated: true }]),
        recap: '**原样复盘**', recap_truncated: true }))
    vi.stubGlobal('fetch', fetch)
    mount(); button('通话记录').click()
    await vi.waitFor(() => expect(entry()).not.toBeNull())
    const dialog = document.querySelector('[role="dialog"]')
    openReport()
    await vi.waitFor(() => expect(caption()[0]?.textContent).toContain(literal))
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
    expect(document.querySelector('[role="dialog"]')).toBe(dialog)
    expect(document.activeElement?.textContent).toBe('字幕与复盘')
    expect(report()?.querySelector('img')).toBeNull()
    expect(report()?.textContent).toContain('**原样复盘**')
    expect(report()?.textContent).toContain('复盘内容已截断')
    expect(caption()[0]?.textContent).toContain('该条字幕已截断')
    expect(caption()[0]?.textContent).toContain('林可')
    expect(fetch.mock.calls[1][0]).toBe(reportPath)
    button('返回通话记录').click()
    expect(caption()).toHaveLength(0)
    await vi.waitFor(() => expect(document.activeElement).toBe(entry()?.querySelector('button')))
  })

  it('uses the opaque cursor unchanged, replaces the current page, and rereads the previous page', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ calls: [call] }))
      .mockResolvedValueOnce(json(reportPage(firstPage(), { next: OPAQUE })))
      .mockResolvedValueOnce(json(reportPage([line(41)])))
      .mockResolvedValueOnce(json(reportPage([])))
    vi.stubGlobal('fetch', fetch)
    mount(); button('通话记录').click()
    await vi.waitFor(() => expect(entry()).not.toBeNull()); openReport()
    await vi.waitFor(() => expect(caption()).toHaveLength(40))
    const next = button('下一页字幕')
    next.focus(); next.click()
    expect(caption()).toHaveLength(0)
    await vi.waitFor(() => expect(caption()).toHaveLength(1))
    expect(caption()[0]?.textContent).toContain('字幕 41')
    const second = new URL(fetch.mock.calls[2][0], 'https://example.test')
    expect(second.pathname).toBe(reportPath)
    expect(second.searchParams.get('after')).toBe(OPAQUE)
    expect(document.activeElement).toBe(next)
    button('上一页字幕').click()
    await vi.waitFor(() => expect(report()?.textContent).toContain('本页暂无已保存字幕'))
    expect(report()?.textContent).toContain('暂无已保存复盘')
    expect(fetch.mock.calls[3][0]).toBe(reportPath)
  })

  it('fences a delayed first report when returning and selecting a different call', async () => {
    let respond!: (value: Response) => void
    const fetch = vi.fn().mockResolvedValueOnce(json({ calls: [call, { ...call, id: OTHER_CALL }] }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve }))
      .mockResolvedValueOnce(json(reportPage([line(2, '新选择')], { call: OTHER_CALL })))
    vi.stubGlobal('fetch', fetch)
    const view = mount(); button('通话记录').click()
    await vi.waitFor(() => expect(entry()).not.toBeNull()); openReport()
    const pending = fetch.mock.calls[1][1].signal as AbortSignal
    button('返回通话记录').click(); openReport(OTHER_CALL)
    expect(pending.aborted).toBe(true)
    await vi.waitFor(() => expect(caption()[0]?.textContent).toContain('新选择'))
    const late = json(reportPage([line(1, '迟到原通话')]), 403)
    respond(late)
    await vi.waitFor(() => expect(late.bodyUsed).toBe(true))
    expect(caption()[0]?.textContent).not.toContain('迟到原通话')
    expect(view.accessLost).not.toHaveBeenCalled()
  })

  it.each(['room', 'account'])('clears all report content and ignores late data after a %s switch', async (changed) => {
    let respond!: (value: Response) => void
    const fetch = vi.fn().mockResolvedValueOnce(json({ calls: [call] }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { respond = resolve }))
    vi.stubGlobal('fetch', fetch)
    const view = mount(); button('通话记录').click()
    await vi.waitFor(() => expect(entry()).not.toBeNull()); openReport()
    const pending = fetch.mock.calls[1][1].signal as AbortSignal
    if (changed === 'room') view.setRoom(ANOTHER_ROOM)
    else view.setActor(ANOTHER_ACTOR)
    expect(pending.aborted).toBe(true)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    const late = json(reportPage())
    respond(late)
    await vi.waitFor(() => expect(late.bodyUsed).toBe(true))
    expect(report()).toBeNull()
  })

  it.each([401, 403, 404])('clears consumed captions on %d and only invalidates history when room access is lost', async (status) => {
    const fetch = vi.fn().mockResolvedValueOnce(json({ calls: [call] }))
      .mockResolvedValueOnce(json(reportPage(firstPage(), { next: OPAQUE })))
      .mockResolvedValueOnce(json({ msg: 'denied' }, status))
    vi.stubGlobal('fetch', fetch)
    const view = mount(); button('通话记录').click()
    await vi.waitFor(() => expect(entry()).not.toBeNull()); openReport()
    await vi.waitFor(() => expect(caption()).toHaveLength(40))
    button('下一页字幕').click()
    expect(caption()).toHaveLength(0)
    await vi.waitFor(() => expect(report()?.querySelector('[role="alert"]')).not.toBeNull())
    if (status === 404) expect(view.accessLost).not.toHaveBeenCalled()
    else expect(view.accessLost).toHaveBeenCalledExactlyOnceWith(ROOM, expect.objectContaining({ status }))
    button('返回通话记录').click()
    expect(entry() !== null).toBe(status === 404)
  })

  it('rejects mismatched scope, invalid bounds, duplicate rows and stale cursors without millisecond rounding', () => {
    const earlier = { ...line(2), created_at: '2026-12-09T10:00:00.000001Z' }
    const later = { ...line(1), created_at: '2026-12-09T10:00:00.000002Z' }
    expect(callReportPage(reportPage([earlier, later]), ROOM, CALL).lines).toEqual([earlier, later])
    for (const value of [reportPage([later, earlier]), reportPage([earlier, earlier]), reportPage([earlier], { room: ANOTHER_ROOM }),
      reportPage([earlier], { call: OTHER_CALL }), reportPage([line(1, '界'.repeat(1025))]), reportPage(firstPage(), { next: OPAQUE }),
      reportPage([earlier], { next: 'x' }), { ...reportPage(), recap_truncated: true }]) {
      expect(() => callReportPage(value, ROOM, CALL, OPAQUE)).toThrow()
    }
    expect(() => callReportPage(reportPage([earlier]), ROOM, CALL, OPAQUE, later)).toThrow()
  })
})
