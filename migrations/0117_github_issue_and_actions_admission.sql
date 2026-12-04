-- Compare canonical path segments. A subtree includes its base; a number
-- matches a positive decimal segment with at most nineteen digits.
CREATE FUNCTION occ.deployment_request_paths_overlap(lhs text, rhs text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  WITH paths AS (
    SELECT right(lhs, 3) = '/**' AS a_tree, right(rhs, 3) = '/**' AS b_tree,
           string_to_array(CASE WHEN right(lhs, 3) = '/**' THEN left(lhs, -3) ELSE lhs END, '/') AS a,
           string_to_array(CASE WHEN right(rhs, 3) = '/**' THEN left(rhs, -3) ELSE rhs END, '/') AS b
  )
  SELECT (a_tree OR cardinality(a) >= cardinality(b))
     AND (b_tree OR cardinality(b) >= cardinality(a))
     AND NOT EXISTS (
       SELECT 1 FROM generate_series(1, least(cardinality(a), cardinality(b))) AS positions(i)
       WHERE a[i] <> b[i]
         AND NOT (a[i] = '{number}' AND b[i] COLLATE "C" ~ '^[1-9][0-9]{0,18}$')
         AND NOT (b[i] = '{number}' AND a[i] COLLATE "C" ~ '^[1-9][0-9]{0,18}$')
     )
  FROM paths;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.deployment_request_paths_overlap(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.deployment_request_paths_overlap(text, text) TO occ_app;
--> statement-breakpoint
-- Only the exact, credential-free download hosts are storage. The API
-- spelling pins a safe GitHub repository ID and has no owner/name alias.
CREATE FUNCTION occ.github_actions_request_kind(rule jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN rule->'subject' = '"agent"'::jsonb
    AND rule->'ports' = '[{"from":443,"to":443}]'::jsonb
    AND rule #>> '{requestPolicy,type}' = 'http'
    AND rule #>> '{requestPolicy,method}' = 'GET'
  THEN CASE
    WHEN rule->>'host' = 'api.github.com'
      AND rule #>> '{requestPolicy,path}' COLLATE "C" ~ '^/repositories/[1-9][0-9]{0,15}/actions/(runs|runs/\{number\}/jobs|jobs/\{number\}/logs)$'
      AND (length(split_part(rule #>> '{requestPolicy,path}', '/', 3)) < 16
        OR split_part(rule #>> '{requestPolicy,path}', '/', 3) COLLATE "C" <= '9007199254740991') THEN 'api'
    WHEN rule #>> '{requestPolicy,path}' = '/**'
      AND (rule->>'host' = 'results-receiver.actions.githubusercontent.com'
        OR rule->>'host' COLLATE "C" ~ '^productionresultssa([0-9]|1[0-9]|[34][0-9]|1[0-9]{2})\.blob\.core\.windows\.net$') THEN 'storage'
  END END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.github_actions_request_kind(jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.github_actions_request_kind(jsonb) TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.credential_injection_rules_are_valid(rules jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  requests jsonb;
BEGIN
  IF jsonb_typeof(rules) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(rules) = 0 THEN
    RETURN false;
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(rules) AS r(rule)
    WHERE jsonb_typeof(rule) IS DISTINCT FROM 'object'
      OR jsonb_typeof(rule #> '{presentation,header}') IS DISTINCT FROM 'string'
      OR rule->'presentation' IS DISTINCT FROM jsonb_build_object('header', rule #> '{presentation,header}')
      OR (rule #>> '{presentation,header}') COLLATE "C" !~ '^[a-z0-9!#$%&''*+.^_`|~-]+$'
  ) THEN RETURN false; END IF;
  SELECT jsonb_agg(rule - 'presentation') INTO requests FROM jsonb_array_elements(rules) AS r(rule);
  IF NOT occ.deployment_request_matches_have_valid_shape(requests) THEN RETURN false; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(rules) AS r(rule)
    WHERE rule->'presentation' <> rules->0->'presentation'
  ) THEN RETURN true; END IF;

  -- Different headers must have disjoint callers, destinations, ports, or operations.
  RETURN NOT EXISTS (
    WITH entries AS (
      SELECT rule->>'binary' AS binary, rule->>'host' AS host, rule->'ports' AS ports,
             rule->'requestPolicy' AS operation, rule #>> '{requestPolicy,path}' AS path,
             rule #>> '{presentation,header}' AS header
      FROM jsonb_array_elements(rules) AS r(rule)
    )
    SELECT 1 FROM entries a JOIN entries b ON a.header < b.header
    WHERE a.binary IS NOT DISTINCT FROM b.binary
      AND (a.host = b.host
        OR a.host = regexp_replace(b.host, '^[^.]+[.]', '*.')
        OR b.host = regexp_replace(a.host, '^[^.]+[.]', '*.'))
      AND (a.operation = b.operation OR a.operation IS NULL OR b.operation IS NULL
        OR (a.operation->>'type' = 'http' AND a.operation->>'method' = b.operation->>'method'
          AND occ.deployment_request_paths_overlap(a.path, b.path)))
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(a.ports) AS ap(port)
        CROSS JOIN jsonb_array_elements(b.ports) AS bp(port)
        WHERE (ap.port->>'from')::integer <= (bp.port->>'to')::integer
          AND (bp.port->>'from')::integer <= (ap.port->>'to')::integer
      )
  );
END;
$$;
--> statement-breakpoint
-- Validate the complete frozen set after the ordinary rule and binding
-- validators have checked object shape, header and transport. The revision
-- trigger separately joins the numeric pin and permissions to the locked Source.
CREATE FUNCTION occ.github_actions_bundle_is_valid(spec jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  policy jsonb := spec->'credential_deployment';
  members jsonb := spec #> '{repository_credentials,bindings}';
  grants jsonb := spec #> '{sandbox_policy,repositoryNetworkPolicy,grants}';
  api_network jsonb[];
  api_injection jsonb[];
  storage_count integer;
  storage_hosts integer;
  bad_network boolean;
  bad_injection boolean;
  pin text;
BEGIN
  SELECT array_agg(r ORDER BY r) FILTER (WHERE kind='api'),
         count(*) FILTER (WHERE kind='storage'),
         count(DISTINCT r->>'host') FILTER (WHERE kind='storage'),
         bool_or(kind IS NULL AND (
           (r->>'host'='api.github.com' AND (r #>> '{requestPolicy,path}') ~ '^/(repositories/[^/]+|repos/[^/]+/[^/]+)/actions(/|$)')
           OR r->>'host'='results-receiver.actions.githubusercontent.com'
           OR r->>'host' ~ '^productionresultssa.*\.blob\.core\.windows\.net$'))
    INTO api_network, storage_count, storage_hosts, bad_network
    FROM (SELECT r, occ.github_actions_request_kind(r) AS kind
          FROM jsonb_array_elements(policy #> '{networkAccessPolicy,allowed}') AS n(r)) AS network;
  SELECT array_agg(r - 'presentation' ORDER BY (r - 'presentation')) FILTER (WHERE kind='api'),
         bool_or(kind='storage' OR (kind='api' AND (binding IS DISTINCT FROM 'repository'
           OR r->'presentation' IS DISTINCT FROM '{"header":"authorization"}'::jsonb))
           OR r->>'host'='results-receiver.actions.githubusercontent.com'
           OR r->>'host' ~ '^productionresultssa.*\.blob\.core\.windows\.net$')
    INTO api_injection, bad_injection
    FROM (SELECT i->>'bindingRef' AS binding, r, occ.github_actions_request_kind(r) AS kind
          FROM jsonb_array_elements(policy->'injectionPolicies') AS bindings(i)
          CROSS JOIN LATERAL jsonb_array_elements(i->'allowedRequests') AS requests(r)) AS injections;
  IF api_network IS NULL AND api_injection IS NULL AND storage_count = 0 THEN RETURN true; END IF;
  IF policy #>> '{driver,implementation}' IS DISTINCT FROM 'openshell'
    OR jsonb_typeof(members) IS DISTINCT FROM 'array' OR jsonb_typeof(grants) IS DISTINCT FROM 'array'
    OR jsonb_array_length(members) <> 1 OR jsonb_array_length(grants) <> 1
    OR jsonb_typeof(members #> '{0,grant,repositoryId}') IS DISTINCT FROM 'string'
    OR grants #>> '{0,apiLimits,default}' = 'none'
    OR COALESCE(grants #>> '{0,access}', '') NOT IN ('read','write')
    OR bad_network IS NOT FALSE OR bad_injection IS TRUE
    -- The supported OpenShell composition includes executable Git access.
    -- Its presence also keeps every non-repository Agent injection out of
    -- the mixed policy and checks executable wildcards against storage.
    OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(policy->'injectionPolicies') AS bindings(i)
      CROSS JOIN LATERAL jsonb_array_elements(i->'allowedRequests') AS requests(r)
      WHERE i->>'bindingRef'='repository' AND r->>'binary'='/usr/bin/git'
        AND r->>'host'='github.com' AND r #>> '{requestPolicy,method}'='GET'
        AND r #>> '{requestPolicy,path}'='/' || (grants #>> '{0,repository}') || '.git/info/refs'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(policy #> '{networkAccessPolicy,allowed}') AS n(v)
                    WHERE v = r - 'presentation'))
    OR cardinality(api_network) IS DISTINCT FROM 3 OR api_network IS DISTINCT FROM api_injection
    OR storage_count <> 141 OR storage_hosts <> 141 THEN RETURN false; END IF;
  pin := members #>> '{0,grant,repositoryId}';
  -- The classifier permits exactly three API templates per ID and 141
  -- storage hosts. Distinctness and exact counts require every member once.
  RETURN (SELECT count(DISTINCT r) = 3
            AND bool_and(split_part(r #>> '{requestPolicy,path}', '/', 3) = pin)
          FROM unnest(api_network) AS requests(r));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.github_actions_bundle_is_valid(jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.github_actions_bundle_is_valid(jsonb) TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.deployment_request_matches_have_valid_shape(matches jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  item jsonb;
  port_range jsonb;
  request jsonb;
  path text;
  path_bytes bytea;
  decoded_path text;
  segment text;
  normalized_segment text;
  path_offset integer;
  path_character text;
BEGIN
  IF jsonb_typeof(matches) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(matches) = 0 THEN RETURN false; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(matches) LOOP
    IF jsonb_typeof(item) IS DISTINCT FROM 'object'
      OR NOT (item ?& ARRAY['host', 'ports'])
      OR item - 'binary' - 'subject' - 'host' - 'ports' - 'requestPolicy' <> '{}'::jsonb
      OR (item ? 'subject') = (item ? 'binary')
      OR (item ? 'subject' AND item->'subject' IS DISTINCT FROM '"agent"'::jsonb)
      OR (item ? 'binary' AND (
        jsonb_typeof(item->'binary') IS DISTINCT FROM 'string'
        OR char_length(item->>'binary') NOT BETWEEN 2 AND 512
        OR (item->>'binary') !~ '^/[^[:space:][:cntrl:]]+$'
        OR (item->>'binary') ~ '//|/\.{1,2}(/|$)|/$'
      ))
      OR jsonb_typeof(item->'host') IS DISTINCT FROM 'string'
      OR char_length(item->>'host') NOT BETWEEN 1 AND 253
      OR (item->>'host') !~ '^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'
      OR jsonb_typeof(item->'ports') IS DISTINCT FROM 'array' THEN
      RETURN false;
    END IF;
    IF jsonb_array_length(item->'ports') NOT BETWEEN 1 AND 16 THEN RETURN false; END IF;
    FOR port_range IN SELECT value FROM jsonb_array_elements(item->'ports') LOOP
      IF jsonb_typeof(port_range) IS DISTINCT FROM 'object'
        OR NOT (port_range ?& ARRAY['from', 'to'])
        OR port_range - 'from' - 'to' <> '{}'::jsonb
        OR jsonb_typeof(port_range->'from') IS DISTINCT FROM 'number'
        OR jsonb_typeof(port_range->'to') IS DISTINCT FROM 'number'
        OR (port_range->>'from') !~ '^[0-9]+$'
        OR (port_range->>'to') !~ '^[0-9]+$' THEN RETURN false; END IF;
      IF (port_range->>'from')::numeric < 1 OR (port_range->>'to')::numeric > 65535
        OR (port_range->>'from')::numeric > (port_range->>'to')::numeric THEN RETURN false; END IF;
    END LOOP;
    IF item ? 'requestPolicy' THEN
      request := item->'requestPolicy';
      IF jsonb_typeof(request) IS DISTINCT FROM 'object'
        OR NOT (request ?& ARRAY['type', 'method', 'path'])
        OR jsonb_typeof(request->'method') IS DISTINCT FROM 'string'
        OR COALESCE(btrim(request->>'method'), '') = ''
        OR jsonb_typeof(request->'path') IS DISTINCT FROM 'string'
        OR left(request->>'path', 1) IS DISTINCT FROM '/'
        OR position('//' IN request->>'path') > 0 THEN RETURN false; END IF;
      path := request->>'path';
      IF request->>'type' = 'http' AND right(path, 3) = '/**' THEN
        path := left(path, length(path) - 3);
      END IF;
      -- Only the two canonical Actions paths may contain a numbered segment.
      IF occ.github_actions_request_kind(item) = 'api' THEN
        path := replace(path, '{number}', '1');
      END IF;
      -- Preserve the original wire path: only spaces and UTF-8 bytes may be escaped.
      IF path !~ '^([A-Za-z0-9._~!$&''()+,:=@/-]|%20|%[89A-F][0-9A-F])*$' THEN
        RETURN false;
      END IF;
      path_bytes := ''::bytea;
      path_offset := 1;
      WHILE path_offset <= length(path) LOOP
        path_character := substring(path FROM path_offset FOR 1);
        IF path_character = '%' THEN
          path_bytes := path_bytes || decode(substring(path FROM path_offset + 1 FOR 2), 'hex');
          path_offset := path_offset + 3;
        ELSE
          path_bytes := path_bytes || convert_to(path_character, 'UTF8');
          path_offset := path_offset + 1;
        END IF;
      END LOOP;
      BEGIN
        decoded_path := convert_from(path_bytes, 'UTF8');
      EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN
        RETURN false;
      END;
      FOREACH segment IN ARRAY string_to_array(decoded_path, '/') LOOP
        normalized_segment := normalize(segment, NFKC);
        IF normalized_segment IN ('.', '..') OR normalized_segment ~ '[/%\\?#;*[:cntrl:]]' THEN
          RETURN false;
        END IF;
      END LOOP;
      IF request->>'type' = 'http' THEN
        IF request - 'type' - 'method' - 'path' <> '{}'::jsonb
          OR (request->>'method') !~ '^[A-Za-z0-9!#$%&''+.^_`|~-]+$' THEN RETURN false; END IF;
      ELSIF request->>'type' = 'mcp' THEN
        IF request - 'type' - 'method' - 'path' - 'toolName' <> '{}'::jsonb
          OR (request->>'method') ~ '[[:space:][:cntrl:]*?]'
          OR ((request->>'method') = 'tools/call') IS DISTINCT FROM (request ? 'toolName')
          OR (request ? 'toolName' AND (jsonb_typeof(request->'toolName') IS DISTINCT FROM 'string'
            OR COALESCE(btrim(request->>'toolName'), '') = ''
            OR (request->>'toolName') ~ '[[:space:][:cntrl:]*?]')) THEN RETURN false; END IF;
      ELSE RETURN false;
      END IF;
    END IF;
  END LOOP;
  -- Only exact Agent issue and Actions requests may accompany executable rules.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(matches) r WHERE r ? 'binary')
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(matches) r
      WHERE r ? 'subject' AND occ.github_actions_request_kind(r) IS NULL AND (
        r->>'host' IS DISTINCT FROM 'api.github.com'
        OR r->'ports' IS DISTINCT FROM '[{"from":443,"to":443}]'::jsonb
        OR r #>> '{requestPolicy,type}' IS DISTINCT FROM 'http'
        OR r #>> '{requestPolicy,method}' IS DISTINCT FROM 'POST'
        OR COALESCE(r #>> '{requestPolicy,path}', '') COLLATE "C" !~ '^/repositories/[1-9][0-9]{0,15}/issues$'
        OR (length(split_part(r #>> '{requestPolicy,path}', '/', 3)) = 16
          AND split_part(r #>> '{requestPolicy,path}', '/', 3) COLLATE "C" > '9007199254740991')
      )
    ) THEN RETURN false; END IF;
  -- Different selector kinds cannot overlap on traffic the enforcing Driver may not separate.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(matches) WITH ORDINALITY AS a(value, ordinal)
    JOIN jsonb_array_elements(matches) WITH ORDINALITY AS b(value, ordinal)
      ON a.ordinal < b.ordinal
    WHERE (((a.value ? 'subject') <> (b.value ? 'subject')) OR
      ((a.value->'binary' = b.value->'binary' OR a.value->'subject' = b.value->'subject')
       AND (a.value #>> '{requestPolicy,type}') IS DISTINCT FROM (b.value #>> '{requestPolicy,type}')))
      AND (
        a.value->>'host' = b.value->>'host'
        OR (left(a.value->>'host', 2) = '*.' AND left(b.value->>'host', 2) <> '*.'
          AND position('.' IN b.value->>'host') > 0
          AND substring(b.value->>'host' FROM position('.' IN b.value->>'host'))
            = substring(a.value->>'host' FROM 2))
        OR (left(b.value->>'host', 2) = '*.' AND left(a.value->>'host', 2) <> '*.'
          AND position('.' IN a.value->>'host') > 0
          AND substring(a.value->>'host' FROM position('.' IN a.value->>'host'))
            = substring(b.value->>'host' FROM 2))
      )
      AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(a.value->'ports') ap(value)
        CROSS JOIN jsonb_array_elements(b.value->'ports') bp(value)
        WHERE (ap.value->>'from')::integer <= (bp.value->>'to')::integer
          AND (bp.value->>'from')::integer <= (ap.value->>'to')::integer
      )
      AND (
        NOT (a.value ? 'requestPolicy') OR NOT (b.value ? 'requestPolicy')
        OR occ.deployment_request_paths_overlap(a.value #>> '{requestPolicy,path}', b.value #>> '{requestPolicy,path}')
      )
  ) THEN RETURN false; END IF;
  RETURN true;
END;
$$;
--> statement-breakpoint
-- Validate the exact issued issue route against all frozen grants.
-- The issuing Driver checks the actual installation token and runtime before admission.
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
          WHERE (COALESCE(policy #>> '{driver,implementation}', '') NOT IN ('strands-box', 'openshell')
                 AND COALESCE(value #>> '{apiLimits,issues}', 'none') <> 'none')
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
              (occ.github_actions_request_kind(requested) = 'api'
               OR (value->>'access' = 'write'
              AND requested #>> '{requestPolicy,method}' = 'POST'
              AND ((
                requested #>> '{requestPolicy,path}' = '/repos/' || (value->>'repository') || '/pulls'
                AND COALESCE(value #>> '{apiLimits,pull_requests}', value #>> '{apiLimits,default}', 'write') = 'write'
                AND (requested->>'binary' = '/usr/local/bin/gh' OR requested->>'subject' = 'agent')
              ) OR (
                policy #>> '{driver,implementation}' IN ('strands-box', 'openshell')
                AND requested->>'subject' = 'agent'
                AND jsonb_array_length(spec #> '{repository_credentials,bindings}') = jsonb_array_length(repository_grants)
                AND (
                  SELECT count(DISTINCT id) = jsonb_array_length(repository_grants)
                    AND bool_or(requested #>> '{requestPolicy,path}' = '/repositories/' || id || '/issues')
                  FROM (
                    SELECT entry #>> '{grant,repositoryId}' AS id
                    FROM jsonb_array_elements(spec #> '{repository_credentials,bindings}') AS bound(entry)
                  ) AS ids
                  WHERE id COLLATE "C" ~ '^[1-9][0-9]{0,15}$'
                    AND (length(id) < 16 OR id COLLATE "C" <= '9007199254740991')
                )
                AND NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements(repository_grants) AS peer(grant_entry)
                  WHERE grant_entry->>'access' IS DISTINCT FROM 'write'
                     OR COALESCE(grant_entry #>> '{apiLimits,issues}', grant_entry #>> '{apiLimits,default}', 'write') <> 'write'
                )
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
  -- A mixed network list must not turn a separate model or public rule into
  -- an Agent-wide grant. Every such entry belongs to the repository binding.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(policy #> '{networkAccessPolicy,allowed}') r WHERE r ? 'binary') THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(policy #> '{networkAccessPolicy,allowed}') r
      WHERE r ? 'subject' AND occ.github_actions_request_kind(r) IS DISTINCT FROM 'storage' AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(policy->'bindings') b
        JOIN jsonb_array_elements(policy->'injectionPolicies') i ON i->>'bindingRef' = b->>'bindingRef'
        CROSS JOIN LATERAL jsonb_array_elements(i->'allowedRequests') req
        WHERE b #>> '{consumer,kind}' = 'repository' AND req - 'presentation' = r
      )
    ) THEN RETURN false; END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(policy->'bindings') b
      JOIN jsonb_array_elements(policy->'injectionPolicies') i ON i->>'bindingRef' = b->>'bindingRef'
      CROSS JOIN LATERAL jsonb_array_elements(i->'allowedRequests') req
      WHERE b #>> '{consumer,kind}' IS DISTINCT FROM 'repository' AND req ? 'subject'
    ) THEN RETURN false; END IF;
  END IF;
  RETURN occ.github_actions_bundle_is_valid(spec);
END;
$$;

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
  has_actions boolean := EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.admitted_spec #> '{credential_deployment,networkAccessPolicy,allowed}') = 'array'
      THEN NEW.admitted_spec #> '{credential_deployment,networkAccessPolicy,allowed}' ELSE '[]'::jsonb END) AS rules(r)
    WHERE occ.github_actions_request_kind(r) = 'api'
  );
  has_issue_creation boolean := EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.admitted_spec #> '{credential_deployment,injectionPolicies}') = 'array'
      THEN NEW.admitted_spec #> '{credential_deployment,injectionPolicies}' ELSE '[]'::jsonb END) AS injections(i)
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i->'allowedRequests') = 'array'
      THEN i->'allowedRequests' ELSE '[]'::jsonb END) AS requests(r)
    WHERE i->>'bindingRef'='repository' AND r->>'subject'='agent' AND r->>'host'='api.github.com'
      AND r #>> '{requestPolicy,type}'='http' AND r #>> '{requestPolicy,method}'='POST'
      AND r #>> '{requestPolicy,path}' COLLATE "C" ~ '^/repositories/[1-9][0-9]{0,15}/issues$'
  );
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
        AND owner_capability='token_service' AND type='github-app-installation' AND state='ready'
        AND github_app_client_id=desired_access->>'githubAppClientId'
        AND token_service_instance_id=NEW.admitted_spec#>>'{harness_auth,tokenServiceInstanceId}'
      FOR SHARE;
    IF source_scope IS NULL
      OR jsonb_array_length(NEW.admitted_spec#>'{repository_credentials,bindings}') <> jsonb_array_length(desired_access->'repositories') THEN
      RAISE EXCEPTION 'Revision repository Source must match the saved GitHub access' USING ERRCODE = '23514';
    END IF;
    -- The write permission applies to the token's entire verified repository set.
    -- Every frozen binding is joined to one unique Source repository below.
    IF has_issue_creation AND NOT has_actions AND (
      source_scope #> '{permissions,issues}' IS DISTINCT FROM '"write"'::jsonb
      OR jsonb_array_length(source_scope->'repositories') IS DISTINCT FROM jsonb_array_length(desired_access->'repositories')
    ) THEN
      RAISE EXCEPTION 'Issue creation requires Issues write on the exact repositories of the GitHub App Source' USING ERRCODE='23514';
    END IF;
    IF has_actions OR (source_scope->'permissions') ? 'actions' THEN
      IF NOT has_actions OR source_scope #> '{permissions,actions}' IS DISTINCT FROM '"read"'::jsonb
        OR jsonb_array_length(source_scope->'repositories') IS DISTINCT FROM 1
        OR jsonb_array_length(desired_access->'repositories') IS DISTINCT FROM 1
        OR NEW.admitted_spec #> '{repository_credentials,bindings,0,grant,repositoryId}'
          IS DISTINCT FROM source_scope #> '{repositories,0,repositoryId}'
        OR source_scope #> '{permissions,contents}' IS DISTINCT FROM desired_access #> '{repositories,0,access}'
        OR (source_scope->'permissions') - ARRAY['metadata','contents','actions','workflows','pull_requests','issues'] <> '{}'::jsonb
        OR EXISTS (SELECT 1 FROM jsonb_each(source_scope->'permissions') AS permissions(name, level)
          WHERE name IN ('workflows','pull_requests','issues') AND
            (level IS DISTINCT FROM '"write"'::jsonb OR desired_access #>> '{repositories,0,access}' IS DISTINCT FROM 'write'))
        OR ((source_scope->'permissions') ? 'issues') IS DISTINCT FROM EXISTS (
          SELECT 1 FROM jsonb_array_elements(NEW.admitted_spec #> '{credential_deployment,injectionPolicies}') AS injections(i)
          CROSS JOIN LATERAL jsonb_array_elements(i->'allowedRequests') AS requests(r)
          WHERE i->>'bindingRef'='repository' AND r->>'host'='api.github.com' AND r #>> '{requestPolicy,method}'='POST'
            AND r #>> '{requestPolicy,path}'='/repositories/' || (source_scope #>> '{repositories,0,repositoryId}') || '/issues')
        OR ((source_scope->'permissions') ? 'pull_requests') IS DISTINCT FROM EXISTS (
          SELECT 1 FROM jsonb_array_elements(NEW.admitted_spec #> '{credential_deployment,injectionPolicies}') AS injections(i)
          CROSS JOIN LATERAL jsonb_array_elements(i->'allowedRequests') AS requests(r)
          WHERE i->>'bindingRef'='repository' AND r->>'host'='api.github.com' AND r #>> '{requestPolicy,method}'='POST'
            AND r #>> '{requestPolicy,path}'='/repos/' || lower((source_scope #>> '{repositories,0,repository}') COLLATE "C") || '/pulls')
      THEN
        RAISE EXCEPTION 'Actions require the matching single-repository GitHub App Source and exact permissions' USING ERRCODE='23514';
      END IF;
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

  IF has_actions AND source_scope IS NULL THEN
    RAISE EXCEPTION 'Actions require saved GitHub App access' USING ERRCODE='23514';
  END IF;
  IF has_issue_creation AND source_scope IS NULL THEN
    RAISE EXCEPTION 'Issue creation requires saved GitHub App access' USING ERRCODE='23514';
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
