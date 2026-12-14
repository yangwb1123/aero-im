CREATE INDEX IF NOT EXISTS streams_public_live_catalog_idx
    ON streams (started_at DESC NULLS LAST, id DESC)
    WHERE status = 'live' AND room_id IS NULL;
