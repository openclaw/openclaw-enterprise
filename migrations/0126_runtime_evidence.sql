-- A binding outlives retirement. Removing it would silently disclose the SQL copy.
CREATE TABLE occ.runtime_evidence_batches (
  id uuid PRIMARY KEY,
  installation_id text NOT NULL REFERENCES occ.installation(id),
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  segment_sha256 text NOT NULL CHECK (segment_sha256 ~ '^[a-f0-9]{64}$'),
  membership_sha256 text NOT NULL CHECK (membership_sha256 ~ '^[a-f0-9]{64}$'),
  retired boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE TABLE occ.runtime_evidence_bindings (
  event_id text PRIMARY KEY REFERENCES occ.audit_events(id),
  batch_id uuid NOT NULL REFERENCES occ.runtime_evidence_batches(id),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[a-f0-9]{64}$'),
  record_sha256 text NOT NULL CHECK (record_sha256 ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
CREATE INDEX runtime_evidence_bindings_batch ON occ.runtime_evidence_bindings(batch_id);
--> statement-breakpoint
REVOKE ALL ON occ.runtime_evidence_batches, occ.runtime_evidence_bindings FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT ON occ.runtime_evidence_batches, occ.runtime_evidence_bindings TO occ_app;
--> statement-breakpoint
CREATE TRIGGER runtime_evidence_bindings_immutable BEFORE UPDATE OR DELETE ON occ.runtime_evidence_bindings
FOR EACH ROW EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
CREATE FUNCTION occ.guard_runtime_evidence_batch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (
      OLD.retired OR NOT NEW.retired OR (to_jsonb(NEW) - 'retired') <> (to_jsonb(OLD) - 'retired')
  )) THEN
    RAISE EXCEPTION 'Runtime evidence batches can only be retired';
  END IF;
  -- Serialize publication and retirement with the audit reader's Agent FOR SHARE.
  PERFORM id FROM occ.agents WHERE namespace_id = NEW.namespace_id AND id = NEW.agent_id FOR UPDATE;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_runtime_evidence_batch() FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE TRIGGER runtime_evidence_batch_lifecycle BEFORE INSERT OR UPDATE OR DELETE ON occ.runtime_evidence_batches
FOR EACH ROW EXECUTE FUNCTION occ.guard_runtime_evidence_batch();
