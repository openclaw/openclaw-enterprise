-- Apply after any deferred seed references in the same Drizzle transaction.
SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
-- A shared provider can only name an Installation static template. Its current
-- destinations are checked when saving the provider and admitting a deployment.
ALTER TABLE occ.connection_templates ADD COLUMN installation_static_template_id text
  GENERATED ALWAYS AS (CASE WHEN namespace_id IS NULL AND static_key THEN id END) STORED UNIQUE;
--> statement-breakpoint
CREATE TABLE occ.model_providers (
  id text PRIMARY KEY CHECK (id ~ '^mpr_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  display_name text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200 AND display_name = btrim(display_name)),
  base_url text NOT NULL CHECK (length(base_url) <= 2048 AND base_url ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]+)?/v1$'),
  protocol text NOT NULL CHECK (protocol IN ('openai-responses', 'openai-completions')),
  models jsonb NOT NULL CHECK (jsonb_typeof(models) = 'array' AND jsonb_array_length(models) BETWEEN 1 AND 256),
  default_model_id text CHECK (default_model_id IS NULL OR models @> jsonb_build_array(jsonb_build_object('id', default_model_id))),
  connection_template_id text NOT NULL REFERENCES occ.connection_templates(installation_static_template_id) ON DELETE RESTRICT
);
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.model_providers TO occ_app;
--> statement-breakpoint
GRANT UPDATE (display_name, base_url, protocol, models, default_model_id, connection_template_id) ON occ.model_providers TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.agents ADD COLUMN model_provider_id text
  REFERENCES occ.model_providers(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
--> statement-breakpoint
GRANT UPDATE (model_provider_id) ON occ.agents TO occ_app;
--> statement-breakpoint
-- Keep the NOT VALID boundary for historical snapshots. The selected provider
-- ID accompanies the immutable settings resolved at admission.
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
        - 'plugin_approvers' - 'repository_credentials' - 'execution_admission' - 'credential_deployment') = '{}'::jsonb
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
--> statement-breakpoint
SET CONSTRAINTS ALL DEFERRED;
