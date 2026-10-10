// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { App } from '../src/App'
import { ApiError, type SessionResponse } from '../src/api'

const mockApi = vi.hoisted(() => ({
  me: vi.fn(),
  authConfig: vi.fn(),
  login: vi.fn(),
  register: vi.fn(),
  logout: vi.fn(),
}))

const mockSession = vi.hoisted(() => ({
  token: 'access-v1' as string | null,
  refresh: 'refresh-v1' as string | null,
  participantId: 'participant-1' as string | null,
  set: vi.fn(),
  clear: vi.fn(),
}))

// The real helper closes over the real module's `api`/`sessionStorage`, so it is
// stubbed here; the single-flight, validation and persist-before-retry contract
// itself is covered against the production module in `web/solid_api.test.js`.
const mockRotate = vi.hoisted(() => vi.fn())

vi.mock('../src/ChatShell', () => ({
  ChatShell: (props: { participant: { id: string } }) => <div data-testid="chat-shell" data-participant-id={props.participant.id} />,
}))

vi.mock('../src/api', async () => {
  const actual = await vi.importActual<typeof import('../src/api')>('../src/api')
  return {
    ...actual,
    api: mockApi,
    sessionStorage: {
      get token() { return mockSession.token },
      get refresh() { return mockSession.refresh },
      get participantId() { return mockSession.participantId },
      set: mockSession.set,
      clear: mockSession.clear,
    },
    rotateSessionInPlace: mockRotate,
  }
})

const participant = { id: 'participant-1', display_name: 'Ari', email: 'ari@example.test' }
const rotated: SessionResponse = {
  access_token: 'access-v2',
  refresh_token: 'refresh-v2',
  participant,
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    await flushPromises()
    if (check()) return
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function mountApp(): { container: HTMLElement; unmount: () => void } {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const dispose = render(() => <App />, container)
  return { container, unmount: () => { dispose(); container.remove() } }
}

function click(container: HTMLElement, testId: string): void {
  const button = container.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)
  if (!button) throw new Error(`Missing button: ${testId}`)
  button.click()
}

function expectLoginSurface(container: HTMLElement): void {
  expect(container.querySelector('form.auth-form')).not.toBeNull()
  expect(container.querySelector('input[type="email"]')).not.toBeNull()
  expect(container.querySelector('input[type="password"]')).not.toBeNull()
  expect(container.textContent).toContain('登录')
  expect(container.querySelector('[data-testid="chat-shell"]')).toBeNull()
}

