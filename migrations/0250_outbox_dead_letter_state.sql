-- Dead-letter state for the two message-event queues.
--
-- A row is DEAD when:
--     published_at IS NULL AND (dead_at IS NOT NULL OR attempts >= 12)
--
-- `dead_at` is authoritative and is written only by `mark_failed`, i.e. exactly
-- once per *real* publish failure — which makes it immune to the alternative,
-- `attempts`, a lease-CLAIM counter that a crashed relay increments without ever
-- attempting a publish (twelve abandoned 30 s leases in ~6 minutes would otherwise
-- dead-letter a row that never failed once).
--
-- `attempts >= 12` remains as the liveness backstop and as the deploy-time
-- classifier for rows whose budget went to abandoned leases / client-retry storms;
-- the backfill below marks every such row so nothing is left unmarked at deploy.
--
-- Claim-path indexes: dead rows are `published_at IS NULL` with `available_at` in
-- the past, so before this migration they stayed resident in the pending indexes
-- and were re-walked by both relays on every 250 ms / batch-100 tick forever. The
-- replacements exclude them. `dead_at IS NULL` is a plain null test (trivially
-- provable as a partial-index predicate); `attempts < 12` MUST stay a LITERAL —
-- PostgreSQL cannot prove `attempts < $4` implies the index predicate, so a bind
-- parameter would silently lose these indexes under a generic plan.
--
-- `idx_event_outbox_aggregate_pending` (0163) is deliberately left alone: it is
-- shared with `pending_for_message` and is bounded by versions-per-message.
-- `event_outbox_message_delivery_ordinal_key` (0174, UNIQUE) must keep covering
-- dead rows to preserve uniqueness.
--
-- The two `*_dead` indexes match the operator ground-truth predicate exactly, so
-- the diagnostic query the runbook uses is an index scan and not a sequential scan
-- of the whole pending set.

ALTER TABLE event_outbox
    ADD COLUMN IF NOT EXISTS dead_at TIMESTAMPTZ;

ALTER TABLE message_side_effect_jobs
    ADD COLUMN IF NOT EXISTS dead_at TIMESTAMPTZ;

-- Backfill the derived predicate so nothing is left unmarked at deploy time.
UPDATE event_outbox
   SET dead_at = NOW()
 WHERE published_at IS NULL AND attempts >= 12 AND dead_at IS NULL;

UPDATE message_side_effect_jobs
   SET dead_at = NOW()
 WHERE completed_at IS NULL AND attempts >= 12 AND dead_at IS NULL;

DROP INDEX IF EXISTS idx_event_outbox_pending;
CREATE INDEX IF NOT EXISTS idx_event_outbox_claimable
    ON event_outbox (available_at, created_at, id)
    WHERE published_at IS NULL AND dead_at IS NULL AND attempts < 12;

DROP INDEX IF EXISTS idx_message_side_effect_jobs_pending;
CREATE INDEX IF NOT EXISTS idx_message_side_effect_jobs_claimable
    ON message_side_effect_jobs (available_at, created_at, id)
    WHERE completed_at IS NULL AND dead_at IS NULL AND attempts < 12;

-- The room-wide delivery-ordinal fence now skips dead rows too. Without this the
-- NOT EXISTS walks every dead row in the room on every candidate (O(D_room),
-- monotonic) instead of O(live rows).
DROP INDEX IF EXISTS idx_event_outbox_message_delivery_pending;
CREATE INDEX IF NOT EXISTS idx_event_outbox_message_delivery_claimable
    ON event_outbox (subject, delivery_ordinal)
    WHERE event_kind = 'message' AND delivery_ordinal IS NOT NULL
      AND published_at IS NULL AND dead_at IS NULL AND attempts < 12;

-- Ground-truth diagnostics: dead rows, oldest first.
CREATE INDEX IF NOT EXISTS idx_event_outbox_dead
    ON event_outbox (created_at)
    WHERE published_at IS NULL AND (dead_at IS NOT NULL OR attempts >= 12);

CREATE INDEX IF NOT EXISTS idx_message_side_effect_jobs_dead
    ON message_side_effect_jobs (created_at)
    WHERE completed_at IS NULL AND (dead_at IS NOT NULL OR attempts >= 12);