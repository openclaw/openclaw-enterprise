-- Absence of a policy is disabled. Enabling requires explicit bounds and never
-- changes the Installation's existing metadata-recording default.
CREATE TABLE occ.installation_audit_capture_policy (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id),
  version uuid NOT NULL,
  enabled boolean NOT NULL,
  allow_namespace_override boolean NOT NULL,
  allow_audit_deletion boolean NOT NULL,
  content_retention_days integer,
  max_item_bytes integer,
  capacity_bytes bigint,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT installation_audit_capture_bounds CHECK (
    (NOT enabled AND content_retention_days IS NULL AND max_item_bytes IS NULL AND capacity_bytes IS NULL)
    OR (enabled AND content_retention_days IS NOT NULL AND max_item_bytes IS NOT NULL AND capacity_bytes IS NOT NULL
      AND content_retention_days BETWEEN 1 AND 3652424
      AND max_item_bytes BETWEEN 1 AND 8388608
      AND capacity_bytes BETWEEN max_item_bytes + 28 AND 9007199254740991
      AND updated_at + make_interval(days => content_retention_days) < '10000-01-01'::timestamptz)
  ),
  CONSTRAINT installation_audit_capture_time CHECK (isfinite(updated_at))
);
--> statement-breakpoint
CREATE TABLE occ.namespace_audit_capture_policy (
  namespace_id text PRIMARY KEY REFERENCES occ.namespaces(id) ON DELETE CASCADE,
  installation_id text NOT NULL REFERENCES occ.installation(id),
  version uuid NOT NULL,
  enabled boolean NOT NULL,
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
--> statement-breakpoint
-- Policy mutations and payload inserts serialize on a policy-only advisory lock.
-- The lock exists even before the first Namespace override row does; no business
-- Namespace/Agent row is locked by the background writer.
CREATE FUNCTION occ.lock_namespace_audit_capture_policy() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_installation text; v_namespace text;
BEGIN
  IF TG_OP = 'DELETE' THEN v_installation := OLD.installation_id; v_namespace := OLD.namespace_id;
  ELSE v_installation := NEW.installation_id; v_namespace := NEW.namespace_id; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.installation_id <> OLD.installation_id OR NEW.namespace_id <> OLD.namespace_id) THEN
    RAISE EXCEPTION 'audit policy scope is immutable' USING ERRCODE='P0001';
  END IF;
  PERFORM 1 FROM occ.installation_audit_capture_policy WHERE installation_id=v_installation FOR SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('occ.audit-content-policy:' || v_installation || ':' || v_namespace, 0));
  IF TG_OP='UPDATE' AND NEW.enabled IS DISTINCT FROM OLD.enabled AND NEW.version=OLD.version THEN
    RAISE EXCEPTION 'audit policy change requires a new version' USING ERRCODE='P0001';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END $$;
--> statement-breakpoint
CREATE TRIGGER namespace_audit_capture_policy_lock BEFORE INSERT OR UPDATE OR DELETE ON occ.namespace_audit_capture_policy
  FOR EACH ROW EXECUTE FUNCTION occ.lock_namespace_audit_capture_policy();
--> statement-breakpoint
CREATE FUNCTION occ.require_installation_audit_capture_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ROW(NEW.enabled,NEW.allow_namespace_override,NEW.allow_audit_deletion,NEW.content_retention_days,NEW.max_item_bytes,NEW.capacity_bytes)
    IS DISTINCT FROM ROW(OLD.enabled,OLD.allow_namespace_override,OLD.allow_audit_deletion,OLD.content_retention_days,OLD.max_item_bytes,OLD.capacity_bytes)
    AND NEW.version=OLD.version THEN RAISE EXCEPTION 'audit policy change requires a new version' USING ERRCODE='P0001'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER installation_audit_capture_version BEFORE UPDATE ON occ.installation_audit_capture_policy
  FOR EACH ROW EXECUTE FUNCTION occ.require_installation_audit_capture_version();
