-- The pinned version supplies the signing Client's sole approved token URL.
SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
ALTER TABLE occ.oauth_clients
  ADD COLUMN subject text,
  ADD COLUMN key_id text,
  ADD COLUMN connection_template_id text,
  ADD COLUMN connection_template_version integer,
  ADD COLUMN signing_template jsonb,
  DROP CONSTRAINT oauth_clients_issuer_https,
  ADD CONSTRAINT oauth_clients_issuer_https CHECK (
    kind <> 'oauth2' OR (issuer ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$' AND length(issuer) <= 2048)
  ),
  DROP CONSTRAINT oauth_clients_kind_shape,
  ADD CONSTRAINT oauth_clients_kind_shape CHECK (
    CASE WHEN kind='oauth2' THEN issuer IS NOT NULL AND client_id IS NOT NULL
      AND token_endpoint_auth_method IN ('none','client_secret_basic','client_secret_post') AND app_id IS NULL
      AND ((token_endpoint_auth_method='none')=(token_service_instance_id IS NULL))
    WHEN kind='github-app' THEN issuer IS NULL AND client_id IS NULL AND token_endpoint_auth_method IS NULL
      AND CASE WHEN app_id ~ '^[1-9][0-9]{0,15}$' THEN app_id::numeric<=9007199254740991 ELSE false END
      AND token_service_instance_id IS NOT NULL
    WHEN kind='oauth2-signing' THEN issuer ~ '[^[:space:]]' AND client_id IS NULL
      AND token_endpoint_auth_method IS NULL AND app_id IS NULL AND token_service_instance_id IS NOT NULL
      AND cardinality(allowed_token_urls)=0
    ELSE false END IS TRUE
  ),
  ADD CONSTRAINT oauth_clients_signing_identity CHECK (
    CASE WHEN kind='oauth2-signing' THEN
      connection_template_id IS NOT NULL AND connection_template_version IS NOT NULL AND signing_template IS NOT NULL
      AND (subject IS NULL OR subject ~ '[^[:space:]]')
      AND (key_id IS NULL OR key_id ~ '[^[:space:]]')
    ELSE connection_template_id IS NULL AND connection_template_version IS NULL
      AND subject IS NULL AND key_id IS NULL AND signing_template IS NULL
    END
  );
--> statement-breakpoint
CREATE FUNCTION occ.check_signing_client_template() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  -- Failed Workspace writes can require Namespace teardown to confirm cleanup.
  -- Keep the original approval without preventing deletion of the Namespace's Templates.
  SELECT to_jsonb(v) INTO NEW.signing_template
    FROM occ.connection_templates t
    JOIN occ.oauth_connection_template_versions v ON v.template_id=t.id AND v.version=t.current_oauth_version
    WHERE t.id=NEW.connection_template_id AND v.version=NEW.connection_template_version
      AND v.grant_type='jwt_bearer' AND (v.subject_mode='client')=(NEW.subject IS NOT NULL)
      AND (t.namespace_id IS NULL OR NEW.namespace_id IS NULL OR t.namespace_id=NEW.namespace_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Signing Client does not match the current JWT Bearer Template' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION occ.check_signing_client_template() FROM PUBLIC;
CREATE TRIGGER check_signing_client_template BEFORE INSERT ON occ.oauth_clients
FOR EACH ROW WHEN (NEW.kind='oauth2-signing') EXECUTE FUNCTION occ.check_signing_client_template();
--> statement-breakpoint
ALTER TABLE occ.credential_sources
  DROP CONSTRAINT credential_sources_type_and_state_valid,
  ADD CONSTRAINT credential_sources_type_and_state_valid CHECK (
    type IN ('static','oauth2-refresh-token','github-app-installation','gcp-workload-identity','oauth2-jwt-bearer')
    AND (type NOT IN ('static','gcp-workload-identity') OR state IN ('ready','deleting'))
  ),
  DROP CONSTRAINT credential_sources_oauth_shape,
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
  WHEN type='oauth2-jwt-bearer' THEN
    connection_template_id IS NOT NULL AND oauth_consent_version>0 AND oauth_client_id IS NOT NULL AND config='{}'::jsonb
    AND oauth_provenance IS NULL AND oauth_account IS NULL AND oauth_owner_principal_id IS NULL
    AND oauth_requested_scopes IS NULL AND oauth_granted_scopes IS NULL AND oauth_revocation_requested_by IS NULL AND oauth_revoked_at IS NULL
  ELSE oauth_provenance IS NULL AND oauth_account IS NULL AND oauth_consent_version IS NULL AND oauth_client_id IS NULL AND oauth_owner_principal_id IS NULL
    AND oauth_requested_scopes IS NULL AND oauth_granted_scopes IS NULL AND oauth_revocation_requested_by IS NULL AND oauth_revoked_at IS NULL END IS TRUE
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_source_consent() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' AND NEW.connection_template_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM occ.connection_templates t WHERE t.id=NEW.connection_template_id
      AND (t.namespace_id IS NULL OR t.namespace_id=NEW.namespace_id)
      AND ((NEW.type IN ('oauth2-refresh-token','oauth2-jwt-bearer') AND NOT t.static_key) OR EXISTS (
        SELECT 1 FROM occ.static_key_template_versions k WHERE k.template_id=t.id
        AND k.version=t.current_static_version AND k.mode=NEW.type))) THEN
      RAISE EXCEPTION 'Source Template is unavailable or has the wrong mode' USING ERRCODE='23514';
    END IF;
    IF NEW.type='oauth2-refresh-token' AND NOT occ.oauth_client_matches_template(NEW.namespace_id,NEW.connection_template_id,NEW.oauth_consent_version,NEW.oauth_client_id) THEN
      RAISE EXCEPTION 'OAuth Source consent does not match its Template version and client' USING ERRCODE='23514';
    END IF;
    IF NEW.type='oauth2-jwt-bearer' AND NOT EXISTS (
      SELECT 1 FROM occ.oauth_clients c WHERE c.id=NEW.oauth_client_id AND c.kind='oauth2-signing'
        AND c.cleanup_after IS NULL AND c.registration_state='published'
        AND c.connection_template_id=NEW.connection_template_id AND c.connection_template_version=NEW.oauth_consent_version
        AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)
        AND c.token_service_instance_id=NEW.token_service_instance_id
    ) THEN
      RAISE EXCEPTION 'JWT Source requires the approved signing Client and Template version' USING ERRCODE='23514';
    END IF;
  ELSIF TG_OP='UPDATE' THEN
    IF (OLD.type='gcp-workload-identity' AND NEW.config IS DISTINCT FROM OLD.config)
      OR NEW.connection_template_id IS DISTINCT FROM OLD.connection_template_id OR NEW.oauth_provenance IS DISTINCT FROM OLD.oauth_provenance
      OR NEW.oauth_account IS DISTINCT FROM OLD.oauth_account OR NEW.oauth_consent_version IS DISTINCT FROM OLD.oauth_consent_version
      OR NEW.oauth_client_id IS DISTINCT FROM OLD.oauth_client_id OR NEW.github_app_client_id IS DISTINCT FROM OLD.github_app_client_id
      OR NEW.oauth_owner_principal_id IS DISTINCT FROM OLD.oauth_owner_principal_id OR NEW.oauth_requested_scopes IS DISTINCT FROM OLD.oauth_requested_scopes
      OR (OLD.oauth_granted_scopes IS NOT NULL AND NOT (NEW.oauth_granted_scopes <@ OLD.oauth_granted_scopes))
      OR (OLD.oauth_revocation_requested_by IS NOT NULL AND NEW.oauth_revocation_requested_by IS DISTINCT FROM OLD.oauth_revocation_requested_by)
      OR (OLD.oauth_revoked_at IS NOT NULL AND NEW.oauth_revoked_at IS DISTINCT FROM OLD.oauth_revoked_at)
      OR (OLD.oauth_revocation_requested_by IS NULL AND NEW.oauth_revoked_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Source association and OAuth consent are immutable except ordered revocation and scope reduction' USING ERRCODE='55000';
    END IF;
  END IF;
  IF TG_OP='INSERT' AND NEW.github_app_client_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM occ.oauth_clients c WHERE c.id=NEW.github_app_client_id AND c.kind='github-app' AND c.cleanup_after IS NULL
      AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)
      AND c.app_id=(NEW.github_app_scope->>'appId') AND c.token_service_instance_id=NEW.token_service_instance_id
  ) THEN
    RAISE EXCEPTION 'Git Source requires a ready GitHub App client' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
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
  -- Keep each public Plugin approval, including requests shared with other owners.
  -- The NOT VALID constraint below leaves historical revisions readable for cleanup.
  IF spec ? 'plugins' THEN
    IF jsonb_typeof(spec #> '{plugins,publicNetworkRequests}') IS DISTINCT FROM 'array'
      THEN RETURN false; END IF;
    FOR requested IN SELECT value FROM jsonb_array_elements(spec #> '{plugins,publicNetworkRequests}') LOOP
      IF jsonb_typeof(requested) IS DISTINCT FROM 'object'
        OR requested - 'pluginId' - 'request' <> '{}'::jsonb
        OR jsonb_typeof(requested->'pluginId') IS DISTINCT FROM 'string'
        OR btrim(requested->>'pluginId') = ''
        OR spec #> ARRAY['plugins','plugins',requested->>'pluginId','enabled'] IS DISTINCT FROM 'true'::jsonb
        OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(policy #> '{networkAccessPolicy,allowed}') AS a(value)
                       WHERE a.value = requested->'request')
      THEN RETURN false; END IF;
    END LOOP;
  END IF;
  IF policy #>> '{driver,implementation}' = 'strands-box'
    AND policy @? '$.networkAccessPolicy.allowed[*] ? (@.binary != "/**")' THEN RETURN false; END IF;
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
        OR snapshot->>'sourceType' NOT IN ('static','oauth2-refresh-token','gcp-workload-identity','oauth2-jwt-bearer')
        OR (snapshot->>'sourceType' IN ('gcp-workload-identity','oauth2-jwt-bearer') AND NOT (snapshot ? 'connectionTemplate'))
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
                AND policy #>> '{driver,implementation}' IN ('openshell','strands-box')
                AND requested->>'binary' = '/**'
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
                    AND requested->>'binary' = '/**'))
                AND COALESCE(value #>> '{apiLimits,default}', 'read') <> 'none'
                AND requested #>> '{requestPolicy,path}' IN (
                  '/repos/' || (value->>'repository') || '/actions/runs/**',
                  '/repos/' || (value->>'repository') || '/actions/jobs/**',
                  '/repos/' || (value->>'repository') || '/actions/artifacts/**'))
              OR (value->>'access' = 'write'
              AND requested #>> '{requestPolicy,method}' = 'POST'
              AND ((
                COALESCE(value #>> '{apiLimits,pull_requests}', value #>> '{apiLimits,default}', 'write') = 'write'
                AND policy #>> '{driver,implementation}' IN ('openshell','strands-box')
                AND requested->>'binary' IN ('/**','/usr/local/bin/gh')
                AND requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/pulls'
              ) OR (
                policy #>> '{driver,implementation}' IN ('openshell','strands-box')
                AND requested->>'binary' = '/**'
                AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(repository_grants) g
                  WHERE g->>'access' IS DISTINCT FROM 'write'
                    OR COALESCE(g #>> '{apiLimits,issues}', g #>> '{apiLimits,default}', 'write') <> 'write')
                AND requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/issues'
              )))
              OR (requested #>> '{requestPolicy,method}' IN ('POST', 'PATCH', 'PUT', 'DELETE')
                AND policy #>> '{driver,implementation}' IN ('openshell','strands-box')
                AND requested->>'binary' = '/**'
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
        WHERE network.value->'binary' = requested->'binary'
          AND (
            network.value->>'host' = requested->>'host'
            OR (left(network.value->>'host', 2) = '*.'
              AND (requested->>'host') !~ '(^|\.)[0-9]+$'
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
SET CONSTRAINTS ALL DEFERRED;
