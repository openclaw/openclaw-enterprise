-- Only the protected staging handoff supplies these pins. Apply supplies choices later.
CREATE TABLE occ.gateway_import_previews (
  installation_id text NOT NULL REFERENCES occ.installation(id) ON DELETE CASCADE,
  namespace_id text NOT NULL REFERENCES occ.namespaces(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  preview_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  staging_retained_until timestamptz NOT NULL,
  consumed_at timestamptz,
  name text NOT NULL,
  configuration jsonb NOT NULL,
  source_id text NOT NULL,
  model_provider_id text,
  compute_id text NOT NULL,
  compute_implementation text NOT NULL,
  restore_id text NOT NULL,
  archive_digest text NOT NULL,
  image_digest text NOT NULL,
  inventory_digest text NOT NULL,
  PRIMARY KEY (installation_id, namespace_id, actor_id, preview_id),
  CONSTRAINT gateway_import_preview_shape CHECK (
    preview_id ~ '^[A-Za-z0-9._:-]{1,128}$'
    AND restore_id ~ '^[A-Za-z0-9][A-Za-z0-9._~-]*$'
    AND archive_digest ~ '^[a-f0-9]{64}$'
    AND image_digest ~ '^sha256:[a-f0-9]{64}$'
    AND inventory_digest ~ '^[a-f0-9]{64}$'
    AND isfinite(expires_at) AND isfinite(staging_retained_until)
    AND jsonb_typeof(configuration) = 'object'
  )
);
--> statement-breakpoint
REVOKE ALL ON occ.gateway_import_previews FROM PUBLIC, occ_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE (consumed_at) ON occ.gateway_import_previews TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.agent_provisioning_work ADD CONSTRAINT agent_provisioning_restore_plan
CHECK (NOT (plan ? 'gatewayRestore') OR (
  plan->>'executionMode' = 'dedicated' AND NOT (plan ? 'initialWorkspaceFiles')
  AND jsonb_typeof(plan->'gatewayRestore') = 'object'
  AND (plan->'gatewayRestore') ?& ARRAY['previewId','restoreId','archiveDigest','imageDigest','inventoryDigest','workspaceManifestDigest','computeImplementation','deadlineAt']
  AND (plan->'gatewayRestore') - ARRAY['previewId','restoreId','archiveDigest','imageDigest','inventoryDigest','workspaceManifestDigest','computeImplementation','deadlineAt'] = '{}'::jsonb
  AND isfinite((plan->'gatewayRestore'->>'deadlineAt')::timestamptz)
) IS TRUE);
