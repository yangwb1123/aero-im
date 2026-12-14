// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { ApiError } from '../src/core/api/http'
import { WorkspaceSearchPanel, type WorkspaceSearchTarget } from '../src/features/research/WorkspaceSearchPanel'
import { workspaceSearchPage, WORKSPACE_SEARCH_PAGE_SIZE } from '../src/features/research/workspaceSearchApi'

const transport = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('../src/core/api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/core/api/http')>()),
  request: transport.request,
}))

const actor = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
const workspace = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const otherWorkspace = '01ARZ3NDEKTSV4RRFFQ69G5FB1'
const room = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const impression = '92d1a6a0-5bcc-4094-8289-a44a5ad7bb58'
const secondImpression = '6245c792-b7d1-4412-bd60-c2a7198f8fc4'
const query = 'deployment status'
const cleanups: Array<() => void> = []

function hit(index: number) {
  return {
    score: 1,
    headline: '<img src="irrelevant">',
    message: {
      id: `01ARZ3NDEKTSV4RRFFQ69G5F${String(99 - index).padStart(2, '0')}`,
      room_id: room,
      sender_id: actor,
      created_at: '2026-11-15T23:55:00Z',
      blocks: [{ type: 'text', content: `<b>plain search result ${index}</b>` }],
    },
  }
}

function response(results = [hit(0)], next_cursor: string | null = null, impression_id = impression) {
  return { workspace_id: workspace, participant_id: actor, query, result_count: results.length, results, next_cursor, impression_id }
}

function mount(locate = vi.fn<(target: WorkspaceSearchTarget, origin: HTMLButtonElement, stillActive: () => boolean) => Promise<boolean>>()
  .mockResolvedValue(true)) {
  const [scope, setWorkspace] = createSignal(workspace)
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <WorkspaceSearchPanel workspaceId={scope()} participantId={actor}
    onLocate={locate} roomName={() => '例行发布'} />, container)
  cleanups.push(() => { dispose(); container.remove() })
  return { setWorkspace, locate }
}

function button(name: string): HTMLButtonElement {
  const node = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === name)
  if (!node) throw new Error(`Missing button ${name}`)
  return node
}

async function flush(): Promise<void> {
  for (let iteration = 0; iteration < 25; iteration += 1) await Promise.resolve()
}

async function start(): Promise<void> {
  button('搜索工作区').click()
  await flush()
  const input = document.querySelector<HTMLInputElement>('input[aria-label="搜索工作区消息"]')!
  input.value = '  deployment  status  '
  input.dispatchEvent(new Event('input', { bubbles: true }))
  expect(transport.request).not.toHaveBeenCalled()
  button('搜索工作区消息').click()
  await flush()
}

beforeEach(() => { transport.request.mockReset().mockResolvedValue(response()) })
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

