LOCK TABLE occ.secrets, occ.credential_sources, occ.credential_source_secrets IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- The upgrade also runs this check before stopping writers. Only the installed
-- Driver can verify each backend object, delete it and confirm its absence.
DO $$
BEGIN
  IF EXISTS (SELECT FROM occ.secrets) THEN
    RAISE EXCEPTION 'Remove Namespace Secrets through the installed OCC API before upgrading' USING ERRCODE = '55000';
  END IF;
END $$;
--> statement-breakpoint
-- Earlier Proxy retirement removed its Sources. Never discard an unexpected link.
DO $$
BEGIN
  IF EXISTS (SELECT FROM occ.credential_source_secrets)
     OR EXISTS (SELECT FROM occ.credential_sources WHERE owner_capability <> 'token_service') THEN
    RAISE EXCEPTION 'Unexpected legacy Credential Source or Namespace Secret link remains' USING ERRCODE = '55000';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE occ.credential_sources
  DROP CONSTRAINT credential_sources_owner_capability_valid,
  ADD CONSTRAINT credential_sources_owner_capability_valid CHECK (
    owner_capability='token_service' AND driver_id IS NULL AND egress IS NULL
    AND token_service_instance_id IS NOT NULL
    AND type IN ('static','oauth2-refresh-token','github-app-installation')
    AND (type<>'static' OR state IN ('ready','deleting'))
  );
--> statement-breakpoint
DROP TABLE occ.credential_source_secrets;
--> statement-breakpoint
DROP FUNCTION occ.reject_managed_source_secret();
--> statement-breakpoint
-- The owner constraint now requires TokenService custody and forbids legacy egress.
ALTER TABLE occ.credential_sources DROP CONSTRAINT credential_sources_egress_valid;
--> statement-breakpoint
DROP FUNCTION occ.egress_source_is_valid(jsonb,text,text);
--> statement-breakpoint
DROP FUNCTION occ.static_egress_source_is_valid(jsonb,text,text);
--> statement-breakpoint
-- Keep other permissions and their order. Native IAM rejects empty Roles,
-- so remove bindings to Roles that lose their last permission before deleting them.
DELETE FROM occ.iam_access_bindings
WHERE resource_kind = 'secret' OR role_id IN (
  SELECT id FROM occ.iam_roles
  WHERE permissions @> '[{"resourceKind":"secret"}]'
    AND NOT permissions @? '$[*] ? (@.resourceKind != "secret")'
);
--> statement-breakpoint
DELETE FROM occ.iam_roles
WHERE permissions @> '[{"resourceKind":"secret"}]'
  AND NOT permissions @? '$[*] ? (@.resourceKind != "secret")';
--> statement-breakpoint
UPDATE occ.iam_roles
SET permissions = jsonb_path_query_array(permissions, '$[*] ? (@.resourceKind != "secret")')
WHERE permissions @> '[{"resourceKind":"secret"}]';
--> statement-breakpoint
DELETE FROM occ.iam_restrictions WHERE resource_kind = 'secret';
--> statement-breakpoint
ALTER TABLE occ.iam_restrictions
  DROP CONSTRAINT iam_restrictions_resource_kind_valid,
  ADD CONSTRAINT iam_restrictions_resource_kind_valid CHECK (
    resource_kind IN ('installation', 'namespace', 'configuration', 'preset', 'service_account',
                      'credential_source', 'sandbox_policy', 'agent', 'agent_revision')
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.resource_belongs_to_namespace(checked_namespace_id text, checked_resource_kind text, checked_resource_id text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $$
BEGIN
  IF checked_namespace_id IS NULL THEN
    RETURN true;
  END IF;
  IF checked_resource_kind = 'installation' THEN
    RETURN false;
  END IF;
  IF checked_resource_id IS NULL THEN
    RETURN true;
  END IF;
  IF checked_resource_kind = 'namespace' THEN
    RETURN checked_resource_id = checked_namespace_id;
  ELSIF checked_resource_kind = 'configuration' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.configurations
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'service_account' THEN
    RETURN checked_resource_id = checked_namespace_id OR EXISTS (
      SELECT 1 FROM occ.service_accounts
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'preset' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.presets
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'credential_source' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.credential_sources
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'sandbox_policy' THEN
    RETURN EXISTS (SELECT 1 FROM occ.sandbox_policies WHERE namespace_id = checked_namespace_id AND id = checked_resource_id);
  ELSIF checked_resource_kind = 'agent' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.agents
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  ELSIF checked_resource_kind = 'agent_revision' THEN
    RETURN EXISTS (
      SELECT 1 FROM occ.agent_revisions
      WHERE namespace_id = checked_namespace_id AND id = checked_resource_id
    );
  END IF;
  RETURN false;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.validate_namespace_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a deleted namespace is immutable' USING ERRCODE = '55000';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
    (OLD.status = 'provisioning' AND NEW.status IN ('ready', 'failed', 'deleting'))
    OR (OLD.status IN ('ready', 'failed') AND NEW.status = 'deleting')
  ) THEN
    RAISE EXCEPTION 'invalid namespace lifecycle transition' USING ERRCODE = '23514';
  END IF;

  IF NEW.deleted_at IS NOT NULL AND (
    NEW.status <> 'deleting' OR NEW.deleted_at < NEW.created_at
  ) THEN
    RAISE EXCEPTION 'invalid namespace tombstone' USING ERRCODE = '23514';
  END IF;
  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND (
    EXISTS (SELECT 1 FROM occ.agents WHERE namespace_id = NEW.id)
    OR EXISTS (SELECT 1 FROM occ.configurations WHERE namespace_id = NEW.id)
    OR EXISTS (SELECT 1 FROM occ.service_accounts WHERE namespace_id = NEW.id)
    OR EXISTS (SELECT 1 FROM occ.presets WHERE namespace_id = NEW.id)
    OR EXISTS (SELECT 1 FROM occ.credential_sources WHERE namespace_id = NEW.id)
  ) THEN
    RAISE EXCEPTION 'a nonempty namespace cannot be tombstoned' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TABLE occ.secrets;
