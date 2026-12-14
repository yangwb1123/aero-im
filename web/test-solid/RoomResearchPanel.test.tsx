// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Blob as NodeBlob } from 'node:buffer'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { ApiError } from '../src/api'
import type { RequestOptions } from '../src/core/api/http'
import { RoomResearchPanel } from '../src/features/research/RoomResearchPanel'
import {
  SAVED_SEARCH_PAGE_LIMIT, SAVED_SEARCH_RECEIPT_BYTES, SAVED_SEARCH_RESPONSE_BYTES,
  researchApi, savedSearchCreated, savedSearchDeleted, savedSearchMonitorReceipt, savedSearchPage,
  savedSearchReceiptOverflow, type SavedSearch, type SavedSearchPageRow,
} from '../src/features/research/api'

const api = vi.hoisted(() => ({
  searchRoom: vi.fn(), askRoom: vi.fn(), summarizeRoom: vi.fn(),
  listSavedSearches: vi.fn(), createSavedSearch: vi.fn(), deleteSavedSearch: vi.fn(), setSavedSearchMonitor: vi.fn(),
}))
const http = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('../src/core/api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/api/http')>()), request: http.request,
}))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))

const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const WORKSPACE = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const OTHER_WORKSPACE = '01ARZ3NDEKTSV4RRFFQ69G5FB1'
const ACTOR = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
const OTHER = '01ARZ3NDEKTSV4RRFFQ69G5FAY'
const MESSAGE = '01ARZ3NDEKTSV4RRFFQ69G5FAZ'
const cleanups: Array<() => void> = []

function ulid(index: number): string {
  return `01ARZ3NDEKTSV4RRFFQ69G5F${String(index).padStart(2, '0')}`
}
function createdRow(index: number, overrides: Partial<SavedSearch> = {}): SavedSearch {
  return {
    id: ulid(99 - index), participant_id: ACTOR, workspace_id: WORKSPACE,
    name: `保存搜索 ${index}`, query: `needle-${index}`,
    created_at: '2026-10-22T12:00:00Z', ...overrides,
  }
}
function row(index: number, overrides: Partial<SavedSearchPageRow> = {}): SavedSearchPageRow {
  return { ...createdRow(index), notify_new: false, ...overrides }
}
function mount(options: {
  roomId?: string; workspaceId?: string; participantId?: string
  locate?: (id: string) => Promise<boolean>
  onAccessLost?: (room: string, error: ApiError) => void
} = {}) {
  const locate = options.locate ?? vi.fn().mockResolvedValue(true)
  const onAccessLost = options.onAccessLost ?? vi.fn()
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <RoomResearchPanel roomId={options.roomId ?? ROOM}
    workspaceId={options.workspaceId ?? WORKSPACE} participantId={options.participantId ?? ACTOR}
    onLocate={locate} onAccessLost={onAccessLost} />, container)
  cleanups.push(() => { dispose(); container.remove() })
  return { locate, onAccessLost }
}
function mountReactive() {
  const [roomId, setRoomId] = createSignal(ROOM)
  const [workspaceId, setWorkspaceId] = createSignal(WORKSPACE)
  const locate = vi.fn()
  const onAccessLost = vi.fn()
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <RoomResearchPanel roomId={roomId()}
    workspaceId={workspaceId()} participantId={ACTOR}
    onLocate={locate} onAccessLost={onAccessLost} />, container)
  cleanups.push(() => { dispose(); container.remove() })
  return { locate, onAccessLost, setRoomId, setWorkspaceId }
}
function button(text: string, root: ParentNode = document): HTMLButtonElement {
  const result = [...root.querySelectorAll('button')].find((value) => value.textContent?.trim() === text)
  if (!result) throw new Error(`missing button ${text}`)
  return result
}
function rowButton(id: string, text: string): HTMLButtonElement {
  const item = document.querySelector(`li[data-saved-search-id="${id}"]`)
  if (!item) throw new Error(`missing saved search row ${id}`)
  return button(text, item)
}
function input(label: string): HTMLInputElement {
  const result = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
  if (!result) throw new Error(`missing input ${label}`)
  return result
}
function value(label: string, text: string): void {
  const field = input(label)
  field.value = text
  field.dispatchEvent(new Event('input', { bubbles: true }))
}
function selectSummary(limit: number): HTMLSelectElement {
  const field = document.querySelector<HTMLSelectElement>('select[aria-label="摘要范围"]')!
  field.value = String(limit)
  field.dispatchEvent(new Event('change', { bubbles: true }))
  return field
}
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
async function openPanel() { button('搜索与 AI').click(); await flush() }
function text(): string { return document.body.textContent ?? '' }

