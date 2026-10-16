-- Volatile application cache instances, NOT devices or persistent body caches.
-- No legacy/session floor is imported. Deploy only in an authorized drain/window;
-- idempotent DDL is not a promise of safety alongside live cursor writers.
CREATE TABLE IF NOT EXISTS delivery_cache_instances (
    id uuid PRIMARY KEY,
    participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    session_id uuid NOT NULL,
    registration_operation uuid NOT NULL,
    credential_sha256 bytea NOT NULL CHECK (octet_length(credential_sha256) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (participant_id, session_id, registration_operation),
    UNIQUE (id, participant_id, session_id),
    FOREIGN KEY (session_id, participant_id)
        REFERENCES auth_sessions(id, participant_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS cache_delivery_cursors (
    participant_id uuid NOT NULL,
    session_id uuid NOT NULL,
    cache_id uuid NOT NULL,
    room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    last_delivered_message_id uuid NOT NULL,
    last_delivery_ordinal bigint NOT NULL CHECK (last_delivery_ordinal > 0),
    last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (participant_id, session_id, cache_id, room_id),
    FOREIGN KEY (cache_id, participant_id, session_id)
        REFERENCES delivery_cache_instances(id, participant_id, session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cache_delivery_cursors_room_idx ON cache_delivery_cursors(room_id);
CREATE INDEX IF NOT EXISTS delivery_cache_instances_session_idx ON delivery_cache_instances(session_id);
-- This separate additive trigger leaves the original session protocol intact.
CREATE OR REPLACE FUNCTION aero_purge_revoked_delivery_caches()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM delivery_cache_instances WHERE session_id = NEW.id;
    RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS delivery_cache_revoke ON auth_sessions;
CREATE TRIGGER delivery_cache_revoke AFTER UPDATE OF revoked_at ON auth_sessions
    FOR EACH ROW WHEN (NEW.revoked_at IS NOT NULL)
    EXECUTE FUNCTION aero_purge_revoked_delivery_caches();
