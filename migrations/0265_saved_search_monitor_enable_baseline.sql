-- Establish the monitor floor in the transaction that enables it. This
-- trigger runs after saved_search_write_fence_trigger, which sets the enable
-- timestamp while checking current workspace access.
CREATE OR REPLACE FUNCTION saved_search_monitor_initialize_baseline()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT NEW.notify_new THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF OLD.notify_new AND OLD.monitor_enabled_at IS NOT NULL THEN
            RETURN NEW;
        END IF;
    END IF;

    -- Only messages created strictly after enablement are new. The greatest
    -- UUID excludes every message at the exact timestamp in tuple comparisons.
    NEW.monitor_floor_at := NEW.monitor_enabled_at;
    NEW.monitor_floor_message_id := 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid;
    NEW.monitor_cursor_at := NEW.monitor_floor_at;
    NEW.monitor_cursor_message_id := NEW.monitor_floor_message_id;
    RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS saved_search_z_monitor_initialize_baseline ON saved_searches;
CREATE TRIGGER saved_search_z_monitor_initialize_baseline
    BEFORE INSERT OR UPDATE OF notify_new ON saved_searches
    FOR EACH ROW
    EXECUTE FUNCTION saved_search_monitor_initialize_baseline();

-- Preserve floors already established under the old policy. Enabled monitors
-- awaiting their first worker run still have their original enable timestamp.
UPDATE saved_searches
   SET monitor_floor_at = monitor_enabled_at,
       monitor_floor_message_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid,
       monitor_cursor_at = monitor_enabled_at,
       monitor_cursor_message_id = 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid
 WHERE notify_new
   AND monitor_enabled_at IS NOT NULL
   AND monitor_cursor_at IS NULL;
