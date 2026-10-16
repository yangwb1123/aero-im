-- Login-session delivery LKG, separate from the legacy participant/room table.
-- NEVER copy a participant cursor: another login has not applied that prefix.
-- Session identity comes from the verified JWT/socket, never a client-selected id.
-- This is not a device identifier, membership epoch, or complete mutation log.

CREATE UNIQUE INDEX IF NOT EXISTS auth_sessions_id_participant_unique
    ON auth_sessions (id, participant_id);

CREATE TABLE IF NOT EXISTS session_delivery_cursors (
    participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    last_delivered_message_id uuid NOT NULL,
    last_delivery_ordinal bigint NOT NULL CHECK (last_delivery_ordinal > 0),
    last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (participant_id, session_id, room_id),
    FOREIGN KEY (session_id, participant_id)
        REFERENCES auth_sessions(id, participant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS session_delivery_cursors_session_idx
    ON session_delivery_cursors (session_id);
CREATE INDEX IF NOT EXISTS session_delivery_cursors_room_idx
    ON session_delivery_cursors (room_id);

-- Revocation and cursor erasure commit together. ACK writers take the session
-- row lock before touching its cursors, so a delayed writer cannot resurrect
-- the private LKG after revocation. Refresh-in-place changes token_hash, not
-- revoked_at, and must retain the original login session's cursor.
CREATE OR REPLACE FUNCTION aero_purge_revoked_session_delivery_cursors()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM session_delivery_cursors WHERE session_id = NEW.id;
    RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS session_delivery_cursor_revoke ON auth_sessions;
CREATE TRIGGER session_delivery_cursor_revoke
    AFTER UPDATE OF revoked_at ON auth_sessions
    FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL)
    EXECUTE FUNCTION aero_purge_revoked_session_delivery_cursors();
