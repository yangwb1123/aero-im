import type { SessionResponse } from './types'
import { requestAccount, tokenMatchesAccount } from '../auth/account_scope'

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
  get token(): string | null { return window.localStorage.getItem(TOKEN_KEY) },
  get refresh(): string | null { return window.localStorage.getItem(REFRESH_KEY) },
  get participantId(): string | null { return window.localStorage.getItem(PID_KEY) },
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

export interface RequestOptions {
  /** Resolve credential-bearing bodies again after a token rotation. */
  body?: unknown | (() => unknown)
  authenticated?: boolean
  headers?: Record<string, string>
  signal?: AbortSignal
  responseType?: 'json' | 'blob'
  /** Optional bounded stream read before JSON parsing or binary allocation. */
  maxResponseBytes?: number
}

const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024

async function readBinary(response: Response, limit = MAX_DOWNLOAD_BYTES): Promise<Blob> {
  const tooLarge = (): ApiError => new ApiError(413, null, limit === MAX_DOWNLOAD_BYTES
    ? '附件超过客户端 32 MiB 下载上限' : `响应超过客户端 ${limit} 字节上限`)
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > limit) {
    await response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (!response.body) {
    const blob = await response.blob()
    if (blob.size > limit) throw tooLarge()
    return blob
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let bytes = 0
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      bytes += result.value.byteLength
      if (bytes > limit) {
        await reader.cancel().catch(() => {})
        throw tooLarge()
      }
      chunks.push(result.value as Uint8Array<ArrayBuffer>)
    }
    return new Blob(chunks, { type: response.headers.get('content-type') ?? 'application/octet-stream' })
  } finally { reader.releaseLock() }
}

/** One attempt, never recursive recovery. Multipart keeps the browser boundary. */
async function sendOnce<T>(method: string, path: string, options: RequestOptions, token: string | null): Promise<T> {
  if (options.maxResponseBytes !== undefined && (!Number.isSafeInteger(options.maxResponseBytes) || options.maxResponseBytes < 1 || options.maxResponseBytes > MAX_DOWNLOAD_BYTES)) {
    throw new ApiError(400, null, '客户端响应字节预算无效')
  }
  const headers: Record<string, string> = { Accept: 'application/json', ...options.headers }
  const payload = typeof options.body === 'function' ? (options.body as () => unknown)() : options.body
  const multipart = typeof FormData !== 'undefined' && payload instanceof FormData
  if (payload !== undefined && !multipart) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  let response: Response
  try {
    response = await fetch(path, {
      method, headers, signal: options.signal,
      body: payload === undefined ? undefined : multipart ? payload : JSON.stringify(payload),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : '网络请求失败'
    throw new ApiError(0, null, `网络错误：${message}`)
  }
  if (response.ok && options.responseType === 'blob') return await readBinary(response, options.maxResponseBytes) as T
  const contentType = response.headers.get('content-type') ?? ''
  let body: unknown
  if (response.ok && options.maxResponseBytes !== undefined) {
    const text = await (await readBinary(response, options.maxResponseBytes)).text()
    if (contentType.includes('application/json')) { try { body = JSON.parse(text) } catch { body = null } }
    else body = text
  } else body = contentType.includes('application/json') ? await response.json().catch(() => null) : await response.text()
  if (!response.ok) {
    const value = body && typeof body === 'object' ? body as Record<string, unknown> : null
    const message = typeof value?.msg === 'string' ? value.msg
      : typeof value?.message === 'string' ? value.message
        : typeof value?.error === 'string' ? value.error : `HTTP ${response.status}`
    throw new ApiError(response.status, body, message)
  }
  return body as T
}

function isUsableRotation(session: unknown, expectedParticipantId: string | null): session is SessionResponse {
  if (!session || typeof session !== 'object') return false
  const rotated = session as Partial<SessionResponse>
  if (typeof rotated.access_token !== 'string' || !rotated.access_token) return false
  if (typeof rotated.refresh_token !== 'string' || !rotated.refresh_token) return false
  if (typeof rotated.participant?.id !== 'string' || !rotated.participant.id) return false
  return expectedParticipantId === null || expectedParticipantId === rotated.participant.id
}

let inFlightRefresh: Promise<SessionResponse> | null = null

/** Shared by boot, REST and WS. Validate the account and persist before replay. */
export async function rotateSessionInPlace(failure: ApiError): Promise<SessionResponse> {
  const shared = inFlightRefresh
  if (shared) {
    try { return await shared } catch { throw failure }
  }
  const expectedParticipantId = sessionStorage.participantId
  const refreshToken = sessionStorage.refresh
  const pending = (async (): Promise<SessionResponse> => {
    if (!refreshToken) throw failure
    // This unauthenticated attempt cannot enter recovery; core has no dependency
    // on the feature facade, and boot/reconnect use the same single flight.
    const session = await request<SessionResponse>('POST', '/api/auth/refresh', {
      body: { refresh_token: refreshToken }, authenticated: false,
    })
    if (sessionStorage.refresh !== refreshToken || sessionStorage.participantId !== expectedParticipantId) throw failure
    if (!isUsableRotation(session, expectedParticipantId)) throw failure
    sessionStorage.set(session)
    return session
  })()
  inFlightRefresh = pending
  try { return await pending } finally { if (inFlightRefresh === pending) inFlightRefresh = null }
}

export async function rotatedAccessTokenForReconnect(): Promise<string> {
  const failure = new ApiError(401, null, 'websocket reconnect requires a fresh access token')
  await rotateSessionInPlace(failure)
  const token = sessionStorage.token
  if (!token) throw failure
  return token
}

export async function request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
  const authenticated = options.authenticated !== false
  const attemptedToken = authenticated ? sessionStorage.token : null
  const participantId = authenticated ? requestAccount(sessionStorage.participantId) : null
  const assertAccount = (): void => {
    if (participantId !== null && (sessionStorage.participantId !== participantId
      || !tokenMatchesAccount(sessionStorage.token, participantId))) {
      throw new ApiError(409, null, '登录账户已变化，请重新加载页面')
    }
  }
  const attempt = async (token: string | null): Promise<T> => {
    assertAccount()
    const value = await sendOnce<T>(method, path, options, token)
    assertAccount()
    return value
  }
  let failure: ApiError
  try {
    return await attempt(attemptedToken)
  } catch (reason) {
    // At most one rotation and one replay. Unauthenticated calls cannot recurse.
    if (!(reason instanceof ApiError) || reason.status !== 401 || !authenticated || attemptedToken === null) throw reason
    failure = reason
  }
  assertAccount()
  const rotated = sessionStorage.token
  if (rotated !== null && rotated !== attemptedToken) return attempt(rotated)
  try { await rotateSessionInPlace(failure) } catch { throw failure }
  return attempt(sessionStorage.token)
}
