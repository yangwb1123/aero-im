import type { Accessor } from 'solid-js'

/** Restore the same visible message after prepending, without moving a new room. */
export function preserveHistoryAnchor(element: HTMLElement | undefined, roomId: string, currentRoomId: Accessor<string>): () => void {
  if (!element) return () => {}
  const viewportTop = element.getBoundingClientRect().top
  const anchor = [...element.querySelectorAll<HTMLElement>('[data-message-id]')]
    .find((row) => row.getBoundingClientRect().bottom >= viewportTop)
  const id = anchor?.dataset.messageId
  const offset = anchor ? anchor.getBoundingClientRect().top - viewportTop : 0
  const oldHeight = element.scrollHeight
  const oldScroll = element.scrollTop
  return () => queueMicrotask(() => {
    if (!element.isConnected || roomId !== currentRoomId()) return
    const same = [...element.querySelectorAll<HTMLElement>('[data-message-id]')]
      .find((row) => row.dataset.messageId === id)
    element.scrollTop = same ? element.scrollTop + same.getBoundingClientRect().top - element.getBoundingClientRect().top - offset
      : oldScroll + element.scrollHeight - oldHeight
  })
}

/** A fresh tenant/room can render its timeline after the GET resolves. Wait a
 * bounded number of ticks for the connected row, checking cancellation each time. */
export async function revealLocatedMessage(scroll: () => HTMLElement | undefined, id: string, active: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (!active()) return false
    const viewport = scroll()
    const target = viewport?.isConnected ? [...viewport.querySelectorAll<HTMLElement>('[data-message-id]')]
      .find((element) => element.dataset.messageId === id && element.isConnected) : undefined
    if (target) { target.scrollIntoView({ block: 'center', behavior: 'auto' }); return true }
    await new Promise<void>((resolve) => window.setTimeout(resolve, 16))
  }
  return false
}
