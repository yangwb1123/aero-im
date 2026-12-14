-- Calls created by the socket-owned group-control protocol. Existing SFU calls
-- retain the legacy protocol during deployment and in historical records.
CREATE TABLE IF NOT EXISTS managed_group_calls (
    call_id UUID PRIMARY KEY REFERENCES call_sessions(id) ON DELETE CASCADE
);
