// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { RoomResearchPanel } from '../src/features/research/RoomResearchPanel'
const api = vi.hoisted(() => ({ searchRoom: vi.fn(), askRoom: vi.fn(), summarizeRoom: vi.fn() }))
vi.mock('../src/api', async () => ({ ...(await vi.importActual('../src/api')), api }))
const cleanups: Array<() => void> = []
const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
function mount() {
  const locate = vi.fn().mockResolvedValue(true)
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <RoomResearchPanel roomId="room-a" onLocate={locate} />, container)
  cleanups.push(() => { dispose(); container.remove() })
  return locate
}
function button(text: string): HTMLButtonElement {
  const result = [...document.querySelectorAll('button')].find((value) => value.textContent?.trim() === text)
  if (!result) throw new Error(`missing button ${text}`)
  return result
}
function value(label: string, text: string) {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  input.value = text
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
async function flush() { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
beforeEach(() => { vi.resetAllMocks() })
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

describe('scoped research UI', () => {
  it('rejects a search hit outside the selected room', async () => {
    api.searchRoom.mockResolvedValue({ results: [{ score: 1, message: { id, room_id: 'other-room', blocks: [{ type: 'text', content: 'secret-other-room' }] } }] })
    mount(); button('搜索与 AI').click()
    value('搜索当前房间', 'query')
    button('搜索当前房间').click()
    await flush()
    expect(document.body.textContent).toContain('其他房间')
    expect(document.body.textContent).not.toContain('secret-other-room')
  })
  it('locates results through the authorized parent callback and never renders HTML', async () => {
    api.searchRoom.mockResolvedValue({ results: [{ score: 1, message: { id, room_id: 'room-a', blocks: [{ type: 'text', content: '<img src=x onerror=alert(1)>' }] } }] })
    const locate = mount(); button('搜索与 AI').click()
    value('搜索当前房间', 'query'); button('搜索当前房间').click()
    await flush()
    expect(document.querySelector('.research-results img')).toBeNull()
    button('定位原消息').click()
    await flush()
    expect(locate).toHaveBeenCalledWith(id)
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
  it('retries an uncertain paid operation with the same immutable question and operation ID', async () => {
    api.askRoom.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({ answer: 'answer', citations: [id] })
    mount(); button('搜索与 AI').click()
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
    mount(); button('搜索与 AI').click()
    value('向当前房间提问', 'question'); button('向当前房间提问').click()
    await flush()
    expect(document.body.textContent).toContain('引用格式无效')
    expect(document.querySelector('.research-dialog a')).toBeNull()
  })
  it('ignores an AI response after the dialog closes', async () => {
    let finish!: (value: { summary: string }) => void
    api.summarizeRoom.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount(); button('搜索与 AI').click(); button('摘要最近 50 条消息').click(); button('关闭').click()
    finish({ summary: 'late private summary' })
    await flush()
    expect(document.body.textContent).not.toContain('late private summary')
  })
})
