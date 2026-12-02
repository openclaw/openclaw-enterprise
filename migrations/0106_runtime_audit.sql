-- Keep runtime activity within the shared audit storage limit.
CREATE TRIGGER runtime_audit_append_limits
BEFORE INSERT ON occ.audit_events FOR EACH ROW
WHEN (NEW.kind = 'runtime_activity')
EXECUTE FUNCTION occ.guard_control_plane_audit_append();
--> statement-breakpoint
CREATE INDEX audit_events_agent_runtime_page_idx ON occ.audit_events
  (namespace_id, resource_id, occurred_at DESC, id DESC)
  WHERE resource_kind = 'agent' AND kind = 'runtime_activity';
--> statement-breakpoint
CREATE INDEX audit_events_agent_lifecycle_page_idx ON occ.audit_events
  (namespace_id, resource_kind, resource_id, occurred_at DESC, id DESC)
  WHERE kind = 'mutation' AND (
    (resource_kind = 'agent' AND (
      (outcome = 'success' AND action IN (
        'openclaw.agents.create',
        'openclaw.agents.update',
        'openclaw.agents.stop',
        'openclaw.agents.lifecycle.stop',
        'openclaw.agents.provision.checkpoint'
      ))
      OR (outcome = 'failure' AND action = 'openclaw.agents.provision.failure')
    ))
    OR (resource_kind = 'agent_revision' AND outcome = 'success' AND action IN (
      'openclaw.agents.deploy',
      'openclaw.agents.lifecycle.activate',
      'openclaw.agents.lifecycle.supersede'
    ))
  );
--> statement-breakpoint
CREATE TABLE occ.gateway_runtime_audit_grants (
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  revision_id text NOT NULL,
  runtime_source text NOT NULL CHECK (runtime_source IN ('openclaw', 'codex')),
  CONSTRAINT gateway_runtime_audit_grants_revision_unique UNIQUE (namespace_id, agent_id, revision_id),
  CONSTRAINT gateway_runtime_audit_grants_revision_owner FOREIGN KEY (namespace_id, agent_id, revision_id)
    REFERENCES occ.agent_revisions(namespace_id, agent_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);
--> statement-breakpoint
CREATE TRIGGER gateway_runtime_audit_grants_are_immutable
BEFORE UPDATE ON occ.gateway_runtime_audit_grants FOR EACH ROW
EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
REVOKE ALL ON occ.gateway_runtime_audit_grants FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON occ.gateway_runtime_audit_grants TO occ_app;
--> statement-breakpoint
-- PostgreSQL requires UPDATE privilege on a column for the admission row lock.
-- The trigger above rejects every update. Revocation deletes the matching row.
GRANT UPDATE (runtime_source) ON occ.gateway_runtime_audit_grants TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.iam_restrictions
  DROP CONSTRAINT iam_restrictions_action_valid,
  ADD CONSTRAINT iam_restrictions_action_valid
    CHECK (action IN ('create','read','update','delete','deploy','operate','administer','read_logs','manage_policy','read_audit','publish_plugins','read_audit_content'));
--> statement-breakpoint
CREATE TRIGGER audit_message_read_limits
BEFORE INSERT ON occ.audit_events FOR EACH ROW
WHEN (NEW.action = 'openclaw.audit.agent.message.read')
EXECUTE FUNCTION occ.guard_control_plane_audit_append();
--> statement-breakpoint
CREATE TRIGGER http_chat_audit_limits
BEFORE INSERT ON occ.audit_events FOR EACH ROW
WHEN (NEW.action IN (
  'openclaw.api.request.received',
  'openclaw.agents.chat.admitted',
  'openclaw.agents.chat.completed',
  'openclaw.agents.chat.failed',
  'openclaw.agents.chat.interrupted'
))
EXECUTE FUNCTION occ.guard_control_plane_audit_append();
--> statement-breakpoint
CREATE TABLE occ.gateway_runtime_audit_replay_verifiers (
  replay_verifier text PRIMARY KEY CHECK (replay_verifier ~ '^[A-Za-z0-9_-]{43}$'),
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[a-f0-9]{64}$'),
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  revision_id text NOT NULL,
  runtime_source text NOT NULL CHECK (runtime_source IN ('openclaw', 'codex')),
  endpoint text NOT NULL CHECK (octet_length(endpoint) <= 2048 AND endpoint ~ '^https://[^/?#@[:space:]]+/internal/runtime-audit$'),
  CONSTRAINT gateway_runtime_audit_replay_verifiers_revision_owner FOREIGN KEY (namespace_id, agent_id, revision_id)
    REFERENCES occ.agent_revisions(namespace_id, agent_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);
--> statement-breakpoint
CREATE TRIGGER gateway_runtime_audit_replay_verifiers_are_immutable
BEFORE UPDATE ON occ.gateway_runtime_audit_replay_verifiers FOR EACH ROW
EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
REVOKE ALL ON occ.gateway_runtime_audit_replay_verifiers FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.gateway_runtime_audit_replay_verifiers TO occ_app;
--> statement-breakpoint
-- The immutable row can be locked through COMMIT without permitting changes.
GRANT UPDATE (runtime_source) ON occ.gateway_runtime_audit_replay_verifiers TO occ_app;
--> statement-breakpoint
CREATE INDEX audit_events_agent_http_chat_page_idx ON occ.audit_events
  (namespace_id, resource_id, occurred_at DESC, id DESC)
  WHERE resource_kind = 'agent' AND kind = 'mutation' AND action IN (
    'openclaw.agents.chat.admitted', 'openclaw.agents.chat.completed',
    'openclaw.agents.chat.failed', 'openclaw.agents.chat.interrupted'
  );
