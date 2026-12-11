ALTER TABLE occ.oauth_clients
  ADD COLUMN issuer_profile text,
  ADD CONSTRAINT oauth_clients_issuer_profile CHECK (
    CASE WHEN kind='oauth2-client-credentials'
      THEN issuer_profile ~ '^[a-z][a-z0-9-]{0,62}$'
      ELSE issuer_profile IS NULL END IS TRUE
  ),
  DROP CONSTRAINT oauth_clients_kind_shape,
  ADD CONSTRAINT oauth_clients_kind_shape CHECK (
    CASE WHEN kind='oauth2' THEN issuer IS NOT NULL AND client_id IS NOT NULL
      AND token_endpoint_auth_method IN ('none','client_secret_basic','client_secret_post') AND app_id IS NULL
      AND ((token_endpoint_auth_method='none')=(token_service_instance_id IS NULL))
    WHEN kind='oauth2-client-credentials' THEN
      namespace_id IS NOT NULL AND token_service_instance_id IS NOT NULL
      AND registration_ref IS NOT NULL AND app_id IS NULL
      AND issuer IS NOT NULL AND client_id IS NOT NULL
      AND token_endpoint_auth_method IN ('client_secret_basic','client_secret_post')
      AND cardinality(allowed_token_urls)=1
      AND allowed_token_urls[1] ~ '^https://[^/?#@[:space:]]+/[^?#[:space:]]+$'
    WHEN kind='github-app' THEN issuer IS NULL AND client_id IS NULL AND token_endpoint_auth_method IS NULL
      AND CASE WHEN app_id ~ '^[1-9][0-9]{0,15}$' THEN app_id::numeric<=9007199254740991 ELSE false END
      AND token_service_instance_id IS NOT NULL
    ELSE false END IS TRUE
  );
--> statement-breakpoint
-- Reservations and pending cleanup keep the identity until the Client is removed.
DROP INDEX occ.oauth_clients_pair_unique;
CREATE UNIQUE INDEX oauth_clients_pair_unique ON occ.oauth_clients
  ((coalesce(namespace_id,'')),issuer,client_id) WHERE kind IN ('oauth2','oauth2-client-credentials');
--> statement-breakpoint
CREATE UNIQUE INDEX oauth_clients_inference_principal_unique ON occ.oauth_clients
  (issuer,client_id) WHERE kind='oauth2-client-credentials';
