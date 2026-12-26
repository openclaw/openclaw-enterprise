-- Serialize the check and cleanup with deployment, enrollment and credential settlement.
LOCK TABLE occ.agents, occ.agent_revisions, occ.sandbox_policies, occ.controller_work, occ.agent_provisioning_work,
  occ.credential_sources, occ.credential_withdrawals, occ.egress_installations,
  occ.egress_send_receipts, occ.prepared_github_families, occ.prepared_github_attempts
  IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- The read-only preflight also runs this guard on releases before 0117.
-- Only fixed actions and canonical IDs may enter an operator diagnostic.
DO $$
DECLARE
  uuid_v4 CONSTANT text := '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
  blockers jsonb;
BEGIN
  WITH legacy AS (
    SELECT namespace_id, id FROM occ.credential_sources WHERE owner_capability = 'credential_proxy'
  ), live_installations AS (
    -- Before 0084 every enrollment is still live.
    SELECT namespace_id, agent_id, revision_id, installation
    FROM occ.egress_installations i
    WHERE NOT coalesce((to_jsonb(i)->>'retired')::boolean, false)
  ), owners(namespace_id, agent_id, revision_id, action) AS (
    SELECT namespace_id, id, active_revision_id, 'stop'
    FROM occ.agents WHERE active_revision_id IS NOT NULL
    UNION ALL
    SELECT namespace_id, agent_id, revision_id, 'work'
    FROM occ.controller_work WHERE state IN ('queued', 'claimed') AND revision_id IS NOT NULL
    UNION ALL
    SELECT namespace_id, agent_id, revision_id, 'delivery' FROM live_installations
  ), legacy_policies AS (
    -- Only separately saved policies on Agents with protected history are
    -- reset. A current deployment's derived Git grants are never edited.
    -- 0095 copies old repository_bindings when no repository_access exists.
    SELECT a.namespace_id, a.id AS agent_id, a.status, a.desired_runtime_state, a.active_revision_id,
           CASE WHEN a.repository_access IS NULL THEN to_jsonb(a) #> '{repository_bindings,0}'
             ELSE a.repository_access #> '{repositories,0}' END IS NOT NULL AS has_repositories
    FROM occ.sandbox_policies p JOIN occ.agents a
      ON (a.namespace_id, a.id) = (p.namespace_id, p.agent_id)
    WHERE p.document ? 'repositoryNetworkPolicy' AND EXISTS (
      SELECT FROM occ.agent_revisions r
      WHERE (r.namespace_id, r.agent_id) = (a.namespace_id, a.id)
        AND r.admitted_spec #>> '{execution_admission,mode}' = 'protected'
    )
  ), pending(namespace_id, agent_id, action) AS (
    -- Preserve the existing reset requirements. Removing an empty policy
    -- while repositories remain selected can restore withdrawn access.
    SELECT namespace_id, agent_id, 'clear' FROM legacy_policies
    WHERE has_repositories
    UNION ALL
    SELECT namespace_id, agent_id, 'stop' FROM legacy_policies p
    WHERE desired_runtime_state <> 'stopped' OR active_revision_id IS NOT NULL OR (
      SELECT w.state = 'failed_permanent' FROM occ.controller_work w
      WHERE (w.namespace_id, w.agent_id) = (p.namespace_id, p.agent_id) AND w.agent_target = 'stopped'
      ORDER BY w.created_at DESC, w.idempotency_key DESC LIMIT 1
    ) IS TRUE
    UNION ALL
    SELECT namespace_id, agent_id, 'work' FROM legacy_policies p
    WHERE status <> 'active' OR EXISTS (
      SELECT FROM occ.controller_work w
      WHERE w.namespace_id = p.namespace_id AND w.state IN ('queued', 'claimed') AND (
        (w.agent_id = p.agent_id AND (w.agent_target = 'stopped' OR w.revision_id IS NOT NULL))
        OR (w.work_kind = 'provisioning' AND EXISTS (
          SELECT FROM occ.agent_provisioning_work q
          WHERE q.work_id = w.idempotency_key AND (q.namespace_id, q.agent_id) = (p.namespace_id, p.agent_id)
        ))
      )
    )
    UNION ALL
    -- An execution can still belong to the Proxy without any Source or route.
    SELECT r.namespace_id, r.agent_id, o.action
    FROM owners o JOIN occ.agent_revisions r
      ON (r.namespace_id, r.agent_id, r.id) = (o.namespace_id, o.agent_id, o.revision_id)
    WHERE r.admitted_spec ? 'egress_plan'
      OR r.admitted_spec #>> '{execution_admission,mode}' = 'protected'
      OR EXISTS (
        SELECT FROM legacy s WHERE r.namespace_id = s.namespace_id AND (
          (r.admitted_spec #>> '{harness_auth,method}' = 'credential_source'
            AND r.admitted_spec #>> '{harness_auth,sourceId}' = s.id)
          OR r.admitted_spec->'credential_sources' @> jsonb_build_array(jsonb_build_object('sourceId', s.id))
        )
      )
    UNION ALL
    SELECT i.namespace_id, i.agent_id, 'delivery'
    FROM live_installations i JOIN legacy s USING (namespace_id)
    WHERE jsonb_path_exists(i.installation, '$.plan.routes[*].binding.source.source.id ? (@ == $id)',
      jsonb_build_object('id', s.id))
    UNION ALL
    SELECT w.namespace_id, w.agent_id, 'work'
    FROM occ.agent_provisioning_work w JOIN legacy s USING (namespace_id)
    WHERE w.status IN ('queued', 'running') AND (
      (w.plan #>> '{harnessAuth,method}' = 'credential_source' AND w.plan #>> '{harnessAuth,sourceId}' = s.id)
      OR w.plan->'credentialSources' @> jsonb_build_array(jsonb_build_object('sourceId', s.id))
    )
    UNION ALL
    SELECT w.namespace_id, w.agent_id, 'withdrawal'
    FROM occ.credential_withdrawals w JOIN legacy s
      ON (w.namespace_id, w.credential_source_id) = (s.namespace_id, s.id)
    WHERE w.state = 'pending'
    UNION ALL
    SELECT s.namespace_id, r.authorized_dispatch #>> '{association,execution,agentId}', 'delivery'
    FROM occ.egress_send_receipts r JOIN legacy s
      ON r.binding #>> '{material,source,namespaceId}' = s.namespace_id
      AND r.binding #>> '{material,source,source,id}' = s.id
    WHERE r.authorized_dispatch IS NOT NULL AND NOT r.settled
    UNION ALL
    SELECT s.namespace_id, f.source #>> '{session,agentId}', 'git'
    FROM occ.prepared_github_families f JOIN legacy s
      ON f.source_id = s.id AND f.source #>> '{key,namespaceId}' = s.namespace_id
    WHERE f.enabled OR f.worker_claim IS NOT NULL OR EXISTS (
      SELECT FROM occ.prepared_github_attempts a WHERE a.source_id = f.source_id
        AND a.custody NOT IN ('revoked', 'expired', 'not_issued')
    )
    UNION ALL
    -- Git families can outlive Stop and have no Credential Source. As in 0117,
    -- current custody always needs its issuer. For lost responses use both clocks.
    SELECT f.source #>> '{session,namespaceId}', f.source #>> '{session,agentId}', 'git'
    FROM occ.prepared_github_families f
    WHERE f.source->>'adoption' IN (
      'credential_proxy_repository_git',
      'credential_proxy_github_repository',
      'credential_proxy_github_installation'
    ) AND (f.enabled OR EXISTS (
      SELECT FROM occ.prepared_github_attempts a
      WHERE a.source_id = f.source_id
        AND a.custody NOT IN ('revoked', 'expired', 'not_issued')
        AND (a.custody = 'current' OR greatest(
          -- Before 0063 there is no started_at. Start the conservative clock now.
          coalesce((to_jsonb(a)->>'started_at')::timestamptz, clock_timestamp()) + interval '72 minutes',
          a.provider_expires_at + interval '1 minute'
        ) > clock_timestamp())
    ))
  ), report AS (
    SELECT DISTINCT
      CASE WHEN namespace_id COLLATE "C" ~ ('^ns_' || uuid_v4) THEN namespace_id ELSE '-' END AS ns,
      CASE WHEN agent_id COLLATE "C" ~ ('^agt_' || uuid_v4) THEN agent_id ELSE '-' END AS agent,
      action
    FROM pending
  )
  SELECT jsonb_agg(jsonb_build_array(ns, agent, action) ORDER BY ns, agent, action)
  INTO blockers FROM report;

  IF blockers IS NOT NULL THEN
    RAISE EXCEPTION 'Legacy Proxy Source retirement requires stopping active delivery and settling pending work'
      USING ERRCODE = '55000', DETAIL = blockers::text;
  END IF;
END $$;
--> statement-breakpoint
-- Withdraw any remaining saved grants, then reset the explicit deny-all
-- list. Both transitions go through the ordinary policy guards. Preserve
-- unrelated network rules, applied evidence and the policy's identity.
UPDATE occ.sandbox_policies p
SET version = version + 1,
    document = jsonb_set(document, '{version}', to_jsonb(version + 1))
      || '{"repositoryNetworkPolicy":[]}'::jsonb
WHERE document->'repositoryNetworkPolicy' <> '[]'::jsonb AND EXISTS (
  SELECT FROM occ.agent_revisions r
  WHERE (r.namespace_id, r.agent_id) = (p.namespace_id, p.agent_id)
    AND r.admitted_spec #>> '{execution_admission,mode}' = 'protected'
);
--> statement-breakpoint
UPDATE occ.sandbox_policies p
SET version = version + 1,
    document = jsonb_set(document - 'repositoryNetworkPolicy', '{version}', to_jsonb(version + 1))
WHERE document->'repositoryNetworkPolicy' = '[]'::jsonb AND EXISTS (
  SELECT FROM occ.agent_revisions r
  WHERE (r.namespace_id, r.agent_id) = (p.namespace_id, p.agent_id)
    AND r.admitted_spec #>> '{execution_admission,mode}' = 'protected'
);
--> statement-breakpoint
-- Keep the same requirements for runnable revisions. Only a closed set of
-- summary fields can survive retirement, without an execution admission.
ALTER TABLE occ.agent_revisions
  DROP CONSTRAINT agent_revisions_egress_scope,
  DROP CONSTRAINT agent_revisions_execution_admission,
  DROP CONSTRAINT agent_revisions_admitted_snapshot,
  ADD CONSTRAINT agent_revisions_execution_admission CHECK (
    admitted_spec ? 'retired' OR COALESCE(
      jsonb_typeof(admitted_spec->'execution_admission') = 'object'
      AND (admitted_spec->'execution_admission') ?& ARRAY['version', 'mode']
      AND ((admitted_spec->'execution_admission') - 'version' - 'mode' - 'repositoryNetworkPolicyVersion') = '{}'::jsonb
      AND (
        (admitted_spec->'execution_admission'->>'mode' = 'unprotected'
          AND admitted_spec #> '{execution_admission,version}' = '2'::jsonb
          AND NOT (admitted_spec ? 'egress_plan')
          AND NOT ((admitted_spec->'harness_auth') ? 'protectedExecutionVersion'))
        OR (admitted_spec #>> '{execution_admission,mode}' = 'standalone'
          AND admitted_spec #> '{execution_admission,version}' = '8'::jsonb
          AND NOT (admitted_spec ? 'egress_plan')
          AND NOT ((admitted_spec->'harness_auth') ? 'protectedExecutionVersion')
          AND NOT ((admitted_spec->'harness_auth') ? 'startup')
          AND occ.standalone_credential_deployment_is_valid(admitted_spec, namespace_id))
      )
      AND (admitted_spec #>> '{execution_admission,mode}' = 'standalone' OR (
        NOT (admitted_spec ? 'credential_deployment')
        AND (
          (NOT ((admitted_spec->'harness_auth') ? 'tokenServiceInstanceId')
            AND NOT COALESCE(jsonb_path_exists(admitted_spec->'credential_sources', '$[*] ? (exists(@.tokenServiceInstanceId))'), false))
          OR (admitted_spec #>> '{execution_admission,mode}' = 'unprotected'
            AND ((admitted_spec #>> '{harness,id}' = 'openclaw'
                AND admitted_spec #>> '{harness,mode}' = 'embedded'
                AND NOT ((admitted_spec->'harness_auth') ? 'startup'))
              OR (admitted_spec #>> '{harness,id}' = 'codex'
                AND admitted_spec #>> '{harness,mode}' = 'dedicated'
                AND (admitted_spec->'harness_auth') ? 'startup'))
            AND admitted_spec #>> '{harness_auth,method}' = 'credential_source'
            AND admitted_spec #>> '{harness_auth,sourceType}' = 'static'
            AND jsonb_typeof(admitted_spec #> '{harness_auth,tokenServiceInstanceId}') = 'string'
            AND COALESCE(jsonb_path_query_array(admitted_spec->'credential_sources', '$[*] ? (exists(@.tokenServiceInstanceId))'), '[]'::jsonb) IN (
              '[]'::jsonb,
              jsonb_build_array(jsonb_build_object(
                'sourceId', admitted_spec #> '{harness_auth,sourceId}',
                'sourceType', 'static',
                'tokenServiceInstanceId', admitted_spec #> '{harness_auth,tokenServiceInstanceId}'
              ))))
        )
      )), false)
  ) NOT VALID,
  ADD CONSTRAINT agent_revisions_admitted_snapshot CHECK (
    (admitted_spec ?& ARRAY['configuration_id', 'configuration_generation', 'harness'])
    AND jsonb_typeof(admitted_spec->'configuration_id') = 'string'
    AND (admitted_spec->>'configuration_id') ~ '^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND jsonb_typeof(admitted_spec->'configuration_generation') = 'number'
    AND (admitted_spec->>'configuration_generation')::numeric
      BETWEEN 1 AND 9007199254740991
    AND mod((admitted_spec->>'configuration_generation')::numeric, 1) = 0
    AND jsonb_typeof(admitted_spec->'harness') = 'object'
    AND (admitted_spec->'harness') ?& ARRAY['id', 'version', 'mode']
    AND jsonb_typeof(admitted_spec #> '{harness,id}') = 'string'
    AND COALESCE(btrim(admitted_spec #>> '{harness,id}'), '') <> ''
    AND jsonb_typeof(admitted_spec #> '{harness,version}') = 'string'
    AND COALESCE(btrim(admitted_spec #>> '{harness,version}'), '') <> ''
    AND jsonb_typeof(admitted_spec #> '{harness,mode}') = 'string'
    AND (admitted_spec #>> '{harness,mode}') IN ('embedded', 'dedicated')
    AND CASE WHEN admitted_spec ? 'retired' THEN
      admitted_spec->'retired' = 'true'::jsonb
      AND admitted_spec - 'retired' - 'configuration_id' - 'configuration_generation' - 'harness' = '{}'::jsonb
      AND (admitted_spec->'harness') - 'id' - 'version' - 'mode' = '{}'::jsonb
      AND network_proxy_url IS NULL
    ELSE
      (admitted_spec ?& ARRAY[
        'configuration_kind', 'draft_spec', 'compute', 'harness_auth'
      ])
      AND (admitted_spec
        - 'configuration_id' - 'configuration_kind' - 'configuration_generation'
        - 'draft_spec' - 'harness' - 'compute' - 'sandbox_driver_id' - 'sandbox_policy'
        - 'secret_bindings' - 'gateway_token_service_instance_id' - 'harness_auth' - 'credential_sources' - 'plugins'
        - 'plugin_approvers' - 'repository_credentials' - 'execution_admission' - 'credential_deployment') = '{}'::jsonb
      AND jsonb_typeof(admitted_spec->'configuration_kind') = 'string'
      AND (admitted_spec->>'configuration_kind') = 'agent'
      AND jsonb_typeof(admitted_spec->'draft_spec') = 'object'
      AND ((admitted_spec->'harness') ?& ARRAY['overrides', 'configuration'])
      AND ((admitted_spec->'harness') - 'id' - 'version' - 'mode' - 'overrides' - 'configuration') = '{}'::jsonb
      AND jsonb_typeof(admitted_spec #> '{harness,overrides}') = 'object'
      AND jsonb_typeof(admitted_spec #> '{harness,configuration}') = 'object'
      AND jsonb_typeof(admitted_spec->'compute') = 'object'
      AND ((admitted_spec->'compute') ?& ARRAY['id', 'implementation'])
      AND ((admitted_spec->'compute') - 'id' - 'implementation' - 'admission' - 'runtimeInputs') = '{}'::jsonb
      AND jsonb_typeof(admitted_spec #> '{compute,id}') = 'string'
      AND COALESCE(btrim(admitted_spec #>> '{compute,id}'), '') <> ''
      AND jsonb_typeof(admitted_spec #> '{compute,implementation}') = 'string'
      AND COALESCE(btrim(admitted_spec #>> '{compute,implementation}'), '') <> ''
      AND (
        NOT ((admitted_spec->'compute') ? 'admission')
        OR (jsonb_typeof(admitted_spec #> '{compute,admission}') = 'string'
            AND char_length(admitted_spec #>> '{compute,admission}') BETWEEN 1 AND 1024
            AND (admitted_spec #>> '{compute,admission}') ~ '^[ -~]+$')
      )
      AND (
        NOT ((admitted_spec->'compute') ? 'runtimeInputs')
        OR (jsonb_typeof(admitted_spec #> '{compute,runtimeInputs}') = 'string'
            AND char_length(admitted_spec #>> '{compute,runtimeInputs}') BETWEEN 1 AND 4096
            AND (admitted_spec #>> '{compute,runtimeInputs}') ~ '^[ -~]+$')
      )
      AND (
        NOT (admitted_spec ? 'sandbox_driver_id')
        OR (
          jsonb_typeof(admitted_spec->'sandbox_driver_id') = 'string'
          AND COALESCE(btrim(admitted_spec->>'sandbox_driver_id'), '') <> ''
        )
      )
      AND (
        NOT (admitted_spec ? 'secret_bindings')
        OR occ.secret_bindings_are_valid(admitted_spec->'secret_bindings', namespace_id)
      )
      AND CASE WHEN jsonb_typeof(admitted_spec->'harness_auth') = 'object' THEN
        occ.harness_auth_is_valid((admitted_spec->'harness_auth'), namespace_id, true)
      ELSE false END
      AND (
        NOT (admitted_spec ? 'repository_credentials')
        OR occ.repository_credentials_are_valid(admitted_spec->'repository_credentials')
      )
      AND (
        NOT (admitted_spec ? 'plugins')
        OR jsonb_typeof(admitted_spec->'plugins') = 'object'
      )
      AND (
        NOT (admitted_spec ? 'plugin_approvers')
        OR (jsonb_typeof(admitted_spec->'plugin_approvers') = 'array'
          AND jsonb_array_length(admitted_spec->'plugin_approvers') <= 64)
      )
      AND (
        NOT (admitted_spec ? 'credential_sources')
        OR occ.credential_source_snapshots_are_valid(admitted_spec->'credential_sources')
      )
    END
  ) NOT VALID;
--> statement-breakpoint
DROP FUNCTION occ.repository_git_network_admission_is_valid(jsonb);
--> statement-breakpoint
ALTER TABLE occ.agent_revisions DISABLE TRIGGER agent_revisions_are_immutable;
--> statement-breakpoint
-- Retain revision identity for audit, IAM, history and monotonic numbering.
-- Do not turn old work into an unprotected deployment by assigning it v2.
UPDATE occ.agent_revisions
SET admitted_spec = jsonb_build_object(
      'retired', true,
      'configuration_id', admitted_spec->'configuration_id',
      'configuration_generation', admitted_spec->'configuration_generation',
      'harness', jsonb_build_object(
        'id', admitted_spec #> '{harness,id}',
        'version', admitted_spec #> '{harness,version}',
        'mode', admitted_spec #> '{harness,mode}'
      )
    ),
    network_proxy_url = NULL,
    network_proxy_admission = NULL,
    network_proxy_credential_source_id = NULL,
    network_proxy_token_service_instance_id = NULL
WHERE admitted_spec #>> '{execution_admission,mode}' = 'protected';
--> statement-breakpoint
ALTER TABLE occ.agent_revisions ENABLE TRIGGER agent_revisions_are_immutable;
--> statement-breakpoint
-- The snapshot constraint remains NOT VALID for unrelated pre-0088 rows.
ALTER TABLE occ.agent_revisions VALIDATE CONSTRAINT agent_revisions_execution_admission;
