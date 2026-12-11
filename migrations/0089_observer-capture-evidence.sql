CREATE TABLE occ.observer_capture_evidence (
 work_id text PRIMARY KEY,
 contract_id text NOT NULL,
 destination_id text NOT NULL,
 captures jsonb NOT NULL,
 capture_bytes bytea NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CONSTRAINT observer_capture_evidence_invocation_owner
 FOREIGN KEY (work_id)
 REFERENCES occ.observer_invocations(work_id)
 ON UPDATE RESTRICT ON DELETE CASCADE,
 CONSTRAINT observer_capture_evidence_identity_valid CHECK (
 char_length(contract_id) BETWEEN 1 AND 512
 AND contract_id ~ '^[A-Za-z0-9._~:@/-]+$'
 AND char_length(destination_id) BETWEEN 1 AND 512
 AND destination_id ~ '^[A-Za-z0-9._~:@/-]+$'
 ),
 CONSTRAINT observer_capture_evidence_captures_array CHECK (
 jsonb_typeof(captures) = 'array'
 )
);
--> statement-breakpoint
REVOKE ALL ON occ.observer_capture_evidence FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.observer_capture_evidence TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.validate_observer_capture_evidence() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
 invocation_plan jsonb;
BEGIN
 SELECT invocation.plan
 INTO invocation_plan
 FROM occ.observer_invocations AS invocation
 WHERE invocation.work_id = NEW.work_id;
 IF NOT FOUND THEN
 RAISE EXCEPTION 'observer capture evidence requires its invocation owner'
 USING ERRCODE = '23514';
 END IF;
 IF NEW.contract_id <> invocation_plan #>> '{evidenceDestination,contractId}'
 OR NEW.destination_id <> invocation_plan #>> '{evidenceDestination,destinationId}'
 THEN
 RAISE EXCEPTION 'observer capture evidence destination differs from its admitted plan'
 USING ERRCODE = '23514';
 END IF;
 IF jsonb_array_length(NEW.captures) >
 (invocation_plan #>> '{limits,maximumCapturedRecords}')::numeric
 OR octet_length(NEW.capture_bytes) >
 (invocation_plan #>> '{limits,maximumEncodedOutputBytes}')::numeric
 THEN
 RAISE EXCEPTION 'observer capture evidence exceeds its admitted bounds'
 USING ERRCODE = '23514';
 END IF;
 IF TG_OP = 'UPDATE' AND NEW IS DISTINCT FROM OLD THEN
 RAISE EXCEPTION 'observer capture evidence is immutable'
 USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER observer_capture_evidence_is_valid
BEFORE INSERT OR UPDATE ON occ.observer_capture_evidence
FOR EACH ROW EXECUTE FUNCTION occ.validate_observer_capture_evidence();
