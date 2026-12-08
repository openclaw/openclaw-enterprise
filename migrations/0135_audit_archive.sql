-- One current pointer and at most one recoverable job for the singleton Installation.
CREATE TABLE occ.audit_archive_state (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id),
  location_id text NOT NULL CHECK (location_id ~ '^[a-z0-9][a-z0-9_-]{0,63}$'),
  volume_id uuid NOT NULL DEFAULT gen_random_uuid(), volume_verified boolean NOT NULL DEFAULT false,
  epoch uuid NOT NULL DEFAULT gen_random_uuid(),
  generation bigint NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND 9007199254740991),
  catalog_key text, catalog_sha256 text, batch_id uuid,
  scan_at timestamptz, scan_id text, sweep_at timestamptz, sweep_id text,
  job_id uuid, job_ids text[],
  batch_rows smallint NOT NULL DEFAULT 128 CHECK (batch_rows BETWEEN 1 AND 128),
  job_failures smallint NOT NULL DEFAULT 0 CHECK (job_failures BETWEEN 0 AND 2),
  job_abandon boolean NOT NULL DEFAULT false,
  cleanup_epoch uuid,
  CHECK ((catalog_key IS NULL AND catalog_sha256 IS NULL AND batch_id IS NULL) OR
         (catalog_key IS NOT NULL AND catalog_sha256 IS NOT NULL AND catalog_sha256 ~ '^[a-f0-9]{64}$' AND batch_id IS NOT NULL)),
  CHECK ((job_id IS NULL AND job_ids IS NULL) OR
         (job_id IS NOT NULL AND job_ids IS NOT NULL AND cardinality(job_ids) BETWEEN 1 AND 128)),
  CHECK ((scan_at IS NULL) = (scan_id IS NULL)),
  CHECK ((sweep_at IS NULL) = (sweep_id IS NULL)),
  CHECK (volume_verified OR (catalog_key IS NULL AND job_id IS NULL AND cleanup_epoch IS NULL)),
  CHECK (cleanup_epoch IS NULL OR (catalog_key IS NULL AND job_id IS NULL AND cleanup_epoch <> epoch)),
  CONSTRAINT audit_archive_job_retry CHECK (NOT job_abandon OR job_id IS NOT NULL)
);
--> statement-breakpoint
REVOKE ALL ON occ.audit_archive_state FROM PUBLIC;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON occ.audit_archive_state TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.invalidate_audit_archive() RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
  UPDATE occ.audit_archive_state s SET cleanup_epoch=epoch, epoch=gen_random_uuid(),
    generation=generation+1, catalog_key=NULL, catalog_sha256=NULL, batch_id=NULL,
    -- A reserved page has not necessarily published. Reconsider it in the next epoch.
    scan_at=CASE WHEN job_id IS NOT NULL AND EXISTS (SELECT 1 FROM occ.audit_events e WHERE e.id=ANY(s.job_ids))
      THEN (SELECT min(e.occurred_at) FROM occ.audit_events e WHERE e.id=ANY(s.job_ids)) ELSE scan_at END,
    scan_id=CASE WHEN job_id IS NOT NULL AND EXISTS (SELECT 1 FROM occ.audit_events e WHERE e.id=ANY(s.job_ids))
      THEN '' ELSE scan_id END,
    job_id=NULL, job_ids=NULL, job_failures=0, job_abandon=false
  WHERE cleanup_epoch IS NULL AND (catalog_key IS NOT NULL OR job_id IS NOT NULL)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.invalidate_audit_archive() FROM PUBLIC,occ_app;
--> statement-breakpoint
ALTER FUNCTION occ.request_agent_audit_deletion(text,text,text) RENAME TO request_agent_audit_deletion_sql;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.request_agent_audit_deletion_sql(text,text,text) FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.request_agent_audit_deletion(p_namespace_id text,p_agent_id text,p_actor_id text) RETURNS occ.agent_audit_deletion_jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE result occ.agent_audit_deletion_jobs;
BEGIN
  result := occ.request_agent_audit_deletion_sql(p_namespace_id,p_agent_id,p_actor_id);
  PERFORM occ.invalidate_audit_archive();
  RETURN result;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.request_agent_audit_deletion(text,text,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.request_agent_audit_deletion(text,text,text) TO occ_app;
--> statement-breakpoint
ALTER FUNCTION occ.expire_audit_metadata(integer) RENAME TO expire_audit_metadata_sql;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.expire_audit_metadata_sql(integer) FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.expire_audit_metadata(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
DECLARE deleted_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  -- Match publication lock order, then invalidate exactly when the existing M4 function deleted rows.
  PERFORM 1 FROM occ.audit_archive_state FOR UPDATE;
  deleted_count := occ.expire_audit_metadata_sql(p_limit);
  IF deleted_count > 0 THEN PERFORM occ.invalidate_audit_archive(); END IF;
  RETURN deleted_count;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.expire_audit_metadata(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.expire_audit_metadata(integer) TO occ_app;
--> statement-breakpoint
ALTER FUNCTION occ.purge_agent_audit_batch(integer) RENAME TO purge_agent_audit_batch_sql;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.purge_agent_audit_batch_sql(integer) FROM PUBLIC,occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.purge_agent_audit_batch(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,occ,pg_temp AS $$
BEGIN
  IF p_limit IS NULL OR p_limit<1 OR p_limit>1000 THEN RAISE EXCEPTION 'invalid purge batch'; END IF;
  IF EXISTS (SELECT 1 FROM occ.audit_archive_state WHERE cleanup_epoch IS NOT NULL) THEN RETURN -1; END IF;
  RETURN occ.purge_agent_audit_batch_sql(p_limit);
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.purge_agent_audit_batch(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.purge_agent_audit_batch(integer) TO occ_app;
