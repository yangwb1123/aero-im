import { request } from '../../core/api/http'
import type { Message } from '../../core/api/types'
export type SearchMode = 'fts' | 'hybrid' | 'vector'
export interface SearchResponse { results: Array<{ score: number; message: Message }> }
export interface AiAnswer { answer: string; citations: string[] }
export const researchApi = {
  searchRoom(roomId: string, query: string, mode: SearchMode, operationId: string): Promise<SearchResponse> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/search`, {
      headers: { 'Idempotency-Key': operationId },
      body: { query: query.trim(), mode, limit: 30 },
    })
  },
  summarizeRoom(roomId: string, operationId: string): Promise<{ summary: string }> {
    return request('POST', '/api/ai/summarize', {
      headers: { 'Idempotency-Key': operationId }, body: { room_id: roomId, last_n: 50 },
    })
  },
  askRoom(roomId: string, question: string, operationId: string): Promise<AiAnswer> {
    return request('POST', '/api/ai/ask', {
      headers: { 'Idempotency-Key': operationId }, body: { room_id: roomId, question: question.trim(), k: 8, agentic: false },
    })
  },
}
