import { request } from '../../core/api/http'
import { isDate, isUlid } from '../../core/api/validation'
import type { Room } from '../../core/api/types'

export const VISIBLE_CHANNELS = 50
export const MAX_CHANNEL_QUERY_CHARS = 128
type PublicChannel = Room & { workspace_id: string; kind: 'channel' }

interface RequestSummary {
  id: string
  status: 'pending' | 'approved' | 'denied'
  created_at: string
  decided_at: string | null
}

export interface OwnJoinStatus {
  workspace_id: string
  room_id: string
  is_member: boolean
  request: RequestSummary | null
}

const isId = (value: unknown): value is string => isUlid(value) && value[0] <= '7'

export function channelId(input: string): string {
  const value = input.trim().toUpperCase()
  if (!isId(value)) throw new Error('请输入完整的 26 位频道 ID。')
  return value
}

export function channelQuery(input: string): string {
  const value = input.trim()
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value) || Array.from(value).length > MAX_CHANNEL_QUERY_CHARS) {
    throw new Error(`频道名称最多 ${MAX_CHANNEL_QUERY_CHARS} 个字符，且不能包含控制字符。`)
  }
  return value
}

function channelList(value: unknown, workspace: string): PublicChannel[] {
  if (!Array.isArray(value) || value.length > VISIBLE_CHANNELS + 1) throw new Error('公开频道响应格式无效')
  const seen = new Set<string>()
  for (const row of value as PublicChannel[]) {
    if (!row || !isId(row.id) || row.workspace_id !== workspace || row.kind !== 'channel' || seen.has(row.id)
      || (row.name !== null && (typeof row.name !== 'string' || row.name.length > 512))) {
      throw new Error('公开频道响应或工作区归属无效')
    }
    seen.add(row.id)
  }
  return value as PublicChannel[]
}

function ownStatus(value: unknown, workspace: string, room: string): OwnJoinStatus {
  const status = value as OwnJoinStatus | null
  if (!status || status.workspace_id !== workspace || status.room_id !== room || typeof status.is_member !== 'boolean') {
    throw new Error('频道申请响应或工作区归属无效')
  }
  const row = status.request
  if (row !== null && (!row || !isId(row.id) || !isDate(row.created_at)
    || !['pending', 'approved', 'denied'].includes(row.status)
    || (row.decided_at !== null && (row.status === 'pending' || !isDate(row.decided_at))))) {
    throw new Error('频道申请状态无效')
  }
  return status
}

function ownPath(workspace: string, room: string): string {
  return `/api/workspaces/${encodeURIComponent(workspace)}/channel-join-requests/${encodeURIComponent(room)}`
}

export const channelDiscoveryApi = {
  async list(workspace: string, query: string, signal: AbortSignal): Promise<PublicChannel[]> {
    const path = `/api/workspaces/${encodeURIComponent(workspace)}/channels`
    const params = new URLSearchParams({ limit: String(VISIBLE_CHANNELS + 1) })
    if (query) params.set('q', query)
    return channelList(await request('GET', `${path}?${params}`, { signal, maxResponseBytes: 64 * 1024 }), workspace)
  },
  async join(room: string, signal: AbortSignal): Promise<void> {
    const response = await request<{ joined?: boolean } | null>('POST', `/api/rooms/${encodeURIComponent(room)}/join`, {
      signal, maxResponseBytes: 8192,
    })
    if (response?.joined !== true) throw new Error('服务端未确认加入频道')
  },
  async status(workspace: string, room: string, signal: AbortSignal): Promise<OwnJoinStatus> {
    return ownStatus(await request('GET', ownPath(workspace, room), { signal, maxResponseBytes: 8192 }), workspace, room)
  },
  async apply(workspace: string, room: string, previousRequestId: string | null, signal: AbortSignal): Promise<OwnJoinStatus> {
    const response = await request('POST', ownPath(workspace, room), {
      body: { previous_request_id: previousRequestId }, signal, maxResponseBytes: 8192,
    })
    const status = ownStatus(response, workspace, room)
    if (!status.is_member && !status.request) throw new Error('服务端未确认申请状态')
    return status
  },
}
