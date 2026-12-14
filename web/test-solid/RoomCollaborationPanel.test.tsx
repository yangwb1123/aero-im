// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { Blob as NodeBlob } from 'node:buffer'
import { render } from 'solid-js/web'
import { RoomCollaborationPanel } from '../src/features/collaboration/RoomCollaborationPanel'
import { ApiError } from '../src/api'
import { checkedMemberPage, collaborationApi, type Poll, type RoomMemberPage, type Task } from '../src/features/collaboration/api'
import { toLocalInput } from '../src/features/collaboration/contracts'
import { loadWriteIntent, stageWriteIntent } from '../src/features/collaboration/write_intent'
const api = vi.hoisted(() => ({
  listTasks: vi.fn(), listPolls: vi.fn(), listRoomMembers: vi.fn(), createTask: vi.fn(), updateTask: vi.fn(), deleteTask: vi.fn(),
  extractActionItems: vi.fn(), confirmTaskBatch: vi.fn(), createPoll: vi.fn(), pollDetail: vi.fn(), votePoll: vi.fn(), closePoll: vi.fn(),
}))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
vi.mock('../src/core/api/http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/api/http')>()
  return { ...actual, request: async (method: string, path: string, options?: import('../src/core/api/http').RequestOptions) => {
    const url = new URL(path, 'http://127.0.0.1')
    const match = /^\/api\/rooms\/([^/]+)\/(tasks|polls)\/page$/.exec(url.pathname)
    if (!match || method !== 'GET') return actual.request(method, path, options)
    const room = decodeURIComponent(match[1])
    const read = match[2] === 'tasks' ? api.listTasks : api.listPolls
    const result = await read(room, url.searchParams.get('before'), options?.signal)
    return Array.isArray(result) ? { room_id: room, items: result, next_cursor: null } : result
  } }
})
import { createMemoryStorage } from '../test-support/memory_storage'
const previousStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
const localStorage = createMemoryStorage()
const actor = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const otherActor = '01ARZ3NDEKTSV4RRFFQ69G5FB1'
const taskId = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const pollId = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
const sourceId = '01ARZ3NDEKTSV4RRFFQ69G5FAY'
const roomId = '01ARZ3NDEKTSV4RRFFQ69G5FAZ'
const otherRoom = '01ARZ3NDEKTSV4RRFFQ69G5FB0'
const date = '2026-07-14T01:00:00.123456Z'
const updatedDate = '2026-07-14T01:00:00.123457Z'
const task = (title = 'existing task'): Task => ({ id: taskId, room_id: roomId, creator_id: actor, title, status: 'open', created_at: date, updated_at: date })
const poll = (): Poll => ({ id: pollId, room_id: roomId, created_by: actor, question: 'Choose', options: ['A', 'B'], multi: false, anonymous: true, closed_at: null, created_at: date })
const cleanups: Array<() => void> = []
function mount(participantId = actor) {
  const [room, setRoom] = createSignal(roomId)
  const [who, setParticipant] = createSignal(participantId)
  const locate = vi.fn().mockResolvedValue(true)
  const callbacks = new Map<string, (frame: { room_id?: string }) => void>()
  const off = vi.fn()
  const container = document.createElement('div'); document.body.append(container)
  const dispose = render(() => <RoomCollaborationPanel roomId={room()} participantId={who()} onLocate={locate}
    subscribe={(event, callback) => { callbacks.set(event, callback); return off }} />, container)
  const cleanup = () => { dispose(); container.remove() }
  cleanups.push(cleanup)
  return { setRoom, setParticipant, locate, cleanup, callbacks, off }
}
function unmount(view: ReturnType<typeof mount>) {
  view.cleanup(); cleanups.splice(cleanups.indexOf(view.cleanup), 1)
}
function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim() === label)
  if (!result) throw new Error(`missing button ${label}`)
  return result
}
function input(label: string, text: string): void {
  const el = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  el.value = text; el.dispatchEvent(new Event('input', { bubbles: true }))
}
function inputPrefix(prefix: string, text: string): void {
  const el = document.querySelector<HTMLInputElement>(`input[aria-label^="${prefix}"]`)!
  el.value = text; el.dispatchEvent(new Event('input', { bubbles: true }))
}
function textarea(prefix: string, text: string): void {
  const el = document.querySelector<HTMLTextAreaElement>(`textarea[id^="${prefix}"]`)!
  el.value = text; el.dispatchEvent(new Event('input', { bubbles: true }))
}
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }
async function open() { button('任务与投票').click(); await flush() }
beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { configurable: true, value: localStorage })
  vi.resetAllMocks(); localStorage.clear(); vi.spyOn(window, 'confirm').mockReturnValue(true)
  api.listTasks.mockResolvedValue([]); api.listPolls.mockResolvedValue([])
  api.listRoomMembers.mockImplementation(async (room: string) => ({ room_id: room, members: [{ id: actor, display_name: 'Current member' }, { id: otherActor, display_name: 'Other member' }], next_after: null }))
  api.createTask.mockImplementation(async (_room, input) => task(input.title))
  api.updateTask.mockImplementation(async (id, input) => ({ ...task(input.title ?? 'existing task'), id, updated_at: updatedDate,
    ...(input.due_at ? { due_at: input.due_at } : {}), ...(input.assignee_id ? { assignee_id: input.assignee_id } : {}),
  }))
  api.createPoll.mockResolvedValue(poll())
  api.extractActionItems.mockResolvedValue({ action_items: '- [ ] First\n2. Second', citations: [sourceId] })
  api.confirmTaskBatch.mockResolvedValue({ room_id: roomId, task_ids: [taskId, sourceId] })
  api.pollDetail.mockResolvedValue({ poll: poll(), counts: [0, 0], total: 0, voted: false, anonymous: true, my_option_idxs: [] })
  api.votePoll.mockResolvedValue({ poll_id: pollId, counts: [1, 0], total: 1, voted: true })
  api.closePoll.mockResolvedValue({ poll_id: pollId, closed: true })
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals()
  if (previousStorage) Object.defineProperty(window, 'localStorage', previousStorage)
  else Reflect.deleteProperty(window, 'localStorage')
})

