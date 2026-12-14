import { createSignal, ErrorBoundary, lazy, onCleanup, onMount, Show, Suspense, type JSX } from 'solid-js'
import {
  IrisAlert,
  IrisAvatar,
  IrisBadge,
  IrisButton,
  IrisCard,
  IrisFormField,
  IrisIcon,
  IrisInput,
  IrisProvider,
  IrisSpinner,
  IrisTextarea,
  SkinProvider,
  createSkinEngine,
  darkSkin,
  lightSkin,
  localStorageSkinStorage,
} from '@iris-ui-kit/solid'
import {
  api,
  ApiError,
  rotateSessionInPlace,
  sessionStorage,
  type Participant,
  type SessionResponse,
} from './api'
import './style.css'

const ChatShell = lazy(() => import('./ChatShell').then(({ ChatShell }) => ({ default: ChatShell })))

const skinEngine = createSkinEngine({
  skins: [lightSkin, darkSkin],
  default: 'dark',
  storage: localStorageSkinStorage('aero-im-solid-skin'),
})

type AuthMode = 'login' | 'register'

/**
 * Snaplink entry point. The OIDC handshake is entirely server-side: the browser
 * navigates to `/api/auth/oidc/start`, the server redirects to Snaplink, and
 * `/callback` hands the session back through `oidc_callback.js`. There is no
 * token in the URL at any point.
 */
function SnaplinkAuthScreen(props: { onLocal: () => void }): JSX.Element {
  return (
    <main class="auth-page">
      <div class="auth-card">
        <IrisCard padding="lg">
          <div class="brand-lockup">
            <div class="brand-mark">A</div>
            <div>
              <h1>Aero IM</h1>
              <p>团队沟通与 AI 协作</p>
            </div>
          </div>

          <p style={{ 'margin-block': '1.25rem', color: 'var(--iris-text-muted)' }}>
            使用平台统一身份登录。
          </p>

          <IrisButton
            type="button"
            variant="solid"
            style={{ width: '100%' }}
            onClick={() => { window.location.assign('/api/auth/oidc/start') }}
          >
            使用 Snaplink 登录
          </IrisButton>

          <button
            type="button"
            class="auth-tabs"
            style={{ 'margin-block-start': '1rem', background: 'none', border: 'none' }}
            onClick={props.onLocal}
          >
            使用 Aero IM 账号登录
          </button>
        </IrisCard>
      </div>
    </main>
  )
}

function AuthScreen(props: { onSuccess: (session: SessionResponse) => void; onSnaplink: () => void }): JSX.Element {
  const [mode, setMode] = createSignal<AuthMode>('login')
  const [email, setEmail] = createSignal('')
  const [displayName, setDisplayName] = createSignal('')
  const [password, setPassword] = createSignal('')
  const [secondFactor, setSecondFactor] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')

  const submit = async (event: Event): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const result = mode() === 'login'
        ? await api.login(email().trim(), password(), secondFactor().trim())
        : await api.register(email().trim(), displayName().trim(), password())
      props.onSuccess(result)
    } catch (reason) {
      setError(reason instanceof ApiError ? reason.message : '请求失败，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main class="auth-page">
      <div class="auth-card">
        <IrisCard padding="lg">
        <div class="brand-lockup">
          <div class="brand-mark">A</div>
          <div>
            <h1>Aero IM</h1>
            <p>团队沟通与 AI 协作</p>
          </div>
        </div>

        <div class="auth-tabs" role="tablist" aria-label="认证方式">
          <button
            classList={{ active: mode() === 'login' }}
            type="button"
            onClick={() => setMode('login')}
          >
            登录
          </button>
          <button
            classList={{ active: mode() === 'register' }}
            type="button"
            onClick={() => setMode('register')}
          >
            注册
          </button>
          <button type="button" onClick={props.onSnaplink}>
            Snaplink
          </button>
        </div>

        <form class="auth-form" onSubmit={submit}>
          <IrisFormField label="邮箱">
            <IrisInput
              type="email"
              value={email()}
              required
              autocomplete="email"
              onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => setEmail(event.currentTarget.value)}
            />
          </IrisFormField>

          <Show when={mode() === 'register'}>
            <IrisFormField label="显示名">
              <IrisInput
                value={displayName()}
                required
                maxlength={64}
                autocomplete="nickname"
                onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => setDisplayName(event.currentTarget.value)}
              />
            </IrisFormField>
          </Show>

          <IrisFormField label="密码">
            <IrisInput
              type="password"
              value={password()}
              required
              minlength={6}
              autocomplete={mode() === 'login' ? 'current-password' : 'new-password'}
              onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => setPassword(event.currentTarget.value)}
            />
          </IrisFormField>

          <Show when={mode() === 'login'}>
            <IrisFormField label="两步验证码或恢复码">
              <IrisInput
                value={secondFactor()}
                autocomplete="one-time-code"
                placeholder="可选"
                onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) => setSecondFactor(event.currentTarget.value)}
              />
            </IrisFormField>
          </Show>

          <Show when={error()}>
            <IrisAlert tone="danger">{error()}</IrisAlert>
          </Show>

          <IrisButton type="submit" variant="solid" disabled={busy()} style={{ width: '100%' }}>
            <Show when={!busy()} fallback={<IrisSpinner size="sm" />}>
              {mode() === 'login' ? '登录' : '注册并登录'}
            </Show>
          </IrisButton>
        </form>
        </IrisCard>
      </div>
    </main>
  )
}

