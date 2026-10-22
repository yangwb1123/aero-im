import type { AcceptedInvitation, DirectoryEntry, Workspace, WorkspaceMember } from '../../core/api/types'

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
const identifier = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const role = (value: unknown): boolean => typeof value === 'string' && ['owner', 'admin', 'member', 'guest'].includes(value)

export function workspaceList(value: unknown): Workspace[] {
  if (!Array.isArray(value) || !value.every((item) => record(item)
    && identifier(item.id) && typeof item.name === 'string' && typeof item.slug === 'string')) {
    throw new Error('工作区响应格式无效')
  }
  return value as Workspace[]
}

export function membershipList(value: unknown, workspaceId: string): WorkspaceMember[] {
  if (!Array.isArray(value) || !value.every((item) => record(item)
    && item.workspace_id === workspaceId && identifier(item.participant_id) && role(item.role))) {
    throw new Error('成员响应格式无效')
  }
  return value as WorkspaceMember[]
}

export function directoryPage(value: unknown): DirectoryEntry[] {
  if (!Array.isArray(value) || value.length > 50 || !value.every((item) => record(item)
    && identifier(item.participant_id) && typeof item.display_name === 'string' && typeof item.kind === 'string'
    && ['title', 'pronouns', 'timezone'].every((key) => item[key] == null || typeof item[key] === 'string'))) {
    throw new Error('成员目录响应格式无效')
  }
  return value as DirectoryEntry[]
}

export function acceptedInvitation(value: unknown): AcceptedInvitation {
  if (!record(value) || !identifier(value.workspace_id) || !role(value.role)
    || typeof value.membership_active !== 'boolean' || typeof value.membership_created !== 'boolean'
    || typeof value.already_accepted !== 'boolean') throw new Error('邀请响应格式无效')
  return value as unknown as AcceptedInvitation
}

export const INVITATION_MAX_USES = [1, 2] as const
export const INVITATION_EXPIRY_HOURS = [24, 72] as const
export type InvitationMaxUses = (typeof INVITATION_MAX_USES)[number]
export type InvitationExpiryHours = (typeof INVITATION_EXPIRY_HOURS)[number]
export interface InvitationOptions {
  maxUses: InvitationMaxUses
  expiresInHours: InvitationExpiryHours
}
/** Existing entry defaults: a single member redemption valid for 72 hours. */
export const DEFAULT_INVITATION_OPTIONS: Readonly<InvitationOptions> = Object.freeze({ maxUses: 1, expiresInHours: 72 })

/** Explicitly map the finite UI choices onto the server's existing positive fields. */
export function createInvitationBody(value: unknown): { role: 'member'; max_uses: number; expires_in_secs: number } {
  if (!record(value)) throw new Error('邀请选项无效')
  const keys = Object.keys(value).sort()
  if (keys.length !== 2 || keys[0] !== 'expiresInHours' || keys[1] !== 'maxUses') {
    throw new Error('邀请选项包含未知字段')
  }
  const maxUses = value.maxUses
  const expiresInHours = value.expiresInHours
  if (!INVITATION_MAX_USES.includes(maxUses as InvitationMaxUses)) throw new Error('邀请使用次数仅支持 1 或 2 次')
  if (!INVITATION_EXPIRY_HOURS.includes(expiresInHours as InvitationExpiryHours)) throw new Error('邀请有效期仅支持 24 或 72 小时')
  return {
    role: 'member',
    max_uses: maxUses as number,
    expires_in_secs: (expiresInHours as number) * 60 * 60,
  }
}

/** Accept either a plaintext token or the UI's fragment link. No auth credentials enter URLs. */
export function invitationToken(input: string): string {
  const value = input.trim()
  if (value.startsWith('http://') || value.startsWith('https://')) {
    const url = new URL(value)
    const fragment = new URLSearchParams(url.hash.slice(1)).get('invite')
    if (fragment) return fragment
    if (url.pathname.startsWith('/invite/')) return decodeURIComponent(url.pathname.slice('/invite/'.length))
    throw new Error('邀请链接中没有 token')
  }
  if (!value || value.length > 2048) throw new Error('请输入有效邀请 token')
  return value
}
