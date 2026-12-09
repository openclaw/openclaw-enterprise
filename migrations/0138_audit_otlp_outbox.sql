-- An operator approves an exact Agent, IAM principal and TLS destination together.
-- The application can read approvals but cannot create or change them.
CREATE TABLE occ.audit_otlp_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  installation_id text NOT NULL REFERENCES occ.installation(id),
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  principal_id text NOT NULL,
  destination_id text NOT NULL CHECK (destination_id ~ '^[0-9a-f]{64}$'),
  UNIQUE (installation_id, namespace_id, agent_id)
);
--> statement-breakpoint
CREATE TRIGGER audit_otlp_approval_is_immutable BEFORE UPDATE ON occ.audit_otlp_approvals
FOR EACH ROW EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
CREATE TABLE occ.audit_otlp_outbox (
  slot integer PRIMARY KEY CHECK (slot BETWEEN 1 AND 4096),
  event_id text NOT NULL UNIQUE REFERENCES occ.audit_events(id) ON DELETE CASCADE,
  approval_id uuid NOT NULL REFERENCES occ.audit_otlp_approvals(id) ON DELETE CASCADE,
  enqueued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_id uuid,
  sending boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
-- Lock and recheck occupancy on the same row. A separate outbox lookup could
-- miss another writer's commit between the statement snapshot and the slot lock.
CREATE TABLE occ.audit_otlp_slots (
  slot integer PRIMARY KEY,
  occupied integer UNIQUE REFERENCES occ.audit_otlp_outbox(slot) ON DELETE SET NULL CHECK (occupied = slot)
);
--> statement-breakpoint
INSERT INTO occ.audit_otlp_slots(slot) SELECT generate_series(1, 4096);
--> statement-breakpoint
CREATE INDEX audit_otlp_outbox_due ON occ.audit_otlp_outbox(available_at, slot);
--> statement-breakpoint
CREATE INDEX audit_otlp_outbox_approval ON occ.audit_otlp_outbox(approval_id);
--> statement-breakpoint
CREATE TABLE occ.audit_otlp_health (
  singleton boolean PRIMARY KEY CHECK (singleton),
  failed_requests bigint NOT NULL DEFAULT 0,
  rejected_events bigint NOT NULL DEFAULT 0,
  unconfirmed_events bigint NOT NULL DEFAULT 0,
  latest_acceptance timestamptz
);
--> statement-breakpoint
INSERT INTO occ.audit_otlp_health(singleton) VALUES (true);
--> statement-breakpoint
-- Count statements that encountered unavailable slots without serializing ledger
-- writers on a counter row. A rolled-back writer can still increment this counter.
CREATE SEQUENCE occ.audit_otlp_overloaded_writes;
--> statement-breakpoint
GRANT SELECT ON occ.audit_otlp_approvals, occ.audit_otlp_overloaded_writes TO occ_app;
--> statement-breakpoint
GRANT SELECT, DELETE ON occ.audit_otlp_outbox TO occ_app;
--> statement-breakpoint
GRANT UPDATE (available_at, lease_id, attempts, sending) ON occ.audit_otlp_outbox TO occ_app;
--> statement-breakpoint
GRANT SELECT, UPDATE ON occ.audit_otlp_health TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.enqueue_audit_otlp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_overloaded boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM occ.audit_otlp_approvals) THEN RETURN NULL; END IF;
  WITH eligible AS MATERIALIZED (
    SELECT e.id AS event_id, a.id AS approval_id
    FROM new_audit_events e
    JOIN occ.audit_otlp_approvals a ON a.namespace_id = e.namespace_id
      AND a.agent_id = occ.audit_agent_owner(e.namespace_id, e.resource_kind, e.resource_id, e.details)
    LEFT JOIN occ.audit_metadata_retention_policy p ON p.installation_id = a.installation_id
    WHERE e.resource_kind IN ('agent', 'agent_revision')
      AND (p.retention_days IS NULL OR e.occurred_at >= clock_timestamp() - make_interval(days => p.retention_days))
      AND NOT EXISTS (
        SELECT 1 FROM occ.deleted_agents d WHERE d.namespace_id = a.namespace_id
          AND d.agent_id = a.agent_id AND d.audit_disposition IN ('delete_requested','deleted')
      )
    FOR KEY SHARE OF a SKIP LOCKED
  ), free_slots AS MATERIALIZED (
    SELECT s.slot FROM occ.audit_otlp_slots s
    WHERE s.occupied IS NULL
    ORDER BY s.slot LIMIT (SELECT count(*) FROM eligible)
    FOR UPDATE OF s SKIP LOCKED
  ), inserted AS (
    INSERT INTO occ.audit_otlp_outbox
      (slot, event_id, approval_id)
    SELECT s.slot, e.event_id, e.approval_id
    FROM (SELECT *, row_number() OVER (ORDER BY event_id) AS position FROM eligible) e
    JOIN (SELECT slot, row_number() OVER (ORDER BY slot) AS position FROM free_slots) s USING (position)
    RETURNING slot
  ), reserved AS (
    UPDATE occ.audit_otlp_slots s SET occupied = i.slot FROM inserted i WHERE s.slot = i.slot
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM eligible) > (SELECT count(*) FROM reserved) INTO v_overloaded;
  IF v_overloaded THEN PERFORM nextval('occ.audit_otlp_overloaded_writes'); END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.enqueue_audit_otlp() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER audit_otlp_enqueue AFTER INSERT ON occ.audit_events
REFERENCING NEW TABLE AS new_audit_events FOR EACH STATEMENT EXECUTE FUNCTION occ.enqueue_audit_otlp();
