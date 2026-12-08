CREATE TABLE occ.controller_work_progress (
  id text PRIMARY KEY,
  work_id text NOT NULL REFERENCES occ.controller_work(idempotency_key) ON DELETE CASCADE,
  occurred_at timestamptz NOT NULL,
  reason_code text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success', 'failure')),
  refusal text,
  candidate_not_started boolean NOT NULL DEFAULT false,
  candidate_stopped boolean NOT NULL DEFAULT false,
  stop_yielded boolean NOT NULL DEFAULT false
);
--> statement-breakpoint
CREATE INDEX controller_work_progress_latest_idx ON occ.controller_work_progress (work_id, occurred_at DESC, id DESC);
--> statement-breakpoint
INSERT INTO occ.controller_work_progress (id, work_id, occurred_at, reason_code, outcome, refusal, candidate_not_started, candidate_stopped, stop_yielded)
SELECT event.id, work.idempotency_key, event.occurred_at, event.details->>'reasonCode', event.outcome,
       event.details->>'refusal', COALESCE(event.details->'candidateNotStarted' = 'true'::jsonb, false),
       COALESCE(event.details->'candidateStopped' = 'true'::jsonb, false),
       COALESCE(event.details->'stopYielded' = 'true'::jsonb, false)
FROM occ.audit_events event JOIN occ.controller_work work
  ON event.namespace_id = work.namespace_id AND event.actor_id = work.actor_id
 AND event.resource_kind = 'agent_revision' AND event.resource_id = work.revision_id
 AND event.kind = 'mutation' AND event.action = 'reconcile'
 AND event.details->>'workId' = work.idempotency_key AND event.occurred_at >= work.created_at
