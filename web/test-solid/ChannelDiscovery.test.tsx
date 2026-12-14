// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { createSignal, Show } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChannelDiscoveryPanel } from '../src/features/workspace/ChannelDiscoveryPanel'
import type { Room } from '../src/api'

const WORKSPACE = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const OTHER = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const openRoom = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAX', workspace_id: WORKSPACE, kind: 'channel', name: '公开设计' }
const privateRoom = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAY', workspace_id: WORKSPACE, kind: 'channel', name: '私密工作组' }
const REQUEST_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAZ'
const NEW_REQUEST_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB1'
const DATE = '2026-11-23T12:00:00Z'
const LIST = `/api/workspaces/${WORKSPACE}/channels?limit=51`
const STATUS = `/api/workspaces/${WORKSPACE}/channel-join-requests/${privateRoom.id}`
const disposeViews: Array<() => void> = []

const json = (value: unknown, status = 200): Response => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
})
const ownStatus = (status?: 'pending' | 'approved' | 'denied', member = false, id = REQUEST_ID) => ({
  workspace_id: WORKSPACE, room_id: privateRoom.id, is_member: member,
  request: status ? { id, status, created_at: DATE, decided_at: status === 'pending' ? null : DATE } : null,
})

function mount() {
  const target = document.createElement('div')
  document.body.append(target)
  const [rooms, setRooms] = createSignal<Room[]>([])
  const [currentRoom, setCurrentRoom] = createSignal<Room>()
  const [workspace, setWorkspace] = createSignal(WORKSPACE)
  const refresh = vi.fn()
  const select = vi.fn(() => true)
  const dispose = render(() => <Show when={workspace()} keyed>{(id) =>
    <ChannelDiscoveryPanel workspaceId={id} rooms={rooms()} currentRoom={currentRoom()} roomsLoading={false}
      onRefreshRooms={refresh} onSelectRoom={select} />
  }</Show>, target)
  disposeViews.push(() => { dispose(); target.remove() })
  return { setRooms, setCurrentRoom, setWorkspace, refresh, select }
}

function buttons(label: string): HTMLButtonElement[] {
  return [...document.querySelectorAll('button')].filter((value) => value.textContent?.trim() === label)
}

function button(label: string): HTMLButtonElement {
  const matches = buttons(label)
  expect(matches).toHaveLength(1)
  return matches[0]
}

function enter(label: string, value: string): HTMLInputElement {
  const field = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)
  if (!field) throw new Error(`Missing input ${label}`)
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  return field
}

async function click(label: string) {
  button(label).click()
  await vi.waitFor(() => expect(document.body.textContent).not.toMatch(/正在(读取公开频道|查看申请状态|提交申请|加入)/))
}

