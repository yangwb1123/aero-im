ALTER TABLE streams
    ADD COLUMN IF NOT EXISTS creator_request_id UUID,
    ADD COLUMN IF NOT EXISTS creator_request_fingerprint BYTEA;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'streams'::regclass AND conname = 'streams_creator_request_shape'
    ) THEN
        ALTER TABLE streams ADD CONSTRAINT streams_creator_request_shape
            CHECK ((creator_request_id IS NULL) = (creator_request_fingerprint IS NULL)
                AND (creator_request_id IS NULL
                    OR (room_id IS NULL AND octet_length(creator_request_fingerprint) = 32)));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS streams_owner_creator_request_idx
    ON streams (owner_id, creator_request_id)
    WHERE creator_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS streams_owner_unbound_created_idx
    ON streams (owner_id, created_at DESC, id DESC)
    WHERE room_id IS NULL;
