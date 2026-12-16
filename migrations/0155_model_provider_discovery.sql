-- Existing catalogs stay manual. Discovery can only be enabled by editing the provider.
ALTER TABLE occ.model_providers
  ADD COLUMN discovery text CHECK (discovery IN ('all', 'specific')),
  DROP CONSTRAINT model_providers_models_check,
  DROP CONSTRAINT model_providers_check,
  ADD CONSTRAINT model_providers_models_check
    CHECK (jsonb_typeof(models) = 'array' AND jsonb_array_length(models) <= 256),
  ADD CONSTRAINT model_providers_check CHECK (
    discovery IS NOT DISTINCT FROM 'all' OR (
      jsonb_array_length(models) > 0 AND
      (default_model_id IS NULL OR models @> jsonb_build_array(jsonb_build_object('id', default_model_id)))
    )
  );
--> statement-breakpoint
GRANT UPDATE (discovery) ON occ.model_providers TO occ_app;