WHERE event.details->>'reasonCode' IS NOT NULL AND event.outcome IN ('success', 'failure');
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON occ.controller_work_progress TO occ_app;
--> statement-breakpoint
CREATE TABLE occ.deleted_agents (
  agent_id text PRIMARY KEY, namespace_id text NOT NULL, name text NOT NULL,
  deleted_by_actor_id text NOT NULL, deleted_at timestamptz NOT NULL,
  audit_disposition text NOT NULL DEFAULT 'keep' CHECK (audit_disposition IN ('keep','delete_requested'))
);
--> statement-breakpoint
CREATE INDEX deleted_agents_namespace_time_idx ON occ.deleted_agents (namespace_id, deleted_at DESC, agent_id);
--> statement-breakpoint
GRANT SELECT ON occ.deleted_agents TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.finalize_agent_deletion(
  p_namespace_id text,
  p_agent_id text,
  p_idempotency_key text,
  p_claim_token uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, occ, pg_temp
AS $$
DECLARE
  v_service_principal_id text;
  v_agent_name text;
  v_actor_id text;
  v_attempt_count integer;
  v_audit_attempt_id uuid;
BEGIN
  SELECT work.actor_id, work.attempt_count, work.audit_attempt_id
    INTO v_actor_id, v_attempt_count, v_audit_attempt_id
  FROM occ.controller_work AS work
  WHERE work.idempotency_key = p_idempotency_key
    AND work.namespace_id = p_namespace_id
    AND work.agent_id = p_agent_id
    AND work.revision_id IS NULL
    AND work.agent_target = 'deleted'
    AND work.work_kind = 'lifecycle'
    AND work.state = 'claimed'
    AND work.claim_token = p_claim_token
    AND work.lease_expires_at > pg_catalog.clock_timestamp()
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM namespace.id FROM occ.namespaces AS namespace
  WHERE namespace.id = p_namespace_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT agent.service_principal_id, agent.name
    INTO v_service_principal_id, v_agent_name
  FROM occ.agents AS agent
  WHERE agent.namespace_id = p_namespace_id
    AND agent.id = p_agent_id
    AND agent.status = 'deleting'
    AND agent.desired_runtime_state = 'stopped'
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  PERFORM attempt.admission_id FROM occ.repository_session_attempts AS attempt
  WHERE attempt.namespace_id = p_namespace_id AND attempt.agent_id = p_agent_id
  ORDER BY attempt.revision_id, attempt.admission_id FOR UPDATE;

  -- Revalidate lease time after every potentially blocking ownership lock.
  IF NOT EXISTS (
    SELECT 1 FROM occ.controller_work AS work
    WHERE work.idempotency_key = p_idempotency_key AND work.claim_token = p_claim_token
      AND work.state = 'claimed' AND work.lease_expires_at > pg_catalog.clock_timestamp()
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM occ.agent_provisioning_work AS provisioning
    JOIN occ.controller_work AS work ON work.idempotency_key = provisioning.work_id
    WHERE provisioning.namespace_id = p_namespace_id
      AND provisioning.agent_id = p_agent_id
      AND (
        (
          provisioning.progress ? 'pendingEffect'
          AND NOT (
            provisioning.progress ? 'effectReceipt'
            AND provisioning.progress->'effectReceipt'->>'kind' =
              provisioning.progress->'pendingEffect'->>'kind'
            AND provisioning.progress->'effectReceipt'->>'owner' =
              provisioning.progress->'pendingEffect'->>'owner'
            AND provisioning.progress->'effectReceipt'->>'targetId' =
              provisioning.progress->'pendingEffect'->>'targetId'
          )
        )
        OR (
          provisioning.progress ? 'effectReceipt'
          AND NOT (provisioning.progress ? 'pendingEffect')
        )
        OR provisioning.status IN ('queued', 'running')
        OR work.state IN ('queued', 'claimed')
      )
  ) THEN
    RETURN NULL;
  END IF;

  UPDATE occ.repository_session_attempts SET live_revision_id = NULL
  WHERE namespace_id = p_namespace_id AND agent_id = p_agent_id
    AND live_revision_id IS NOT NULL;

  UPDATE occ.controller_work AS work
  SET agent_id = NULL,
      revision_id = NULL,
      updated_at = pg_catalog.clock_timestamp()
  WHERE work.namespace_id = p_namespace_id
    AND work.agent_id = p_agent_id
    AND work.revision_id IS NOT NULL
    AND work.namespace_target IS NULL
    AND work.agent_target IS NULL
    AND work.revision_id ~ '^rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND work.idempotency_key ~ (
      '^agent_revision:' || work.revision_id ||
      ':repository_cleanup:(retire:)?[0-9a-f]{64}$'
    );

  UPDATE occ.agents
  SET active_revision_id = NULL
  WHERE namespace_id = p_namespace_id AND id = p_agent_id;

  DELETE FROM occ.iam_access_bindings AS binding
  WHERE binding.identity_subject_id = v_service_principal_id
    OR (binding.resource_kind = 'agent' AND binding.resource_id = p_agent_id)
    OR (binding.resource_kind = 'agent_revision' AND binding.resource_id IN (
      SELECT revision.id FROM occ.agent_revisions AS revision
      WHERE revision.namespace_id = p_namespace_id AND revision.agent_id = p_agent_id
    ));

  DELETE FROM occ.iam_restrictions AS restriction
  WHERE (restriction.resource_kind = 'agent' AND restriction.resource_id = p_agent_id)
    OR (restriction.resource_kind = 'agent_revision' AND restriction.resource_id IN (
      SELECT revision.id FROM occ.agent_revisions AS revision
      WHERE revision.namespace_id = p_namespace_id AND revision.agent_id = p_agent_id
    ));

  DELETE FROM occ.apikey WHERE reference_id = v_service_principal_id;
  DELETE FROM occ.controller_work AS work
  USING occ.agent_provisioning_work AS provisioning
  WHERE work.idempotency_key = provisioning.work_id
    AND provisioning.namespace_id = p_namespace_id
    AND provisioning.agent_id = p_agent_id
    AND work.work_kind = 'provisioning';
  DELETE FROM occ.agent_revisions
    WHERE namespace_id = p_namespace_id AND agent_id = p_agent_id;
  DELETE FROM occ.iam_identities
    WHERE id = v_service_principal_id
      AND namespace_id = p_namespace_id
      AND agent_id = p_agent_id
      AND kind = 'service_principal';
  DELETE FROM occ.agents
    WHERE namespace_id = p_namespace_id AND id = p_agent_id;

  INSERT INTO occ.deleted_agents (agent_id, namespace_id, name, deleted_by_actor_id, deleted_at, audit_disposition)
  VALUES (p_agent_id, p_namespace_id, v_agent_name, v_actor_id, pg_catalog.clock_timestamp(), 'keep');

  DELETE FROM occ.controller_work
  WHERE namespace_id = p_namespace_id AND agent_id = p_agent_id;
  RETURN true;
END;
$$;
