-- Drizzle applies the pending migrations in one transaction. On a fresh database,
-- 0069 inserts its Google starter with now(). Never remove a previously committed
-- Template, including an untouched starter on an existing Installation.
DELETE FROM occ.connection_templates
WHERE NOT EXISTS (SELECT 1 FROM occ.installation)
  AND xmin = pg_current_xact_id()::xid
  AND created_at = transaction_timestamp()
  AND namespace_id IS NULL
  AND current_oauth_version = 1
  AND display_name = 'Google OAuth';