describe('workspace search', () => {
  it('scopes a bounded explicit search and renders only safe text', async () => {
    mount()
    await start()
    expect(transport.request).toHaveBeenCalledExactlyOnceWith('POST', '/api/search/advanced', {
      body: { query, workspace_id: workspace, limit: WORKSPACE_SEARCH_PAGE_SIZE, cursor: undefined, facets: false },
      signal: expect.any(AbortSignal), maxResponseBytes: 2 * 1024 * 1024,
    })
    const row = document.querySelector('[data-workspace-search-result-id]')!
    expect(row.textContent).toContain('例行发布')
    expect(row.textContent).toContain('<b>plain search result 0</b>')
    expect(row.querySelector('b,img')).toBeNull()
  })

  it('replaces the previous page and records only the selected result from the second proof', async () => {
    const first = Array.from({ length: WORKSPACE_SEARCH_PAGE_SIZE }, (_, index) => hit(index))
    const cursor = `3f800000.${first.at(-1)!.message.id}`
    const next = hit(WORKSPACE_SEARCH_PAGE_SIZE)
    transport.request.mockResolvedValueOnce(response(first, cursor)).mockResolvedValueOnce(response([next], null, secondImpression))
      .mockRejectedValueOnce(new Error('analytics offline'))
    let reveal!: (opened: boolean) => void
    const { locate } = mount()
    locate.mockImplementation(() => new Promise((resolve) => { reveal = resolve }))
    await start()
    button('下一页').click()
    await flush()
    expect(transport.request.mock.calls[1][2].body.cursor).toBe(cursor)
    expect(document.querySelectorAll('[data-workspace-search-result-id]')).toHaveLength(1)
    expect(document.body.textContent).toContain(`plain search result ${WORKSPACE_SEARCH_PAGE_SIZE}`)
    const origin = button('打开原消息')
    origin.click()
    const [target, source, stillActive] = locate.mock.calls[0]
    expect(target).toEqual({ workspaceId: workspace, roomId: room, messageId: next.message.id })
    expect(source).toBe(origin)
    expect(stillActive()).toBe(true)
    expect(transport.request).toHaveBeenCalledTimes(2)
    reveal(true)
    await flush()
    expect(transport.request).toHaveBeenCalledTimes(3)
    expect(transport.request).toHaveBeenLastCalledWith('POST', '/api/search/click', {
      body: { impression_id: secondImpression, result_id: next.message.id }, maxResponseBytes: 4096,
    })
    expect(document.querySelector('.workspace-search-dialog')).toBeNull()
  })

  it('keeps the source page and sends no feedback when navigation is declined', async () => {
    const { locate } = mount()
    locate.mockResolvedValue(false)
    await start()
    button('打开原消息').click()
    await flush()
    expect(document.body.textContent).toContain('无法打开原消息')
    expect(document.querySelector('[data-workspace-search-result-id]')).toBeTruthy()
    expect(transport.request).toHaveBeenCalledTimes(1)
  })

  it('aborts and ignores a page that arrives after workspace changes', async () => {
    let finish!: (value: unknown) => void
    transport.request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const { setWorkspace } = mount()
    await start()
    const signal = transport.request.mock.calls[0][2].signal as AbortSignal
    setWorkspace(otherWorkspace)
    await flush()
    expect(signal.aborted).toBe(true)
    finish(response())
    await flush()
    expect(document.querySelector('[data-workspace-search-result-id]')).toBeNull()
  })

  it('does not record a late successful reveal from the previous scope', async () => {
    let finish!: (opened: boolean) => void
    const { setWorkspace, locate } = mount()
    locate.mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    await start()
    button('打开原消息').click()
    const [, , stillActive] = locate.mock.calls[0]
    setWorkspace(otherWorkspace)
    await flush()
    expect(stillActive()).toBe(false)
    finish(true)
    await flush()
    expect(transport.request).toHaveBeenCalledTimes(1)
  })

  it('clears results on access loss and avoids a feedback retry', async () => {
    const { locate } = mount()
    locate.mockRejectedValueOnce(new ApiError(403, null, 'denied'))
    await start()
    button('打开原消息').click()
    await flush()
    expect(document.body.textContent).toContain('原消息不可访问，请重新搜索')
    expect(document.querySelector('[data-workspace-search-result-id]')).toBeNull()
    expect(transport.request).toHaveBeenCalledTimes(1)
  })
})

describe('workspace search page contract', () => {
  const scope = { workspaceId: workspace, participantId: actor }

  it('rejects a foreign actor/workspace, duplicate or non-progressing page', () => {
    expect(() => workspaceSearchPage({ ...response(), workspace_id: otherWorkspace }, scope, query)).toThrow('归属无效')
    expect(() => workspaceSearchPage({ ...response(), participant_id: otherWorkspace }, scope, query)).toThrow('归属无效')
    expect(() => workspaceSearchPage(response([hit(0), hit(0)]), scope, query)).toThrow('顺序无效')
    const first = Array.from({ length: WORKSPACE_SEARCH_PAGE_SIZE }, (_, index) => hit(index))
    const cursor = `3f800000.${first.at(-1)!.message.id}`
    expect(workspaceSearchPage(response(first, cursor), scope, query).nextCursor).toBe(cursor)
    expect(() => workspaceSearchPage(response(first, cursor), scope, query, cursor)).toThrow('游标无效')
    expect(() => workspaceSearchPage(response([hit(0)], cursor), scope, query)).toThrow('游标无效')
  })
})