function BootScreen(props: { label?: string }): JSX.Element {
  return (
    <main class="boot-page" role="status">
      <IrisSpinner size="lg" />
      <span>{props.label ?? '正在恢复会话…'}</span>
    </main>
  )
}

function WorkspaceLoadError(): JSX.Element {
  return (
    <main class="boot-page">
      <IrisCard padding="lg">
        <IrisAlert tone="danger">工作区页面加载失败。</IrisAlert>
        <IrisButton variant="outline" onClick={() => window.location.reload()}>重新加载页面</IrisButton>
      </IrisCard>
    </main>
  )
}

/**
 * Boot failed for a reason that does not prove the session is gone (network
 * blip, 5xx, a deleted profile). The stored refresh token is kept — dropping it
 * would end a 7-day session over one unreachable request — and the user gets an
 * explicit retry plus, if the account itself is unrecoverable, a way out.
 */
function BootErrorScreen(props: {
  message: string
  onRetry: () => void
  onDiscard: () => void
}): JSX.Element {
  return (
    <main class="boot-page">
      <IrisCard padding="lg">
        <IrisAlert tone="danger">{props.message}</IrisAlert>
        <p style={{ color: 'var(--iris-text-muted)', 'margin-block': '0.75rem' }}>
          本地登录凭据已保留。若曾有一次刷新响应丢失，请直接重新登录：旧刷新凭据已被服务端作废。
        </p>
        <div class="auth-tabs">
          <IrisButton variant="solid" data-testid="boot-retry" onClick={props.onRetry}>
            重试
          </IrisButton>
          <IrisButton variant="ghost" data-testid="boot-discard" onClick={props.onDiscard}>
            退出并清除本地会话
          </IrisButton>
        </div>
      </IrisCard>
    </main>
  )
}

