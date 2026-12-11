-- Neither existing version pointer applies to immutable inference approvals.
SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
ALTER TABLE occ.oauth_clients
  ADD COLUMN published_inference_id text GENERATED ALWAYS AS (CASE WHEN kind='oauth2-client-credentials' AND registration_state='published' AND cleanup_after IS NULL THEN id END) STORED,
  ADD CONSTRAINT oauth_clients_live_inference UNIQUE(namespace_id, published_inference_id);
--> statement-breakpoint
ALTER TABLE occ.connection_templates
  ALTER COLUMN static_key DROP NOT NULL,
  ADD COLUMN inference_grant jsonb,
  ADD COLUMN inference_client_id text GENERATED ALWAYS AS (inference_grant->>'credentialClientId') STORED,
  ADD CONSTRAINT connection_templates_inference_client FOREIGN KEY(namespace_id,inference_client_id)
    REFERENCES occ.oauth_clients(namespace_id,published_inference_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT connection_templates_inference_grant CHECK ((CASE WHEN static_key IS NOT NULL THEN inference_grant IS NULL ELSE
      current_version=1 AND namespace_id IS NOT NULL AND inference_client_id IS NOT NULL
      AND jsonb_typeof(inference_grant)='object'
      AND inference_grant ?& ARRAY['templateId','templateVersion','namespaceId','credentialClientId','issuerProfile','issuer','clientId','tokenUrl','tokenEndpointAuthMethod','resource','scope','destination']
      AND inference_grant - ARRAY['templateId','templateVersion','namespaceId','credentialClientId','issuerProfile','issuer','clientId','tokenUrl','tokenEndpointAuthMethod','resource','scope','destination']='{}'::jsonb
      AND inference_grant->>'templateId'=id AND inference_grant->'templateVersion'='1'::jsonb
      AND inference_grant->>'namespaceId'=namespace_id
      AND occ.valid_static_key_destinations(jsonb_build_array(inference_grant->'destination'))
    END) IS TRUE);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_connection_template_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at OR NEW.namespace_id IS DISTINCT FROM OLD.namespace_id
    OR NEW.static_key IS DISTINCT FROM OLD.static_key OR OLD.static_key IS NULL THEN
    RAISE EXCEPTION 'connection template identity and authentication method are immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.current_version <> OLD.current_version AND NEW.current_version <> OLD.current_version + 1 THEN
    RAISE EXCEPTION 'connection template versions advance by one' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
SET CONSTRAINTS ALL DEFERRED;
