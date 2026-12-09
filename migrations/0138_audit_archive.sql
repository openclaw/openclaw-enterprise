-- One writer cursor and at most one file being written for the singleton Installation.
CREATE TABLE occ.audit_archive_state (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id),
  location_id text NOT NULL CHECK (location_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  volume_id uuid NOT NULL DEFAULT gen_random_uuid(), volume_verified boolean NOT NULL DEFAULT false,
  scan_at timestamptz, scan_id text, sweep_at timestamptz, sweep_id text,
  job_id bigint CHECK (job_id > 0),
  CHECK ((scan_at IS NULL) = (scan_id IS NULL)),
  CHECK ((sweep_at IS NULL) = (sweep_id IS NULL)),
  CHECK (volume_verified OR job_id IS NULL)
);
--> statement-breakpoint
REVOKE ALL ON occ.audit_archive_state FROM PUBLIC;
--> statement-breakpoint
CREATE SEQUENCE occ.audit_archive_segment_id AS bigint;
--> statement-breakpoint
REVOKE ALL ON SEQUENCE occ.audit_archive_segment_id FROM PUBLIC;
--> statement-breakpoint
-- One row per published file. A dirty file still holds a deleted event; a retired file awaits removal.
CREATE TABLE occ.audit_archive_segments (
  id bigint PRIMARY KEY CHECK (id > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  bytes integer NOT NULL CHECK (bytes > 0),
  row_count integer NOT NULL CHECK (row_count > 0),
  state text NOT NULL DEFAULT 'live' CHECK (state IN ('live','dirty','retired'))
);
--> statement-breakpoint
CREATE INDEX audit_archive_segments_unsettled_idx ON occ.audit_archive_segments (id) WHERE state <> 'live';
--> statement-breakpoint
REVOKE ALL ON occ.audit_archive_segments FROM PUBLIC;
--> statement-breakpoint
-- An archived event leaves the index in the transaction that deletes its source row.
CREATE TABLE occ.audit_archive_members (
  event_id text PRIMARY KEY REFERENCES occ.audit_events(id) ON DELETE CASCADE,
  segment_id bigint NOT NULL REFERENCES occ.audit_archive_segments(id),
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  UNIQUE (segment_id, ordinal)
);
--> statement-breakpoint
REVOKE ALL ON occ.audit_archive_members FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION occ.mark_audit_archive_segment_dirty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
BEGIN
  UPDATE occ.audit_archive_segments SET state='dirty' WHERE id=OLD.segment_id AND state='live';
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.mark_audit_archive_segment_dirty() FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE TRIGGER audit_archive_member_removed AFTER DELETE ON occ.audit_archive_members
  FOR EACH ROW EXECUTE FUNCTION occ.mark_audit_archive_segment_dirty();
--> statement-breakpoint
-- True when no archive file holds, or may hold, an event that PostgreSQL has deleted.
CREATE FUNCTION occ.audit_archive_settled() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
  SELECT NOT EXISTS (SELECT 1 FROM occ.audit_archive_segments WHERE state<>'live')
    AND NOT EXISTS (SELECT 1 FROM occ.audit_archive_state WHERE job_id IS NOT NULL)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.audit_archive_settled() FROM PUBLIC,occ_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.audit_archive_settled() TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.provision_audit_archive_writer() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='occ_archive_writer' AND rolcanlogin
    AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls AND NOT rolreplication)
  THEN RAISE EXCEPTION 'a separate limited archive writer role is required'; END IF;
  -- PostgreSQL 16 and later grant a new role to its non-superuser creator. Reject only what the writer inherits.
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member
    WHERE r.rolname='occ_archive_writer')
    OR EXISTS (SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba
      WHERE d.datname=current_database() AND r.rolname='occ_archive_writer')
    OR has_database_privilege('occ_archive_writer',current_database(),'CREATE')
    OR has_table_privilege('occ_archive_writer','occ.audit_content_payloads','SELECT')
    OR has_any_column_privilege('occ_archive_writer','occ.audit_content_payloads','SELECT')
  THEN RAISE EXCEPTION 'a separate limited archive writer role is required'; END IF;
  GRANT USAGE ON SCHEMA occ TO occ_archive_writer;
  GRANT SELECT,INSERT,UPDATE ON occ.audit_archive_state,occ.audit_archive_members TO occ_archive_writer;
  GRANT SELECT,INSERT,UPDATE,DELETE ON occ.audit_archive_segments TO occ_archive_writer;
  GRANT USAGE ON SEQUENCE occ.audit_archive_segment_id TO occ_archive_writer;
  GRANT SELECT ON occ.installation,occ.audit_events,occ.deleted_agents,occ.agent_revisions,
    occ.deleted_agent_revisions,occ.audit_metadata_retention_policy TO occ_archive_writer;
  GRANT EXECUTE ON FUNCTION occ.audit_agent_owner(text,text,text,jsonb),
    occ.hold_audit_event(text) TO occ_archive_writer;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.provision_audit_archive_writer() FROM PUBLIC,occ_app;
--> statement-breakpoint
-- The Milestone 4 purge with one addition: completion waits until the archive holds none of the deleted events.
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
        coalesce((SELECT r.agent_id FROM occ.deleted_agent_revisions r WHERE r.namespace_id=job.namespace_id AND r.revision_id=e.resource_id),e.details->>'agentId')=job.agent_id)))
      OR NOT occ.audit_archive_settled() THEN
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
