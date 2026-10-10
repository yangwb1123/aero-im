// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { RoomCollaborationPanel } from '../src/features/collaboration/RoomCollaborationPanel'
import { ApiError } from '../src/api'
import type { Poll, Task } from '../src/features/collaboration/api'
const api = vi.hoisted(() => ({
  listTasks: vi.fn(), listPolls: vi.fn(), createTask: vi.fn(), updateTask: vi.fn(), deleteTask: vi.fn(),
  extractActionItems: vi.fn(), confirmTaskBatch: vi.fn(), createPoll: vi.fn(), pollDetail: vi.fn(), votePoll: vi.fn(), closePoll: vi.fn(),
}))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
import { createMemoryStorage } from '../test-support/memory_storage'
const previousStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
const localStorage = createMemoryStorage()
const actor = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const taskId = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const pollId = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
const sourceId = '01ARZ3NDEKTSV4RRFFQ69G5FAY'
const roomId = '01ARZ3NDEKTSV4RRFFQ69G5FAZ'
const otherRoom = '01ARZ3NDEKTSV4RRFFQ69G5FB0'
const date = '2026-07-14T01:00:00Z'
const task = (title = 'existing task'): Task => ({ id: taskId, room_id: roomId, creator_id: actor, title, status: 'open', created_at: date, updated_at: date })
const poll = (): Poll => ({ id: pollId, room_id: roomId, created_by: actor, question: 'Choose', options: ['A', 'B'], multi: false, anonymous: true, closed_at: null, created_at: date })
const cleanups: Array<() => void> = []
function mount() {
  const [room, setRoom] = createSignal(roomId)
  const locate = vi.fn().mockResolvedValue(true)
  const callbacks = new Map<string, (frame: { room_id?: string }) => void>()
  const off = vi.fn()
  const container = document.createElement('div'); document.body.append(container)
  const dispose = render(() => <RoomCollaborationPanel roomId={room()} participantId={actor} onLocate={locate}
    subscribe={(event, callback) => { callbacks.set(event, callback); return off }} />, container)
  const cleanup = () => { dispose(); container.remove() }
  cleanups.push(cleanup)
  return { setRoom, locate, cleanup, callbacks, off }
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
  api.createTask.mockImplementation(async (_room, input) => task(input.title))
  api.createPoll.mockResolvedValue(poll())
  api.extractActionItems.mockResolvedValue({ action_items: '- [ ] First\n2. Second', citations: [sourceId] })
  api.confirmTaskBatch.mockResolvedValue({ room_id: roomId, task_ids: [taskId, sourceId] })
  api.pollDetail.mockResolvedValue({ poll: poll(), counts: [0, 0], total: 0, voted: false, anonymous: true, my_option_idxs: [] })
  api.votePoll.mockResolvedValue({ poll_id: pollId, counts: [1, 0], total: 1, voted: true })
  api.closePoll.mockResolvedValue({ poll_id: pollId, closed: true })
})
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.restoreAllMocks(); vi.useRealTimers()
  if (previousStorage) Object.defineProperty(window, 'localStorage', previousStorage)
  else Reflect.deleteProperty(window, 'localStorage')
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
    button('关闭').click(); view.cleanup(); cleanups.splice(cleanups.indexOf(view.cleanup), 1)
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
  it('debounces only current-room realtime events and cleans subscriptions', async () => {
    vi.useFakeTimers()
    const view = mount(); await open()
    view.callbacks.get('poll')!({ room_id: otherRoom }); await vi.advanceTimersByTimeAsync(501)
    expect(api.listPolls).toHaveBeenCalledTimes(1)
    view.callbacks.get('poll')!({ room_id: roomId }); view.callbacks.get('poll')!({ room_id: roomId })
    await vi.advanceTimersByTimeAsync(501); await flush()
    expect(api.listPolls).toHaveBeenCalledTimes(2)
    view.cleanup(); cleanups.splice(cleanups.indexOf(view.cleanup), 1)
    expect(view.off).toHaveBeenCalledTimes(2)
  })
})
