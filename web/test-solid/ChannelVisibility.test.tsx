// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChannelVisibilityPanel } from '../src/features/governance/ChannelVisibilityPanel'

const WORKSPACE = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const OTHER_ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
const PATH = `/api/rooms/${ROOM}/channel`
const disposals: Array<() => void> = []

function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const [room, setRoom] = createSignal(ROOM)
  const dispose = render(() => <ChannelVisibilityPanel workspace={WORKSPACE} room={room()} />, host)
  disposals.push(() => { dispose(); host.remove() })
  return { setRoom }
}

function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  if (!result) throw new Error(`Missing button ${label}`)
  return result
}

async function click(label: string): Promise<void> {
  button(label).click()
  await vi.waitFor(() => expect(document.body.textContent).not.toMatch(/正在(读取|保存并核对)频道设置/))
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const snapshot = (priv: boolean, room = ROOM) => ({ workspace_id: WORKSPACE, room_id: room, is_private: priv, is_archived: false })

function intercept(respond: (init: RequestInit, path: string) => Response | Promise<Response>) {
  const fetch = vi.fn((path: string, init: RequestInit) => Promise.resolve(respond(init, path)))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('Blob', NodeBlob)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('channel visibility controls', () => {
  it('requires explicit confirmation and reads the current state again after saving', async () => {
    let priv = true
    const fetch = intercept(({ method }) => {
      if (method === 'GET') return json(snapshot(priv))
      priv = false
      return json({ updated: true })
    })
    mount()
    await click('频道设置')
    expect(document.body.textContent).toContain('当前为私有频道')
    vi.mocked(window.confirm).mockReturnValueOnce(false)
    await click('设为公开')
    expect(fetch).toHaveBeenCalledOnce()
    await click('设为公开')
    expect(fetch.mock.calls.map(([path, init]) => [path, init.method, init.body])).toEqual([
      [PATH, 'GET', undefined], [PATH, 'PATCH', '{"is_private":false,"expected_is_private":true}'], [PATH, 'GET', undefined],
    ])
    expect(document.body.textContent).toContain('当前为公开频道')
  })

  it.each([409, 'lost'] as const)('reconciles %s by reading without a second write', async (failure) => {
    let priv = true
    const fetch = intercept(({ method }) => {
      if (method === 'GET') return json(snapshot(priv))
      priv = false
      return failure === 409 ? json({}, 409) : Promise.reject(new Error('lost response'))
    })
    mount()
    await click('频道设置')
    await click('设为公开')
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'PATCH', 'GET'])
    expect(document.body.textContent).toContain('当前为公开频道')
    expect(document.body.textContent).toContain(failure === 409 ? '请核对当前状态后重新确认' : '原操作结果未确认')
  })

  it('blocks edits on lost access and retires in-flight data on a room switch', async () => {
    let finish!: (response: Response) => void
    const deferred = new Promise<Response>((done) => { finish = done })
    const fetch = intercept((_, path) => path === PATH ? deferred : json({}, 403))
    const view = mount()
    button('频道设置').click()
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    view.setRoom(OTHER_ROOM)
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true)
    finish(json(snapshot(true)))
    await click('频道设置')
    expect(document.body.textContent).toContain('当前无法管理此频道')
    expect(document.body.textContent).not.toContain('设为公开')
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET'])
  })

  it('rechecks the topic after a committed response loss and does not repeat the patch', async () => {
    let topic: string | null = null
    const fetch = intercept(({ method }) => {
      if (method === 'GET') return json({ ...snapshot(true), topic })
      topic = 'New topic'
      return Promise.reject(new Error('lost response'))
    })
    mount()
    await click('频道设置')
    const field = document.querySelector<HTMLTextAreaElement>('#channel-topic-editor')!
    field.value = '  New topic  '
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await click('保存主题')
    expect(fetch.mock.calls.map(([, init]) => [init.method, init.body])).toEqual([
      ['GET', undefined], ['PATCH', '{"topic":"New topic","expected_topic":null}'], ['GET', undefined],
    ])
    expect(document.body.textContent).toContain('已核对，当前频道主题与提交的内容一致。')
    expect(field.value).toBe('New topic')
  })

  it('retains the draft after a conflict and uses the new baseline after explicit resubmit', async () => {
    let topic = 'Original topic'
    let conflict = true
    const fetch = intercept(({ method }) => {
      if (method === 'GET') return json({ ...snapshot(true), topic })
      if (conflict) { conflict = false; topic = 'Concurrent topic'; return json({}, 409) }
      topic = 'My draft'
      return json({ updated: true })
    })
    mount()
    await click('频道设置')
    const field = document.querySelector<HTMLTextAreaElement>('#channel-topic-editor')!
    field.value = 'My draft'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    await click('保存主题')
    expect(field.value).toBe('My draft')
    expect(document.body.textContent).toContain('当前主题：Concurrent topic')
    expect(fetch).toHaveBeenCalledTimes(3)
    await click('保存主题')
    expect(fetch.mock.calls[3][1].body).toBe('{"topic":"My draft","expected_topic":"Concurrent topic"}')
    expect(document.body.textContent).toContain('频道主题已保存。')
  })
})
