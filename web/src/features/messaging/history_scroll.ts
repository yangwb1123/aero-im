import type { Accessor } from 'solid-js'

function timelineScroller(element: HTMLElement): HTMLElement {
  // The timeline usually scrolls itself. Some layouts let the document own the
  // scrollbar instead; never write to a non-scrolling element in that case.
  if (element.scrollHeight > element.clientHeight + 1) return element
  const root = element.ownerDocument.scrollingElement as HTMLElement | null
  return root && root !== element && root.scrollHeight > root.clientHeight + 1 ? root : element
}

function rows(viewport: HTMLElement): HTMLElement[] {
  return [...viewport.querySelectorAll<HTMLElement>('[data-message-id]')]
}

/** Restore the same visible message after prepending, without moving a new room. */
export function preserveHistoryAnchor(element: HTMLElement | undefined, roomId: string, currentRoomId: Accessor<string>): () => void {
  if (!element) return () => {}
  const scroller = timelineScroller(element)
  const viewportTop = (): number => {
    const top = element.getBoundingClientRect().top
    return scroller === element ? top : Math.max(0, top)
  }
  const startTop = viewportTop()
  const anchor = rows(element).find((row) => row.getBoundingClientRect().bottom >= startTop)
  const id = anchor?.dataset.messageId
  const offset = anchor ? anchor.getBoundingClientRect().top - startTop : 0
  const oldHeight = element.scrollHeight
  const oldScroll = scroller.scrollTop
  return () => queueMicrotask(() => {
    if (!element.isConnected || roomId !== currentRoomId()) return
    const same = rows(element).find((row) => row.dataset.messageId === id)
    scroller.scrollTop = same
      ? scroller.scrollTop + same.getBoundingClientRect().top - viewportTop() - offset
      : oldScroll + element.scrollHeight - oldHeight
  })
}

function locatedRow(viewport: HTMLElement | undefined, id: string): HTMLElement | undefined {
  if (!viewport?.isConnected) return undefined
  return rows(viewport).find((element) => element.dataset.messageId === id
    && element.isConnected && !element.closest('[inert]'))
}

/** A fresh tenant/room can render its timeline after the authoritative read resolves. Wait for a
 * bounded number of ticks for the connected row, checking cancellation each time. */
export async function revealLocatedMessage(scroll: () => HTMLElement | undefined, id: string, active: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (!active()) return false
    const viewport = scroll()
    const target = locatedRow(viewport, id)
    if (!active()) return false
    if (target) { target.scrollIntoView({ block: 'center', behavior: 'auto' }); return active() }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 16))
  }
  return false
}

/** Explicit user activation only: scroll and focus the still-current located row. It never
 * runs on a timer, so a later operation, owner change or cancellation cannot be overridden. */
export function focusLocatedMessage(scroll: () => HTMLElement | undefined, id: string, active: () => boolean): boolean {
  if (!active()) return false
  const target = locatedRow(scroll(), id)
  if (!target || !active()) return false
  target.tabIndex = -1
  target.scrollIntoView({ block: 'center', behavior: 'auto' })
  if (!active()) return false
  target.focus({ preventScroll: true })
  return active() && target.ownerDocument.activeElement === target
}
