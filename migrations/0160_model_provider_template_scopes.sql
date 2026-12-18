ALTER TABLE occ.model_provider_templates
  DROP CONSTRAINT model_provider_templates_connection_template_id_fkey,
  ADD CONSTRAINT model_provider_templates_connection_template_id_fkey
    FOREIGN KEY (connection_template_id) REFERENCES occ.connection_templates(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE occ.connection_templates DROP COLUMN installation_template_id;
