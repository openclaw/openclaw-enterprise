ALTER TABLE occ.model_providers
  ADD COLUMN openclaw_provider text
  CONSTRAINT model_providers_openclaw_provider_check CHECK (openclaw_provider IN ('openai', 'google'));
--> statement-breakpoint
GRANT UPDATE (openclaw_provider) ON occ.model_providers TO occ_app;
