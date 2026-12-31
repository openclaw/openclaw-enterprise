-- Only a deliberate, committed defer creates a handoff. Legacy started work
-- has no handoff and remains cleanup-only. No Kubernetes evidence is backfilled.
CREATE TABLE occ.gateway_version_continuations (
  work_id text PRIMARY KEY REFERENCES occ.gateway_version_placements(work_id) ON DELETE CASCADE,
  consumed_by uuid,
  taken boolean NOT NULL,
  job_uid text NOT NULL CHECK (job_uid ~ '^[A-Za-z0-9._:-]{1,128}$'),
  pod_uid text NOT NULL CHECK (pod_uid ~ '^[A-Za-z0-9._:-]{1,128}$'),
  pod_name text NOT NULL CHECK (length(pod_name) BETWEEN 1 AND 253 AND pod_name ~ '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$'),
  image_digest text NOT NULL CHECK (image_digest ~ '^sha256:[0-9a-f]{64}$'),
  config_digest text NOT NULL CHECK (config_digest ~ '^sha256:[0-9a-f]{64}$'),
  deadline_ms bigint NOT NULL CHECK (deadline_ms BETWEEN 1 AND 9007199254740991),
  refusal_code text CHECK (refusal_code ~ '^GATEWAY_VERSION_[A-Z_]{1,55}$'),
  denied_kind text CHECK (denied_kind IN ('agent','configuration')),
  grant_evidence jsonb CHECK (jsonb_typeof(grant_evidence) = 'object'),
  CHECK (grant_evidence IS NULL OR denied_kind IS NOT NULL),
  CHECK (denied_kind IS NULL OR (refusal_code IS NOT NULL AND refusal_code IN ('GATEWAY_VERSION_CREATE_AUTHORIZATION','GATEWAY_VERSION_DISPATCH_AUTHORIZATION','GATEWAY_VERSION_SETTLEMENT_AUTHORIZATION'))),
  CHECK (refusal_code IS NULL OR (private_version IS NULL AND taken AND consumed_by IS NOT NULL)),
  CHECK (NOT taken OR consumed_by IS NOT NULL),
  private_version text CHECK (length(private_version) <= 64 AND
    private_version ~ '^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$')
);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE, UPDATE (consumed_by, taken, private_version, refusal_code, denied_kind, grant_evidence) ON occ.gateway_version_continuations TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.bind_gateway_version_continuation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.state = 'queued' AND NEW.state = 'claimed' THEN
    UPDATE occ.gateway_version_continuations SET consumed_by = NEW.claim_token
      WHERE work_id = NEW.idempotency_key AND consumed_by IS NULL AND NOT taken;
  ELSIF NEW.state = 'queued' THEN
    -- A deliberate defer arms a row in this same transaction. A
    -- recovered claim retains cleanup identity, never its predecessor’s result.
    UPDATE occ.gateway_version_continuations SET private_version = NULL, taken = true
      WHERE work_id = NEW.idempotency_key AND consumed_by IS NOT NULL;
  ELSE
    DELETE FROM occ.gateway_version_continuations WHERE work_id = NEW.idempotency_key;
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER controller_work_gateway_version_continuation
AFTER UPDATE OF state ON occ.controller_work
FOR EACH ROW WHEN (NEW.work_kind = 'gateway_version' AND OLD.state IS DISTINCT FROM NEW.state)
EXECUTE FUNCTION occ.bind_gateway_version_continuation();

--> statement-breakpoint
-- A failed/crashed save must never arm the next claim without a committed defer.
CREATE FUNCTION occ.require_gateway_version_defer() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT FROM occ.gateway_version_continuations c
    JOIN occ.controller_work w ON w.idempotency_key=c.work_id
    WHERE c.work_id=NEW.work_id AND c.consumed_by IS NULL AND w.state <> 'queued') THEN
    RAISE EXCEPTION 'Gateway inspection handoff requires a deferred claim.' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER gateway_continuation_requires_defer
AFTER INSERT OR UPDATE ON occ.gateway_version_continuations DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.consumed_by IS NULL) EXECUTE FUNCTION occ.require_gateway_version_defer();
