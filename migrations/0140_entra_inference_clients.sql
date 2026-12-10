ALTER TABLE occ.oauth_clients
  DROP CONSTRAINT oauth_clients_kind_shape,
  ADD CONSTRAINT oauth_clients_kind_shape CHECK (
    CASE WHEN kind='oauth2' THEN issuer IS NOT NULL AND client_id IS NOT NULL
      AND token_endpoint_auth_method IN ('none','client_secret_basic','client_secret_post') AND app_id IS NULL
      AND ((token_endpoint_auth_method='none')=(token_service_instance_id IS NULL))
    WHEN kind='entra-inference' THEN
      namespace_id IS NOT NULL AND token_service_instance_id IS NOT NULL
      AND registration_ref IS NOT NULL AND app_id IS NULL
      AND token_endpoint_auth_method='client_secret_post'
      AND issuer ~ '^https://login[.]microsoftonline[.]com/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/v2[.]0$'
      AND client_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND allowed_token_urls=ARRAY[replace(issuer,'/v2.0','/oauth2/v2.0/token')]
    WHEN kind='github-app' THEN issuer IS NULL AND client_id IS NULL AND token_endpoint_auth_method IS NULL
      AND CASE WHEN app_id ~ '^[1-9][0-9]{0,15}$' THEN app_id::numeric<=9007199254740991 ELSE false END
      AND token_service_instance_id IS NOT NULL
    ELSE false END IS TRUE
  );
--> statement-breakpoint
-- Reservations and pending cleanup keep the identity until the Client is removed.
DROP INDEX occ.oauth_clients_pair_unique;
CREATE UNIQUE INDEX oauth_clients_pair_unique ON occ.oauth_clients
  ((coalesce(namespace_id,'')),issuer,client_id) WHERE kind IN ('oauth2','entra-inference');
--> statement-breakpoint
CREATE UNIQUE INDEX oauth_clients_entra_principal_unique ON occ.oauth_clients
  (issuer,client_id) WHERE kind='entra-inference';
