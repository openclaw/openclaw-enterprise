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
    IF NOT EXISTS (SELECT 1 FROM occ.audit_archive_state WHERE catalog_key IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM occ.audit_events e WHERE e.namespace_id=OLD.namespace_id AND e.resource_kind='agent' AND e.resource_id=OLD.resource_id AND e.kind='runtime_activity'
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
