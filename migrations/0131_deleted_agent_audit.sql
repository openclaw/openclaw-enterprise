-- Deleted Agent identity, revision ownership, and audit-specific denies survive
-- operational teardown. Existing AccessBindings are still removed by the finalizer.
CREATE TABLE occ.deleted_agent_revisions (
  namespace_id text NOT NULL, agent_id text NOT NULL, revision_id text PRIMARY KEY,
  CONSTRAINT deleted_agent_revision_owner FOREIGN KEY (agent_id) REFERENCES occ.deleted_agents(agent_id)
    DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT deleted_agent_revision_id CHECK (revision_id ~ '^rev_[0-9a-f-]{36}$')
);
--> statement-breakpoint
CREATE INDEX deleted_agent_revisions_owner_idx ON occ.deleted_agent_revisions(namespace_id,agent_id,revision_id);
--> statement-breakpoint
GRANT SELECT ON occ.deleted_agent_revisions TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.hold_deleted_agent(p_namespace_id text,p_agent_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,occ,pg_temp AS $$
BEGIN
  PERFORM agent_id FROM occ.deleted_agents WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id FOR SHARE NOWAIT;
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.hold_deleted_agent(text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.hold_deleted_agent(text,text) TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.iam_restrictions DROP CONSTRAINT iam_restrictions_action_valid,
  ADD CONSTRAINT iam_restrictions_action_valid CHECK (action IN ('create','read','update','delete','deploy','operate','administer','read_logs','manage_policy','read_audit','publish_plugins','read_audit_content','delete_audit'));
--> statement-breakpoint
CREATE FUNCTION occ.finalize_agent_deletion_result(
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
  WHERE namespace.id = p_namespace_id FOR UPDATE;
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
REVOKE ALL ON FUNCTION occ.finalize_agent_deletion_result(text,text,text,uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.finalize_agent_deletion_result(text,text,text,uuid) TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.finalize_agent_deletion(p_namespace_id text, p_agent_id text, p_idempotency_key text, p_claim_token uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp
AS $$ SELECT result.completed FROM occ.finalize_agent_deletion_result(p_namespace_id,p_agent_id,p_idempotency_key,p_claim_token) AS result WHERE (result.removed_binding).id IS NULL AND (result.removed_restriction).id IS NULL $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.resource_belongs_to_namespace(
  checked_namespace_id text,
  checked_resource_kind text,
  checked_resource_id text
) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF checked_namespace_id IS NULL THEN
    RETURN true;
  END IF;
  IF checked_resource_kind = 'installation' THEN
    RETURN false;
  END IF;
  IF checked_resource_id IS NULL THEN
    RETURN true;
  END IF;
  IF checked_resource_kind = 'namespace' THEN
    RETURN checked_resource_id = checked_namespace_id;
  ELSIF checked_resource_kind = 'configuration' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.configurations
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'service_account' THEN
    RETURN checked_resource_id = checked_namespace_id OR EXISTS (
      SELECT 1 FROM occ.service_accounts
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'preset' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.presets
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'credential_source' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.credential_sources
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'sandbox_policy' THEN
    RETURN EXISTS (SELECT 1 FROM occ.sandbox_policies WHERE namespace_id = checked_namespace_id AND id = checked_resource_id);
  ELSIF checked_resource_kind = 'secret' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.secrets
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'agent' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.agents
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    ) OR EXISTS (
      SELECT 1 FROM occ.deleted_agents
      WHERE namespace_id = checked_namespace_id AND agent_id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'agent_revision' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.agent_revisions
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  END IF;
  RETURN false;
END;
$$;
--> statement-breakpoint
-- A new grant on a tombstone can grant only exact audit permissions to a human.
CREATE FUNCTION occ.guard_deleted_agent_binding() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  IF NEW.resource_kind='agent' AND EXISTS (SELECT 1 FROM occ.deleted_agents WHERE agent_id=NEW.resource_id AND (NEW.namespace_id IS NULL OR namespace_id=NEW.namespace_id)) THEN
    PERFORM 1 FROM occ.iam_roles r WHERE r.id=NEW.role_id FOR SHARE;
    IF NEW.namespace_id IS NULL OR NEW.group_subject_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM occ.iam_identities WHERE id=NEW.identity_subject_id AND kind='principal' AND namespace_id IS NULL)
      OR NOT EXISTS (SELECT 1 FROM occ.iam_roles r WHERE r.id=NEW.role_id AND r.namespace_id=NEW.namespace_id AND jsonb_array_length(r.permissions)>0
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r.permissions) permission WHERE permission->>'resourceKind' IS DISTINCT FROM 'agent' OR coalesce(permission->>'action','') NOT IN ('read_audit','read_audit_content','delete_audit'))) THEN
      RAISE EXCEPTION 'deleted Agent bindings require a human and only direct audit permissions' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER deleted_agent_binding_guard BEFORE INSERT OR UPDATE ON occ.iam_access_bindings FOR EACH ROW EXECUTE FUNCTION occ.guard_deleted_agent_binding();
--> statement-breakpoint
CREATE FUNCTION occ.guard_deleted_agent_role() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM occ.iam_access_bindings b JOIN occ.deleted_agents d ON d.agent_id=b.resource_id AND (b.namespace_id IS NULL OR d.namespace_id=b.namespace_id) WHERE b.role_id=OLD.id AND b.resource_kind='agent')
    AND (jsonb_array_length(NEW.permissions)=0 OR EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.permissions) permission WHERE permission->>'resourceKind' IS DISTINCT FROM 'agent' OR coalesce(permission->>'action','') NOT IN ('read_audit','read_audit_content','delete_audit'))) THEN
    RAISE EXCEPTION 'a deleted Agent role may contain only audit permissions' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER deleted_agent_role_guard BEFORE UPDATE OF permissions ON occ.iam_roles FOR EACH ROW EXECUTE FUNCTION occ.guard_deleted_agent_role();