function requests(handler: (path: string, options: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn((url: string, options: RequestInit) => Promise.resolve(handler(url, options)))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('Blob', NodeBlob)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => {
  for (const dispose of disposeViews.splice(0)) dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('channel discovery', () => {
  it('searches public channels and waits for the normal room list before opening a joined channel', async () => {
    const fetch = requests((path) => path.startsWith(LIST) ? json([openRoom]) : json({ joined: true }))
    const view = mount()
    await click('发现频道')
    enter('搜索公开频道', ' 公开  ')
    await click('搜索')
    expect(fetch.mock.calls[1][0]).toBe(`${LIST}&q=${encodeURIComponent('公开')}`)
    expect(document.body.textContent).not.toContain(privateRoom.name)
    await click('加入频道')
    expect(fetch.mock.calls[2]).toEqual([`/api/rooms/${openRoom.id}/join`, expect.objectContaining({ method: 'POST' })])
    expect(view.refresh).toHaveBeenCalledOnce()
    expect(view.select).not.toHaveBeenCalled()
    view.setRooms([openRoom])
    await click('打开频道')
    expect(view.select).toHaveBeenCalledExactlyOnceWith(openRoom.id)
  })

  it('reads and writes only the current member’s known channel request', async () => {
    let state = ownStatus()
    const fetch = requests((path, { method }) => {
      if (path === LIST) return json([])
      expect(path).toBe(STATUS)
      if (method === 'POST') state = ownStatus('pending')
      return json(state)
    })
    const view = mount()
    await click('发现频道')
    enter('频道 ID', privateRoom.id.toLowerCase())
    await click('查看申请状态')
    expect(document.body.textContent).toContain('尚未提交加入申请')
    await click('提交加入申请')
    expect(fetch.mock.calls[2]).toEqual([STATUS, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ previous_request_id: null }),
    })])
    expect(document.body.textContent).toContain('等待审批')
    expect(buttons('提交加入申请')).toHaveLength(0)
    expect(view.refresh).not.toHaveBeenCalled()

    state = ownStatus('approved', true)
    await click('查看申请状态')
    expect(document.body.textContent).toContain('申请已批准')
    expect(view.refresh).toHaveBeenCalledOnce()
    expect(document.body.textContent).not.toContain('打开已加入频道')
    view.setRooms([privateRoom])
    await click('打开已加入频道')
    expect(view.select).toHaveBeenCalledExactlyOnceWith(privateRoom.id)
  })

  it('reconciles an uncertain response by reading and requires a fresh confirmation to reapply after denial', async () => {
    let state = ownStatus()
    let writes = 0
    const fetch = requests((path, { method }) => {
      if (path === LIST) return json([])
      if (method === 'POST') {
        writes++
        if (writes === 1) {
          state = ownStatus('pending')
          return Promise.reject(new Error('response lost'))
        }
        state = ownStatus('pending', false, NEW_REQUEST_ID)
      }
      return json(state)
    })
    mount()
    await click('发现频道')
    enter('频道 ID', privateRoom.id)
    await click('查看申请状态')
    await click('提交加入申请')
    expect(document.body.textContent).toContain('申请结果未确认')
    expect(buttons('提交加入申请')).toHaveLength(0)
    await click('查看申请状态')
    expect(writes).toBe(1)
    expect(document.body.textContent).toContain('等待审批')

    state = ownStatus('denied')
    await click('查看申请状态')
    expect(document.body.textContent).toContain('申请已拒绝')
    vi.mocked(window.confirm).mockReturnValueOnce(false)
    await click('再次申请加入')
    expect(writes).toBe(1)
    await click('再次申请加入')
    expect(fetch.mock.calls.at(-1)).toEqual([STATUS, expect.objectContaining({
      method: 'POST', body: JSON.stringify({ previous_request_id: REQUEST_ID }),
    })])
    expect(document.body.textContent).toContain('等待审批')
  })

  it('rejects cross-workspace responses and never creates requests for an invalid query result', async () => {
    const fetch = requests((path) => path === LIST ? json([{ ...openRoom, workspace_id: OTHER }])
      : json({ ...ownStatus('approved', true), workspace_id: OTHER }))
    mount()
    await click('发现频道')
    expect(document.body.textContent).not.toContain(openRoom.name)
    enter('频道 ID', privateRoom.id)
    await click('查看申请状态')
    expect(document.body.textContent).toContain('无法查看申请状态')
    expect(buttons('提交加入申请')).toHaveLength(0)
    expect(buttons('打开已加入频道')).toHaveLength(0)
    expect(fetch.mock.calls.every(([, { method }]) => method === 'GET')).toBe(true)
  })

  it('aborts in-flight data on a workspace switch and drops the old dialog', async () => {
    let resolve!: (response: Response) => void
    const ready = new Promise<Response>((complete) => { resolve = complete })
    const fetch = requests((path) => path === LIST ? ready : json([]))
    const view = mount()
    button('发现频道').click()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    view.setWorkspace(OTHER)
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true)
    resolve(json([openRoom]))
    await click('发现频道')
    expect(fetch.mock.calls[1][0]).toBe(`/api/workspaces/${OTHER}/channels?limit=51`)
    expect(document.body.textContent).not.toContain(openRoom.name)
  })

  it('reads one extra public channel to signal that the displayed list is limited', async () => {
    const channels = Array.from({ length: 51 }, (_, index) => ({
      ...openRoom, id: `01J${String(index).padStart(23, '0')}`, name: `频道 ${index + 1}`,
    }))
    const fetch = requests(() => json(channels))
    mount()
    await click('发现频道')
    expect(fetch.mock.calls[0][0]).toBe(LIST)
    expect(document.querySelectorAll('[data-discovery-channel]')).toHaveLength(50)
    expect(document.body.textContent).toContain('仅显示前 50 个频道')
  })

  it('bounds search by characters, allowing an ordinary multibyte name', async () => {
    const fetch = requests(() => json([]))
    mount()
    await click('发现频道')
    const name = '频道'.repeat(64)
    enter('搜索公开频道', name)
    await click('搜索')
    expect(fetch.mock.calls[1][0]).toBe(`${LIST}&q=${encodeURIComponent(name)}`)
    enter('搜索公开频道', `${name}组`)
    await click('搜索')
    expect(document.body.textContent).toContain('最多 128 个字符')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('provides the full current channel ID only when it belongs to the current room list', async () => {
    requests(() => json([]))
    const view = mount()
    view.setCurrentRoom(privateRoom)
    await click('发现频道')
    const field = () => document.querySelector<HTMLInputElement>('[aria-label="当前频道 ID"]')
    expect(field()).toBeNull()
    view.setRooms([privateRoom])
    expect(field()?.value).toBe(privateRoom.id)
    expect(field()?.readOnly).toBe(true)
    view.setRooms([{ ...privateRoom, workspace_id: OTHER }])
    expect(field()).toBeNull()
  })
})