--> statement-breakpoint
CREATE TABLE occ.audit_content_usage (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id),
  used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0)
);
--> statement-breakpoint
CREATE TABLE occ.audit_content_descriptors (
  event_id text NOT NULL REFERENCES occ.audit_events(id),
  ordinal smallint NOT NULL CHECK (ordinal BETWEEN 0 AND 15),
  namespace_id text NOT NULL,
  agent_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('message_input','message_output','http_message_list','model_request','model_response','model_error','tool_arguments','tool_result','review_explanation','channel_message_edit','attachment_details')),
  original_status text NOT NULL CHECK (original_status IN ('captured','truncated','redacted','disabled','unavailable')),
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 100),
  ref uuid UNIQUE,
  expires_at timestamptz,
  removed_at timestamptz,
  removal_reason text CHECK (removal_reason IN ('expired','deleted')),
  PRIMARY KEY (event_id, ordinal),
  CONSTRAINT audit_content_descriptor_reference CHECK (
    (original_status IN ('captured','truncated') AND ref IS NOT NULL AND expires_at IS NOT NULL)
    OR (original_status = 'redacted' AND ((ref IS NULL AND expires_at IS NULL) OR (ref IS NOT NULL AND expires_at IS NOT NULL)))
    OR (original_status IN ('disabled','unavailable') AND ref IS NULL AND expires_at IS NULL)
  ),
  CONSTRAINT audit_content_descriptor_removal CHECK ((removed_at IS NULL) = (removal_reason IS NULL)),
  CONSTRAINT audit_content_descriptor_expiry CHECK (expires_at IS NULL OR (isfinite(expires_at) AND expires_at < '10000-01-01'::timestamptz))
);
--> statement-breakpoint
CREATE INDEX audit_content_descriptors_expiry_idx ON occ.audit_content_descriptors (expires_at, event_id, ordinal)
  WHERE ref IS NOT NULL AND removed_at IS NULL;
--> statement-breakpoint
CREATE TABLE occ.audit_content_payloads (
  ref uuid PRIMARY KEY REFERENCES occ.audit_content_descriptors(ref),
  installation_id text NOT NULL REFERENCES occ.installation(id),
  key_id text NOT NULL CHECK (length(key_id) BETWEEN 1 AND 100),
  media_type text NOT NULL CHECK (media_type IN ('text/plain','application/json')),
  sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 28 AND 8388636),
  stored_bytes integer GENERATED ALWAYS AS (octet_length(sealed)) STORED
);
--> statement-breakpoint
CREATE FUNCTION occ.audit_content_reserve_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_capacity bigint; v_max_item integer; v_days integer; v_allow_override boolean; v_namespace text; v_agent text; v_expiry timestamptz; v_status text; v_version text; v_descriptor_version text; v_override_version text; v_override_enabled boolean;
BEGIN
  SELECT policy.capacity_bytes, policy.max_item_bytes, policy.content_retention_days, policy.allow_namespace_override, policy.version::text
  INTO v_capacity, v_max_item, v_days, v_allow_override, v_version
  FROM occ.installation_audit_capture_policy policy
  WHERE policy.installation_id = NEW.installation_id AND policy.enabled FOR SHARE;
  IF v_capacity IS NULL THEN RAISE EXCEPTION 'audit content capture disabled' USING ERRCODE = 'P0001'; END IF;
  SELECT descriptor.namespace_id, descriptor.agent_id, descriptor.expires_at, descriptor.original_status, descriptor.policy_version
  INTO v_namespace, v_agent, v_expiry, v_status, v_descriptor_version
  FROM occ.audit_content_descriptors descriptor JOIN occ.audit_events event ON event.id = descriptor.event_id
  WHERE descriptor.ref = NEW.ref AND descriptor.removed_at IS NULL
    AND event.namespace_id = descriptor.namespace_id AND event.resource_kind = 'agent' AND event.resource_id = descriptor.agent_id
  FOR SHARE OF descriptor;
  IF v_namespace IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('occ.audit-content-policy:' || NEW.installation_id || ':' || v_namespace, 0));
    IF v_allow_override THEN
      SELECT n.version::text,n.enabled INTO v_override_version,v_override_enabled FROM occ.namespace_audit_capture_policy n
        WHERE n.installation_id=NEW.installation_id AND n.namespace_id=v_namespace;
      IF v_override_version IS NOT NULL THEN v_version := v_version || '.' || v_override_version; END IF;
    END IF;
  END IF;
  IF v_namespace IS NULL OR v_status NOT IN ('captured','truncated','redacted') OR v_expiry <= clock_timestamp()
    OR v_expiry > clock_timestamp() + make_interval(secs => v_days::double precision * 86400 + 60) OR octet_length(NEW.sealed) > v_max_item + 28
    OR v_override_enabled IS FALSE OR v_descriptor_version IS DISTINCT FROM v_version THEN
    RAISE EXCEPTION 'audit content policy or scope mismatch' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO occ.audit_content_usage (installation_id, used_bytes) VALUES (NEW.installation_id, 0)
    ON CONFLICT (installation_id) DO NOTHING;
  UPDATE occ.audit_content_usage SET used_bytes = used_bytes + octet_length(NEW.sealed)
    WHERE installation_id = NEW.installation_id AND used_bytes + octet_length(NEW.sealed) <= v_capacity;
  IF NOT FOUND THEN RAISE EXCEPTION 'audit content capacity exceeded' USING ERRCODE = 'P0001'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_content_capacity AFTER INSERT ON occ.audit_content_payloads
  FOR EACH ROW EXECUTE FUNCTION occ.audit_content_reserve_capacity();