--> statement-breakpoint
ALTER TABLE occ.deleted_agents DROP CONSTRAINT deleted_agents_audit_disposition_check,
  ADD CONSTRAINT deleted_agents_audit_disposition_check CHECK (audit_disposition IN ('keep','delete_requested','deleted'));
--> statement-breakpoint
CREATE TABLE occ.agent_audit_deletion_jobs (
  namespace_id text NOT NULL, agent_id text PRIMARY KEY REFERENCES occ.deleted_agents(agent_id),
  requested_by text NOT NULL, policy_version uuid NOT NULL, requested_at timestamptz NOT NULL DEFAULT clock_timestamp(), completed_at timestamptz,
  CHECK (completed_at IS NULL OR completed_at >= requested_at)
);
--> statement-breakpoint
GRANT SELECT ON occ.agent_audit_deletion_jobs TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.request_agent_audit_deletion(p_namespace_id text,p_agent_id text,p_actor_id text) RETURNS occ.agent_audit_deletion_jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,occ,pg_temp AS $$
DECLARE result occ.agent_audit_deletion_jobs; v_policy_version uuid;
BEGIN
  SELECT version INTO v_policy_version FROM occ.installation_audit_capture_policy WHERE allow_audit_deletion FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Installation policy does not allow audit deletion' USING ERRCODE='23514';
  END IF;
  UPDATE occ.deleted_agents SET audit_disposition='delete_requested'
    WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id AND audit_disposition='keep';
  IF NOT FOUND AND NOT EXISTS (SELECT 1 FROM occ.deleted_agents WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id AND audit_disposition IN ('delete_requested','deleted')) THEN
    RAISE EXCEPTION 'deleted Agent is unavailable' USING ERRCODE='23514';
  END IF;
  INSERT INTO occ.agent_audit_deletion_jobs(namespace_id,agent_id,requested_by,policy_version) VALUES(p_namespace_id,p_agent_id,p_actor_id,v_policy_version)
    ON CONFLICT (agent_id) DO NOTHING;
  SELECT * INTO STRICT result FROM occ.agent_audit_deletion_jobs WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id;
  RETURN result;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.request_agent_audit_deletion(text,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.request_agent_audit_deletion(text,text,text) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.audit_agent_owner(p_namespace_id text,p_kind text,p_resource_id text,p_details jsonb) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog,occ,pg_temp AS $$
  SELECT CASE WHEN p_kind='agent' THEN p_resource_id WHEN p_kind='agent_revision' THEN
    coalesce((SELECT r.agent_id FROM occ.agent_revisions r WHERE r.namespace_id=p_namespace_id AND r.id=p_resource_id),
             (SELECT r.agent_id FROM occ.deleted_agent_revisions r WHERE r.namespace_id=p_namespace_id AND r.revision_id=p_resource_id), p_details->>'agentId') END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.audit_agent_owner(text,text,text,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.audit_agent_owner(text,text,text,jsonb) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_purged_agent_audit() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE target text;
BEGIN
  target := occ.audit_agent_owner(NEW.namespace_id,NEW.resource_kind,NEW.resource_id,NEW.details);
  IF target IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('occ-agent-audit-purge:'||target,0));
    IF EXISTS (SELECT 1 FROM occ.deleted_agents WHERE agent_id=target AND namespace_id=NEW.namespace_id AND audit_disposition IN ('delete_requested','deleted')) THEN RETURN NULL; END IF;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_00_purged_agent_guard BEFORE INSERT ON occ.audit_events FOR EACH ROW EXECUTE FUNCTION occ.guard_purged_agent_audit();
--> statement-breakpoint
CREATE FUNCTION occ.purge_agent_audit_batch(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE job occ.agent_audit_deletion_jobs; ids text[]; removed integer;
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid purge batch'; END IF;
  SELECT * INTO job FROM occ.agent_audit_deletion_jobs WHERE completed_at IS NULL ORDER BY requested_at,agent_id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('occ-agent-audit-purge:'||job.agent_id,0));
  SELECT array_agg(id) INTO ids FROM (SELECT e.id FROM occ.audit_events e WHERE e.namespace_id=job.namespace_id AND
    ((e.resource_kind='agent' AND e.resource_id=job.agent_id) OR (e.resource_kind='agent_revision' AND
      coalesce((SELECT r.agent_id FROM occ.deleted_agent_revisions r WHERE r.namespace_id=job.namespace_id AND r.revision_id=e.resource_id),e.details->>'agentId')=job.agent_id))
    ORDER BY e.occurred_at,e.id LIMIT p_limit FOR UPDATE OF e) due;
  IF ids IS NOT NULL THEN
    DELETE FROM occ.audit_content_payloads p USING occ.audit_content_descriptors d WHERE d.event_id=ANY(ids) AND p.ref=d.ref;
    DELETE FROM occ.audit_content_descriptors WHERE event_id=ANY(ids);
    PERFORM set_config('occ.audit_retention_delete','on',true);
    DELETE FROM occ.audit_events WHERE id=ANY(ids);
    GET DIAGNOSTICS removed=ROW_COUNT;
    PERFORM set_config('occ.audit_retention_delete','off',true);
    RETURN removed;
  END IF;
  UPDATE occ.deleted_agents SET audit_disposition='deleted' WHERE namespace_id=job.namespace_id AND agent_id=job.agent_id;
  UPDATE occ.agent_audit_deletion_jobs SET completed_at=clock_timestamp() WHERE agent_id=job.agent_id;
  RETURN 0;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.purge_agent_audit_batch(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.purge_agent_audit_batch(integer) TO occ_app;
