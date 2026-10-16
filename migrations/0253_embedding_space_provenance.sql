-- Unknown legacy vectors remain UNLABELLED, never guessed from dimension/model
-- env. New readers exclude them; opt-in, budgeted reindex is separate from DDL.
ALTER TABLE messages
    ADD COLUMN IF NOT EXISTS embedding_space TEXT,
    ADD COLUMN IF NOT EXISTS embedding_version INTEGER,
    ADD COLUMN IF NOT EXISTS embedding_input_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS embedding_write_id UUID;
ALTER TABLE messages_partitioned
    ADD COLUMN IF NOT EXISTS embedding_space TEXT,
    ADD COLUMN IF NOT EXISTS embedding_version INTEGER,
    ADD COLUMN IF NOT EXISTS embedding_input_sha256 TEXT,
    ADD COLUMN IF NOT EXISTS embedding_write_id UUID;

-- Stable first-job anchor. Retry/dead/sweep must not mint a new paid identity
-- for the same message version + original JSONB body + declared space.
ALTER TABLE ai_jobs ADD COLUMN IF NOT EXISTS embedding_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS ai_jobs_embedding_key_unique
    ON ai_jobs (embedding_key) WHERE embedding_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_jobs_embedding_target
    ON ai_jobs (target_id) WHERE kind = 'embed';
ALTER TABLE ai_jobs DROP CONSTRAINT IF EXISTS ai_jobs_embedding_key_check;
ALTER TABLE ai_jobs ADD CONSTRAINT ai_jobs_embedding_key_check CHECK (
    embedding_key IS NULL OR (kind = 'embed' AND embedding_key ~ '^[0-9a-f]{64}$')
);

CREATE OR REPLACE FUNCTION aero_message_embedding_provenance_guard()
RETURNS TRIGGER LANGUAGE plpgsql AS $fn$
BEGIN
    -- WHERE can be evaluated BEFORE a tuple-lock wait and is not guaranteed to
    -- run again when the locker rolls back without changing a tuple. This hook
    -- runs AFTER lock acquisition. Skip expired derived installs (not erasure,
    -- lifecycle/content mutations, or offline shadow reconciliation).
    IF COALESCE(pg_partition_root(TG_RELID), TG_RELID::regclass)
           = to_regclass(format('%I.messages', TG_TABLE_SCHEMA))
       AND NEW.expires_at IS NOT NULL AND NEW.expires_at <= clock_timestamp()
       AND NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
       AND NEW.blocks IS NOT DISTINCT FROM OLD.blocks AND NEW.version = OLD.version
       AND NEW.room_id = OLD.room_id AND NEW.sender_id = OLD.sender_id
       AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at
       AND NEW.recalled_at IS NOT DISTINCT FROM OLD.recalled_at
       AND ((NEW.embedding IS NOT NULL AND (
                NEW.embedding IS DISTINCT FROM OLD.embedding
                OR NEW.embedding_write_id IS DISTINCT FROM OLD.embedding_write_id))
            OR (NEW.searchable_text <> '' AND NEW.searchable_text COLLATE "C"
                IS DISTINCT FROM OLD.searchable_text COLLATE "C")) THEN
        RETURN NULL;
    END IF;
    IF NEW.blocks IS DISTINCT FROM OLD.blocks
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.searchable_text COLLATE "C" IS DISTINCT FROM OLD.searchable_text COLLATE "C"
       OR NEW.deleted_at IS NOT NULL OR NEW.recalled_at IS NOT NULL THEN
        NEW.embedding := NULL;
    END IF;
    -- A legacy worker may still write just embedding=$1. It must not inherit a
    -- newer worker's declaration. Identical vector bytes don't change retrieval.
    IF NEW.embedding IS NULL OR (
        NEW.embedding IS DISTINCT FROM OLD.embedding
        AND NEW.embedding_write_id IS NOT DISTINCT FROM OLD.embedding_write_id
    ) THEN
        NEW.embedding_space := NULL;
        NEW.embedding_version := NULL;
        NEW.embedding_input_sha256 := NULL;
        NEW.embedding_write_id := NULL;
    END IF;
    RETURN NEW;
END
$fn$;
DROP TRIGGER IF EXISTS message_embedding_provenance ON messages;
CREATE TRIGGER message_embedding_provenance BEFORE UPDATE ON messages
    FOR EACH ROW EXECUTE FUNCTION aero_message_embedding_provenance_guard();
DROP TRIGGER IF EXISTS message_embedding_provenance ON messages_partitioned;
CREATE TRIGGER message_embedding_provenance BEFORE UPDATE ON messages_partitioned
    FOR EACH ROW EXECUTE FUNCTION aero_message_embedding_provenance_guard();

