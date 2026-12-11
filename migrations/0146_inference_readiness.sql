ALTER TABLE occ.credential_sources
  DROP CONSTRAINT credential_sources_inference_shape,
  ADD CONSTRAINT credential_sources_inference_shape CHECK (
    CASE WHEN type='oauth2-client-credentials' THEN
      state IN ('registering','ready') AND config='{}'::jsonb AND backend_ref IS NULL
      AND git_cleanup_after IS NULL AND inference_client_id IS NOT NULL
      AND inference_grant->>'templateId'=connection_template_id
      AND inference_grant->>'namespaceId'=namespace_id
      AND jsonb_typeof(inference_enrollment)='object'
      AND (state='ready')=(inference_enrollment ? 'firstMint')
    ELSE inference_grant IS NULL AND inference_enrollment IS NULL END IS TRUE
  );
--> statement-breakpoint
CREATE OR REPLACE TRIGGER credential_source_inference_enrollment
BEFORE INSERT OR UPDATE ON occ.credential_sources
FOR EACH ROW WHEN (NEW.type='oauth2-client-credentials' AND NEW.state='registering')
EXECUTE FUNCTION occ.guard_inference_enrollment();
--> statement-breakpoint
-- Registration already validated both receipts. Preserve them exactly and
-- record only the generation and original usable interval verified by OCC.
CREATE FUNCTION occ.guard_inference_readiness() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  proof jsonb := NEW.inference_enrollment->'firstMint';
  fields text[] := ARRAY['generation','startedAtMs','usableUntilMs'];
  now_ms numeric := extract(epoch FROM clock_timestamp())*1000;
BEGIN
  IF TG_OP<>'UPDATE' OR OLD.state<>'registering'
    OR NOT OLD.inference_enrollment ?& ARRAY['profile','provider']
    OR NEW.inference_enrollment-'firstMint' IS DISTINCT FROM OLD.inference_enrollment
    OR NEW.inference_grant IS DISTINCT FROM OLD.inference_grant
    OR NEW.connection_template_id IS DISTINCT FROM OLD.connection_template_id THEN
    RAISE EXCEPTION 'Invalid inference readiness transition' USING ERRCODE='55000';
  END IF;
  IF (jsonb_typeof(proof)='object' AND proof ?& fields AND proof-fields='{}'::jsonb) IS NOT TRUE
    OR EXISTS (SELECT FROM jsonb_each(proof) WHERE jsonb_typeof(value)<>'number'
      OR value::text !~ '^[1-9][0-9]{0,15}$' OR value > '9007199254740991'::jsonb)
    OR (proof->>'startedAtMs')::numeric < extract(epoch FROM OLD.created_at)*1000
    OR (proof->>'startedAtMs')::numeric > now_ms
    OR (proof->>'usableUntilMs')::numeric <= now_ms THEN
    RAISE EXCEPTION 'Invalid inference exchange interval' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_inference_readiness() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER credential_source_inference_readiness
BEFORE INSERT OR UPDATE ON occ.credential_sources
FOR EACH ROW WHEN (NEW.type='oauth2-client-credentials' AND NEW.state='ready')
EXECUTE FUNCTION occ.guard_inference_readiness();
