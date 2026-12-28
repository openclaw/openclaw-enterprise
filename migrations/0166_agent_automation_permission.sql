ALTER TABLE occ.iam_restrictions
  DROP CONSTRAINT iam_restrictions_action_valid,
  ADD CONSTRAINT iam_restrictions_action_valid CHECK (
    action IN ('create','read','update','delete','deploy','operate','administer','read_logs',
               'manage_policy','read_audit','publish_plugins','read_audit_content','delete_audit')
    OR (resource_kind = 'agent' AND action IN ('interact','manage_automations'))
  );
