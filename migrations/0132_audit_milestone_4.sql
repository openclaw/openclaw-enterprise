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
-- Absence of a policy is disabled. Enabling requires explicit bounds and never
-- changes the Installation's existing metadata-recording default.
CREATE TABLE occ.installation_audit_capture_policy (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id),
  version uuid NOT NULL,
  enabled boolean NOT NULL,
  allow_namespace_override boolean NOT NULL,
  allow_audit_deletion boolean NOT NULL,
  content_retention_days integer,
  max_item_bytes integer,
  capacity_bytes bigint,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT installation_audit_capture_bounds CHECK (
    (NOT enabled AND content_retention_days IS NULL AND max_item_bytes IS NULL AND capacity_bytes IS NULL)
    OR (enabled AND content_retention_days IS NOT NULL AND max_item_bytes IS NOT NULL AND capacity_bytes IS NOT NULL
      AND content_retention_days BETWEEN 1 AND 3652424
      AND max_item_bytes BETWEEN 1 AND 8388608
      AND capacity_bytes BETWEEN max_item_bytes + 28 AND 9007199254740991
      AND updated_at + make_interval(days => content_retention_days) < '10000-01-01'::timestamptz)
  ),
  CONSTRAINT installation_audit_capture_time CHECK (isfinite(updated_at))
);
--> statement-breakpoint
CREATE TABLE occ.namespace_audit_capture_policy (
  namespace_id text PRIMARY KEY REFERENCES occ.namespaces(id) ON DELETE CASCADE,
  installation_id text NOT NULL REFERENCES occ.installation(id),
  version uuid NOT NULL,
  enabled boolean NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
-- Policy mutations and payload inserts serialize on a policy-only advisory lock.
-- The lock exists even before the first Namespace override row does; no business
-- Namespace/Agent row is locked by the background writer.
CREATE FUNCTION occ.lock_namespace_audit_capture_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_installation text; v_namespace text;
BEGIN
  IF TG_OP = 'DELETE' THEN v_installation := OLD.installation_id; v_namespace := OLD.namespace_id;
  ELSE v_installation := NEW.installation_id; v_namespace := NEW.namespace_id; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.installation_id <> OLD.installation_id OR NEW.namespace_id <> OLD.namespace_id) THEN
    RAISE EXCEPTION 'audit policy scope is immutable' USING ERRCODE='P0001';
  END IF;
  PERFORM 1 FROM occ.installation_audit_capture_policy WHERE installation_id=v_installation FOR SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('occ.audit-content-policy:' || v_installation || ':' || v_namespace, 0));
  IF TG_OP='UPDATE' AND NEW.enabled IS DISTINCT FROM OLD.enabled AND NEW.version=OLD.version THEN
    RAISE EXCEPTION 'audit policy change requires a new version' USING ERRCODE='P0001';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
--> statement-breakpoint
CREATE TRIGGER namespace_audit_capture_policy_lock BEFORE INSERT OR UPDATE OR DELETE ON occ.namespace_audit_capture_policy
  FOR EACH ROW EXECUTE FUNCTION occ.lock_namespace_audit_capture_policy();
--> statement-breakpoint
CREATE FUNCTION occ.require_installation_audit_capture_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ROW(NEW.enabled,NEW.allow_namespace_override,NEW.allow_audit_deletion,NEW.content_retention_days,NEW.max_item_bytes,NEW.capacity_bytes)
    IS DISTINCT FROM ROW(OLD.enabled,OLD.allow_namespace_override,OLD.allow_audit_deletion,OLD.content_retention_days,OLD.max_item_bytes,OLD.capacity_bytes)
    AND NEW.version=OLD.version THEN RAISE EXCEPTION 'audit policy change requires a new version' USING ERRCODE='P0001'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER installation_audit_capture_version BEFORE UPDATE ON occ.installation_audit_capture_policy
  FOR EACH ROW EXECUTE FUNCTION occ.require_installation_audit_capture_version();
