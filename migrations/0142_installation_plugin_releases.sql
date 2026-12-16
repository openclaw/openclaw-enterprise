-- A NULL Namespace publishes to the Installation. Keep one immutable package per scope and digest.
ALTER TABLE occ.plugin_releases
  DROP CONSTRAINT plugin_releases_pkey,
  ALTER COLUMN namespace_id DROP NOT NULL,
  ADD COLUMN published boolean NOT NULL DEFAULT true,
  ADD CONSTRAINT plugin_releases_scope_digest_unique UNIQUE NULLS NOT DISTINCT (namespace_id, digest);
--> statement-breakpoint
-- Unpublishing removes a catalog entry while retaining the bytes pinned by existing revisions.
GRANT UPDATE (published) ON occ.plugin_releases TO occ_app;
