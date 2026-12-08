-- A source exposes its state to the controller, never its stored verifier.
CREATE TABLE occ.scim_sources (
  installation_id text NOT NULL REFERENCES occ.installation(id),
  source_id text NOT NULL CHECK (source_id ~ '^[a-z][a-z0-9-]{0,62}$'),
  provider_id text NOT NULL CHECK (provider_id ~ '^oidc:[0-9a-f]{64}$'),
  token_digest bytea UNIQUE CHECK (octet_length(token_digest) = 32),
  generation integer NOT NULL DEFAULT 1 CONSTRAINT scim_sources_generation_nonnegative CHECK (generation >= 0),
  identity_mode text NOT NULL DEFAULT 'reserved' CHECK (identity_mode = 'reserved'),
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  groups_enabled boolean NOT NULL DEFAULT false,
  enrollment_blocked boolean NOT NULL DEFAULT true,
  CONSTRAINT scim_admission CHECK (identity_mode='reserved' AND (NOT enabled OR enrollment_blocked)
    AND (enabled OR (token_digest IS NULL AND NOT groups_enabled))),
  UNIQUE (installation_id, source_id),
  PRIMARY KEY (installation_id, source_id, provider_id)
);
--> statement-breakpoint
REVOKE ALL ON occ.scim_sources FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE UNIQUE INDEX scim_one_active_source ON occ.scim_sources (installation_id) WHERE enabled;
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_source() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT NEW.enabled OR NEW.version<>1 OR NOT (
      (NEW.generation=0 AND NEW.token_digest IS NULL) OR
      (NEW.generation=1 AND NEW.token_digest IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'Directory sources start at version one with an initial token or no token' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.installation_id,NEW.source_id,NEW.provider_id,NEW.identity_mode) IS DISTINCT FROM
     (OLD.installation_id,OLD.source_id,OLD.provider_id,OLD.identity_mode) OR NEW.version<>OLD.version+1 THEN
    RAISE EXCEPTION 'Directory source identity and mode are immutable and every mutation advances its version' USING ERRCODE='23514';
  END IF;
  IF NEW.generation<OLD.generation OR NEW.generation>OLD.generation+1 OR
     (NEW.token_digest IS DISTINCT FROM OLD.token_digest AND NEW.generation<>OLD.generation+1) THEN
    RAISE EXCEPTION 'Directory token changes advance their generation once' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_source BEFORE INSERT OR UPDATE ON occ.scim_sources
FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_source();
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
-- A deleted User retains its account, Principal and public ID permanently.
CREATE TABLE occ.scim_users (
  user_id text PRIMARY KEY REFERENCES occ.human_authentication_accounts(user_id) ON DELETE RESTRICT,
  method_id text UNIQUE REFERENCES occ.account(id) ON DELETE RESTRICT,
  installation_id text NOT NULL,
  source_id text NOT NULL,
  provider_id text NOT NULL,
  directory_anchor text,
  profile jsonb NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  external_id text,
  resource_id text UNIQUE NOT NULL,
  CONSTRAINT scim_users_source_resource_unique UNIQUE (installation_id, source_id, provider_id, resource_id),
  CONSTRAINT scim_anchor_method_pair CHECK
    (CASE WHEN deleted THEN method_id IS NULL ELSE (directory_anchor IS NULL)=(method_id IS NULL) END),
  FOREIGN KEY (installation_id, source_id, provider_id)
    REFERENCES occ.scim_sources(installation_id, source_id, provider_id) ON DELETE RESTRICT
);
--> statement-breakpoint
-- Index all reservations. Only the live row has a non-NULL third key.
CREATE UNIQUE INDEX scim_directory_anchor ON occ.scim_users
  (provider_id, directory_anchor, NULLIF(deleted, true));
--> statement-breakpoint
CREATE UNIQUE INDEX scim_user_name ON occ.scim_users
  (installation_id,lower(profile->>'userName')) WHERE NOT deleted;
--> statement-breakpoint
CREATE UNIQUE INDEX scim_directory_external_id ON occ.scim_users
  (installation_id, source_id, external_id) WHERE NOT deleted AND external_id IS NOT NULL;
--> statement-breakpoint
REVOKE ALL ON occ.scim_users FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.scim_users TO occ_app;
--> statement-breakpoint
GRANT UPDATE (profile, deleted, updated_at, external_id, method_id)
  ON occ.scim_users TO occ_app;
--> statement-breakpoint
CREATE UNIQUE INDEX normalized_account_email ON occ."user"(lower(btrim(email)));
--> statement-breakpoint
-- Public IDs are unique across directory Users and Groups.
CREATE TABLE occ.scim_resource_ids (id text PRIMARY KEY);
--> statement-breakpoint
REVOKE ALL ON occ.scim_resource_ids FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_method() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF (NEW.user_id,NEW.provider_id,NEW.account_id,NEW.identity_only) IS DISTINCT FROM
     (OLD.user_id,OLD.provider_id,OLD.account_id,OLD.identity_only) AND
     EXISTS (SELECT FROM occ.scim_users WHERE method_id=OLD.id) THEN
    RAISE EXCEPTION 'Directory method is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_method BEFORE UPDATE ON occ.account FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_method();
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_user_binding() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF OLD.deleted OR
      (NEW.installation_id,NEW.source_id,NEW.provider_id,NEW.user_id,NEW.directory_anchor,NEW.resource_id,NEW.created_at)
      IS DISTINCT FROM
      (OLD.installation_id,OLD.source_id,OLD.provider_id,OLD.user_id,OLD.directory_anchor,OLD.resource_id,OLD.created_at)
      OR (NOT NEW.deleted AND NEW.method_id IS DISTINCT FROM OLD.method_id) THEN
      RAISE EXCEPTION 'Directory association is immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.deleted THEN
      -- Withdrawal must see grants that committed while the identity lock waited.
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Directory retirement requires READ COMMITTED' USING ERRCODE='23514';
      END IF;
      PERFORM 1 FROM occ.iam_identities i JOIN occ.human_authentication_accounts h
        ON h.principal_id=i.id WHERE h.user_id=NEW.user_id FOR UPDATE OF i;
    END IF;
  ELSE
    IF NEW.deleted OR EXISTS (SELECT FROM occ.human_authentication_recovery WHERE user_id=NEW.user_id)
      OR NOT EXISTS (SELECT FROM occ.human_authentication_accounts WHERE user_id=NEW.user_id
                     AND installation_id=NEW.installation_id) THEN
      RAISE EXCEPTION 'Ineligible directory account' USING ERRCODE='23514';
    END IF;
    INSERT INTO occ.scim_resource_ids VALUES (NEW.resource_id);
    IF NEW.method_id IS NOT NULL AND NOT EXISTS (SELECT FROM occ.account m
      WHERE m.id=NEW.method_id AND m.user_id=NEW.user_id AND m.provider_id=NEW.provider_id
        AND m.account_id=NEW.directory_anchor AND m.identity_only) THEN
      RAISE EXCEPTION 'Directory identity does not match its method' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_scim_user_binding() FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE TRIGGER guard_scim_user_binding BEFORE INSERT OR UPDATE ON occ.scim_users
FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_user_binding();
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_activation() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM occ.scim_users WHERE user_id=NEW.user_id AND
    NEW.disabled IS DISTINCT FROM (deleted OR profile->>'active'='false')) THEN
    RAISE EXCEPTION 'Directory owns activation' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_activation BEFORE UPDATE OF disabled ON occ.human_authentication_accounts
FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_activation();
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
-- A directory inserts the method before its User. At commit, only a new
-- association from the same source may claim a retired sign-in anchor.
CREATE FUNCTION occ.reserve_scim_anchor() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  -- A fixed snapshot could miss a reservation created since the transaction began.
  IF NEW.provider_id ~ '^oidc:[0-9a-f]{64}$'
    AND current_setting('transaction_isolation') IN ('repeatable read','serializable') THEN
    RAISE EXCEPTION 'OIDC method association requires READ COMMITTED' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT FROM occ.scim_users WHERE user_id=NEW.user_id AND deleted) THEN
    RAISE EXCEPTION 'Directory account is retired' USING ERRCODE='23514';
  END IF;
  IF EXISTS (SELECT FROM occ.scim_users d
      WHERE d.provider_id=NEW.provider_id AND d.directory_anchor=NEW.account_id AND d.deleted
        AND NOT EXISTS (SELECT FROM occ.scim_users live
          WHERE live.method_id=NEW.id AND live.installation_id=d.installation_id
            AND live.source_id=d.source_id AND NOT live.deleted)) THEN
    RAISE EXCEPTION 'Directory identity already assigned' USING ERRCODE='23505';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER reserve_scim_anchor AFTER INSERT OR UPDATE OF provider_id,account_id,user_id
  ON occ.account DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION occ.reserve_scim_anchor();
