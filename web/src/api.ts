// Compatibility facade: existing tested controllers keep one shared transport.
// New domain adapters live with their feature; DTOs and refresh coordination are core.
import { request, sessionStorage } from './core/api/http'
import { workspaceApi } from './features/workspace/api'
import { messagingApi } from './features/messaging/api'
import { settingsApi } from './features/settings/api'
import { profileApi } from './features/settings/profile_api'
import { identityApi } from './features/identity/api'
import { researchApi } from './features/research/api'
import { collaborationApi } from './features/collaboration/api'
import { threadApi } from './features/threads/api'
import { notificationApi } from './features/notifications/api'
import { notificationPreferencesApi } from './features/notifications/preferences_api'
import { governanceApi } from './features/governance/api'
import { webhookApi } from './features/governance/webhook_api'
import type {
  AuthSession, Canvas, CanvasOperation, CanvasOperationPage, Message, MessageBlock,
  Participant, ReactionSummary, ReactionToggleResult, RevokeOtherSessionsResponse,
  Room, SessionResponse,
} from './core/api/types'
export type * from './core/api/types'
export { bindAccountScope } from './core/auth/account_scope'
export { ApiError, sessionStorage, rotateSessionInPlace, rotatedAccessTokenForReconnect } from './core/api/http'

export interface PublicSnaplinkConfig {
  base_url: string
  authorization_endpoint: string
  token_endpoint: string
  client_id: string
  redirect_uri: string
  scope: string[]
}
export interface PublicAuthConfig { login_page: string; snaplink: PublicSnaplinkConfig | null }

export const api = {
  ...workspaceApi,
  ...messagingApi,
  ...settingsApi,
  ...profileApi,
  ...identityApi,
  ...researchApi,
  ...collaborationApi,
  ...threadApi,
  ...notificationApi,
  ...notificationPreferencesApi,
  ...governanceApi,
  ...webhookApi,
  authConfig(): Promise<PublicAuthConfig> {
    return request('GET', '/api/auth/config', { authenticated: false })
  },
  login(email: string, password: string, secondFactor = ''): Promise<SessionResponse> {
    const body: Record<string, string> = { email, password }
    if (/^\d{6}$/.test(secondFactor)) body.totp = secondFactor
    else if (secondFactor) body.recovery_code = secondFactor
    return request('POST', '/api/auth/login', { body, authenticated: false })
  },
  register(email: string, displayName: string, password: string): Promise<SessionResponse> {
    return request('POST', '/api/auth/register', {
      body: { email, display_name: displayName, password }, authenticated: false,
    })
  },
  me(): Promise<Participant> { return request('GET', '/api/me') },
  logout(): Promise<unknown> {
    return request('POST', '/api/auth/logout', {
      body: { refresh_token: sessionStorage.refresh ?? '' }, authenticated: false,
    })
  },
  listSessions(): Promise<AuthSession[]> { return request('GET', '/api/auth/sessions') },
  revokeOtherSessions(currentRefreshToken: string): Promise<RevokeOtherSessionsResponse> {
    return request('POST', '/api/auth/sessions/revoke-others', {
      body: () => ({ current_refresh_token: sessionStorage.refresh ?? currentRefreshToken }),
    })
  },
  refresh(refreshToken: string): Promise<SessionResponse> {
    return request('POST', '/api/auth/refresh', { body: { refresh_token: refreshToken }, authenticated: false })
  },
  listRooms(workspaceId?: string): Promise<Room[]> {
    const query = workspaceId ? `?${new URLSearchParams({ workspace_id: workspaceId })}` : ''
    return request('GET', `/api/rooms${query}`)
  },
  createRoom(kind: 'group' | 'channel', name: string, workspaceId?: string): Promise<Room> {
    return request('POST', '/api/rooms', {
      body: { kind, name: name.trim(), ...(workspaceId ? { workspace_id: workspaceId } : {}) },
    })
  },
  listMessages(roomId: string, before?: string): Promise<Message[]> {
    const query = new URLSearchParams({ limit: '100' })
    if (before) query.set('before', before)
    return request('GET', `/api/rooms/${encodeURIComponent(roomId)}/messages?${query}`)
  },
  getMessage(messageId: string): Promise<Message> {
    return request('GET', `/api/messages/${encodeURIComponent(messageId)}`)
  },
  recallMessage(messageId: string): Promise<Message> {
    return request('POST', `/api/messages/${encodeURIComponent(messageId)}/recall`)
  },
  deleteMessage(messageId: string): Promise<void> {
    return request('DELETE', `/api/messages/${encodeURIComponent(messageId)}`)
  },
  editMessage(messageId: string, blocks: MessageBlock[], expectedVersion?: number): Promise<Message> {
    const body: Record<string, unknown> = { blocks }
    if (expectedVersion !== undefined) body.expected_version = expectedVersion
    return request('PATCH', `/api/messages/${encodeURIComponent(messageId)}`, { body })
  },
  toggleReaction(messageId: string, emoji: string): Promise<ReactionToggleResult> {
    return request('POST', `/api/messages/${encodeURIComponent(messageId)}/reactions`, { body: { emoji } })
  },
  reactionsBatch(messageIds: string[]): Promise<Record<string, ReactionSummary[]>> {
    return request('POST', '/api/messages/reactions', { body: { message_ids: messageIds } })
  },
  listCanvases(roomId: string): Promise<Canvas[]> {
    return request('GET', `/api/rooms/${encodeURIComponent(roomId)}/canvases`)
  },
  createCanvas(roomId: string, input: { title: string; blocks: unknown[]; clientCreateId: string }): Promise<Canvas> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/canvases`, {
      body: { title: input.title, blocks: input.blocks, client_create_id: input.clientCreateId },
    })
  },
  getCanvas(roomId: string, canvasId: string): Promise<Canvas> {
    return request('GET', `/api/rooms/${encodeURIComponent(roomId)}/canvases/${encodeURIComponent(canvasId)}`)
  },
  listCanvasOps(roomId: string, canvasId: string, { since = 0, limit = 500 }: { since?: number; limit?: number } = {}): Promise<CanvasOperationPage> {
    const query = new URLSearchParams({ since: String(since), limit: String(limit) })
    return request('GET', `/api/rooms/${encodeURIComponent(roomId)}/canvases/${encodeURIComponent(canvasId)}/ops?${query}`)
  },
  appendCanvasOp(roomId: string, canvasId: string, op: Record<string, unknown>, clientOpId: string): Promise<CanvasOperation> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/canvases/${encodeURIComponent(canvasId)}/ops`, {
      body: { client_op_id: clientOpId, op },
    })
  },
}

export function messageText(message: Message): string {
  return (message.blocks ?? []).filter((block) => block.type === 'text' || !block.type)
    .map((block) => typeof block.content === 'string' ? block.content : '').join('')
}
