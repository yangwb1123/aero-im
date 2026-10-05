// Access-token rotation used by the WebSocket reconnect path. Dependencies are
// injected to keep this leaf module independent from the shared UI context.

export async function refreshWsAccessToken(api, auth, state) {
  // `POST /api/auth/refresh` always rotates: the server blacklists the presented
  // refresh token inside the rotation transaction and treats a later
  // re-presentation as a stolen-credential replay, which past a short grace
  // window revokes the whole session family. A reconnect that races a REST 401
  // replay must therefore ride the same rotation instead of issuing its own,
  // so callers that already own a single-flight rotation hand it in here.
  if (typeof state.rotateShared === 'function') {
    const access = await state.rotateShared();
    if (typeof access === 'string' && access) return access;
    throw new Error('refresh session unavailable');
  }

  const expectedRefresh = auth.getRefresh();
  const expectedParticipant = state.me?.id;
  if (!expectedRefresh || !expectedParticipant) throw new Error('refresh session unavailable');

  const session = await api.refresh(expectedRefresh);
  // A logout/account switch may race the request. Never let an old account's
  // rotation response overwrite the new account's local session.
  if (auth.getRefresh() !== expectedRefresh || state.me?.id !== expectedParticipant) {
    throw new Error('refresh session changed');
  }
  if (!session?.access_token || !session?.refresh_token
    || session?.participant?.id !== expectedParticipant) {
    throw new Error('invalid refresh response');
  }
  auth.setSession(session.access_token, session.refresh_token, expectedParticipant);
  return session.access_token;
}
