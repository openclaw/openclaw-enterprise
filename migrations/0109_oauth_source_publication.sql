-- OAuth stores consent before configuring the Gateway. Only publish the Source
-- when its owner and audit record commit. Other TokenService Sources still
-- start ready, and the existing state triggers forbid reopening registration.
ALTER TABLE occ.credential_sources
  DROP CONSTRAINT credential_sources_owner_capability_valid,
  ADD CONSTRAINT credential_sources_owner_capability_valid CHECK (
    CASE WHEN owner_capability='token_service' THEN
      driver_id IS NULL AND egress IS NULL AND token_service_instance_id IS NOT NULL
      AND type IN ('static','oauth2-refresh-token','github-app-installation')
      AND (type='oauth2-refresh-token' OR state IN ('ready','deleting'))
    ELSE
      driver_id IS NOT NULL AND token_service_instance_id IS NULL AND connection_template_id IS NULL
      AND owner_capability='credential_proxy' AND egress IS NOT NULL
    END IS TRUE
  );
