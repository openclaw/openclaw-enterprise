LOCK TABLE occ.configurations, occ.agent_revisions, occ.agent_provisioning_work IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- Upgrade preflight also runs this guard read-only, before stopping any Agents.
-- Installations before 0029 have no provisioning queue.
DO $$
DECLARE pending boolean := false;
BEGIN
  IF to_regclass('occ.agent_provisioning_work') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM occ.agent_provisioning_work
      WHERE status IN ('queued', 'running')
        AND plan @? '$.configuration.secretBindings.* ? (@.source.kind == "secret")'
    ) INTO pending;
  END IF;
  IF pending
    OR EXISTS (
      SELECT 1 FROM occ.configurations
      WHERE secret_bindings @? '$.* ? (@.source.kind == "secret")'
    )
    OR EXISTS (
      SELECT 1 FROM occ.agent_revisions
      WHERE admitted_spec ? 'secret_driver_id'
        OR admitted_spec @? '$.secret_bindings.* ? (@.source.kind == "secret")'
    ) THEN
    RAISE EXCEPTION 'Retire Configuration Secret bindings from drafts, retained revisions and pending provisioning on the installed release before upgrading.'
      USING ERRCODE = '55000';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.secret_bindings_are_valid(
  bindings jsonb,
  expected_namespace_id text
) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT
    jsonb_typeof(bindings) = 'object'
    AND expected_namespace_id
      ~ '^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND (SELECT count(*) FROM jsonb_each(bindings)) <= 64
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_each(bindings) AS entry(destination, binding)
      WHERE destination !~ '^[A-Za-z_][A-Za-z0-9_]{0,252}$'
        OR destination ~* '^(OPENCLAW_|CODEX_|OCC_|KUBERNETES_|KUBECONFIG$|APP_SERVER_|NODE_|LD_|DYLD_|PYTHON|SSL_|TLS_|NPM_|PNPM_|OTEL_)'
        OR upper(destination) IN (
          'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'ENV', 'BASH_ENV',
          'IFS', 'TMPDIR', 'TMP', 'TEMP', 'HTTP_PROXY', 'HTTPS_PROXY',
          'ALL_PROXY', 'NO_PROXY', 'LOG_FORMAT', 'RUST_LOG'
        )
        OR destination ~* '^(OPENAI_|ANTHROPIC_|OCE_MODEL_API_KEY$)'
        OR jsonb_typeof(binding) IS DISTINCT FROM 'object'
        OR NOT (binding ? 'source')
        OR binding - 'source' - 'delivery' <> '{}'::jsonb
        OR jsonb_typeof(binding->'source') IS DISTINCT FROM 'object'
        OR NOT ((binding->'source') ?& ARRAY['kind', 'namespaceId', 'id'])
        OR (binding->'source') - 'kind' - 'namespaceId' - 'id' <> '{}'::jsonb
        OR binding #> '{source,kind}' IS DISTINCT FROM '"credential_source"'::jsonb
        OR jsonb_typeof(binding #> '{source,namespaceId}') IS DISTINCT FROM 'string'
        OR binding #>> '{source,namespaceId}' IS DISTINCT FROM expected_namespace_id
        OR jsonb_typeof(binding #> '{source,id}') IS DISTINCT FROM 'string'
        OR binding #>> '{source,id}'
          !~ '^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        OR (
          binding ? 'delivery'
          AND (
            jsonb_typeof(binding->'delivery') IS DISTINCT FROM 'object'
            OR NOT ((binding->'delivery') ? 'type')
            OR (binding->'delivery') - 'type' <> '{}'::jsonb
            OR jsonb_typeof(binding #> '{delivery,type}') IS DISTINCT FROM 'string'
            OR binding #>> '{delivery,type}' <> 'env'
          )
        )
    );
$$;
--> statement-breakpoint
-- Keep the existing NOT VALID boundary. Older snapshots can lack Harness
-- settings and must remain available for cleanup. Harness auth keeps its own
-- nested secretDriverId when the model uses a Namespace Secret.
ALTER TABLE occ.agent_revisions
  DROP CONSTRAINT agent_revisions_admitted_snapshot,
  ADD CONSTRAINT agent_revisions_admitted_snapshot CHECK (
    (admitted_spec ?& ARRAY[
      'configuration_id', 'configuration_kind', 'configuration_generation',
      'draft_spec', 'harness', 'compute', 'harness_auth'
    ])
    AND (admitted_spec
      - 'configuration_id' - 'configuration_kind' - 'configuration_generation'
      - 'draft_spec' - 'harness' - 'compute' - 'sandbox_driver_id' - 'sandbox_policy'
      - 'secret_bindings' - 'gateway_token_service_instance_id' - 'harness_auth' - 'credential_sources' - 'plugins' - 'plugin_approvers'
      - 'repository_credentials' - 'egress_plan' - 'execution_admission' - 'credential_deployment') = '{}'::jsonb
    AND jsonb_typeof(admitted_spec->'configuration_id') = 'string'
    AND (admitted_spec->>'configuration_id') ~ '^cfg_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND jsonb_typeof(admitted_spec->'configuration_kind') = 'string'
    AND (admitted_spec->>'configuration_kind') = 'agent'
    AND jsonb_typeof(admitted_spec->'configuration_generation') = 'number'
    AND (admitted_spec->>'configuration_generation')::numeric BETWEEN 1 AND 9007199254740991
    AND mod((admitted_spec->>'configuration_generation')::numeric, 1) = 0
    AND jsonb_typeof(admitted_spec->'draft_spec') = 'object'
    AND jsonb_typeof(admitted_spec->'harness') = 'object'
    AND ((admitted_spec->'harness') ?& ARRAY['id', 'version', 'mode', 'overrides', 'configuration'])
    AND ((admitted_spec->'harness') - 'id' - 'version' - 'mode' - 'overrides' - 'configuration') = '{}'::jsonb
    AND jsonb_typeof(admitted_spec #> '{harness,overrides}') = 'object'
    AND jsonb_typeof(admitted_spec #> '{harness,configuration}') = 'object'
    AND jsonb_typeof(admitted_spec #> '{harness,id}') = 'string'
    AND COALESCE(btrim(admitted_spec #>> '{harness,id}'), '') <> ''
    AND jsonb_typeof(admitted_spec #> '{harness,version}') = 'string'
    AND COALESCE(btrim(admitted_spec #>> '{harness,version}'), '') <> ''
    AND jsonb_typeof(admitted_spec #> '{harness,mode}') = 'string'
    AND (admitted_spec #>> '{harness,mode}') IN ('embedded', 'dedicated')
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
      occ.harness_auth_is_valid((admitted_spec->'harness_auth') - 'protectedExecutionVersion', namespace_id, true)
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
  ) NOT VALID;
