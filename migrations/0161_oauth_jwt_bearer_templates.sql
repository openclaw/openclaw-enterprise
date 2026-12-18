-- Browser authorization and signing grants share versioned OAuth destinations.
SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
ALTER TABLE occ.oauth_connection_template_versions
  ADD COLUMN grant_type text NOT NULL DEFAULT 'authorization_code',
  ADD COLUMN audience text,
  ADD COLUMN subject_mode text,
  ADD COLUMN scope_placement text,
  ALTER COLUMN issuer DROP NOT NULL,
  ALTER COLUMN authorization_url DROP NOT NULL,
  ADD CONSTRAINT oauth_template_grant_settings CHECK ((
    (grant_type = 'authorization_code' AND issuer IS NOT NULL AND authorization_url IS NOT NULL
      AND audience IS NULL AND subject_mode IS NULL AND scope_placement IS NULL)
    OR
    (grant_type = 'jwt_bearer' AND mode = 'manual'
      AND issuer IS NULL AND authorization_url IS NULL AND callback_path IS NULL
      AND revocation_url IS NULL AND authorization_parameters = '{}'::jsonb
      AND audience ~ '[^[:space:]]' AND subject_mode IN ('client', 'omit')
      AND scope_placement IN ('form', 'jwt'))
  ) IS TRUE);
--> statement-breakpoint
SET CONSTRAINTS ALL DEFERRED;
