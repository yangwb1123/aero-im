// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmedTitles, editPatch, previewTitles, toLocalInput, validPreview, validTally } from '../src/features/collaboration/contracts'
import { clearWriteIntent, loadWriteIntent, stageWriteIntent } from '../src/features/collaboration/write_intent'
import { createMemoryStorage } from '../test-support/memory_storage'
const previousStorage = Object.getOwnPropertyDescriptor(window, 'localStorage')
const localStorage = createMemoryStorage()
const actor = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const other = '01ARZ3NDEKTSV4RRFFQ69G5FAW'
const room = '01ARZ3NDEKTSV4RRFFQ69G5FAX'
beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { configurable: true, value: localStorage })
  localStorage.clear()
})
afterEach(() => {
  vi.restoreAllMocks()
  if (previousStorage) Object.defineProperty(window, 'localStorage', previousStorage)
  else Reflect.deleteProperty(window, 'localStorage')
})
describe('confirmed collaboration contracts', () => {
  it('only parses bounded bullet-shaped titles, not prose or the empty sentinel', () => {
    expect(previewTitles('Heading\n- [x] first\n1) second\n• third\n- No action items found.')).toEqual({ titles: ['first', 'second', 'third'], truncated: false })
    expect(previewTitles(Array.from({ length: 21 }, (_, i) => `- task ${i}`).join('\n')).truncated).toBe(true)
    expect(() => confirmedTitles('字'.repeat(171))).toThrow('512')
    expect(() => confirmedTitles(' \n ')).toThrow('1–20')
  })
  it('rejects arbitrary navigation citations and impossible tallies', () => {
    expect(validPreview({ action_items: 'text', citations: ['https://evil.test'] })).toBe(false)
    const detail = { poll: { id: actor, room_id: room, created_by: actor, question: 'choose', options: ['a', 'b'], multi: false, anonymous: false,
      closed_at: null, created_at: '2026-07-14T00:00:00Z' }, counts: [1, 2], total: 3, voted: true, anonymous: false, my_option_idxs: [0] }
    expect(validTally(detail, room, actor)).toBe(true)
    expect(validTally({ ...detail, total: 2 }, room, actor)).toBe(false)
    expect(validTally({ ...detail, counts: [-1, 4] }, room, actor)).toBe(false)
    expect(validTally(detail, other, actor)).toBe(false)
  })
  it('scopes durable intent by account and room and does not silently replace an uncertain operation', () => {
    const intent = stageWriteIntent(actor, room, { kind: 'task', body: { title: 'original' } })
    expect(loadWriteIntent(actor, room)).toEqual(intent)
    expect(loadWriteIntent(other, room)).toBeNull()
    expect(loadWriteIntent(actor, other)).toBeNull()
    expect(() => stageWriteIntent(actor, room, { kind: 'task', body: { title: 'different' } })).toThrow('原操作')
    clearWriteIntent(actor, room, 'different-key')
    expect(loadWriteIntent(actor, room)).toEqual(intent)
    clearWriteIntent(actor, room, intent.id)
    expect(loadWriteIntent(actor, room)).toBeNull()
  })
  it('fails closed for damaged or wrong-account records and enforces ballot bounds', () => {
    const intent = stageWriteIntent(actor, room, { kind: 'task', body: { title: 'original' } })
    const key = localStorage.key(0)!
    localStorage.setItem(key, JSON.stringify({ ...intent, participantId: other }))
    expect(() => loadWriteIntent(actor, room)).toThrow('不可用')
    clearWriteIntent(actor, room)
    expect(() => stageWriteIntent(actor, room, { kind: 'vote', pollId: actor, options: [0, 0] })).toThrow('输入无效')
    expect(() => stageWriteIntent(actor, room, { kind: 'vote', pollId: actor, options: [10] })).toThrow('输入无效')
    expect(localStorage.length).toBe(0)
  })
  it('keeps an edit intent local, scoped and free of server idempotency keys', () => {
    const intent = stageWriteIntent(actor, room, { kind: 'edit', taskId: actor, title: 'edited title', due_at: '2026-08-01T10:30:00.000Z' })
    expect(loadWriteIntent(actor, room)).toEqual(intent)
    expect(loadWriteIntent(other, room)).toBeNull()
    expect(localStorage.getItem(localStorage.key(0)!)!).not.toContain('client_create_id')
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!)).toMatchObject({ kind: 'edit', taskId: actor, title: 'edited title' })
    clearWriteIntent(actor, room, intent.id)
    expect(loadWriteIntent(actor, room)).toBeNull()
    const dueOnly = stageWriteIntent(actor, room, { kind: 'edit', taskId: actor, due_at: '2026-08-01T10:30:00.000Z' })
    expect(loadWriteIntent(actor, room)).toEqual(dueOnly)
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!).title).toBeUndefined()
    clearWriteIntent(actor, room, dueOnly.id)
    expect(loadWriteIntent(actor, room)).toBeNull()
  })
  it('rejects malformed edit intents before any request', () => {
    expect(() => stageWriteIntent(actor, room, { kind: 'edit', taskId: 'not-an-id', title: 'x' })).toThrow('输入无效')
    expect(() => stageWriteIntent(actor, room, { kind: 'edit', taskId: actor, title: '   ' })).toThrow('输入无效')
    expect(() => stageWriteIntent(actor, room, { kind: 'edit', taskId: actor })).toThrow('输入无效')
    expect(() => stageWriteIntent(actor, room, { kind: 'edit', taskId: actor, title: '字'.repeat(171) })).toThrow('输入无效')
    expect(() => stageWriteIntent(actor, room, { kind: 'edit', taskId: actor, title: 'ok', due_at: 'not-a-date' })).toThrow('输入无效')
    expect(localStorage.length).toBe(0)
  })
  it('whitelists edit patches, preserves untouched precision and sends explicit clears', () => {
    const micros = '2026-07-14T01:00:00.123456Z'
    expect(toLocalInput(undefined)).toBe('')
    expect(Number.isFinite(Date.parse(toLocalInput(micros)))).toBe(true)
    expect(editPatch({ title: 'old title', due_at: micros }, '  new title  ', toLocalInput(micros))).toEqual({ title: 'new title' })
    expect(editPatch({ title: 'old title', due_at: micros }, 'old title', toLocalInput(micros))).toEqual({})
    expect(editPatch({ title: 'old title' }, 'old title', '')).toEqual({})
    const duePatch = editPatch({ title: 'old title' }, 'old title', '2026-08-01T10:30')
    expect(duePatch).toEqual({ due_at: new Date('2026-08-01T10:30').toISOString() })
    expect(editPatch({ title: 'old title', due_at: micros }, 'old title', '')).toEqual({ clear_due_at: true })
    expect(editPatch({ title: 'old title', assignee_id: actor }, 'old title', '', '')).toEqual({ clear_assignee: true })
    expect(editPatch({ title: 'old title', assignee_id: actor }, 'old title', '', other)).toEqual({ assignee_id: other })
    expect(() => editPatch({ title: 'old title' }, 'old title', 'not-a-date')).toThrow('截止时间无效')
    expect(() => editPatch({ title: 'old title' }, '   ', '')).toThrow('512')
    expect(editPatch({ title: 'old title' }, 'a'.repeat(512), '')).toEqual({ title: 'a'.repeat(512) })
    expect(() => editPatch({ title: 'old title' }, '字'.repeat(171), '')).toThrow('512')
  })
})
