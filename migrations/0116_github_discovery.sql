-- A single version covers Installation limits shared across Clients and all of
-- their assignments. A save against an older review must never restore a grant.
ALTER TABLE occ.installation ADD COLUMN github_policy_version uuid NOT NULL DEFAULT gen_random_uuid();
GRANT UPDATE (github_policy_version) ON occ.installation TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.oauth_clients ADD COLUMN github_registration_id uuid UNIQUE, ADD COLUMN github_origin text,
  ADD CONSTRAINT github_registration_kind CHECK ((github_registration_id IS NULL AND github_origin IS NULL) OR (kind='github-app' AND github_registration_id IS NOT NULL AND github_origin IS NOT NULL AND github_origin ~ '^https://[^/]+$'));
--> statement-breakpoint
CREATE TABLE occ.github_installations (
  client_id text NOT NULL REFERENCES occ.oauth_clients(id) ON DELETE CASCADE,
  installation_id text NOT NULL CHECK (installation_id ~ '^[1-9][0-9]{0,15}$'),
  approval jsonb NOT NULL CHECK ((
    approval->>'installationId'=installation_id AND approval->>'accountId' ~ '^[1-9][0-9]{0,15}$'
    AND approval->>'accountType' IN ('User','Organization') AND length(approval->>'accountLogin')>0
    AND approval->'suspended'='false'::jsonb AND jsonb_typeof(approval->'permissions')='object'
    AND approval->>'tokenUrl' LIKE 'https://%/app/installations/' || installation_id || '/access_tokens'
  ) IS TRUE),
  PRIMARY KEY (client_id,installation_id)
);
CREATE TABLE occ.github_repository_limits (
  repository_id text PRIMARY KEY CHECK (repository_id ~ '^[1-9][0-9]{0,15}$'),
  repository text NOT NULL CHECK (length(repository) BETWEEN 3 AND 140),
  access text NOT NULL CHECK (access IN ('none','read','write'))
);
CREATE TABLE occ.github_repository_assignments (
  client_id text NOT NULL,
  installation_id text NOT NULL,
  repository_id text NOT NULL CHECK (repository_id ~ '^[1-9][0-9]{0,15}$'),
  repository text NOT NULL CHECK (length(repository) BETWEEN 3 AND 140),
  namespace_id text NOT NULL REFERENCES occ.namespaces(id) ON DELETE CASCADE,
  access text NOT NULL CHECK (access IN ('read','write')),
  publish_pull_request boolean NOT NULL CHECK (NOT publish_pull_request OR access='write'),
  PRIMARY KEY (client_id,installation_id,repository_id,namespace_id),
  FOREIGN KEY (client_id,installation_id) REFERENCES occ.github_installations(client_id,installation_id) ON DELETE CASCADE
);
CREATE INDEX github_assignments_by_repository ON occ.github_repository_assignments(repository_id);
REVOKE ALL ON occ.github_installations, occ.github_repository_limits, occ.github_repository_assignments FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON occ.github_installations, occ.github_repository_limits, occ.github_repository_assignments TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_github_assignment() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,occ AS $$
BEGIN
  -- A limit is optional. Serialize with policy edits even when there is no limit row to lock.
  PERFORM 1 FROM occ.installation FOR SHARE;
  IF NOT EXISTS (
    SELECT FROM occ.oauth_clients c
    WHERE c.id=NEW.client_id AND c.github_registration_id IS NOT NULL AND c.cleanup_after IS NULL
      AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)
  ) OR EXISTS (
    SELECT FROM occ.github_repository_limits l
    WHERE l.repository_id=NEW.repository_id
      AND (l.access='none' OR (l.access='read' AND NEW.access='write'))
  ) THEN
    RAISE EXCEPTION 'GitHub assignment exceeds Client scope or Installation limit' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION occ.guard_github_assignment() FROM PUBLIC;
