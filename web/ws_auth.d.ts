export interface RefreshApi {
  refresh(refreshToken: string): Promise<{
    access_token: string
    refresh_token?: string
    participant: { id: string }
  }>
}

export interface RefreshAuth {
  getRefresh(): string | null
  setSession(access: string, refresh: string, participantId: string): void
}

export interface RefreshState {
  me: { id: string } | null | undefined
  /**
   * Optional shared rotation. When supplied, the reconnect path rides the
   * caller's single-flight rotation instead of issuing its own
   * `POST /api/auth/refresh`: two concurrent rotations would re-present the
   * already-blacklisted refresh token and be treated as a credential replay.
   */
  rotateShared?: () => Promise<string>
}

export function refreshWsAccessToken(
  api: RefreshApi,
  auth: RefreshAuth,
  state: RefreshState,
): Promise<string>