function selectAssignee(id: string): void {
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')!
  select.value = id; select.dispatchEvent(new Event('change', { bubbles: true }))
}
function memberPage(room = roomId, ids = [actor, otherActor], next_after: string | null = null): RoomMemberPage {
  return { room_id: room, members: ids.map((id) => ({ id, display_name: `Member ${id.slice(-6)}` })), next_after }
}

function historicalSelection() {
  const id = (n: number): string => `01J${String(n).padStart(23, '0')}`
  const taskRows = Array.from({ length: 50 }, (_, i) => ({ ...task(`Latest task ${i}`), id: id(100 - i) }))
  const pollRows = Array.from({ length: 50 }, (_, i) => ({ ...poll(), id: id(200 - i), question: `Latest poll ${i}` }))
  const olderTask = { ...task('Earlier task'), id: id(49) }
  const olderPoll = { ...poll(), id: id(149), question: 'Earlier poll', closed_at: date }
  const taskCursor = `${date}|${taskRows.at(-1)!.id}`
  const pollCursor = `${date}|${pollRows.at(-1)!.id}`
  api.listTasks.mockImplementation(async (room, before) => ({ room_id: room,
    items: before ? [olderTask] : taskRows, next_cursor: before ? null : taskCursor }))
  api.listPolls.mockImplementation(async (room, before) => ({ room_id: room,
    items: before ? [olderPoll] : pollRows, next_cursor: before ? null : pollCursor }))
  api.pollDetail.mockImplementation(async (id) => ({
    poll: id === olderPoll.id ? olderPoll : pollRows[0], counts: [0, 0], total: 0, voted: false, anonymous: true, my_option_idxs: [],
  }))
  return { taskCursor, pollCursor, olderTask, olderPoll, firstPoll: pollRows[0] }
}

describe('independent task and poll pages', () => {
  it('refreshes the active pages and keeps poll selection only while it remains in view', async () => {
    vi.useFakeTimers()
    const { taskCursor, pollCursor, firstPoll, olderPoll } = historicalSelection()
    mount(); await open()
    const detail = () => document.querySelector('.poll-ballot')?.textContent
    button('查看投票').click(); await flush()
    expect(detail()).toContain(firstPoll.question)

    button('更早任务').click(); await flush()
    expect(document.querySelector('.task-list')?.textContent).toContain('Earlier task')
    expect(document.querySelectorAll('.poll-list li')).toHaveLength(50)
    expect(detail()).toContain(firstPoll.question)
    await vi.advanceTimersByTimeAsync(15000); await flush()
    expect(api.listTasks.mock.calls.at(-1)?.slice(0, 2)).toEqual([roomId, taskCursor])
    expect(api.listPolls.mock.calls.at(-1)?.slice(0, 2)).toEqual([roomId, null])

    button('更早投票').click(); await flush()
    expect(detail()).toBeUndefined()
    expect(document.querySelector('.poll-list')?.textContent).toContain(olderPoll.question)
    button('查看投票').click(); await flush()
    expect(detail()).toContain(olderPoll.question)
    expect(button('提交投票').disabled).toBe(true)
    button('返回最新任务').click(); await flush()
    expect(document.querySelectorAll('.task-list li')).toHaveLength(50)
    expect(detail()).toContain(olderPoll.question)
    expect(api.listPolls.mock.calls.at(-1)?.slice(0, 2)).toEqual([roomId, pollCursor])
    button('返回最新投票').click(); await flush()
    expect(document.querySelectorAll('.poll-list li')).toHaveLength(50)
    expect(detail()).toBeUndefined()
  })

  it('keeps its page after a temporary failure and drops the older response on close', async () => {
    const { olderTask } = historicalSelection()
    mount(); await open()
    api.listTasks.mockRejectedValueOnce(new ApiError(503, null, 'offline'))
    button('更早任务').click(); await flush()
    expect(document.querySelectorAll('.task-list li')).toHaveLength(50)
    let finish!: (items: Task[]) => void
    api.listTasks.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    button('更早任务').click(); await flush()
    const signal = api.listTasks.mock.calls.at(-1)?.[2] as AbortSignal
    button('关闭').click(); await flush(); expect(signal.aborted).toBe(true)
    await open()
    finish([olderTask]); await flush()
    expect(document.querySelectorAll('.task-list li')).toHaveLength(50)
    expect(document.querySelector('.task-list')?.textContent).not.toContain(olderTask.title)
  })
})

