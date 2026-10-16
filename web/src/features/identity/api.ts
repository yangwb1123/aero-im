import { request } from '../../core/api/http'

export interface ParticipantCard {
  participant_id: string
  display_name: string
  kind: 'human' | 'bot' | 'agent'
  title: string | null
  pronouns: string | null
  timezone: string | null
  phone: string | null
  status_text: string | null
  status_emoji: string | null
  status_expires_at: string | null
  updated_at: string | null
}
export const identityApi = {
  participantCard(participant: string, signal?: AbortSignal): Promise<ParticipantCard> {
    return request('GET', `/api/participants/${encodeURIComponent(participant)}/card`, { signal, maxResponseBytes: 8192 })
  },
}
