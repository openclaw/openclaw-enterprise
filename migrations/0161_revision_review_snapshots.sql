-- Older revisions have no review snapshot. Never reconstruct one from the
-- current draft or live Source names.
ALTER TABLE occ.agent_revisions
  ADD COLUMN authored_configuration jsonb,
  ADD COLUMN source_names jsonb,
  ADD CONSTRAINT agent_revisions_review_snapshot CHECK (
    (authored_configuration IS NULL AND source_names IS NULL) OR (
      NOT (admitted_spec ? 'retired')
      AND authored_configuration->'configurationId' = admitted_spec->'configuration_id'
      AND authored_configuration->'configurationGeneration' = admitted_spec->'configuration_generation'
      AND authored_configuration->'executionMode' = admitted_spec #> '{harness,mode}'
      AND authored_configuration->'gatewayManagedMode' = to_jsonb(gateway_managed_mode)
      AND jsonb_typeof(authored_configuration->'values') = 'object'
      AND jsonb_typeof(source_names) = 'object'
      AND NOT jsonb_path_exists(source_names, '$.* ? (@.type() != "string")')
    ) IS TRUE
  );
