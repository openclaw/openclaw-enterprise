ALTER TABLE occ.gateway_import_previews ADD COLUMN destination_binding_digest text;
--> statement-breakpoint
-- Preserve original preview pins and deadlines for staging retirement. Old rows have
-- no reviewed destination; the admission repository excludes them from lookup and consume.
ALTER TABLE occ.gateway_import_previews ADD CONSTRAINT gateway_import_preview_destination_binding
  CHECK (destination_binding_digest IS NOT NULL AND destination_binding_digest ~ '^[a-f0-9]{64}$') NOT VALID;
