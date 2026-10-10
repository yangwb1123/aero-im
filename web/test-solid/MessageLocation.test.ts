// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { revealLocatedMessage } from '../src/features/messaging/history_scroll'
let viewport: HTMLDivElement
const scroll = vi.fn()
beforeEach(() => {
  vi.useFakeTimers(); scroll.mockReset()
  viewport = document.createElement('div')
})
afterEach(() => { viewport.remove(); vi.useRealTimers() })
function row() {
  const target = document.createElement('div'); target.dataset.messageId = 'server-id'
  target.scrollIntoView = scroll; viewport.append(target)
}
describe('bounded fresh-room location', () => {
  it('waits for a connected fresh timeline instead of failing after one microtask', async () => {
    row()
    const pending = revealLocatedMessage(() => viewport, 'server-id', () => true)
    await vi.advanceTimersByTimeAsync(16)
    expect(scroll).not.toHaveBeenCalled()
    document.body.append(viewport)
    await vi.advanceTimersByTimeAsync(16)
    expect(await pending).toBe(true); expect(scroll).toHaveBeenCalledOnce()
  })
  it('cancels a late scroll after a room switch, close or disposal', async () => {
    let active = true
    const pending = revealLocatedMessage(() => viewport, 'server-id', () => active)
    row(); document.body.append(viewport); active = false
    await vi.advanceTimersByTimeAsync(16)
    expect(await pending).toBe(false); expect(scroll).not.toHaveBeenCalled()
  })
  it('bounds an unavailable DOM row and leaves no repeated polling', async () => {
    const pending = revealLocatedMessage(() => undefined, 'server-id', () => true)
    await vi.advanceTimersByTimeAsync(200)
    expect(await pending).toBe(false); expect(vi.getTimerCount()).toBe(0)
  })
})
