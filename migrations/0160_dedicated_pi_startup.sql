-- Dedicated Pi uses the same direct static Source startup shape as dedicated Codex.
ALTER TABLE occ.agent_revisions
  DROP CONSTRAINT agent_revisions_credential_deployment,
  ADD CONSTRAINT agent_revisions_credential_deployment CHECK (
    CASE
    WHEN admitted_spec ? 'retired' THEN true
    WHEN admitted_spec ? 'credential_deployment' THEN
      NOT ((admitted_spec->'harness_auth') ? 'startup')
      AND occ.credential_deployment_is_valid(admitted_spec, namespace_id)
    WHEN admitted_spec #>> '{harness_auth,method}' = 'credential_source' THEN
      occ.harness_auth_is_valid(admitted_spec->'harness_auth', namespace_id, true)
      AND jsonb_array_length(admitted_spec->'credential_sources') = 1
      AND admitted_spec #>> '{credential_sources,0,sourceId}' = admitted_spec #>> '{harness_auth,sourceId}'
      AND admitted_spec #>> '{credential_sources,0,sourceType}' = 'static'
      AND NOT ((admitted_spec #> '{credential_sources,0}') ? 'connectionTemplate')
      AND ((admitted_spec #>> '{harness,id}' = 'openclaw'
          AND admitted_spec #>> '{harness,mode}' = 'embedded'
          AND NOT ((admitted_spec->'harness_auth') ? 'startup'))
        OR (admitted_spec #>> '{harness,id}' = 'codex'
          AND admitted_spec #>> '{harness,mode}' = 'dedicated'
          AND (admitted_spec->'harness_auth') ? 'startup')
        OR (admitted_spec #>> '{harness,id}' = 'pi'
          AND admitted_spec #>> '{harness,mode}' = 'dedicated'
          AND (admitted_spec->'harness_auth') ? 'startup'))
    ELSE NOT (admitted_spec ? 'credential_sources')
  END IS TRUE
  ) NOT VALID;
