ALTER TABLE occ.namespaces ADD COLUMN participants_ran boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Rows that predate the column have unknown participant history. Treat every one as having run
-- participants so it keeps participant cleanup (fail closed); a pre-existing stuck `deleting`
-- row recovers through the documented grant-RoleBindings-then-retry path.
UPDATE occ.namespaces SET participants_ran = true;
--> statement-breakpoint
-- Application writes stamp the fact; the column-scoped grant mirrors the 0002 status grant.
GRANT UPDATE (participants_ran) ON occ.namespaces TO occ_app;
