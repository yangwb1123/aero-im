// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { PollBallot } from '../src/features/collaboration/PollBallot'
import type { PollDetail } from '../src/features/collaboration/api'
const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV'
const initial = (multi: boolean): PollDetail => ({
  poll: { id, room_id: id, created_by: id, question: 'Choose', options: ['A', 'B'], multi, anonymous: true, closed_at: null, created_at: '2026-07-14T00:00:00Z' },
  counts: [1, 0], total: 1, voted: true, anonymous: true, my_option_idxs: [0],
})
const cleanups: Array<() => void> = []
function mount(multi: boolean) {
  const [detail, setDetail] = createSignal(initial(multi))
  const vote = vi.fn(); const close = vi.fn()
  const el = document.createElement('div'); document.body.append(el)
  const dispose = render(() => <PollBallot detail={detail()} participantId={id} disabled={false} onVote={vote} onClose={close} />, el)
  cleanups.push(() => { dispose(); el.remove() })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  return { setDetail, vote }
}
function submit() { [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === '提交投票')!.click() }
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks() })
it('preserves incremental multi-choice semantics and marks own choices without disclosing other voters', () => {
  const view = mount(true)
  const inputs = document.querySelectorAll<HTMLInputElement>('input')
  expect(inputs[0].checked).toBe(true); expect(inputs[0].disabled).toBe(true)
  inputs[1].click()
  // An unrelated tally refresh must preserve this unsent choice.
  view.setDetail({ ...initial(true), counts: [2, 0], total: 2 })
  expect(inputs[1].checked).toBe(true)
  submit()
  expect(view.vote).toHaveBeenCalledWith(id, [1])
  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('追加'))
  expect(document.body.textContent).toContain('不能撤销')
  view.setDetail({ ...initial(true), counts: [2, 1], total: 3, my_option_idxs: [0, 1] })
  expect(inputs[1].checked).toBe(true); expect(inputs[1].disabled).toBe(true)
})
it('single-choice keeps its original selection editable and submits only the replacement index', () => {
  const view = mount(false)
  const inputs = document.querySelectorAll<HTMLInputElement>('input')
  expect(inputs[0].checked).toBe(true); expect(inputs[0].disabled).toBe(false)
  inputs[1].click(); submit()
  expect(view.vote).toHaveBeenCalledWith(id, [1])
  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('替换'))
})
