// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusLocatedMessage, revealLocatedMessage } from '../src/features/messaging/history_scroll'
let viewport: HTMLDivElement
const scroll = vi.fn()
beforeEach(() => {
  vi.useFakeTimers(); scroll.mockReset()
  viewport = document.createElement('div')
})
afterEach(() => { viewport.remove(); vi.useRealTimers() })
function row(): HTMLElement {
  const target = document.createElement('div'); target.dataset.messageId = 'server-id'
  target.scrollIntoView = scroll; viewport.append(target); return target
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

describe('explicit located-message focus', () => {
  it('focuses only the connected current row and keeps a keyboard landing point', () => {
    const target = row(); document.body.append(viewport)
    expect(focusLocatedMessage(() => viewport, 'server-id', () => true)).toBe(true)
    expect(target.tabIndex).toBe(-1)
    expect(document.activeElement).toBe(target)
    expect(scroll).toHaveBeenCalledOnce()
  })
  it('does not scroll or focus after cancellation or an inert row', () => {
    document.body.append(viewport)
    let calls = 0
    expect(focusLocatedMessage(() => viewport, 'server-id', () => { calls += 1; return calls < 2 })).toBe(false)
    const inert = document.createElement('div'); inert.setAttribute('inert', '')
    const target = document.createElement('div'); target.dataset.messageId = 'server-id'; target.scrollIntoView = scroll
    inert.append(target); viewport.append(inert)
    expect(focusLocatedMessage(() => viewport, 'server-id', () => true)).toBe(false)
    expect(scroll).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(target)
  })
  it('never focuses a stale located row after the user selected something else', () => {
    const target = row(); document.body.append(viewport)
    const elsewhere = document.createElement('button'); document.body.append(elsewhere)
    elsewhere.focus()
    expect(focusLocatedMessage(() => viewport, 'server-id', () => false)).toBe(false)
    expect(document.activeElement).toBe(elsewhere)
    expect(scroll).not.toHaveBeenCalled()
    target.remove(); elsewhere.remove()
  })
})
