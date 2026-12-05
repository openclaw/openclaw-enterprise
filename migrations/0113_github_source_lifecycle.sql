-- A GitHub Client authorizes exact installation token URLs just as an OAuth
-- Client authorizes its exchange endpoints. Existing grants remain empty.
ALTER TABLE occ.oauth_clients
  DROP CONSTRAINT oauth_clients_allowed_token_urls_shape,
  ADD CONSTRAINT oauth_clients_allowed_token_urls_shape CHECK (
    cardinality(allowed_token_urls)=0 OR
    (array_ndims(allowed_token_urls)=1 AND array_position(allowed_token_urls,NULL) IS NULL)
  );
--> statement-breakpoint
-- Keep the Provider identity durable before the Gateway can mint independently.
-- Only deployment-created Sources have a scheduled check after publication.
ALTER TABLE occ.credential_sources
  ADD COLUMN git_cleanup_after timestamptz,
  ADD CONSTRAINT credential_sources_git_cleanup_valid CHECK (
    git_cleanup_after IS NULL OR (owner_capability='token_service' AND type='github-app-installation')
  ),
  DROP CONSTRAINT credential_sources_owner_capability_valid,
  ADD CONSTRAINT credential_sources_owner_capability_valid CHECK (
    CASE WHEN owner_capability='token_service' THEN
      driver_id IS NULL AND egress IS NULL AND token_service_instance_id IS NOT NULL
      AND type IN ('static','oauth2-refresh-token','github-app-installation')
      AND (type<>'static' OR state IN ('ready','deleting'))
    ELSE
      driver_id IS NOT NULL AND token_service_instance_id IS NULL AND connection_template_id IS NULL
      AND owner_capability='credential_proxy' AND egress IS NOT NULL
    END IS TRUE
  );
--> statement-breakpoint
GRANT UPDATE (git_cleanup_after) ON occ.credential_sources TO occ_app;
--> statement-breakpoint
CREATE INDEX credential_sources_git_cleanup_idx ON occ.credential_sources (token_service_instance_id, git_cleanup_after)
  WHERE type='github-app-installation' AND (git_cleanup_after IS NOT NULL OR state='registering');