describe('Solid boot session recovery', () => {
  let mounted: ReturnType<typeof mountApp> | undefined
  let order: string[]

  beforeEach(() => {
    vi.clearAllMocks()
    order = []
    mockSession.token = 'access-v1'
    mockSession.refresh = 'refresh-v1'
    mockSession.participantId = 'participant-1'
    mockApi.authConfig.mockResolvedValue({ login_page: 'local', snaplink: null })
    mockApi.me.mockImplementation(async () => {
      order.push(`me:${mockApi.me.mock.calls.length}`)
      return participant
    })
    // Stand in for the real helper: persist the rotated triple, then resolve.
    mockRotate.mockImplementation(async () => {
      order.push('rotate')
      mockSession.set(rotated)
      return rotated
    })
  })

  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
  })

  it('heals an expired access token by rotating once, persisting, then retrying', async () => {
    mockApi.me.mockImplementation(async () => {
      order.push(`me:${mockApi.me.mock.calls.length}`)
      if (mockApi.me.mock.calls.length === 1) {
        throw new ApiError(401, { code: 'unauthorized' }, 'invalid, expired, or revoked token')
      }
      return participant
    })
    mounted = mountApp()

    await waitFor(
      () => mounted!.container.querySelector('[data-testid="chat-shell"]') !== null,
      'the chat shell after rotation',
    )
    expect(order).toEqual(['me:1', 'rotate', 'me:2'])
    expect(mockRotate).toHaveBeenCalledTimes(1)
    expect(mockSession.set).toHaveBeenCalledTimes(1)
    expect(mockSession.set).toHaveBeenCalledWith(rotated)
    expect(mockSession.clear).not.toHaveBeenCalled()
    expect(mounted.container.querySelector('form.auth-form')).toBeNull()
  })

  it('keeps the session and offers a retry when boot fails for a non-401 reason', async () => {
    mockApi.me.mockRejectedValue(
      new ApiError(0, null, '网络错误：fetch failed'),
    )
    mounted = mountApp()

    await waitFor(
      () => mounted!.container.querySelector('[data-testid="boot-retry"]') !== null,
      'the boot retry affordance',
    )
    expect(mounted.container.textContent).toContain('网络错误：fetch failed')
    expect(mockSession.clear).not.toHaveBeenCalled()
    expect(mockRotate).not.toHaveBeenCalled()
    expect(mounted.container.querySelector('[data-testid="chat-shell"]')).toBeNull()

    mockApi.me.mockResolvedValue(participant)
    click(mounted.container, 'boot-retry')
    await waitFor(
      () => mounted!.container.querySelector('[data-testid="chat-shell"]') !== null,
      'the chat shell after the manual retry',
    )
    expect(mockSession.clear).not.toHaveBeenCalled()
    expect(mockRotate).not.toHaveBeenCalled()
  })

  it('clears the session and renders login when the refresh also fails', async () => {
    mockApi.me.mockRejectedValue(
      new ApiError(401, { code: 'unauthorized' }, 'invalid, expired, or revoked token'),
    )
    mockRotate.mockRejectedValue(new Error('refresh token revoked'))
    mounted = mountApp()

    await waitFor(() => mounted!.container.querySelector('form.auth-form') !== null, 'the login form')
    expect(mockSession.clear).toHaveBeenCalledTimes(1)
    expect(mockSession.set).not.toHaveBeenCalled()
    expectLoginSurface(mounted.container)
  })

  it('never attempts a rotation when no refresh token is stored', async () => {
    mockSession.refresh = null
    mockApi.me.mockRejectedValue(
      new ApiError(401, { code: 'unauthorized' }, 'invalid, expired, or revoked token'),
    )
    mounted = mountApp()

    await waitFor(() => mounted!.container.querySelector('form.auth-form') !== null, 'the login form')
    expect(mockRotate).not.toHaveBeenCalled()
    expect(mockSession.clear).toHaveBeenCalledTimes(1)
    expectLoginSurface(mounted.container)
  })

  it('clears a 401 from the identity retry after a successful rotation', async () => {
    mockApi.me.mockRejectedValue(
      new ApiError(401, { code: 'unauthorized' }, 'invalid, expired, or revoked token'),
    )
    mounted = mountApp()

    await waitFor(() => mounted!.container.querySelector('form.auth-form') !== null, 'the login form')
    expect(mockApi.me).toHaveBeenCalledTimes(2)
    expect(mockRotate).toHaveBeenCalledTimes(1)
    expect(mockSession.set).toHaveBeenCalledWith(rotated)
    expect(mockSession.clear).toHaveBeenCalledTimes(1)
    expectLoginSurface(mounted.container)
  })

  it('keeps a session whose account is gone and offers an explicit way out', async () => {
    mockApi.me.mockRejectedValue(
      new ApiError(404, { code: 'not_found' }, 'not found'),
    )
    mounted = mountApp()

    await waitFor(
      () => mounted!.container.querySelector('[data-testid="boot-discard"]') !== null,
      'the boot discard affordance',
    )
    expect(mockSession.clear).not.toHaveBeenCalled()
    expect(mounted.container.querySelector('form.auth-form')).toBeNull()

    click(mounted.container, 'boot-discard')
    await waitFor(() => mounted!.container.querySelector('form.auth-form') !== null, 'the login form')
    expect(mockSession.clear).toHaveBeenCalledTimes(1)
    expectLoginSurface(mounted.container)
  })

  it('renders the boot spinner first, then the chat shell', async () => {
    let releaseMe!: (value: typeof participant) => void
    mockApi.me.mockReturnValue(new Promise((resolve) => { releaseMe = resolve }))
    mounted = mountApp()
    expect(mounted.container.textContent).toContain('正在恢复会话…')
    expect(mounted.container.querySelector('[data-testid="chat-shell"]')).toBeNull()

    releaseMe(participant)
    await waitFor(
      () => mounted!.container.querySelector('[data-testid="chat-shell"]') !== null,
      'the chat shell',
    )
    expect(mockSession.clear).not.toHaveBeenCalled()
  })

  it('probes the login surface only when no session is stored', async () => {
    mockSession.token = null
    mockApi.me.mockRejectedValue(new Error('must not be called'))
    mounted = mountApp()

    await waitFor(() => mounted!.container.querySelector('form.auth-form') !== null, 'the login form')
    expect(mockApi.me).not.toHaveBeenCalled()
    expect(mockApi.authConfig).toHaveBeenCalledTimes(1)
    expectLoginSurface(mounted.container)
  })

  it('unmounts the previous account before restoring a storage-triggered account switch', async () => {
    mounted = mountApp()
    await waitFor(() => mounted!.container.querySelector('[data-testid="chat-shell"]') !== null, 'first account')
    let finish!: (value: typeof participant) => void
    mockApi.me.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mockSession.participantId = 'participant-2'
    mockSession.token = 'access-other'
    window.dispatchEvent(new StorageEvent('storage', { key: 'aero_pid', newValue: 'participant-2' }))
    expect(mounted.container.querySelector('[data-testid="chat-shell"]')).toBeNull()
    finish({ ...participant, id: 'participant-2' })
    await flushPromises()
    expect(mounted.container.querySelector('[data-testid="chat-shell"]')?.getAttribute('data-participant-id')).toBe('participant-2')
  })

  it('does not let a late boot result resurrect the old account after a storage switch', async () => {
    let oldResult!: (value: typeof participant) => void
    mockApi.me.mockReturnValueOnce(new Promise((resolve) => { oldResult = resolve }))
      .mockResolvedValueOnce({ ...participant, id: 'participant-2' })
    mounted = mountApp()
    mockSession.participantId = 'participant-2'
    mockSession.token = 'access-other'
    window.dispatchEvent(new StorageEvent('storage', { key: 'aero_pid', newValue: 'participant-2' }))
    await flushPromises()
    oldResult(participant)
    await flushPromises()
    expect(mounted.container.querySelector('[data-testid="chat-shell"]')?.getAttribute('data-participant-id')).toBe('participant-2')
    expect(mockSession.clear).not.toHaveBeenCalled()
  })

  it('clears the chat surface immediately after another tab logs out', async () => {
    mounted = mountApp()
    await flushPromises()
    mockSession.token = null
    mockSession.participantId = null
    window.dispatchEvent(new StorageEvent('storage', { key: 'aero_token', newValue: null }))
    await flushPromises()
    expectLoginSurface(mounted.container)
  })
})
