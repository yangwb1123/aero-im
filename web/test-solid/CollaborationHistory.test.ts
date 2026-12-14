// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer'
import { createRoot } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COLLABORATION_PAGE_SIZE, createCollaborationHistory, readCollaborationHistory } from '../src/features/collaboration/history'
import type { Poll, Task } from '../src/features/collaboration/api'

const id = (index: number): string => `01J${String(index).padStart(23, '0')}`
const ROOM = id(1000)
const OTHER_ROOM = id(1001)
const ACTOR = id(2000)
const timestamp = (microseconds: number): string => `2026-11-23T01:02:03.${String(microseconds).padStart(6, '0')}Z`
const task = (index: number, time = 900 - index): Task => ({
  id: id(index), room_id: ROOM, creator_id: ACTOR, title: `Task ${index}`, status: 'open',
  created_at: timestamp(time), updated_at: timestamp(time),
})
const poll: Poll = {
  id: id(3000), room_id: ROOM, created_by: ACTOR, question: 'Poll', options: ['Yes', 'No'],
  multi: false, anonymous: true, closed_at: null, created_at: timestamp(950),
}
const key = (item: Task | Poll): string => `${item.created_at}|${item.id}`
const page = <T,>(items: T[], next: string | null = null) => ({ room_id: ROOM, items, next_cursor: next })
const head = { tasks: null, polls: null } as const
const fullTasks = Array.from({ length: COLLABORATION_PAGE_SIZE }, (_, index) => task(index))
const boundary = key(fullTasks.at(-1)!)

function mockPages(fn: (path: string, before: string | null) => unknown) {
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    const parsed = new URL(url, 'http://127.0.0.1')
    const value = fn(parsed.pathname, parsed.searchParams.get('before'))
    return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => null })
  vi.stubGlobal('Blob', NodeBlob)
})
afterEach(() => vi.unstubAllGlobals())

describe('room collaboration history', () => {
  it('uses exclusive whole-precision cursors and atomically replaces only the chosen list window', async () => {
    const beforePage = page(fullTasks, boundary)
    const nextPage = page([task(51)])
    const fetch = mockPages((path, cursor) => path.includes('/tasks/') ? cursor ? nextPage : beforePage : page([poll]))
    const { history, dispose } = createRoot((dispose) => ({ history: createCollaborationHistory(), dispose }))
    try {
      const signal = new AbortController().signal
      history.install(history.cursors(), await readCollaborationHistory(ROOM, history.cursors(), signal))
      expect(history.tasks()).toHaveLength(50)
      expect(history.atLatest('tasks')).toBe(true)
      expect(history.hasOlder('tasks')).toBe(true)
      const cursor = history.destination('tasks', 'older')!
      expect(cursor).toEqual({ tasks: boundary, polls: null })
      expect(history.cursors()).toEqual(head)

      history.install(cursor, await readCollaborationHistory(ROOM, cursor, signal))
      expect(history.tasks()).toEqual(nextPage.items)
      expect(history.polls()).toEqual([poll])
      expect(history.atLatest('tasks')).toBe(false)
      expect(history.atLatest('polls')).toBe(true)
      expect(history.destination('tasks', 'latest')).toEqual(head)
      expect(history.destination('tasks', 'older')).toBeUndefined()
      const taskQuery = new URL(fetch.mock.calls[2][0], 'http://127.0.0.1').searchParams
      expect(taskQuery.get('limit')).toBe('50')
      expect(taskQuery.get('before')).toBe(boundary)
      expect(new URL(fetch.mock.calls[3][0], 'http://127.0.0.1').searchParams.has('before')).toBe(false)
      expect(fetch.mock.calls.every(([, init]) => init.method === 'GET' && init.signal === signal)).toBe(true)

      history.reset()
      expect(history.tasks()).toEqual([])
      expect(history.polls()).toEqual([])
      expect(history.cursors()).toEqual(head)
    } finally { dispose() }
  })

  it('compares a timestamp tie by ID and rejects repeated boundary items', async () => {
    let data = page([task(2, 900), task(1, 900)])
    mockPages((path) => path.includes('/tasks/') ? data : page([]))
    const signal = new AbortController().signal
    expect((await readCollaborationHistory(ROOM, head, signal)).tasks.items.map((row) => row.id)).toEqual([id(2), id(1)])
    await expect(readCollaborationHistory(ROOM, { ...head, tasks: key(task(2, 900)) }, signal)).rejects.toThrow('顺序或游标无效')
    data = page([task(1, 900), task(2, 900)])
    await expect(readCollaborationHistory(ROOM, head, signal)).rejects.toThrow('顺序或游标无效')
  })

  it.each([
    { ...page([task(0)]), room_id: OTHER_ROOM },
    page([{ ...task(0), room_id: OTHER_ROOM }]),
    page([task(0), task(0, 899)]),
    page([task(0)], key(task(0))),
    page(fullTasks, key(task(60))),
    page([...fullTasks, task(51)]),
  ])('rejects malformed pages before yielding either section', async (tasks) => {
    mockPages((path) => path.includes('/tasks/') ? tasks : page([poll]))
    await expect(readCollaborationHistory(ROOM, head, new AbortController().signal)).rejects.toThrow('协作')
  })
})
