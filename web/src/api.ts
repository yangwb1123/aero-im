export interface Participant {
  id: string
  display_name?: string
  email?: string
  avatar_url?: string | null
}

export interface SessionResponse {
  access_token: string
  refresh_token?: string
  participant: Participant
}

export interface AuthSession {
  id: string
  participant_id: string
  token_prefix: string
  user_agent?: string | null
  created_at: string
  last_seen_at: string
  revoked_at?: string | null
}

export interface RevokeOtherSessionsResponse {
  revoked_count: number
}

export interface Room {
  id: string
  name?: string | null
  kind?: string
  workspace_id?: string | null
  topic?: string | null
}

export interface MessageBlock {
  type?: string
  content?: string
  [key: string]: unknown
}

export interface ReactionSummary {
  emoji: string
  count: number
  participants: string[]
}

export interface ReactionToggleResult {
  message_id: string
  emoji: string
  op: 'add' | 'remove'
}

export interface Message {
  id: string
  room_id: string
  sender_id: string
  blocks?: MessageBlock[]
  created_at?: string
  edited_at?: string | null
  deleted_at?: string | null
  recalled_at?: string | null
  recalled_by?: string | null
  reply_to?: string | null
  version?: number
  delivery_ordinal?: number
  client_message_id?: string
  delivery_status?: 'sending' | 'waiting' | 'retrying' | 'failed'
  failure_message?: string | null
}

export interface PresenceFrame {
  type: 'presence'
  room_id?: string
  online?: string[]
}

export interface Canvas {
  id: string
  room_id?: string
  title: string
  blocks: unknown[]
  version: number
  snapshot_op_seq: number
}

export interface CanvasOperation {
  id: string
  canvas_id: string
  client_op_id?: string
  seq: number
  author_id: string
  op: Record<string, unknown>
  created_at?: string
}

export interface CanvasOperationPage {
  canvas_id: string
  since: number
  ops: CanvasOperation[]
}

export class ApiError extends Error {
  readonly status: number
  readonly body: unknown

