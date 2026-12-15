-- A pre-cutover grant cannot acquire token URL permission from its Template.
-- Leave old Clients and versions available for inspection and retirement.
ALTER TABLE occ.oauth_clients ADD COLUMN allowed_token_urls text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT oauth_clients_allowed_token_urls_shape CHECK (
    (kind='oauth2' OR cardinality(allowed_token_urls)=0)
    AND (cardinality(allowed_token_urls)=0 OR
      (array_ndims(allowed_token_urls)=1 AND array_position(allowed_token_urls,NULL) IS NULL))
  );
--> statement-breakpoint
-- The immutable path records the callback choice. Old versions stay unconfigured,
-- even when their discovery metadata once advertised issuer support.
ALTER TABLE occ.oauth_connection_template_versions
  DROP COLUMN issuer_verification,
  ADD COLUMN callback_path text COLLATE "C",
  ADD CONSTRAINT oauth_template_callback_shape CHECK (
    callback_path IS NULL OR (
      (callback_path='/oauth/callback' OR callback_path ~ '^/oauth/callback/[a-zA-Z0-9_-]{22}$')
      AND (mode='manual' OR (
        mode='mcp_discovery'
        AND jsonb_typeof(observed_metadata->'resource')='string'
        AND jsonb_typeof(observed_metadata->'serverUrl')='string'
        AND observed_metadata @> jsonb_build_object('issuer',issuer,'authorizationUrl',authorization_url,'tokenUrl',token_url)
        AND coalesce(observed_metadata->'authorizationResponseIssParameterSupported','false'::jsonb)
          = to_jsonb(callback_path='/oauth/callback')
      ))
    ) IS TRUE
  );
CREATE INDEX oauth_template_callback_idx ON occ.oauth_connection_template_versions(callback_path);
--> statement-breakpoint
-- Existing grants pin unconfigured versions and cannot renew. Keep custody for
-- removal. Device grants have no Template and retain their refresh schedules.
UPDATE occ.connection_token_custody AS c SET next_refresh_at=NULL
FROM occ.credential_sources AS s
WHERE (s.namespace_id,s.id)=(c.namespace_id,c.credential_source_id)
  AND s.oauth_provenance='connection_template' AND c.next_refresh_at IS NOT NULL;
--> statement-breakpoint
-- Multiple immutable versions may reuse the same endpoint triple. Serialize saves
-- for each derived path so concurrent inserts cannot assign it to different servers.
CREATE FUNCTION occ.guard_oauth_callback_path() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.callback_path,0));
  IF EXISTS (
    SELECT 1 FROM occ.oauth_connection_template_versions v
    WHERE v.callback_path=NEW.callback_path
      AND (v.issuer,v.authorization_url,v.token_url) <>
          (NEW.issuer,NEW.authorization_url,NEW.token_url)
  ) THEN
    RAISE EXCEPTION 'This callback belongs to different OAuth endpoints.'
      USING ERRCODE='23505', CONSTRAINT='oauth_template_callback_collision';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION occ.guard_oauth_callback_path() FROM PUBLIC;
CREATE TRIGGER guard_oauth_callback_path BEFORE INSERT ON occ.oauth_connection_template_versions
FOR EACH ROW WHEN (NEW.callback_path <> '/oauth/callback') EXECUTE FUNCTION occ.guard_oauth_callback_path();
--> statement-breakpoint
-- Outstanding attempts used a different callback policy. Device logins are independent.
DELETE FROM occ.authentication_states WHERE kind='oauth_connection';
ALTER TABLE occ.authentication_states DROP CONSTRAINT authentication_states_oauth_shape;
ALTER TABLE occ.authentication_states ADD CONSTRAINT authentication_states_oauth_shape CHECK (kind<>'oauth_connection' OR ((
  id ~ '^[0-9a-f]{64}$' AND connection_template_id IS NOT NULL AND connection_template_version IS NOT NULL
  AND created_at IS NOT NULL AND expires_at>created_at AND phase IS NULL AND next_poll_at IS NULL AND encrypted_challenge IS NULL AND private_state IS NULL AND version IS NULL
  AND jsonb_typeof(binding)='object' AND binding ?& ARRAY['pkceVerifier','selectedScopes','sessionId','redirectUri']
  AND binding - ARRAY['pkceVerifier','selectedScopes','sessionId','redirectUri']='{}'::jsonb
  AND jsonb_typeof(binding->'pkceVerifier')='string' AND jsonb_typeof(binding->'sessionId')='string' AND jsonb_typeof(binding->'redirectUri')='string'
  AND jsonb_typeof(binding->'selectedScopes')='array'
  AND NOT jsonb_path_exists(binding,'$.selectedScopes[*] ? (@.type() != "string")')) IS TRUE));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.oauth_client_matches_template(p_namespace text,p_template text,p_version integer,p_client text) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM occ.connection_templates t
    JOIN occ.oauth_connection_template_versions v ON v.template_id=t.id AND v.version=p_version
    JOIN occ.oauth_clients c ON c.id=p_client AND c.kind='oauth2' AND c.cleanup_after IS NULL
    WHERE t.id=p_template AND NOT t.static_key AND (t.namespace_id IS NULL OR t.namespace_id=p_namespace)
      AND (c.namespace_id IS NULL OR c.namespace_id=p_namespace)
      AND v.callback_path IS NOT NULL AND c.issuer=v.issuer AND v.token_url=ANY(c.allowed_token_urls)
      AND (v.mode='manual' OR coalesce(v.observed_metadata->'tokenEndpointAuthMethods',
           '["client_secret_basic"]'::jsonb) ? c.token_endpoint_auth_method)
  )
$$;
