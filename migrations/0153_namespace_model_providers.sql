SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
ALTER TABLE occ.model_providers
  ADD COLUMN namespace_id text REFERENCES occ.namespaces(id) ON DELETE RESTRICT,
  DROP CONSTRAINT model_providers_connection_template_id_fkey,
  ADD CONSTRAINT model_providers_connection_template_id_fkey
    FOREIGN KEY (connection_template_id) REFERENCES occ.connection_templates(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE occ.connection_templates DROP COLUMN installation_static_template_id;
--> statement-breakpoint
-- A Template's scope and authentication method are immutable. Check both
-- when linking it to a provider; OCC checks its versioned destinations.
CREATE FUNCTION occ.guard_model_provider_template() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, occ AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM occ.connection_templates
    WHERE id = NEW.connection_template_id AND static_key
      AND (namespace_id IS NULL OR namespace_id = NEW.namespace_id)
  ) THEN
    RAISE EXCEPTION 'Model provider requires a Static Template available in its scope' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER model_provider_template_scope
  BEFORE INSERT OR UPDATE OF connection_template_id, namespace_id ON occ.model_providers
  FOR EACH ROW EXECUTE FUNCTION occ.guard_model_provider_template();
