-- A Sandbox can report decisions only while its revision is enrolled for audit.
CREATE TABLE occ.sandbox_runtime_audit_bindings (
  sandbox_id uuid PRIMARY KEY,
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  revision_id text NOT NULL,
  CONSTRAINT sandbox_runtime_audit_bindings_revision_unique UNIQUE (namespace_id, agent_id, revision_id),
  CONSTRAINT sandbox_runtime_audit_bindings_revision_owner FOREIGN KEY (namespace_id, agent_id, revision_id)
    REFERENCES occ.gateway_runtime_audit_grants(namespace_id, agent_id, revision_id) ON DELETE CASCADE ON UPDATE RESTRICT
);
--> statement-breakpoint
-- Match automatic decisions and competing classifier links. Restrict the
-- lookup to one Agent and review ID before matching the full execution scope.
CREATE INDEX audit_events_auto_review_idx ON occ.audit_events
  (namespace_id, resource_id, (details->>'agentRevisionId'), (details->>'approvalId'))
  WHERE resource_kind = 'agent' AND kind = 'runtime_activity'
    AND ((action = 'openclaw.runtime.approval.resolved'
      AND details->>'observedBy' = 'runtime' AND details->>'reviewerType' = 'auto')
      OR (action = 'openclaw.runtime.tool_content.linked'
        AND details->>'contentKind' = 'classifierReason'));
--> statement-breakpoint
-- OpenShell network decisions grow with Sandbox traffic, so they stop first, at
-- 75 % of the shared audit storage limit (tier function from 0106). Repository
-- and egress send receipts (source occ) keep the full limit.
CREATE TRIGGER openshell_audit_headroom
BEFORE INSERT ON occ.audit_events FOR EACH ROW
WHEN (NEW.kind = 'runtime_activity' AND NEW.details->>'runtimeSource' = 'openshell')
EXECUTE FUNCTION occ.guard_audit_append_headroom('75', 'openshell_audit_capacity');
--> statement-breakpoint
REVOKE ALL ON occ.sandbox_runtime_audit_bindings FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (sandbox_id), DELETE ON occ.sandbox_runtime_audit_bindings TO occ_app;
