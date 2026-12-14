-- Existing managed calls can drain their previously admitted legs. New calls
-- require a socket lease for every live leg from the initial transaction.
ALTER TABLE managed_group_calls
    ADD COLUMN IF NOT EXISTS lease_required BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS control_aggregate_id UUID,
    ADD COLUMN IF NOT EXISTS control_version BIGINT NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS managed_group_control_aggregate_idx
    ON managed_group_calls (control_aggregate_id) WHERE control_aggregate_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS managed_group_socket_leases (
    call_id UUID NOT NULL REFERENCES managed_group_calls(call_id) ON DELETE CASCADE,
    participant_id UUID NOT NULL,
    socket_id UUID NOT NULL,
    leg_generation BIGINT NOT NULL CHECK (leg_generation > 0),
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (call_id, participant_id),
    FOREIGN KEY (call_id, participant_id)
        REFERENCES call_participants (call_id, participant_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS managed_group_socket_leases_due_idx
    ON managed_group_socket_leases (expires_at, call_id, participant_id);

-- The prior validated set is a subset of the new predicate. PostgreSQL still
-- checks new writes while NOT VALID avoids scanning historical message rows.
ALTER TABLE event_outbox DROP CONSTRAINT IF EXISTS event_outbox_kind_check;
ALTER TABLE event_outbox ADD CONSTRAINT event_outbox_kind_check
    CHECK (event_kind IN ('message', 'edited', 'deleted', 'notify', 'reaction', 'canvas_op', 'recalled', 'call_control')) NOT VALID;