type FetchCall = { method: string; path: string }
function installFetch(handler: (call: FetchCall) => Response): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1')
    const call = { method: init?.method ?? 'GET', path: url.pathname }
    calls.push(call)
    return handler(call)
  }))
  return calls
}
function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}
function oversizedReceipt(value: unknown = { oversized: true }): Response {
  const json = JSON.stringify(value)
  return new Response(json + ' '.repeat(SAVED_SEARCH_RECEIPT_BYTES + 1 - json.length), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
}
/** Run the real shared transport and the real saved-search adapter; only the network is stubbed. */
async function useRealSavedTransport() {
  const actual = await vi.importActual<typeof import('../src/core/api/http')>('../src/core/api/http')
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('Blob', NodeBlob)
  http.request.mockImplementation((method: string, path: string, options?: RequestOptions) =>
    actual.request(method, path, options))
  api.listSavedSearches.mockImplementation(researchApi.listSavedSearches)
  api.createSavedSearch.mockImplementation(researchApi.createSavedSearch)
  api.deleteSavedSearch.mockImplementation(researchApi.deleteSavedSearch)
  api.setSavedSearchMonitor.mockImplementation(researchApi.setSavedSearchMonitor)
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  http.request.mockResolvedValue([])
  api.listSavedSearches.mockResolvedValue([])
  api.createSavedSearch.mockImplementation(async (_workspace: string, name: string, query: string) => createdRow(0, { name, query }))
  api.deleteSavedSearch.mockResolvedValue({ deleted: true })
  api.setSavedSearchMonitor.mockImplementation(async (id: string, enabled: boolean) => ({ id, notify_new: enabled }))
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('scoped research UI', () => {
  it('rejects a search hit outside the selected room', async () => {
    api.searchRoom.mockResolvedValue({ results: [{ score: 1, message: { id: MESSAGE, room_id: 'other-room', blocks: [{ type: 'text', content: 'secret-other-room' }] } }] })
    mount(); await openPanel()
    value('搜索当前房间', 'query')
    button('搜索当前房间').click()
    await flush()
    expect(text()).toContain('其他房间')
    expect(text()).not.toContain('secret-other-room')
  })
  it('locates results through the authorized parent callback and never renders HTML', async () => {
    api.searchRoom.mockResolvedValue({ results: [{ score: 1, message: { id: MESSAGE, room_id: ROOM, blocks: [{ type: 'text', content: '<img src=x onerror=alert(1)>' }] } }] })
    const { locate } = mount(); await openPanel()
    value('搜索当前房间', 'query'); button('搜索当前房间').click()
    await flush()
    expect(document.querySelector('.research-results img')).toBeNull()
    button('定位原消息').click()
    await flush()
    expect(locate).toHaveBeenCalledWith(MESSAGE)
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
  it('retries an uncertain paid operation with the same immutable question and operation ID', async () => {
    api.askRoom.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({ answer: 'answer', citations: [MESSAGE] })
    mount(); await openPanel()
    value('向当前房间提问', 'original question'); button('向当前房间提问').click()
    await flush()
    value('向当前房间提问', 'edited question')
    button('重试原 AI 请求').click()
    await flush()
    const original = api.askRoom.mock.calls[0]
    expect(api.askRoom.mock.calls[1]).toEqual(original)
    expect(original[1]).toBe('original question')
    expect(original[2]).toMatch(/^[a-f0-9-]{36}$/)
  })
  it('does not allow malformed citations to become navigation links', async () => {
    api.askRoom.mockResolvedValue({ answer: 'untrusted', citations: ['javascript:alert(1)'] })
    mount(); await openPanel()
    value('向当前房间提问', 'question'); button('向当前房间提问').click()
    await flush()
    expect(text()).toContain('引用格式无效')
    expect(document.querySelector('.research-dialog a')).toBeNull()
  })
  it('uses only an explicitly requested summary limit and acknowledges an empty result', async () => {
    api.summarizeRoom.mockResolvedValueOnce({ summary: '' }).mockResolvedValueOnce({ summary: '<b>ordinary text</b>' })
    mount(); await openPanel()
    const selection = selectSummary(20)
    expect([...selection.options].map((option) => option.value)).toEqual(['20', '50', '100'])
    expect(api.summarizeRoom).not.toHaveBeenCalled()
    button('摘要最近 20 条消息').click()
    await flush()
    expect(api.summarizeRoom).toHaveBeenCalledExactlyOnceWith(ROOM, expect.any(String), 20)
    const result = document.querySelector('.room-summary-result')!
    expect(result.textContent).toContain('请求范围：最近 20 条消息')
    expect(result.querySelector('[role="status"]')?.textContent).toBe('本次没有生成摘要。')
    selectSummary(100)
    expect(api.summarizeRoom).toHaveBeenCalledTimes(1)
    expect(result.textContent).toContain('请求范围：最近 20 条消息')
    button('摘要最近 100 条消息').click()
    await flush()
    expect(api.summarizeRoom.mock.calls[1][2]).toBe(100)
    expect(text()).toContain('请求范围：最近 100 条消息')
    expect(document.querySelector('.room-summary-result pre')?.textContent).toBe('<b>ordinary text</b>')
    expect(document.querySelector('.room-summary-result b')).toBeNull()
  })
  it('retries a summary with the first UUID and range after the selection changes', async () => {
    api.summarizeRoom.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({ summary: 'summary after retry' })
    mount(); await openPanel()
    selectSummary(100)
    button('摘要最近 100 条消息').click()
    await flush()
    selectSummary(20)
    button('重试原 AI 请求').click()
    await flush()
    const [original, replay] = api.summarizeRoom.mock.calls
    expect(original).toEqual([ROOM, expect.stringMatching(/^[a-f0-9-]{36}$/), 100])
    expect(replay).toEqual(original)
    expect(text()).toContain('请求范围：最近 100 条消息')
  })
  it('ignores an AI response after the dialog closes', async () => {
    let finish!: (value: { summary: string }) => void
    api.summarizeRoom.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount(); await openPanel(); button('摘要最近 50 条消息').click(); button('关闭').click()
    finish({ summary: 'late private summary' })
    await flush()
    expect(text()).not.toContain('late private summary')
  })
  it('clears the private query and question on close', async () => {
    mount(); await openPanel()
    value('搜索当前房间', 'private query')
    value('向当前房间提问', 'private question')
    selectSummary(100)
    button('关闭').click(); await flush()
    await openPanel()
    expect(input('搜索当前房间').value).toBe('')
    expect(input('向当前房间提问').value).toBe('')
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="摘要范围"]')?.value).toBe('50')
  })
  it('sends the selected summary range with its original operation ID', async () => {
    await researchApi.summarizeRoom(ROOM, 'operation', 20)
    expect(http.request).toHaveBeenCalledWith('POST', '/api/ai/summarize', {
      body: { room_id: ROOM, last_n: 20 }, headers: { 'Idempotency-Key': 'operation' },
    })
  })
})

describe('saved search management', () => {
  it('binds the actual workspace and keeps only the current bounded page', async () => {
    const first = Array.from({ length: SAVED_SEARCH_PAGE_LIMIT }, (_, index) => row(index))
    const second = [row(50), row(51)]
    api.listSavedSearches.mockImplementation(async (_workspace: string, before?: string) =>
      before === undefined ? first : second)
    mount(); await openPanel()
    expect(api.listSavedSearches.mock.calls[0][0]).toBe(WORKSPACE)
    expect(api.listSavedSearches.mock.calls[0][1]).toBeUndefined()
    expect(document.querySelectorAll('li[data-saved-search-id]')).toHaveLength(50)
    expect(text()).toContain('保存搜索 0')
    button('更早保存搜索').click(); await flush()
    expect(api.listSavedSearches.mock.calls[1][0]).toBe(WORKSPACE)
    expect(api.listSavedSearches.mock.calls[1][1]).toBe(first.at(-1)?.id)
    expect(document.querySelectorAll('li[data-saved-search-id]')).toHaveLength(2)
    expect(text()).toContain('保存搜索 50')
    expect(text()).not.toContain('保存搜索 0')
  })
  it('rejects a page from another owner/workspace instead of rendering it', async () => {
    api.listSavedSearches.mockResolvedValue([row(0, { participant_id: OTHER })])
    mount(); await openPanel()
    expect(text()).toContain('其他工作区或账户')
    expect(text()).not.toContain('保存搜索 0')
    expect(document.querySelector('li[data-saved-search-id]')).toBeNull()
  })
  it('reads persisted monitor settings on reopen and retries only the original explicit setting', async () => {
    const target = row(0)
    let enabled = false
    api.listSavedSearches.mockImplementation(async () => [{ ...target, notify_new: enabled }])
    api.setSavedSearchMonitor.mockImplementation(async (id: string, value: boolean) => {
      enabled = value
      return { id, notify_new: value }
    })
    mount(); await openPanel()
    expect(text()).toContain('监控：已停用')
    rowButton(target.id, '启用监控').click(); await flush()
    expect(api.setSavedSearchMonitor.mock.calls[0][0]).toBe(target.id)
    expect(api.setSavedSearchMonitor.mock.calls[0][1]).toBe(true)
    expect(text()).toContain('本次设置已确认：已启用监控')
    button('关闭').click(); await flush()
    await openPanel()
    expect(text()).toContain('监控：已启用')
    api.setSavedSearchMonitor.mockResolvedValueOnce({ id: target.id, notify_new: true })
    rowButton(target.id, '停用监控').click(); await flush()
    expect(text()).toContain('监控操作结果未确认')
    expect(text()).not.toContain('本次设置已确认')
    button('刷新当前保存页').click(); await flush()
    expect(text()).toContain('监控：已启用')
    expect(api.setSavedSearchMonitor).toHaveBeenCalledTimes(2)
    button('重试原监控设置').click(); await flush()
    const retried = api.setSavedSearchMonitor.mock.calls.at(-1)
    expect(retried?.[0]).toBe(target.id)
    expect(retried?.[1]).toBe(false)
    expect(text()).toContain('本次设置已确认：已停用监控')
    expect(text()).toContain('监控：已停用')
  })
  it('runs saved text only when explicitly requested in the current room and mode', async () => {
    const target = row(0)
    api.listSavedSearches.mockResolvedValue([target])
    api.searchRoom.mockResolvedValue({ results: [] })
    mount(); await openPanel()
    value('搜索当前房间', 'unrelated editor text')
    const mode = document.querySelector<HTMLSelectElement>('select[aria-label="搜索方式"]')!
    mode.value = 'hybrid'
    mode.dispatchEvent(new Event('change', { bubbles: true }))
    expect(api.searchRoom).not.toHaveBeenCalled()
    rowButton(target.id, '在当前房间搜索').click(); await flush()
    expect(input('搜索当前房间').value).toBe(target.query)
    expect(api.searchRoom).toHaveBeenCalledExactlyOnceWith(ROOM, target.query, 'hybrid', expect.any(String))
    expect(text()).toContain('没有匹配消息')
    expect(api.setSavedSearchMonitor).not.toHaveBeenCalled()
  })
  it('freezes the original saved-search id for an uncertain delete', async () => {
    const first = row(0); const second = row(1)
    api.listSavedSearches.mockResolvedValue([first, second])
    api.deleteSavedSearch.mockRejectedValueOnce(new ApiError(0, null, 'network down')).mockResolvedValueOnce({ deleted: true })
    mount(); await openPanel()
    rowButton(first.id, '删除保存搜索').click(); await flush()
    expect(api.deleteSavedSearch.mock.calls[0][0]).toBe(first.id)
    expect(document.querySelector(`li[data-saved-search-id="${first.id}"]`)).not.toBeNull()
    expect(text()).toContain('结果未确认')
    button('重试原删除').click(); await flush()
    expect(api.deleteSavedSearch.mock.calls).toHaveLength(2)
    expect(api.deleteSavedSearch.mock.calls[1][0]).toBe(first.id)
    expect(document.querySelector(`li[data-saved-search-id="${first.id}"]`)).toBeNull()
    expect(document.querySelector(`li[data-saved-search-id="${second.id}"]`)).not.toBeNull()
  })
  it('does not treat a saved-search 404 or monitor quota error as room access loss', async () => {
    const first = row(0); const second = row(1)
    api.listSavedSearches.mockResolvedValue([first, second])
    api.deleteSavedSearch.mockRejectedValue(new ApiError(404, null, 'missing'))
    api.setSavedSearchMonitor.mockRejectedValue(new ApiError(400, null, 'monitoring limit reached (50 active saved searches); disable one first'))
    const { onAccessLost } = mount(); await openPanel()
    rowButton(first.id, '删除保存搜索').click(); await flush()
    expect(onAccessLost).not.toHaveBeenCalled()
    expect(text()).toContain('没有据此推断房间失权')
    expect(document.querySelector(`li[data-saved-search-id="${first.id}"]`)).toBeNull()
    rowButton(second.id, '启用监控').click(); await flush()
    expect(onAccessLost).not.toHaveBeenCalled()
    expect(text()).toContain('monitoring limit reached')
  })
  it('treats an oversized 2xx create receipt as UNKNOWN and reconciles exactly once', async () => {
    await useRealSavedTransport()
    const name = 'oversize create'; const query = 'oversize create query'
    const calls = installFetch((call) => call.method === 'POST' && call.path.endsWith('/saved-searches')
      ? oversizedReceipt()
      : jsonResponse([row(0, { name, query })]))
    mount(); await openPanel()
    value('搜索当前房间', query); value('保存搜索名称', name)
    button('保存当前查询').click(); await flush()
    expect(calls.filter((call) => call.method === 'POST' && call.path.endsWith('/saved-searches'))).toHaveLength(1)
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(2)
    expect(text()).toContain('成功回执超过客户端读取上限')
    expect(text()).toContain('已核对一次最新页')
    expect(text()).toContain('不能证明是本次提交')
    expect(text()).toContain('再次保存（会新建一条）')
    await flush()
    expect(calls.filter((call) => call.method === 'POST' && call.path.endsWith('/saved-searches'))).toHaveLength(1)
  })
  it('keeps the original delete intent when a committed 2xx receipt exceeds the read budget', async () => {
    await useRealSavedTransport()
    const target = row(0)
    const calls = installFetch((call) => {
      if (call.method === 'DELETE') {
        const previous = calls.filter((item) => item.method === 'DELETE').length
        return previous === 1 ? oversizedReceipt() : jsonResponse({ deleted: true })
      }
      return jsonResponse([target])
    })
    mount(); await openPanel()
    rowButton(target.id, '删除保存搜索').click(); await flush()
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1)
    expect(document.querySelector(`li[data-saved-search-id="${target.id}"]`)).not.toBeNull()
    expect(text()).toContain('删除成功回执超过客户端读取上限')
    expect(text()).toContain('结果未确认')
    await flush()
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1)
    button('重试原删除').click(); await flush()
    const deletions = calls.filter((call) => call.method === 'DELETE')
    expect(deletions).toHaveLength(2)
    expect(deletions[1].path).toBe(`/api/saved-searches/${target.id}`)
    expect(document.querySelector(`li[data-saved-search-id="${target.id}"]`)).toBeNull()
  })
  it('keeps the original monitor boolean when a committed 2xx receipt exceeds the read budget', async () => {
    await useRealSavedTransport()
    const target = row(0)
    const calls = installFetch((call) => {
      if (call.method === 'POST' && call.path.endsWith('/monitor')) {
        const previous = calls.filter((item) => item.method === 'POST' && item.path.endsWith('/monitor')).length
        return previous === 1 ? oversizedReceipt() : jsonResponse({ id: target.id, notify_new: true })
      }
      return jsonResponse([target])
    })
    mount(); await openPanel()
    rowButton(target.id, '启用监控').click(); await flush()
    expect(calls.filter((call) => call.method === 'POST' && call.path.endsWith('/monitor'))).toHaveLength(1)
    expect(text()).toContain('监控成功回执超过客户端读取上限')
    expect(text()).toContain('监控操作结果未确认')
    expect(text()).toContain('监控：已停用')
    await flush()
    expect(calls.filter((call) => call.method === 'POST' && call.path.endsWith('/monitor'))).toHaveLength(1)
    button('重试原监控设置').click(); await flush()
    const posts = calls.filter((call) => call.method === 'POST' && call.path.endsWith('/monitor'))
    expect(posts).toHaveLength(2)
    expect(posts[1].path).toBe(`/api/saved-searches/${target.id}/monitor`)
    expect(text()).toContain('本次设置已确认：已启用监控')
  })
  it('still treats a server 413 rejection as definitive rather than an unknown commit', async () => {
    api.createSavedSearch.mockRejectedValue(new ApiError(413, { msg: 'payload too large' }, 'payload too large'))
    mount(); await openPanel()
    value('搜索当前房间', 'query'); value('保存搜索名称', 'name')
    button('保存当前查询').click(); await flush()
    expect(api.createSavedSearch).toHaveBeenCalledTimes(1)
    expect(api.listSavedSearches).toHaveBeenCalledTimes(1)
    expect(text()).toContain('payload too large')
    expect(text()).not.toContain('结果未确认')
  })
  it('reconciles an uncertain create once and never automatically re-POSTs', async () => {
    const name = '部署失败'; const query = 'deploy failed'
    api.listSavedSearches.mockResolvedValueOnce([]).mockResolvedValueOnce([row(0, { name, query })])
    api.createSavedSearch.mockRejectedValueOnce(new ApiError(0, null, 'network down'))
    mount(); await openPanel()
    value('搜索当前房间', query); value('保存搜索名称', name); button('保存当前查询').click(); await flush()
    expect(api.createSavedSearch).toHaveBeenCalledTimes(1)
    expect(api.createSavedSearch.mock.calls[0][0]).toBe(WORKSPACE)
    expect(api.createSavedSearch.mock.calls[0][1]).toBe(name)
    expect(api.createSavedSearch.mock.calls[0][2]).toBe(query)
    expect(api.listSavedSearches).toHaveBeenCalledTimes(2)
    expect(text()).toContain('不能证明是本次提交')
    await flush()
    expect(api.createSavedSearch).toHaveBeenCalledTimes(1)
  })
  it('keeps an uncertain create unknown when the single reconcile read also fails', async () => {
    api.listSavedSearches.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('list down'))
    api.createSavedSearch.mockRejectedValueOnce(new ApiError(0, null, 'network down'))
    mount(); await openPanel()
    value('搜索当前房间', 'uncertain query'); value('保存搜索名称', 'uncertain name')
    button('保存当前查询').click(); await flush()
    expect(api.createSavedSearch).toHaveBeenCalledTimes(1)
    expect(api.listSavedSearches).toHaveBeenCalledTimes(2)
    expect(text()).toContain('一次列表核对也未成功')
    expect(text()).not.toContain('未找到同名同查询记录')
    await flush()
    expect(api.createSavedSearch).toHaveBeenCalledTimes(1)
  })
  it('enforces the existing name/query limits before POST and accepts the maxima', async () => {
    const name256 = 'a'.repeat(256); const query2000 = 'q'.repeat(2000)
    mount(); await openPanel()
    value('搜索当前房间', 'x'); value('保存搜索名称', 'a'.repeat(257)); button('保存当前查询').click(); await flush()
    expect(api.createSavedSearch).not.toHaveBeenCalled()
    expect(text()).toContain('256')
    value('保存搜索名称', name256); value('搜索当前房间', 'q'.repeat(2001)); button('保存当前查询').click(); await flush()
    expect(api.createSavedSearch).not.toHaveBeenCalled()
    expect(text()).toContain('2000')
    value('搜索当前房间', query2000); button('保存当前查询').click(); await flush()
    expect(api.createSavedSearch).toHaveBeenCalledTimes(1)
    expect(api.createSavedSearch.mock.calls[0][1]).toBe(name256)
    expect(api.createSavedSearch.mock.calls[0][2]).toBe(query2000)
  })
  it('disables saved management when the room has no valid workspace', async () => {
    mount({ workspaceId: '' }); await openPanel()
    expect(text()).toContain('未绑定有效工作区')
    expect(api.listSavedSearches).not.toHaveBeenCalled()
    expect(document.querySelector('input[aria-label="保存搜索名称"]')).toBeNull()
  })
  it('ignores a late monitor success after close', async () => {
    let finish!: (value: unknown) => void
    const target = row(0)
    api.listSavedSearches.mockResolvedValue([target])
    api.setSavedSearchMonitor.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount(); await openPanel()
    rowButton(target.id, '启用监控').click(); await flush()
    button('关闭').click(); await flush()
    finish({ id: target.id, notify_new: true }); await flush()
    expect(text()).not.toContain('本次设置已确认')
  })
  it('clears private state and aborts saved writes when locating a hit finally loses access', async () => {
    const target = row(0)
    api.listSavedSearches.mockResolvedValue([target])
    api.searchRoom.mockResolvedValue({ results: [{ score: 1, message: { id: MESSAGE, room_id: ROOM, blocks: [{ type: 'text', content: 'hit' }] } }] })
    const locate = vi.fn().mockRejectedValue(new ApiError(403, null, 'forbidden'))
    let createSignal: AbortSignal | undefined
    let resolveCreate!: (value: unknown) => void
    api.createSavedSearch.mockImplementation((_workspace: string, _name: string, _query: string, signal: AbortSignal) => {
      createSignal = signal
      return new Promise((resolve) => { resolveCreate = resolve })
    })
    const onAccessLost = vi.fn()
    mount({ locate, onAccessLost }); await openPanel()
    value('搜索当前房间', 'private query'); button('搜索当前房间').click(); await flush()
    value('保存搜索名称', 'private saved'); button('保存当前查询').click(); await flush()
    expect(api.createSavedSearch).toHaveBeenCalledTimes(1)
    button('定位原消息').click(); await flush()
    expect(locate).toHaveBeenCalledWith(MESSAGE)
    expect(onAccessLost).toHaveBeenCalledTimes(1)
    expect(onAccessLost.mock.calls[0][0]).toBe(ROOM)
    expect(onAccessLost.mock.calls[0][1]).toBeInstanceOf(ApiError)
    expect(createSignal?.aborted).toBe(true)
    expect(document.querySelector('[role=dialog]')).toBeNull()
    await openPanel()
    expect(input('搜索当前房间').value).toBe('')
    resolveCreate(createdRow(0, { name: 'private saved', query: 'private query' })); await flush()
    expect(text()).not.toContain('private saved')
    expect(text()).not.toContain('服务器已确认保存搜索')
  })
  it('does not treat a missing located message as whole-room access loss', async () => {
    api.searchRoom.mockResolvedValue({ results: [{ score: 1, message: { id: MESSAGE, room_id: ROOM, blocks: [{ type: 'text', content: 'hit' }] } }] })
    const locate = vi.fn().mockRejectedValue(new ApiError(404, null, 'missing'))
    const onAccessLost = vi.fn()
    mount({ locate, onAccessLost }); await openPanel()
    value('搜索当前房间', 'query'); button('搜索当前房间').click(); await flush()
    button('定位原消息').click(); await flush()
    expect(onAccessLost).not.toHaveBeenCalled()
    expect(document.querySelector('[role=dialog]')).not.toBeNull()
    expect(text()).toContain('未据此判断整个房间失权')
  })
  it('fences a late locate rejection after a tenant switch and leaves the new query intact', async () => {
    api.searchRoom.mockResolvedValue({ results: [{ score: 1, message: { id: MESSAGE, room_id: ROOM, blocks: [{ type: 'text', content: 'hit' }] } }] })
    let rejectLocate!: (error: unknown) => void
    const { locate, onAccessLost, setWorkspaceId } = mountReactive()
    locate.mockReturnValue(new Promise((_resolve, reject) => { rejectLocate = reject }))
    await openPanel()
    value('搜索当前房间', 'old query'); button('搜索当前房间').click(); await flush()
    button('定位原消息').click(); await flush()
    setWorkspaceId(OTHER_WORKSPACE); await flush()
    await openPanel()
    value('搜索当前房间', 'new private query')
    rejectLocate(new ApiError(403, null, 'forbidden')); await flush()
    expect(onAccessLost).not.toHaveBeenCalled()
    expect(document.querySelector('[role=dialog]')).not.toBeNull()
    expect(input('搜索当前房间').value).toBe('new private query')
  })
  it('clears private saved data when original search or AI loses room authorization', async () => {
    const target = row(0)
    api.listSavedSearches.mockResolvedValue([target])
    api.searchRoom.mockRejectedValue(new ApiError(403, null, 'forbidden'))
    api.askRoom.mockRejectedValue(new ApiError(401, null, 'unauthorized'))
    const onAccessLost = vi.fn()
    mount({ onAccessLost }); await openPanel()
    expect(text()).toContain(target.name)
    value('搜索当前房间', 'private query'); button('搜索当前房间').click(); await flush()
    expect(onAccessLost).toHaveBeenCalledTimes(1)
    expect(onAccessLost.mock.calls[0][0]).toBe(ROOM)
    expect(onAccessLost.mock.calls[0][1]).toBeInstanceOf(ApiError)
    expect(text()).not.toContain(target.name)
    await openPanel()
    value('向当前房间提问', 'private question'); button('向当前房间提问').click(); await flush()
    expect(onAccessLost).toHaveBeenCalledTimes(2)
    expect(onAccessLost.mock.calls[1][0]).toBe(ROOM)
    expect(text()).not.toContain(target.name)
  })
})

