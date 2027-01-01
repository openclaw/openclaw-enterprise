CREATE TABLE occ.agent_workload_assignments (
  id uuid PRIMARY KEY,
  installation_id text NOT NULL REFERENCES occ.installation(id),
  agent_id text NOT NULL REFERENCES occ.agents(id) ON DELETE CASCADE,
  revision_id text NOT NULL,
  driver_id text NOT NULL,
  instance_id text NOT NULL,
  workload_spiffe_id text NOT NULL,
  provider_spiffe_id text,
  proxy_spiffe_id text,
  broker_spiffe_id text,
  retired boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_workload_current
  ON occ.agent_workload_assignments (agent_id) WHERE NOT retired;
--> statement-breakpoint
CREATE UNIQUE INDEX agent_workload_subject
  ON occ.agent_workload_assignments (workload_spiffe_id) WHERE NOT retired;
--> statement-breakpoint
REVOKE ALL ON occ.agent_workload_assignments FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT (id, installation_id, agent_id, revision_id, driver_id, instance_id,
  workload_spiffe_id, provider_spiffe_id, proxy_spiffe_id, broker_spiffe_id),
  UPDATE (retired) ON occ.agent_workload_assignments TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.prevent_workload_reactivation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A retired Agent workload assignment cannot be activated again';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER prevent_workload_reactivation BEFORE UPDATE ON occ.agent_workload_assignments
  FOR EACH ROW WHEN (OLD.retired AND NOT NEW.retired)
  EXECUTE FUNCTION occ.prevent_workload_reactivation();
--> statement-breakpoint
CREATE FUNCTION occ.retire_agent_workload() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE occ.agent_workload_assignments SET retired = true
    WHERE agent_id = OLD.id AND NOT retired;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER retire_agent_workload AFTER UPDATE ON occ.agents FOR EACH ROW
  WHEN (OLD.active_revision_id IS DISTINCT FROM NEW.active_revision_id
    OR OLD.service_principal_id IS DISTINCT FROM NEW.service_principal_id
    OR OLD.namespace_id IS DISTINCT FROM NEW.namespace_id
    OR OLD.desired_runtime_state IS DISTINCT FROM NEW.desired_runtime_state
    OR OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION occ.retire_agent_workload();
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.prevent_workload_reactivation(), occ.retire_agent_workload() FROM PUBLIC;
