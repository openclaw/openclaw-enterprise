-- Narrow persisted GitHub App installation token permissions to match coarse-grained v1
-- native Git scoping and staged TokenService Source reachability.

-- Part 1: Active native prepared Git families (credential_proxy_github_repository with
-- network-policy authorization). Narrow grant.permissions on both source and admission to
-- preserve prepared_github_families_check, schedule an immediate check, and retire any
-- current broad attempt so the owner revokes it on startup and mints a narrowed token.
WITH eligible AS (
  SELECT
    f.source_id,
    f.source #> '{grant,permissions}' AS perms,
    f.source #> '{grant,repositories}' AS repos,
    rev.admitted_spec #> '{sandbox_policy,repositoryNetworkPolicy,grants}' AS grants
  FROM occ.prepared_github_families f
  JOIN occ.agent_revisions rev
    ON rev.id = f.source #>> '{session,revisionId}'
   AND rev.namespace_id = f.source #>> '{session,namespaceId}'
   AND rev.agent_id = f.source #>> '{session,agentId}'
  WHERE f.enabled = true
    AND f.source ->> 'adoption' = 'credential_proxy_github_repository'
    AND rev.admitted_spec #>> '{egress_plan,repositoryGitAuthorization}' = 'network-policy'
    AND rev.admitted_spec -> 'sandbox_policy' ? 'repositoryNetworkPolicy'
    AND jsonb_typeof(rev.admitted_spec #> '{sandbox_policy,repositoryNetworkPolicy,grants}') = 'array'
    AND jsonb_array_length(rev.admitted_spec #> '{sandbox_policy,repositoryNetworkPolicy,grants}') > 0
),
computed AS (
  SELECT
    e.source_id,
    e.perms,
    jsonb_strip_nulls(
      jsonb_build_object(
        'metadata', 'read',
        'contents', git.contents,
        'workflows', CASE
          WHEN git.contents = 'write' AND e.perms ->> 'workflows' = 'write' THEN 'write'
          ELSE NULL
        END,
        'issues', CASE
          WHEN NOT rest.allow_rest THEN NULL
          WHEN e.perms ->> 'issues' = 'write' THEN CASE WHEN rest.allow_issues_write THEN 'write' ELSE 'read' END
          WHEN e.perms ->> 'issues' = 'read' THEN 'read'
          ELSE NULL
        END,
        'pull_requests', CASE
          WHEN NOT rest.allow_rest THEN NULL
          WHEN e.perms ->> 'pull_requests' = 'write' THEN CASE WHEN rest.allow_pulls_write THEN 'write' ELSE 'read' END
          WHEN e.perms ->> 'pull_requests' = 'read' THEN 'read'
          ELSE NULL
        END
      )
    ) AS narrowed
  FROM eligible e
  CROSS JOIN LATERAL (
    SELECT
      CASE
        WHEN e.perms ->> 'contents' = 'write' THEN
          CASE
            WHEN EXISTS (
              SELECT 1 FROM jsonb_array_elements(e.grants) AS g(entry)
              WHERE g.entry ->> 'access' = 'write'
            ) THEN 'write'
            ELSE 'read'
          END
        WHEN e.perms ->> 'contents' = 'read' THEN 'read'
        ELSE NULL
      END AS contents,
      (
        jsonb_array_length(e.repos) > 0
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(e.repos) AS r(entry)
          WHERE NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(e.grants) AS g(entry)
            WHERE lower(g.entry ->> 'repository') = lower(r.entry ->> 'repository')
          )
        )
      ) AS all_repos_granted
  ) git
  CROSS JOIN LATERAL (
    SELECT
      coalesce(bool_or(op.issues <> 'none' OR op.pull_requests <> 'none'), false) AS allow_rest,
      coalesce(bool_or(op.issues = 'write'), false) AS allow_issues_write,
      coalesce(bool_or(op.pull_requests = 'write'), false) AS allow_pulls_write
    FROM jsonb_array_elements(e.grants) AS g(entry)
    CROSS JOIN LATERAL (
      SELECT
        (
          (e.perms ->> 'issues' IN ('read', 'write') OR e.perms ->> 'pull_requests' IN ('read', 'write'))
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(e.repos) AS r(entry)
            WHERE lower(r.entry ->> 'repository') = lower(g.entry ->> 'repository')
          )
        ) AS has_rest,
        coalesce(g.entry #>> '{apiLimits,issues}', g.entry #>> '{apiLimits,default}') AS lim_issues,
        coalesce(g.entry #>> '{apiLimits,pull_requests}', g.entry #>> '{apiLimits,default}') AS lim_pulls
    ) cfg
    CROSS JOIN LATERAL (
      SELECT
        CASE
          WHEN NOT (cfg.has_rest AND e.perms ->> 'issues' IN ('read', 'write')) OR cfg.lim_issues = 'none' THEN 'none'
          WHEN g.entry ->> 'access' = 'write' AND e.perms ->> 'issues' = 'write' AND coalesce(cfg.lim_issues, '') <> 'read' THEN 'write'
          ELSE 'read'
        END AS issues,
        CASE
          WHEN NOT (cfg.has_rest AND e.perms ->> 'pull_requests' IN ('read', 'write')) OR cfg.lim_pulls = 'none' THEN 'none'
          WHEN g.entry ->> 'access' = 'write' AND e.perms ->> 'pull_requests' = 'write' AND git.all_repos_granted AND coalesce(cfg.lim_pulls, '') <> 'read' THEN 'write'
          ELSE 'read'
        END AS pull_requests
    ) op
  ) rest
),
updated AS (
  UPDATE occ.prepared_github_families f
  SET source = jsonb_set(f.source, '{grant,permissions}', c.narrowed),
      admission = jsonb_set(f.admission, '{grant,permissions}', c.narrowed),
      next_check_at = clock_timestamp()
  FROM computed c
  WHERE f.source_id = c.source_id
    AND c.narrowed <> c.perms
  RETURNING f.source_id
)
UPDATE occ.prepared_github_attempts a
SET custody = 'retire'
FROM updated u
WHERE a.source_id = u.source_id
  AND a.custody = 'current';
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