describe('saved search transport contracts', () => {
  it('uses the shared transport with bounded success budgets and no create idempotency claim', async () => {
    const controller = new AbortController()
    await researchApi.listSavedSearches(WORKSPACE, 'cursor', controller.signal)
    expect(http.request).toHaveBeenLastCalledWith(
      'GET', `/api/workspaces/${WORKSPACE}/saved-searches/page?limit=${SAVED_SEARCH_PAGE_LIMIT}&before=cursor`,
      { signal: controller.signal, maxResponseBytes: SAVED_SEARCH_RESPONSE_BYTES },
    )
    await researchApi.createSavedSearch(WORKSPACE, ' name ', ' query ', controller.signal)
    const createCall = http.request.mock.calls.at(-1)!
    expect(createCall[0]).toBe('POST')
    expect(createCall[1]).toBe(`/api/workspaces/${WORKSPACE}/saved-searches`)
    expect(createCall[2]).toEqual({ body: { name: 'name', query: 'query' }, signal: controller.signal, maxResponseBytes: SAVED_SEARCH_RECEIPT_BYTES })
    expect(createCall[2]).not.toHaveProperty('headers')
    await researchApi.deleteSavedSearch(row(0).id, controller.signal)
    expect(http.request).toHaveBeenLastCalledWith('DELETE', `/api/saved-searches/${row(0).id}`,
      { signal: controller.signal, maxResponseBytes: SAVED_SEARCH_RECEIPT_BYTES })
    await researchApi.setSavedSearchMonitor(row(0).id, true, controller.signal)
    expect(http.request).toHaveBeenLastCalledWith('POST', `/api/saved-searches/${row(0).id}/monitor`,
      { body: { enabled: true }, signal: controller.signal, maxResponseBytes: SAVED_SEARCH_RECEIPT_BYTES })
  })
  it('accepts a legal maximum page and rejects oversized, foreign or unordered receipts', () => {
    const maximum = Array.from({ length: SAVED_SEARCH_PAGE_LIMIT }, (_, index) => row(index))
    expect(savedSearchPage(maximum, WORKSPACE, ACTOR)).toHaveLength(SAVED_SEARCH_PAGE_LIMIT)
    const maximumFields = Array.from({ length: SAVED_SEARCH_PAGE_LIMIT }, (_, index) =>
      row(index, { name: '名'.repeat(256), query: 'q'.repeat(2000) }))
    expect(savedSearchPage(maximumFields, WORKSPACE, ACTOR)).toHaveLength(SAVED_SEARCH_PAGE_LIMIT)
    expect(savedSearchCreated(createdRow(0, { name: '名'.repeat(256), query: 'q'.repeat(2000) }),
      WORKSPACE, ACTOR, '名'.repeat(256), 'q'.repeat(2000)).id).toBe(row(0).id)
    expect(() => savedSearchPage([...maximum, row(50)], WORKSPACE, ACTOR)).toThrow(`超过 ${SAVED_SEARCH_PAGE_LIMIT} 条`)
    expect(() => savedSearchPage([row(0, { workspace_id: OTHER })], WORKSPACE, ACTOR)).toThrow('其他工作区或账户')
    expect(() => savedSearchPage([row(1), row(0)], WORKSPACE, ACTOR)).toThrow('游标顺序无效')
    expect(() => savedSearchPage([createdRow(0)], WORKSPACE, ACTOR)).toThrow('监控状态无效')
    expect(savedSearchCreated(createdRow(0, { name: 'n', query: 'q' }), WORKSPACE, ACTOR, 'n', 'q').id).toBe(row(0).id)
    expect(() => savedSearchCreated(createdRow(0, { name: 'n', query: 'q' }), WORKSPACE, ACTOR, 'other', 'q')).toThrow('与原输入不符')
    expect(() => savedSearchMonitorReceipt({ id: row(0).id, notify_new: false }, row(0).id, true)).toThrow('监控回执无效')
    expect(() => savedSearchDeleted({ deleted: true, extra: true })).toThrow('删除回执无效')
  })
  it('accepts a valid successful receipt exactly at the read budget', async () => {
    await useRealSavedTransport()
    const name = 'boundary create'; const query = 'boundary query'
    const created = createdRow(0, { name, query })
    const json = JSON.stringify(created)
    const exact = json + ' '.repeat(SAVED_SEARCH_RECEIPT_BYTES - new TextEncoder().encode(json).length)
    expect(new TextEncoder().encode(exact)).toHaveLength(SAVED_SEARCH_RECEIPT_BYTES)
    const calls = installFetch((call) => call.method === 'POST' && call.path.endsWith('/saved-searches')
      ? new Response(exact, { status: 200, headers: { 'content-type': 'application/json' } })
      : jsonResponse([{ ...created, notify_new: false }]))
    mount(); await openPanel()
    value('搜索当前房间', query); value('保存搜索名称', name)
    button('保存当前查询').click(); await flush()
    expect(calls.filter((call) => call.method === 'POST' && call.path.endsWith('/saved-searches'))).toHaveLength(1)
    expect(text()).toContain(`服务器已确认保存搜索 ${created.id}`)
    expect(text()).not.toContain('成功回执超过客户端读取上限')
    expect(text()).not.toContain('结果未确认')
  })
  it('distinguishes a local successful-body overflow from a server 413 rejection', () => {
    expect(savedSearchReceiptOverflow(new ApiError(413, null, `响应超过客户端 ${SAVED_SEARCH_RECEIPT_BYTES} 字节上限`))).toBe(true)
    expect(savedSearchReceiptOverflow(new ApiError(413, { msg: 'payload too large' }, 'payload too large'))).toBe(false)
    expect(savedSearchReceiptOverflow(new ApiError(413, null, 'server rejected'))).toBe(false)
    expect(savedSearchReceiptOverflow(new ApiError(400, null, '响应超过客户端 1 字节上限'))).toBe(false)
  })
})
