-- Use FOR NO KEY UPDATE on occ.namespaces across database functions and triggers so
-- explicit Namespace row locks remain mutually exclusive with each other and with
-- FOR SHARE readers without blocking PostgreSQL foreign-key FOR KEY SHARE checks or
-- triggering a FOR NO KEY UPDATE -> FOR UPDATE lock upgrade within a transaction.
CREATE OR REPLACE FUNCTION occ.record_repository_standing_execution(ns text, agent text, revision text, execution text, digest text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE snapshot jsonb; recorded occ.repository_standing_executions;
BEGIN
  PERFORM 1 FROM occ.namespaces WHERE id=ns AND status='ready' AND deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Repository execution requires ready Namespace' USING ERRCODE='23514'; END IF;
  SELECT r.admitted_spec->'repository_credentials' INTO snapshot
    FROM occ.agents a JOIN occ.agent_revisions r ON (r.namespace_id,r.agent_id,r.id)=(a.namespace_id,a.id,a.active_revision_id)
    WHERE a.namespace_id=ns AND a.id=agent AND r.id=revision AND a.status='active' AND a.desired_runtime_state='running'
    FOR UPDATE OF a;
  IF NOT FOUND OR NOT coalesce(snapshot ? 'standingApprovalId', false)
    OR NOT occ.repository_standing_approval_is_current(snapshot,ns,agent) THEN
    RAISE EXCEPTION 'Repository execution requires its admitted standing approval and active revision' USING ERRCODE='23514';
  END IF;
  SELECT * INTO recorded FROM occ.repository_standing_executions WHERE revision_id=revision;
  IF FOUND THEN
    IF recorded.closed OR (recorded.execution_id, recorded.fingerprint) IS DISTINCT FROM (execution,digest) THEN
      RAISE EXCEPTION 'Standing repository execution changed or ended' USING ERRCODE='23514';
    END IF;
  ELSE
    -- An expired admission is never the first evidence of a live execution.
    IF (snapshot->>'deadlineWallMs')::bigint <= extract(epoch FROM clock_timestamp())*1000 THEN
      RAISE EXCEPTION 'Initial repository execution observation is too late' USING ERRCODE='23514'; END IF;
    INSERT INTO occ.repository_standing_executions VALUES
      (ns,agent,revision,snapshot->>'standingApprovalId',(snapshot->>'standingApprovalGeneration')::bigint,execution,digest,false);
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_repository_session_attempt() RETURNS pg_catalog.trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, occ, pg_temp
AS $$
DECLARE
  credentials pg_catalog.jsonb;
  context pg_catalog.jsonb;
  namespace_status pg_catalog.text;
  namespace_deleted_at pg_catalog.timestamptz;
  agent_status pg_catalog.text;
  runtime_state pg_catalog.text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.phase IS DISTINCT FROM 'opening' OR NEW.session_id IS NOT NULL THEN
      RAISE EXCEPTION 'Repository session attempts must begin opening without a session ID'
        USING ERRCODE = '23514';
    END IF;
    -- Serialize admission with lifecycle owners in the same Namespace/Agent order.
    SELECT namespace.status, namespace.deleted_at INTO namespace_status, namespace_deleted_at
    FROM occ.namespaces AS namespace WHERE namespace.id = NEW.namespace_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Repository session Namespace does not exist' USING ERRCODE = '23503';
    END IF;
    SELECT agent.status, agent.desired_runtime_state INTO agent_status, runtime_state
    FROM occ.agents AS agent
    WHERE agent.namespace_id = NEW.namespace_id AND agent.id = NEW.agent_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Repository session Agent does not exist' USING ERRCODE = '23503';
    END IF;
    IF namespace_status <> 'ready' OR namespace_deleted_at IS NOT NULL
      OR agent_status <> 'active' OR runtime_state <> 'running' THEN
      RAISE EXCEPTION 'Repository session admission requires a live running owner'
        USING ERRCODE = '23514';
    END IF;
    SELECT revision.admitted_spec->'repository_credentials' INTO credentials
    FROM occ.agent_revisions AS revision
    WHERE revision.namespace_id = NEW.namespace_id AND revision.agent_id = NEW.agent_id
      AND revision.id = NEW.revision_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Repository session revision does not exist' USING ERRCODE = '23503';
    END IF;
    IF NOT occ.repository_credentials_are_valid(credentials) THEN
      RAISE EXCEPTION 'Repository session attempt requires an admitted repository binding'
        USING ERRCODE = '23514';
    END IF;
    SELECT pg_catalog.jsonb_build_object('driver', credentials->'driver', 'binding', binding)
      INTO context FROM pg_catalog.jsonb_array_elements(credentials->'bindings') AS binding
      WHERE binding->>'repositoryRef' = NEW.repository_ref;
    IF NOT FOUND OR (NEW.predecessor_admission_id IS NULL AND NEW.deadline_wall_ms IS DISTINCT FROM
      (credentials->>'deadlineWallMs')::pg_catalog.numeric::pg_catalog.int8)
      OR (NEW.live_revision_id IS NOT NULL AND NEW.live_revision_id <> NEW.revision_id)
      OR (NEW.cleanup_context IS NOT NULL AND NEW.cleanup_context IS DISTINCT FROM context) THEN
      RAISE EXCEPTION 'Repository session attempt must match its admitted cleanup context'
        USING ERRCODE = '23514';
    END IF;
    NEW.live_revision_id := NEW.revision_id;
    NEW.cleanup_context := context;
    RETURN NEW;
  END IF;
  IF ROW(NEW.namespace_id, NEW.agent_id, NEW.revision_id, NEW.repository_ref,
      NEW.admission_id, NEW.duration_seconds, NEW.deadline_wall_ms, NEW.created_at,
      NEW.cleanup_context, NEW.predecessor_admission_id, NEW.execution_fingerprint)
    IS DISTINCT FROM ROW(OLD.namespace_id, OLD.agent_id, OLD.revision_id, OLD.repository_ref,
      OLD.admission_id, OLD.duration_seconds, OLD.deadline_wall_ms, OLD.created_at,
      OLD.cleanup_context, OLD.predecessor_admission_id, OLD.execution_fingerprint)
    OR (OLD.session_id IS NOT NULL AND NEW.session_id IS DISTINCT FROM OLD.session_id) THEN
    RAISE EXCEPTION 'Repository session identity, cleanup context and known session are immutable'
      USING ERRCODE = '55000';
  END IF;
  IF NEW.live_revision_id IS DISTINCT FROM OLD.live_revision_id THEN
    -- Only the migrator-owned finalizer has the app-callable privilege to detach.
    IF CURRENT_USER = 'occ_migrator' AND OLD.live_revision_id IS NOT NULL
      AND NEW.live_revision_id IS NULL AND NEW.phase = OLD.phase
      AND NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at
      AND EXISTS (
        SELECT 1 FROM occ.agents AS agent
        WHERE agent.namespace_id = OLD.namespace_id AND agent.id = OLD.agent_id
          AND agent.status = 'deleting' AND agent.desired_runtime_state = 'stopped'
      ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Repository session live owner can detach only during Agent deletion'
      USING ERRCODE = '55000';
  END IF;
  IF NOT (
    (OLD.phase = 'opening' AND NEW.phase IN ('open', 'closing', 'invalidated'))
    OR (OLD.phase = 'open' AND NEW.phase IN ('closing', 'invalidated'))
    OR (OLD.phase = 'closing' AND NEW.phase IN ('closing', 'disposed', 'invalidated'))
  ) THEN
    RAISE EXCEPTION 'Repository session attempt phase transition is invalid'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_repository_session_withdrawal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  PERFORM 1 FROM occ.namespaces WHERE id = NEW.namespace_id FOR NO KEY UPDATE;
  PERFORM 1 FROM occ.agents
    WHERE namespace_id = NEW.namespace_id AND id = NEW.agent_id FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM occ.controller_work
    WHERE (namespace_id, agent_id, revision_id) =
      (NEW.namespace_id, NEW.agent_id, NEW.revision_id)
      AND agent_target IS NULL AND namespace_target IS NULL
      AND idempotency_key = 'agent_revision:' || NEW.revision_id || ':repository_cleanup:' ||
        encode(sha256(convert_to('removal:' || NEW.revision_id, 'UTF8')), 'hex')
  ) THEN
    RAISE EXCEPTION 'Repository session admission was withdrawn for this revision'
      USING ERRCODE = '23514', CONSTRAINT = 'repository_session_admission_not_withdrawn';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.finalize_agent_deletion_result(
  p_namespace_id text,
  p_agent_id text,
  p_idempotency_key text,
  p_claim_token uuid
) RETURNS TABLE (completed boolean, removed_binding occ.iam_access_bindings, removed_restriction occ.iam_restrictions, tombstone occ.deleted_agents)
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
    RETURN QUERY SELECT false, NULL::occ.iam_access_bindings, NULL::occ.iam_restrictions, NULL::occ.deleted_agents;
    RETURN;
  END IF;

  PERFORM namespace.id FROM occ.namespaces AS namespace
  WHERE namespace.id = p_namespace_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, NULL::occ.iam_access_bindings, NULL::occ.iam_restrictions, NULL::occ.deleted_agents;
    RETURN;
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
    RETURN QUERY SELECT false, NULL::occ.iam_access_bindings, NULL::occ.iam_restrictions, NULL::occ.deleted_agents;
    RETURN;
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
    RETURN QUERY SELECT false, NULL::occ.iam_access_bindings, NULL::occ.iam_restrictions, NULL::occ.deleted_agents;
    RETURN;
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
    RETURN QUERY SELECT NULL::boolean, NULL::occ.iam_access_bindings, NULL::occ.iam_restrictions, NULL::occ.deleted_agents;
    RETURN;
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

  RETURN QUERY DELETE FROM occ.iam_access_bindings AS binding
  WHERE binding.identity_subject_id = v_service_principal_id
    OR (binding.resource_kind = 'agent' AND binding.resource_id = p_agent_id)
    OR (binding.resource_kind = 'agent_revision' AND binding.resource_id IN (
      SELECT revision.id FROM occ.agent_revisions AS revision
      WHERE revision.namespace_id = p_namespace_id AND revision.agent_id = p_agent_id
    )) RETURNING true, binding, NULL::occ.iam_restrictions, NULL::occ.deleted_agents;

  RETURN QUERY DELETE FROM occ.iam_restrictions AS restriction
  WHERE (restriction.resource_kind = 'agent' AND restriction.resource_id = p_agent_id
      AND restriction.action NOT IN ('read_audit','read_audit_content','delete_audit'))
    OR (restriction.resource_kind = 'agent_revision' AND restriction.resource_id IN (
      SELECT revision.id FROM occ.agent_revisions AS revision
      WHERE revision.namespace_id = p_namespace_id AND revision.agent_id = p_agent_id
    )) RETURNING true, NULL::occ.iam_access_bindings, restriction, NULL::occ.deleted_agents;

  DELETE FROM occ.apikey WHERE reference_id = v_service_principal_id;
  DELETE FROM occ.controller_work AS work
  USING occ.agent_provisioning_work AS provisioning
  WHERE work.idempotency_key = provisioning.work_id
    AND provisioning.namespace_id = p_namespace_id
    AND provisioning.agent_id = p_agent_id
    AND work.work_kind = 'provisioning';
  -- Retained revision ownership is part of the deleted Agent's scoped identity.
  INSERT INTO occ.deleted_agent_revisions (namespace_id, agent_id, revision_id)
    SELECT namespace_id, agent_id, id FROM occ.agent_revisions
    WHERE namespace_id = p_namespace_id AND agent_id = p_agent_id;
  DELETE FROM occ.agent_revisions
    WHERE namespace_id = p_namespace_id AND agent_id = p_agent_id;
  DELETE FROM occ.iam_identities
    WHERE id = v_service_principal_id
      AND namespace_id = p_namespace_id
      AND agent_id = p_agent_id
      AND kind = 'service_principal';
  DELETE FROM occ.agents
    WHERE namespace_id = p_namespace_id AND id = p_agent_id;

  RETURN QUERY INSERT INTO occ.deleted_agents AS deleted (agent_id, namespace_id, name, deleted_by_actor_id, deleted_at, audit_disposition)
  VALUES (p_agent_id, p_namespace_id, v_agent_name, v_actor_id, pg_catalog.clock_timestamp(), 'keep')
  RETURNING true, NULL::occ.iam_access_bindings, NULL::occ.iam_restrictions, deleted;

  DELETE FROM occ.controller_work
  WHERE namespace_id = p_namespace_id AND agent_id = p_agent_id;
  RETURN;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.purge_namespace_plugin_releases(p_namespace_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  PERFORM 1 FROM occ.namespaces
    WHERE id = p_namespace_id AND status = 'deleting' AND deleted_at IS NULL
    FOR NO KEY UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM occ.agents WHERE namespace_id = p_namespace_id) THEN
    RAISE EXCEPTION 'plugin release purge requires a deleting Namespace without Agents'
      USING ERRCODE = '23514';
  END IF;
  DELETE FROM occ.plugin_releases WHERE namespace_id = p_namespace_id;
END;
$$;