--> statement-breakpoint
CREATE FUNCTION occ.audit_content_release_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  UPDATE occ.audit_content_usage SET used_bytes = used_bytes - OLD.stored_bytes WHERE installation_id = OLD.installation_id;
  RETURN OLD;
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_content_capacity_release AFTER DELETE ON occ.audit_content_payloads
  FOR EACH ROW EXECUTE FUNCTION occ.audit_content_release_capacity();
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON occ.installation_audit_capture_policy, occ.namespace_audit_capture_policy TO occ_app;
--> statement-breakpoint
GRANT SELECT ON occ.audit_content_usage TO occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.audit_content_descriptors, occ.audit_content_payloads TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.expire_audit_content(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  WITH due AS MATERIALIZED (
    SELECT event_id, ordinal, ref FROM occ.audit_content_descriptors
    WHERE expires_at <= clock_timestamp() AND ref IS NOT NULL AND removed_at IS NULL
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
REVOKE ALL ON FUNCTION occ.expire_audit_content(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.expire_audit_content(integer) TO occ_app;
--> statement-breakpoint
-- Metadata and descriptors share the pre-existing metadata budget. Payload
-- ciphertext has its own separately configured quota; work State and tombstones
-- are business records and must never be gated by this budget.
CREATE FUNCTION occ.audit_metadata_used_bytes() RETURNS bigint
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_total_relation_size('occ.audit_events'::regclass) + pg_total_relation_size('occ.audit_content_descriptors'::regclass)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.audit_metadata_used_bytes() FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.audit_metadata_used_bytes() TO occ_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.control_plane_audit_capacity_available() RETURNS boolean
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN occ.audit_metadata_used_bytes() < occ.control_plane_audit_max_bytes();
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.guard_audit_append_headroom() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF occ.audit_metadata_used_bytes() >= occ.control_plane_audit_max_bytes() * TG_ARGV[0]::integer / 100 THEN
    RAISE EXCEPTION 'Audit storage headroom for this source reached' USING ERRCODE = '53400', CONSTRAINT = TG_ARGV[1];
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER control_plane_audit_append_limits ON occ.audit_events;
--> statement-breakpoint
DROP TRIGGER audit_runtime_and_chat_append_limits ON occ.audit_events;
--> statement-breakpoint
CREATE TRIGGER audit_all_append_limits BEFORE INSERT ON occ.audit_events FOR EACH ROW
  EXECUTE FUNCTION occ.guard_control_plane_audit_append();
--> statement-breakpoint
DROP TRIGGER gateway_runtime_audit_headroom ON occ.audit_events;
--> statement-breakpoint
CREATE TRIGGER gateway_runtime_audit_headroom
BEFORE INSERT ON occ.audit_events FOR EACH ROW
WHEN (NEW.kind = 'runtime_activity' AND (
  NEW.details->>'runtimeSource' IN ('openclaw', 'codex')
  OR NEW.details->'__occAuditMetadata'->>'source' IN ('openclaw', 'codex')
))
EXECUTE FUNCTION occ.guard_audit_append_headroom('90', 'gateway_runtime_audit_capacity');
--> statement-breakpoint
CREATE TRIGGER audit_content_descriptor_headroom BEFORE INSERT ON occ.audit_content_descriptors FOR EACH ROW
  EXECUTE FUNCTION occ.guard_audit_append_headroom('90', 'audit_content_descriptor_capacity');
--> statement-breakpoint
CREATE INDEX audit_events_retention_idx ON occ.audit_events (occurred_at, id);
--> statement-breakpoint
-- No row means indefinite metadata retention, preserving existing installations.
CREATE TABLE occ.audit_metadata_retention_policy (
  installation_id text PRIMARY KEY REFERENCES occ.installation(id), version uuid NOT NULL,
  retention_days integer NOT NULL CHECK (retention_days BETWEEN 1 AND 3652424),
  updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT audit_metadata_retention_time CHECK (isfinite(updated_at) AND updated_at + make_interval(days => retention_days) < '10000-01-01'::timestamptz)
);
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON occ.audit_metadata_retention_policy TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.expire_audit_metadata(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
DECLARE v_days integer; v_ids text[]; v_count integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'invalid expiry batch'; END IF;
  SELECT retention_days INTO v_days FROM occ.audit_metadata_retention_policy LIMIT 1;
  IF v_days IS NULL THEN RETURN 0; END IF;
  SELECT array_agg(id) INTO v_ids FROM (
    SELECT event.id FROM occ.audit_events event
    WHERE event.occurred_at < clock_timestamp() - make_interval(days => v_days)
      AND NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
        WHERE descriptor.event_id = event.id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
          AND descriptor.expires_at > clock_timestamp())
    ORDER BY event.occurred_at, event.id LIMIT p_limit FOR UPDATE OF event SKIP LOCKED
  ) due;
  IF v_ids IS NULL THEN RETURN 0; END IF;
  -- Re-check after holding FOR UPDATE locks on audit_events so a concurrent
  -- content attachment that committed before the lock is never deleted.
  SELECT array_agg(id) INTO v_ids FROM unnest(v_ids) AS id
  WHERE NOT EXISTS (SELECT 1 FROM occ.audit_content_descriptors descriptor
    WHERE descriptor.event_id = id AND descriptor.ref IS NOT NULL AND descriptor.removed_at IS NULL
      AND descriptor.expires_at > clock_timestamp());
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
REVOKE ALL ON FUNCTION occ.expire_audit_metadata(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.expire_audit_metadata(integer) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.hold_audit_event(p_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, occ, pg_temp AS $$
BEGIN
  PERFORM 1 FROM occ.audit_events WHERE id = p_id FOR KEY SHARE;
  RETURN FOUND;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.hold_audit_event(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.hold_audit_event(text) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.guard_audit_event_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('occ.audit_retention_delete', true) = 'on'
     AND current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = TG_RELID)) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_events is immutable' USING ERRCODE = '55000';
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.guard_audit_event_mutation() FROM PUBLIC, occ_app;
--> statement-breakpoint
DROP TRIGGER audit_events_are_append_only ON occ.audit_events;
--> statement-breakpoint
CREATE TRIGGER audit_events_are_append_only BEFORE UPDATE OR DELETE ON occ.audit_events
  FOR EACH ROW EXECUTE FUNCTION occ.guard_audit_event_mutation();
