ALTER TABLE occ.scim_users RENAME COLUMN external_id TO directory_anchor;
--> statement-breakpoint
ALTER TABLE occ.scim_users ALTER COLUMN directory_anchor DROP NOT NULL,
  ALTER COLUMN method_id DROP NOT NULL, ADD COLUMN external_id text,
  ADD CONSTRAINT scim_anchor_method_pair CHECK ((directory_anchor IS NULL) = (method_id IS NULL));
--> statement-breakpoint
UPDATE occ.scim_users SET external_id=directory_anchor WHERE NOT deleted;
--> statement-breakpoint
CREATE UNIQUE INDEX scim_directory_external_id ON occ.scim_users
  (installation_id, source_id, external_id) WHERE NOT deleted AND external_id IS NOT NULL;
--> statement-breakpoint
GRANT UPDATE (external_id) ON occ.scim_users TO occ_app;
