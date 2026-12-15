-- Use the same lock as holdIAMConfiguration, including for application-role
-- writes outside the controller. A fixed snapshot could miss a committed
-- takeover or grant even after the lock is acquired.
CREATE FUNCTION occ.lock_scim_group_ownership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lock_key bigint := hashtextextended('occ:iam-configuration', 0);
BEGIN
  IF current_setting('transaction_isolation') IN ('repeatable read', 'serializable') THEN
    RAISE EXCEPTION 'Group ownership requires a current snapshot' USING ERRCODE='55000';
  END IF;
  IF TG_TABLE_NAME = 'scim_groups' THEN
    PERFORM pg_advisory_xact_lock(lock_key);
  ELSE
    PERFORM pg_advisory_xact_lock_shared(lock_key);
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER lock_scim_group_ownership BEFORE INSERT ON occ.scim_groups
FOR EACH ROW EXECUTE FUNCTION occ.lock_scim_group_ownership();
--> statement-breakpoint
-- PostgreSQL runs these before guard_local_group_membership in name order.
-- Directory triggers run as the table owner and maintain their own membership edges.
CREATE TRIGGER coordinate_local_group_insert BEFORE INSERT ON occ.iam_group_memberships
FOR EACH ROW WHEN (NEW.namespace_id IS NULL AND pg_has_role('occ_app', 'USAGE'))
EXECUTE FUNCTION occ.lock_scim_group_ownership();
--> statement-breakpoint
CREATE TRIGGER coordinate_local_group_delete BEFORE DELETE ON occ.iam_group_memberships
FOR EACH ROW WHEN (OLD.namespace_id IS NULL AND pg_has_role('occ_app', 'USAGE'))
EXECUTE FUNCTION occ.lock_scim_group_ownership();
