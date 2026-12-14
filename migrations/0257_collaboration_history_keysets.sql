-- Room-scoped task and poll history both move backward over a strict keyset.
-- Preserve their existing indexes for status/assignee queries and vote tallies.
CREATE INDEX IF NOT EXISTS tasks_room_history_idx ON tasks (room_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS polls_room_history_idx ON polls (room_id, created_at DESC, id DESC);
