import { request } from '../../core/api/http'
import type { Participant } from '../../core/api/types'
export interface ProfileFields { title: string | null; pronouns: string | null; timezone: string | null; phone: string | null; status_text: string | null }
export interface Profile extends ProfileFields { participant_id: string; status_emoji?: string | null; status_expires_at?: string | null; updated_at: string | null }
export const profileApi = {
  getMyProfile(): Promise<Profile> { return request('GET', '/api/me/profile') },
  replaceMyProfile(fields: ProfileFields): Promise<Profile> { return request('PUT', '/api/me/profile', { body: fields }) },
  updateMyIdentity(displayName: string, avatarUrl: string | null): Promise<Participant> {
    return request('PATCH', '/api/me', { body: { display_name: displayName, avatar_url: avatarUrl } })
  },
  updateMyStatus(text: string | null, emoji: string | null, expiresInMins: number | null): Promise<Profile> {
    return request('PATCH', '/api/me/profile/status', { body: { status_text: text, status_emoji: emoji, expires_in_mins: expiresInMins } })
  },
}
