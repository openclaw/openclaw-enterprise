-- The installed Worker must finish retiring incompatible workloads before replacement.
LOCK TABLE occ.agents, occ.agent_revisions, occ.controller_work, occ.agent_provisioning_work,
  occ.sandbox_policies, occ.credential_withdrawals, occ.repository_session_attempts,
  occ.egress_installations IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- This statement also runs on its own during read-only preflight, before writers stop.
DO $$
DECLARE blockers jsonb;
BEGIN
  -- Stock IDs are reserved by composition. A packaged Sandbox can use the
  -- receiver ID, so also require the bundled provider launch and direct delivery.
  WITH affected AS (
    SELECT namespace_id, agent_id, id, revision_number FROM occ.agent_revisions
    -- Older bundled policies lack the protected address exclusions. OpenShell
    -- delivery can also predate the frozen Sandbox policy and Compute marker.
    -- Retire it with the original Worker before the exclusions change the
    -- Driver registration used to resume or withdraw delivery.
    WHERE admitted_spec #>> '{sandbox_policy,implementation}' IN ('openshell','strands-box')
       OR admitted_spec #>> '{credential_deployment,driver,implementation}' = 'openshell'
       OR admitted_spec @? '$.credential_deployment.networkAccessPolicy.allowed[*].subject'
       OR admitted_spec @? '$.credential_deployment.injectionPolicies[*].allowedRequests[*].subject'
       OR admitted_spec @? '$.sandbox_policy.deploymentGrants[*].subject'
       OR (NOT (admitted_spec ? 'sandbox_policy') AND admitted_spec ? 'sandbox_driver_id'
           AND admitted_spec #>> '{compute,implementation}' = 'occ/kubernetes'
           AND admitted_spec #>> '{compute,admission}' ~ 'openshell-(managed:v1|codex-launch:v[12]):')
       OR (NOT (admitted_spec ? 'sandbox_policy') AND COALESCE(
           admitted_spec->>'sandbox_driver_id' IN ('strands-box-sandbox-stock-model-credential-preview-v1',
                                                    'strands-box-sandbox-stock-model-source-v1')
           OR (admitted_spec->>'sandbox_driver_id' = 'strands-box-sandbox'
             AND admitted_spec #>> '{compute,implementation}' = 'occ/kubernetes'
             AND admitted_spec #>> '{compute,admission}' LIKE '%explicit-proxy-codex-launch:v1:%'
             AND admitted_spec #>> '{harness,id}' = 'codex'
             AND admitted_spec #>> '{harness,mode}' = 'dedicated'
             AND admitted_spec #>> '{harness_auth,startup,delivery}' = 'direct'), false))
       OR (admitted_spec ? 'sandbox_policy'
           AND NOT occ.sandbox_network_grants_are_valid(admitted_spec #> '{sandbox_policy,additions}'))
       OR (admitted_spec #> '{sandbox_policy,repositoryNetworkPolicy,grants}' IS NOT NULL
           AND admitted_spec @? '$.credential_deployment.networkAccessPolicy.allowed[*] ? (
             @.host == "api.github.com" && @.binary != "/**" && @.requestPolicy.method == "GET"
             && @.requestPolicy.path like_regex "^/repos/[^/]+/[^/]+$")')
  ), pending AS (
    SELECT r.namespace_id, r.agent_id, 'stop' AS action
    FROM affected r JOIN occ.agents a ON (a.namespace_id,a.id) = (r.namespace_id,r.agent_id)
    WHERE a.active_revision_id = r.id
      OR a.predecessor_replacement->>'predecessorRevisionId' = r.id
      OR a.predecessor_replacement->>'candidateRevisionId' = r.id
      -- A failed launch can retain a Pod and startup credential without an
      -- active pointer. A confirmed Stop or successor activation retires it.
      OR (a.desired_runtime_state = 'running' AND NOT EXISTS (
        SELECT FROM occ.agent_revisions successor JOIN occ.controller_work w
          ON (w.namespace_id,w.agent_id,w.revision_id) = (successor.namespace_id,successor.agent_id,successor.id)
        WHERE (successor.namespace_id,successor.agent_id) = (r.namespace_id,r.agent_id)
          AND successor.revision_number > r.revision_number
          AND w.idempotency_key = 'agent_revision:' || successor.id || ':reconcile'
          AND w.state = 'succeeded' AND w.reason_code IN ('REVISION_ACTIVATED','REVISION_ALREADY_ACTIVE')
      ))
      OR (SELECT w.state = 'failed_permanent' FROM occ.controller_work w
          WHERE (w.namespace_id,w.agent_id) = (r.namespace_id,r.agent_id) AND w.agent_target = 'stopped'
          ORDER BY w.created_at DESC,w.idempotency_key DESC LIMIT 1)
    UNION
    SELECT r.namespace_id, r.agent_id, 'work'
    FROM affected r JOIN occ.controller_work w USING (namespace_id,agent_id)
    WHERE w.state IN ('queued','claimed')
      AND (w.revision_id = r.id OR w.agent_target IN ('stopped','deleted','sandbox_policy'))
    UNION
    SELECT r.namespace_id, r.agent_id, 'work'
    FROM affected r JOIN occ.agent_provisioning_work p USING (namespace_id,agent_id)
    WHERE p.revision_id = r.id AND p.status IN ('queued','running')
    UNION
    SELECT r.namespace_id, r.agent_id, 'work'
    FROM affected r JOIN occ.sandbox_policies p USING (namespace_id,agent_id)
    WHERE p.document #>> '{application,revisionId}' = r.id
      AND p.document #>> '{application,state}' = 'pending'
    UNION
    SELECT r.namespace_id, r.agent_id, 'withdrawal'
    FROM affected r JOIN occ.credential_withdrawals w USING (namespace_id,agent_id)
    WHERE w.revision_id = r.id AND w.state = 'pending'
    UNION
    SELECT r.namespace_id, r.agent_id, 'delivery'
    FROM affected r JOIN occ.egress_installations i USING (namespace_id,agent_id)
    WHERE i.revision_id = r.id AND NOT i.retired
    UNION
    SELECT r.namespace_id, r.agent_id, 'work'
    FROM affected r JOIN occ.repository_session_attempts s USING (namespace_id,agent_id)
    WHERE s.revision_id = r.id AND s.phase <> 'disposed'
  )
  SELECT jsonb_agg(jsonb_build_array(namespace_id,agent_id,action) ORDER BY namespace_id,agent_id,action)
  INTO blockers FROM pending;

  IF blockers IS NOT NULL THEN
    RAISE EXCEPTION 'Settle incompatible sandbox network policy work with the original Worker'
      USING ERRCODE = '55000', DETAIL = blockers::text;
  END IF;
END $$;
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
      OR NOT (item ?& ARRAY['binary', 'host', 'ports'])
      OR item - 'binary' - 'host' - 'ports' - 'requestPolicy' <> '{}'::jsonb
      OR jsonb_typeof(item->'binary') IS DISTINCT FROM 'string'
      OR char_length(item->>'binary') NOT BETWEEN 2 AND 512
      OR (item->>'binary') !~ '^/[^[:space:][:cntrl:]]+$'
      OR (item->>'binary') ~ '//|/\.{1,2}(/|$)|/$'
      OR jsonb_typeof(item->'host') IS DISTINCT FROM 'string'
      OR char_length(item->>'host') NOT BETWEEN 1 AND 253
      OR (item->>'host') !~ '^[a-z0-9*]([a-z0-9*-]{0,61}[a-z0-9*])?(\.[a-z0-9*]([a-z0-9*-]{0,61}[a-z0-9*])?)*$'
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
  -- Different selector kinds cannot overlap on traffic the enforcing Driver may not separate.
  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(matches) WITH ORDINALITY AS a(value, ordinal)
    JOIN jsonb_array_elements(matches) WITH ORDINALITY AS b(value, ordinal)
      ON a.ordinal < b.ordinal
    WHERE (a.value->'binary' = b.value->'binary' OR a.value->>'binary' = '/**' OR b.value->>'binary' = '/**')
      AND (a.value #>> '{requestPolicy,type}') IS DISTINCT FROM (b.value #>> '{requestPolicy,type}')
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
        OR a.value #>> '{requestPolicy,path}' = b.value #>> '{requestPolicy,path}'
        OR (right(a.value #>> '{requestPolicy,path}', 3) = '/**'
          AND (b.value #>> '{requestPolicy,path}' = left(a.value #>> '{requestPolicy,path}', -3)
            OR starts_with(b.value #>> '{requestPolicy,path}', left(a.value #>> '{requestPolicy,path}', -3) || '/')))
        OR (right(b.value #>> '{requestPolicy,path}', 3) = '/**'
          AND (a.value #>> '{requestPolicy,path}' = left(b.value #>> '{requestPolicy,path}', -3)
            OR starts_with(a.value #>> '{requestPolicy,path}', left(b.value #>> '{requestPolicy,path}', -3) || '/')))
      )
  ) THEN RETURN false; END IF;
  RETURN true;
END;
$$;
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
      OR rule->>'host' !~ '^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'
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
    WHERE (a.binary = b.binary OR a.binary = '/**' OR b.binary = '/**')
      AND (a.host = b.host
        OR a.host = regexp_replace(b.host, '^[^.]+[.]', '*.')
        OR b.host = regexp_replace(a.host, '^[^.]+[.]', '*.'))
      AND (a.operation = b.operation OR a.operation IS NULL OR b.operation IS NULL
        OR (a.operation->>'type' = 'http' AND a.operation->>'method' = b.operation->>'method'
          AND ((right(a.path, 3) = '/**' AND (b.path = left(a.path, -3) OR starts_with(b.path, left(a.path, -2))))
            OR (right(b.path, 3) = '/**' AND (a.path = left(b.path, -3) OR starts_with(a.path, left(b.path, -2)))))))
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
-- A wildcard ceiling can cover some ports of an exact addition. Preserve
-- the original grant verbatim and freeze only its public-address restrictions.
CREATE FUNCTION occ.sandbox_public_only_additions_are_valid(snapshot jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  restrictions jsonb := snapshot->'publicOnlyAdditions';
  restriction jsonb;
  addition jsonb;
  ports int4multirange;
  span jsonb;
  last_port integer;
  first_port integer;
  total_ranges integer := 0;
BEGIN
  IF restrictions IS NULL THEN RETURN true; END IF;
  IF jsonb_typeof(restrictions) IS DISTINCT FROM 'array'
    OR jsonb_typeof(snapshot->'additions') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(restrictions) NOT BETWEEN 1 AND jsonb_array_length(snapshot->'additions')
    OR (SELECT count(DISTINCT item->>'id') FROM jsonb_array_elements(restrictions) item)
       <> jsonb_array_length(restrictions) THEN RETURN false; END IF;

  FOR restriction,addition IN
    SELECT r.value,a.value FROM jsonb_array_elements(restrictions) r
    LEFT JOIN jsonb_array_elements(snapshot->'additions') a ON a.value->'id' = r.value->'id'
  LOOP
    IF addition IS NULL OR addition->>'host' ~ '\*|(^|\.)[0-9]+$'
      OR jsonb_typeof(restriction) IS DISTINCT FROM 'object'
      OR restriction - 'id' - 'ports' <> '{}'::jsonb
      OR jsonb_typeof(restriction->'ports') IS DISTINCT FROM 'array'
      OR restriction->'ports' = '[]'::jsonb THEN RETURN false; END IF;
    -- Bound the whole snapshot to the editable budget of 16,384 grants × 16 ranges.
    total_ranges := total_ranges + jsonb_array_length(restriction->'ports');
    IF total_ranges > 262144 THEN RETURN false; END IF;

    SELECT range_agg(int4range((value->>'from')::int,(value->>'to')::int,'[]'))
      INTO ports FROM jsonb_array_elements(addition->'ports');
    -- Subtracting exact authorities can split an input range many times.
    -- Require sorted, merged subranges within the addition's port union.
    last_port := -1;
    FOR span IN SELECT value FROM jsonb_array_elements(restriction->'ports') LOOP
      IF jsonb_typeof(span) IS DISTINCT FROM 'object'
        OR span - 'from' - 'to' <> '{}'::jsonb
        OR jsonb_typeof(span->'from') IS DISTINCT FROM 'number'
        OR jsonb_typeof(span->'to') IS DISTINCT FROM 'number'
        OR (span->>'from') !~ '^[1-9][0-9]{0,4}$'
        OR (span->>'to') !~ '^[1-9][0-9]{0,4}$' THEN RETURN false; END IF;
      first_port := (span->>'from')::int;
      IF first_port <= last_port + 1 THEN RETURN false; END IF;
      last_port := (span->>'to')::int;
      IF first_port > last_port OR last_port > 65535
        OR NOT COALESCE(ports @> int4range(first_port,last_port,'[]'),false) THEN RETURN false; END IF;
    END LOOP;
  END LOOP;
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.sandbox_public_only_additions_are_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION occ.sandbox_public_only_additions_are_valid(jsonb) TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.sandbox_policy_is_valid(document jsonb, id text, namespace_id text, agent_id text, version integer) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT COALESCE(
  jsonb_typeof(document) = 'object' AND document ?& ARRAY['id','namespaceId','agentId','version','additions']
  AND document - 'id' - 'namespaceId' - 'agentId' - 'version' - 'additions' - 'application' - 'applied' = '{}'::jsonb
  AND document->>'id' = id AND id = 'sbp_' || substring(agent_id FROM 5)
  AND document->>'namespaceId' = namespace_id AND document->>'agentId' = agent_id
  AND document->'version' = to_jsonb(version) AND version > 0
  AND occ.sandbox_network_grants_are_valid(document->'additions')
  AND (NOT (document ? 'application') OR (
    jsonb_typeof(document->'application') = 'object'
    AND document->'application' ?& ARRAY['id','revisionId','policyVersion','snapshot','state','requestedBy','requestedAt']
    AND (document->'application') - 'id' - 'revisionId' - 'policyVersion' - 'snapshot' - 'state' - 'requestedBy' - 'requestedAt' - 'expectedProviderVersion' - 'providerVersion' - 'reason' = '{}'::jsonb
    AND document#>>'{application,id}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND document#>>'{application,revisionId}' ~ '^rev_[0-9a-f-]{36}$'
    AND jsonb_typeof(document#>'{application,requestedBy}') = 'string'
    AND char_length(document#>>'{application,requestedBy}') > 0
    AND jsonb_typeof(document#>'{application,requestedAt}') = 'string'
    AND document#>>'{application,requestedAt}' ~ '^\d{4}-\d{2}-\d{2}T'
    AND document#>>'{application,state}' IN ('pending','applied','failed')
    AND document#>'{application,policyVersion}' = to_jsonb(version)
    AND jsonb_typeof(document#>'{application,snapshot}') = 'object'
    AND document#>'{application,snapshot,additions}' = document->'additions'
    AND document#>'{application,snapshot,version}' = to_jsonb(version)
    AND document#>'{application,snapshot}' ?& ARRAY['driverId','implementation','version','defaults','additions']
    AND (document#>'{application,snapshot}') - 'driverId' - 'implementation' - 'version' - 'defaults' - 'additions' - 'publicOnlyAdditions' = '{}'::jsonb
    AND occ.sandbox_public_only_additions_are_valid(document#>'{application,snapshot}')
    AND jsonb_typeof(document#>'{application,snapshot,defaults}') = 'object'
    AND jsonb_typeof(document#>'{application,snapshot,driverId}') = 'string'
    AND jsonb_typeof(document#>'{application,snapshot,implementation}') = 'string'
    AND (NOT (document->'application' ? 'expectedProviderVersion') OR (jsonb_typeof(document#>'{application,expectedProviderVersion}') = 'string' AND char_length(document#>>'{application,expectedProviderVersion}') BETWEEN 1 AND 256))
    AND (document#>>'{application,state}' <> 'applied' OR (jsonb_typeof(document#>'{application,providerVersion}') = 'string' AND char_length(document#>>'{application,providerVersion}') > 0))
  ))
  AND (NOT (document ? 'applied') OR (
    jsonb_typeof(document->'applied') = 'object'
    AND document->'applied' ?& ARRAY['revisionId','policyVersion','providerVersion','appliedAt']
    AND (document->'applied') - 'revisionId' - 'policyVersion' - 'providerVersion' - 'appliedAt' = '{}'::jsonb
    AND document#>>'{applied,revisionId}' ~ '^rev_[0-9a-f-]{36}$'
    AND jsonb_typeof(document#>'{applied,policyVersion}') = 'number'
    AND (document#>>'{applied,policyVersion}')::numeric BETWEEN 1 AND version
    AND mod((document#>>'{applied,policyVersion}')::numeric,1) = 0
    AND jsonb_typeof(document#>'{applied,providerVersion}') = 'string'
    AND char_length(document#>>'{applied,providerVersion}') > 0
    AND jsonb_typeof(document#>'{applied,appliedAt}') = 'string'
  )), false) $$;
--> statement-breakpoint
-- Exclude superseded selectors from execution and predecessor cleanup. In
-- particular, an earlier executable-specific metadata request must never
-- acquire whole-Agent access during recovery.
CREATE FUNCTION occ.sandbox_revision_network_is_current(admitted_spec jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  policy jsonb := admitted_spec->'sandbox_policy';
  implementation text := policy->>'implementation';
  rule_name text;
  rule jsonb;
  executable jsonb;
BEGIN
  IF admitted_spec @? '$.credential_deployment.networkAccessPolicy.allowed[*].subject'
       OR admitted_spec @? '$.credential_deployment.injectionPolicies[*].allowedRequests[*].subject'
       OR admitted_spec @? '$.sandbox_policy.deploymentGrants[*].subject'
       OR (NOT (admitted_spec ? 'sandbox_policy') AND admitted_spec ? 'sandbox_driver_id'
           AND admitted_spec #>> '{compute,implementation}' = 'occ/kubernetes'
           AND admitted_spec #>> '{compute,admission}' ~ 'openshell-(managed:v1|codex-launch:v[12]):')
       OR (NOT (admitted_spec ? 'sandbox_policy') AND COALESCE(
           admitted_spec->>'sandbox_driver_id' IN ('strands-box-sandbox-stock-model-credential-preview-v1',
                                                    'strands-box-sandbox-stock-model-source-v1')
           OR (admitted_spec->>'sandbox_driver_id' = 'strands-box-sandbox'
             AND admitted_spec #>> '{compute,implementation}' = 'occ/kubernetes'
             AND admitted_spec #>> '{compute,admission}' LIKE '%explicit-proxy-codex-launch:v1:%'
             AND admitted_spec #>> '{harness,id}' = 'codex'
             AND admitted_spec #>> '{harness,mode}' = 'dedicated'
             AND admitted_spec #>> '{harness_auth,startup,delivery}' = 'direct'), false))
       OR (admitted_spec ? 'sandbox_policy'
           AND NOT occ.sandbox_network_grants_are_valid(admitted_spec #> '{sandbox_policy,additions}'))
       OR (admitted_spec #> '{sandbox_policy,repositoryNetworkPolicy,grants}' IS NOT NULL
           AND admitted_spec @? '$.credential_deployment.networkAccessPolicy.allowed[*] ? (
             @.host == "api.github.com" && @.binary != "/**" && @.requestPolicy.method == "GET"
             && @.requestPolicy.path like_regex "^/repos/[^/]+/[^/]+$")') THEN
    RETURN false;
  END IF;

  -- Only the bundled Sandbox Drivers share the named defaults format. Leave
  -- a packaged Driver's opaque snapshot to its own admission and recovery.
  IF policy IS NOT NULL AND (NOT occ.sandbox_public_only_additions_are_valid(policy)
    OR jsonb_typeof(policy->'defaults') IS DISTINCT FROM 'object'
    OR jsonb_typeof(policy->'implementation') IS DISTINCT FROM 'string'
    OR btrim(implementation) = '') THEN RETURN false; END IF;
  IF implementation IN ('openshell','strands-box') THEN
    IF implementation = 'strands-box' AND (
      policy @? '$.additions[*] ? (@.binary != "/**")' OR
      policy @? '$.deploymentGrants[*] ? (@.binary != "/**")'
    ) THEN RETURN false; END IF;
    FOR rule_name,rule IN SELECT key,value FROM jsonb_each(policy->'defaults') LOOP
      IF jsonb_typeof(rule) IS DISTINCT FROM 'object'
        OR rule->'name' IS DISTINCT FROM to_jsonb(rule_name)
        OR jsonb_typeof(rule->'endpoints') IS DISTINCT FROM 'array'
        OR rule ?| ARRAY['binary','subject']
        OR jsonb_typeof(rule->'binaries') IS DISTINCT FROM 'array'
        OR rule->'binaries' = '[]'::jsonb
        OR rule @? '$.endpoints[*] ? (@.type() != "object" || exists(@.subject) ||
                                      exists(@.binary) || exists(@.binaries))'
      THEN RETURN false; END IF;
      FOR executable IN SELECT value FROM jsonb_array_elements(rule->'binaries') LOOP
        IF jsonb_typeof(executable) IS DISTINCT FROM 'object'
          OR executable - 'path' <> '{}'::jsonb
          OR jsonb_typeof(executable->'path') IS DISTINCT FROM 'string'
          OR char_length(executable->>'path') NOT BETWEEN 2 AND 512
          OR executable->>'path' !~ '^/[^[:space:][:cntrl:]]+$'
          OR executable->>'path' ~ '//|/\.{1,2}(/|$)|/$'
          OR (implementation = 'strands-box' AND executable->>'path' <> '/**')
        THEN RETURN false; END IF;
      END LOOP;
    END LOOP;
  END IF;
  RETURN true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.sandbox_revision_network_is_current(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION occ.sandbox_revision_network_is_current(jsonb) TO occ_app;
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
    OR spec #> '{execution_admission,version}' IS DISTINCT FROM '8'::jsonb
    OR spec #> '{execution_admission,mode}' IS DISTINCT FROM '"standalone"'::jsonb THEN RETURN false; END IF;
  FOR grant_entry IN SELECT value FROM jsonb_array_elements(grants) LOOP
    IF jsonb_typeof(grant_entry) IS DISTINCT FROM 'object'
      OR NOT (grant_entry ?& ARRAY['id','binary','host','ports','bindingRef','requestPolicy'])
      OR grant_entry - 'id' - 'binary' - 'host' - 'ports' - 'bindingRef' - 'requestPolicy' <> '{}'::jsonb
      OR NOT occ.sandbox_network_grants_are_valid(jsonb_build_array(grant_entry - 'bindingRef' - 'requestPolicy'))
      OR grant_entry->>'host' ~ '(^|\.)[0-9]+$'
      OR jsonb_typeof(grant_entry->'bindingRef') IS DISTINCT FROM 'string'
      OR grant_entry->>'bindingRef' !~ '^[a-z][a-z0-9_:-]{0,127}$'
      OR grant_entry #>> '{requestPolicy,type}' IS DISTINCT FROM 'http' THEN RETURN false; END IF;
    -- A public route cannot overlap a credentialed host/port/path, regardless of method or executable.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(spec #> '{credential_deployment,injectionPolicies}') injection
      CROSS JOIN LATERAL jsonb_array_elements(injection->'allowedRequests') credential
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
-- Keep the execution decision validated across all history. Apply the new
-- network and credential checks to all new writes without converting old
-- revisions. A logical restore installs NOT VALID checks after loading data.
ALTER TABLE occ.agent_revisions
  DROP CONSTRAINT agent_revisions_execution_admission,
  DROP CONSTRAINT agent_revisions_deployment_network_grants_valid,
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
          AND jsonb_typeof(admitted_spec->'credential_deployment') = 'object')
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
  ),
  ADD CONSTRAINT agent_revisions_standalone_credential_deployment CHECK (
    NOT (admitted_spec ? 'credential_deployment') OR
    occ.standalone_credential_deployment_is_valid(admitted_spec, namespace_id)
  ) NOT VALID,
  ADD CONSTRAINT agent_revisions_deployment_network_grants_valid CHECK (
    occ.sandbox_deployment_network_grants_are_valid(admitted_spec)
  ) NOT VALID,
  ADD CONSTRAINT agent_revisions_network_selectors CHECK (
    occ.sandbox_revision_network_is_current(admitted_spec)
  ) NOT VALID;
