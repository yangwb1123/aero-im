let active: { participantId: string } | null = null

/** One application/account per window; not a replacement for server authorization. */
export function bindAccountScope(participantId: string): () => void {
  const scope = { participantId }
  active = scope
  return () => { if (active === scope) active = null }
}
export function requestAccount(storedParticipantId: string | null): string | null {
  return active?.participantId ?? storedParticipantId
}

/** Defensive identity consistency only. JWT signatures are verified by the server. */
export function tokenMatchesAccount(token: string | null, participantId: string | null): boolean {
  if (!token || !participantId) return true
  const parts = token.split('.')
  if (parts.length !== 3) return true // PATs/legacy test transports are opaque.
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown }
    return typeof payload.sub !== 'string' || payload.sub === participantId
  } catch { return true } // Malformed tokens remain the auth extractor's responsibility.
}
