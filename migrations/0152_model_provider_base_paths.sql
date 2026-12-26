ALTER TABLE occ.model_providers
  DROP CONSTRAINT model_providers_base_url_check,
  ADD CONSTRAINT model_providers_base_url_check
    CHECK (length(base_url) <= 2048 AND base_url ~ '^https://[^/?#@[:space:]]+(/[^/?#[:space:]]+)*$');
