-- The selected TokenService instance owns each Source. Join approved requests
-- to bindings by ID, never by the positions of the two old arrays.
SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
LOCK TABLE occ.agents, occ.agent_revisions, occ.controller_work, occ.credential_sources,
  occ.credential_withdrawals, occ.egress_installations IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions DISABLE TRIGGER agent_revisions_are_immutable;
--> statement-breakpoint
-- 0095 removed the Gateway Sources but retained their historical revisions.
-- As in 0147, keep only summary metadata for settled, non-executable history.
-- Anything still in use or with an unknown owner must fail the check below.
WITH in_use(revision_id) AS (
  SELECT active_revision_id FROM occ.agents
  UNION ALL SELECT revision_id FROM occ.controller_work WHERE state IN ('queued', 'claimed')
  UNION ALL SELECT revision_id FROM occ.credential_withdrawals WHERE state = 'pending'
  UNION ALL SELECT revision_id FROM occ.egress_installations WHERE NOT retired
)
UPDATE occ.agent_revisions r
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
WHERE occ.harness_auth_is_valid(admitted_spec->'harness_auth', namespace_id, true)
  AND CASE WHEN admitted_spec ? 'credential_sources' THEN
    -- The Gateway also delivered non-model Sources, with or without a model.
    occ.credential_source_snapshots_are_valid(admitted_spec->'credential_sources')
    AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(admitted_spec->'credential_sources') s
      WHERE NOT (s ? 'credentialGatewayId')
    )
    AND (admitted_spec #>> '{harness_auth,method}' <> 'credential_source'
      OR admitted_spec->'credential_sources' @> jsonb_build_array((admitted_spec->'harness_auth') - 'method' - 'loginMode'))
  ELSE (admitted_spec->'harness_auth') ? 'credentialGatewayId' END
  AND NOT EXISTS (SELECT FROM in_use WHERE revision_id = r.id);
--> statement-breakpoint
-- Validate the old representation before removing the redundant fields.
-- Historical Sources can be gone; a surviving Source must still have the
-- owner and type that the revision recorded.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM occ.agent_revisions r
    CROSS JOIN LATERAL jsonb_array_elements(r.admitted_spec->'credential_sources') s
    LEFT JOIN occ.credential_sources c ON c.id=s->>'sourceId'
    WHERE NOT (s ? 'tokenServiceInstanceId')
      OR (c.id IS NOT NULL AND (c.namespace_id, c.type, c.token_service_instance_id)
        IS DISTINCT FROM (r.namespace_id, s->>'sourceType', s->>'tokenServiceInstanceId'))
  ) OR EXISTS (
    SELECT FROM occ.agent_revisions r
    CROSS JOIN LATERAL (SELECT r.admitted_spec->'harness_auth' AS auth) h
    LEFT JOIN occ.credential_sources c ON c.id=auth->>'sourceId'
    WHERE auth->>'method'='credential_source' AND (
      NOT (auth ? 'tokenServiceInstanceId')
      OR (c.id IS NOT NULL AND (c.namespace_id, c.type, c.token_service_instance_id)
        IS DISTINCT FROM (r.namespace_id, auth->>'sourceType', auth->>'tokenServiceInstanceId'))
    )
  ) THEN
    RAISE EXCEPTION 'Credential Source ownership does not match the admitted revision' USING ERRCODE='23514';
  END IF;
  IF EXISTS (
    SELECT FROM occ.agent_revisions
    WHERE admitted_spec ? 'credential_deployment'
      AND NOT occ.standalone_credential_deployment_is_valid(admitted_spec, namespace_id)
  ) THEN
    RAISE EXCEPTION 'The approved credential bindings and injection policies are inconsistent' USING ERRCODE='23514';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions
  DROP CONSTRAINT agent_revisions_admitted_snapshot,
  DROP CONSTRAINT agent_revisions_execution_admission,
  DROP CONSTRAINT agent_revisions_repository_policy_reader_version,
  DROP CONSTRAINT agent_revisions_source_backed_repository_authorization,
  DROP CONSTRAINT agent_revisions_deployment_network_grants_valid;
