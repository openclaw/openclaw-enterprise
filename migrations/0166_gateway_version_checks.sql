-- A metadata check owns no Agent, archive, Configuration or deployment.
ALTER TABLE occ.controller_work
  ADD COLUMN backup_version text,
  ADD COLUMN gateway_image_digest text,
  ADD COLUMN gateway_package_version text,
  ADD COLUMN gateway_version_started boolean NOT NULL DEFAULT false,
  ADD COLUMN gateway_creation_resolved boolean NOT NULL DEFAULT false,
  ADD COLUMN gateway_creation_receipt text,
  DROP CONSTRAINT controller_work_kind_valid,
  ADD CONSTRAINT controller_work_kind_valid CHECK (work_kind IN ('lifecycle', 'provisioning', 'gateway_version')),
  ADD CONSTRAINT controller_work_version_check_valid CHECK (
    (work_kind = 'gateway_version'
      AND idempotency_key ~ '^ivc_[0-9a-f]{64}$'
      AND backup_version IS NOT NULL AND char_length(backup_version) <= 64
      AND backup_version ~ '^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$'
      AND gateway_image_digest IS NOT NULL AND gateway_image_digest ~ '^sha256:[0-9a-f]{64}$'
      AND (state = 'succeeded') = (gateway_package_version IS NOT NULL)
      AND (state <> 'succeeded' OR (gateway_version_started AND gateway_creation_resolved AND gateway_creation_receipt IS NOT NULL))
      AND (NOT gateway_creation_resolved OR gateway_version_started OR gateway_creation_receipt IS NULL)
      AND (gateway_creation_receipt IS NULL OR (gateway_creation_resolved AND gateway_creation_receipt ~ '^[A-Za-z0-9._:-]{1,128}$'))
      AND (gateway_package_version IS NULL OR (char_length(gateway_package_version) <= 64
        AND gateway_package_version ~ '^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$')))
    OR (work_kind <> 'gateway_version' AND NOT gateway_version_started AND NOT gateway_creation_resolved AND gateway_creation_receipt IS NULL AND backup_version IS NULL
      AND gateway_image_digest IS NULL AND gateway_package_version IS NULL)
  ),
  DROP CONSTRAINT controller_work_namespace_target_valid,
  ADD CONSTRAINT controller_work_namespace_target_valid CHECK (
    (work_kind = 'lifecycle' AND agent_id IS NULL AND revision_id IS NULL
      AND namespace_target IS NOT NULL
      AND namespace_target IN ('ready', 'deleted') AND agent_target IS NULL)
    OR (work_kind = 'lifecycle' AND agent_id IS NOT NULL AND revision_id IS NULL
      AND namespace_target IS NULL AND agent_target IS NOT NULL
      AND agent_target IN ('stopped', 'deleted', 'sandbox_policy'))
    OR (work_kind = 'lifecycle' AND agent_id IS NOT NULL AND revision_id IS NOT NULL
      AND namespace_target IS NULL
      AND (agent_target IS NULL OR agent_target = 'credentials_withdrawn'))
    OR (work_kind IN ('provisioning', 'gateway_version') AND agent_id IS NULL AND revision_id IS NULL
      AND namespace_target IS NULL AND agent_target IS NULL)
    OR (work_kind = 'lifecycle' AND agent_id IS NULL AND revision_id IS NULL
      AND namespace_target IS NULL AND agent_target IS NULL
      AND idempotency_key ~ '^agent_revision:rev_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:repository_cleanup:(retire:)?[0-9a-f]{64}$')
  );
--> statement-breakpoint
CREATE UNIQUE INDEX controller_work_active_version_check ON occ.controller_work (namespace_id)
  WHERE work_kind = 'gateway_version' AND state IN ('queued', 'claimed');
--> statement-breakpoint
GRANT UPDATE (gateway_package_version, gateway_version_started, gateway_creation_resolved, gateway_creation_receipt) ON occ.controller_work TO occ_app;
