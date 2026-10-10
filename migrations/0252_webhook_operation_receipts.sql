-- Reuse the transaction-local intent receipt, not a second outbox/lease system.
-- Credential material is NEVER stored here. Replaying a hook creation returns
-- only its original ID; a lost one-time token/secret cannot be retrieved again.
ALTER TABLE collaboration_create_receipts
    DROP CONSTRAINT IF EXISTS collaboration_create_receipts_resource_kind_check;
ALTER TABLE collaboration_create_receipts
    ADD CONSTRAINT collaboration_create_receipts_resource_kind_check
    CHECK (resource_kind IN ('task', 'poll', 'webhook_incoming', 'webhook_outgoing', 'webhook_requeue'));