--> statement-breakpoint
-- A directly delivered static model might only be recorded on harness_auth.
-- Retain its startup instructions and give it the same snapshot as a staged Source.
UPDATE occ.agent_revisions r
SET admitted_spec = (admitted_spec - 'execution_admission')
  || CASE WHEN admitted_spec #>> '{harness_auth,method}' = 'credential_source'
     THEN jsonb_build_object(
       'harness_auth', (admitted_spec->'harness_auth') - 'sourceType' - 'tokenServiceInstanceId',
       'credential_sources', COALESCE(admitted_spec->'credential_sources',
         jsonb_build_array((admitted_spec->'harness_auth') - 'method' - 'startup')))
     ELSE '{}'::jsonb END
  || CASE WHEN admitted_spec ? 'credential_deployment'
     THEN jsonb_build_object('credential_deployment',
       ((admitted_spec->'credential_deployment') - 'injectionPolicies') || jsonb_build_object('bindings', (
         SELECT jsonb_agg((b.value #- '{consumer,sourceId}')
                  || jsonb_build_object('injectionPolicy', injection - 'bindingRef') ORDER BY b.ordinality)
         FROM jsonb_array_elements(r.admitted_spec #> '{credential_deployment,bindings}') WITH ORDINALITY b
         JOIN jsonb_array_elements(r.admitted_spec #> '{credential_deployment,injectionPolicies}') injection
           ON injection->>'bindingRef' = b.value->>'bindingRef'
       )))
     ELSE '{}'::jsonb END
WHERE NOT admitted_spec ? 'retired';
--> statement-breakpoint
ALTER TABLE occ.agent_revisions ENABLE TRIGGER agent_revisions_are_immutable;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER credential_source_metadata_is_immutable
BEFORE UPDATE OF id, namespace_id, name, type, created_at ON occ.credential_sources
FOR EACH ROW EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
-- Recreate the constraints that used the constant ownership tag. PostgreSQL
-- removes the old column constraints when it drops the columns.
ALTER TABLE occ.credential_sources
  DROP COLUMN owner_capability,
  DROP COLUMN driver_id,
  DROP COLUMN egress,
  ALTER COLUMN token_service_instance_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE occ.credential_sources
  ADD CONSTRAINT credential_sources_type_and_state_valid CHECK (
    type IN ('static','oauth2-refresh-token','github-app-installation')
    AND (type <> 'static' OR state IN ('ready','deleting'))
  ),
  ADD CONSTRAINT credential_sources_git_cleanup_valid CHECK (
    git_cleanup_after IS NULL OR type='github-app-installation'
  ),
  ADD CONSTRAINT credential_sources_github_app_scope_valid CHECK (
    CASE WHEN type='github-app-installation' THEN
      github_app_client_id IS NOT NULL AND connection_template_id IS NULL AND config='{}'::jsonb AND occ.github_app_source_scope_is_valid(github_app_scope)
    ELSE github_app_client_id IS NULL AND github_app_scope IS NULL END IS TRUE
  ),
ADD CONSTRAINT credential_sources_oauth_shape CHECK (
  CASE WHEN type='oauth2-refresh-token' THEN
    ((oauth_provenance='connection_template' AND connection_template_id IS NOT NULL AND oauth_consent_version>0
      AND oauth_client_id IS NOT NULL AND oauth_account IS NULL)
     OR (oauth_provenance='builtin_codex' AND connection_template_id IS NULL AND oauth_consent_version IS NULL
      AND oauth_client_id IS NULL AND jsonb_typeof(oauth_account)='object'
      AND oauth_account - ARRAY['accountId','planType','isFedramp','userId','email','accountUserId']::text[]='{}'::jsonb
      AND jsonb_typeof(oauth_account->'accountId')='string' AND char_length(oauth_account->>'accountId') BETWEEN 1 AND 512
      AND jsonb_typeof(oauth_account->'planType')='string' AND char_length(oauth_account->>'planType') BETWEEN 1 AND 512
      AND jsonb_typeof(oauth_account->'isFedramp')='boolean'
      AND (NOT oauth_account ? 'userId' OR (jsonb_typeof(oauth_account->'userId')='string' AND char_length(oauth_account->>'userId') BETWEEN 1 AND 512))
      AND (NOT oauth_account ? 'email' OR (jsonb_typeof(oauth_account->'email')='string' AND char_length(oauth_account->>'email') BETWEEN 1 AND 512))
      AND (NOT oauth_account ? 'accountUserId' OR (jsonb_typeof(oauth_account->'accountUserId')='string' AND char_length(oauth_account->>'accountUserId') BETWEEN 1 AND 512))))
    AND oauth_owner_principal_id IS NOT NULL AND oauth_requested_scopes IS NOT NULL
    AND oauth_granted_scopes IS NOT NULL AND array_position(oauth_requested_scopes,NULL) IS NULL
    AND array_position(oauth_granted_scopes,NULL) IS NULL
    AND (oauth_revoked_at IS NULL OR oauth_revocation_requested_by IS NOT NULL) AND config='{}'::jsonb
  ELSE oauth_provenance IS NULL AND oauth_account IS NULL AND oauth_consent_version IS NULL AND oauth_client_id IS NULL AND oauth_owner_principal_id IS NULL
    AND oauth_requested_scopes IS NULL AND oauth_granted_scopes IS NULL AND oauth_revocation_requested_by IS NULL AND oauth_revoked_at IS NULL END IS TRUE
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_service_account_credential_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.credential_source_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM occ.credential_sources AS s WHERE s.namespace_id = NEW.namespace_id
      AND s.id = NEW.credential_source_id
      AND s.type = 'static' AND s.state = 'ready' AND s.config->>'provider_preset' = 'codex-pat'
  ) THEN
    RAISE EXCEPTION 'The managed ServiceAccount Source is invalid' USING ERRCODE = '23514', CONSTRAINT = 'service_accounts_issued_source_valid';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.harness_auth_is_valid(binding jsonb, owner_namespace text, resolved boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(
    jsonb_typeof(binding) = 'object'
    AND jsonb_typeof(binding->'method') = 'string'
    AND CASE
      WHEN binding->>'method' = 'runtime' THEN binding = '{"method":"runtime"}'::jsonb
      WHEN binding->>'method' = 'codex_pat' THEN
        (binding ?& ARRAY['method', 'source'])
        AND (binding - 'method' - 'source'
          - CASE WHEN resolved THEN 'credential' ELSE 'method' END
          - CASE WHEN resolved THEN 'backendBinding' ELSE 'method' END) = '{}'::jsonb
        AND jsonb_typeof(binding->'source') = 'object'
        AND ((binding->'source') ?& ARRAY['kind', 'namespaceId', 'id'])
        AND ((binding->'source') - 'kind' - 'namespaceId' - 'id') = '{}'::jsonb
        AND binding #>> '{source,kind}' = 'service_account'
        AND binding #>> '{source,namespaceId}' = owner_namespace
        AND (binding #>> '{source,id}') ~ '^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND (NOT resolved OR (
          jsonb_typeof(binding->'credential') = 'object'
          AND ((binding->'credential') ?& ARRAY['kind', 'secretRef'])
          AND ((binding->'credential') - 'kind' - 'secretRef') = '{}'::jsonb
          AND binding #>> '{credential,kind}' = 'access_token'
          AND jsonb_typeof(binding #> '{credential,secretRef}') = 'object'
          AND ((binding #> '{credential,secretRef}') ?& ARRAY['name', 'key'])
          AND ((binding #> '{credential,secretRef}') - 'name' - 'key') = '{}'::jsonb
          AND jsonb_typeof(binding #> '{credential,secretRef,name}') = 'string'
          AND char_length(binding #>> '{credential,secretRef,name}') BETWEEN 1 AND 253
          AND (binding #>> '{credential,secretRef,name}') ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$'
          AND jsonb_typeof(binding #> '{credential,secretRef,key}') = 'string'
          AND char_length(binding #>> '{credential,secretRef,key}') BETWEEN 1 AND 253
          AND (binding #>> '{credential,secretRef,key}') ~ '^[-._a-zA-Z0-9]+$'
          AND (binding #>> '{credential,secretRef,key}') NOT IN ('.', '..')
          AND jsonb_typeof(binding->'backendBinding') = 'object'
          AND ((binding->'backendBinding') ?& ARRAY['backendId', 'driverId', 'workspaceId', 'credentialIssued'])
          AND ((binding->'backendBinding') - 'backendId' - 'driverId' - 'workspaceId' - 'credentialIssued') = '{}'::jsonb
          AND jsonb_typeof(binding #> '{backendBinding,backendId}') = 'string'
          AND btrim(binding #>> '{backendBinding,backendId}') <> ''
          AND jsonb_typeof(binding #> '{backendBinding,driverId}') = 'string'
          AND btrim(binding #>> '{backendBinding,driverId}') <> ''
          AND jsonb_typeof(binding #> '{backendBinding,workspaceId}') = 'string'
          AND btrim(binding #>> '{backendBinding,workspaceId}') <> ''
          AND binding #> '{backendBinding,credentialIssued}' = 'true'::jsonb
        ))
      WHEN binding->>'method' = 'credential_source' THEN
        (binding ?& ARRAY['method', 'sourceId'])
        AND jsonb_typeof(binding->'sourceId') = 'string'
        AND (binding->>'sourceId') ~ '^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND (binding - 'method' - 'sourceId' - 'startup') = '{}'::jsonb
        AND (NOT (binding ? 'startup') OR (resolved AND binding->'startup' IN (
          '{"delivery":"direct","loginMode":"api_key"}'::jsonb,
          '{"delivery":"direct","loginMode":"codex_pat"}'::jsonb,
          '{"delivery":"interceptor","loginMode":"api_key"}'::jsonb
        )))
      ELSE false
    END, false);
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.credential_source_snapshots_are_valid(snapshots jsonb) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, occ, pg_temp
AS $$
DECLARE
  entry jsonb;
  template jsonb;
  template_version numeric;
  ids text[] := ARRAY[]::text[];
BEGIN
  IF jsonb_typeof(snapshots) IS DISTINCT FROM 'array'
    OR jsonb_array_length(snapshots) = 0
    OR jsonb_array_length(snapshots) > 64 THEN
    RETURN false;
  END IF;
  FOR entry IN SELECT value FROM jsonb_array_elements(snapshots) LOOP
    IF jsonb_typeof(entry) IS DISTINCT FROM 'object'
      OR NOT (entry ?& ARRAY['sourceId', 'tokenServiceInstanceId', 'sourceType'])
      OR entry - 'sourceId' - 'tokenServiceInstanceId' - 'sourceType' - 'connectionTemplate' <> '{}'::jsonb
      OR jsonb_typeof(entry->'sourceId') IS DISTINCT FROM 'string'
      OR (entry->>'sourceId') !~ '^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      OR (entry->>'sourceId') = ANY(ids)
      OR jsonb_typeof(entry->'tokenServiceInstanceId') IS DISTINCT FROM 'string'
      OR (entry->>'tokenServiceInstanceId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      OR jsonb_typeof(entry->'sourceType') IS DISTINCT FROM 'string'
      OR (entry->>'sourceType') !~ '^[a-z][a-z0-9-]{0,63}$' THEN
      RETURN false;
    END IF;
    IF entry ? 'connectionTemplate' THEN
      template := entry->'connectionTemplate';
      IF jsonb_typeof(template) IS DISTINCT FROM 'object'
        OR template - 'id' - 'version' <> '{}'::jsonb
        OR jsonb_typeof(template->'id') IS DISTINCT FROM 'string'
        OR (template->>'id') !~ '^ctp_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        OR jsonb_typeof(template->'version') IS DISTINCT FROM 'number' THEN RETURN false; END IF;
      template_version := (template->>'version')::numeric;
      IF template_version NOT BETWEEN 1 AND 2147483647 OR trunc(template_version) <> template_version THEN RETURN false; END IF;
    END IF;
    ids := array_append(ids, entry->>'sourceId');
  END LOOP;
  RETURN true;
END;
$$;
--> statement-breakpoint
ALTER FUNCTION occ.standalone_credential_deployment_is_valid(jsonb,text) RENAME TO credential_deployment_is_valid;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.credential_deployment_is_valid(spec jsonb, owner_namespace text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  policy jsonb := spec->'credential_deployment';
  auth jsonb := spec->'harness_auth';
  snapshots jsonb := spec->'credential_sources';
  snapshot jsonb;
  binding jsonb;
  injection jsonb;
  requested jsonb;
  requested_port jsonb;
  covered boolean;
  binding_refs text[] := '{}';
  environments text[] := '{}';
  model_bindings integer := 0;
  repository_bindings integer := 0;
  repository_grants jsonb := spec #> '{sandbox_policy,repositoryNetworkPolicy,grants}';
  consumer_keys text[] := '{}';
  consumer_key text;
BEGIN
  IF jsonb_typeof(spec->'sandbox_driver_id') IS DISTINCT FROM 'string'
    OR COALESCE(btrim(spec->>'sandbox_driver_id'), '') = ''
    OR jsonb_typeof(policy) IS DISTINCT FROM 'object'
    OR NOT (policy ?& ARRAY['driver', 'proxyDriverId', 'networkAccessPolicy', 'bindings'])
    OR policy - 'driver' - 'proxyDriverId' - 'networkAccessPolicy' - 'bindings' <> '{}'::jsonb
    OR jsonb_typeof(policy->'driver') IS DISTINCT FROM 'object'
    OR NOT ((policy->'driver') ?& ARRAY['id', 'implementation', 'configurationId'])
    OR (policy->'driver') - 'id' - 'implementation' - 'configurationId' <> '{}'::jsonb
    OR jsonb_typeof(policy #> '{driver,id}') IS DISTINCT FROM 'string'
    OR COALESCE(btrim(policy #>> '{driver,id}'), '') = ''
    OR jsonb_typeof(policy #> '{driver,implementation}') IS DISTINCT FROM 'string'
    OR COALESCE(btrim(policy #>> '{driver,implementation}'), '') = ''
    OR jsonb_typeof(policy #> '{driver,configurationId}') IS DISTINCT FROM 'string'
    OR (policy #>> '{driver,configurationId}') !~ '^[0-9a-f]{64}$'
    OR jsonb_typeof(policy->'proxyDriverId') IS DISTINCT FROM 'string'
    OR COALESCE(btrim(policy->>'proxyDriverId'), '') = ''
    OR jsonb_typeof(policy->'networkAccessPolicy') IS DISTINCT FROM 'object'
    OR (policy->'networkAccessPolicy') - 'allowed' <> '{}'::jsonb
    OR NOT occ.deployment_request_matches_have_valid_shape(policy #> '{networkAccessPolicy,allowed}')
    OR jsonb_typeof(policy->'bindings') IS DISTINCT FROM 'array'
    OR jsonb_typeof(snapshots) IS DISTINCT FROM 'array'
    OR jsonb_typeof(auth) IS DISTINCT FROM 'object'
    OR NOT occ.harness_auth_is_valid(auth, owner_namespace, true)
    OR NOT occ.credential_source_snapshots_are_valid(snapshots) THEN RETURN false; END IF;
  IF jsonb_array_length(policy->'bindings') = 0 THEN RETURN false; END IF;
  FOR binding IN SELECT value FROM jsonb_array_elements(policy->'bindings') LOOP
    IF jsonb_typeof(binding) IS DISTINCT FROM 'object'
      OR NOT (binding ?& ARRAY['bindingRef', 'sourceRef', 'consumer', 'projection', 'injectionPolicy'])
      OR binding - 'bindingRef' - 'sourceRef' - 'consumer' - 'projection' - 'injectionPolicy' <> '{}'::jsonb
      OR jsonb_typeof(binding->'bindingRef') IS DISTINCT FROM 'string'
      OR COALESCE(btrim(binding->>'bindingRef'), '') = ''
      OR (binding->>'bindingRef') = ANY(binding_refs)
      OR jsonb_typeof(binding->'sourceRef') IS DISTINCT FROM 'object'
      OR NOT ((binding->'sourceRef') ?& ARRAY['kind', 'namespaceId', 'id'])
      OR (binding->'sourceRef') - 'kind' - 'namespaceId' - 'id' <> '{}'::jsonb
      OR binding #>> '{sourceRef,kind}' IS DISTINCT FROM 'credential_source'
      OR binding #>> '{sourceRef,namespaceId}' IS DISTINCT FROM owner_namespace
      OR jsonb_typeof(binding->'consumer') IS DISTINCT FROM 'object'
      OR jsonb_typeof(binding->'projection') IS DISTINCT FROM 'object'
      OR (binding->'projection') - 'environment' <> '{}'::jsonb
      OR jsonb_typeof(binding #> '{projection,environment}') IS DISTINCT FROM 'string'
      OR COALESCE(binding #>> '{projection,environment}', '') !~ '^[A-Za-z_][A-Za-z0-9_]*$'
      OR (binding #>> '{projection,environment}') = ANY(environments) THEN RETURN false; END IF;
    binding_refs := array_append(binding_refs, binding->>'bindingRef');
    environments := array_append(environments, binding #>> '{projection,environment}');
    SELECT value INTO snapshot FROM jsonb_array_elements(snapshots)
      WHERE value->>'sourceId' = binding #>> '{sourceRef,id}';
    IF snapshot IS NULL OR COALESCE(btrim(snapshot->>'tokenServiceInstanceId'), '') = '' THEN RETURN false; END IF;
    IF binding #>> '{consumer,kind}' = 'model' THEN
      model_bindings := model_bindings + 1;
      IF model_bindings <> 1 OR auth->>'method' IS DISTINCT FROM 'credential_source'
        OR snapshot->>'sourceId' IS DISTINCT FROM auth->>'sourceId'
        OR snapshot->>'sourceType' NOT IN ('static','oauth2-refresh-token')
        OR NOT ((binding->'consumer') ?& ARRAY['kind', 'providerId'])
        OR (binding->'consumer') - 'kind' - 'providerId' <> '{}'::jsonb
        OR jsonb_typeof(binding #> '{consumer,providerId}') IS DISTINCT FROM 'string'
        OR COALESCE(btrim(binding #>> '{consumer,providerId}'), '') = '' THEN RETURN false; END IF;
    ELSIF binding #>> '{consumer,kind}' = 'plugin' THEN
      IF snapshot->>'sourceType' NOT IN ('static', 'oauth2-refresh-token')
        OR NOT (snapshot ? 'connectionTemplate')
        OR NOT ((binding->'consumer') ?& ARRAY['kind', 'pluginId', 'requirement', 'connection'])
        OR (binding->'consumer') - 'kind' - 'pluginId' - 'requirement' - 'connection' <> '{}'::jsonb
        OR jsonb_typeof(binding #> '{consumer,pluginId}') IS DISTINCT FROM 'string'
        OR COALESCE(btrim(binding #>> '{consumer,pluginId}'), '') = ''
        OR jsonb_typeof(binding #> '{consumer,requirement}') IS DISTINCT FROM 'string'
        OR COALESCE(btrim(binding #>> '{consumer,requirement}'), '') = ''
        OR jsonb_typeof(binding #> '{consumer,connection}') IS DISTINCT FROM 'string'
        OR COALESCE(btrim(binding #>> '{consumer,connection}'), '') = ''
        OR spec #> ARRAY['plugins','plugins',binding #>> '{consumer,pluginId}','enabled'] IS DISTINCT FROM 'true'::jsonb THEN RETURN false; END IF;
      consumer_key := jsonb_build_array(binding #>> '{consumer,pluginId}', binding #>> '{consumer,requirement}', binding #>> '{consumer,connection}')::text;
      IF consumer_key = ANY(consumer_keys) THEN RETURN false; END IF;
      consumer_keys := array_append(consumer_keys, consumer_key);
    ELSIF binding #>> '{consumer,kind}' = 'credential_source' THEN
      IF snapshot->>'sourceType' NOT IN ('static', 'oauth2-refresh-token')
        OR NOT (snapshot ? 'connectionTemplate')
        OR binding->'consumer' <> '{"kind":"credential_source"}'::jsonb
        OR (auth->>'method' = 'credential_source' AND snapshot->>'sourceId' = auth->>'sourceId')
        OR char_length(binding #>> '{projection,environment}') NOT BETWEEN 1 AND 128
        OR (binding #>> '{projection,environment}') !~ '^[A-Z][A-Z0-9_]*$' THEN RETURN false; END IF;
      consumer_key := jsonb_build_array('credential_source', snapshot->>'sourceId')::text;
      IF consumer_key = ANY(consumer_keys) THEN RETURN false; END IF;
      consumer_keys := array_append(consumer_keys, consumer_key);
    ELSIF binding #>> '{consumer,kind}' = 'repository' THEN
      repository_bindings := repository_bindings + 1;
      IF repository_bindings <> 1
        OR binding->>'bindingRef' IS DISTINCT FROM 'repository'
        OR binding->'consumer' IS DISTINCT FROM '{"kind":"repository"}'::jsonb
        OR binding->'projection' IS DISTINCT FROM '{"environment":"GITHUB_TOKEN"}'::jsonb
        OR snapshot->>'sourceType' IS DISTINCT FROM 'github-app-installation'
        OR NOT EXISTS (SELECT FROM jsonb_array_elements(snapshots) model
          WHERE model->>'sourceId'=auth->>'sourceId'
            AND model->>'tokenServiceInstanceId'=snapshot->>'tokenServiceInstanceId')
        OR spec #>> '{harness,mode}' IS DISTINCT FROM 'dedicated'
        OR NOT COALESCE(occ.repository_credentials_are_valid(spec->'repository_credentials'), false)
        OR (spec->'repository_credentials') ? 'standingApprovalId'
        OR jsonb_array_length(spec #> '{repository_credentials,bindings}') = 0
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(spec #> '{repository_credentials,bindings}') AS member(value)
          WHERE value->>'profile' IS DISTINCT FROM 'github-repository')
        OR spec #> '{sandbox_policy,repositoryNetworkPolicy,version}' IS DISTINCT FROM '1'::jsonb
        OR jsonb_typeof(repository_grants) IS DISTINCT FROM 'array'
        OR jsonb_array_length(repository_grants) = 0
        OR NOT occ.sandbox_repository_grants_are_valid(repository_grants)
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(repository_grants) AS g(value)
          WHERE COALESCE(value #>> '{apiLimits,issues}', 'none') <> 'none'
             OR COALESCE(value #>> '{apiLimits,pull_requests}', 'none') <> 'none')
      THEN RETURN false; END IF;
    ELSE RETURN false; END IF;
    injection := binding->'injectionPolicy';
    IF jsonb_typeof(injection) IS DISTINCT FROM 'object'
      OR NOT (injection ? 'allowedRequests')
      OR injection - 'allowedRequests' <> '{}'::jsonb
      OR NOT occ.credential_injection_rules_are_valid(injection->'allowedRequests') THEN RETURN false; END IF;
    FOR requested IN SELECT value FROM jsonb_array_elements(injection->'allowedRequests') LOOP
      IF binding #>> '{consumer,kind}' = 'plugin'
        AND NOT (requested ? 'requestPolicy') THEN RETURN false; END IF;
      IF binding #>> '{consumer,kind}' = 'credential_source' AND (
        length(requested->>'host') > 253
        OR (requested->>'host') COLLATE "C" !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'
        OR requested->'ports' IS DISTINCT FROM '[{"from":443,"to":443}]'::jsonb
        OR requested #>> '{requestPolicy,type}' IS DISTINCT FROM 'http'
        OR COALESCE(requested #>> '{requestPolicy,method}', '') NOT IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD')
      ) THEN RETURN false; END IF;
      IF binding #>> '{consumer,kind}' = 'repository' AND (
        requested #>> '{presentation,header}' IS DISTINCT FROM 'authorization'
        OR requested->'ports' IS DISTINCT FROM '[{"from":443,"to":443}]'::jsonb
        OR requested #>> '{requestPolicy,type}' IS DISTINCT FROM 'http'
        OR NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(repository_grants) AS g(value)
          WHERE CASE requested->>'host'
            WHEN 'github.com' THEN
              (requested #>> '{requestPolicy,method}' = 'GET'
                AND requested #>> '{requestPolicy,path}' = '/' || (value->>'repository') || '.git/info/refs')
              OR (requested #>> '{requestPolicy,method}' = 'POST' AND (
                requested #>> '{requestPolicy,path}' = '/' || (value->>'repository') || '.git/git-upload-pack'
                OR (value->>'access' = 'write'
                  AND requested #>> '{requestPolicy,path}' = '/' || (value->>'repository') || '.git/git-receive-pack')))
            WHEN 'api.github.com' THEN
              ((requested #>> '{requestPolicy,method}' = 'GET'
                AND ((policy #>> '{driver,implementation}' = 'openshell' AND requested->>'binary' = '/**')
                  OR (policy #>> '{driver,implementation}' = 'strands-box' AND requested->>'subject' = 'agent'))
                AND (
                  requested #>> '{requestPolicy,path}' IN (
                    '/repos/' || (value->>'repository') || '/issues/**',
                    '/repos/' || (value->>'repository') || '/pulls/**')
                  OR EXISTS (SELECT 1 FROM jsonb_array_elements(spec #> '{repository_credentials,bindings}') b
                    WHERE requested #>> '{requestPolicy,path}' IN (
                      '/repositories/' || (b #>> '{grant,repositoryId}') || '/issues/**',
                      '/repositories/' || (b #>> '{grant,repositoryId}') || '/pulls/**'))
                  OR (COALESCE(value #>> '{apiLimits,default}', 'read') <> 'none'
                    AND (requested #>> '{requestPolicy,path}' IN (
                      '/repos/' || (value->>'repository') || '/commits/**',
                      '/repos/' || (value->>'repository') || '/check-runs/**',
                      '/repos/' || (value->>'repository') || '/check-suites/**')
                      OR EXISTS (SELECT 1 FROM jsonb_array_elements(spec #> '{repository_credentials,bindings}') b
                        WHERE requested #>> '{requestPolicy,path}' IN (
                          '/repositories/' || (b #>> '{grant,repositoryId}') || '/commits/**',
                          '/repositories/' || (b #>> '{grant,repositoryId}') || '/check-runs/**',
                          '/repositories/' || (b #>> '{grant,repositoryId}') || '/check-suites/**'))))))
              OR (requested #>> '{requestPolicy,method}' = 'GET'
                AND ((policy #>> '{driver,implementation}' = 'openshell'
                    AND requested->>'binary' = '/usr/local/bin/gh')
                  OR (policy #>> '{driver,implementation}' = 'strands-box'
                    AND requested->>'subject' = 'agent'))
                AND COALESCE(value #>> '{apiLimits,default}', 'read') <> 'none'
                AND requested #>> '{requestPolicy,path}' IN (
                  '/repos/' || (value->>'repository') || '/actions/runs/**',
                  '/repos/' || (value->>'repository') || '/actions/jobs/**',
                  '/repos/' || (value->>'repository') || '/actions/artifacts/**'))
              OR (value->>'access' = 'write'
              AND requested #>> '{requestPolicy,method}' = 'POST'
              AND ((
                COALESCE(value #>> '{apiLimits,pull_requests}', value #>> '{apiLimits,default}', 'write') = 'write'
                AND (requested->>'binary' = '/usr/local/bin/gh' OR requested->>'subject' = 'agent'
                  OR (policy #>> '{driver,implementation}' = 'openshell' AND requested->>'binary' = '/**'))
                AND requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/pulls'
              ) OR (
                ((policy #>> '{driver,implementation}' = 'strands-box' AND requested->>'subject' = 'agent')
                  OR (policy #>> '{driver,implementation}' = 'openshell' AND requested->>'binary' = '/**'))
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(repository_grants) g
                  WHERE g->>'access' IS DISTINCT FROM 'write'
                    OR COALESCE(g #>> '{apiLimits,issues}', g #>> '{apiLimits,default}', 'write') <> 'write')
                AND requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/issues'
              )))
              OR (requested #>> '{requestPolicy,method}' IN ('POST', 'PATCH', 'PUT', 'DELETE')
                AND ((policy #>> '{driver,implementation}' = 'strands-box' AND requested->>'subject' = 'agent')
                  OR (policy #>> '{driver,implementation}' = 'openshell' AND requested->>'binary' = '/**'))
                AND EXISTS (SELECT 1 FROM (VALUES ('issues', 'issues'), ('pulls', 'pull_requests')) AS f(family, api)
                  WHERE requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/' || f.family || '/**'
                    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(repository_grants) g
                      WHERE g->>'access' IS DISTINCT FROM 'write'
                        OR COALESCE(g #>> ARRAY['apiLimits', f.api], g #>> '{apiLimits,default}', 'write') <> 'write'
                        OR COALESCE(g #>> '{apiLimits,pull_requests}', g #>> '{apiLimits,default}', 'write') <> 'write')
                    -- A write subtree rides its family's creation route, pull request creation and its
                    -- family's reads: same caller, same header.
                    AND (injection->'allowedRequests') @> jsonb_build_array(
                      requested || jsonb_build_object('requestPolicy', jsonb_build_object('type', 'http',
                        'method', 'POST', 'path', '/repos/' || (value->>'repository') || '/' || f.family)),
                      requested || jsonb_build_object('requestPolicy', jsonb_build_object('type', 'http',
                        'method', 'POST', 'path', '/repos/' || (value->>'repository') || '/pulls')),
                      requested || jsonb_build_object('requestPolicy', jsonb_build_object('type', 'http',
                        'method', 'GET', 'path', '/repos/' || (value->>'repository') || '/' || f.family || '/**'))))))
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(policy #> '{networkAccessPolicy,allowed}') AS n(rule)
                WHERE rule = (requested - 'presentation'))
            ELSE false
          END
        )
      ) THEN RETURN false; END IF;
      FOR requested_port IN SELECT value FROM jsonb_array_elements(requested->'ports') LOOP
        SELECT COALESCE(
          range_agg(int4range((allowed_port.value->>'from')::integer,
                              (allowed_port.value->>'to')::integer + 1, '[)'))
            @> int4range((requested_port->>'from')::integer,
                         (requested_port->>'to')::integer + 1, '[)'), false)
        INTO covered
        FROM jsonb_array_elements(policy #> '{networkAccessPolicy,allowed}') AS network(value)
        CROSS JOIN LATERAL jsonb_array_elements(network.value->'ports') AS allowed_port(value)
        WHERE (network.value->'binary' = requested->'binary'
          OR network.value->'subject' = requested->'subject')
          AND (
            network.value->>'host' = requested->>'host'
            OR (left(network.value->>'host', 2) = '*.'
              AND left(requested->>'host', 2) <> '*.'
              AND length(requested->>'host') > length(network.value->>'host') - 1
              AND right(requested->>'host', length(network.value->>'host') - 1)
                = substring(network.value->>'host' FROM 2)
              AND position('.' IN left(requested->>'host',
                length(requested->>'host') - length(network.value->>'host') + 1)) = 0)
          )
          AND (
            NOT (network.value ? 'requestPolicy')
            OR (network.value #>> '{requestPolicy,type}' = 'http'
              AND requested #>> '{requestPolicy,type}' = 'http'
              AND network.value #>> '{requestPolicy,method}' = requested #>> '{requestPolicy,method}'
              AND (
                network.value #>> '{requestPolicy,path}' = requested #>> '{requestPolicy,path}'
                OR (right(network.value #>> '{requestPolicy,path}', 3) = '/**'
                  AND (requested #>> '{requestPolicy,path}'
                      = left(network.value #>> '{requestPolicy,path}',
                             length(network.value #>> '{requestPolicy,path}') - 3)
                    OR left(requested #>> '{requestPolicy,path}',
                            length(network.value #>> '{requestPolicy,path}') - 2)
                      = left(network.value #>> '{requestPolicy,path}',
                             length(network.value #>> '{requestPolicy,path}') - 3) || '/'))
              ))
            OR (network.value #>> '{requestPolicy,type}' = 'mcp'
              AND network.value->'requestPolicy' = requested->'requestPolicy')
          );
        IF NOT covered THEN RETURN false; END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  IF repository_bindings = 0 AND (
    spec ? 'repository_credentials' OR repository_grants IS NOT NULL
  ) THEN RETURN false; END IF;
  IF auth->>'method' = 'credential_source' AND model_bindings <> 1 THEN RETURN false; END IF;
  FOR snapshot IN SELECT value FROM jsonb_array_elements(snapshots) LOOP
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(policy->'bindings') AS b(value)
      WHERE b.value #>> '{sourceRef,id}' = snapshot->>'sourceId') THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.sandbox_deployment_network_grants_are_valid(spec jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  grants jsonb := spec #> '{sandbox_policy,deploymentGrants}';
  grant_entry jsonb;
  request jsonb;
BEGIN
  IF grants IS NULL THEN RETURN true; END IF;
  IF jsonb_typeof(grants) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(grants) NOT BETWEEN 1 AND 256
    OR (SELECT count(DISTINCT entry->>'id') FROM jsonb_array_elements(grants) entry) <> jsonb_array_length(grants)
    OR NOT (spec ? 'credential_deployment') THEN RETURN false; END IF;
  FOR grant_entry IN SELECT value FROM jsonb_array_elements(grants) LOOP
    IF jsonb_typeof(grant_entry) IS DISTINCT FROM 'object'
      OR NOT (grant_entry ?& ARRAY['id','binary','host','ports','bindingRef','requestPolicy'])
      OR grant_entry - 'id' - 'binary' - 'host' - 'ports' - 'bindingRef' - 'requestPolicy' - 'subject' <> '{}'::jsonb
      OR NOT occ.sandbox_network_grants_are_valid(jsonb_build_array(grant_entry - 'bindingRef' - 'requestPolicy' - 'subject'))
      OR grant_entry->>'host' ~ '(^|\.)[0-9]+$'
      OR jsonb_typeof(grant_entry->'bindingRef') IS DISTINCT FROM 'string'
      OR grant_entry->>'bindingRef' !~ '^[a-z][a-z0-9_:-]{0,127}$'
      OR grant_entry #>> '{requestPolicy,type}' IS DISTINCT FROM 'http'
      OR (grant_entry ? 'subject' AND (grant_entry->>'subject' IS DISTINCT FROM 'agent' OR grant_entry->>'binary' IS DISTINCT FROM '/**')) THEN RETURN false; END IF;
    -- A public route cannot overlap a credentialed host/port/path, regardless of method or subject.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(spec #> '{credential_deployment,bindings}') binding
      CROSS JOIN LATERAL jsonb_array_elements(binding #> '{injectionPolicy,allowedRequests}') credential
      WHERE occ.sandbox_hosts_may_overlap(grant_entry->>'host', credential->>'host')
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(grant_entry->'ports') a
          CROSS JOIN jsonb_array_elements(credential->'ports') b
          WHERE (a->>'from')::integer <= (b->>'to')::integer
            AND (b->>'from')::integer <= (a->>'to')::integer
        )
        AND (NOT (credential ? 'requestPolicy')
          OR grant_entry #>> '{requestPolicy,path}' = credential #>> '{requestPolicy,path}'
          OR (right(grant_entry #>> '{requestPolicy,path}',3) = '/**'
            AND (credential #>> '{requestPolicy,path}' = left(grant_entry #>> '{requestPolicy,path}',-3)
              OR starts_with(credential #>> '{requestPolicy,path}', left(grant_entry #>> '{requestPolicy,path}',-2))))
          OR (right(credential #>> '{requestPolicy,path}',3) = '/**'
            AND (grant_entry #>> '{requestPolicy,path}' = left(credential #>> '{requestPolicy,path}',-3)
              OR starts_with(grant_entry #>> '{requestPolicy,path}', left(credential #>> '{requestPolicy,path}',-2)))))
    ) THEN RETURN false; END IF;
    request := grant_entry - 'id' - 'bindingRef';
    IF grant_entry ? 'subject' THEN request := request - 'binary'; END IF;
    IF NOT occ.deployment_request_matches_have_valid_shape(jsonb_build_array(request))
      OR NOT COALESCE((spec #> '{credential_deployment,networkAccessPolicy,allowed}') @> jsonb_build_array(request), false)
      OR NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(spec #> '{credential_deployment,bindings}') binding
        WHERE binding->>'bindingRef' = grant_entry->>'bindingRef'
      ) THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END $$;
--> statement-breakpoint
-- A shared Source can cover more repositories than the Agent selected.
-- Still match every saved Agent grant to one verified repository in that Source.
CREATE OR REPLACE FUNCTION occ.guard_sandbox_repository_policy_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ AS $$
DECLARE
  desired_grants jsonb;
  desired_version integer;
  desired_access jsonb;
  admitted_policy jsonb := NEW.admitted_spec#>'{sandbox_policy,repositoryNetworkPolicy}';
  expected_identity text;
  source_binding jsonb;
  source_scope jsonb;
  desired_repository jsonb;
  admitted_binding jsonb;
  verified_repository jsonb;
  repository_pin text;
  matched integer;
  used_ids text[] := ARRAY[]::text[];
  derived_grants jsonb := '[]'::jsonb;
BEGIN
  -- Follow the normal Agent-before-policy lock order and serialize with policy saves.
  SELECT repository_access INTO desired_access FROM occ.agents
    WHERE namespace_id = NEW.namespace_id AND id = NEW.agent_id FOR KEY SHARE;
  SELECT document->'repositoryNetworkPolicy', version INTO desired_grants, desired_version
    FROM occ.sandbox_policies
    WHERE namespace_id = NEW.namespace_id AND agent_id = NEW.agent_id FOR SHARE;

  IF desired_access ? 'githubAppClientId' AND jsonb_array_length(desired_access->'repositories') > 0 THEN
    IF desired_grants IS NOT NULL OR admitted_policy IS NULL
      OR jsonb_typeof(NEW.admitted_spec#>'{credential_deployment,bindings}') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.admitted_spec#>'{repository_credentials,bindings}') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Revision repository network policy must match the saved GitHub access' USING ERRCODE = '23514';
    END IF;
    SELECT count(*), (jsonb_agg(value))->0 INTO matched, source_binding
      FROM jsonb_array_elements(NEW.admitted_spec#>'{credential_deployment,bindings}') AS entries(value)
      WHERE value#>>'{consumer,kind}' = 'repository';
    IF matched <> 1 OR source_binding#>>'{sourceRef,kind}' IS DISTINCT FROM 'credential_source'
      OR source_binding#>>'{sourceRef,namespaceId}' IS DISTINCT FROM NEW.namespace_id THEN
      RAISE EXCEPTION 'Revision repository Source must match the saved GitHub access' USING ERRCODE = '23514';
    END IF;
    SELECT github_app_scope INTO source_scope FROM occ.credential_sources
      WHERE namespace_id=NEW.namespace_id AND id=source_binding#>>'{sourceRef,id}'
        AND type='github-app-installation' AND state='ready'
        AND github_app_client_id=desired_access->>'githubAppClientId'
        AND token_service_instance_id=(
          SELECT snapshot->>'tokenServiceInstanceId' FROM jsonb_array_elements(NEW.admitted_spec->'credential_sources') snapshot
          WHERE snapshot->>'sourceId'=NEW.admitted_spec#>>'{harness_auth,sourceId}')
      FOR SHARE;
    IF source_scope IS NULL
      OR jsonb_array_length(NEW.admitted_spec#>'{repository_credentials,bindings}') <> jsonb_array_length(desired_access->'repositories') THEN
      RAISE EXCEPTION 'Revision repository Source must match the saved GitHub access' USING ERRCODE = '23514';
    END IF;
    FOR desired_repository IN SELECT value FROM jsonb_array_elements(desired_access->'repositories') LOOP
      SELECT count(*), (jsonb_agg(value))->0 INTO matched, admitted_binding
        FROM jsonb_array_elements(NEW.admitted_spec#>'{repository_credentials,bindings}') AS entries(value)
        WHERE value->>'repositoryRef'=desired_repository->>'repositoryRef' AND value->>'profile'='github-repository';
      IF matched <> 1 THEN
        RAISE EXCEPTION 'Revision repository bindings must match the saved GitHub access' USING ERRCODE = '23514';
      END IF;
      repository_pin := admitted_binding#>>'{grant,repositoryId}';
      SELECT count(*), (jsonb_agg(value))->0 INTO matched, verified_repository
        FROM jsonb_array_elements(source_scope->'repositories') AS entries(value)
        WHERE repository_pin=value->>'repositoryId'
          OR repository_pin='github-repository:' || lower((value->>'repository') COLLATE "C")
          OR repository_pin='github-repository:' || split_part(lower((value->>'repository') COLLATE "C"), '/', 2);
      IF matched <> 1 OR verified_repository->>'repositoryId'=ANY(used_ids)
        OR COALESCE(desired_repository->>'access', '') NOT IN ('read','write')
        OR COALESCE(source_scope#>>'{permissions,contents}', '') NOT IN ('read','write')
        OR (desired_repository->>'access'='write' AND source_scope#>>'{permissions,contents}'<>'write') THEN
        RAISE EXCEPTION 'Revision repository grants must match the saved GitHub access' USING ERRCODE = '23514';
      END IF;
      used_ids := array_append(used_ids, verified_repository->>'repositoryId');
      derived_grants := derived_grants || jsonb_build_array(jsonb_build_object(
        'repository', lower((verified_repository->>'repository') COLLATE "C"),
        'access', desired_repository->>'access'
      ));
    END LOOP;
    SELECT jsonb_agg(value ORDER BY value->>'repository' COLLATE "C") INTO desired_grants
      FROM jsonb_array_elements(derived_grants) AS entries(value);
    desired_version := COALESCE(desired_version, 1);
  END IF;

  IF desired_grants IS NULL AND admitted_policy IS NULL THEN
    RETURN NEW;
  END IF;
  IF desired_grants IS NULL OR admitted_policy IS NULL
    OR (CASE WHEN jsonb_typeof(admitted_policy) = 'object' THEN
      admitted_policy - 'version' - 'grants' - 'identity' <> '{}'::jsonb
    ELSE true END)
    OR admitted_policy->'grants' IS DISTINCT FROM desired_grants
    OR admitted_policy->'version' IS DISTINCT FROM '1'::jsonb
    OR NEW.admitted_spec#>'{sandbox_policy,version}' IS DISTINCT FROM to_jsonb(desired_version) THEN
    RAISE EXCEPTION 'Revision repository network policy must match the saved policy' USING ERRCODE = '23514';
  END IF;
  SELECT '{"version":1,"grants":[' || COALESCE(string_agg(
    -- Encode keys in the same order as the Agent contract, independent of jsonb storage order.
    format('{"repository":%s,"access":%s%s}', to_json(grant_entry->>'repository'), to_json(grant_entry->>'access'),
      CASE WHEN grant_entry ? 'apiLimits'
        THEN ',"apiLimits":{' || (
          SELECT string_agg(to_json(resource)::text || ':' || level::text, ',' ORDER BY resource COLLATE "C")
          FROM jsonb_each(grant_entry->'apiLimits') AS limits(resource, level)
        ) || '}'
        ELSE '' END),
    ',' ORDER BY position
  ), '') || ']}' INTO expected_identity
    FROM jsonb_array_elements(desired_grants) WITH ORDINALITY AS entries(grant_entry, position);
  IF admitted_policy->'identity' IS DISTINCT FROM to_jsonb(expected_identity) THEN
    RAISE EXCEPTION 'Revision repository network policy identity is invalid' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_github_revision_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,occ AS $$
DECLARE
  locked_client text;
  api_paths jsonb := jsonb_path_query_array(NEW.admitted_spec,
    '$.credential_deployment.bindings[*] ? (@.bindingRef == "repository").injectionPolicy.allowedRequests[*] ? (@.host == "api.github.com").requestPolicy');
  has_issue boolean := api_paths @? '$[*] ? (@.method == "POST" && @.path like_regex "^/repos/[a-z0-9][a-z0-9-]{0,38}/[a-z0-9][a-z0-9._-]{0,99}/issues$")';
  read_paths jsonb := jsonb_path_query_array(api_paths, '$[*] ? (@.method == "GET" && @.path like_regex "/(issues|pulls)/\\*\\*$").path');
  has_reads boolean := jsonb_array_length(read_paths) > 0;
  actions_paths jsonb := jsonb_path_query_array(api_paths,
    '$[*] ? (@.method == "GET" && @.path like_regex "/actions/(runs|jobs|artifacts)/\\*\\*$").path');
  has_actions boolean := jsonb_array_length(actions_paths) > 0;
  check_run_paths jsonb := jsonb_path_query_array(api_paths,
    '$[*] ? (@.method == "GET" && @.path like_regex "/(check-runs|check-suites)/\\*\\*$").path');
  commit_paths jsonb := jsonb_path_query_array(api_paths,
    '$[*] ? (@.method == "GET" && @.path like_regex "/commits/\\*\\*$").path');
  has_checks boolean := jsonb_array_length(check_run_paths) > 0;
  has_commits boolean := jsonb_array_length(commit_paths) > 0;
  has_check_statuses boolean := has_checks OR has_commits;
  grant_checks boolean;
  grant_commits boolean;
  covered jsonb := '[]';
  actions_grant jsonb;
  actions_repository jsonb;
  matched integer;
  desired jsonb;
  scope jsonb;
BEGIN
  -- Match the live writer's Client, installation, Agent and Sandbox policy lock order.
  -- Check the same Client again after the Agent lock.
  IF has_issue OR has_reads OR has_actions OR has_check_statuses THEN
    SELECT c.id INTO locked_client FROM occ.oauth_clients c
      JOIN occ.agents a ON c.id=a.repository_access->>'githubAppClientId'
      WHERE a.namespace_id=NEW.namespace_id AND a.id=NEW.agent_id FOR SHARE OF c;
    PERFORM 1 FROM occ.installation FOR SHARE;
  END IF;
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
  IF has_actions THEN
    -- Source scope is immutable, but its state and the current discovered approval can change.
    -- Configured registry authority remains admission's responsibility; it is not stored here.
    SELECT s.github_app_scope INTO scope FROM occ.credential_sources s,
      jsonb_array_elements(NEW.admitted_spec#>'{credential_deployment,bindings}') b
      WHERE b#>>'{consumer,kind}'='repository' AND s.namespace_id=NEW.namespace_id
        AND s.id=b#>>'{sourceRef,id}'
        AND s.type='github-app-installation' AND s.state='ready'
        AND s.github_app_client_id=locked_client
        AND s.token_service_instance_id=(
          SELECT snapshot->>'tokenServiceInstanceId' FROM jsonb_array_elements(NEW.admitted_spec->'credential_sources') snapshot
          WHERE snapshot->>'sourceId'=NEW.admitted_spec#>>'{harness_auth,sourceId}')
      FOR SHARE OF s;
    IF scope IS NULL OR COALESCE(scope#>>'{permissions,actions}', '') NOT IN ('read','write')
      OR NOT EXISTS (SELECT FROM occ.oauth_clients c WHERE c.id=locked_client
        AND c.id=desired->>'githubAppClientId' AND c.app_id=scope->>'appId'
        AND c.cleanup_after IS NULL AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)) THEN
      RAISE EXCEPTION 'GitHub Actions reads require a ready Source with Actions read permission' USING ERRCODE='23514';
    END IF;
    FOR actions_grant IN SELECT value
      FROM jsonb_array_elements(NEW.admitted_spec#>'{sandbox_policy,repositoryNetworkPolicy,grants}') LOOP
      IF NOT (actions_paths ?| ARRAY[
        '/repos/' || (actions_grant->>'repository') || '/actions/runs/**',
        '/repos/' || (actions_grant->>'repository') || '/actions/jobs/**',
        '/repos/' || (actions_grant->>'repository') || '/actions/artifacts/**']) THEN CONTINUE; END IF;
      SELECT count(*), (jsonb_agg(value))->0 INTO matched, actions_repository
        FROM jsonb_array_elements(scope->'repositories')
        WHERE lower((value->>'repository') COLLATE "C")=actions_grant->>'repository';
      IF matched<>1 THEN
        RAISE EXCEPTION 'GitHub Actions reads require the verified Source repository' USING ERRCODE='23514';
      END IF;
      IF desired ? 'githubInstallationId' THEN
        PERFORM 1 FROM occ.github_repository_assignments a
          JOIN occ.github_installations i USING (client_id,installation_id)
          JOIN occ.oauth_clients c ON c.id=a.client_id
          JOIN jsonb_array_elements(desired->'repositories') saved
            ON saved->>'repositoryRef'=a.repository_id
              AND lower((saved->>'repository') COLLATE "C")=lower(a.repository COLLATE "C")
          WHERE a.namespace_id=NEW.namespace_id AND a.client_id=locked_client
            AND a.installation_id=desired->>'githubInstallationId'
            AND a.installation_id=scope->>'installationId'
            AND a.repository_id=actions_repository->>'repositoryId'
            AND lower(a.repository COLLATE "C")=actions_grant->>'repository'
            AND (saved->>'access'='read' OR a.access='write')
            AND i.approval#>>'{permissions,actions}' IN ('read','write')
            AND i.approval#>>'{permissions,contents}' IN (saved->>'access','write')
            AND i.approval->>'tokenUrl'=c.github_origin || '/app/installations/' || a.installation_id || '/access_tokens'
            AND (cardinality(c.allowed_token_urls)=0 OR i.approval->>'tokenUrl'=ANY(c.allowed_token_urls))
            AND NOT EXISTS (SELECT FROM occ.github_repository_limits l WHERE l.repository_id=a.repository_id
              AND (l.access='none' OR (l.access='read' AND saved->>'access'='write')))
          FOR SHARE OF a,i,c;
        GET DIAGNOSTICS matched = ROW_COUNT;
        IF matched<>1 THEN
          RAISE EXCEPTION 'GitHub Actions reads require current approval for the repository' USING ERRCODE='23514';
        END IF;
      END IF;
    END LOOP;
  END IF;
  IF has_check_statuses THEN
    -- Source scope is immutable, but its state and the current discovered approval can change.
    -- Configured registry authority remains admission's responsibility; it is not stored here.
    SELECT s.github_app_scope INTO scope FROM occ.credential_sources s,
      jsonb_array_elements(NEW.admitted_spec#>'{credential_deployment,bindings}') b
      WHERE b#>>'{consumer,kind}'='repository' AND s.namespace_id=NEW.namespace_id
        AND s.id=b#>>'{sourceRef,id}'
        AND s.type='github-app-installation' AND s.state='ready'
        AND s.github_app_client_id=locked_client
        AND s.token_service_instance_id=(
          SELECT snapshot->>'tokenServiceInstanceId' FROM jsonb_array_elements(NEW.admitted_spec->'credential_sources') snapshot
          WHERE snapshot->>'sourceId'=NEW.admitted_spec#>>'{harness_auth,sourceId}')
      FOR SHARE OF s;
    IF scope IS NULL
      OR (has_checks AND COALESCE(scope#>>'{permissions,checks}', '') NOT IN ('read','write'))
      OR (has_commits
        AND COALESCE(scope#>>'{permissions,checks}', '') NOT IN ('read','write')
        AND COALESCE(scope#>>'{permissions,statuses}', '') NOT IN ('read','write'))
      OR NOT EXISTS (SELECT FROM occ.oauth_clients c WHERE c.id=locked_client
        AND c.id=desired->>'githubAppClientId' AND c.app_id=scope->>'appId'
        AND c.cleanup_after IS NULL AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)) THEN
      RAISE EXCEPTION 'GitHub checks and statuses reads require a ready Source with checks or statuses read permission' USING ERRCODE='23514';
    END IF;
    FOR actions_grant IN SELECT value
      FROM jsonb_array_elements(NEW.admitted_spec#>'{sandbox_policy,repositoryNetworkPolicy,grants}') LOOP
      SELECT count(*), (jsonb_agg(value))->0 INTO matched, actions_repository
        FROM jsonb_array_elements(scope->'repositories')
        WHERE lower((value->>'repository') COLLATE "C")=actions_grant->>'repository';
      -- GitHub's pagination links name the repository by its numeric ID.
      grant_checks := check_run_paths ?| ARRAY[
        '/repos/' || (actions_grant->>'repository') || '/check-runs/**',
        '/repos/' || (actions_grant->>'repository') || '/check-suites/**',
        '/repositories/' || (actions_repository->>'repositoryId') || '/check-runs/**',
        '/repositories/' || (actions_repository->>'repositoryId') || '/check-suites/**'];
      grant_commits := commit_paths ?| ARRAY[
        '/repos/' || (actions_grant->>'repository') || '/commits/**',
        '/repositories/' || (actions_repository->>'repositoryId') || '/commits/**'];
      IF NOT (grant_checks OR grant_commits) THEN CONTINUE; END IF;
      IF matched<>1 OR COALESCE(actions_grant#>>'{apiLimits,default}', 'read')='none' THEN
        RAISE EXCEPTION 'GitHub checks and statuses reads require the verified Source repository' USING ERRCODE='23514';
      END IF;
      covered := covered || jsonb_build_array(
        '/repos/' || (actions_grant->>'repository') || '/check-runs/**',
        '/repos/' || (actions_grant->>'repository') || '/check-suites/**',
        '/repos/' || (actions_grant->>'repository') || '/commits/**',
        '/repositories/' || (actions_repository->>'repositoryId') || '/check-runs/**',
        '/repositories/' || (actions_repository->>'repositoryId') || '/check-suites/**',
        '/repositories/' || (actions_repository->>'repositoryId') || '/commits/**');
      IF desired ? 'githubInstallationId' THEN
        PERFORM 1 FROM occ.github_repository_assignments a
          JOIN occ.github_installations i USING (client_id,installation_id)
          JOIN occ.oauth_clients c ON c.id=a.client_id
          JOIN jsonb_array_elements(desired->'repositories') saved
            ON saved->>'repositoryRef'=a.repository_id
              AND lower((saved->>'repository') COLLATE "C")=lower(a.repository COLLATE "C")
          WHERE a.namespace_id=NEW.namespace_id AND a.client_id=locked_client
            AND a.installation_id=desired->>'githubInstallationId'
            AND a.installation_id=scope->>'installationId'
            AND a.repository_id=actions_repository->>'repositoryId'
            AND lower(a.repository COLLATE "C")=actions_grant->>'repository'
            AND (saved->>'access'='read' OR a.access='write')
            AND (NOT grant_checks OR i.approval#>>'{permissions,checks}' IN ('read','write'))
            AND (NOT grant_commits
              OR (COALESCE(scope#>>'{permissions,checks}', '') IN ('read','write')
                  AND i.approval#>>'{permissions,checks}' IN ('read','write'))
              OR (COALESCE(scope#>>'{permissions,statuses}', '') IN ('read','write')
                  AND i.approval#>>'{permissions,statuses}' IN ('read','write')))
            AND (scope#>>'{permissions,checks}' IS NULL
              OR i.approval#>>'{permissions,checks}' IN (scope#>>'{permissions,checks}','write'))
            AND (scope#>>'{permissions,statuses}' IS NULL
              OR i.approval#>>'{permissions,statuses}' IN (scope#>>'{permissions,statuses}','write'))
            AND i.approval#>>'{permissions,contents}' IN (saved->>'access','write')
            AND i.approval->>'tokenUrl'=c.github_origin || '/app/installations/' || a.installation_id || '/access_tokens'
            AND (cardinality(c.allowed_token_urls)=0 OR i.approval->>'tokenUrl'=ANY(c.allowed_token_urls))
            AND NOT EXISTS (SELECT FROM occ.github_repository_limits l WHERE l.repository_id=a.repository_id
              AND (l.access='none' OR (l.access='read' AND saved->>'access'='write')))
          FOR SHARE OF a,i,c;
        GET DIAGNOSTICS matched = ROW_COUNT;
        IF matched<>1 THEN
          RAISE EXCEPTION 'GitHub checks and statuses reads require current approval for the repository' USING ERRCODE='23514';
        END IF;
      END IF;
    END LOOP;
    IF NOT ((check_run_paths || commit_paths) <@ covered) THEN
      RAISE EXCEPTION 'GitHub checks and statuses reads require the verified Source repository' USING ERRCODE='23514';
    END IF;
  END IF;

  -- A create can attach to a parent in any repository on the token. The identity check
  -- above matches each saved ID and name. Equal counts rule out extra members.
  IF has_issue OR has_reads THEN
    IF (has_issue AND scope #>> '{permissions,issues}' IS DISTINCT FROM 'write')
      OR jsonb_array_length(scope->'repositories') IS DISTINCT FROM jsonb_array_length(desired->'repositories') THEN
      RAISE EXCEPTION 'Issue creation requires Issues write on the exact repositories of the GitHub App Source' USING ERRCODE='23514';
    END IF;

    IF has_reads AND (
      COALESCE(scope #>> '{permissions,issues}','') NOT IN ('read','write')
      OR COALESCE(scope #>> '{permissions,pull_requests}','') NOT IN ('read','write')
      OR EXISTS (SELECT FROM jsonb_array_elements(NEW.admitted_spec#>'{repository_credentials,bindings}') b
        WHERE b#>>'{grant,providerInstanceId}' IS DISTINCT FROM locked_client)
      OR jsonb_array_length(read_paths) <> jsonb_array_length(scope->'repositories') * 4
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(scope->'repositories') member
        WHERE NOT (read_paths ?& ARRAY[
          '/repos/' || lower((member->>'repository') COLLATE "C") || '/issues/**',
          '/repos/' || lower((member->>'repository') COLLATE "C") || '/pulls/**',
          '/repositories/' || (member->>'repositoryId') || '/issues/**',
          '/repositories/' || (member->>'repositoryId') || '/pulls/**']))) THEN
      RAISE EXCEPTION 'GitHub reads require matching Source permissions' USING ERRCODE='23514';
    END IF;
    PERFORM 1
      FROM occ.github_repository_assignments a
      JOIN occ.github_installations i USING (client_id,installation_id)
      JOIN occ.oauth_clients c ON c.id=a.client_id
      JOIN jsonb_array_elements(desired->'repositories') saved
        ON saved->>'repositoryRef'=a.repository_id AND lower((saved->>'repository') COLLATE "C")=lower(a.repository COLLATE "C")
      WHERE a.namespace_id=NEW.namespace_id AND a.client_id=locked_client AND a.client_id=desired->>'githubAppClientId'
        AND a.installation_id=desired->>'githubInstallationId' AND a.installation_id=scope->>'installationId'
        AND (saved->>'access'='read' OR a.access='write')
        AND (NOT has_issue OR saved->>'access'='write')
        AND c.app_id=scope->>'appId' AND c.cleanup_after IS NULL
        AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)
        AND i.approval->>'tokenUrl'=c.github_origin || '/app/installations/' || a.installation_id || '/access_tokens'
        AND (cardinality(c.allowed_token_urls)=0 OR i.approval->>'tokenUrl'=ANY(c.allowed_token_urls))
        AND i.approval #>> '{permissions,contents}' IN (saved->>'access','write')
        AND (NOT has_issue OR i.approval #>> '{permissions,issues}'='write')
        AND (NOT has_reads OR (
          i.approval #>> '{permissions,issues}' IN (scope #>> '{permissions,issues}','write')
          AND i.approval #>> '{permissions,pull_requests}' IN (scope #>> '{permissions,pull_requests}','write')
          AND scope #>> '{permissions,contents}' = saved->>'access'
          AND (scope #>> '{permissions,pull_requests}' IS DISTINCT FROM 'write' OR (saved->>'access'='write' AND a.publish_pull_request))
          AND (scope #>> '{permissions,issues}' IS DISTINCT FROM 'write' OR saved->>'access'='write')))
        AND NOT EXISTS (SELECT 1 FROM occ.github_repository_limits l WHERE l.repository_id=a.repository_id
          AND (l.access='none' OR (l.access='read' AND saved->>'access'='write')))
      FOR SHARE OF a,i,c;
    GET DIAGNOSTICS matched = ROW_COUNT;
    IF matched=0 OR matched<>jsonb_array_length(desired->'repositories') THEN
      RAISE EXCEPTION 'Issue creation requires current approval for every repository' USING ERRCODE='23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_standing_repository_session() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE credentials jsonb; predecessor occ.repository_session_attempts; ceiling bigint; now_ms bigint;
BEGIN
 IF TG_OP='UPDATE' AND NEW.broker_protocol<>OLD.broker_protocol THEN
   RAISE EXCEPTION 'Repository session authority is immutable' USING ERRCODE='23514';
 END IF;
 IF NEW.phase NOT IN ('opening','open') THEN RETURN NEW; END IF;
 SELECT admitted_spec->'repository_credentials' INTO credentials FROM occ.agent_revisions
 WHERE id=NEW.revision_id AND namespace_id=NEW.namespace_id AND agent_id=NEW.agent_id
   AND NOT (admitted_spec ?| ARRAY['retired', 'credential_deployment'])
   AND admitted_spec #> '{sandbox_policy,repositoryNetworkPolicy}' IS NULL;
 IF NOT FOUND OR NEW.broker_protocol=2 THEN
   RAISE EXCEPTION 'Repository session requires its admitted sender' USING ERRCODE='23514';
 END IF;
 IF NOT coalesce(credentials ? 'standingApprovalId',false) THEN
   IF NEW.predecessor_admission_id IS NULL THEN RETURN NEW; END IF;
   RAISE EXCEPTION 'Finite repository admission cannot succeed another session' USING ERRCODE='23514';
 END IF;
 PERFORM 1 FROM occ.agents WHERE id=NEW.agent_id AND namespace_id=NEW.namespace_id
   AND status='active' AND desired_runtime_state='running' FOR SHARE;
 IF NOT FOUND OR NOT occ.repository_standing_approval_is_current(credentials,NEW.namespace_id,NEW.agent_id) THEN
   RAISE EXCEPTION 'Standing repository session requires current approval and running Agent' USING ERRCODE='23514';
 END IF;
 IF NEW.predecessor_admission_id IS NOT NULL THEN
   IF (TG_OP='INSERT' AND NEW.broker_protocol<>3)
     OR NOT occ.repository_standing_execution_is_current(credentials,NEW.namespace_id,NEW.agent_id,NEW.revision_id)
     OR NOT EXISTS (SELECT FROM occ.repository_standing_executions
          WHERE revision_id=NEW.revision_id AND fingerprint=NEW.execution_fingerprint AND NOT closed) THEN
     RAISE EXCEPTION 'Repository successor requires the same current standing execution' USING ERRCODE='23514';
   END IF;
   IF TG_OP='INSERT' THEN
     SELECT s.* INTO predecessor FROM occ.repository_session_attempts s LEFT JOIN occ.repository_broker_receipts b USING (admission_id)
       WHERE s.admission_id=NEW.predecessor_admission_id AND s.phase='disposed' AND s.broker_protocol=NEW.broker_protocol
         AND b.state='disposed' AND b.session_id=s.session_id;
     IF NOT FOUND THEN RAISE EXCEPTION 'Repository predecessor disposal is unconfirmed' USING ERRCODE='23514'; END IF;
     SELECT (scope->>'maximumSessionDurationSeconds')::bigint INTO ceiling FROM occ.repository_standing_approvals
       WHERE id=credentials->>'standingApprovalId' AND revoked_at IS NULL;
     now_ms := floor(extract(epoch FROM clock_timestamp())*1000);
     IF (NEW.namespace_id,NEW.agent_id,NEW.revision_id,NEW.cleanup_context) IS DISTINCT FROM
        (predecessor.namespace_id,predecessor.agent_id,predecessor.revision_id,predecessor.cleanup_context)
       OR ceiling IS NULL OR NEW.duration_seconds>ceiling OR NEW.deadline_wall_ms<=greatest(predecessor.deadline_wall_ms,now_ms)
       OR NEW.deadline_wall_ms>least(now_ms,extract(epoch FROM NEW.created_at)*1000)+NEW.duration_seconds*1000 THEN
       RAISE EXCEPTION 'Repository successor exceeds its admitted scope or session duration' USING ERRCODE='23514';
     END IF;
   END IF;
 END IF;
 RETURN NEW;
END; $$;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions
  ADD CONSTRAINT agent_revisions_credential_deployment CHECK (
    CASE
    WHEN admitted_spec ? 'retired' THEN true
    WHEN admitted_spec ? 'credential_deployment' THEN
      NOT ((admitted_spec->'harness_auth') ? 'startup')
      AND occ.credential_deployment_is_valid(admitted_spec, namespace_id)
    WHEN admitted_spec #>> '{harness_auth,method}' = 'credential_source' THEN
      jsonb_array_length(admitted_spec->'credential_sources') = 1
      AND admitted_spec #>> '{credential_sources,0,sourceId}' = admitted_spec #>> '{harness_auth,sourceId}'
      AND admitted_spec #>> '{credential_sources,0,sourceType}' = 'static'
      AND NOT ((admitted_spec #> '{credential_sources,0}') ? 'connectionTemplate')
      AND ((admitted_spec #>> '{harness,id}' = 'openclaw'
          AND admitted_spec #>> '{harness,mode}' = 'embedded'
          AND NOT ((admitted_spec->'harness_auth') ? 'startup'))
        OR (admitted_spec #>> '{harness,id}' = 'codex'
          AND admitted_spec #>> '{harness,mode}' = 'dedicated'
          AND (admitted_spec->'harness_auth') ? 'startup'))
    ELSE NOT (admitted_spec ? 'credential_sources')
  END IS TRUE
  ),
  ADD CONSTRAINT agent_revisions_source_backed_repository_authorization CHECK (
    CASE WHEN admitted_spec ? 'credential_deployment' AND admitted_spec ? 'repository_credentials'
    THEN COALESCE(
      admitted_spec #> '{repository_credentials,authorization}' = '"credential_source"'::jsonb
      AND admitted_spec #>> '{harness,id}' IN ('codex', 'openclaw'), false)
    ELSE NOT COALESCE((admitted_spec->'repository_credentials') ? 'authorization', false)
    END
  ),
  ADD CONSTRAINT agent_revisions_repository_policy_version CHECK (
    NOT COALESCE((admitted_spec->'sandbox_policy') ? 'repositoryNetworkPolicy', false)
    OR admitted_spec #> '{sandbox_policy,repositoryNetworkPolicy,version}' IS NOT DISTINCT FROM '1'::jsonb
  ),
  ADD CONSTRAINT agent_revisions_deployment_network_grants_valid CHECK (
    occ.sandbox_deployment_network_grants_are_valid(admitted_spec)
  );
--> statement-breakpoint
-- As in 0151, enforce the complete snapshot shape for new admissions without
-- requiring unrelated historical Harness configuration to be current.
ALTER TABLE occ.agent_revisions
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
        - 'plugin_approvers' - 'repository_credentials' - 'credential_deployment') = '{}'::jsonb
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