ALTER TABLE messages DROP CONSTRAINT IF EXISTS message_embedding_provenance_complete;
ALTER TABLE messages ADD CONSTRAINT message_embedding_provenance_complete CHECK (
    (embedding_space IS NULL AND embedding_version IS NULL
     AND embedding_input_sha256 IS NULL AND embedding_write_id IS NULL)
    OR (embedding IS NOT NULL AND embedding_space IS NOT NULL
        AND octet_length(embedding_space) BETWEEN 1 AND 1024
        AND embedding_version IS NOT NULL AND embedding_version = version AND embedding_write_id IS NOT NULL
        AND embedding_input_sha256 IS NOT NULL
        AND embedding_input_sha256 COLLATE "C" = encode(sha256(convert_to(searchable_text, 'UTF8')), 'hex') COLLATE "C")
);
ALTER TABLE messages_partitioned DROP CONSTRAINT IF EXISTS message_embedding_provenance_complete;
ALTER TABLE messages_partitioned ADD CONSTRAINT message_embedding_provenance_complete CHECK (
    (embedding_space IS NULL AND embedding_version IS NULL
     AND embedding_input_sha256 IS NULL AND embedding_write_id IS NULL)
    OR (embedding IS NOT NULL AND embedding_space IS NOT NULL
        AND octet_length(embedding_space) BETWEEN 1 AND 1024
        AND embedding_version IS NOT NULL AND embedding_version = version AND embedding_write_id IS NOT NULL
        AND embedding_input_sha256 IS NOT NULL
        AND embedding_input_sha256 COLLATE "C" = encode(sha256(convert_to(searchable_text, 'UTF8')), 'hex') COLLATE "C")
);

-- The body digest in job bindings is a content derivative. GDPR/terminal purge
-- removes it too; legal-held, un-erased bodies retain their billing anchors.
-- No message row lock is acquired after an ai_jobs lock by the new index binder.
CREATE OR REPLACE FUNCTION aero_purge_embedding_job_bindings()
RETURNS TRIGGER LANGUAGE plpgsql AS $fn$
BEGIN
    -- Shadow reconciliation/parked rollback data cannot erase a live billing
    -- anchor. Resolve the canonical ROOT at execution time (also on partitions).
    IF COALESCE(pg_partition_root(TG_RELID), TG_RELID::regclass)
        IS DISTINCT FROM to_regclass(format('%I.messages', TG_TABLE_SCHEMA)) THEN
        RETURN NULL;
    END IF;
    IF NEW.deleted_at IS NOT NULL OR NEW.recalled_at IS NOT NULL
       OR (NEW.searchable_text = '' AND EXISTS (
           SELECT 1 FROM participants p WHERE p.id = NEW.sender_id AND p.deleted_at IS NOT NULL
       )) THEN
        UPDATE ai_jobs SET embedding_key = NULL,
            payload = payload - 'embedding_space' - 'embedding_body_sha256' - 'embedding_source_sha256'
         WHERE kind = 'embed' AND target_id = NEW.id AND embedding_key IS NOT NULL;
    END IF;
    RETURN NULL;
END
$fn$;
DROP TRIGGER IF EXISTS purge_embedding_job_bindings ON messages;
CREATE TRIGGER purge_embedding_job_bindings AFTER UPDATE OF blocks, deleted_at, recalled_at ON messages
    FOR EACH ROW EXECUTE FUNCTION aero_purge_embedding_job_bindings();
-- Shadow is not production. Installing the same lifecycle hook preserves the
-- contract after an authorized cutover; no table exchange is performed here.
DROP TRIGGER IF EXISTS purge_embedding_job_bindings ON messages_partitioned;
CREATE TRIGGER purge_embedding_job_bindings AFTER UPDATE OF blocks, deleted_at, recalled_at ON messages_partitioned
    FOR EACH ROW EXECUTE FUNCTION aero_purge_embedding_job_bindings();

CREATE OR REPLACE FUNCTION backfill_messages_partition(
    batch_size INT DEFAULT 5000,
    from_id UUID DEFAULT '00000000-0000-0000-0000-000000000000'
) RETURNS TABLE (rows_copied BIGINT, last_id UUID)
LANGUAGE plpgsql AS $fn$
BEGIN
    RETURN QUERY
    WITH batch AS (
        SELECT m.* FROM messages m WHERE m.id > from_id ORDER BY m.id LIMIT batch_size
    ), ins AS (
        INSERT INTO messages_partitioned (
            id, room_id, sender_id, blocks, reply_to, metadata, embedding,
            created_at, edited_at, deleted_at, searchable_text,
            mls_group_id, mls_epoch, mls_payload, expires_at, version,
            delivery_ordinal, recalled_at, recalled_by,
            embedding_space, embedding_version, embedding_input_sha256, embedding_write_id
        ) SELECT
            id, room_id, sender_id, blocks, reply_to, metadata, embedding,
            created_at, edited_at, deleted_at, searchable_text,
            mls_group_id, mls_epoch, mls_payload, expires_at, version,
            delivery_ordinal, recalled_at, recalled_by,
            embedding_space, embedding_version, embedding_input_sha256, embedding_write_id
        FROM batch ON CONFLICT DO NOTHING RETURNING id
    ) SELECT (SELECT count(*) FROM ins)::BIGINT,
             COALESCE((SELECT id FROM batch ORDER BY id DESC LIMIT 1), from_id);
END
$fn$;
COMMENT ON FUNCTION backfill_messages_partition(INT, UUID) IS
    'ADDITIVE prep only: includes embedding space/version/input/write fence (0253); '
    'existing shadow rows are not reconciled or swapped. Cutover still needs parity/gate/DBA.';
