import { createSignal } from 'solid-js'
import { request } from '../../core/api/http'
import { isUlid } from '../../core/api/validation'
import type { Poll, Task } from './api'
import { validPoll, validTask } from './contracts'

export const COLLABORATION_PAGE_SIZE = 50
const RESPONSE_BYTES = 2 * 1024 * 1024

export type CollaborationList = 'tasks' | 'polls'
export type CollaborationCursors = { [kind in CollaborationList]: string | null }
const latest: Readonly<CollaborationCursors> = Object.freeze({ tasks: null, polls: null })

interface RoomPage<T> {
  room_id: string
  items: T[]
  next_cursor: string | null
}

interface CollaborationPages {
  tasks: RoomPage<Task>
  polls: RoomPage<Poll>
}

// Compare UTC RFC3339 dates including the fractional digits PostgreSQL returned.
// A JavaScript Date is only used to check the calendar date and time, never to
// compare or rewrite a cursor that may differ by just one microsecond.
function orderKey(date: string, id: string): string {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(date)
  if (!match || !isUlid(id) || id[0] > '7') throw new Error('协作列表游标无效')
  const base = Date.parse(`${match[1]}Z`)
  if (!Number.isFinite(base) || new Date(base).toISOString().slice(0, 19) !== match[1]) throw new Error('协作列表时间无效')
  return `${match[1]}.${(match[2] ?? '').padEnd(9, '0')}|${id}`
}

function cursorKey(cursor: string): string {
  const parts = cursor.split('|')
  if (parts.length !== 2) throw new Error('协作列表游标无效')
  return orderKey(parts[0], parts[1])
}

function checkedPage<T extends { id: string; room_id: string; created_at: string }>(
  value: unknown, room: string, before: string | null, validRow: (item: T, room: string) => boolean,
): RoomPage<T> {
  const page = value as RoomPage<T> | null
  if (!page || page.room_id !== room || !Array.isArray(page.items) || page.items.length > COLLABORATION_PAGE_SIZE) {
    throw new Error('协作分页无效或来自其他房间')
  }
  let previous = before === null ? undefined : cursorKey(before)
  const ids = new Set<string>()
  for (const item of page.items) {
    if (item?.room_id !== room) throw new Error('协作列表条目来自其他房间')
    if (!validRow(item, room) || ids.has(item.id)) throw new Error('协作列表含无效或重复的条目')
    const key = orderKey(item.created_at, item.id)
    if (previous !== undefined && key >= previous) throw new Error('协作列表顺序或游标无效')
    ids.add(item.id)
    previous = key
  }
  const last = page.items.at(-1)
  if (page.next_cursor !== null && (page.items.length !== COLLABORATION_PAGE_SIZE
    || !last || page.next_cursor !== `${last.created_at}|${last.id}`)) {
    throw new Error('协作列表续页游标无效')
  }
  return page
}

export async function readCollaborationHistory(
  room: string, cursors: Readonly<CollaborationCursors>, signal: AbortSignal,
): Promise<CollaborationPages> {
  const loadPage = (kind: CollaborationList): Promise<unknown> => {
    const query = new URLSearchParams({ limit: String(COLLABORATION_PAGE_SIZE) })
    const before = cursors[kind]
    if (before !== null) query.set('before', before)
    return request('GET', `/api/rooms/${encodeURIComponent(room)}/${kind}/page?${query}`, {
      signal, maxResponseBytes: RESPONSE_BYTES,
    })
  }
  const [tasks, polls] = await Promise.all([loadPage('tasks'), loadPage('polls')])
  return {
    tasks: checkedPage(tasks, room, cursors.tasks, validTask),
    polls: checkedPage(polls, room, cursors.polls, validPoll),
  }
}

/** One current page per section. The room controller installs successful reads
 * after checking its account, room and dialog generation. */
export function createCollaborationHistory() {
  const [view, setView] = createSignal<{ cursors: Readonly<CollaborationCursors>; pages: CollaborationPages }>()
  const cursors = (): Readonly<CollaborationCursors> => view()?.cursors ?? latest
  const hasOlder = (kind: CollaborationList): boolean => Boolean(view()?.pages[kind].next_cursor)
  const atLatest = (kind: CollaborationList): boolean => cursors()[kind] === null
  const destination = (kind: CollaborationList, direction: 'older' | 'latest'): Readonly<CollaborationCursors> | undefined => {
    const before = direction === 'older' ? view()?.pages[kind].next_cursor : null
    if (before === undefined || (direction === 'older' && before === null) || before === cursors()[kind]) return undefined
    return { ...cursors(), [kind]: before }
  }
  return {
    tasks: () => view()?.pages.tasks.items ?? [], polls: () => view()?.pages.polls.items ?? [],
    cursors, hasOlder, atLatest, destination,
    install: (cursors: Readonly<CollaborationCursors>, pages: CollaborationPages): void => { setView({ cursors, pages }) },
    reset: (): void => { setView(undefined) },
  }
}
