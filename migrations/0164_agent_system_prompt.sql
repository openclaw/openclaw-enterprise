CREATE TABLE occ.installation_agent_system_prompt (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  version integer NOT NULL CONSTRAINT installation_prompt_version CHECK (version > 0),
  template text CONSTRAINT installation_prompt_size CHECK (octet_length(template) <= 8192),
  updated_at timestamptz NOT NULL,
  updated_by text NOT NULL
);
--> statement-breakpoint
REVOKE ALL ON occ.installation_agent_system_prompt FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON occ.installation_agent_system_prompt TO occ_app;
--> statement-breakpoint
-- Preserve the historical NOT VALID boundary. Only active revisions may carry a prompt.
ALTER TABLE occ.agent_revisions
  DROP CONSTRAINT agent_revisions_admitted_snapshot,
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
        - 'plugin_approvers' - 'repository_credentials' - 'credential_deployment' - 'system_prompt') = '{}'::jsonb
      AND (
        NOT (admitted_spec ? 'system_prompt')
        OR (
          jsonb_typeof(admitted_spec->'system_prompt') = 'object'
          AND (admitted_spec->'system_prompt') ?& ARRAY['templateVersion', 'addition']
          AND (admitted_spec->'system_prompt') - 'templateVersion' - 'addition' = '{}'::jsonb
          AND jsonb_typeof(admitted_spec #> '{system_prompt,templateVersion}') = 'number'
          AND (admitted_spec #>> '{system_prompt,templateVersion}')::numeric BETWEEN 0 AND 2147483647
          AND mod((admitted_spec #>> '{system_prompt,templateVersion}')::numeric, 1) = 0
          AND jsonb_typeof(admitted_spec #> '{system_prompt,addition}') = 'string'
          AND octet_length(admitted_spec #>> '{system_prompt,addition}') <= 16384
        )
      )
      AND jsonb_typeof(admitted_spec->'configuration_kind') = 'string'
      AND (admitted_spec->>'configuration_kind') = 'agent'
      AND jsonb_typeof(admitted_spec->'draft_spec') = 'object'
      AND ((admitted_spec->'harness') ?& ARRAY['overrides', 'configuration'])
      AND ((admitted_spec->'harness') - 'id' - 'version' - 'mode' - 'overrides' - 'configuration' - 'modelProviderId') = '{}'::jsonb
      AND (NOT ((admitted_spec->'harness') ? 'modelProviderId')
           OR (jsonb_typeof(admitted_spec #> '{harness,modelProviderId}') = 'string'
               AND (admitted_spec #>> '{harness,modelProviderId}') ~ '^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'))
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
