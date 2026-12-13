-- Integration-owned grants are immutable revision data, not Agent-editable additions.
CREATE FUNCTION occ.sandbox_deployment_network_grants_are_valid(spec jsonb) RETURNS boolean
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
      OR grant_entry->>'host' LIKE '%*%'
      OR grant_entry->>'host' ~ '(^|\.)[0-9]+$'
      OR jsonb_typeof(grant_entry->'bindingRef') IS DISTINCT FROM 'string'
      OR grant_entry->>'bindingRef' !~ '^[a-z][a-z0-9_:-]{0,127}$'
      OR grant_entry #>> '{requestPolicy,type}' IS DISTINCT FROM 'http'
      OR (grant_entry ? 'subject' AND (grant_entry->>'subject' IS DISTINCT FROM 'agent' OR grant_entry->>'binary' IS DISTINCT FROM '/**')) THEN RETURN false; END IF;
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
REVOKE ALL ON FUNCTION occ.sandbox_deployment_network_grants_are_valid(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION occ.sandbox_deployment_network_grants_are_valid(jsonb) TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions ADD CONSTRAINT agent_revisions_deployment_network_grants_valid
CHECK (occ.sandbox_deployment_network_grants_are_valid(admitted_spec));
