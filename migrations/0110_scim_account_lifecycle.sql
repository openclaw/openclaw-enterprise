-- A source exposes its state to the controller, never its stored verifier.
ALTER TABLE occ.scim_sources
  ADD COLUMN groups_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN enrollment_blocked boolean NOT NULL DEFAULT true;
--> statement-breakpoint
CREATE UNIQUE INDEX scim_one_active_source ON occ.scim_sources (installation_id) WHERE enabled;
--> statement-breakpoint
-- Keep previously signed subjects, but retire credentials that could submit
-- unrelated externalId metadata under the old email-association contract.
ALTER TABLE occ.scim_sources DISABLE TRIGGER guard_scim_source;
--> statement-breakpoint
WITH changed AS (
  UPDATE occ.scim_sources
    SET identity_mode='reserved',token_digest=NULL,version=version+1,
        generation=generation+CASE WHEN token_digest IS NULL THEN 0 ELSE 1 END
    WHERE identity_mode='verified-email' OR (NOT enabled AND token_digest IS NOT NULL)
    RETURNING *
)
INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,resource_kind,resource_id,outcome,details)
SELECT 'aud_'||gen_random_uuid(),clock_timestamp(),'mutation',session_user,
       'authentication.scim.source.upgrade','installation',installation_id,'success',
       jsonb_build_object('sourceId',source_id,'version',version,'tokenGeneration',generation)
  FROM changed;
--> statement-breakpoint
ALTER TABLE occ.scim_sources ENABLE TRIGGER guard_scim_source;
--> statement-breakpoint
ALTER TABLE occ.scim_sources ADD CONSTRAINT scim_admission
  CHECK (identity_mode='reserved' AND (NOT enabled OR enrollment_blocked)
    AND (enabled OR (token_digest IS NULL AND NOT groups_enabled)));
--> statement-breakpoint
REVOKE ALL ON occ.scim_sources FROM occ_app;
--> statement-breakpoint
REVOKE ALL (installation_id,source_id,provider_id,identity_mode,enabled,version,generation,token_digest)
  ON occ.scim_sources FROM occ_app;
--> statement-breakpoint
CREATE VIEW occ.scim_source_status AS
  SELECT installation_id,source_id,provider_id,enabled,groups_enabled,enrollment_blocked,
         version,generation,token_digest IS NOT NULL AS token_active FROM occ.scim_sources;
