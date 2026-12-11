-- Retain only a digest when contradictory review evidence must continue to hide a reason.
CREATE TABLE occ.audit_review_withholding (
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  identity_sha256 text NOT NULL CHECK (identity_sha256 ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (namespace_id,agent_id,identity_sha256)
);
--> statement-breakpoint
REVOKE ALL ON occ.audit_review_withholding FROM PUBLIC,occ_app;
--> statement-breakpoint
GRANT SELECT ON occ.audit_review_withholding TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.audit_review_identity(p_details jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog,pg_temp AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(p_details->>'agentRevisionId',p_details->>'approvalId',p_details->>'runtimeSource',p_details->>'sessionId',p_details->>'turnId',p_details->>'toolCallId',p_details->>'toolName')::text,'UTF8')),'hex')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.audit_review_identity(jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.audit_review_identity(jsonb) TO occ_app;
--> statement-breakpoint
-- Use the same conflict rule for existing history and new evidence. Keep the
-- revision and approval columns visible so single-review checks use audit_events_auto_review_idx.
CREATE VIEW occ.audit_review_conflicts AS
SELECT namespace_id, resource_id, revision, approval, identity_sha256 FROM (
  SELECT namespace_id, resource_id, details->>'agentRevisionId' AS revision,
    details->>'approvalId' AS approval, occ.audit_review_identity(details) AS identity_sha256,
    count(*) FILTER (WHERE action='openclaw.runtime.approval.resolved') AS verdicts,
    count(DISTINCT ROW(details->>'transcriptMessageId',details->>'reviewStatus'))
      FILTER (WHERE action='openclaw.runtime.tool_content.linked') AS links,
    min(details->>'reviewStatus') FILTER (WHERE action='openclaw.runtime.tool_content.linked') AS status,
    min(CASE details->>'decision' WHEN 'allow-once' THEN 'approved' WHEN 'deny' THEN 'denied'
        WHEN 'expired' THEN 'timed_out' WHEN 'cancelled' THEN 'aborted' END)
      FILTER (WHERE action='openclaw.runtime.approval.resolved') AS expected
  FROM occ.audit_events
  WHERE namespace_id IS NOT NULL AND resource_kind='agent' AND kind='runtime_activity' AND (
    (action='openclaw.runtime.approval.resolved' AND details->>'observedBy'='runtime' AND details->>'reviewerType'='auto')
    OR (action='openclaw.runtime.tool_content.linked' AND details->>'contentKind'='classifierReason')
  )
    AND details ?& ARRAY['agentRevisionId','approvalId','runtimeSource','sessionId','turnId','toolCallId','toolName']
  GROUP BY namespace_id, resource_id, revision, approval, identity_sha256
) reviews
WHERE verdicts>1 OR links>1 OR status='conflict' OR (verdicts>0 AND links>0 AND status IS DISTINCT FROM expected);
--> statement-breakpoint
REVOKE ALL ON occ.audit_review_conflicts FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_audit_review_withholding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE identity text := occ.audit_review_identity(NEW.details);
BEGIN
  -- Serialize observations of one review even if two transactions each see
  -- their own first verdict. Re-read after locking under READ COMMITTED.
  PERFORM pg_advisory_xact_lock(hashtextextended('occ.audit-review:'||NEW.namespace_id||':'||NEW.resource_id||':'||identity,0));
  INSERT INTO occ.audit_review_withholding(namespace_id,agent_id,identity_sha256)
    SELECT namespace_id,resource_id,identity_sha256 FROM occ.audit_review_conflicts
    WHERE namespace_id=NEW.namespace_id AND resource_id=NEW.resource_id
      AND revision=NEW.details->>'agentRevisionId' AND approval=NEW.details->>'approvalId'
      AND identity_sha256=identity
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_audit_review_withholding() FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE TRIGGER audit_review_withholding AFTER INSERT ON occ.audit_events
FOR EACH ROW WHEN (NEW.resource_kind='agent' AND NEW.kind='runtime_activity' AND (
    (NEW.action='openclaw.runtime.approval.resolved' AND NEW.details->>'observedBy'='runtime' AND NEW.details->>'reviewerType'='auto')
    OR (NEW.action='openclaw.runtime.tool_content.linked' AND NEW.details->>'contentKind'='classifierReason')
  ))
EXECUTE FUNCTION occ.guard_audit_review_withholding();
--> statement-breakpoint
INSERT INTO occ.audit_review_withholding(namespace_id,agent_id,identity_sha256)
  SELECT namespace_id,resource_id,identity_sha256 FROM occ.audit_review_conflicts;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.purge_agent_audit_batch(p_limit integer) RETURNS integer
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
    -- Ordinary expiry must not clear a conflict. Once the Agent's evidence is
    -- inaccessible and exhausted, clear its withholding records in bounded batches.
    DELETE FROM occ.audit_review_withholding hidden
      WHERE hidden.namespace_id=job.namespace_id AND hidden.agent_id=job.agent_id
        AND hidden.identity_sha256 IN (
          SELECT w.identity_sha256 FROM occ.audit_review_withholding w
          WHERE w.namespace_id=job.namespace_id AND w.agent_id=job.agent_id
          ORDER BY w.identity_sha256 LIMIT p_limit
        );
    GET DIAGNOSTICS removed=ROW_COUNT;
    IF removed>0 THEN
      UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp() WHERE agent_id=job.agent_id;
      RETURN removed;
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
-- Preserve the version when an Installation returns to indefinite retention,
-- cap finite retention so expiry timestamp subtraction cannot underflow, and
-- revoke unused DELETE permission from the application role.
ALTER TABLE occ.audit_metadata_retention_policy ALTER COLUMN retention_days DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE occ.audit_metadata_retention_policy DROP CONSTRAINT audit_metadata_retention_policy_retention_days_check;
--> statement-breakpoint
ALTER TABLE occ.audit_metadata_retention_policy DROP CONSTRAINT audit_metadata_retention_time;
--> statement-breakpoint
ALTER TABLE occ.audit_metadata_retention_policy ADD CONSTRAINT audit_metadata_retention_policy_retention_days_check CHECK (retention_days IS NULL OR retention_days BETWEEN 1 AND 36500);
--> statement-breakpoint
REVOKE DELETE ON occ.audit_metadata_retention_policy FROM occ_app;
--> statement-breakpoint
-- A stable cutoff lets both expiry scans use their time indexes even when
-- nothing is due.
CREATE OR REPLACE FUNCTION occ.expire_audit_content(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  WITH due AS MATERIALIZED (
    SELECT event_id, ordinal, ref FROM occ.audit_content_descriptors
    WHERE expires_at <= statement_timestamp() AND ref IS NOT NULL AND removed_at IS NULL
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
CREATE OR REPLACE FUNCTION occ.expire_audit_metadata(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_days integer; v_ids text[]; v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  -- Keep the selected policy current until this bounded batch commits.
  SELECT retention_days INTO v_days FROM occ.audit_metadata_retention_policy FOR SHARE;
  IF v_days IS NULL THEN RETURN 0; END IF;
  SELECT array_agg(id) INTO v_ids FROM (
    SELECT event.id FROM occ.audit_events event
    WHERE event.occurred_at < statement_timestamp() - make_interval(days => v_days)
      AND NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
        WHERE descriptor.event_id = event.id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
          AND descriptor.expires_at > statement_timestamp())
    ORDER BY event.occurred_at, event.id LIMIT p_limit FOR UPDATE OF event SKIP LOCKED
  ) due;
  IF v_ids IS NULL THEN RETURN 0; END IF;
  -- Re-check after holding FOR UPDATE locks on audit_events so a concurrent
  -- content attachment that committed before the lock is never deleted.
  SELECT array_agg(id) INTO v_ids FROM unnest(v_ids) AS id
  WHERE NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
    WHERE descriptor.event_id = id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
      AND descriptor.expires_at > statement_timestamp());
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
-- Reserve 1% for retention receipts. For small budgets target 32 KiB (four
-- standard pages), rounded up to a whole percent, within the final 10%.
-- Keep this inspection helper lock-free so callers never block audit writers.
CREATE OR REPLACE FUNCTION occ.control_plane_audit_capacity_available() RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  budget bigint := occ.control_plane_audit_max_bytes();
  ordinary_percent integer := greatest(90, 100 - ceil(32768.0 * 100 / budget)::integer);
BEGIN
  RETURN occ.audit_metadata_used_bytes() < budget * ordinary_percent / 100;
END $$;
--> statement-breakpoint
-- Descriptors share physical pages in the budget, but skip the event guard.
-- Coordinate their separate 90% check with event admissions on small budgets.
CREATE OR REPLACE FUNCTION occ.guard_audit_append_headroom() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE budget bigint := occ.control_plane_audit_max_bytes();
BEGIN
  IF TG_TABLE_NAME = 'audit_content_descriptors' AND budget / 100 < 32768 THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('occ-audit-capacity', 0));
  END IF;
  IF occ.audit_metadata_used_bytes() >= budget * TG_ARGV[0]::integer / 100 THEN
    RAISE EXCEPTION 'Audit storage headroom for this source reached' USING ERRCODE = '53400', CONSTRAINT = TG_ARGV[1];
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_control_plane_audit_append() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  budget bigint;
  ordinary_percent integer;
  ordinary_limit bigint;
  used bigint;
  doomed_runtime boolean;
  is_retention_receipt boolean;
BEGIN
  IF octet_length(row_to_json(NEW)::text) > 8192 THEN
    RAISE EXCEPTION 'Control plane audit event exceeds its size limit'
      USING ERRCODE = '53400', CONSTRAINT = 'control_plane_audit_event_size';
  END IF;
  budget := occ.control_plane_audit_max_bytes();
  ordinary_percent := greatest(90, 100 - ceil(32768.0 * 100 / budget)::integer);
  ordinary_limit := budget * ordinary_percent / 100;
  used := occ.audit_metadata_used_bytes();
  doomed_runtime := coalesce(
    NEW.kind = 'runtime_activity' AND (
      (coalesce(NEW.details->>'runtimeSource', '') = 'openshell' AND used >= budget * 75 / 100)
      OR ((coalesce(NEW.details->>'runtimeSource', '') IN ('openclaw', 'codex')
           OR coalesce(NEW.details->'__occAuditMetadata'->>'source', '') IN ('openclaw', 'codex'))
          AND used >= budget * 90 / 100)
    ),
    false
  );
  IF used < ordinary_limit AND doomed_runtime THEN
    RETURN NEW;
  END IF;
  is_retention_receipt := coalesce(
    NEW.kind = 'mutation'
    AND NEW.action = 'audit.retention_policy.updated'
    AND NEW.outcome = 'success'
    AND NEW.resource_kind = 'installation'
    AND NEW.namespace_id IS NULL,
    false
  );
  -- Small budgets can lose the entire reserve to concurrent page allocations.
  -- Otherwise serialize only within 128 KiB of the ordinary cutoff or for a
  -- retention receipt spending the reserve.
  IF (used < ordinary_limit AND NOT doomed_runtime AND (budget / 100 < 32768 OR used >= ordinary_limit - 131072))
     OR (used >= ordinary_limit AND is_retention_receipt) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('occ-audit-capacity', 0));
    used := occ.audit_metadata_used_bytes();
  END IF;
  -- The action name alone is not authority. Only the receipt for the policy
  -- version written in this transaction can use the reserve, once per version.
  IF used >= ordinary_limit AND NOT (is_retention_receipt AND EXISTS (
    SELECT 1 FROM occ.audit_metadata_retention_policy p
    WHERE p.installation_id = NEW.resource_id AND p.updated_by = NEW.actor_id
      AND p.xmin = pg_current_xact_id_if_assigned()::xid
      AND NEW.id = 'aud_' || p.version::text
      AND NEW.details->>'metadataRetentionVersion' = p.version::text
      AND NEW.details->'metadataRetentionDays' = coalesce(to_jsonb(p.retention_days), 'null'::jsonb)
      AND used < budget
  )) THEN
    RAISE EXCEPTION 'Control plane audit storage budget reached'
      USING ERRCODE = '53400', CONSTRAINT = 'control_plane_audit_capacity';
  END IF;
  RETURN NEW;
END $$;
