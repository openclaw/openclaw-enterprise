CREATE TABLE occ.scim_sources (
  installation_id text NOT NULL REFERENCES occ.installation(id),
  source_id text NOT NULL CHECK (source_id ~ '^[a-z][a-z0-9-]{0,62}$'),
  provider_id text NOT NULL CHECK (provider_id ~ '^oidc:[0-9a-f]{64}$'),
  token_digest bytea UNIQUE CHECK (octet_length(token_digest) = 32),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  UNIQUE (installation_id, source_id),
  PRIMARY KEY (installation_id, source_id, provider_id)
);
--> statement-breakpoint
REVOKE ALL ON occ.scim_sources FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.verify_scim_source(text, text, text, bytea) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM occ.scim_sources WHERE installation_id=$1 AND source_id=$2
    AND provider_id=$3 AND token_digest=$4 FOR SHARE)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.verify_scim_source(text,text,text,bytea) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.verify_scim_source(text,text,text,bytea) TO occ_app;
--> statement-breakpoint
CREATE TABLE occ.scim_users (
  user_id text PRIMARY KEY REFERENCES occ.human_authentication_accounts(user_id) ON DELETE RESTRICT,
  method_id text UNIQUE NOT NULL REFERENCES occ.account(id) ON DELETE RESTRICT,
  installation_id text NOT NULL,
  source_id text NOT NULL,
  provider_id text NOT NULL,
  external_id text NOT NULL,
  profile jsonb NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (provider_id, external_id),
  FOREIGN KEY (installation_id, source_id, provider_id)
    REFERENCES occ.scim_sources(installation_id, source_id, provider_id) ON DELETE RESTRICT
);
--> statement-breakpoint
CREATE UNIQUE INDEX scim_user_name ON occ.scim_users
  (installation_id, source_id, lower(profile->>'userName')) WHERE NOT deleted;
--> statement-breakpoint
REVOKE ALL ON occ.scim_users FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.scim_users TO occ_app;
--> statement-breakpoint
GRANT UPDATE (profile, deleted, updated_at) ON occ.scim_users TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_scim_method() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE FUNCTION occ.guard_scim_activation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT NEW.disabled AND EXISTS (SELECT FROM occ.scim_users WHERE user_id=NEW.user_id
    AND (deleted OR profile->>'active'='false')) THEN
    RAISE EXCEPTION 'Directory account is inactive' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_scim_activation BEFORE UPDATE OF disabled ON occ.human_authentication_accounts
FOR EACH ROW EXECUTE FUNCTION occ.guard_scim_activation();