export function App(): JSX.Element {
  const [participant, setParticipant] = createSignal<Participant | null>(null)
  const [booting, setBooting] = createSignal(true)
  const [bootError, setBootError] = createSignal('')
  // null until /api/auth/config answers; 'local' keeps the password form.
  const [loginPage, setLoginPage] = createSignal<'snaplink' | 'local' | null>(null)
  let bootGeneration = 0
  let disposed = false

  const discardSession = (): void => {
    sessionStorage.clear()
    setParticipant(null)
  }

  const probeLoginPage = async (): Promise<void> => {
    // Only ask which surface to render when there is no session: the answer is
    // irrelevant once a participant is present, and this keeps the boot path to a
    // single request.
    try {
      const config = await api.authConfig()
      if (config.login_page === 'snaplink' && config.snaplink) {
        setLoginPage('snaplink')
      }
    } catch {
      // A missing/unreachable auth config must not block the app; fall back to
      // the local account form.
    }
  }

  /**
   * Resolve the stored session into a participant. A 401 from `GET /api/me` means
   * the *access* token died, not the session: rotate the refresh token once and
   * retry the identity probe. Anything else keeps the stored session and offers a
   * retry instead of silently signing the user out.
   */
  const runBoot = async (): Promise<void> => {
    const generation = ++bootGeneration
    const current = (): boolean => !disposed && generation === bootGeneration
    setBooting(true)
    setBootError('')
    try {
      if (!sessionStorage.token) {
        await probeLoginPage()
        return
      }
      let identity: Participant
      try {
        identity = await api.me()
      } catch (reason) {
        if (!(reason instanceof ApiError) || reason.status !== 401) throw reason
        // No refresh token means there is nothing left to recover with.
        if (!sessionStorage.refresh) {
          if (current()) discardSession()
          return
        }
        try {
          await rotateSessionInPlace(reason)
        } catch {
          // Rotation failed or answered with an unusable session: the honest
          // state is the login surface.
          if (current()) discardSession()
          return
        }
        try {
          identity = await api.me()
        } catch (retryReason) {
          if (retryReason instanceof ApiError && retryReason.status === 401) {
            if (current()) discardSession()
            return
          }
          // The session was just rotated and is valid; a transport failure here
          // must not throw it away.
          throw retryReason
        }
      }
      if (current()) setParticipant(identity)
    } catch (reason) {
      if (current()) setBootError(reason instanceof ApiError
        ? reason.message
        : '会话恢复失败，请重试。')
    } finally {
      if (current()) setBooting(false)
    }
  }

  const storageChanged = (event: StorageEvent): void => {
    if (event.key !== null && !['aero_pid', 'aero_token'].includes(event.key)) return
    if (!sessionStorage.token) {
      bootGeneration += 1
      setParticipant(null)
      setBootError('')
      setBooting(false)
      return
    }
    if (sessionStorage.participantId !== participant()?.id) {
      setParticipant(null) // Unmount caches and close the old account's socket first.
      void runBoot()
    }
  }
  onMount(() => {
    window.addEventListener('storage', storageChanged)
    void runBoot()
  })
  onCleanup(() => {
    disposed = true
    bootGeneration += 1
    window.removeEventListener('storage', storageChanged)
  })

  const enter = (session: SessionResponse): void => {
    bootGeneration += 1
    sessionStorage.set(session)
    setParticipant(session.participant)
  }

  const logout = async (): Promise<void> => {
    const refresh = sessionStorage.refresh
    const participantId = sessionStorage.participantId
    try {
      await api.logout()
    } catch {
      // The local session is still cleared even if the remote revoke is down.
    }
    if (sessionStorage.refresh === refresh && sessionStorage.participantId === participantId) discardSession()
  }

  const authSurface = (): JSX.Element => (
    <Show
      when={loginPage() !== 'snaplink'}
      fallback={
        <SnaplinkAuthScreen onLocal={() => setLoginPage('local')} />
      }
    >
      <AuthScreen
        onSuccess={enter}
        onSnaplink={() => setLoginPage('snaplink')}
      />
    </Show>
  )

  return (
    <SkinProvider engine={skinEngine}>
      <IrisProvider>
        <Show when={!booting()} fallback={<BootScreen />}>
          <Show
            when={!bootError()}
            fallback={
              <BootErrorScreen
                message={bootError()}
                onRetry={() => { void runBoot() }}
                onDiscard={() => {
                  discardSession()
                  setBootError('')
                }}
              />
            }
          >
            <Show when={participant()} fallback={authSurface()}>
              {(current) => <ErrorBoundary fallback={<WorkspaceLoadError />}>
                <Suspense fallback={<BootScreen label="正在加载工作区…" />}>
                  <ChatShell participant={current()} onLogout={logout}
                    onIdentityChanged={(updated) => setParticipant((previous) => previous?.id === updated.id ? updated : previous)}
                    onToggleTheme={() => skinEngine.setSkin(skinEngine.current().id === 'dark' ? 'light' : 'dark')} />
                </Suspense>
              </ErrorBoundary>}
            </Show>
          </Show>
        </Show>
      </IrisProvider>
    </SkinProvider>
  )
}
