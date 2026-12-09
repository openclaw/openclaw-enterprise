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
-- One partial expression index bounds both insertion and lifecycle lookups to an exact identity.
CREATE INDEX audit_events_review_identity_idx ON occ.audit_events(namespace_id,resource_id,occ.audit_review_identity(details))
WHERE resource_kind='agent' AND kind='runtime_activity' AND action IN ('openclaw.runtime.approval.resolved','openclaw.runtime.tool_content.linked');
--> statement-breakpoint
CREATE FUNCTION occ.refresh_audit_review_withholding(p_namespace text,p_agent text,p_details jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE identity text;
BEGIN
  IF p_namespace IS NULL OR p_agent IS NULL OR NOT (p_details ?& ARRAY['agentRevisionId','approvalId','runtimeSource','sessionId','turnId','toolCallId','toolName']) THEN RETURN; END IF;
  identity := occ.audit_review_identity(p_details);
  PERFORM pg_advisory_xact_lock(hashtextextended('occ.audit-review:'||p_namespace||':'||p_agent||':'||identity,0));
  INSERT INTO occ.audit_review_withholding(namespace_id,agent_id,identity_sha256)
  SELECT p_namespace,p_agent,identity FROM (
    SELECT count(*) FILTER (WHERE action='openclaw.runtime.approval.resolved') AS verdicts,
      count(DISTINCT ROW(details->>'transcriptMessageId',details->>'reviewStatus')) FILTER (WHERE action='openclaw.runtime.tool_content.linked') AS links,
      array_agg(details->>'reviewStatus') FILTER (WHERE action='openclaw.runtime.tool_content.linked') AS statuses,
      min(CASE details->>'decision' WHEN 'allow-once' THEN 'approved' WHEN 'deny' THEN 'denied' WHEN 'expired' THEN 'timed_out' WHEN 'cancelled' THEN 'aborted' END) FILTER (WHERE action='openclaw.runtime.approval.resolved') AS expected
    FROM occ.audit_events WHERE namespace_id=p_namespace AND resource_kind='agent' AND resource_id=p_agent AND kind='runtime_activity'
      AND action IN ('openclaw.runtime.approval.resolved','openclaw.runtime.tool_content.linked') AND occ.audit_review_identity(details)=identity
      AND ((action='openclaw.runtime.approval.resolved' AND details->>'observedBy'='runtime' AND details->>'reviewerType'='auto') OR (action='openclaw.runtime.tool_content.linked' AND details->>'contentKind'='classifierReason'))
  ) grouped WHERE verdicts>1 OR links>1 OR 'conflict'=ANY(statuses) OR (verdicts>0 AND EXISTS (SELECT 1 FROM unnest(statuses) status WHERE status IS DISTINCT FROM expected))
  ON CONFLICT DO NOTHING;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.refresh_audit_review_withholding(text,text,jsonb) FROM PUBLIC,occ_app;
--> statement-breakpoint
-- Backfill once per table scan, rather than rescanning one Agent's history for every approval.
INSERT INTO occ.audit_review_withholding(namespace_id,agent_id,identity_sha256)
SELECT namespace_id,resource_id,identity FROM (
  SELECT namespace_id,resource_id,occ.audit_review_identity(details) AS identity,
    count(*) FILTER (WHERE action='openclaw.runtime.approval.resolved') AS verdicts,
    count(DISTINCT ROW(details->>'transcriptMessageId',details->>'reviewStatus')) FILTER (WHERE action='openclaw.runtime.tool_content.linked') AS links,
    array_agg(details->>'reviewStatus') FILTER (WHERE action='openclaw.runtime.tool_content.linked') AS statuses,
    min(CASE details->>'decision' WHEN 'allow-once' THEN 'approved' WHEN 'deny' THEN 'denied' WHEN 'expired' THEN 'timed_out' WHEN 'cancelled' THEN 'aborted' END) FILTER (WHERE action='openclaw.runtime.approval.resolved') AS expected
  FROM occ.audit_events WHERE namespace_id IS NOT NULL AND resource_kind='agent' AND kind='runtime_activity'
    AND details ?& ARRAY['agentRevisionId','approvalId','runtimeSource','sessionId','turnId','toolCallId','toolName']
    AND ((action='openclaw.runtime.approval.resolved' AND details->>'observedBy'='runtime' AND details->>'reviewerType'='auto') OR (action='openclaw.runtime.tool_content.linked' AND details->>'contentKind'='classifierReason'))
  GROUP BY namespace_id,resource_id,occ.audit_review_identity(details)
) grouped WHERE verdicts>1 OR links>1 OR 'conflict'=ANY(statuses) OR (verdicts>0 AND EXISTS (SELECT 1 FROM unnest(statuses) status WHERE status IS DISTINCT FROM expected));
--> statement-breakpoint
CREATE FUNCTION occ.guard_audit_review_withholding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
BEGIN
  IF NEW.resource_kind='agent' AND NEW.kind='runtime_activity' AND
    ((NEW.action='openclaw.runtime.approval.resolved' AND NEW.details->>'observedBy'='runtime' AND NEW.details->>'reviewerType'='auto') OR
     (NEW.action='openclaw.runtime.tool_content.linked' AND NEW.details->>'contentKind'='classifierReason')) THEN
    PERFORM occ.refresh_audit_review_withholding(NEW.namespace_id,NEW.resource_id,NEW.details);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_audit_review_withholding() FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE TRIGGER audit_review_withholding AFTER INSERT ON occ.audit_events FOR EACH ROW EXECUTE FUNCTION occ.guard_audit_review_withholding();
--> statement-breakpoint
-- Release the digest only after authorized lifecycle deletion leaves no review evidence.
CREATE FUNCTION occ.release_audit_review_withholding() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE identity text;
BEGIN
  IF TG_TABLE_NAME='deleted_agents' THEN
    IF NEW.audit_disposition='deleted' THEN
      DELETE FROM occ.audit_review_withholding WHERE namespace_id=NEW.namespace_id AND agent_id=NEW.agent_id;
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.resource_kind='agent' AND OLD.kind='runtime_activity' AND OLD.action IN ('openclaw.runtime.approval.resolved','openclaw.runtime.tool_content.linked') THEN
    identity := occ.audit_review_identity(OLD.details);
    PERFORM pg_advisory_xact_lock(hashtextextended('occ.audit-review:'||OLD.namespace_id||':'||OLD.resource_id||':'||identity,0));
    IF NOT EXISTS (SELECT 1 FROM occ.audit_events e WHERE e.namespace_id=OLD.namespace_id AND e.resource_kind='agent' AND e.resource_id=OLD.resource_id AND e.kind='runtime_activity'
        AND e.action IN ('openclaw.runtime.approval.resolved','openclaw.runtime.tool_content.linked') AND occ.audit_review_identity(e.details)=identity) THEN
      DELETE FROM occ.audit_review_withholding WHERE namespace_id=OLD.namespace_id AND agent_id=OLD.resource_id AND identity_sha256=identity;
    END IF;
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.release_audit_review_withholding() FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE TRIGGER audit_review_withholding_release AFTER DELETE ON occ.audit_events FOR EACH ROW EXECUTE FUNCTION occ.release_audit_review_withholding();
--> statement-breakpoint
CREATE TRIGGER deleted_agent_review_withholding_release AFTER UPDATE OF audit_disposition ON occ.deleted_agents FOR EACH ROW EXECUTE FUNCTION occ.release_audit_review_withholding();

--> statement-breakpoint
-- The member is the lifetime of this search key. Expiry and purge still remove it
-- in the transaction that deletes the source event. Store no event body here.
CREATE FUNCTION occ.audit_archive_relation(p_action text,p_details jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE
    WHEN p_action IN ('openclaw.runtime.approval.resolved','openclaw.runtime.tool_content.linked')
      AND p_details ? 'approvalId' THEN 'a:' || occ.audit_review_identity(p_details)
    WHEN p_action IN ('openclaw.runtime.turn.started','openclaw.runtime.turn.completed')
      THEN 't:' || encode(sha256(convert_to('audit-chat-completion-v1:' || (p_details->>'turnId'),'UTF8')),'hex')
    WHEN p_action IN ('openclaw.agents.chat.completed','openclaw.agents.chat.failed','openclaw.agents.chat.interrupted')
      AND p_details->>'completionIdHash' ~ '^[a-f0-9]{64}$' THEN 't:' || (p_details->>'completionIdHash')
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.audit_archive_relation(text,jsonb) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.audit_archive_relation(text,jsonb) TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.audit_archive_members ADD COLUMN namespace_id text, ADD COLUMN agent_id text,
  ADD COLUMN occurred_at timestamptz, ADD COLUMN action text, ADD COLUMN relation text;
--> statement-breakpoint
UPDATE occ.audit_archive_members m SET namespace_id=e.namespace_id,
  agent_id=occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details),
  occurred_at=e.occurred_at, action=e.action, relation=occ.audit_archive_relation(e.action,e.details)
FROM occ.audit_events e WHERE e.id=m.event_id;
--> statement-breakpoint
ALTER TABLE occ.audit_archive_members ALTER COLUMN occurred_at SET NOT NULL, ALTER COLUMN action SET NOT NULL;
--> statement-breakpoint
CREATE INDEX audit_archive_member_page_idx ON occ.audit_archive_members(namespace_id,agent_id,occurred_at,event_id)
  WHERE agent_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX audit_archive_member_relation_idx ON occ.audit_archive_members(namespace_id,agent_id,relation)
  WHERE relation IS NOT NULL;
--> statement-breakpoint
-- Use the same locked, immutable event the writer publishes, including on an
-- upgrade while the preceding writer is still running. Replacement moves only
-- the segment and ordinal, so it preserves the historical owner.
CREATE FUNCTION occ.index_audit_archive_member() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
BEGIN
  SELECT e.namespace_id,occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details),
         e.occurred_at,e.action,occ.audit_archive_relation(e.action,e.details)
    INTO STRICT NEW.namespace_id,NEW.agent_id,NEW.occurred_at,NEW.action,NEW.relation
    FROM occ.audit_events e WHERE e.id=NEW.event_id;
  RETURN NEW;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.index_audit_archive_member() FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE TRIGGER audit_archive_member_index BEFORE INSERT ON occ.audit_archive_members
  FOR EACH ROW EXECUTE FUNCTION occ.index_audit_archive_member();
