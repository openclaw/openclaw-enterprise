ALTER TABLE occ.scim_sources
  ADD COLUMN identity_mode text NOT NULL DEFAULT 'reserved' CHECK (identity_mode IN ('reserved','verified-email')),
  ADD COLUMN enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0);
--> statement-breakpoint
ALTER TABLE occ.scim_sources DROP CONSTRAINT scim_sources_generation_check;
--> statement-breakpoint
ALTER TABLE occ.scim_sources ADD CONSTRAINT scim_sources_generation_nonnegative CHECK (generation >= 0);
--> statement-breakpoint
GRANT SELECT ON occ.scim_sources TO occ_app;
--> statement-breakpoint
GRANT INSERT (installation_id, source_id, provider_id, identity_mode, enabled, version, generation) ON occ.scim_sources TO occ_app;
--> statement-breakpoint
GRANT UPDATE (enabled, version, generation, token_digest) ON occ.scim_sources TO occ_app;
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
CREATE OR REPLACE FUNCTION occ.verify_scim_source(text, text, text, bytea) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM occ.scim_sources WHERE installation_id=$1 AND source_id=$2
    AND provider_id=$3 AND identity_mode='reserved' AND enabled AND token_digest=$4 FOR SHARE)
$$;
--> statement-breakpoint
ALTER TABLE occ.scim_users ADD CONSTRAINT scim_users_source_user_unique
  UNIQUE (installation_id, source_id, provider_id, user_id);
--> statement-breakpoint
GRANT UPDATE (method_id, directory_anchor) ON occ.scim_users TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_user_binding() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  source_mode text;
  source_enabled boolean;
BEGIN
  SELECT identity_mode,enabled INTO source_mode,source_enabled FROM occ.scim_sources
    WHERE installation_id=NEW.installation_id AND source_id=NEW.source_id AND provider_id=NEW.provider_id
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Directory source is unavailable' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' AND source_mode='verified-email' AND
     (NEW.method_id IS NOT NULL OR NEW.directory_anchor IS NOT NULL) THEN
    RAISE EXCEPTION 'Verified-email directory users start without a sign-in association' USING ERRCODE='23514';
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.deleted AND NEW IS DISTINCT FROM OLD THEN
      RAISE EXCEPTION 'Deleted directory users are immutable' USING ERRCODE='23514';
    END IF;
    IF (NEW.installation_id,NEW.source_id,NEW.provider_id,NEW.user_id) IS DISTINCT FROM
       (OLD.installation_id,OLD.source_id,OLD.provider_id,OLD.user_id) OR
       (OLD.method_id IS NOT NULL AND (NEW.method_id,NEW.directory_anchor) IS DISTINCT FROM
        (OLD.method_id,OLD.directory_anchor)) THEN
      RAISE EXCEPTION 'Directory sign-in association is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.method_id IS NULL AND NEW.method_id IS NOT NULL AND
       (source_mode IS DISTINCT FROM 'verified-email' OR source_enabled IS DISTINCT FROM true OR
        OLD.deleted OR NEW.deleted OR NEW.profile->>'active' IS DISTINCT FROM 'true' OR
        NOT EXISTS (SELECT FROM occ.human_authentication_accounts h WHERE h.user_id=NEW.user_id
          AND h.installation_id=NEW.installation_id AND NOT h.disabled)) THEN
      RAISE EXCEPTION 'Only an active verified-email directory user can receive a sign-in association' USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.method_id IS NOT NULL AND NOT EXISTS (SELECT FROM occ.account m
      WHERE m.id=NEW.method_id AND m.user_id=NEW.user_id AND m.provider_id=NEW.provider_id
        AND m.account_id=NEW.directory_anchor AND m.identity_only) THEN
    RAISE EXCEPTION 'Directory sign-in association does not match its method' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_user_binding BEFORE INSERT OR UPDATE ON occ.scim_users
FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_user_binding();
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
CREATE TABLE occ.scim_group_memberships (
  installation_id text NOT NULL,
  source_id text NOT NULL,
  provider_id text NOT NULL,
  group_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY (installation_id, source_id, provider_id, group_id)
    REFERENCES occ.scim_groups(installation_id, source_id, provider_id, group_id) ON DELETE RESTRICT,
  FOREIGN KEY (installation_id, source_id, provider_id, user_id)
    REFERENCES occ.scim_users(installation_id, source_id, provider_id, user_id) ON DELETE RESTRICT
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
CREATE FUNCTION occ.apply_scim_group_membership_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' AND EXISTS (
    SELECT FROM changed_memberships m
    JOIN occ.scim_groups g USING (group_id)
    JOIN occ.scim_users u USING (user_id)
    WHERE g.deleted OR u.deleted
  ) THEN
    RAISE EXCEPTION 'Directory Group membership requires current resources' USING ERRCODE='23514';
  END IF;
  UPDATE occ.scim_groups g
    SET member_count = g.member_count + CASE WHEN TG_OP = 'INSERT' THEN changes.delta ELSE -changes.delta END,
        updated_at = clock_timestamp()
    FROM (SELECT group_id, count(*)::integer AS delta FROM changed_memberships GROUP BY group_id) changes
    WHERE g.group_id = changes.group_id;
  UPDATE occ.scim_users u SET updated_at = clock_timestamp()
    WHERE u.user_id IN (SELECT DISTINCT user_id FROM changed_memberships);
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
