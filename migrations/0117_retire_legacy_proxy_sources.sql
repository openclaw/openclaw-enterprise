-- Retire settled legacy Proxy Source metadata without changing admitted revisions.
DO $$
BEGIN
  IF EXISTS (
    WITH legacy AS (
      SELECT namespace_id, id FROM occ.credential_sources
      WHERE owner_capability = 'credential_proxy'
    ), live_installations AS (
      -- Preflight can run before 0084. That migration marks every existing
      -- installation as not retired when it adds the column.
      SELECT namespace_id, agent_id, revision_id, installation
      FROM occ.egress_installations i
      WHERE NOT coalesce((to_jsonb(i)->>'retired')::boolean, false)
    ), referenced_revisions AS (
      SELECT r.namespace_id, r.admitted_spec
      FROM occ.agent_revisions r
      WHERE EXISTS (
        SELECT FROM occ.agents a
        WHERE (a.namespace_id, a.id, a.active_revision_id) = (r.namespace_id, r.agent_id, r.id)
      ) OR EXISTS (
        SELECT FROM occ.controller_work w
        WHERE (w.namespace_id, w.agent_id, w.revision_id) = (r.namespace_id, r.agent_id, r.id)
          AND w.state IN ('queued', 'claimed')
      ) OR EXISTS (
        SELECT FROM live_installations i
        WHERE (i.namespace_id, i.agent_id, i.revision_id) = (r.namespace_id, r.agent_id, r.id)
      )
    )
    -- The legacy Proxy can own a protected execution even without Sources or routes.
    SELECT 1 FROM referenced_revisions r WHERE r.admitted_spec ? 'egress_plan'
    UNION ALL
    -- Protected Git uses a synthetic family ID, independent of Credential Sources.
    -- Stop can retire the Sandbox before the old issuer finishes retiring its token.
    SELECT 1 FROM occ.prepared_github_families f
    WHERE f.source->>'adoption' IN (
      'credential_proxy_repository_git',
      'credential_proxy_github_repository',
      'credential_proxy_github_installation'
    ) AND (f.enabled OR EXISTS (
      SELECT FROM occ.prepared_github_attempts a
      WHERE a.source_id = f.source_id
        AND a.custody NOT IN ('revoked', 'expired', 'not_issued')
        -- Match preparedAttemptSettled. Current custody requires the old owner.
        -- Other attempts can outlive a lost response until both expiry bounds pass.
        AND (a.custody = 'current' OR greatest(
          -- Before 0063, the upgrade itself starts the conservative clock.
          coalesce((to_jsonb(a)->>'started_at')::timestamptz, clock_timestamp()) + interval '72 minutes',
          a.provider_expires_at + interval '1 minute'
        ) > clock_timestamp())
    ))
    UNION ALL
    SELECT 1 FROM legacy s WHERE
      EXISTS (
        SELECT FROM referenced_revisions r WHERE r.namespace_id = s.namespace_id AND (
          (r.admitted_spec #>> '{harness_auth,method}' = 'credential_source'
            AND r.admitted_spec #>> '{harness_auth,sourceId}' = s.id)
          OR r.admitted_spec->'credential_sources' @> jsonb_build_array(jsonb_build_object('sourceId', s.id))
          OR jsonb_path_exists(r.admitted_spec, '$.egress_plan.routes[*].binding.source.source.id ? (@ == $id)',
            jsonb_build_object('id', s.id))
        )
      ) OR EXISTS (
        SELECT FROM live_installations i
        WHERE i.namespace_id = s.namespace_id
          AND jsonb_path_exists(i.installation, '$.plan.routes[*].binding.source.source.id ? (@ == $id)',
            jsonb_build_object('id', s.id))
      ) OR EXISTS (
        SELECT FROM occ.agent_provisioning_work w WHERE w.namespace_id = s.namespace_id
          AND w.status IN ('queued', 'running') AND (
            (w.plan #>> '{harnessAuth,method}' = 'credential_source' AND w.plan #>> '{harnessAuth,sourceId}' = s.id)
            OR w.plan->'credentialSources' @> jsonb_build_array(jsonb_build_object('sourceId', s.id))
          )
      ) OR EXISTS (
        SELECT FROM occ.credential_withdrawals w
        WHERE (w.namespace_id, w.credential_source_id) = (s.namespace_id, s.id) AND w.state = 'pending'
      ) OR EXISTS (
        SELECT FROM occ.egress_send_receipts r WHERE r.authorized_dispatch IS NOT NULL AND NOT r.settled
          AND r.binding #>> '{material,source,namespaceId}' = s.namespace_id
          AND r.binding #>> '{material,source,source,id}' = s.id
      ) OR EXISTS (
        SELECT FROM occ.prepared_github_families f
        WHERE f.source_id = s.id AND f.source #>> '{key,namespaceId}' = s.namespace_id
          AND (f.enabled OR f.worker_claim IS NOT NULL OR EXISTS (
            SELECT FROM occ.prepared_github_attempts a
            WHERE a.source_id = f.source_id
              AND a.custody NOT IN ('revoked', 'expired', 'not_issued')
          ))
      )
  ) THEN
    RAISE EXCEPTION 'Legacy Proxy Source retirement requires stopping active delivery and settling pending work'
      USING ERRCODE = '55000';
  END IF;
END $$;
--> statement-breakpoint
WITH legacy AS (
  SELECT namespace_id, id FROM occ.credential_sources WHERE owner_capability = 'credential_proxy'
)
UPDATE occ.agents a
SET harness_auth = CASE
      WHEN EXISTS (
        SELECT FROM legacy s WHERE (s.namespace_id, s.id) =
          (a.namespace_id, a.harness_auth_credential_source_id)
      ) THEN NULL ELSE a.harness_auth END,
    credential_sources = (
      SELECT jsonb_agg(binding ORDER BY position)
      FROM jsonb_array_elements(a.credential_sources) WITH ORDINALITY AS selected(binding, position)
      WHERE NOT EXISTS (
        SELECT FROM legacy s WHERE (s.namespace_id, s.id) =
          (a.namespace_id, binding->>'sourceId')
      )
    )
WHERE EXISTS (
  SELECT FROM occ.agent_credential_sources chosen JOIN legacy s
    ON (chosen.namespace_id, chosen.credential_source_id) = (s.namespace_id, s.id)
  WHERE (chosen.namespace_id, chosen.agent_id) = (a.namespace_id, a.id)
);
--> statement-breakpoint
DELETE FROM occ.iam_access_bindings b USING occ.credential_sources s
  WHERE s.owner_capability = 'credential_proxy' AND b.resource_kind = 'credential_source'
    AND (b.namespace_id, b.resource_id) = (s.namespace_id, s.id);
--> statement-breakpoint
DELETE FROM occ.credential_sources WHERE owner_capability = 'credential_proxy';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_sandbox_repository_policy_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ AS $$
BEGIN
  IF NEW.version = OLD.version
    AND NEW.document->'repositoryNetworkPolicy' IS DISTINCT FROM OLD.document->'repositoryNetworkPolicy' THEN
    RAISE EXCEPTION 'Invalid repository network policy transition' USING ERRCODE = '23514';
  END IF;
  IF OLD.document ? 'repositoryNetworkPolicy' AND NOT (NEW.document ? 'repositoryNetworkPolicy') THEN
    IF OLD.document->'repositoryNetworkPolicy' IS DISTINCT FROM '[]'::jsonb THEN
      RAISE EXCEPTION 'Invalid repository network policy transition' USING ERRCODE = '23514';
    END IF;

    -- OCC locks the Agent before saving policy. A direct writer holding the policy row
    -- must refuse if another transaction already holds the Agent lock.
    PERFORM 1 FROM occ.agents
      WHERE namespace_id = NEW.namespace_id AND id = NEW.agent_id
        AND status = 'active' AND desired_runtime_state = 'stopped' AND active_revision_id IS NULL
        AND COALESCE(jsonb_array_length(repository_access->'repositories'), 0) = 0
      FOR UPDATE NOWAIT;
    IF NOT FOUND OR NEW.version::bigint <> OLD.version::bigint + 1
      OR NEW.document->'additions' IS DISTINCT FROM OLD.document->'additions'
      OR EXISTS (
        SELECT 1 FROM occ.controller_work w
        WHERE w.namespace_id = NEW.namespace_id AND w.state IN ('queued', 'claimed') AND (
          (w.agent_id = NEW.agent_id AND (w.agent_target = 'stopped' OR w.revision_id IS NOT NULL))
          OR (w.work_kind = 'provisioning' AND EXISTS (
            SELECT 1 FROM occ.agent_provisioning_work p
            WHERE p.work_id = w.idempotency_key AND p.namespace_id = NEW.namespace_id
              AND p.agent_id = NEW.agent_id
          ))
        )
      ) OR (
        SELECT w.state = 'failed_permanent' FROM occ.controller_work w
        WHERE w.namespace_id = NEW.namespace_id AND w.agent_id = NEW.agent_id
          AND w.agent_target = 'stopped'
        ORDER BY w.created_at DESC, w.idempotency_key DESC LIMIT 1
      ) IS TRUE THEN
      RAISE EXCEPTION 'Agent is not ready to reset its retired repository network policy'
        USING ERRCODE = '23514', CONSTRAINT = 'legacy_repository_policy_reset_not_ready';
    END IF;
  END IF;
  IF NEW.document ? 'application' AND (
    NEW.document ? 'repositoryNetworkPolicy'
    OR EXISTS (
      SELECT 1 FROM occ.agent_revisions
      WHERE namespace_id = NEW.namespace_id AND agent_id = NEW.agent_id
        AND id = NEW.document#>>'{application,revisionId}'
        AND (admitted_spec->'sandbox_policy') ? 'repositoryNetworkPolicy'
    )
  ) THEN
    RAISE EXCEPTION 'Repository network policy requires a new deployment' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
