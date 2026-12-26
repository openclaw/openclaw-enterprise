-- One native Git Provider copy of a repository token Source per Agent revision. Deployment
-- records it before the revision is queued; the Worker completes it at installation and retires
-- it after reading back that the Provider is gone. Source deletion waits for retirement.
CREATE TABLE occ.repository_source_copies (
  revision_id text PRIMARY KEY CHECK (revision_id <> ''),
  namespace_id text NOT NULL,
  credential_source_id text NOT NULL,
  token_service_instance_id text NOT NULL CHECK (token_service_instance_id <> ''),
  agent_id text NOT NULL CHECK (agent_id <> ''),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  provider_name text CHECK (provider_name <> ''),
  source_version text CHECK (source_version <> ''),
  installed_at timestamptz,
  confirmed_source_version text CHECK (confirmed_source_version <> ''),
  confirmed_at timestamptz,
  unknown_write_version text CHECK (unknown_write_version <> ''),
  unknown_write_at timestamptz,
  retirement_blocked text CHECK (retirement_blocked <> ''),
  retirement_attempted_at timestamptz,
  retired_at timestamptz,
  FOREIGN KEY (namespace_id, credential_source_id)
    REFERENCES occ.credential_sources(namespace_id, id) ON DELETE CASCADE,
  CONSTRAINT repository_source_copies_installed_check CHECK (
    (provider_name IS NULL) = (installed_at IS NULL) AND (source_version IS NULL) = (installed_at IS NULL)),
  CONSTRAINT repository_source_copies_confirmed_check CHECK (
    (confirmed_source_version IS NULL) = (confirmed_at IS NULL)),
  CONSTRAINT repository_source_copies_unknown_write_check CHECK (
    (unknown_write_version IS NULL) = (unknown_write_at IS NULL)),
  CONSTRAINT repository_source_copies_retirement_check CHECK (
    (retirement_blocked IS NULL OR retirement_attempted_at IS NOT NULL)
    AND (retired_at IS NULL OR retirement_blocked IS NULL))
);
--> statement-breakpoint
CREATE INDEX repository_source_copies_unretired
  ON occ.repository_source_copies(namespace_id, credential_source_id) WHERE retired_at IS NULL;
--> statement-breakpoint
CREATE FUNCTION occ.keep_repository_source_copy_retired() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ AS $$
BEGIN
  IF OLD.retired_at IS NOT NULL THEN
    RAISE EXCEPTION 'A retired repository Source copy is final' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER repository_source_copies_retired_final BEFORE UPDATE ON occ.repository_source_copies
FOR EACH ROW EXECUTE FUNCTION occ.keep_repository_source_copy_retired();
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.keep_repository_source_copy_retired() FROM PUBLIC, occ_app;
--> statement-breakpoint
REVOKE ALL ON occ.repository_source_copies FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE(provider_name,source_version,installed_at,confirmed_source_version,
  confirmed_at,unknown_write_version,unknown_write_at,retirement_blocked,retirement_attempted_at,retired_at)
ON occ.repository_source_copies TO occ_app;

--> statement-breakpoint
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
      OR (NOT has_client AND repository ? 'access' AND (
        jsonb_typeof(repository->'access') IS DISTINCT FROM 'string'
        OR repository->>'access' NOT IN ('read','write')
        OR COALESCE(repository->>'profile', access->>'defaultProfile') IS DISTINCT FROM 'github-repository'
      )) THEN
      RETURN false;
    END IF;
    refs := array_append(refs, repository->>'repositoryRef');
  END LOOP;
  RETURN true;
