-- Stable, actor/room-scoped task and poll creation. Keep receipts after a
-- resource is deleted so a delayed retry cannot recreate the deleted object.
CREATE TABLE IF NOT EXISTS collaboration_create_receipts (
    participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
    room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    resource_kind text NOT NULL CHECK (resource_kind IN ('task', 'poll')),
    client_create_id uuid NOT NULL,
    request_fingerprint text NOT NULL CHECK (length(request_fingerprint) = 64),
    resource_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (participant_id, room_id, resource_kind, client_create_id)
);
-- resource_id intentionally has no FK: deletion must not erase replay history.

-- Legacy AI-persist receipts keep their first-result replay semantics. Explicit
-- user-confirmed batches additionally reject reuse with a different title list.
ALTER TABLE task_action_item_batches
    ADD COLUMN IF NOT EXISTS request_fingerprint text
    CHECK (request_fingerprint IS NULL OR length(request_fingerprint) = 64);
