-- Narrow persisted GitHub App installation token permissions to match coarse-grained v1
-- native Git scoping and staged TokenService Source reachability.

-- Part 1: Strictly monotonic cutover function for active native prepared Git families
-- (credential_proxy_github_repository). Because Namespace-level apiLimits live in the
-- runtime registry rather than PostgreSQL, the prepared Git owner computes the exact
-- narrowed grant permissions at runtime and invokes this function to cut over a live
-- pre-narrowing family without ever broadening permissions or mutating any other field.
CREATE FUNCTION occ.narrow_prepared_github_family(
  p_source_id text,
  p_source jsonb,
  p_admission jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  existing_source jsonb;
  existing_admission jsonb;
  existing_perms jsonb;
  next_perms jsonb;
BEGIN
  IF p_source_id IS NULL OR p_source IS NULL OR p_admission IS NULL THEN
    RETURN false;
  END IF;
  IF jsonb_typeof(p_source) IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_admission) IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;

  SELECT f.source, f.admission
  INTO existing_source, existing_admission
  FROM occ.prepared_github_families f
  WHERE f.source_id = p_source_id
    AND f.enabled = true
    AND f.source ->> 'adoption' = 'credential_proxy_github_repository'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  existing_perms := existing_source #> '{grant,permissions}';
  next_perms := p_source #> '{grant,permissions}';

  IF jsonb_typeof(existing_perms) IS DISTINCT FROM 'object'
    OR jsonb_typeof(next_perms) IS DISTINCT FROM 'object'
    OR next_perms = existing_perms
    OR next_perms ->> 'metadata' IS DISTINCT FROM 'read'
    OR (p_admission -> 'grant') IS DISTINCT FROM (p_source -> 'grant') THEN
    RETURN false;
  END IF;

  -- Every field outside grant.permissions must remain byte-for-byte identical.
  IF jsonb_set(existing_source, '{grant,permissions}', '{}'::jsonb, false)
       IS DISTINCT FROM jsonb_set(p_source, '{grant,permissions}', '{}'::jsonb, false)
    OR jsonb_set(existing_admission, '{grant,permissions}', '{}'::jsonb, false)
       IS DISTINCT FROM jsonb_set(p_admission, '{grant,permissions}', '{}'::jsonb, false) THEN
    RETURN false;
  END IF;

  -- Strict monotonic narrowing: every requested permission must already exist at an equal or broader level.
  IF EXISTS (
    SELECT 1
    FROM jsonb_each(next_perms) AS req(name, val)
    WHERE req.name !~ '^[a-z][a-z0-9_]{0,63}$'
      OR jsonb_typeof(req.val) IS DISTINCT FROM 'string'
      OR (req.val #>> '{}') NOT IN ('read', 'write')
      OR NOT (existing_perms ? req.name)
      OR jsonb_typeof(existing_perms -> req.name) IS DISTINCT FROM 'string'
      OR (existing_perms ->> req.name) NOT IN ('read', 'write')
      OR NOT (
        (req.val #>> '{}') = (existing_perms ->> req.name)
        OR ((req.val #>> '{}') = 'read' AND (existing_perms ->> req.name) = 'write')
      )
  ) THEN
    RETURN false;
  END IF;

  UPDATE occ.prepared_github_families
  SET source = p_source,
      admission = p_admission,
      next_check_at = clock_timestamp()
  WHERE source_id = p_source_id;

  UPDATE occ.prepared_github_attempts
  SET custody = 'retire'
  WHERE source_id = p_source_id
    AND custody = 'current';

  RETURN true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.narrow_prepared_github_family(text, jsonb, jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.narrow_prepared_github_family(text, jsonb, jsonb) TO occ_app;
--> statement-breakpoint
-- Part 2: TokenService GitHub App Sources. Narrow github_app_scope.permissions to capabilities
-- reachable through staged repository policy while keeping the immutability trigger enforced.
ALTER TABLE occ.credential_sources DISABLE TRIGGER credential_source_github_app_scope_is_immutable;
--> statement-breakpoint
WITH computed AS (
  SELECT
    id,
    github_app_scope -> 'permissions' AS perms,
    jsonb_strip_nulls(
      jsonb_build_object(
        'metadata', 'read',
        'contents', CASE
          WHEN github_app_scope #>> '{permissions,contents}' IN ('read', 'write')
            THEN github_app_scope #>> '{permissions,contents}'
          ELSE NULL
        END,
        'workflows', CASE
          WHEN github_app_scope #>> '{permissions,contents}' = 'write'
            AND github_app_scope #>> '{permissions,workflows}' = 'write'
            THEN 'write'
          ELSE NULL
        END,
        'pull_requests', CASE
          WHEN github_app_scope #>> '{permissions,contents}' = 'write'
            AND github_app_scope #>> '{permissions,pull_requests}' = 'write'
            THEN 'write'
          ELSE NULL
        END
      )
    ) AS narrowed
  FROM occ.credential_sources
  WHERE owner_capability = 'token_service'
    AND type = 'github-app-installation'
    AND github_app_scope IS NOT NULL
)
UPDATE occ.credential_sources cs
SET github_app_scope = jsonb_set(cs.github_app_scope, '{permissions}', c.narrowed)
FROM computed c
WHERE cs.id = c.id
  AND c.narrowed <> c.perms;
--> statement-breakpoint
ALTER TABLE occ.credential_sources ENABLE TRIGGER credential_source_github_app_scope_is_immutable;
