-- Keep the original cleanup owner private, even after the last credential is gone.
ALTER TABLE occ.namespaces
  ADD COLUMN cleanup_owner text,
  ADD CONSTRAINT namespaces_cleanup_owner_valid
    CHECK (cleanup_owner IS NULL OR (participants_ran AND cleanup_owner ~ '^[0-9a-f]{64}$'));
--> statement-breakpoint
GRANT UPDATE (cleanup_owner) ON occ.namespaces TO occ_app;
