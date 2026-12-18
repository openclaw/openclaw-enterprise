ALTER TABLE occ.model_providers
  ADD COLUMN namespace_id text REFERENCES occ.namespaces(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE occ.model_provider_templates
  DROP CONSTRAINT model_provider_templates_connection_template_id_fkey,
  ADD FOREIGN KEY (connection_template_id) REFERENCES occ.connection_templates(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE occ.connection_templates DROP COLUMN installation_template_id;
--> statement-breakpoint
-- Both scopes are fixed at creation. Check each link once; OCC checks the
-- Template's current authentication method and destinations before use.
CREATE FUNCTION occ.guard_model_provider_template() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM occ.connection_templates t, occ.model_providers p
    WHERE t.id = NEW.connection_template_id AND p.id = NEW.model_provider_id
      AND (t.namespace_id IS NULL OR t.namespace_id = p.namespace_id)
  ) THEN
    RAISE EXCEPTION 'Template unavailable in the model provider scope' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER model_provider_template_scope
  BEFORE INSERT OR UPDATE ON occ.model_provider_templates
  FOR EACH ROW EXECUTE FUNCTION occ.guard_model_provider_template();
