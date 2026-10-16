import { createEffect, createMemo, createSignal, createUniqueId, onCleanup, onMount, untrack } from 'solid-js'
import { useBodyScrollLock, useFocusTrap } from '@iris-ui-kit/solid'

const COMPACT_QUERY = '(max-width: 620px)'

/** Persistent navigation: closing its surface must not dispose permission checks. */
export function createNavigationDrawer() {
  const [compact, setCompact] = createSignal(false)
  const [opened, setOpened] = createSignal(false)
  const [layered, setLayered] = createSignal(false)
  const [container, setContainer] = createSignal<HTMLElement>()
  const [trigger, setTrigger] = createSignal<HTMLElement>()
  const active = createMemo(() => compact() && opened())
  const trapping = createMemo(() => active() && !layered())
  const contentId = `aero-navigation-${createUniqueId()}`
  const titleId = `${contentId}-title`
  const skipRestore = document.createElement('span')
  let hasOpened = false
  let disposed = false
  let focusFrame: number | undefined

  const scheduleFocus = (target: () => HTMLElement | undefined, valid: () => boolean): void => {
    if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame)
    focusFrame = window.requestAnimationFrame(() => {
      focusFrame = undefined
      const element = target()
      if (!disposed && valid() && element?.isConnected && !element.closest('[hidden], [inert]')) element.focus()
    })
  }
  useBodyScrollLock(active)
  useFocusTrap({
    container, active: trapping, initialFocus: false,
    // Do not track refs/breakpoints here or restore focus on initial closed mount.
    // A child Iris modal suspends this trap; its own focus/scroll lock wins.
    returnFocusTo: () => untrack(() => active() ? skipRestore : hasOpened ? compact() ? trigger()
      : container()?.querySelector<HTMLElement>('[aria-current="page"]') ?? container() : undefined),
  })

  createEffect(() => {
    if (!active()) { setLayered(false); return }
    const update = (): void => { setLayered(!!document.querySelector('[data-iris-dialog-backdrop]')) }
    update()
    // Iris portals add/remove body children. Never observe message subtree churn.
    const observer = new MutationObserver(update)
    observer.observe(document.body, { childList: true })
    onCleanup(() => observer.disconnect())
  })
  createEffect(() => {
    if (!trapping()) return
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
      event.preventDefault()
      setOpened(false)
    }
    document.addEventListener('keydown', escape)
    onCleanup(() => document.removeEventListener('keydown', escape))
  })
  onMount(() => {
    const media = window.matchMedia?.(COMPACT_QUERY)
    const resize = (): void => {
      const focusedInside = container()?.contains(document.activeElement) ?? false
      const next = media?.matches ?? window.innerWidth <= 620
      setCompact(next)
      setOpened(false)
      if (next && focusedInside && !document.querySelector('[data-iris-dialog-backdrop]')) {
        scheduleFocus(trigger, () => compact() && !active())
      }
    }
    resize()
    if (media?.addEventListener) media.addEventListener('change', resize)
    else if (media) media.addListener(resize)
    else window.addEventListener('resize', resize)
    onCleanup(() => {
      if (media?.removeEventListener) media.removeEventListener('change', resize)
      else if (media) media.removeListener(resize)
      else window.removeEventListener('resize', resize)
    })
  })
  onCleanup(() => {
    disposed = true
    if (focusFrame !== undefined) window.cancelAnimationFrame(focusFrame)
  })

  return {
    compact, active, layered, contentId, titleId, setContainer, setTrigger,
    open: (): void => {
      if (disposed || !compact() || document.querySelector('[data-iris-dialog-backdrop]')) return
      hasOpened = true
      setOpened(true)
      scheduleFocus(() => container()?.querySelector<HTMLElement>('[data-navigation-close]') ?? container(), trapping)
    },
    close: (): void => {
      if (disposed) return
      const suspended = active() && layered()
      setOpened(false)
      if (suspended) scheduleFocus(trigger, () => compact() && !active() && !document.querySelector('[data-iris-dialog-backdrop]'))
    },
  }
}

export type NavigationDrawer = ReturnType<typeof createNavigationDrawer>
