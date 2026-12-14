-- Track the original gateway sockets for calls using the new direct-call
-- protocol. Legacy calls and SFU legs keep their existing lifecycle.
CREATE TABLE IF NOT EXISTS direct_call_ownership (
    call_id             UUID        PRIMARY KEY REFERENCES call_sessions(id) ON DELETE CASCADE,
    callee_id           UUID        NOT NULL,
    caller_socket_id    UUID        NOT NULL,
    start_request_id    UUID        NOT NULL,
    callee_socket_id    UUID,
    accept_request_id   UUID,
    ring_expires_at     TIMESTAMPTZ NOT NULL,
    caller_expires_at   TIMESTAMPTZ NOT NULL,
    callee_expires_at   TIMESTAMPTZ,
    next_check_at       TIMESTAMPTZ,
    FOREIGN KEY (call_id, callee_id)
        REFERENCES call_participants(call_id, participant_id) ON DELETE CASCADE,
    UNIQUE (caller_socket_id, start_request_id),
    CHECK (caller_socket_id <> callee_socket_id),
    CHECK ((callee_socket_id IS NULL) = (accept_request_id IS NULL)),
    CHECK ((callee_socket_id IS NULL) = (callee_expires_at IS NULL))
);

CREATE INDEX IF NOT EXISTS direct_call_ownership_due_idx
    ON direct_call_ownership (next_check_at, call_id)
    WHERE next_check_at IS NOT NULL;

-- The terminal update and this relay item are committed together. Store only
-- control state here; SDP and ICE are transient signaling.
CREATE TABLE IF NOT EXISTS direct_call_terminal_outbox (
    call_id       UUID        PRIMARY KEY REFERENCES direct_call_ownership(call_id) ON DELETE CASCADE,
    available_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    claim_id      UUID,
    claim_until   TIMESTAMPTZ,
    attempts      INTEGER     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    delivered_at  TIMESTAMPTZ,
    dead_at       TIMESTAMPTZ,
    CHECK ((claim_id IS NULL) = (claim_until IS NULL)),
    CHECK (delivered_at IS NULL OR dead_at IS NULL)
);

CREATE INDEX IF NOT EXISTS direct_call_terminal_outbox_due_idx
    ON direct_call_terminal_outbox (available_at, call_id)
    WHERE delivered_at IS NULL AND dead_at IS NULL;