--> statement-breakpoint
-- Only the short final authorization transaction holds these rows. Never block
-- on the writer or on expiry while holding a caller's grants.
CREATE FUNCTION occ.hold_audit_archive_members(p_ids text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE held integer;
BEGIN
  IF cardinality(p_ids) NOT BETWEEN 1 AND 1001 THEN RETURN false; END IF;
  PERFORM 1 FROM occ.audit_archive_state WHERE volume_verified FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM occ.audit_archive_members m JOIN occ.audit_archive_segments s ON s.id=m.segment_id
    WHERE m.event_id=ANY(p_ids) AND s.state IN ('live','dirty') FOR SHARE OF m,s NOWAIT;
  GET DIAGNOSTICS held = ROW_COUNT;
  RETURN held=cardinality(p_ids);
EXCEPTION WHEN lock_not_available THEN RETURN false;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.hold_audit_archive_members(text[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.hold_audit_archive_members(text[]) TO occ_app;
--> statement-breakpoint
-- Expose only published positions and volume identity. The application has no
-- privileges on the writer's tables, pending job, sequence or scan cursors.
CREATE VIEW occ.audit_archive_read_volume AS
  SELECT installation_id,location_id,volume_id,volume_verified FROM occ.audit_archive_state;
--> statement-breakpoint
CREATE VIEW occ.audit_archive_read_members AS
  SELECT m.event_id,m.namespace_id,m.agent_id,m.occurred_at,m.action,m.relation,
         m.segment_id,m.ordinal,s.sha256,s.bytes,s.row_count,s.state
    FROM occ.audit_archive_members m JOIN occ.audit_archive_segments s ON s.id=m.segment_id;
--> statement-breakpoint
GRANT SELECT ON occ.audit_archive_read_volume,occ.audit_archive_read_members TO occ_app;