describe('bounded current-room assignee picker', () => {
  it('selects only a returned member, offers explicit clear, and omits a cleared assignee', async () => {
    mount(); await open()
    expect(document.querySelector('input[aria-label="任务负责人 ID"]')).toBeNull()
    const signal = api.listRoomMembers.mock.calls[0][2] as AbortSignal
    expect(api.listRoomMembers).toHaveBeenCalledWith(roomId, null, signal)
    expect(signal.aborted).toBe(false)
    selectAssignee(otherActor)
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.value).toBe(otherActor)
    button('清除负责人选择').click()
    input('新任务标题', 'no assignee'); button('创建任务').click(); await flush()
    expect(api.createTask.mock.calls[0][1]).toEqual({ title: 'no assignee' })
    selectAssignee(otherActor)
    input('新任务标题', 'chosen member'); button('创建任务').click(); await flush()
    expect(api.createTask.mock.calls[1][1]).toEqual({ title: 'chosen member', assignee_id: otherActor })
  })
  it('keeps the self shortcut but only selects an identity returned on the current authorized page', async () => {
    api.listRoomMembers.mockResolvedValueOnce(memberPage(roomId, [otherActor]))
    mount(); await open()
    expect(button('分配给我').disabled).toBe(true)
    button('分配给我').click()
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.value).toBe('')
    button('重新读取成员首页').click(); await flush()
    expect(button('分配给我').disabled).toBe(false)
    button('分配给我').click()
    input('新任务标题', 'verified self'); button('创建任务').click(); await flush()
    expect(api.createTask.mock.calls[0][1]).toEqual({ title: 'verified self', assignee_id: actor })
  })
  it('replaces pages without accumulating a directory, retaining at most one selected identity', async () => {
    api.listRoomMembers.mockResolvedValueOnce(memberPage(roomId, [actor], actor))
    api.listRoomMembers.mockResolvedValueOnce(memberPage(roomId, [otherActor]))
    mount(); await open(); selectAssignee(actor)
    button('成员下一页').click(); await flush()
    expect(api.listRoomMembers.mock.calls[0][2].aborted).toBe(true)
    expect(api.listRoomMembers.mock.calls[1].slice(0, 2)).toEqual([roomId, actor])
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')!
    expect(select.options.length).toBe(3) // empty + selected + current page
    expect(select.value).toBe(actor)
    selectAssignee(otherActor)
    expect(select.options.length).toBe(2)
    expect(button('成员下一页').disabled).toBe(true)
    api.listRoomMembers.mockResolvedValueOnce(memberPage(roomId, []))
    button('重新读取成员首页').click(); await flush()
    expect(document.body.textContent).toContain('本页暂无可选成员')
    expect(select.options.length).toBe(2) // empty + one selection, no old page
    button('清除负责人选择').click()
    expect(select.options.length).toBe(1)
  })
  it('never promotes an arbitrary or cross-room response into a selection', async () => {
    api.listRoomMembers.mockResolvedValueOnce(memberPage(otherRoom))
    mount(); await open()
    expect(document.body.textContent).toContain('响应无效')
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')!
    expect(select.options.length).toBe(1)
    selectAssignee(otherActor)
    input('新任务标题', 'not a directory'); button('创建任务').click(); await flush()
    expect(api.createTask.mock.calls[0][1]).toEqual({ title: 'not a directory' })
  })
  it('aborts on room change, ignores late old success and finally, and does not accept ABA pages', async () => {
    let finish!: (page: RoomMemberPage) => void
    api.listRoomMembers.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const view = mount(); await open()
    const oldSignal = api.listRoomMembers.mock.calls[0][2] as AbortSignal
    view.setRoom(otherRoom); await flush(); expect(oldSignal.aborted).toBe(true)
    let current!: (page: RoomMemberPage) => void
    api.listRoomMembers.mockReturnValueOnce(new Promise((resolve) => { current = resolve }))
    await open()
    finish(memberPage()); await flush()
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.disabled).toBe(true)
    expect(document.body.textContent).toContain('正在读取房间成员')
    expect(document.querySelectorAll('select[aria-label="任务负责人"] option').length).toBe(1)
    current(memberPage(otherRoom, [])); await flush()
    expect(document.body.textContent).toContain('本页暂无可选成员')
    view.setRoom(roomId); await flush(); await open()
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.value).toBe('')
  })
  it('clears selection and cancels reading on close, owner change, forbidden access and unmount', async () => {
    const view = mount(); await open(); selectAssignee(otherActor)
    const first = api.listRoomMembers.mock.calls[0][2] as AbortSignal
    button('关闭').click(); await flush(); expect(first.aborted).toBe(true)
    await open()
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.value).toBe('')
    selectAssignee(otherActor); view.setParticipant(otherActor); await flush(); await open()
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.value).toBe('')
    selectAssignee(actor)
    api.listTasks.mockRejectedValueOnce(new ApiError(403, null, 'revoked'))
    button('刷新协作列表').click(); await flush()
    expect(document.querySelector('select[aria-label="任务负责人"]')).toBeNull()
    expect(api.listRoomMembers.mock.calls.at(-1)![2].aborted).toBe(true)
    button('刷新协作列表').click(); await flush()
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.value).toBe('')
    const signal = api.listRoomMembers.mock.calls.at(-1)![2] as AbortSignal
    unmount(view); expect(signal.aborted).toBe(true)
  })
  it('ignores a late error after close/reopen, including its stale finally', async () => {
    let fail!: (error: Error) => void
    api.listRoomMembers.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject }))
    mount(); await open(); button('关闭').click(); await flush()
    let finish!: (page: RoomMemberPage) => void
    api.listRoomMembers.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await open(); fail(new ApiError(403, null, 'old revoked')); await flush()
    expect(document.body.textContent).not.toContain('成员访问不可用')
    expect(document.body.textContent).toContain('正在读取房间成员')
    finish(memberPage()); await flush()
    expect(document.querySelectorAll('select[aria-label="任务负责人"] option').length).toBe(3)
  })
  it('clears current selection on member read denial without auto-retrying the read', async () => {
    mount(); await open(); selectAssignee(otherActor)
    api.listRoomMembers.mockRejectedValueOnce(new ApiError(403, null, 'current revoked'))
    button('重新读取成员首页').click(); await flush()
    expect(document.body.textContent).toContain('已清除选择')
    expect(document.querySelectorAll('select[aria-label="任务负责人"] option').length).toBe(1)
    expect(api.listRoomMembers).toHaveBeenCalledTimes(2)
  })
  it('keeps the original assignee, body and UUID after a lost response even when the draft selection is cleared', async () => {
    api.createTask.mockRejectedValueOnce(new ApiError(0, null, 'response lost'))
    mount(); await open(); selectAssignee(otherActor)
    input('新任务标题', 'fixed assignee'); button('创建任务').click(); await flush()
    const original = api.createTask.mock.calls[0]
    button('清除负责人选择').click(); await flush()
    expect(loadWriteIntent(actor, roomId)).toMatchObject({ kind: 'task', id: original[2], body: { title: 'fixed assignee', assignee_id: otherActor } })
    button('关闭').click(); await flush(); await open()
    expect(api.createTask).toHaveBeenCalledTimes(1)
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="任务负责人"]')?.value).toBe('')
    button('重试原写入').click(); await flush()
    expect(api.createTask.mock.calls[1]).toEqual(original)
  })
  it('treats a selected member as input and keeps a removal rejection visible, not a successful creation', async () => {
    api.createTask.mockRejectedValueOnce(new ApiError(400, null, 'assignee is not an effective member'))
    mount(); await open(); selectAssignee(otherActor)
    input('新任务标题', 'removed member'); button('创建任务').click(); await flush()
    expect(api.createTask.mock.calls[0][1].assignee_id).toBe(otherActor)
    expect(document.body.textContent).toContain('assignee is not an effective member')
    expect(document.body.textContent).not.toContain('服务器已确认原操作')
    expect(api.createTask).toHaveBeenCalledTimes(1)
  })
  it('validates bounded minimal identities and advancing cursors before rendering', () => {
    const valid = memberPage()
    expect(checkedMemberPage(valid, roomId, null)).toEqual(valid)
    for (const bad of [memberPage(otherRoom), { ...valid, members: Array(31).fill(valid.members[0]) },
      { ...valid, members: [...valid.members].reverse() }, { ...valid, next_after: sourceId },
      { ...valid, members: [{ id: actor, display_name: 'x'.repeat(81) }] },
      { ...valid, members: [{ ...valid.members[0], avatar_url: 'https://remote.invalid' }] }]) {
      expect(() => checkedMemberPage(bad, roomId, null)).toThrow()
    }
    expect(() => checkedMemberPage(valid, roomId, actor)).toThrow()
  })
  it('uses the shared request with an abort signal, explicit picker mode, and a 32 KiB success budget', async () => {
    vi.stubGlobal('Blob', NodeBlob)
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify(memberPage()), { headers: { 'Content-Type': 'application/json' } }))
    const controller = new AbortController()
    await collaborationApi.listRoomMembers(roomId, actor, controller.signal)
    expect(fetch.mock.calls[0][0]).toBe(`/api/rooms/${roomId}/members/list?picker=true&limit=30&after=${actor}`)
    expect(fetch.mock.calls[0][1]?.signal).toBe(controller.signal)
    fetch.mockResolvedValueOnce(new Response('x'.repeat(32 * 1024 + 1)))
    await expect(collaborationApi.listRoomMembers(roomId, null, controller.signal)).rejects.toMatchObject({ status: 413 })
  })
})

