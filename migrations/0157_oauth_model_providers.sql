-- Any Installation Template can be referenced. OCC checks its mode and
-- approval of the inference POST when publishing a provider and deploying.
ALTER TABLE occ.model_providers
  DROP CONSTRAINT model_providers_connection_template_id_fkey;
--> statement-breakpoint
ALTER TABLE occ.connection_templates
  DROP COLUMN installation_static_template_id,
  ADD COLUMN installation_template_id text
    GENERATED ALWAYS AS (CASE WHEN namespace_id IS NULL THEN id END) STORED UNIQUE;
--> statement-breakpoint
ALTER TABLE occ.model_providers
  ADD FOREIGN KEY (connection_template_id)
  REFERENCES occ.connection_templates(installation_template_id) ON DELETE RESTRICT;