--> statement-breakpoint
CREATE TABLE occ.scim_groups (
  group_id text PRIMARY KEY CHECK (char_length(group_id) BETWEEN 1 AND 200),
  installation_id text NOT NULL,
  source_id text NOT NULL,
  provider_id text NOT NULL,
  external_id text CHECK (
    external_id IS NULL OR
    (char_length(external_id) BETWEEN 1 AND 255 AND btrim(external_id) <> '' AND external_id !~ '[[:cntrl:]]')
  ),
  profile jsonb NOT NULL CHECK (
    jsonb_typeof(profile) = 'object' AND profile ? 'displayName' AND profile ? 'schemas'
    AND jsonb_typeof(profile->'displayName') = 'string'
    AND char_length(profile->>'displayName') BETWEEN 1 AND 1024
    AND btrim(profile->>'displayName') <> '' AND profile->>'displayName' !~ '[[:cntrl:]]'
    AND jsonb_typeof(profile->'schemas') = 'array'
    AND NOT (profile ?| ARRAY['id','externalId','members','meta'])
  ),
  member_count integer NOT NULL DEFAULT 0 CHECK (member_count BETWEEN 0 AND 5000),
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  iam_group_id text UNIQUE REFERENCES occ.iam_groups(id) ON DELETE RESTRICT,
  UNIQUE (installation_id, source_id, provider_id, group_id),
  FOREIGN KEY (installation_id, source_id, provider_id)
    REFERENCES occ.scim_sources(installation_id, source_id, provider_id) ON DELETE RESTRICT,
  CHECK (updated_at >= created_at),
  CHECK (NOT deleted OR member_count = 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX scim_group_display_name ON occ.scim_groups
  (installation_id, source_id, lower(profile->>'displayName')) WHERE NOT deleted;
--> statement-breakpoint
CREATE UNIQUE INDEX scim_group_external_id ON occ.scim_groups
  (installation_id, source_id, external_id) WHERE NOT deleted AND external_id IS NOT NULL;
--> statement-breakpoint
-- A membership refers to the directory resource, even when it adopted an existing account.
CREATE TABLE occ.scim_group_memberships (
  installation_id text NOT NULL,
  source_id text NOT NULL,
  provider_id text NOT NULL,
  group_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (installation_id, source_id, provider_id, group_id)
    REFERENCES occ.scim_groups(installation_id, source_id, provider_id, group_id) ON DELETE RESTRICT,
  CONSTRAINT scim_membership_user_resource FOREIGN KEY (installation_id, source_id, provider_id, user_id)
    REFERENCES occ.scim_users(installation_id, source_id, provider_id, resource_id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE INDEX scim_group_membership_user ON occ.scim_group_memberships (user_id, group_id);
--> statement-breakpoint
REVOKE ALL ON occ.scim_groups, occ.scim_group_memberships FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT ON occ.scim_groups TO occ_app;
--> statement-breakpoint
GRANT INSERT (installation_id, source_id, provider_id, group_id, external_id, profile)
ON occ.scim_groups TO occ_app;
--> statement-breakpoint
GRANT UPDATE (external_id, profile, deleted, updated_at) ON occ.scim_groups TO occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON occ.scim_group_memberships TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_group_tombstone() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.deleted AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'Deleted directory Group is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_group_tombstone BEFORE UPDATE ON occ.scim_groups
FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_group_tombstone();
--> statement-breakpoint
-- Only a directory write may change a linked Group's membership, even when
-- provisioning is paused. Keep the old deletion restriction on other Groups.
DROP TRIGGER iam_configured_group_membership_delete_only ON occ.iam_group_memberships;
--> statement-breakpoint
CREATE FUNCTION occ.guard_local_group_membership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target text;
BEGIN
  IF current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
    -- The directory triggers below run as the table owner.
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN
    target := OLD.group_id;
  ELSE
    target := NEW.group_id;
  END IF;
  IF EXISTS (SELECT FROM occ.scim_groups WHERE iam_group_id=target) THEN
    RAISE EXCEPTION 'Membership belongs to the directory' USING ERRCODE='55000';
  END IF;
  IF TG_OP='DELETE' THEN
    IF target NOT LIKE 'group\_config\_%' THEN
      RAISE EXCEPTION 'Group membership is not configured' USING ERRCODE='55000';
    END IF;
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_local_group_membership BEFORE INSERT OR DELETE ON occ.iam_group_memberships
FOR EACH ROW EXECUTE FUNCTION occ.guard_local_group_membership();
--> statement-breakpoint
-- Detach *before* removing the directory edges. Deleting a Group ends
-- synchronization and retains its IAM memberships and AccessBindings.
CREATE FUNCTION occ.detach_scim_group() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.iam_group_id := NULL;
  NEW.member_count := 0;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER detach_scim_group BEFORE UPDATE OF deleted ON occ.scim_groups
FOR EACH ROW WHEN (NEW.deleted AND NOT OLD.deleted) EXECUTE FUNCTION occ.detach_scim_group();
--> statement-breakpoint
CREATE FUNCTION occ.link_scim_group() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target text;
  matches integer;
  -- Include non-ASCII spaces accepted by the profile and native name constraints.
  spaces text := U&'\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff';
  group_name text := btrim(NEW.profile->>'displayName',spaces);
BEGIN
  IF NOT EXISTS (SELECT FROM occ.scim_sources
      WHERE installation_id=NEW.installation_id AND source_id=NEW.source_id
        AND provider_id=NEW.provider_id AND enabled AND groups_enabled FOR SHARE) THEN
    RAISE EXCEPTION 'Directory Groups are unavailable' USING ERRCODE='23514';
  END IF;
  IF NEW.deleted THEN
    DELETE FROM occ.scim_group_memberships WHERE group_id=NEW.group_id;
    RETURN NULL;
  END IF;
  IF TG_OP='INSERT' THEN
    INSERT INTO occ.scim_resource_ids VALUES (NEW.group_id);
  END IF;
  IF NEW.iam_group_id IS NOT NULL AND OLD.profile->>'displayName'=NEW.profile->>'displayName' THEN
    RETURN NULL;
  END IF;
  IF char_length(group_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Directory Group name is invalid' USING ERRCODE='23514';
  END IF;
  -- Match only Installation Groups. A Namespace's private names are never candidates.
  LOCK TABLE occ.iam_groups IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*),min(id) INTO matches,target FROM occ.iam_groups
    WHERE namespace_id IS NULL AND lower(btrim(name,spaces) COLLATE "default")=lower(group_name)
      AND id IS DISTINCT FROM NEW.iam_group_id;
  IF matches>1 OR (matches=1 AND NEW.iam_group_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Directory Group name is ambiguous' USING ERRCODE='23505';
  END IF;
  IF NEW.iam_group_id IS NOT NULL THEN
    UPDATE occ.iam_groups SET name=group_name WHERE id=NEW.iam_group_id;
    RETURN NULL;
  END IF;
  IF matches=0 THEN
    target := 'group_scim_' || gen_random_uuid()::text;
    INSERT INTO occ.iam_groups (id,namespace_id,name) VALUES (target,NULL,group_name);
  END IF;
  UPDATE occ.scim_groups SET iam_group_id=target WHERE group_id=NEW.group_id;
  -- First sync replaces the local memberships. Directory edges are applied by the membership triggers.
  DELETE FROM occ.iam_group_memberships WHERE group_id=target;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.link_scim_group() FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE TRIGGER link_scim_group AFTER INSERT OR UPDATE OF profile,deleted ON occ.scim_groups
FOR EACH ROW EXECUTE FUNCTION occ.link_scim_group();
--> statement-breakpoint
CREATE FUNCTION occ.apply_scim_group_membership_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE occ.scim_groups g
    SET member_count=g.member_count + CASE WHEN TG_OP='INSERT' THEN changes.delta ELSE -changes.delta END,
        updated_at=clock_timestamp()
    FROM (SELECT group_id,count(*)::integer AS delta FROM changed_memberships GROUP BY group_id) changes
    WHERE g.group_id=changes.group_id AND NOT g.deleted;
  UPDATE occ.scim_users u SET updated_at=clock_timestamp()
    WHERE u.resource_id IN (SELECT user_id FROM changed_memberships);
  IF TG_OP='INSERT' THEN
    IF EXISTS (
      SELECT FROM changed_memberships m
      JOIN occ.scim_groups g USING (group_id)
      JOIN occ.scim_users u ON u.resource_id=m.user_id
      JOIN occ.scim_sources s ON s.installation_id=g.installation_id
        AND s.source_id=g.source_id AND s.provider_id=g.provider_id
      WHERE g.deleted OR u.deleted OR g.iam_group_id IS NULL OR NOT s.enabled OR NOT s.groups_enabled
    ) THEN
      RAISE EXCEPTION 'Directory Group membership requires current resources' USING ERRCODE='23514';
    END IF;
    INSERT INTO occ.iam_group_memberships (namespace_id,group_id,principal_id)
      SELECT NULL,g.iam_group_id,h.principal_id FROM changed_memberships m
      JOIN occ.scim_groups g USING (group_id)
      JOIN occ.scim_users u ON u.resource_id=m.user_id
      JOIN occ.human_authentication_accounts h ON h.user_id=u.user_id;
  ELSE
    DELETE FROM occ.iam_group_memberships native
      USING changed_memberships m, occ.scim_groups g, occ.scim_users u, occ.human_authentication_accounts h
      WHERE g.group_id=m.group_id AND u.resource_id=m.user_id AND h.user_id=u.user_id
        AND native.group_id=g.iam_group_id AND native.principal_id=h.principal_id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.apply_scim_group_membership_delta() FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE TRIGGER scim_group_membership_insert AFTER INSERT ON occ.scim_group_memberships
REFERENCING NEW TABLE AS changed_memberships FOR EACH STATEMENT
EXECUTE FUNCTION occ.apply_scim_group_membership_delta();
--> statement-breakpoint
CREATE TRIGGER scim_group_membership_delete AFTER DELETE ON occ.scim_group_memberships
REFERENCING OLD TABLE AS changed_memberships FOR EACH STATEMENT
EXECUTE FUNCTION occ.apply_scim_group_membership_delta();
--> statement-breakpoint
-- Both immediate foreign keys take KEY SHARE on the recipient's identity.
-- Check after those locks settle, once per write, without locking login accounts.
CREATE FUNCTION occ.guard_scim_principal_grant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  recipients text[];
BEGIN
  IF TG_TABLE_NAME='iam_access_bindings' THEN
    recipients := ARRAY(SELECT identity_subject_id FROM new_grants WHERE identity_subject_id IS NOT NULL);
  ELSE
    recipients := ARRAY(SELECT principal_id FROM new_grants);
  END IF;
  IF EXISTS (SELECT FROM occ.human_authentication_accounts h JOIN occ.scim_users u USING (user_id)
             WHERE h.principal_id=ANY(recipients) AND u.deleted) THEN
    RAISE EXCEPTION 'Directory Principal is retired' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_principal_binding AFTER INSERT ON occ.iam_access_bindings
REFERENCING NEW TABLE AS new_grants FOR EACH STATEMENT EXECUTE FUNCTION occ.guard_scim_principal_grant();
--> statement-breakpoint
CREATE TRIGGER guard_scim_principal_membership AFTER INSERT ON occ.iam_group_memberships
REFERENCING NEW TABLE AS new_grants FOR EACH STATEMENT EXECUTE FUNCTION occ.guard_scim_principal_grant();
--> statement-breakpoint
-- Check account withdrawal at commit. Keep the native creator and connection
-- Owner bindings on the retired Principal, including Namespace-wide ownership.
CREATE FUNCTION occ.retire_scim_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  retired text;
BEGIN
  SELECT principal_id INTO retired FROM occ.human_authentication_accounts
    WHERE user_id=NEW.user_id AND disabled FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT FROM occ.account WHERE user_id=NEW.user_id)
    OR EXISTS (SELECT FROM occ.session WHERE user_id=NEW.user_id)
    OR EXISTS (SELECT FROM occ.scim_group_memberships WHERE user_id=NEW.resource_id) THEN
    RAISE EXCEPTION 'Directory account withdrawal is incomplete' USING ERRCODE='23514';
  END IF;
  -- Advance the locked identity's row version so a grant with a stale snapshot
  -- fails its foreign-key check, even though the identity itself is unchanged.
  UPDATE occ.iam_identities SET subject=subject WHERE id=retired;
  DELETE FROM occ.iam_group_memberships WHERE principal_id=retired;
  DELETE FROM occ.iam_access_bindings b
    WHERE b.identity_subject_id=retired AND (b.namespace_id IS NOT NULL AND (
      (b.id='binding_owner_'||coalesce(b.resource_id,b.namespace_id)
       AND starts_with(b.role_id,'role_config_')
       AND b.resource_kind IS DISTINCT FROM 'namespace' AND b.resource_kind IS DISTINCT FROM 'installation')
      OR (b.resource_kind='credential_source'
        AND b.id='binding_'||b.resource_id||'_connection_owner'
        AND b.role_id='role_'||b.namespace_id||'_connection_owner'))) IS NOT TRUE;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.retire_scim_user() FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER retire_scim_user AFTER UPDATE OF deleted ON occ.scim_users
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.deleted AND NOT OLD.deleted) EXECUTE FUNCTION occ.retire_scim_user();
