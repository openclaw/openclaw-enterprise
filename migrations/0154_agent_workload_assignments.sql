CREATE TABLE occ.agent_workload_assignments (
  spiffe_id text PRIMARY KEY,
  agent_id text NOT NULL REFERENCES occ.agents(id) ON DELETE CASCADE,
  revision_id text NOT NULL,
  workload_uid uuid NOT NULL UNIQUE,
  supervisor_uid uuid NOT NULL UNIQUE,
  sandbox_id uuid NOT NULL,
  sandbox_uid uuid NOT NULL,
  generation text NOT NULL,
  node_name text NOT NULL,
  destination text NOT NULL,
  state text NOT NULL DEFAULT 'pending',
  CONSTRAINT agent_workload_distinct_pods CHECK (workload_uid <> supervisor_uid),
  CONSTRAINT agent_workload_valid_state CHECK (state IN ('pending', 'active', 'retired'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_workload_current
  ON occ.agent_workload_assignments (agent_id) WHERE state <> 'retired';
--> statement-breakpoint
REVOKE ALL ON occ.agent_workload_assignments FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT (spiffe_id, agent_id, revision_id, workload_uid, supervisor_uid,
  sandbox_id, sandbox_uid, generation, node_name, destination), UPDATE (state)
ON occ.agent_workload_assignments TO occ_app;
--> statement-breakpoint
-- Serialize the first reservation with Stop. A late readiness report may only
-- activate the original pending assignment.
CREATE FUNCTION occ.check_agent_workload_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM occ.agents WHERE id = NEW.agent_id
      AND active_revision_id = NEW.revision_id AND status = 'active'
      AND desired_runtime_state = 'running' FOR SHARE;
    IF NOT FOUND OR NEW.state <> 'pending' THEN
      RAISE EXCEPTION 'Agent revision is not available for enrollment';
    END IF;
  ELSIF OLD.state = 'retired' OR NEW.state = 'pending' THEN
    RAISE EXCEPTION 'Agent workload transition is not allowed';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER check_agent_workload_transition BEFORE INSERT OR UPDATE
  ON occ.agent_workload_assignments FOR EACH ROW
  EXECUTE FUNCTION occ.check_agent_workload_transition();
--> statement-breakpoint
CREATE FUNCTION occ.retire_agent_workload() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE occ.agent_workload_assignments SET state = 'retired'
    WHERE agent_id = OLD.id AND state <> 'retired';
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
REVOKE ALL ON FUNCTION occ.check_agent_workload_transition(), occ.retire_agent_workload() FROM PUBLIC;
