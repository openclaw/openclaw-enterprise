-- Existing tombstones cannot prove that old finalizers preserved every revision owner or deny.
ALTER TABLE occ.deleted_agents ADD COLUMN audit_history_coverage text NOT NULL DEFAULT 'legacy_incomplete'
  CONSTRAINT deleted_agent_audit_history_coverage CHECK (audit_history_coverage IN ('complete','legacy_incomplete'));
--> statement-breakpoint
ALTER TABLE occ.deleted_agents ALTER COLUMN audit_history_coverage SET DEFAULT 'complete';
--> statement-breakpoint
-- Repository attempts retain their immutable independent Agent/revision attribution.
INSERT INTO occ.deleted_agent_revisions(namespace_id,agent_id,revision_id)
SELECT a.namespace_id,a.agent_id,a.revision_id FROM (
  SELECT min(namespace_id) AS namespace_id,min(agent_id) AS agent_id,revision_id
  FROM occ.repository_session_attempts WHERE revision_id ~ '^rev_[0-9a-f-]{36}$'
  GROUP BY revision_id HAVING count(DISTINCT (namespace_id,agent_id))=1
) a JOIN occ.deleted_agents d ON d.namespace_id=a.namespace_id AND d.agent_id=a.agent_id
ON CONFLICT (revision_id) DO NOTHING;
--> statement-breakpoint
ALTER TABLE occ.agent_audit_deletion_jobs ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ADD COLUMN blocked_reason text CONSTRAINT audit_deletion_job_blocked_reason CHECK (blocked_reason IS NULL OR blocked_reason='LEGACY_HISTORY_INCOMPLETE'),
  ADD COLUMN previously_reported_completed_at timestamptz;
--> statement-breakpoint
UPDATE occ.agent_audit_deletion_jobs j SET blocked_reason='LEGACY_HISTORY_INCOMPLETE',previously_reported_completed_at=j.completed_at,completed_at=NULL
FROM occ.deleted_agents d WHERE d.agent_id=j.agent_id AND d.namespace_id=j.namespace_id AND d.audit_history_coverage='legacy_incomplete';
--> statement-breakpoint
CREATE INDEX agent_audit_deletion_jobs_due_idx ON occ.agent_audit_deletion_jobs(next_attempt_at,requested_at,agent_id) WHERE completed_at IS NULL AND blocked_reason IS NULL;
--> statement-breakpoint
CREATE INDEX audit_events_agent_purge_idx ON occ.audit_events(namespace_id,resource_kind,resource_id,occurred_at,id) WHERE resource_kind IN ('agent','agent_revision');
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
CREATE OR REPLACE FUNCTION occ.request_agent_audit_deletion(p_namespace_id text,p_agent_id text,p_actor_id text) RETURNS occ.agent_audit_deletion_jobs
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
    UPDATE occ.deleted_agents SET audit_disposition='deleted' WHERE namespace_id=job.namespace_id AND agent_id=job.agent_id;
    UPDATE occ.agent_audit_deletion_jobs SET completed_at=clock_timestamp() WHERE agent_id=job.agent_id;
    RETURN 0;
  EXCEPTION WHEN lock_not_available OR query_canceled THEN
    UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp()+interval '1 second' WHERE agent_id=job.agent_id; RETURN -1;
  WHEN OTHERS THEN
    UPDATE occ.agent_audit_deletion_jobs SET next_attempt_at=clock_timestamp()+interval '1 second' WHERE agent_id=job.agent_id; RETURN -2;
  END;
END $$;
