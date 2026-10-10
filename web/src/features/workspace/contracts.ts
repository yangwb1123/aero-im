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
