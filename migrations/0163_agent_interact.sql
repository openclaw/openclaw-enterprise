-- Freeze both sides of the decision until Drizzle commits the migration receipt.
LOCK TABLE occ.iam_roles, occ.iam_restrictions, occ.installation IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
-- The read-only preflight also runs this block. Match the persisted IAM reader:
-- older Roles can contain pairs that are no longer offered for new grants.
DO $$
DECLARE
  operate constant jsonb := '[{"resourceKind":"agent","action":"operate"}]';
  interact constant jsonb := '[{"resourceKind":"agent","action":"interact"}]';
BEGIN
  IF EXISTS (
    SELECT FROM occ.iam_roles r
    WHERE jsonb_array_length(permissions) NOT BETWEEN 1 AND 64
       OR (jsonb_array_length(permissions) = 64 AND permissions @> operate AND NOT permissions @> interact)
       -- Do not activate a previously inert imported grant at cutover.
       OR (permissions @> interact AND NOT permissions @> operate)
       OR EXISTS (
         SELECT FROM jsonb_array_elements(r.permissions) p
         GROUP BY p->>'resourceKind', p->>'action'
         HAVING count(*) > 1
            OR (p->>'resourceKind' IN ('installation','namespace','configuration','preset',
                    'service_account','credential_source','sandbox_policy','agent','agent_revision')
                AND (p->>'action' IN ('create','read','update','delete','deploy','operate','administer',
                    'read_logs','manage_policy','read_audit','publish_plugins','read_audit_content','delete_audit')
                     OR (p->>'resourceKind' = 'agent' AND p->>'action' = 'interact'))) IS NOT TRUE
       )
  ) THEN
    RAISE EXCEPTION 'Cannot preserve Agent chat access for invalid or oversized IAM Roles'
      USING ERRCODE = '55000';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE occ.iam_restrictions
  DROP CONSTRAINT iam_restrictions_action_valid,
  ADD CONSTRAINT iam_restrictions_action_valid CHECK (
    action IN ('create','read','update','delete','deploy','operate','administer','read_logs',
               'manage_policy','read_audit','publish_plugins','read_audit_content','delete_audit')
    OR (resource_kind = 'agent' AND action = 'interact')
  );
--> statement-breakpoint
-- A stale startup file would remove migrated Owner grants on first reconciliation.
-- The controller consumes this marker in the same transaction as that comparison.
ALTER TABLE occ.installation ADD COLUMN agent_interact_pending boolean NOT NULL DEFAULT false;
--> statement-breakpoint
GRANT UPDATE (agent_interact_pending) ON occ.installation TO occ_app;
--> statement-breakpoint
UPDATE occ.installation SET agent_interact_pending = true
WHERE EXISTS (
  SELECT FROM occ.iam_roles
  WHERE starts_with(id, 'role_config_')
    AND permissions @> '[{"resourceKind":"agent","action":"operate"}]'
);
--> statement-breakpoint
DO $$
DECLARE
  mismatch boolean;
BEGIN
  -- A single containment test matches both fields in the same array element.
  WITH expected AS (
    SELECT id, permissions || '[{"resourceKind":"agent","action":"interact"}]'::jsonb AS permissions
    FROM occ.iam_roles
    WHERE permissions @> '[{"resourceKind":"agent","action":"operate"}]'
      AND NOT permissions @> '[{"resourceKind":"agent","action":"interact"}]'
  ), written AS (
    UPDATE occ.iam_roles r SET permissions = e.permissions
    FROM expected e WHERE r.id = e.id RETURNING r.id, r.permissions
  )
  SELECT EXISTS (SELECT * FROM expected EXCEPT SELECT * FROM written) INTO mismatch;
  IF mismatch THEN
    RAISE EXCEPTION 'Agent chat grants differ from the expected Role permissions';
  END IF;

  -- Derive a bounded ID from each source for an auditable one-to-one copy, even
  -- for duplicate scopes. A collision must abort the transaction.
  WITH expected AS (
    SELECT 'restriction_interact_' || encode(sha256(convert_to(id, 'UTF8')), 'hex') AS id,
           namespace_id, 'interact'::text AS action, resource_kind, resource_id, effect
    FROM occ.iam_restrictions
    WHERE resource_kind = 'agent' AND action = 'operate'
  ), written AS (
    INSERT INTO occ.iam_restrictions(id, namespace_id, action, resource_kind, resource_id, effect)
      SELECT * FROM expected
    RETURNING id, namespace_id, action, resource_kind, resource_id, effect
  )
  SELECT EXISTS (SELECT * FROM expected EXCEPT SELECT * FROM written) INTO mismatch;
  IF mismatch THEN
    RAISE EXCEPTION 'Agent chat denies differ from the expected Restrictions';
  END IF;
END $$;