--> statement-breakpoint
REVOKE ALL ON occ.scim_source_status FROM PUBLIC,occ_app;
--> statement-breakpoint
GRANT SELECT ON occ.scim_source_status TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.admit_scim_source(text,text,text,bytea) RETURNS TABLE (groups_enabled boolean)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT s.groups_enabled FROM occ.scim_sources s
   WHERE installation_id=$1 AND source_id=$2 AND provider_id=$3 AND enabled AND token_digest=$4
   FOR SHARE
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.admit_scim_source(text,text,text,bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.admit_scim_source(text,text,text,bytea) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.change_scim_source(inst text,src text,provider text,expected integer,operation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  existing occ.scim_sources;
  bearer text;
BEGIN
  -- Share a fence with recovery replacement and sign-in enrollment.
  PERFORM pg_advisory_xact_lock(1868785005,hashtext(inst));
  SELECT * INTO existing FROM occ.scim_sources WHERE installation_id=inst AND source_id=src FOR UPDATE;
  IF NOT FOUND THEN
    IF operation IS DISTINCT FROM 'enable' OR expected IS DISTINCT FROM 0 THEN
      RAISE EXCEPTION 'Source is not configured' USING ERRCODE='23514';
    END IF;
    INSERT INTO occ.scim_sources(installation_id,source_id,provider_id,enabled,version,generation)
      VALUES (inst,src,provider,true,1,0);
    RETURN NULL;
  END IF;
  IF existing.version IS DISTINCT FROM expected OR existing.provider_id IS DISTINCT FROM provider
     OR operation IS NULL OR operation NOT IN
       ('enable','disable','issue','rotate','revoke','groups.enable','groups.disable','enrollment.restore')
     OR (operation IN ('issue','rotate','groups.enable','groups.disable') AND NOT existing.enabled)
     OR (operation='issue' AND existing.token_digest IS NOT NULL)
     OR (operation='rotate' AND existing.token_digest IS NULL)
     OR (operation='enrollment.restore' AND existing.enabled) THEN
    RAISE EXCEPTION 'Source state changed' USING ERRCODE='23514';
  END IF;
  IF operation IN ('issue','rotate') THEN
    -- Extract 256 bits from independent random UUIDs. Never accept a caller-chosen verifier.
    bearer := translate(encode(sha256(uuid_send(gen_random_uuid())||uuid_send(gen_random_uuid())||
                                     uuid_send(gen_random_uuid())),'base64'),'+/=','-_');
  END IF;
  UPDATE occ.scim_sources SET
    version=version+1,
    generation=generation+CASE WHEN bearer IS NOT NULL OR
       (operation IN ('disable','revoke') AND token_digest IS NOT NULL) THEN 1 ELSE 0 END,
    token_digest=CASE WHEN operation IN ('disable','revoke') THEN NULL
                     WHEN bearer IS NOT NULL THEN sha256(convert_to(bearer,'UTF8')) ELSE token_digest END,
    enabled=CASE operation WHEN 'enable' THEN true WHEN 'disable' THEN false ELSE enabled END,
    enrollment_blocked=CASE operation WHEN 'enrollment.restore' THEN false
                          WHEN 'enable' THEN true ELSE enrollment_blocked END,
    groups_enabled=CASE WHEN operation='groups.enable' THEN true
                        WHEN operation IN ('disable','groups.disable') THEN false ELSE groups_enabled END
    WHERE installation_id=inst AND source_id=src;
  RETURN bearer;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.change_scim_source(text,text,text,integer,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.change_scim_source(text,text,text,integer,text) TO occ_app;
--> statement-breakpoint
CREATE INDEX scim_configuration_audits ON occ.audit_events
  (resource_id,(details->>'sourceId'),(details->>'version')) WHERE action LIKE 'authentication.scim.configuration.%';
--> statement-breakpoint
-- The native account persists. Its public SCIM ID belongs to just one provisioning cycle.
ALTER TABLE occ.scim_users DISABLE TRIGGER guard_scim_user_binding;
--> statement-breakpoint
ALTER TABLE occ.scim_users ADD COLUMN resource_id text, DROP CONSTRAINT scim_anchor_method_pair;
--> statement-breakpoint
UPDATE occ.scim_users SET resource_id=user_id,method_id=CASE WHEN deleted THEN NULL ELSE method_id END;
--> statement-breakpoint
DELETE FROM occ.session WHERE user_id IN (SELECT user_id FROM occ.scim_users WHERE deleted);
--> statement-breakpoint
DELETE FROM occ.account WHERE user_id IN (SELECT user_id FROM occ.scim_users WHERE deleted);
--> statement-breakpoint
ALTER TABLE occ.scim_users ALTER COLUMN resource_id SET NOT NULL,
  ADD UNIQUE(resource_id),
  ADD CONSTRAINT scim_anchor_method_pair CHECK
    (CASE WHEN deleted THEN method_id IS NULL ELSE (directory_anchor IS NULL)=(method_id IS NULL) END);
--> statement-breakpoint
DROP INDEX occ.scim_user_name;
--> statement-breakpoint
CREATE UNIQUE INDEX scim_user_name ON occ.scim_users
  (installation_id,lower(profile->>'userName')) WHERE NOT deleted;
--> statement-breakpoint
CREATE UNIQUE INDEX normalized_account_email ON occ."user"(lower(btrim(email)));
--> statement-breakpoint
CREATE TABLE occ.scim_resource_ids (id text PRIMARY KEY);
--> statement-breakpoint
REVOKE ALL ON occ.scim_resource_ids FROM PUBLIC,occ_app;
--> statement-breakpoint
INSERT INTO occ.scim_resource_ids SELECT resource_id FROM occ.scim_users;
--> statement-breakpoint
CREATE TABLE occ.scim_suspended_bindings (
  binding_id text PRIMARY KEY REFERENCES occ.iam_access_bindings(id) ON DELETE CASCADE
);
--> statement-breakpoint
REVOKE ALL ON occ.scim_suspended_bindings FROM PUBLIC,occ_app;
--> statement-breakpoint
GRANT SELECT ON occ.scim_suspended_bindings TO occ_app;
--> statement-breakpoint
-- Preserve the exact creator and connection Owner bindings. Regranting another
-- role creates a new binding that has never been suspended.
CREATE FUNCTION occ.suspend_scim_bindings(account_user text) RETURNS void
LANGUAGE sql SET search_path=pg_catalog,pg_temp AS $$
  INSERT INTO occ.scim_suspended_bindings(binding_id)
  SELECT b.id FROM occ.iam_access_bindings b
    JOIN occ.human_authentication_accounts h ON b.identity_subject_id=h.principal_id
   WHERE h.user_id=account_user AND NOT (b.namespace_id IS NOT NULL AND (
     b.id='binding_owner_'||coalesce(b.resource_id,b.namespace_id) OR
     (b.resource_kind IS NOT DISTINCT FROM 'credential_source'
      AND b.id='binding_'||b.resource_id||'_connection_owner'
      AND b.role_id='role_'||b.namespace_id||'_connection_owner')))
  ON CONFLICT DO NOTHING
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.suspend_scim_bindings(text) FROM PUBLIC,occ_app;
--> statement-breakpoint
SELECT occ.suspend_scim_bindings(user_id) FROM occ.scim_users WHERE deleted;
--> statement-breakpoint
REVOKE UPDATE (directory_anchor) ON occ.scim_users FROM occ_app;
--> statement-breakpoint
GRANT UPDATE (resource_id,created_at) ON occ.scim_users TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_scim_user_binding() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW.installation_id,NEW.source_id,NEW.provider_id,NEW.user_id,NEW.directory_anchor)
      IS DISTINCT FROM (OLD.installation_id,OLD.source_id,OLD.provider_id,OLD.user_id,OLD.directory_anchor) OR
      (NOT OLD.deleted AND (NEW.resource_id<>OLD.resource_id OR NEW.created_at<>OLD.created_at OR
         (NOT NEW.deleted AND NEW.method_id IS DISTINCT FROM OLD.method_id))) OR
      (OLD.deleted AND (NEW.deleted OR OLD.directory_anchor IS NULL OR
         NEW.external_id IS DISTINCT FROM OLD.directory_anchor OR NEW.resource_id=OLD.resource_id)) THEN
      RAISE EXCEPTION 'Directory association is immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  IF TG_OP='INSERT' OR OLD.deleted OR NEW.deleted THEN
    IF EXISTS (SELECT FROM occ.human_authentication_recovery WHERE user_id=NEW.user_id)
      OR NOT EXISTS (SELECT FROM occ.human_authentication_accounts WHERE user_id=NEW.user_id
                     AND installation_id=NEW.installation_id) THEN
      RAISE EXCEPTION 'Ineligible directory account' USING ERRCODE='23514';
    END IF;
    IF TG_OP='UPDATE' THEN
      PERFORM occ.suspend_scim_bindings(NEW.user_id);
    END IF;
    IF NOT NEW.deleted THEN
      INSERT INTO occ.scim_resource_ids VALUES (NEW.resource_id);
      IF NEW.method_id IS NOT NULL AND NOT EXISTS (SELECT FROM occ.account m
        WHERE m.id=NEW.method_id AND m.user_id=NEW.user_id AND m.provider_id=NEW.provider_id
        AND m.account_id=NEW.directory_anchor AND m.identity_only) THEN
        RAISE EXCEPTION 'Directory identity does not match its method' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_scim_user_binding() FROM PUBLIC,occ_app;
--> statement-breakpoint
ALTER TABLE occ.scim_users ENABLE TRIGGER guard_scim_user_binding;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_scim_activation() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM occ.scim_users WHERE user_id=NEW.user_id AND
    NEW.disabled IS DISTINCT FROM (deleted OR profile->>'active'='false')) THEN
    RAISE EXCEPTION 'Directory owns activation' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_recovery() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(1868785005,hashtext(NEW.installation_id));
  IF EXISTS (SELECT FROM occ.scim_users WHERE user_id=NEW.user_id) OR
     (TG_OP='UPDATE' AND NEW.user_id<>OLD.user_id AND EXISTS
      (SELECT FROM occ.scim_source_status WHERE installation_id=NEW.installation_id AND enabled)) THEN
    RAISE EXCEPTION 'Recovery transfer is unavailable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_recovery BEFORE INSERT OR UPDATE ON occ.human_authentication_recovery
  FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_recovery();
--> statement-breakpoint
-- A retired anchor remains reserved for its original account even without a live method.
CREATE FUNCTION occ.reserve_scim_anchor() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM occ.scim_users d WHERE d.provider_id=NEW.provider_id
       AND d.directory_anchor=NEW.account_id AND d.user_id<>NEW.user_id) THEN
    RAISE EXCEPTION 'Directory identity already assigned' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER reserve_scim_anchor BEFORE INSERT OR UPDATE OF provider_id,account_id,user_id
  ON occ.account FOR EACH ROW EXECUTE FUNCTION occ.reserve_scim_anchor();
--> statement-breakpoint
CREATE FUNCTION occ.approve_scim_binding(text,text) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH approved AS (
    DELETE FROM occ.scim_suspended_bindings s
    USING occ.iam_access_bindings b, occ.human_authentication_accounts h, occ.scim_users d
    WHERE s.binding_id=$2 AND b.id=s.binding_id AND b.identity_subject_id=h.principal_id
      AND h.user_id=$1 AND NOT h.disabled AND d.user_id=h.user_id AND NOT d.deleted
    RETURNING 1
  ) SELECT EXISTS(SELECT FROM approved)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.approve_scim_binding(text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.approve_scim_binding(text,text) TO occ_app;
