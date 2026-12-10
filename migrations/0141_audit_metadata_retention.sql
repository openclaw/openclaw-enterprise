-- Preserve the version when an Installation returns to indefinite retention,
-- cap finite retention so expiry timestamp subtraction cannot underflow, and
-- revoke unused DELETE permission from the application role.
ALTER TABLE occ.audit_metadata_retention_policy ALTER COLUMN retention_days DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE occ.audit_metadata_retention_policy DROP CONSTRAINT audit_metadata_retention_policy_retention_days_check;
--> statement-breakpoint
ALTER TABLE occ.audit_metadata_retention_policy DROP CONSTRAINT audit_metadata_retention_time;
--> statement-breakpoint
ALTER TABLE occ.audit_metadata_retention_policy ADD CONSTRAINT audit_metadata_retention_policy_retention_days_check CHECK (retention_days IS NULL OR retention_days BETWEEN 1 AND 36500);
--> statement-breakpoint
REVOKE DELETE ON occ.audit_metadata_retention_policy FROM occ_app;
--> statement-breakpoint
-- A stable cutoff lets both expiry scans use their time indexes even when
-- nothing is due.
CREATE OR REPLACE FUNCTION occ.expire_audit_content(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  WITH due AS MATERIALIZED (
    SELECT event_id, ordinal, ref FROM occ.audit_content_descriptors
    WHERE expires_at <= statement_timestamp() AND ref IS NOT NULL AND removed_at IS NULL
    ORDER BY expires_at, event_id, ordinal LIMIT p_limit FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM occ.audit_content_payloads payload USING due WHERE payload.ref = due.ref RETURNING payload.ref
  )
  UPDATE occ.audit_content_descriptors descriptor SET removed_at = clock_timestamp(), removal_reason = 'expired'
    FROM due WHERE descriptor.event_id = due.event_id AND descriptor.ordinal = due.ordinal;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.expire_audit_metadata(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_days integer; v_ids text[]; v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  -- Keep the selected policy current until this bounded batch commits.
  SELECT retention_days INTO v_days FROM occ.audit_metadata_retention_policy FOR SHARE;
  IF v_days IS NULL THEN RETURN 0; END IF;
  SELECT array_agg(id) INTO v_ids FROM (
    SELECT event.id FROM occ.audit_events event
    WHERE event.occurred_at < statement_timestamp() - make_interval(days => v_days)
      AND NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
        WHERE descriptor.event_id = event.id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
          AND descriptor.expires_at > statement_timestamp())
    ORDER BY event.occurred_at, event.id LIMIT p_limit FOR UPDATE OF event SKIP LOCKED
  ) due;
  IF v_ids IS NULL THEN RETURN 0; END IF;
  -- Re-check after holding FOR UPDATE locks on audit_events so a concurrent
  -- content attachment that committed before the lock is never deleted.
  SELECT array_agg(id) INTO v_ids FROM unnest(v_ids) AS id
  WHERE NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
    WHERE descriptor.event_id = id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
      AND descriptor.expires_at > statement_timestamp());
  IF v_ids IS NULL THEN RETURN 0; END IF;
  -- Lock descriptors before payloads to match expire_audit_content lock order.
  PERFORM 1 FROM occ.audit_content_descriptors
    WHERE event_id = ANY(v_ids) ORDER BY event_id, ordinal FOR UPDATE;
  DELETE FROM occ.audit_content_payloads payload USING occ.audit_content_descriptors descriptor
    WHERE payload.ref = descriptor.ref AND descriptor.event_id = ANY(v_ids);
  DELETE FROM occ.audit_content_descriptors WHERE event_id = ANY(v_ids);
  PERFORM set_config('occ.audit_retention_delete', 'on', true);
  DELETE FROM occ.audit_events WHERE id = ANY(v_ids);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('occ.audit_retention_delete', 'off', true);
  RETURN v_count;
END $$;
--> statement-breakpoint
-- Reserve 1% for retention receipts. For small budgets target 32 KiB (four
-- standard pages), rounded up to a whole percent, within the final 10%.
-- Keep this inspection helper lock-free so callers never block audit writers.
CREATE OR REPLACE FUNCTION occ.control_plane_audit_capacity_available() RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  budget bigint := occ.control_plane_audit_max_bytes();
  ordinary_percent integer := greatest(90, 100 - ceil(32768.0 * 100 / budget)::integer);
