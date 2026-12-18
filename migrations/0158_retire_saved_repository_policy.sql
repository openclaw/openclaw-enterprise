-- Validate the full document. Dropping an existing list, even an empty one,
-- could restore repository access that the operator withdrew.
ALTER TABLE occ.sandbox_policies
  DROP CONSTRAINT sandbox_policies_document_valid,
  ADD CONSTRAINT sandbox_policies_document_valid CHECK (
    occ.sandbox_policy_is_valid(document, id, namespace_id, agent_id, version)
  );
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_sandbox_repository_policy_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ AS $$
BEGIN
  IF NEW.document ? 'application' AND EXISTS (
    SELECT 1 FROM occ.agent_revisions
    WHERE namespace_id = NEW.namespace_id AND agent_id = NEW.agent_id
      AND id = NEW.document#>>'{application,revisionId}'
      AND (admitted_spec->'sandbox_policy') ? 'repositoryNetworkPolicy'
  ) THEN
    RAISE EXCEPTION 'Repository network policy requires a new deployment' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
