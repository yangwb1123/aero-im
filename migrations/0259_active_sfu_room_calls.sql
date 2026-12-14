-- Keep active room discovery off the unbounded ended-call history.
CREATE INDEX IF NOT EXISTS call_sessions_active_sfu_room_idx
    ON call_sessions (room_id, started_at DESC, id DESC)
    WHERE mode = 'sfu' AND ended_at IS NULL;
