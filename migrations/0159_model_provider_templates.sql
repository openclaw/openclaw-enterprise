CREATE TABLE occ.model_provider_templates (
  model_provider_id text NOT NULL REFERENCES occ.model_providers(id) ON DELETE CASCADE,
  connection_template_id text NOT NULL
    REFERENCES occ.connection_templates(installation_template_id) ON DELETE RESTRICT,
  PRIMARY KEY (model_provider_id, connection_template_id)
);
--> statement-breakpoint
INSERT INTO occ.model_provider_templates (model_provider_id, connection_template_id)
SELECT id, connection_template_id FROM occ.model_providers;
--> statement-breakpoint
ALTER TABLE occ.model_providers DROP COLUMN connection_template_id;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON occ.model_provider_templates TO occ_app;
