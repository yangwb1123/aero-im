import { isDate, isUlid } from '../../core/api/validation'
import type { ParticipantCard } from './api'

const fields = ['title', 'pronouns', 'timezone', 'phone', 'status_text', 'status_emoji'] as const
const allowed = new Set<string>(['participant_id', 'display_name', 'kind', ...fields, 'status_expires_at', 'updated_at'])
const optionalField = (value: unknown): boolean => value === null || (typeof value === 'string' && [...value].length <= 128)

export function participantCard(value: unknown, subject: string): ParticipantCard {
  if (!isUlid(subject) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('身份详情响应无效')
  const row = value as Record<string, unknown>
  if (row.participant_id !== subject || typeof row.display_name !== 'string' || !row.display_name.trim()
    || new TextEncoder().encode(row.display_name).length > 512 || typeof row.kind !== 'string' || !['human', 'bot', 'agent'].includes(row.kind)
    || !fields.every((field) => optionalField(row[field])) || Object.keys(row).some((field) => !allowed.has(field))
    || (row.updated_at !== null && !isDate(row.updated_at)) || (row.status_expires_at !== null && !isDate(row.status_expires_at))) {
    throw new Error('身份详情归属、字段或预算无效；不显示额外账户信息')
  }
  return row as unknown as ParticipantCard
}

export function statusActive(card: ParticipantCard, now: number): boolean {
  return card.status_expires_at === null || Date.parse(card.status_expires_at) > now
}
