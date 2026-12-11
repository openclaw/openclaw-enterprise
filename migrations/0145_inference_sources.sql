ALTER TABLE occ.credential_sources
  ADD COLUMN inference_grant jsonb,
  ADD COLUMN inference_enrollment jsonb,
  ADD COLUMN inference_client_id text GENERATED ALWAYS AS (inference_grant->>'credentialClientId') STORED
    REFERENCES occ.oauth_clients(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT credential_sources_inference_shape CHECK (
    CASE WHEN type='oauth2-client-credentials' THEN
      state='registering' AND config='{}'::jsonb AND backend_ref IS NULL
      AND git_cleanup_after IS NULL AND inference_client_id IS NOT NULL
      AND inference_grant->>'templateId'=connection_template_id
      AND inference_grant->>'namespaceId'=namespace_id
      AND jsonb_typeof(inference_enrollment)='object'
    ELSE inference_grant IS NULL AND inference_enrollment IS NULL END IS TRUE
  ),
  DROP CONSTRAINT credential_sources_owner_capability_valid,
  ADD CONSTRAINT credential_sources_owner_capability_valid CHECK (
    owner_capability='token_service' AND driver_id IS NULL AND egress IS NULL
    AND token_service_instance_id IS NOT NULL
    AND type IN ('static','oauth2-refresh-token','github-app-installation','oauth2-client-credentials')
    AND (type<>'static' OR state IN ('ready','deleting'))
  );
--> statement-breakpoint
-- Browser consent and inference approval use different Template modes.
CREATE OR REPLACE TRIGGER credential_source_consent_is_guarded
BEFORE INSERT OR UPDATE ON occ.credential_sources
FOR EACH ROW WHEN (NEW.type <> 'oauth2-client-credentials')
EXECUTE FUNCTION occ.guard_source_consent();
--> statement-breakpoint
CREATE FUNCTION occ.guard_inference_enrollment() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  e jsonb := NEW.inference_enrollment;
  prior jsonb;
  refs jsonb;
  required text[];
  request_id text := '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (
      SELECT FROM occ.connection_templates t
      JOIN occ.oauth_clients c ON c.id=t.inference_client_id
      WHERE t.id=NEW.connection_template_id AND t.namespace_id=NEW.namespace_id
        AND t.inference_grant=NEW.inference_grant
        AND c.namespace_id=NEW.namespace_id AND c.kind='oauth2-client-credentials'
        AND c.cleanup_after IS NULL AND c.token_service_instance_id=NEW.token_service_instance_id
    ) OR (e @> '{"profileDispatched":false,"providerDispatched":false}'::jsonb
      AND e->>'profileRequestId' ~ request_id AND e->>'providerRequestId' ~ request_id
      AND e->>'profileRequestId' <> e->>'providerRequestId') IS NOT TRUE THEN
      RAISE EXCEPTION 'Invalid inference Source reservation' USING ERRCODE='23514';
    END IF;
    refs := e - 'profileDispatched' - 'providerDispatched';
    required := ARRAY['actorId','backendId','storeIdentity','workspace','workspaceId','profileRequestId','providerRequestId'];
  ELSE
    IF NEW.inference_grant IS DISTINCT FROM OLD.inference_grant
      OR NEW.connection_template_id IS DISTINCT FROM OLD.connection_template_id THEN
      RAISE EXCEPTION 'Inference Source binding is immutable' USING ERRCODE='55000';
    END IF;
    prior := OLD.inference_enrollment;
    IF prior->'profileDispatched'='false' AND e=prior || '{"profileDispatched":true}'::jsonb THEN
      RETURN NEW;
    ELSIF prior->'profileDispatched'='true' AND NOT prior ? 'profile' AND e-'profile'=prior THEN
      refs := e->'profile';
      required := ARRAY['profileName','profileVersion'];
    ELSIF prior ? 'profile' AND prior->'providerDispatched'='false'
      AND e=prior || '{"providerDispatched":true}'::jsonb THEN
      RETURN NEW;
    ELSIF prior->'providerDispatched'='true' AND NOT prior ? 'provider' AND e-'provider'=prior THEN
      refs := e->'provider';
      required := ARRAY['providerId','providerVersion'];
    ELSE
      RAISE EXCEPTION 'Invalid inference enrollment transition' USING ERRCODE='55000';
    END IF;
  END IF;
  IF (jsonb_typeof(refs)='object' AND refs ?& required AND refs-required='{}'::jsonb) IS NOT TRUE
    OR EXISTS (SELECT FROM jsonb_each(refs) WHERE jsonb_typeof(value)<>'string'
      OR value#>>'{}'='' OR value#>>'{}' <> btrim(value#>>'{}')) THEN
    RAISE EXCEPTION 'Invalid inference enrollment reference' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_inference_enrollment() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER credential_source_inference_enrollment
BEFORE INSERT OR UPDATE ON occ.credential_sources
FOR EACH ROW WHEN (NEW.type='oauth2-client-credentials')
EXECUTE FUNCTION occ.guard_inference_enrollment();
--> statement-breakpoint
CREATE TRIGGER credential_source_inference_pending
BEFORE DELETE ON occ.credential_sources
FOR EACH ROW WHEN (OLD.type='oauth2-client-credentials')
EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
GRANT UPDATE (inference_enrollment) ON occ.credential_sources TO occ_app;
