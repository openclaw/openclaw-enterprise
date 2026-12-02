ALTER TABLE occ.agents ADD COLUMN platform_drivers jsonb,
  ADD CONSTRAINT agents_platform_drivers_valid CHECK (
    platform_drivers IS NULL OR (execution_mode = 'dedicated' AND
      jsonb_typeof(platform_drivers) = 'array' AND jsonb_array_length(platform_drivers) BETWEEN 1 AND 8)
  );
--> statement-breakpoint
GRANT UPDATE (platform_drivers) ON occ.agents TO occ_app;
--> statement-breakpoint
CREATE TABLE occ.platform_withdrawals (
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  revision_id text NOT NULL,
  withdrawn_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (namespace_id, agent_id, revision_id),
  FOREIGN KEY (namespace_id, agent_id, revision_id)
    REFERENCES occ.agent_revisions(namespace_id, agent_id, id) ON DELETE CASCADE
);
--> statement-breakpoint
REVOKE ALL ON occ.platform_withdrawals FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.platform_withdrawals TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.wake_platform_checks(p_namespace_id text, p_secret_id text)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, occ, pg_temp AS $$
  UPDATE occ.controller_work w SET available_at = clock_timestamp(), updated_at = clock_timestamp()
  FROM occ.agent_revisions r
  WHERE (w.namespace_id, w.agent_id, w.revision_id) = (r.namespace_id, r.agent_id, r.id)
    AND (p_namespace_id IS NULL OR r.namespace_id = p_namespace_id)
    AND r.admitted_spec ? 'platform'
    AND (p_secret_id IS NULL OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(r.admitted_spec->'platform') p,
        jsonb_array_elements(p->'runtime'->'secrets') s WHERE s->'source'->>'id' = p_secret_id))
    AND w.state = 'queued' AND w.available_at > clock_timestamp()
    AND (w.idempotency_key LIKE 'agent_revision:%:maintenance:%'
      OR w.idempotency_key = 'agent_revision:' || r.id || ':reconcile');
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.wake_platform_checks(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.wake_platform_checks(text, text) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.wake_platform_policy_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  PERFORM occ.wake_platform_checks(COALESCE(OLD.namespace_id, NEW.namespace_id), NULL);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER platform_binding_withdrawal AFTER DELETE OR UPDATE ON occ.iam_access_bindings
FOR EACH ROW EXECUTE FUNCTION occ.wake_platform_policy_change();
--> statement-breakpoint
CREATE TRIGGER platform_restriction_change AFTER INSERT OR UPDATE ON occ.iam_restrictions
FOR EACH ROW EXECUTE FUNCTION occ.wake_platform_policy_change();
--> statement-breakpoint
-- Preserve the closed revision contract and extend only its allowed key set.
DO $$
DECLARE definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition FROM pg_constraint
  WHERE conrelid = 'occ.agent_revisions'::regclass AND conname = 'agent_revisions_admitted_snapshot';
  IF definition IS NULL OR position('- ''credential_sources''::text' IN definition) = 0 THEN
    RAISE EXCEPTION 'Unexpected Agent revision snapshot constraint';
  END IF;
  ALTER TABLE occ.agent_revisions DROP CONSTRAINT agent_revisions_admitted_snapshot;
  EXECUTE 'ALTER TABLE occ.agent_revisions ADD CONSTRAINT agent_revisions_admitted_snapshot '
    || replace(definition, '- ''credential_sources''::text', '- ''credential_sources''::text - ''platform''::text');
END;
$$;
--> statement-breakpoint
CREATE FUNCTION occ.platform_snapshot_valid(items jsonb, ns text, agent text, revision text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE entry jsonb; ref jsonb; ids text[] := ARRAY[]::text[];
BEGIN
  IF jsonb_typeof(items) IS DISTINCT FROM 'array' OR jsonb_array_length(items) NOT BETWEEN 1 AND 8 THEN
    RETURN false;
  END IF;
  FOR entry IN SELECT value FROM jsonb_array_elements(items) LOOP
    IF jsonb_typeof(entry) IS DISTINCT FROM 'object'
      OR entry->>'namespaceId' IS DISTINCT FROM ns OR entry->>'agentId' IS DISTINCT FROM agent
      OR entry->>'revisionId' IS DISTINCT FROM revision
      OR COALESCE(entry->>'id','') !~ '^[a-z][a-z0-9-]{0,39}$' OR entry->>'id' = ANY(ids)
      OR jsonb_typeof(entry->'settings') IS DISTINCT FROM 'object'
      OR jsonb_typeof(entry#>'{runtime,secrets}') IS DISTINCT FROM 'array' THEN
      RETURN false;
    END IF;
    ids := array_append(ids, entry->>'id');
    FOR ref IN SELECT value->'source' FROM jsonb_array_elements(entry#>'{runtime,secrets}') LOOP
      IF ref->>'namespaceId' IS DISTINCT FROM ns OR COALESCE(ref->>'id','') !~ '^sec_[0-9a-f-]{36}$'
        OR COALESCE(ref->>'digest','') !~ '^[a-f0-9]{64}$' OR COALESCE(ref->>'version','') = '' THEN
        RETURN false;
      END IF;
    END LOOP;
  END LOOP;
  RETURN true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.platform_snapshot_valid(jsonb,text,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.platform_snapshot_valid(jsonb,text,text,text) TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions ADD CONSTRAINT agent_revisions_platform_scope CHECK (
  NOT (admitted_spec ? 'platform') OR
  (admitted_spec #>> '{harness,mode}' = 'dedicated' AND
   occ.platform_snapshot_valid(admitted_spec->'platform',namespace_id,agent_id,id))
);
