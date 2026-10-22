import { request } from '../../core/api/http'
import { createInvitationBody, DEFAULT_INVITATION_OPTIONS, type InvitationOptions } from './contracts'
import type {
  AcceptedInvitation, CreatedInvitation, DirectoryEntry, Room,
  Workspace, WorkspaceMember, WorkspaceRole,
} from '../../core/api/types'

export interface InvitationInfo {
  id: string; workspace_id: string; email: string | null; role: 'owner' | 'admin' | 'member' | 'guest'
  created_by: string | null; max_uses: number | null; use_count: number; expires_at: string | null; created_at: string; revoked_at: string | null
}
export interface WorkspaceRosterMember extends WorkspaceMember {
  joined_at: string; display_name: string; kind: string; effective_access: boolean
}
export const workspaceApi = {
  listInvitations(workspaceId: string, before?: string): Promise<InvitationInfo[]> {
    const params = new URLSearchParams({ limit: '50' }); if (before) params.set('before', before)
    return request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/invitations?${params}`)
  },
  revokeInvitation(id: string): Promise<void> { return request('DELETE', `/api/invitations/${encodeURIComponent(id)}`) },
  listWorkspaces(): Promise<Workspace[]> { return request('GET', '/api/workspaces') },
  createWorkspace(name: string, slug: string): Promise<Workspace> {
    return request('POST', '/api/workspaces', { body: { name: name.trim(), slug: slug.trim() } })
  },
  workspaceMembership(workspaceId: string): Promise<WorkspaceMember> {
    return request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/membership`)
  },
  listWorkspaceMembers(workspaceId: string, after?: string): Promise<WorkspaceRosterMember[]> {
    const params = new URLSearchParams({ limit: '50' }); if (after) params.set('after', after)
    return request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/members?${params}`)
  },
  changeWorkspaceMemberRole(workspaceId: string, participantId: string, role: WorkspaceRole, expectedRole: WorkspaceRole): Promise<void> {
    return request('PATCH', `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(participantId)}`, {
      body: { role, expected_role: expectedRole },
    })
  },
  removeWorkspaceMember(workspaceId: string, participantId: string, expectedRole: WorkspaceRole): Promise<void> {
    const params = new URLSearchParams({ expected_role: expectedRole })
    return request('DELETE', `/api/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(participantId)}?${params}`)
  },
  directory(workspaceId: string, query = '', offset = 0): Promise<DirectoryEntry[]> {
    const params = new URLSearchParams({ q: query.trim(), limit: '50', offset: String(Math.max(0, offset)) })
    return request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/directory?${params}`)
  },
  createInvitation(workspaceId: string, options: InvitationOptions = DEFAULT_INVITATION_OPTIONS): Promise<CreatedInvitation> {
    return request('POST', `/api/workspaces/${encodeURIComponent(workspaceId)}/invitations`, {
      body: createInvitationBody(options),
    })
  },
  acceptInvitation(token: string): Promise<AcceptedInvitation> {
    return request('POST', '/api/invitations/accept', { body: { token: token.trim() } })
  },
  openDm(participantId: string): Promise<Room> {
    // The backend intentionally creates these in the default workspace.
    return request('POST', `/api/dm/${encodeURIComponent(participantId)}`)
  },
  addRoomMember(roomId: string, participantId: string): Promise<unknown> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/members`, {
      body: { participant_id: participantId },
    })
  },
}