END;
$$;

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
        OR snapshot->>'sourceType' NOT IN ('static','oauth2-refresh-token','gcp-workload-identity')
        OR (snapshot->>'sourceType' = 'gcp-workload-identity' AND NOT (snapshot ? 'connectionTemplate'))
        OR NOT ((binding->'consumer') ?& ARRAY['kind', 'providerId'])
        OR (binding->'consumer') - 'kind' - 'providerId' <> '{}'::jsonb
        OR jsonb_typeof(binding #> '{consumer,providerId}') IS DISTINCT FROM 'string'
        OR COALESCE(btrim(binding #>> '{consumer,providerId}'), '') = '' THEN RETURN false; END IF;
    ELSIF binding #>> '{consumer,kind}' = 'plugin' THEN
      IF snapshot->>'sourceType' NOT IN ('static','oauth2-refresh-token','gcp-workload-identity')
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
      IF snapshot->>'sourceType' NOT IN ('static','oauth2-refresh-token','gcp-workload-identity')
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
        OR COALESCE(snapshot->>'sourceType', '') NOT IN ('github-app-installation','static')
        OR (snapshot->>'sourceType' = 'static' AND (
          EXISTS (
            SELECT FROM jsonb_array_elements(binding#>'{injectionPolicy,allowedRequests}') rule
            WHERE rule->>'host' IS DISTINCT FROM 'github.com'
          )
          OR EXISTS (
            SELECT FROM jsonb_array_elements(repository_grants) grant_entry
            WHERE grant_entry ? 'apiLimits'
          )
        ))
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
  source_id text;
  source_instance text;
  token_ceiling text[];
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
  ELSIF jsonb_typeof(desired_access->'repositories') = 'array'
    AND EXISTS (SELECT FROM jsonb_array_elements(desired_access->'repositories') saved WHERE saved ? 'access') THEN
    IF admitted_policy IS NULL
      OR jsonb_typeof(NEW.admitted_spec#>'{credential_deployment,bindings}') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.admitted_spec#>'{repository_credentials,bindings}') IS DISTINCT FROM 'array'
      OR jsonb_array_length(NEW.admitted_spec#>'{repository_credentials,bindings}') <> jsonb_array_length(desired_access->'repositories') THEN
      RAISE EXCEPTION 'Revision must match the saved repository token access' USING ERRCODE = '23514';
    END IF;
    SELECT count(*), (jsonb_agg(value))->0 INTO matched, source_binding
      FROM jsonb_array_elements(NEW.admitted_spec#>'{credential_deployment,bindings}') AS entries(value)
      WHERE value#>>'{consumer,kind}' = 'repository';
    IF matched <> 1 OR source_binding#>>'{sourceRef,kind}' IS DISTINCT FROM 'credential_source'
      OR source_binding#>>'{sourceRef,namespaceId}' IS DISTINCT FROM NEW.namespace_id THEN
      RAISE EXCEPTION 'Revision must use an exact Namespace repository token Source' USING ERRCODE = '23514';
    END IF;
    SELECT id, token_service_instance_id, string_to_array(config->>'repositories', ',')
      INTO source_id, source_instance, token_ceiling
      FROM occ.credential_sources
      WHERE namespace_id=NEW.namespace_id AND id=source_binding#>>'{sourceRef,id}'
        AND type='static' AND state='ready' AND config->>'provider_preset'='github'
        AND token_service_instance_id=(
          SELECT snapshot->>'tokenServiceInstanceId' FROM jsonb_array_elements(NEW.admitted_spec->'credential_sources') snapshot
          WHERE snapshot->>'sourceId'=NEW.admitted_spec#>>'{harness_auth,sourceId}')
      FOR SHARE;
    IF token_ceiling IS NULL THEN
      RAISE EXCEPTION 'Revision must use a ready repository token Source in the selected TokenService' USING ERRCODE = '23514';
    END IF;
    FOR desired_repository IN SELECT value FROM jsonb_array_elements(desired_access->'repositories') LOOP
      SELECT count(*), (jsonb_agg(value))->0 INTO matched, admitted_binding
        FROM jsonb_array_elements(NEW.admitted_spec#>'{repository_credentials,bindings}') AS entries(value)
        WHERE value->>'repositoryRef'=desired_repository->>'repositoryRef' AND value->>'profile'='github-repository';
      repository_pin := admitted_binding#>>'{grant,repositoryId}';
      IF matched <> 1 OR repository_pin IS NULL OR NOT starts_with(repository_pin, 'github-repository:') THEN
        RAISE EXCEPTION 'Repository token binding must match the saved repository selection' USING ERRCODE = '23514';
      END IF;
      repository_pin := substr(repository_pin, length('github-repository:') + 1);
      IF COALESCE(desired_repository->>'access', '') NOT IN ('read','write')
        OR repository_pin = ANY(used_ids)
        OR NOT (repository_pin || ':write' = ANY(token_ceiling)
          OR (desired_repository->>'access' = 'read' AND repository_pin || ':read' = ANY(token_ceiling))) THEN
        RAISE EXCEPTION 'Repository token grant exceeds the Source ceiling' USING ERRCODE = '23514';
      END IF;
      used_ids := array_append(used_ids, repository_pin);
      derived_grants := derived_grants || jsonb_build_array(jsonb_build_object(
        'repository', repository_pin, 'access', desired_repository->>'access'));
    END LOOP;
    SELECT jsonb_agg(value ORDER BY value->>'repository' COLLATE "C") INTO desired_grants
      FROM jsonb_array_elements(derived_grants) AS entries(value);
    desired_version := COALESCE(desired_version, 1);
    INSERT INTO occ.repository_source_copies(revision_id, namespace_id, credential_source_id, token_service_instance_id, agent_id)
      VALUES (NEW.id, NEW.namespace_id, source_id, source_instance, NEW.agent_id);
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