BEGIN
  RETURN occ.audit_metadata_used_bytes() < budget * ordinary_percent / 100;
END $$;
--> statement-breakpoint
-- Descriptors share physical pages in the budget, but skip the event guard.
-- Coordinate their separate 90% check with event admissions on small budgets.
CREATE OR REPLACE FUNCTION occ.guard_audit_append_headroom() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE budget bigint := occ.control_plane_audit_max_bytes();
BEGIN
  IF TG_TABLE_NAME = 'audit_content_descriptors' AND budget / 100 < 32768 THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('occ-audit-capacity', 0));
  END IF;
  IF occ.audit_metadata_used_bytes() >= budget * TG_ARGV[0]::integer / 100 THEN
    RAISE EXCEPTION 'Audit storage headroom for this source reached' USING ERRCODE = '53400', CONSTRAINT = TG_ARGV[1];
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_control_plane_audit_append() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  budget bigint;
  ordinary_percent integer;
  ordinary_limit bigint;
  used bigint;
  doomed_runtime boolean;
  is_retention_receipt boolean;
BEGIN
  IF octet_length(row_to_json(NEW)::text) > 8192 THEN
    RAISE EXCEPTION 'Control plane audit event exceeds its size limit'
      USING ERRCODE = '53400', CONSTRAINT = 'control_plane_audit_event_size';
  END IF;
  budget := occ.control_plane_audit_max_bytes();
  ordinary_percent := greatest(90, 100 - ceil(32768.0 * 100 / budget)::integer);
  ordinary_limit := budget * ordinary_percent / 100;
  used := occ.audit_metadata_used_bytes();
  doomed_runtime := coalesce(
    NEW.kind = 'runtime_activity' AND (
      (coalesce(NEW.details->>'runtimeSource', '') = 'openshell' AND used >= budget * 75 / 100)
      OR ((coalesce(NEW.details->>'runtimeSource', '') IN ('openclaw', 'codex')
           OR coalesce(NEW.details->'__occAuditMetadata'->>'source', '') IN ('openclaw', 'codex'))
          AND used >= budget * 90 / 100)
    ),
    false
  );
  IF used < ordinary_limit AND doomed_runtime THEN
    RETURN NEW;
  END IF;
  is_retention_receipt := coalesce(
    NEW.kind = 'mutation'
    AND NEW.action = 'audit.retention_policy.updated'
    AND NEW.outcome = 'success'
    AND NEW.resource_kind = 'installation'
    AND NEW.namespace_id IS NULL,
    false
  );
  -- Small budgets can lose the entire reserve to concurrent page allocations.
  -- Otherwise serialize only within 128 KiB of the ordinary cutoff or for a
  -- retention receipt spending the reserve.
  IF (used < ordinary_limit AND NOT doomed_runtime AND (budget / 100 < 32768 OR used >= ordinary_limit - 131072))
     OR (used >= ordinary_limit AND is_retention_receipt) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('occ-audit-capacity', 0));
    used := occ.audit_metadata_used_bytes();
  END IF;
  -- The action name alone is not authority. Only the receipt for the policy
  -- version written in this transaction can use the reserve, once per version.
  IF used >= ordinary_limit AND NOT (is_retention_receipt AND EXISTS (
    SELECT 1 FROM occ.audit_metadata_retention_policy p
    WHERE p.installation_id = NEW.resource_id AND p.updated_by = NEW.actor_id
      AND p.xmin = pg_current_xact_id_if_assigned()::xid
      AND NEW.id = 'aud_' || p.version::text
      AND NEW.details->>'metadataRetentionVersion' = p.version::text
      AND NEW.details->'metadataRetentionDays' = coalesce(to_jsonb(p.retention_days), 'null'::jsonb)
      AND used < budget
  )) THEN
    RAISE EXCEPTION 'Control plane audit storage budget reached'
      USING ERRCODE = '53400', CONSTRAINT = 'control_plane_audit_capacity';
  END IF;
  RETURN NEW;
END $$;