CREATE TRIGGER github_assignment_scope BEFORE INSERT OR UPDATE ON occ.github_repository_assignments
FOR EACH ROW EXECUTE FUNCTION occ.guard_github_assignment();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.repository_access_is_valid(access jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE
SET search_path = pg_catalog, occ, pg_temp
AS $$
DECLARE
  repository jsonb;
  refs text[] := ARRAY[]::text[];
  has_client boolean;
BEGIN
  IF access IS NULL THEN
    RETURN true;
  END IF;
  IF jsonb_typeof(access) IS DISTINCT FROM 'object'
    OR access - 'defaultProfile' - 'repositories' - 'githubAppClientId' - 'githubInstallationId' - 'assignmentVersion' <> '{}'::jsonb
    OR jsonb_typeof(access->'defaultProfile') IS DISTINCT FROM 'string'
    OR (access->>'defaultProfile') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
    OR access->>'defaultProfile' = 'github-installation'
    OR jsonb_typeof(access->'repositories') IS DISTINCT FROM 'array' THEN
    RETURN false;
  END IF;
  has_client := access ? 'githubAppClientId';
  IF access ? 'githubInstallationId' AND (NOT has_client
    OR jsonb_typeof(access->'githubInstallationId') IS DISTINCT FROM 'string'
    OR access->>'githubInstallationId' !~ '^[1-9][0-9]{0,15}$') THEN
    RETURN false;
  END IF;
  IF access ? 'assignmentVersion' AND (NOT (access ? 'githubInstallationId')
    OR jsonb_typeof(access->'assignmentVersion') IS DISTINCT FROM 'string'
    OR access->>'assignmentVersion' !~ '^[a-f0-9]{32}$') THEN
    RETURN false;
  END IF;
  IF has_client AND (
    jsonb_typeof(access->'githubAppClientId') IS DISTINCT FROM 'string'
    OR (access->>'githubAppClientId') !~ '^ccr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    OR access->>'defaultProfile' IS DISTINCT FROM 'github-repository'
  ) THEN
    RETURN false;
  END IF;
  IF jsonb_array_length(access->'repositories') > 16 THEN
    RETURN false;
  END IF;
  FOR repository IN SELECT value FROM jsonb_array_elements(access->'repositories') LOOP
    IF jsonb_typeof(repository) IS DISTINCT FROM 'object'
      OR repository - 'repositoryRef' - 'profile' - 'access' - 'repository' - 'review' <> '{}'::jsonb
      OR (CASE WHEN access ? 'githubInstallationId' THEN
        repository->>'repositoryRef' !~ '^[1-9][0-9]{0,15}$'
        OR jsonb_typeof(repository->'repository') IS DISTINCT FROM 'string'
        OR length(repository->>'repository') NOT BETWEEN 3 AND 140
        OR jsonb_typeof(repository->'review') IS DISTINCT FROM 'string'
        OR repository->>'review' !~ '^[0-9a-f]{64}$'
      ELSE repository ? 'repository' OR repository ? 'review' END)
      OR jsonb_typeof(repository->'repositoryRef') IS DISTINCT FROM 'string'
      OR (repository->>'repositoryRef') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
      OR (repository->>'repositoryRef') = ANY(refs)
      OR (repository ? 'profile' AND (
        jsonb_typeof(repository->'profile') IS DISTINCT FROM 'string'
        OR (repository->>'profile') !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
      ))
      OR (has_client AND (
        NOT (repository ? 'access')
        OR jsonb_typeof(repository->'access') IS DISTINCT FROM 'string'
        OR repository->>'access' NOT IN ('read','write')
        OR COALESCE(repository->>'profile', access->>'defaultProfile') IS DISTINCT FROM 'github-repository'
      ))
      OR (NOT has_client AND repository ? 'access') THEN
      RETURN false;
    END IF;
    refs := array_append(refs, repository->>'repositoryRef');
  END LOOP;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- The existing revision guard verifies the Client, Source, grants and network
-- policy. A live choice also pins the installation and the reviewed ID/path pair.
CREATE FUNCTION occ.guard_github_revision_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,occ AS $$
DECLARE
  desired jsonb;
  scope jsonb;
BEGIN
  SELECT repository_access INTO desired FROM occ.agents
    WHERE namespace_id=NEW.namespace_id AND id=NEW.agent_id FOR KEY SHARE;
  IF desired ? 'githubInstallationId' AND jsonb_array_length(desired->'repositories')>0 THEN
    SELECT s.github_app_scope INTO scope FROM occ.credential_sources s,
      jsonb_array_elements(NEW.admitted_spec#>'{credential_deployment,bindings}') b
      WHERE b#>>'{consumer,kind}'='repository' AND s.namespace_id=NEW.namespace_id
        AND s.id=b#>>'{sourceRef,id}' FOR SHARE OF s;
    IF scope->>'installationId' IS DISTINCT FROM desired->>'githubInstallationId' OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(desired->'repositories') r WHERE NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(scope->'repositories') s,
          jsonb_array_elements(NEW.admitted_spec#>'{repository_credentials,bindings}') b
        WHERE s->>'repositoryId'=r->>'repositoryRef' AND s->>'repository'=r->>'repository'
          AND b->>'repositoryRef'=r->>'repositoryRef' AND b#>>'{grant,repositoryId}'=r->>'repositoryRef'
      )
    ) THEN
      RAISE EXCEPTION 'Revision must use the reviewed installation and repositories' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION occ.guard_github_revision_identity() FROM PUBLIC;
CREATE TRIGGER github_revision_identity BEFORE INSERT ON occ.agent_revisions
FOR EACH ROW EXECUTE FUNCTION occ.guard_github_revision_identity();
