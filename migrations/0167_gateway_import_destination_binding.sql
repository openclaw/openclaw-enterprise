ALTER TABLE occ.gateway_import_previews ADD COLUMN destination_binding_digest text;
--> statement-breakpoint
-- These unspent previews have no record of the destination reviewed by the operator.
-- An admitted job owns its restore plan independently of the consumed preview.
DELETE FROM occ.gateway_import_previews WHERE consumed_at IS NULL;
--> statement-breakpoint
-- Keep consumed legacy rows without inventing a binding. Enforce it on every new write.
ALTER TABLE occ.gateway_import_previews ADD CONSTRAINT gateway_import_preview_destination_binding
  CHECK (destination_binding_digest IS NOT NULL AND destination_binding_digest ~ '^[a-f0-9]{64}$') NOT VALID;
