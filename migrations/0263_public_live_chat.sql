-- Mark new public chat rows explicitly. Older rows have no public ordinal,
-- including chat sent while a stream was associated with a room.
ALTER TABLE streams
    ADD COLUMN IF NOT EXISTS last_public_chat_ordinal BIGINT NOT NULL DEFAULT 0
        CHECK (last_public_chat_ordinal >= 0);

ALTER TABLE stream_chat
    ADD COLUMN IF NOT EXISTS public_ordinal BIGINT,
    ADD COLUMN IF NOT EXISTS public_request_id UUID;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'stream_chat_public_projection'
           AND conrelid = 'stream_chat'::regclass
    ) THEN
        ALTER TABLE stream_chat ADD CONSTRAINT stream_chat_public_projection
            CHECK ((public_ordinal IS NULL) = (public_request_id IS NULL)
               AND (public_ordinal IS NULL OR public_ordinal > 0));
    END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS stream_chat_public_order_idx
    ON stream_chat (stream_id, public_ordinal)
    WHERE public_ordinal IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS stream_chat_public_requests_idx
    ON stream_chat (stream_id, sender_id, public_request_id)
    WHERE public_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS stream_chat_sender_recent_idx
    ON stream_chat (stream_id, sender_id, created_at DESC);