--> statement-breakpoint
CREATE TABLE occ.audit_content_usage (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id),
  used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0)
);
--> statement-breakpoint
CREATE TABLE occ.audit_content_descriptors (
  event_id text NOT NULL REFERENCES occ.audit_events(id),
  ordinal smallint NOT NULL CHECK (ordinal BETWEEN 0 AND 15),
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('message_input','message_output','http_message_list','model_request','model_response','model_error','tool_arguments','tool_result','review_explanation','channel_message_edit','attachment_details')),
  original_status text NOT NULL CHECK (original_status IN ('captured','truncated','redacted','disabled','unavailable')),
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 100),
  ref uuid UNIQUE,
  expires_at timestamptz,
  removed_at timestamptz,
  removal_reason text CHECK (removal_reason IN ('expired','deleted')),
  PRIMARY KEY (event_id, ordinal),
  CONSTRAINT audit_content_descriptor_reference CHECK (
    (original_status IN ('captured','truncated') AND ref IS NOT NULL AND expires_at IS NOT NULL)
    OR (original_status = 'redacted' AND ((ref IS NULL AND expires_at IS NULL) OR (ref IS NOT NULL AND expires_at IS NOT NULL)))
    OR (original_status IN ('disabled','unavailable') AND ref IS NULL AND expires_at IS NULL)
  ),
  CONSTRAINT audit_content_descriptor_removal CHECK ((removed_at IS NULL) = (removal_reason IS NULL)),
  CONSTRAINT audit_content_descriptor_expiry CHECK (expires_at IS NULL OR (isfinite(expires_at) AND expires_at < '10000-01-01'::timestamptz))
);
--> statement-breakpoint
CREATE INDEX audit_content_descriptors_expiry_idx ON occ.audit_content_descriptors (expires_at, event_id, ordinal)
  WHERE ref IS NOT NULL AND removed_at IS NULL;
--> statement-breakpoint
CREATE TABLE occ.audit_content_payloads (
  ref uuid PRIMARY KEY REFERENCES occ.audit_content_descriptors(ref),
  installation_id text NOT NULL REFERENCES occ.installation(id),
  key_id text NOT NULL CHECK (length(key_id) BETWEEN 1 AND 100),
  media_type text NOT NULL CHECK (media_type IN ('text/plain','application/json')),
  sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 28 AND 8388636),
  stored_bytes integer GENERATED ALWAYS AS (octet_length(sealed)) STORED
);
--> statement-breakpoint
CREATE FUNCTION occ.audit_content_reserve_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_capacity bigint; v_max_item integer; v_days integer; v_allow_override boolean; v_namespace text; v_agent text; v_expiry timestamptz; v_status text; v_version text; v_descriptor_version text; v_override_version text; v_override_enabled boolean;
BEGIN
  SELECT policy.capacity_bytes, policy.max_item_bytes, policy.content_retention_days, policy.allow_namespace_override, policy.version::text
  INTO v_capacity, v_max_item, v_days, v_allow_override, v_version
  FROM occ.installation_audit_capture_policy policy
  WHERE policy.installation_id = NEW.installation_id AND policy.enabled FOR SHARE;
  IF v_capacity IS NULL THEN RAISE EXCEPTION 'audit content capture disabled' USING ERRCODE = 'P0001'; END IF;
  SELECT descriptor.namespace_id, descriptor.agent_id, descriptor.expires_at, descriptor.original_status, descriptor.policy_version
  INTO v_namespace, v_agent, v_expiry, v_status, v_descriptor_version
  FROM occ.audit_content_descriptors descriptor JOIN occ.audit_events event ON event.id = descriptor.event_id
  WHERE descriptor.ref = NEW.ref AND descriptor.removed_at IS NULL
    AND event.namespace_id = descriptor.namespace_id AND event.resource_kind = 'agent' AND event.resource_id = descriptor.agent_id
  FOR SHARE OF descriptor;
  IF v_namespace IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('occ.audit-content-policy:' || NEW.installation_id || ':' || v_namespace, 0));
    IF v_allow_override THEN
      SELECT n.version::text,n.enabled INTO v_override_version,v_override_enabled FROM occ.namespace_audit_capture_policy n
        WHERE n.installation_id=NEW.installation_id AND n.namespace_id=v_namespace;
      IF v_override_version IS NOT NULL THEN v_version := v_version || '.' || v_override_version; END IF;
    END IF;
  END IF;
  IF v_namespace IS NULL OR v_status NOT IN ('captured','truncated','redacted') OR v_expiry <= clock_timestamp()
    OR v_expiry > clock_timestamp() + make_interval(secs => v_days::double precision * 86400 + 60) OR octet_length(NEW.sealed) > v_max_item + 28
    OR v_override_enabled IS FALSE OR v_descriptor_version IS DISTINCT FROM v_version THEN
    RAISE EXCEPTION 'audit content policy or scope mismatch' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO occ.audit_content_usage (installation_id, used_bytes) VALUES (NEW.installation_id, 0)
    ON CONFLICT (installation_id) DO NOTHING;
  UPDATE occ.audit_content_usage SET used_bytes = used_bytes + octet_length(NEW.sealed)
    WHERE installation_id = NEW.installation_id AND used_bytes + octet_length(NEW.sealed) <= v_capacity;
  IF NOT FOUND THEN RAISE EXCEPTION 'audit content capacity exceeded' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_content_capacity AFTER INSERT ON occ.audit_content_payloads
  FOR EACH ROW EXECUTE FUNCTION occ.audit_content_reserve_capacity();
