import { afterEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { createSignal } from 'solid-js'
import { ConversationWelcome } from '../src/features/messaging/ConversationWelcome'
import { DeliveryCacheBanner } from '../src/features/messaging/DeliveryCacheBanner'

let dispose: (() => void) | undefined
afterEach(() => { dispose?.(); document.body.replaceChildren(); vi.restoreAllMocks() })

describe('product welcome and recovery guidance', () => {
  it('distinguishes loading, failure, empty workspace and available conversations', () => {
    const warning = vi.spyOn(console, 'warn')
    const host = document.createElement('div'); document.body.append(host)
    const [loading, setLoading] = createSignal(true)
    const [failed, setFailed] = createSignal(false)
    const [hasWorkspace, setWorkspace] = createSignal(false)
    const [count, setCount] = createSignal(0)
    const browse = vi.fn(); const retry = vi.fn()
    dispose = render(() => <ConversationWelcome loading={loading()} failed={failed()} hasWorkspace={hasWorkspace()}
      roomCount={count()} onBrowse={browse} onRetry={retry} />, host)
    expect(host.querySelector('[aria-busy]')?.getAttribute('aria-busy')).toBe('true')
    expect(host.querySelector('button')).toBeNull()
    setLoading(false); setFailed(true)
    expect(host.textContent).toContain('暂时无法加载会话')
    expect(host.querySelector('.welcome-steps')).toBeNull()
    host.querySelector('button')?.click(); expect(retry).toHaveBeenCalledOnce()
    expect(browse).not.toHaveBeenCalled()
    setFailed(false)
    expect(host.textContent).toContain('邀请链接')
    host.querySelector('button')?.click(); expect(browse).toHaveBeenCalledOnce()
    setWorkspace(true)
    expect(host.textContent).toContain('查找同事开始私聊')
    setCount(2)
    expect(host.textContent).toContain('选择一个会话')
    expect(warning).not.toHaveBeenCalled()
  })

  it('keeps healthy cache diagnostics quiet, and exposes actionable failure states', () => {
    const host = document.createElement('div'); document.body.append(host)
    const [state, setState] = createSignal('ready')
    const retry = vi.fn(); const initialize = vi.fn()
    dispose = render(() => <DeliveryCacheBanner state={state()} onRetryStorage={retry} onInitialize={initialize} />, host)
    expect(host.querySelector<HTMLElement>('.delivery-cache-banner')?.hidden).toBe(true)
    setState('storage_blocked')
    expect(host.querySelector<HTMLElement>('.delivery-cache-banner')?.hidden).toBe(false)
    host.querySelector('button')?.click(); expect(retry).toHaveBeenCalledOnce()
    expect(initialize).not.toHaveBeenCalled()
    setState('lost')
    expect(host.textContent).toContain('最近 50 条')
    host.querySelector('button')?.click(); expect(initialize).toHaveBeenCalledOnce()
    setState('blocked')
    expect(host.textContent).toContain('协商失败')
    expect(host.querySelector('button')).toBeNull()
  })
})
