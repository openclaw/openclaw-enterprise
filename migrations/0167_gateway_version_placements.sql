-- Hold the writer lock through installation of the dispatch constraint. An
-- in-flight old writer either commits before this check or meets the new fence.
LOCK TABLE occ.controller_work IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM occ.controller_work
    WHERE work_kind = 'gateway_version' AND state IN ('queued','claimed')
      AND gateway_version_started
      AND NOT (gateway_creation_resolved AND gateway_creation_receipt IS NULL)
  ) THEN
    RAISE EXCEPTION 'Settle outstanding Gateway inspection cleanup on its original placement before upgrading.'
      USING ERRCODE = '55000';
  END IF;
END
$$;
--> statement-breakpoint
-- No backfill: the current Kubernetes target does not prove where a prior request went.
CREATE TABLE occ.gateway_version_placements (
  work_id text PRIMARY KEY REFERENCES occ.controller_work(idempotency_key) ON DELETE CASCADE,
  receipt text NOT NULL,
  CONSTRAINT gateway_version_placements_work_valid CHECK (work_id ~ '^ivc_[0-9a-f]{64}$'),
  CONSTRAINT gateway_version_placements_receipt_valid CHECK (receipt ~ '^[A-Za-z0-9._:-]{1,128}$')
);
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.gateway_version_placements TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.require_gateway_version_placement() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.gateway_version_started THEN RETURN NULL; END IF;
  END IF;
  IF NOT EXISTS (SELECT FROM occ.gateway_version_placements WHERE work_id = NEW.idempotency_key) THEN
    RAISE EXCEPTION 'Gateway inspection intent requires a saved placement receipt.'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER controller_work_gateway_version_placement
AFTER INSERT OR UPDATE OF gateway_version_started ON occ.controller_work
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (NEW.work_kind = 'gateway_version' AND NEW.gateway_version_started)
EXECUTE FUNCTION occ.require_gateway_version_placement();