--> statement-breakpoint
CREATE FUNCTION occ.audit_content_release_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  UPDATE occ.audit_content_usage SET used_bytes = used_bytes - OLD.stored_bytes WHERE installation_id = OLD.installation_id;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_content_capacity_release AFTER DELETE ON occ.audit_content_payloads
  FOR EACH ROW EXECUTE FUNCTION occ.audit_content_release_capacity();
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON occ.installation_audit_capture_policy, occ.namespace_audit_capture_policy TO occ_app;
--> statement-breakpoint
GRANT SELECT ON occ.audit_content_usage TO occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.audit_content_descriptors, occ.audit_content_payloads TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.expire_audit_content(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  WITH due AS MATERIALIZED (
    SELECT event_id, ordinal, ref FROM occ.audit_content_descriptors
    WHERE expires_at <= clock_timestamp() AND ref IS NOT NULL AND removed_at IS NULL
    ORDER BY expires_at, event_id, ordinal LIMIT p_limit FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM occ.audit_content_payloads payload USING due WHERE payload.ref = due.ref RETURNING payload.ref
  )
  UPDATE occ.audit_content_descriptors descriptor SET removed_at = clock_timestamp(), removal_reason = 'expired'
    FROM due WHERE descriptor.event_id = due.event_id AND descriptor.ordinal = due.ordinal;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.expire_audit_content(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.expire_audit_content(integer) TO occ_app;
--> statement-breakpoint
-- Metadata and descriptors share the pre-existing metadata budget. Payload
-- ciphertext has its own separately configured quota; work State and tombstones
-- are business records and must never be gated by this budget.
CREATE FUNCTION occ.audit_metadata_used_bytes() RETURNS bigint
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_total_relation_size('occ.audit_events'::regclass) + pg_total_relation_size('occ.audit_content_descriptors'::regclass)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.audit_metadata_used_bytes() FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.audit_metadata_used_bytes() TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.control_plane_audit_capacity_available() RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN occ.audit_metadata_used_bytes() < occ.control_plane_audit_max_bytes();
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_audit_append_headroom() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF occ.audit_metadata_used_bytes() >= occ.control_plane_audit_max_bytes() * TG_ARGV[0]::integer / 100 THEN
    RAISE EXCEPTION 'Audit storage headroom for this source reached' USING ERRCODE = '53400', CONSTRAINT = TG_ARGV[1];
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER control_plane_audit_append_limits ON occ.audit_events;
--> statement-breakpoint
DROP TRIGGER audit_runtime_and_chat_append_limits ON occ.audit_events;
--> statement-breakpoint
CREATE TRIGGER audit_all_append_limits BEFORE INSERT ON occ.audit_events FOR EACH ROW
  EXECUTE FUNCTION occ.guard_control_plane_audit_append();
--> statement-breakpoint
DROP TRIGGER gateway_runtime_audit_headroom ON occ.audit_events;
--> statement-breakpoint
CREATE TRIGGER gateway_runtime_audit_headroom
BEFORE INSERT ON occ.audit_events FOR EACH ROW
WHEN (NEW.kind = 'runtime_activity' AND (
  NEW.details->>'runtimeSource' IN ('openclaw', 'codex')
  OR NEW.details->'__occAuditMetadata'->>'source' IN ('openclaw', 'codex')
))
EXECUTE FUNCTION occ.guard_audit_append_headroom('90', 'gateway_runtime_audit_capacity');
--> statement-breakpoint
CREATE TRIGGER audit_content_descriptor_headroom BEFORE INSERT ON occ.audit_content_descriptors FOR EACH ROW
  EXECUTE FUNCTION occ.guard_audit_append_headroom('90', 'audit_content_descriptor_capacity');
--> statement-breakpoint
CREATE INDEX audit_events_retention_idx ON occ.audit_events (occurred_at, id);
--> statement-breakpoint
-- No row means indefinite metadata retention, preserving existing installations.
CREATE TABLE occ.audit_metadata_retention_policy (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id), version uuid NOT NULL,
  retention_days integer NOT NULL CHECK (retention_days BETWEEN 1 AND 3652424),
  updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT audit_metadata_retention_time CHECK (isfinite(updated_at) AND updated_at + make_interval(days => retention_days) < '10000-01-01'::timestamptz)
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON occ.audit_metadata_retention_policy TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.expire_audit_metadata(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_days integer; v_ids text[]; v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  SELECT retention_days INTO v_days FROM occ.audit_metadata_retention_policy LIMIT 1;
  IF v_days IS NULL THEN RETURN 0; END IF;
  SELECT array_agg(id) INTO v_ids FROM (
    SELECT event.id FROM occ.audit_events event
    WHERE event.occurred_at < clock_timestamp() - make_interval(days => v_days)
      AND NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
        WHERE descriptor.event_id = event.id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
          AND descriptor.expires_at > clock_timestamp())
    ORDER BY event.occurred_at, event.id LIMIT p_limit FOR UPDATE OF event SKIP LOCKED
  ) due;
  IF v_ids IS NULL THEN RETURN 0; END IF;
  -- Re-check after holding FOR UPDATE locks on audit_events so a concurrent
  -- content attachment that committed before the lock is never deleted.
  SELECT array_agg(id) INTO v_ids FROM unnest(v_ids) AS id
  WHERE NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
    WHERE descriptor.event_id = id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
      AND descriptor.expires_at > clock_timestamp());
  IF v_ids IS NULL THEN RETURN 0; END IF;
  -- Lock descriptors before payloads to match expire_audit_content lock order.
  PERFORM 1 FROM occ.audit_content_descriptors
    WHERE event_id = ANY(v_ids) ORDER BY event_id, ordinal FOR UPDATE;
  DELETE FROM occ.audit_content_payloads payload USING occ.audit_content_descriptors descriptor
    WHERE payload.ref = descriptor.ref AND descriptor.event_id = ANY(v_ids);
  DELETE FROM occ.audit_content_descriptors WHERE event_id = ANY(v_ids);
  PERFORM set_config('occ.audit_retention_delete', 'on', true);
  DELETE FROM occ.audit_events WHERE id = ANY(v_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('occ.audit_retention_delete', 'off', true);
  RETURN v_count;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.expire_audit_metadata(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.expire_audit_metadata(integer) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.hold_audit_event(p_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  PERFORM 1 FROM occ.audit_events WHERE id = p_id FOR KEY SHARE;
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.hold_audit_event(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.hold_audit_event(text) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_audit_event_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('occ.audit_retention_delete', true) = 'on'
     AND current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = TG_RELID)) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_events is immutable' USING ERRCODE = '55000';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_audit_event_mutation() FROM PUBLIC, occ_app;
--> statement-breakpoint
DROP TRIGGER audit_events_are_append_only ON occ.audit_events;
--> statement-breakpoint
CREATE TRIGGER audit_events_are_append_only BEFORE UPDATE OR DELETE ON occ.audit_events
  FOR EACH ROW EXECUTE FUNCTION occ.guard_audit_event_mutation();
--> statement-breakpoint
CREATE TABLE occ.deleted_agents (
  agent_id text PRIMARY KEY, namespace_id text NOT NULL, name text NOT NULL,
  deleted_by_actor_id text NOT NULL, deleted_at timestamptz NOT NULL,
  audit_disposition text NOT NULL DEFAULT 'keep' CONSTRAINT deleted_agents_audit_disposition_check CHECK (audit_disposition IN ('keep','delete_requested','deleted')),
  audit_history_coverage text NOT NULL DEFAULT 'complete' CONSTRAINT deleted_agent_audit_history_coverage CHECK (audit_history_coverage IN ('complete','legacy_incomplete'))
);
--> statement-breakpoint
CREATE INDEX deleted_agents_namespace_time_idx ON occ.deleted_agents (namespace_id, deleted_at DESC, agent_id);
--> statement-breakpoint
GRANT SELECT ON occ.deleted_agents TO occ_app;
--> statement-breakpoint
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
CREATE FUNCTION occ.hold_deleted_agent_audit(p_namespace_id text,p_agent_id text,p_mode text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
BEGIN
  IF p_mode='evidence' THEN
    PERFORM agent_id FROM occ.deleted_agents WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id AND audit_disposition='keep' FOR SHARE NOWAIT;
  ELSIF p_mode='purge_request' THEN
    PERFORM agent_id FROM occ.deleted_agents WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id FOR UPDATE;
  ELSIF p_mode='purge_status' THEN
    PERFORM agent_id FROM occ.deleted_agents WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id FOR SHARE;
  ELSE RAISE EXCEPTION 'invalid audit resource lock mode'; END IF;
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.hold_deleted_agent_audit(text,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.hold_deleted_agent_audit(text,text,text) TO occ_app;
--> statement-breakpoint
CREATE TABLE occ.agent_audit_deletion_jobs (
  namespace_id text NOT NULL, agent_id text PRIMARY KEY REFERENCES occ.deleted_agents(agent_id),
  requested_by text NOT NULL, policy_version uuid NOT NULL, requested_at timestamptz NOT NULL DEFAULT clock_timestamp(), completed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  blocked_reason text CONSTRAINT audit_deletion_job_blocked_reason CHECK (blocked_reason IS NULL OR blocked_reason='LEGACY_HISTORY_INCOMPLETE'),
  previously_reported_completed_at timestamptz,
  CONSTRAINT agent_audit_deletion_jobs_check CHECK (completed_at IS NULL OR completed_at >= requested_at)
);
--> statement-breakpoint
CREATE INDEX agent_audit_deletion_jobs_due_idx ON occ.agent_audit_deletion_jobs(next_attempt_at,requested_at,agent_id) WHERE completed_at IS NULL AND blocked_reason IS NULL;
--> statement-breakpoint
GRANT SELECT ON occ.agent_audit_deletion_jobs TO occ_app;
--> statement-breakpoint
CREATE INDEX audit_events_agent_purge_idx ON occ.audit_events(namespace_id,resource_kind,resource_id,occurred_at,id) WHERE resource_kind IN ('agent','agent_revision');
--> statement-breakpoint
CREATE FUNCTION occ.request_agent_audit_deletion(p_namespace_id text,p_agent_id text,p_actor_id text) RETURNS occ.agent_audit_deletion_jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE result occ.agent_audit_deletion_jobs; v_policy_version uuid;
BEGIN
  SELECT version INTO v_policy_version FROM occ.installation_audit_capture_policy WHERE allow_audit_deletion FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Installation policy does not allow audit deletion' USING ERRCODE='23514'; END IF;
  PERFORM agent_id FROM occ.deleted_agents WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id AND audit_history_coverage='complete' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'deleted Agent audit history cannot be completely verified' USING ERRCODE='23514'; END IF;
  UPDATE occ.deleted_agents SET audit_disposition='delete_requested' WHERE namespace_id=p_namespace_id AND agent_id=p_agent_id AND audit_disposition='keep';
  INSERT INTO occ.agent_audit_deletion_jobs(namespace_id,agent_id,requested_by,policy_version) VALUES(p_namespace_id,p_agent_id,p_actor_id,v_policy_version) ON CONFLICT(agent_id) DO NOTHING;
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
  SELECT * INTO job FROM occ.agent_audit_deletion_jobs WHERE completed_at IS NULL AND blocked_reason IS NULL AND next_attempt_at<=clock_timestamp()
    ORDER BY next_attempt_at,requested_at,agent_id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('occ-agent-audit-purge:'||job.agent_id,0)) THEN
    UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp()+interval '1 second' WHERE agent_id=job.agent_id; RETURN -1;
  END IF;
  BEGIN
    SELECT array_agg(id) INTO ids FROM (SELECT e.id FROM occ.audit_events e WHERE e.namespace_id=job.namespace_id AND
      ((e.resource_kind='agent' AND e.resource_id=job.agent_id) OR (e.resource_kind='agent_revision' AND
        coalesce((SELECT r.agent_id FROM occ.deleted_agent_revisions r WHERE r.namespace_id=job.namespace_id AND r.revision_id=e.resource_id),e.details->>'agentId')=job.agent_id))
      ORDER BY e.occurred_at,e.id LIMIT p_limit FOR UPDATE OF e SKIP LOCKED) due;
    IF ids IS NOT NULL THEN
      -- Lock descriptors before payloads to match expire_audit_content lock order.
      PERFORM 1 FROM occ.audit_content_descriptors WHERE event_id=ANY(ids) ORDER BY event_id,ordinal FOR UPDATE;
      DELETE FROM occ.audit_content_payloads p USING occ.audit_content_descriptors d WHERE d.event_id=ANY(ids) AND p.ref=d.ref;
      DELETE FROM occ.audit_content_descriptors WHERE event_id=ANY(ids);
      PERFORM set_config('occ.audit_retention_delete','on',true);
      DELETE FROM occ.audit_events WHERE id=ANY(ids); GET DIAGNOSTICS removed=ROW_COUNT;
      PERFORM set_config('occ.audit_retention_delete','off',true);
      UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp() WHERE agent_id=job.agent_id;
      RETURN removed;
    END IF;
    IF EXISTS(SELECT 1 FROM occ.audit_events e WHERE e.namespace_id=job.namespace_id AND
      ((e.resource_kind='agent' AND e.resource_id=job.agent_id) OR (e.resource_kind='agent_revision' AND
        coalesce((SELECT r.agent_id FROM occ.deleted_agent_revisions r WHERE r.namespace_id=job.namespace_id AND r.revision_id=e.resource_id),e.details->>'agentId')=job.agent_id))) THEN
      UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp()+interval '1 second' WHERE agent_id=job.agent_id; RETURN -1;
    END IF;
    UPDATE occ.deleted_agents SET audit_disposition='deleted' WHERE namespace_id=job.namespace_id AND agent_id=job.agent_id;
    UPDATE occ.agent_audit_deletion_jobs SET completed_at=clock_timestamp() WHERE agent_id=job.agent_id;
    RETURN 0;
  EXCEPTION WHEN lock_not_available OR query_canceled THEN
    UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp()+interval '1 second' WHERE agent_id=job.agent_id; RETURN -1;
  WHEN OTHERS THEN
    UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp()+interval '1 second' WHERE agent_id=job.agent_id; RETURN -2;
  END;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.purge_agent_audit_batch(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.purge_agent_audit_batch(integer) TO occ_app;
