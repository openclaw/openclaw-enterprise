-- Keep the original cleanup owner private, even after the last credential is gone.
ALTER TABLE occ.namespaces
  ADD COLUMN cleanup_owner text,
  ADD CONSTRAINT namespaces_cleanup_owner_valid
    CHECK (cleanup_owner IS NULL OR (participants_ran AND cleanup_owner ~ '^[0-9a-f]{64}$'));
--> statement-breakpoint
-- ALTER holds the Namespace lock through commit. Upgrade preflight also runs
-- this guard read-only while the installed release can still finish setup.
DO $$
BEGIN
  IF EXISTS (
    -- Only live rows can be provisioning. Before 0104 the column is absent.
    -- Match the true value that 0104 assigns to every existing row on apply.
    SELECT 1 FROM occ.namespaces n
    WHERE status = 'provisioning'
      AND COALESCE((to_jsonb(n)->>'participants_ran')::boolean, true)
  ) THEN
    RAISE EXCEPTION 'Finish or retire in-progress Namespace setup on the installed release before retrying the upgrade.'
      USING ERRCODE = '55000';
  END IF;
END;
$$;
--> statement-breakpoint
GRANT UPDATE (cleanup_owner) ON occ.namespaces TO occ_app;
