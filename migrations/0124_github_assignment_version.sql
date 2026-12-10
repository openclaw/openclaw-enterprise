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
-- Backfill assignmentVersion on existing discovered GitHub account assignments so
-- conditional Clear requests against upgraded Agents succeed instead of returning 409.
UPDATE occ.agents
SET repository_access = jsonb_set(
  repository_access,
  '{assignmentVersion}',
  to_jsonb(replace(gen_random_uuid()::text, '-', '')),
  true
)
WHERE repository_access IS NOT NULL
  AND repository_access ? 'githubInstallationId'
  AND NOT (repository_access ? 'assignmentVersion');
