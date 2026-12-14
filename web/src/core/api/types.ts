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

export interface RevokeOtherSessionsResponse { revoked_count: number }

export interface Room {
  id: string
  name?: string | null
  kind?: string
  workspace_id?: string | null
  topic?: string | null
}

/** Unknown block fields remain opaque at the transport boundary. Renderers narrow them. */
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
  expires_at?: string | null
  /** Local projection after a successful scoped history read omitted this row. */
  cache_unavailable?: true
  reply_to?: string | null
  version?: number
  delivery_ordinal?: number
  client_message_id?: string
  delivery_status?: 'sending' | 'waiting' | 'retrying' | 'failed'
  failure_message?: string | null
}

export interface PresenceFrame { type: 'presence'; room_id?: string; online?: string[] }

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

export interface CanvasOperationPage { canvas_id: string; since: number; ops: CanvasOperation[] }

export type WorkspaceRole = 'owner' | 'admin' | 'member' | 'guest'

export interface Workspace { id: string; name: string; slug: string; created_by?: string | null }

export interface WorkspaceMember {
  workspace_id: string
  participant_id: string
  role: WorkspaceRole
}

export interface DirectoryEntry {
  participant_id: string
  display_name: string
  kind: string
  title?: string | null
  pronouns?: string | null
  timezone?: string | null
}

export interface CreatedInvitation {
  id: string
  token: string
  invite_url: string
  expires_at: string
}

export type FileKind = 'image' | 'video' | 'audio' | 'document' | 'other'

export interface UploadedBlob {
  id: string
  name: string
  size: number
  kind: FileKind
  workspace_id: string
  residency_scoped: boolean
  message_attachment_eligible: boolean
}

export interface AcceptedInvitation {
  workspace_id: string
  role: WorkspaceRole
  already_accepted: boolean
  membership_created: boolean
  membership_active: boolean
}
