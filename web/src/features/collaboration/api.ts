import { request } from '../../core/api/http'
import { isId } from './contracts'

export interface RoomMemberIdentity { id: string; display_name: string }
export interface RoomMemberPage { room_id: string; members: RoomMemberIdentity[]; next_after: string | null }
/** Validate even mocked/late adapter results before they can populate a picker. */
export function checkedMemberPage(value: RoomMemberPage, roomId: string, after: string | null): RoomMemberPage {
  if (!value || value.room_id !== roomId || !Array.isArray(value.members) || value.members.length > 30
    || !value.members.every((member, index, rows) => member && isId(member.id)
      && (after === null || member.id > after) && (index === 0 || member.id > rows[index - 1].id)
      && typeof member.display_name === 'string' && [...member.display_name].length <= 80
      && Object.keys(member).every((key) => key === 'id' || key === 'display_name'))
    || !(value.next_after === null || (isId(value.next_after) && value.next_after === value.members.at(-1)?.id))) {
    throw new Error('房间成员页无效或来自其他房间，请重新读取')
  }
  return { room_id: roomId, members: value.members.map(({ id, display_name }) => ({ id, display_name })), next_after: value.next_after }
}

export type TaskStatus = 'open' | 'in_progress' | 'done'
export interface Task {
  id: string; room_id: string; creator_id: string; title: string; status: TaskStatus
  assignee_id?: string; source_message_id?: string; due_at?: string
  created_at: string; updated_at: string
}
export interface Poll {
  id: string; room_id: string; created_by: string; question: string; options: string[]
  multi: boolean; anonymous: boolean; closed_at: string | null; created_at: string
}
export interface PollDetail { poll: Poll; counts: number[]; total: number; voted: boolean; anonymous: boolean; my_option_idxs: number[] }
export interface ActionItemsPreview { action_items: string; citations: string[] }
export interface VoteResult { poll_id: string; counts: number[]; total: number; voted: boolean }
export interface CloseResult { poll_id: string; closed: boolean }
export interface TaskInput { title: string; assignee_id?: string; source_message_id?: string; due_at?: string }
export interface TaskEditPatch {
  title?: string; assignee_id?: string; clear_assignee?: true; due_at?: string; clear_due_at?: true
}
export interface PollInput { question: string; options: string[]; multi: boolean; anonymous: boolean }
const roomPath = (id: string): string => `/api/rooms/${encodeURIComponent(id)}`
const pollPath = (id: string): string => `/api/polls/${encodeURIComponent(id)}`
export const collaborationApi = {
  listRoomMembers(roomId: string, after: string | null, signal: AbortSignal): Promise<RoomMemberPage> {
    const query = new URLSearchParams({ picker: 'true', limit: '30' })
    if (after !== null) query.set('after', after)
    return request('GET', `${roomPath(roomId)}/members/list?${query}`, { signal, maxResponseBytes: 32 * 1024 })
  },
  listTasks(roomId: string): Promise<Task[]> { return request('GET', `${roomPath(roomId)}/tasks`) },
  createTask(roomId: string, input: TaskInput, operationId: string): Promise<Task> {
    return request('POST', `${roomPath(roomId)}/tasks`, { body: { ...input, client_create_id: operationId } })
  },
  updateTask(taskId: string, input: TaskEditPatch & { status?: TaskStatus; expected_updated_at?: string }): Promise<Task> {
    return request('PATCH', `/api/tasks/${encodeURIComponent(taskId)}`, { body: input })
  },
  deleteTask(taskId: string): Promise<void> { return request('DELETE', `/api/tasks/${encodeURIComponent(taskId)}`) },
  extractActionItems(roomId: string, operationId: string): Promise<ActionItemsPreview> {
    return request('POST', `${roomPath(roomId)}/action-items?persist=false`, {
      headers: { 'Idempotency-Key': operationId }, body: { k: 20 },
    })
  },
  confirmTaskBatch(roomId: string, titles: string[], operationId: string): Promise<{ room_id: string; task_ids: string[] }> {
    return request('POST', `${roomPath(roomId)}/tasks/batch`, { body: { titles, client_create_id: operationId } })
  },
  listPolls(roomId: string): Promise<Poll[]> { return request('GET', `${roomPath(roomId)}/polls`) },
  createPoll(roomId: string, input: PollInput, operationId: string): Promise<Poll> {
    return request('POST', `${roomPath(roomId)}/polls`, { body: { ...input, client_create_id: operationId } })
  },
  pollDetail(pollId: string): Promise<PollDetail> { return request('GET', pollPath(pollId)) },
  votePoll(pollId: string, options: number[]): Promise<VoteResult> {
    return request('POST', `${pollPath(pollId)}/vote`, { body: { option_idxs: options } })
  },
  closePoll(pollId: string): Promise<CloseResult> { return request('POST', `${pollPath(pollId)}/close`) },
}