  constructor(status: number, body: unknown, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

const TOKEN_KEY = 'aero_token'
const REFRESH_KEY = 'aero_refresh'
const PID_KEY = 'aero_pid'

export const sessionStorage = {
  get token(): string | null {
    return window.localStorage.getItem(TOKEN_KEY)
  },
  get refresh(): string | null {
    return window.localStorage.getItem(REFRESH_KEY)
  },
  get participantId(): string | null {
    return window.localStorage.getItem(PID_KEY)
  },
  set(value: SessionResponse): void {
    window.localStorage.setItem(TOKEN_KEY, value.access_token)
    if (value.refresh_token) window.localStorage.setItem(REFRESH_KEY, value.refresh_token)
    window.localStorage.setItem(PID_KEY, value.participant.id)
  },
  clear(): void {
    window.localStorage.removeItem(TOKEN_KEY)
    window.localStorage.removeItem(REFRESH_KEY)
    window.localStorage.removeItem(PID_KEY)
  },
}

type RequestOptions = {
  /**
   * A static JSON payload, or a thunk resolved once per attempt. The thunk form
   * exists for the single credential-bearing caller (`revokeOtherSessions`),
   * whose body must carry the token that is *current* on the wire: a 401 replay
   * happens after a rotation, and the pre-rotation copy is already blacklisted.
   */
  body?: unknown | (() => unknown)
  authenticated?: boolean
}

/**
 * Exactly one HTTP attempt. Deliberately free of recovery logic: nothing can
 * re-enter the refresh path from this error branch, which is what structurally
 * bounds a 401 to a single rotation plus a single replay.
 */
async function sendOnce<T>(
  method: string,
  path: string,
  options: RequestOptions,
  token: string | null,
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  const payload = typeof options.body === 'function'
    ? (options.body as () => unknown)()
    : options.body

  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '网络请求失败'
    throw new ApiError(0, null, `网络错误：${message}`)
  }

  const contentType = response.headers.get('content-type') ?? ''
  const body = contentType.includes('application/json')
    ? await response.json().catch(() => null)
    : await response.text()
  if (!response.ok) {
    const value = body && typeof body === 'object' ? body as Record<string, unknown> : null
    const message = typeof value?.msg === 'string'
      ? value.msg
      : typeof value?.message === 'string'
        ? value.message
        : typeof value?.error === 'string'
          ? value.error
          : `HTTP ${response.status}`
    throw new ApiError(response.status, body, message)
  }
  return body as T
}

/**
 * A rotation is only usable when it is a complete session for this account.
 * `POST /api/auth/refresh` always rotates the refresh token, so a response
 * without one is malformed — persisting it would silently drop the ability to
 * recover later.
 */
function isUsableRotation(
  session: unknown,
  expectedParticipantId: string | null,
): session is SessionResponse {
  if (!session || typeof session !== 'object') return false
  const rotated = session as Partial<SessionResponse>
  if (typeof rotated.access_token !== 'string' || !rotated.access_token) return false
  if (typeof rotated.refresh_token !== 'string' || !rotated.refresh_token) return false
  if (typeof rotated.participant?.id !== 'string' || !rotated.participant.id) return false
  // Account-switch guard, same contract as the WebSocket rotation path
  // (`web/ws_auth.js`): a late rotation response for a different account must
  // never overwrite the session the user is now signed in to.
  return expectedParticipantId === null || expectedParticipantId === rotated.participant.id
}

let inFlightRefresh: Promise<SessionResponse> | null = null

/**
 * Rotate the stored session once for the whole client, then persist it *before*
 * resolving.
 *
 * The server blacklists the presented refresh token inside its rotation
 * transaction and treats a later re-presentation as a stolen-credential replay
 * (which, past a short grace window, revokes the whole session family). So: one
 * in-flight rotation shared by all callers, and the rotated triple stored before
 * anything else can issue a request. Any failure rejects with the caller's own
 * 401 and writes nothing to storage.
 *
 * Exported (rather than module-private) so the boot path in `App.tsx` reuses the
 * exact same single-flight, validation and persist-before-retry semantics.
 */
export async function rotateSessionInPlace(failure: ApiError): Promise<SessionResponse> {
  const shared = inFlightRefresh
  if (shared) {
    // A follower must not surface the leader's error object to its own caller.
    try {
      return await shared
    } catch {
      throw failure
    }
  }
  const expectedParticipantId = sessionStorage.participantId
  const refreshToken = sessionStorage.refresh
  const pending = (async (): Promise<SessionResponse> => {
    if (!refreshToken) throw failure
    const session = await api.refresh(refreshToken)
    // Account-switch guard, second gate. The comparison above only holds until
    // the rotation returns: a logout or a cross-account sign-in (another tab,
    // the boot path re-reading storage) clears or replaces the stored
    // credentials while the request is in flight. Writing the late response
    // then resurrects the old account's session and silently reverses the
    // switch, so re-read both values after the await — the same post-await
    // guard the WebSocket rotation path applies (`web/ws_auth.js`).
    if (sessionStorage.refresh !== refreshToken
      || sessionStorage.participantId !== expectedParticipantId) throw failure
    if (!isUsableRotation(session, expectedParticipantId)) throw failure
    sessionStorage.set(session)
    return session
  })()
  inFlightRefresh = pending
  try {
    return await pending
  } finally {
    if (inFlightRefresh === pending) inFlightRefresh = null
  }
}

/**
 * Rotation entry point for callers that are not replaying a REST request — the
 * WebSocket reconnect path. It rides the same single in-flight rotation, so a
 * reconnect racing a REST 401 replay cannot re-present the token the server has
 * already blacklisted, and it inherits every validation rule above.
 */
export async function rotatedAccessTokenForReconnect(): Promise<string> {
  const failure = new ApiError(401, null, 'websocket reconnect requires a fresh access token')
  await rotateSessionInPlace(failure)
  const token = sessionStorage.token
  if (!token) throw failure
  return token
}

async function request<T>(
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const authenticated = options.authenticated !== false
  const attemptedToken = authenticated ? sessionStorage.token : null
  let failure: ApiError
  try {
    return await sendOnce<T>(method, path, options, attemptedToken)
  } catch (reason) {
    // Only an expired *access* token is recoverable. An unauthenticated request
    // has no bearer token to renew (so `refresh`/`logout` cannot recurse into
    // recovery), and a 401 raised by a handler — not the auth extractor — is
    // replayed at most once and then surfaced.
    if (!(reason instanceof ApiError) || reason.status !== 401
      || !authenticated || attemptedToken === null) throw reason
    failure = reason
  }

  // A concurrent caller may already have rotated this session. Re-presenting the
  // pre-rotation refresh token would be a credential replay, so adopt the stored
  // token and skip the rotation entirely.
  const rotated = sessionStorage.token
  if (rotated !== null && rotated !== attemptedToken) {
    return sendOnce<T>(method, path, options, rotated)
  }
  try {
    await rotateSessionInPlace(failure)
  } catch {
    throw failure
  }
  return sendOnce<T>(method, path, options, sessionStorage.token)
}

/** Public OIDC parameters the server advertises for the Snaplink hand-off. */
export interface PublicSnaplinkConfig {
  base_url: string
  authorization_endpoint: string
  token_endpoint: string
  client_id: string
  redirect_uri: string
  scope: string[]
}

export interface PublicAuthConfig {
  login_page: string
  snaplink: PublicSnaplinkConfig | null
}

export const api = {
  /**
   * Which login surface the server is configured to offer. `login_page` is
   * `snaplink` when the deployment routes browser login through Snaplink; the
   * OIDC handshake itself is server-side (`/api/auth/oidc/start` →
   * `/callback` → `oidc_callback.js`), so the browser only needs this to know
   * which entry point to render.
   */
  authConfig(): Promise<PublicAuthConfig> {
    return request<PublicAuthConfig>('GET', '/api/auth/config', { authenticated: false })
  },

  login(email: string, password: string, secondFactor = ''): Promise<SessionResponse> {
    const body: Record<string, string> = { email, password }
    if (/^\d{6}$/.test(secondFactor)) body.totp = secondFactor
    else if (secondFactor) body.recovery_code = secondFactor
    return request<SessionResponse>('POST', '/api/auth/login', { body, authenticated: false })
  },

  register(email: string, displayName: string, password: string): Promise<SessionResponse> {
    return request<SessionResponse>('POST', '/api/auth/register', {
      body: { email, display_name: displayName, password },
      authenticated: false,
    })
  },

  me(): Promise<Participant> {
    return request<Participant>('GET', '/api/me')
  },

  logout(): Promise<unknown> {
    const refresh = sessionStorage.refresh
    return request('POST', '/api/auth/logout', {
      body: { refresh_token: refresh ?? '' },
      authenticated: false,
    })
  },

  listSessions(): Promise<AuthSession[]> {
    return request<AuthSession[]>('GET', '/api/auth/sessions')
  },

  revokeOtherSessions(currentRefreshToken: string): Promise<RevokeOtherSessionsResponse> {
    return request<RevokeOtherSessionsResponse>('POST', '/api/auth/sessions/revoke-others', {
      // The server keeps the session matching this token and rejects a stale one
      // with 401. Re-read it per attempt so a replay after rotation names the
      // session that is still active.
      body: () => ({ current_refresh_token: sessionStorage.refresh ?? currentRefreshToken }),
    })
  },

  refresh(refreshToken: string): Promise<SessionResponse> {
    return request<SessionResponse>('POST', '/api/auth/refresh', {
      body: { refresh_token: refreshToken },
      authenticated: false,
    })
  },

  listRooms(): Promise<Room[]> {
    return request<Room[]>('GET', '/api/rooms')
  },

  createRoom(kind: 'group' | 'channel', name: string): Promise<Room> {
    return request<Room>('POST', '/api/rooms', {
      body: { kind, ...(name.trim() ? { name: name.trim() } : {}) },
    })
  },

  listMessages(roomId: string): Promise<Message[]> {
    return request<Message[]>(
      'GET',
      `/api/rooms/${encodeURIComponent(roomId)}/messages?limit=100`,
    )
  },

  getMessage(messageId: string): Promise<Message> {
    return request<Message>('GET', `/api/messages/${encodeURIComponent(messageId)}`)
  },

  recallMessage(messageId: string): Promise<Message> {
    return request<Message>('POST', `/api/messages/${encodeURIComponent(messageId)}/recall`)
  },

  deleteMessage(messageId: string): Promise<void> {
    return request<void>('DELETE', `/api/messages/${encodeURIComponent(messageId)}`)
  },

  editMessage(messageId: string, blocks: MessageBlock[], expectedVersion?: number): Promise<Message> {
    const body: Record<string, unknown> = { blocks }
    if (expectedVersion !== undefined) body.expected_version = expectedVersion
    return request<Message>('PATCH', `/api/messages/${encodeURIComponent(messageId)}`, { body })
  },

  toggleReaction(messageId: string, emoji: string): Promise<ReactionToggleResult> {
    return request<ReactionToggleResult>(
      'POST',
      `/api/messages/${encodeURIComponent(messageId)}/reactions`,
      { body: { emoji } },
    )
  },

  reactionsBatch(messageIds: string[]): Promise<Record<string, ReactionSummary[]>> {
    return request<Record<string, ReactionSummary[]>>('POST', '/api/messages/reactions', {
      body: { message_ids: messageIds },
    })
  },

  listCanvases(roomId: string): Promise<Canvas[]> {
    return request<Canvas[]>('GET', `/api/rooms/${encodeURIComponent(roomId)}/canvases`)
  },

  createCanvas(
    roomId: string,
    input: { title: string; blocks: unknown[]; clientCreateId: string },
  ): Promise<Canvas> {
    return request<Canvas>('POST', `/api/rooms/${encodeURIComponent(roomId)}/canvases`, {
      body: {
        title: input.title,
        blocks: input.blocks,
        client_create_id: input.clientCreateId,
      },
    })
  },

  getCanvas(roomId: string, canvasId: string): Promise<Canvas> {
    return request<Canvas>(
      'GET',
      `/api/rooms/${encodeURIComponent(roomId)}/canvases/${encodeURIComponent(canvasId)}`,
    )
  },

  listCanvasOps(
    roomId: string,
    canvasId: string,
    { since = 0, limit = 500 }: { since?: number; limit?: number } = {},
  ): Promise<CanvasOperationPage> {
    const query = new URLSearchParams({ since: String(since), limit: String(limit) })
    return request<CanvasOperationPage>(
      'GET',
      `/api/rooms/${encodeURIComponent(roomId)}/canvases/${encodeURIComponent(canvasId)}/ops?${query}`,
    )
  },

  appendCanvasOp(
    roomId: string,
    canvasId: string,
    op: Record<string, unknown>,
    clientOpId: string,
  ): Promise<CanvasOperation> {
    return request<CanvasOperation>(
      'POST',
      `/api/rooms/${encodeURIComponent(roomId)}/canvases/${encodeURIComponent(canvasId)}/ops`,
      { body: { client_op_id: clientOpId, op } },
    )
  },
}

export function messageText(message: Message): string {
  return (message.blocks ?? [])
    .filter((block) => block.type === 'text' || !block.type)
    .map((block) => typeof block.content === 'string' ? block.content : '')
    .join('')
}