describe('current room collaboration UI', () => {
  it('rejects cross-room list data and does not continuously reload due to reactive loading state', async () => {
    api.listTasks.mockResolvedValue([{ ...task('private-other-room'), room_id: otherRoom }])
    mount(); await open()
    expect(document.body.textContent).toContain('其他房间')
    expect(document.body.textContent).not.toContain('private-other-room')
    expect(api.listTasks).toHaveBeenCalledTimes(1)
    expect(api.listPolls).toHaveBeenCalledTimes(1)
  })
  it('extracts only a preview and persists exactly the edited confirmed list without another AI call', async () => {
    mount(); await open(); button('提取行动项预览').click(); await flush()
    expect(api.confirmTaskBatch).not.toHaveBeenCalled()
    textarea('confirmed-titles-', 'Reviewed first\nReviewed second')
    button('确认并创建任务').click(); await flush()
    expect(api.confirmTaskBatch).toHaveBeenCalledWith(roomId, ['Reviewed first', 'Reviewed second'], expect.stringMatching(/^[a-f0-9-]{36}$/))
    expect(api.extractActionItems).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('服务器已确认')
    expect([...Array(localStorage.length)].map((_, i) => localStorage.key(i)).some((key) => key?.includes('collaboration_intent'))).toBe(false)
  })
  it('cancellation and UTF-8 bounds do not create tasks', async () => {
    mount(); await open(); button('提取行动项预览').click(); await flush()
    vi.mocked(window.confirm).mockReturnValue(false)
    button('确认并创建任务').click(); await flush()
    expect(api.confirmTaskBatch).not.toHaveBeenCalled()
    textarea('confirmed-titles-', '字'.repeat(171)); button('确认并创建任务').click(); await flush()
    expect(document.body.textContent).toContain('512 UTF-8')
    expect(api.confirmTaskBatch).not.toHaveBeenCalled()
  })
  it('replays a real transport error with the same extraction UUID', async () => {
    api.extractActionItems.mockRejectedValueOnce(new ApiError(0, null, 'connection lost'))
    mount(); await open(); button('提取行动项预览').click(); await flush()
    button('重试原提取请求').click(); await flush()
    expect(api.extractActionItems.mock.calls[1]).toEqual(api.extractActionItems.mock.calls[0])
  })
  it('persists an uncertain write before sending and restores the original input/key after remount', async () => {
    api.createTask.mockRejectedValueOnce(new ApiError(0, null, 'connection lost'))
    const view = mount(); await open(); input('新任务标题', 'original title'); button('创建任务').click(); await flush()
    const original = api.createTask.mock.calls[0]
    expect(localStorage.length).toBe(1)
    expect(button('创建任务').disabled).toBe(true)
    button('关闭').click(); unmount(view)
    mount(); await open()
    expect(document.body.textContent).toContain('original title')
    expect(api.createTask).toHaveBeenCalledTimes(1)
    button('重试原写入').click(); await flush()
    expect(api.createTask.mock.calls[1]).toEqual(original)
    expect(localStorage.length).toBe(0)
  })
  it('does not send when browser storage cannot save the stable intent', async () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    mount(); await open(); input('新任务标题', 'not sent'); button('创建任务').click(); await flush()
    expect(api.createTask).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('尚未发送')
  })
  it('retains an unconfirmed key for malformed creation responses', async () => {
    api.createTask.mockResolvedValue({ ...task(), room_id: otherRoom })
    mount(); await open(); input('新任务标题', 'confirmed input'); button('创建任务').click(); await flush()
    expect(document.body.textContent).toContain('创建响应无效')
    expect(localStorage.length).toBe(1)
    expect(button('重试原写入')).toBeTruthy()
  })
  it('distinguishes confirmed server writes from failed local receipt cleanup', async () => {
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => { throw new Error('storage unavailable') })
    mount(); await open(); input('新任务标题', 'confirmed server result'); button('创建任务').click(); await flush()
    expect(document.body.textContent).toContain('服务器已确认，但本地记录清理失败')
    expect(localStorage.length).toBe(1)
  })
  it('ignores a late preview after switching rooms and never renders model HTML', async () => {
    let finish!: (value: unknown) => void
    api.extractActionItems.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const view = mount(); await open(); button('提取行动项预览').click(); view.setRoom(otherRoom)
    finish({ action_items: '- <img src=x onerror=alert(1)>', citations: [] }); await flush()
    expect(document.querySelector('[role=dialog]')).toBeNull()
    await open()
    expect(document.body.textContent).not.toContain('onerror')
    expect(document.querySelector('.collaboration-dialog img')).toBeNull()
  })
  it('requires fresh source authorization through the parent callback', async () => {
    api.listTasks.mockResolvedValue([{ ...task(), source_message_id: sourceId }])
    const view = mount(); await open(); button('定位任务来源').click(); await flush()
    expect(view.locate).toHaveBeenCalledWith(sourceId)
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
  it('uses the single-choice ballot contract and keeps counts distinct from voter count', async () => {
    api.listPolls.mockResolvedValue([poll()])
    mount(); await open(); button('查看投票').click(); await flush()
    const option = document.querySelector<HTMLInputElement>('.poll-ballot input')!
    option.checked = true; option.dispatchEvent(new Event('change', { bubbles: true }))
    button('提交投票').click(); await flush()
    expect(api.votePoll).toHaveBeenCalledWith(pollId, [0])
    expect(localStorage.length).toBe(0)
    expect(document.body.textContent).toContain('不等于人数')
    button('关闭投票').click(); await flush()
    expect(api.closePoll).toHaveBeenCalledWith(pollId)
  })
  it('clears lists and previews when refreshed access is revoked', async () => {
    api.listTasks.mockResolvedValue([task('private-current-task')])
    mount(); await open(); button('提取行动项预览').click(); await flush()
    api.listTasks.mockRejectedValue(new ApiError(403, null, 'revoked'))
    button('刷新协作列表').click(); await flush()
    expect(document.body.textContent).not.toContain('private-current-task')
    expect(document.querySelector('pre')).toBeNull()
    expect(document.body.textContent).toContain('已清理私有内容')
  })
  it('opens one bounded edit draft, cancels without a request, and isolates a late save after unmount', async () => {
    api.listTasks.mockResolvedValue([task('original title')])
    const view = mount(); await open()
    button('编辑任务').click(); await flush()
    expect(document.querySelector<HTMLInputElement>('input[aria-label="编辑任务标题：original title"]')?.value).toBe('original title')
    input('编辑任务标题：original title', 'discarded edit')
    button('取消编辑').click(); await flush()
    expect(api.updateTask).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('original title')
    expect(document.querySelector('input[aria-label^="编辑任务标题"]')).toBeNull()
    button('编辑任务').click(); await flush()
    let finish!: (value: Task) => void
    api.updateTask.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    input('编辑任务标题：original title', 'late save')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    unmount(view)
    finish({ ...task('late save'), updated_at: updatedDate }); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
  })
  it('sends a trimmed title-only PATCH that omits an untouched due date and never carries creation/status fields', async () => {
    const dueAt = '2026-07-14T01:00:00.123456Z'
    api.listTasks.mockResolvedValue([{ ...task('original title'), due_at: dueAt }])
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：original title', '  padded title  ')
    button('保存修改').click(); await flush()
    expect(api.updateTask.mock.calls[0][0]).toBe(taskId)
    expect(api.updateTask.mock.calls[0][1]).toEqual({ expected_updated_at: date, title: 'padded title' })
    expect(Object.keys(api.updateTask.mock.calls[0][1])).toEqual(['expected_updated_at', 'title'])
    expect(JSON.stringify(api.updateTask.mock.calls[0][1])).not.toContain('client_create_id')
    expect(document.body.textContent).toContain('服务器已确认原编辑')
  })
  it('edits only the due date in the same RFC3339 form the PATCH contract expects', async () => {
    api.listTasks.mockResolvedValue([task('due task')])
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务截止时间：due task', '2026-08-01T10:30')
    button('保存修改').click(); await flush()
    expect(api.updateTask.mock.calls[0][1]).toEqual({ expected_updated_at: date, due_at: new Date('2026-08-01T10:30').toISOString() })
    expect(Object.keys(api.updateTask.mock.calls[0][1])).toEqual(['expected_updated_at', 'due_at'])
  })
  it('accepts a title-only save when the existing due date has non-zero seconds', async () => {
    const dueAt = '2026-07-14T01:00:17.123456Z'
    api.listTasks.mockResolvedValue([{ ...task('seconds task'), due_at: dueAt }])
    mount(); await open()
    button('编辑任务').click(); await flush()
    const dueInput = document.querySelector<HTMLInputElement>('input[aria-label="编辑任务截止时间：seconds task"]')!
    expect(dueInput.value.replace(/\.000$/, '')).toBe(toLocalInput(dueAt))
    expect(dueInput.validity.stepMismatch, 'native datetime-local step must accept the existing seconds').toBe(false)
    input('编辑任务标题：seconds task', 'seconds title')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    expect(api.updateTask.mock.calls[0][1]).toEqual({ expected_updated_at: date, title: 'seconds title' })
    expect(localStorage.length).toBe(0)
  })
  it('saves a seconds-precision due date while omitting an untouched title', async () => {
    api.listTasks.mockResolvedValue([{ ...task('seconds due'), due_at: '2026-07-14T01:00:00Z' }])
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务截止时间：seconds due', '2026-08-01T10:30:17')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledWith(taskId, { expected_updated_at: date, due_at: new Date('2026-08-01T10:30:17').toISOString() })
  })
  it('preserves the draft and blocks save when a refresh detects another edit in the same millisecond', async () => {
    vi.useFakeTimers()
    api.listTasks.mockResolvedValueOnce([task('original title')])
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：original title', 'my draft')
    api.listTasks.mockResolvedValueOnce([{ ...task('concurrent title'), updated_at: updatedDate }])
    await vi.advanceTimersByTimeAsync(15001); await flush()
    expect(document.querySelector<HTMLInputElement>('input[aria-label^="编辑任务标题"]')?.value).toBe('my draft')
    expect(document.body.textContent).toContain('任务已有更新')
    expect(button('保存修改').disabled).toBe(true)
    button('保存修改').click(); await flush()
    expect(api.updateTask).not.toHaveBeenCalled()
    button('载入当前版本').click(); await flush()
    expect(document.querySelector<HTMLInputElement>('input[aria-label^="编辑任务标题"]')?.value).toBe('concurrent title')
  })
  it('keeps the original edit visible and blocks replay after a server conflict', async () => {
    api.listTasks.mockResolvedValueOnce([task('old title')])
    api.listTasks.mockResolvedValueOnce([{ ...task('another member title'), updated_at: updatedDate }])
    api.updateTask.mockRejectedValueOnce(new ApiError(409, null, 'task changed'))
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：old title', 'my title')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledWith(taskId, { expected_updated_at: date, title: 'my title' })
    expect(document.body.textContent).toContain('未应用本次请求')
    expect(document.body.textContent).toContain('another member title')
    expect(document.body.textContent).toContain('my title')
    expect(button('重试原写入').disabled).toBe(true)
    expect(loadWriteIntent(actor, roomId)).toMatchObject({ version: 2, expected_updated_at: date, title: 'my title' })
  })
  it('does not send an edit when the stable local intent cannot be saved', async () => {
    api.listTasks.mockResolvedValue([task('storage task')])
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：storage task', 'not sent')
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    button('保存修改').click(); await flush()
    expect(api.updateTask).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('尚未发送')
  })
  it('reassigns the task to a current room member and clears its deadline in one edit', async () => {
    api.listTasks.mockResolvedValue([{ ...task('bounded task'), assignee_id: actor, due_at: date }])
    mount(); await open()
    button('编辑任务').click(); await flush()
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="编辑任务负责人"]')!
    expect(select.value).toBe(actor)
    select.value = otherActor; select.dispatchEvent(new Event('change', { bubbles: true }))
    button('清空截止时间').click()
    input('编辑任务标题：bounded task', '字'.repeat(171))
    button('保存修改').click(); await flush()
    expect(document.body.textContent).toContain('512 UTF-8')
    expect(api.updateTask).not.toHaveBeenCalled()
    input('编辑任务标题：bounded task', 'bounded task')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledWith(taskId, { expected_updated_at: date, assignee_id: otherActor, clear_due_at: true })
    expect(document.body.textContent).toContain('服务器已确认原编辑')
  })
  it('blocks replay when an uncertain edit has the same fields at a later version', async () => {
    api.listTasks.mockResolvedValueOnce([task('before')])
    api.listTasks.mockResolvedValueOnce([{ ...task('uncertain'), updated_at: updatedDate }])
    api.updateTask.mockRejectedValueOnce(new ApiError(0, null, 'lost response'))
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：before', 'uncertain')
    button('保存修改').click(); await flush()
    button('刷新协作列表').click(); await flush()
    expect(document.body.textContent).toContain('无法确认是否由原请求写入')
    expect(button('重试原写入').disabled).toBe(true)
    expect(api.updateTask).toHaveBeenCalledTimes(1)
  })
  it('retains the original content of a legacy intent without retrying it without a version', async () => {
    stageWriteIntent(actor, roomId, { kind: 'edit', taskId, title: 'legacy pending title' })
    api.listTasks.mockResolvedValue([task('current title')])
    mount(); await open()
    expect(document.body.textContent).toContain('legacy pending title')
    expect(document.body.textContent).toContain('缺少版本')
    expect(button('重试原写入').disabled).toBe(true)
    expect(api.updateTask).not.toHaveBeenCalled()
  })
  it('keeps an unconfirmed edit target/input, never auto-resends, and retries the same PATCH only on demand', async () => {
    api.listTasks.mockResolvedValue([task('fixed target')])
    api.updateTask.mockRejectedValueOnce(new ApiError(0, null, 'connection lost'))
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：fixed target', 'replayed title')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    const original = api.updateTask.mock.calls[0]
    expect(original[0]).toBe(taskId)
    expect(original[1]).toEqual({ expected_updated_at: date, title: 'replayed title' })
    expect(localStorage.length).toBe(1)
    expect(document.body.textContent).toContain('编辑任务')
    expect(document.body.textContent).toContain('已保存原修改')
    expect(document.body.textContent).toContain('先刷新核对')
    await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    const locked = button('重试原写入')
    expect(locked.disabled).toBe(true)
    locked.click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('不会发送请求')
    button('刷新协作列表').click(); await flush()
    expect(button('重试原写入').disabled).toBe(false)
    button('重试原写入').click(); await flush()
    expect(api.updateTask.mock.calls[1]).toEqual(original)
    expect(localStorage.length).toBe(0)
  })
  it('keeps a restored unknown edit gated until this generation authorizes a refresh, including reload and refresh failure', async () => {
    api.listTasks.mockResolvedValue([task('fixed target')])
    api.updateTask.mockRejectedValueOnce(new ApiError(0, null, 'connection lost'))
    const first = mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：fixed target', 'replayed title')
    button('保存修改').click(); await flush()
    const original = api.updateTask.mock.calls[0]
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    button('关闭').click(); unmount(first)
    api.listTasks.mockRejectedValueOnce(new ApiError(0, null, 'offline'))
    mount(); await open()
    expect(document.body.textContent).toContain('replayed title')
    expect(button('重试原写入').disabled).toBe(true)
    button('重试原写入').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('不会发送请求')
    api.listTasks.mockRejectedValueOnce(new ApiError(0, null, 'offline again'))
    button('刷新协作列表').click(); await flush()
    expect(button('重试原写入').disabled).toBe(true)
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    api.listTasks.mockResolvedValueOnce([task('fixed target')])
    button('刷新协作列表').click(); await flush()
    expect(button('重试原写入').disabled).toBe(false)
    button('重试原写入').click(); await flush()
    expect(api.updateTask.mock.calls[1]).toEqual(original)
    expect(localStorage.length).toBe(0)
  })
  it('allows a new edit after the user abandons the old unknown retry', async () => {
    api.listTasks.mockResolvedValue([task('abandon target')])
    api.updateTask.mockRejectedValueOnce(new ApiError(0, null, 'connection lost'))
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：abandon target', 'uncertain title')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    expect(button('重试原写入').disabled).toBe(true)
    button('放弃本地重试').click(); await flush()
    expect(localStorage.length).toBe(0)
    button('编辑任务').click(); await flush()
    input('编辑任务标题：abandon target', 'new independent title')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(2)
    expect(api.updateTask.mock.calls[1][1]).toEqual({ expected_updated_at: date, title: 'new independent title' })
  })
  it('does not unlock a restored unknown edit on close/reopen before the new list request succeeds', async () => {
    api.listTasks.mockResolvedValue([task('close target')])
    api.updateTask.mockRejectedValueOnce(new ApiError(0, null, 'connection lost'))
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：close target', 'replayed close title')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    button('关闭').click(); await flush()
    let finish!: (rows: Task[]) => void
    api.listTasks.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    await open()
    expect(button('重试原写入').disabled).toBe(true)
    button('重试原写入').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    finish([task('close target')]); await flush()
    expect(button('重试原写入').disabled).toBe(false)
  })
  it('discards an unsaved edit draft when the panel is closed', async () => {
    api.listTasks.mockResolvedValue([task('close task')])
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：close task', 'unsaved on close')
    button('关闭').click(); await flush()
    await open()
    expect(document.body.textContent).toContain('close task')
    expect(document.querySelector('input[aria-label^="编辑任务标题"]')).toBeNull()
    expect(api.updateTask).not.toHaveBeenCalled()
  })
  it('clears an unsaved edit draft when the room changes', async () => {
    api.listTasks.mockResolvedValueOnce([task('room task')])
    const view = mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：room task', 'unsaved draft')
    api.listTasks.mockResolvedValue([{ ...task('other room task'), room_id: otherRoom }])
    view.setRoom(otherRoom); await flush()
    await open()
    expect(document.body.textContent).toContain('other room task')
    expect(document.querySelector('input[aria-label^="编辑任务标题"]')).toBeNull()
    expect(api.updateTask).not.toHaveBeenCalled()
  })
  it('clears an open edit draft on revoked access and ignores a late list 200', async () => {
    vi.useFakeTimers()
    api.listTasks.mockResolvedValueOnce([task('private draft')])
    let resolveList!: (rows: Task[]) => void
    api.listTasks.mockReturnValueOnce(new Promise((resolve) => { resolveList = resolve }))
    api.extractActionItems.mockRejectedValueOnce(new ApiError(403, null, 'revoked'))
    mount(); await open()
    button('编辑任务').click(); await flush()
    expect(document.querySelector('input[aria-label^="编辑任务标题"]')).not.toBeNull()
    button('刷新协作列表').click(); await flush()
    button('提取行动项预览').click(); await flush()
    expect(document.body.textContent).toContain('已清理私有内容')
    resolveList([task('late private list')]); await flush()
    expect(document.body.textContent).not.toContain('late private list')
    api.listTasks.mockResolvedValueOnce([task('restored task')])
    await vi.advanceTimersByTimeAsync(15001); await flush()
    expect(document.body.textContent).toContain('restored task')
    expect(document.querySelector('input[aria-label^="编辑任务标题"]')).toBeNull()
  })
  it('clears an open edit draft when the PATCH itself is rejected with 403', async () => {
    api.listTasks.mockResolvedValue([task('private patch')])
    api.updateTask.mockRejectedValueOnce(new ApiError(403, null, 'revoked'))
    mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：private patch', 'must not leak')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('已清理私有内容')
    expect(document.body.textContent).not.toContain('private patch')
    expect(document.querySelector('input[aria-label^="编辑任务标题"]')).toBeNull()
  })
  it('does not leak account A draft or late response into account B', async () => {
    api.listTasks.mockResolvedValueOnce([task('account A task')])
    let finish!: (value: Task) => void
    api.updateTask.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const view = mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：account A task', 'A edit')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    const stored = loadWriteIntent(actor, roomId)
    expect(stored?.kind).toBe('edit')
    view.setParticipant(otherActor); await flush()
    expect(document.querySelector('input[aria-label^="编辑任务标题"]')).toBeNull()
    expect(document.body.textContent).not.toContain('account A task')
    finish({ ...task('A edit'), updated_at: updatedDate }); await flush()
    expect(document.body.textContent).not.toContain('A edit')
    expect(document.body.textContent).not.toContain('服务器已确认原编辑')
    // The late response belongs to A only; its successful cleanup may remove
    // A's own intent, but it must never create or read B's scoped slot.
    expect(loadWriteIntent(actor, roomId)).toBeNull()
    expect(loadWriteIntent(otherActor, roomId)).toBeNull()
  })
  it('reconciles an old edit success across account ABA without leaving a duplicate retry', async () => {
    api.listTasks.mockResolvedValueOnce([task('ABA task')])
    let finish!: (value: Task) => void
    api.updateTask.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const view = mount(); await open()
    button('编辑任务').click(); await flush()
    input('编辑任务标题：ABA task', 'ABA edited')
    button('保存修改').click(); await flush()
    expect(api.updateTask).toHaveBeenCalledTimes(1)
    view.setParticipant(otherActor); await flush()
    view.setParticipant(actor); await flush()
    api.listTasks.mockResolvedValueOnce([task('ABA task')])
    await open()
    expect(document.body.textContent).toContain('已保存原修改')
    finish({ ...task('ABA edited'), updated_at: updatedDate }); await flush()
    expect(loadWriteIntent(actor, roomId)).toBeNull()
    expect(document.body.textContent).not.toContain('已保存原修改')
    expect(button('编辑任务').disabled).toBe(false)
    expect(api.updateTask).toHaveBeenCalledTimes(1)
  })
  it('debounces only current-room realtime events and cleans subscriptions', async () => {
    vi.useFakeTimers()
    const view = mount(); await open()
    view.callbacks.get('poll')!({ room_id: otherRoom }); await vi.advanceTimersByTimeAsync(501)
    expect(api.listPolls).toHaveBeenCalledTimes(1)
    view.callbacks.get('poll')!({ room_id: roomId }); view.callbacks.get('poll')!({ room_id: roomId })
    await vi.advanceTimersByTimeAsync(501); await flush()
    expect(api.listPolls).toHaveBeenCalledTimes(2)
    unmount(view)
    expect(view.off).toHaveBeenCalledTimes(2)
  })
})
