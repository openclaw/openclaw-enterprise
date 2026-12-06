-- A hidden Client can be a reservation or a published Client awaiting removal.
-- Existing Clients have stable addresses and use ordinary removal in both cases.
ALTER TABLE occ.oauth_clients
  ADD COLUMN registration_state text NOT NULL DEFAULT 'published',
  ADD COLUMN registration_ref jsonb,
  ADD COLUMN backend_ref jsonb,
  ADD CONSTRAINT oauth_clients_registration_state CHECK (
    registration_state IN ('reserved', 'failed', 'teardown', 'published')
    AND (registration_state = 'published' OR cleanup_after IS NOT NULL)
    AND (registration_state <> 'teardown' OR (namespace_id IS NOT NULL AND registration_ref IS NOT NULL))
    AND (registration_ref IS NULL OR token_service_instance_id IS NOT NULL)
    AND (backend_ref IS NULL OR (registration_ref IS NOT NULL AND registration_state <> 'reserved'))
    AND (registration_state <> 'published' OR registration_ref IS NULL OR backend_ref IS NOT NULL)
  ),
  ADD CONSTRAINT oauth_clients_registration_ref CHECK (
    registration_ref IS NULL OR (
      jsonb_typeof(registration_ref) = 'object' AND registration_ref <> '{}'::jsonb
      AND NOT jsonb_path_exists(registration_ref, '$.* ? (@.type() != "string" || @ == "")')
    )
  ),
  ADD CONSTRAINT oauth_clients_backend_ref CHECK (
    backend_ref IS NULL OR (
      jsonb_typeof(backend_ref) = 'object' AND backend_ref <> '{}'::jsonb
      AND NOT jsonb_path_exists(backend_ref, '$.* ? (@.type() != "string" || @ == "")')
    )
  );
--> statement-breakpoint
-- Pin the first receipt, whether returned by registration or observed during cleanup.
CREATE TRIGGER credential_client_custody_transition
BEFORE UPDATE ON occ.oauth_clients
FOR EACH ROW WHEN (
  NEW.registration_ref IS DISTINCT FROM OLD.registration_ref
  OR (OLD.backend_ref IS NOT NULL AND NEW.backend_ref IS DISTINCT FROM OLD.backend_ref)
  OR CASE OLD.registration_state
    WHEN 'reserved' THEN NEW.registration_state = 'published' AND NEW.cleanup_after IS NOT NULL
    WHEN 'failed' THEN NEW.registration_state NOT IN ('failed', 'teardown')
    WHEN 'teardown' THEN NEW.registration_state <> 'teardown'
    ELSE NEW.registration_state <> 'published'
      OR (OLD.cleanup_after IS NOT NULL AND NEW.cleanup_after IS NULL)
  END
)
EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
GRANT UPDATE (registration_state, backend_ref) ON occ.oauth_clients TO occ_app;
