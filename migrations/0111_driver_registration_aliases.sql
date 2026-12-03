-- Verified cutover aliases from pre-normalization full-configuration InstalledDriver
-- digests to the canonical identity digest of the same Installation configuration.
CREATE TABLE occ.driver_registration_aliases (
  driver_id text NOT NULL,
  implementation text NOT NULL,
  legacy_configuration_id text NOT NULL,
  canonical_configuration_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (driver_id, implementation, legacy_configuration_id),
  CONSTRAINT driver_registration_aliases_driver_valid CHECK (
    char_length(driver_id) BETWEEN 1 AND 200 AND driver_id = btrim(driver_id)
  ),
  CONSTRAINT driver_registration_aliases_implementation_valid CHECK (
    char_length(implementation) BETWEEN 1 AND 200 AND implementation = btrim(implementation)
  ),
  CONSTRAINT driver_registration_aliases_legacy_valid CHECK (
    legacy_configuration_id ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT driver_registration_aliases_canonical_valid CHECK (
    canonical_configuration_id ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT driver_registration_aliases_distinct CHECK (
    legacy_configuration_id <> canonical_configuration_id
  )
);
--> statement-breakpoint
CREATE INDEX driver_registration_aliases_canonical_idx
  ON occ.driver_registration_aliases (driver_id, implementation, canonical_configuration_id);
--> statement-breakpoint
CREATE TRIGGER driver_registration_aliases_are_immutable
BEFORE UPDATE OR DELETE ON occ.driver_registration_aliases FOR EACH ROW
EXECUTE FUNCTION occ.reject_row_mutation();
--> statement-breakpoint
REVOKE ALL ON occ.driver_registration_aliases FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON occ.driver_registration_aliases TO occ_app;
