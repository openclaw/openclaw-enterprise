-- The revision that was last activated with a live-write verification delivery. It anchors the
-- deployment-boundary gate: maintenance of that revision keeps the admitted launch shape, while
-- revisions admitted before any recorded write keep their original no-setup shape.
ALTER TABLE occ.workspace_live_writes
  ADD COLUMN verified_revision_id text
  CONSTRAINT workspace_live_writes_verified_revision_length
    CHECK (verified_revision_id IS NULL OR char_length(verified_revision_id) BETWEEN 1 AND 256);
--> statement-breakpoint
GRANT UPDATE (verified_revision_id) ON occ.workspace_live_writes TO occ_app;
