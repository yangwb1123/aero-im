-- Session delivery barriers certify one continuous eligibility incarnation.
-- Additive only: retain all existing floors; these opaque UUIDs are equality
-- tokens, not clocks, device identities or client-provided ACK fields.
-- Apply/reapply only after draining writers in an authorized maintenance window.
ALTER TABLE room_members ADD COLUMN IF NOT EXISTS delivery_incarnation uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE workspace_members ADD COLUMN IF NOT EXISTS delivery_access_epoch uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS delivery_policy_epoch uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE participants ADD COLUMN IF NOT EXISTS delivery_security_epoch uuid NOT NULL DEFAULT gen_random_uuid();

-- BEFORE STATEMENT, before child tuple locks. Existing UPDATE/DELETE governance
-- fences remain intact. TOTP INSERT and deactivation DELETE need the same order
-- now that their row hooks rotate a parent stamp. Multi-statement SQL writers
-- must still enter aero_lock_all_membership_governance before explicit locks.
DROP TRIGGER IF EXISTS delivery_deactivation_statement_fence ON workspace_deactivations;
CREATE TRIGGER delivery_deactivation_statement_fence BEFORE INSERT OR DELETE ON workspace_deactivations
FOR EACH STATEMENT EXECUTE FUNCTION membership_governance_statement_fence();
DROP TRIGGER IF EXISTS delivery_totp_insert_fence ON totp_secrets;
CREATE TRIGGER delivery_totp_insert_fence BEFORE INSERT ON totp_secrets
FOR EACH STATEMENT EXECUTE FUNCTION channel_effective_identity_statement_fence();

CREATE OR REPLACE FUNCTION delivery_eligibility_seed_or_rotate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'room_members' THEN
        -- A real INSERT (including explicit old values from an old writer) is a
        -- new incarnation. ON CONFLICT DO NOTHING does not replace an old row.
        IF TG_OP = 'INSERT' THEN
            NEW.delivery_incarnation := gen_random_uuid();
        ELSIF NEW.room_id IS DISTINCT FROM OLD.room_id
           OR NEW.participant_id IS DISTINCT FROM OLD.participant_id THEN
            NEW.delivery_incarnation := gen_random_uuid();
        END IF;
    ELSIF TG_TABLE_NAME = 'workspace_members' THEN
        IF TG_OP = 'INSERT' THEN
            NEW.delivery_access_epoch := gen_random_uuid();
        END IF;
    ELSIF TG_TABLE_NAME = 'workspaces' THEN
        IF TG_OP = 'INSERT' OR NEW.require_2fa IS DISTINCT FROM OLD.require_2fa THEN
            NEW.delivery_policy_epoch := gen_random_uuid();
        END IF;
    ELSIF TG_TABLE_NAME = 'participants' THEN
        IF TG_OP = 'INSERT' OR NEW.kind IS DISTINCT FROM OLD.kind
           OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
            NEW.delivery_security_epoch := gen_random_uuid();
        END IF;
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS delivery_room_incarnation ON room_members;
CREATE TRIGGER delivery_room_incarnation BEFORE INSERT OR UPDATE OF room_id, participant_id ON room_members
FOR EACH ROW EXECUTE FUNCTION delivery_eligibility_seed_or_rotate();
DROP TRIGGER IF EXISTS delivery_workspace_incarnation ON workspace_members;
CREATE TRIGGER delivery_workspace_incarnation BEFORE INSERT ON workspace_members
FOR EACH ROW EXECUTE FUNCTION delivery_eligibility_seed_or_rotate();
DROP TRIGGER IF EXISTS delivery_workspace_policy ON workspaces;
CREATE TRIGGER delivery_workspace_policy BEFORE INSERT OR UPDATE OF require_2fa ON workspaces
FOR EACH ROW EXECUTE FUNCTION delivery_eligibility_seed_or_rotate();
DROP TRIGGER IF EXISTS delivery_participant_security ON participants;
CREATE TRIGGER delivery_participant_security BEFORE INSERT OR UPDATE OF kind, deleted_at ON participants
FOR EACH ROW EXECUTE FUNCTION delivery_eligibility_seed_or_rotate();

CREATE OR REPLACE FUNCTION delivery_deactivation_rotate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.workspace_id = OLD.workspace_id
       AND NEW.participant_id = OLD.participant_id THEN
        RETURN NULL;
    END IF;
    IF TG_OP <> 'INSERT' THEN
        UPDATE workspace_members SET delivery_access_epoch = gen_random_uuid()
         WHERE workspace_id = OLD.workspace_id AND participant_id = OLD.participant_id;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        UPDATE workspace_members SET delivery_access_epoch = gen_random_uuid()
         WHERE workspace_id = NEW.workspace_id AND participant_id = NEW.participant_id;
    END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS delivery_deactivation_epoch ON workspace_deactivations;
CREATE TRIGGER delivery_deactivation_epoch AFTER INSERT OR DELETE OR UPDATE OF workspace_id, participant_id ON workspace_deactivations
FOR EACH ROW EXECUTE FUNCTION delivery_deactivation_rotate();

CREATE OR REPLACE FUNCTION delivery_totp_rotate()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.participant_id = OLD.participant_id THEN
        IF NEW.activated IS DISTINCT FROM OLD.activated THEN
            UPDATE participants SET delivery_security_epoch = gen_random_uuid() WHERE id = NEW.participant_id;
        END IF;
    ELSE
        IF TG_OP <> 'INSERT' AND OLD.activated THEN
            UPDATE participants SET delivery_security_epoch = gen_random_uuid() WHERE id = OLD.participant_id;
        END IF;
        IF TG_OP <> 'DELETE' AND NEW.activated THEN
            UPDATE participants SET delivery_security_epoch = gen_random_uuid() WHERE id = NEW.participant_id;
        END IF;
    END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS delivery_totp_epoch ON totp_secrets;
CREATE TRIGGER delivery_totp_epoch AFTER INSERT OR DELETE OR UPDATE OF participant_id, activated ON totp_secrets
FOR EACH ROW EXECUTE FUNCTION delivery_totp_rotate();
