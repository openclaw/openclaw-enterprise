-- Admit GitHub issue and pull request write subtrees under uniform write grants.
CREATE OR REPLACE FUNCTION occ.standalone_credential_deployment_is_valid(spec jsonb, owner_namespace text) RETURNS boolean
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
    OR NOT (policy ?& ARRAY['driver', 'proxyDriverId', 'networkAccessPolicy', 'bindings', 'injectionPolicies'])
    OR policy - 'driver' - 'proxyDriverId' - 'networkAccessPolicy' - 'bindings' - 'injectionPolicies' <> '{}'::jsonb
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
    OR jsonb_typeof(policy->'injectionPolicies') IS DISTINCT FROM 'array'
    OR jsonb_typeof(snapshots) IS DISTINCT FROM 'array'
    OR jsonb_typeof(auth) IS DISTINCT FROM 'object'
    OR NOT occ.harness_auth_is_valid(auth, owner_namespace, true)
    OR NOT occ.credential_source_snapshots_are_valid(snapshots) THEN RETURN false; END IF;
  IF jsonb_array_length(policy->'bindings') = 0
    OR jsonb_array_length(policy->'bindings') <> jsonb_array_length(policy->'injectionPolicies') THEN RETURN false; END IF;
  FOR binding IN SELECT value FROM jsonb_array_elements(policy->'bindings') LOOP
    IF jsonb_typeof(binding) IS DISTINCT FROM 'object'
      OR NOT (binding ?& ARRAY['bindingRef', 'sourceRef', 'consumer', 'projection'])
      OR binding - 'bindingRef' - 'sourceRef' - 'consumer' - 'projection' <> '{}'::jsonb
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
        OR snapshot->>'sourceType' IS DISTINCT FROM auth->>'sourceType'
        OR snapshot->>'tokenServiceInstanceId' IS DISTINCT FROM auth->>'tokenServiceInstanceId'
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
        OR NOT ((binding->'consumer') ?& ARRAY['kind', 'sourceId'])
        OR (binding->'consumer') - 'kind' - 'sourceId' <> '{}'::jsonb
        OR jsonb_typeof(binding #> '{consumer,sourceId}') IS DISTINCT FROM 'string'
        OR (binding #>> '{consumer,sourceId}') IS DISTINCT FROM (snapshot->>'sourceId')
        OR (auth->>'method' = 'credential_source' AND snapshot->>'sourceId' = auth->>'sourceId')
        OR char_length(binding #>> '{projection,environment}') NOT BETWEEN 1 AND 128
        OR (binding #>> '{projection,environment}') !~ '^[A-Z][A-Z0-9_]*$' THEN RETURN false; END IF;
      consumer_key := jsonb_build_array('credential_source', binding #>> '{consumer,sourceId}')::text;
      IF consumer_key = ANY(consumer_keys) THEN RETURN false; END IF;
      consumer_keys := array_append(consumer_keys, consumer_key);
    ELSIF binding #>> '{consumer,kind}' = 'repository' THEN
      repository_bindings := repository_bindings + 1;
      IF repository_bindings <> 1
        OR binding->>'bindingRef' IS DISTINCT FROM 'repository'
        OR binding->'consumer' IS DISTINCT FROM '{"kind":"repository"}'::jsonb
        OR binding->'projection' IS DISTINCT FROM '{"environment":"GITHUB_TOKEN"}'::jsonb
        OR snapshot->>'sourceType' IS DISTINCT FROM 'github-app-installation'
        OR snapshot->>'tokenServiceInstanceId' IS DISTINCT FROM auth->>'tokenServiceInstanceId'
        OR spec #>> '{harness,mode}' IS DISTINCT FROM 'dedicated'
        OR NOT COALESCE(occ.repository_credentials_are_valid(spec->'repository_credentials'), false)
        OR (spec->'repository_credentials') ? 'standingApprovalId'
        OR jsonb_array_length(spec #> '{repository_credentials,bindings}') = 0
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(spec #> '{repository_credentials,bindings}') AS member(value)
          WHERE value->>'profile' IS DISTINCT FROM 'github-repository')
        OR spec #> '{execution_admission,repositoryNetworkPolicyVersion}' IS DISTINCT FROM '1'::jsonb
        OR spec #> '{sandbox_policy,repositoryNetworkPolicy,version}' IS DISTINCT FROM '1'::jsonb
        OR jsonb_typeof(repository_grants) IS DISTINCT FROM 'array'
        OR jsonb_array_length(repository_grants) = 0
        OR NOT occ.sandbox_repository_grants_are_valid(repository_grants)
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(repository_grants) AS g(value)
          WHERE COALESCE(value #>> '{apiLimits,issues}', 'none') <> 'none'
             OR COALESCE(value #>> '{apiLimits,pull_requests}', 'none') <> 'none')
      THEN RETURN false; END IF;
    ELSE RETURN false; END IF;
    SELECT value INTO injection FROM jsonb_array_elements(policy->'injectionPolicies')
      WHERE value->>'bindingRef' = binding->>'bindingRef';
    IF injection IS NULL OR jsonb_typeof(injection) IS DISTINCT FROM 'object'
      OR NOT (injection ?& ARRAY['bindingRef', 'allowedRequests'])
      OR injection - 'bindingRef' - 'allowedRequests' <> '{}'::jsonb
      OR jsonb_typeof(injection->'bindingRef') IS DISTINCT FROM 'string'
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
              OR (value->>'access' = 'write'
                AND requested #>> '{requestPolicy,method}' IN ('POST', 'PATCH', 'PUT', 'DELETE')
                AND ((policy #>> '{driver,implementation}' = 'strands-box' AND requested->>'subject' = 'agent')
                  OR (policy #>> '{driver,implementation}' = 'openshell' AND requested->>'binary' = '/**'))
                AND ((
                  NOT EXISTS (SELECT 1 FROM jsonb_array_elements(repository_grants) g
                    WHERE g->>'access' IS DISTINCT FROM 'write'
                      OR COALESCE(g #>> '{apiLimits,pull_requests}', g #>> '{apiLimits,default}', 'write') <> 'write')
                  AND requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/pulls/**'
                ) OR (
                  NOT EXISTS (SELECT 1 FROM jsonb_array_elements(repository_grants) g
                    WHERE g->>'access' IS DISTINCT FROM 'write'
                      OR COALESCE(g #>> '{apiLimits,issues}', g #>> '{apiLimits,default}', 'write') <> 'write'
                      OR COALESCE(g #>> '{apiLimits,pull_requests}', g #>> '{apiLimits,default}', 'write') <> 'write')
                  AND requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/issues/**'
                ))))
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
    OR (spec->'execution_admission') ? 'repositoryNetworkPolicyVersion'
  ) THEN RETURN false; END IF;
  IF auth->>'method' = 'credential_source' AND auth ? 'tokenServiceInstanceId'
    AND model_bindings <> 1 THEN RETURN false; END IF;
  FOR snapshot IN SELECT value FROM jsonb_array_elements(snapshots) LOOP
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(policy->'bindings') AS b(value)
      WHERE b.value #>> '{sourceRef,id}' = snapshot->>'sourceId') THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END;
$$;

--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_github_revision_identity() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,occ AS $$
DECLARE
  locked_client text;
  api_paths jsonb := jsonb_path_query_array(NEW.admitted_spec,
    '$.credential_deployment.injectionPolicies[*] ? (@.bindingRef == "repository").allowedRequests[*] ? (@.host == "api.github.com").requestPolicy');
  has_issue boolean := api_paths @? '$[*] ? (@.method == "POST" && @.path like_regex "^/repos/[a-z0-9][a-z0-9-]{0,38}/[a-z0-9][a-z0-9._-]{0,99}/issues$")';
  issue_write_paths jsonb := jsonb_path_query_array(api_paths,
    '$[*] ? ((@.method == "POST" || @.method == "PATCH" || @.method == "PUT" || @.method == "DELETE") && @.path like_regex "^/repos/[a-z0-9][a-z0-9-]{0,38}/[a-z0-9][a-z0-9._-]{0,99}/issues/\\*\\*$").path');
  pull_write_paths jsonb := jsonb_path_query_array(api_paths,
    '$[*] ? ((@.method == "POST" || @.method == "PATCH" || @.method == "PUT" || @.method == "DELETE") && @.path like_regex "^/repos/[a-z0-9][a-z0-9-]{0,38}/[a-z0-9][a-z0-9._-]{0,99}/pulls/\\*\\*$").path');
  has_issue_write boolean := jsonb_array_length(issue_write_paths) > 0;
  has_pull_write boolean := jsonb_array_length(pull_write_paths) > 0;
  has_api_write boolean := has_issue_write OR has_pull_write;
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
  IF has_issue OR has_reads OR has_actions OR has_check_statuses OR has_api_write THEN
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
        AND s.id=b#>>'{sourceRef,id}' AND s.owner_capability='token_service'
        AND s.type='github-app-installation' AND s.state='ready'
        AND s.github_app_client_id=locked_client
        AND s.token_service_instance_id=NEW.admitted_spec#>>'{harness_auth,tokenServiceInstanceId}'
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
        AND s.id=b#>>'{sourceRef,id}' AND s.owner_capability='token_service'
        AND s.type='github-app-installation' AND s.state='ready'
        AND s.github_app_client_id=locked_client
        AND s.token_service_instance_id=NEW.admitted_spec#>>'{harness_auth,tokenServiceInstanceId}'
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
  IF has_api_write THEN
    -- Write subtrees require uniform write grants across every repository on the token.
    -- Issue write subtrees also require pull_requests write because GitHub's Issues API
    -- can mutate pull request comments, labels, assignees, and state.
    SELECT s.github_app_scope INTO scope FROM occ.credential_sources s,
      jsonb_array_elements(NEW.admitted_spec#>'{credential_deployment,bindings}') b
      WHERE b#>>'{consumer,kind}'='repository' AND s.namespace_id=NEW.namespace_id
        AND s.id=b#>>'{sourceRef,id}' AND s.owner_capability='token_service'
        AND s.type='github-app-installation' AND s.state='ready'
        AND s.github_app_client_id=locked_client
        AND s.token_service_instance_id=NEW.admitted_spec#>>'{harness_auth,tokenServiceInstanceId}'
      FOR SHARE OF s;
    IF scope IS NULL
      OR scope #>> '{permissions,contents}' IS DISTINCT FROM 'write'
      OR (has_pull_write AND scope #>> '{permissions,pull_requests}' IS DISTINCT FROM 'write')
      OR (has_issue_write AND NOT COALESCE(desired ? 'githubInstallationId', false))
      OR (has_issue_write AND (
        scope #>> '{permissions,issues}' IS DISTINCT FROM 'write'
        OR scope #>> '{permissions,pull_requests}' IS DISTINCT FROM 'write'))
      OR jsonb_array_length(scope->'repositories')
        IS DISTINCT FROM jsonb_array_length(NEW.admitted_spec#>'{sandbox_policy,repositoryNetworkPolicy,grants}')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(scope->'repositories') member
        WHERE NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(NEW.admitted_spec#>'{sandbox_policy,repositoryNetworkPolicy,grants}') g
          WHERE g->>'repository'=lower((member->>'repository') COLLATE "C")
            AND g->>'access'='write'))
      OR NOT EXISTS (SELECT FROM occ.oauth_clients c WHERE c.id=locked_client
        AND c.id=desired->>'githubAppClientId' AND c.app_id=scope->>'appId'
        AND c.cleanup_after IS NULL AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)) THEN
      RAISE EXCEPTION 'GitHub issue and pull request writes require a ready Source with matching write permissions on every repository' USING ERRCODE='23514';
    END IF;
    IF desired ? 'githubInstallationId' THEN
      IF jsonb_array_length(scope->'repositories') IS DISTINCT FROM jsonb_array_length(desired->'repositories')
        OR EXISTS (SELECT FROM jsonb_array_elements(NEW.admitted_spec#>'{repository_credentials,bindings}') b
          WHERE b#>>'{grant,providerInstanceId}' IS DISTINCT FROM locked_client) THEN
        RAISE EXCEPTION 'GitHub issue and pull request writes require current approval for every repository' USING ERRCODE='23514';
      END IF;
      PERFORM 1
        FROM occ.github_repository_assignments a
        JOIN occ.github_installations i USING (client_id,installation_id)
        JOIN occ.oauth_clients c ON c.id=a.client_id
        JOIN jsonb_array_elements(desired->'repositories') saved
          ON saved->>'repositoryRef'=a.repository_id AND lower((saved->>'repository') COLLATE "C")=lower(a.repository COLLATE "C")
        WHERE a.namespace_id=NEW.namespace_id AND a.client_id=locked_client AND a.client_id=desired->>'githubAppClientId'
          AND a.installation_id=desired->>'githubInstallationId' AND a.installation_id=scope->>'installationId'
          AND saved->>'access'='write'
          AND a.access='write'
          AND a.publish_pull_request
          AND c.app_id=scope->>'appId' AND c.cleanup_after IS NULL
          AND (c.namespace_id IS NULL OR c.namespace_id=NEW.namespace_id)
          AND i.approval->>'tokenUrl'=c.github_origin || '/app/installations/' || a.installation_id || '/access_tokens'
          AND (cardinality(c.allowed_token_urls)=0 OR i.approval->>'tokenUrl'=ANY(c.allowed_token_urls))
          AND i.approval #>> '{permissions,contents}'='write'
          AND i.approval #>> '{permissions,pull_requests}'='write'
          AND (NOT has_issue_write OR i.approval #>> '{permissions,issues}'='write')
          AND NOT EXISTS (SELECT 1 FROM occ.github_repository_limits l WHERE l.repository_id=a.repository_id
            AND l.access<>'write')
        FOR SHARE OF a,i,c;
      GET DIAGNOSTICS matched = ROW_COUNT;
      IF matched=0 OR matched<>jsonb_array_length(desired->'repositories') THEN
        RAISE EXCEPTION 'GitHub issue and pull request writes require current approval for every repository' USING ERRCODE='23514';
      END IF;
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
