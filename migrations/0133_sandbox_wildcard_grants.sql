-- Keep published exact grants intact. Drivers qualify native syntax on admission and recovery.
LOCK TABLE occ.agent_revisions, occ.sandbox_policies IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.sandbox_network_grants_are_valid(grants jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE grant_entry jsonb; range_entry jsonb;
BEGIN
  IF jsonb_typeof(grants) IS DISTINCT FROM 'array' OR jsonb_array_length(grants) > 16384 THEN RETURN false; END IF;
  IF (SELECT count(DISTINCT entry->>'id') FROM jsonb_array_elements(grants) entry) <> jsonb_array_length(grants) THEN RETURN false; END IF;
  FOR grant_entry IN SELECT * FROM jsonb_array_elements(grants) LOOP
    IF NOT (grant_entry ?& ARRAY['id','binary','host','ports'])
      OR grant_entry - 'id' - 'binary' - 'host' - 'ports' <> '{}'::jsonb
      OR jsonb_typeof(grant_entry->'id') <> 'string' OR grant_entry->>'id' !~ '^[a-z][a-z0-9-]{0,47}$'
      OR jsonb_typeof(grant_entry->'binary') <> 'string' OR char_length(grant_entry->>'binary') NOT BETWEEN 2 AND 512
      OR grant_entry->>'binary' !~ '^/[^[:space:][:cntrl:]]+$'
      OR grant_entry->>'binary' ~ '//|/\.{1,2}(/|$)|/$'
      OR jsonb_typeof(grant_entry->'host') <> 'string' OR char_length(grant_entry->>'host') > 253
      OR grant_entry->>'host' !~ '^[a-z0-9*]([a-z0-9*-]{0,61}[a-z0-9*])?(\.[a-z0-9*]([a-z0-9*-]{0,61}[a-z0-9*])?)*$'
      OR jsonb_typeof(grant_entry->'ports') <> 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(grant_entry->'ports') NOT BETWEEN 1 AND 16 THEN RETURN false; END IF;
    FOR range_entry IN SELECT * FROM jsonb_array_elements(grant_entry->'ports') LOOP
      IF NOT (range_entry ?& ARRAY['from','to']) OR range_entry - 'from' - 'to' <> '{}'::jsonb
        OR jsonb_typeof(range_entry->'from') <> 'number' OR jsonb_typeof(range_entry->'to') <> 'number'
        OR (range_entry->>'from')::numeric NOT BETWEEN 1 AND 65535 OR (range_entry->>'to')::numeric NOT BETWEEN 1 AND 65535
        OR mod((range_entry->>'from')::numeric,1) <> 0 OR mod((range_entry->>'to')::numeric,1) <> 0
        OR (range_entry->>'from')::numeric > (range_entry->>'to')::numeric THEN RETURN false; END IF;
    END LOOP;
  END LOOP;
  RETURN true;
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
      OR NOT (item ?& ARRAY['host', 'ports'])
      OR item - 'binary' - 'subject' - 'host' - 'ports' - 'requestPolicy' <> '{}'::jsonb
      OR (item ? 'subject') IS DISTINCT FROM ((matches->0) ? 'subject')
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
    WHERE (a.value->'binary' = b.value->'binary' OR a.value->'subject' = b.value->'subject')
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
    WHERE a.binary IS NOT DISTINCT FROM b.binary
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
CREATE FUNCTION occ.sandbox_hosts_may_overlap(left_host text, right_host text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE
  a text[] := string_to_array(left_host, '.');
  b text[] := string_to_array(right_host, '.');
  i integer;
  ap text; bp text; az text; bz text;
BEGIN
  -- Unknown native syntax cannot establish disjointness.
  IF left_host ~ '[^a-z0-9*.-]' OR right_host ~ '[^a-z0-9*.-]'
    OR left_host LIKE '%**%' OR right_host LIKE '%**%' THEN RETURN true; END IF;
  IF cardinality(a) <> cardinality(b) THEN RETURN false; END IF;
  FOR i IN 1..cardinality(a) LOOP
    IF length(a[i]) - length(replace(a[i], '*', '')) > 1
      OR length(b[i]) - length(replace(b[i], '*', '')) > 1 THEN RETURN true; END IF;
    IF position('*' IN a[i]) = 0 OR position('*' IN b[i]) = 0 THEN
      IF NOT (a[i] ~ ('^' || replace(b[i], '*', '[a-z0-9-]*') || '$')
        OR b[i] ~ ('^' || replace(a[i], '*', '[a-z0-9-]*') || '$')) THEN RETURN false; END IF;
    ELSE
      ap := split_part(a[i], '*', 1); az := split_part(a[i], '*', 2);
      bp := split_part(b[i], '*', 1); bz := split_part(b[i], '*', 2);
      IF NOT ((starts_with(ap,bp) OR starts_with(bp,ap))
        AND (right(az,length(bz)) = bz OR right(bz,length(az)) = az)) THEN RETURN false; END IF;
    END IF;
  END LOOP;
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.sandbox_hosts_may_overlap(text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.sandbox_hosts_may_overlap(text,text) TO occ_app;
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
      OR grant_entry - 'id' - 'binary' - 'host' - 'ports' - 'bindingRef' - 'requestPolicy' - 'subject' <> '{}'::jsonb
      OR NOT occ.sandbox_network_grants_are_valid(jsonb_build_array(grant_entry - 'bindingRef' - 'requestPolicy' - 'subject'))
      OR grant_entry->>'host' ~ '(^|\.)[0-9]+$'
      OR jsonb_typeof(grant_entry->'bindingRef') IS DISTINCT FROM 'string'
      OR grant_entry->>'bindingRef' !~ '^[a-z][a-z0-9_:-]{0,127}$'
      OR grant_entry #>> '{requestPolicy,type}' IS DISTINCT FROM 'http'
      OR (grant_entry ? 'subject' AND (grant_entry->>'subject' IS DISTINCT FROM 'agent' OR grant_entry->>'binary' IS DISTINCT FROM '/**')) THEN RETURN false; END IF;
    -- A public route cannot overlap a credentialed host/port/path, regardless of method or subject.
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
