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
CREATE FUNCTION occ.refresh_audit_review_withholding(p_namespace text,p_agent text,p_details jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE identity text; verdicts integer; links integer; mismatch boolean;
BEGIN
  IF p_namespace IS NULL OR p_agent IS NULL OR NOT (p_details ?& ARRAY['agentRevisionId','approvalId','runtimeSource','sessionId','turnId','toolCallId','toolName']) THEN RETURN; END IF;
  identity := occ.audit_review_identity(p_details);
  PERFORM pg_advisory_xact_lock(hashtextextended('occ.audit-review:'||p_namespace||':'||p_agent||':'||identity,0));
  SELECT count(*) FILTER (WHERE action='openclaw.runtime.approval.resolved'),
         count(DISTINCT ROW(details->>'transcriptMessageId',details->>'reviewStatus')) FILTER (WHERE action='openclaw.runtime.tool_content.linked'),
         coalesce(bool_or(action='openclaw.runtime.tool_content.linked' AND details->>'reviewStatus'='conflict'),false)
    INTO verdicts,links,mismatch
  FROM occ.audit_events WHERE namespace_id=p_namespace AND resource_kind='agent' AND resource_id=p_agent AND kind='runtime_activity'
    AND ((action='openclaw.runtime.approval.resolved' AND details->>'observedBy'='runtime' AND details->>'reviewerType'='auto')
      OR (action='openclaw.runtime.tool_content.linked' AND details->>'contentKind'='classifierReason'))
    AND occ.audit_review_identity(details)=identity;
  IF verdicts>1 OR links>1 OR mismatch OR EXISTS (
    SELECT 1 FROM occ.audit_events l JOIN occ.audit_events v ON v.namespace_id=l.namespace_id AND v.resource_id=l.resource_id
      AND occ.audit_review_identity(v.details)=identity AND v.kind='runtime_activity' AND v.action='openclaw.runtime.approval.resolved'
      AND v.details->>'observedBy'='runtime' AND v.details->>'reviewerType'='auto'
    WHERE l.namespace_id=p_namespace AND l.resource_kind='agent' AND l.resource_id=p_agent AND l.kind='runtime_activity'
      AND l.action='openclaw.runtime.tool_content.linked' AND l.details->>'contentKind'='classifierReason'
      AND occ.audit_review_identity(l.details)=identity AND l.details->>'reviewStatus' IS DISTINCT FROM CASE v.details->>'decision'
        WHEN 'allow-once' THEN 'approved' WHEN 'deny' THEN 'denied' WHEN 'expired' THEN 'timed_out' WHEN 'cancelled' THEN 'aborted' END
  ) THEN
    INSERT INTO occ.audit_review_withholding VALUES(p_namespace,p_agent,identity) ON CONFLICT DO NOTHING;
  END IF;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.refresh_audit_review_withholding(text,text,jsonb) FROM PUBLIC,occ_app;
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
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT DISTINCT ON (namespace_id,resource_id,occ.audit_review_identity(details)) namespace_id,resource_id,details FROM occ.audit_events
    WHERE resource_kind='agent' AND kind='runtime_activity' AND action IN ('openclaw.runtime.approval.resolved','openclaw.runtime.tool_content.linked')
  LOOP PERFORM occ.refresh_audit_review_withholding(item.namespace_id,item.resource_id,item.details); END LOOP;
END $$;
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
