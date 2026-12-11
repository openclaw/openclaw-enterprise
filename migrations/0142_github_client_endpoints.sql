-- Keep the original placement and Secret receipt immutable. Live approval rows
-- authorize revision admission. A separate record tracks the external allowlist,
-- including an empty one, and the exact replacement awaiting confirmation.
ALTER TABLE occ.oauth_clients ADD COLUMN github_endpoint_state jsonb;
--> statement-breakpoint
UPDATE occ.oauth_clients
SET github_endpoint_state = jsonb_build_object('urls', allowed_token_urls),
    allowed_token_urls = '{}'
WHERE github_registration_id IS NOT NULL AND cardinality(allowed_token_urls) > 0;
--> statement-breakpoint
ALTER TABLE occ.oauth_clients ADD CONSTRAINT github_endpoint_state_shape CHECK (
  (github_registration_id IS NULL OR cardinality(allowed_token_urls) = 0)
  AND (github_endpoint_state IS NULL OR (
    github_registration_id IS NOT NULL AND registration_ref IS NOT NULL
    AND jsonb_typeof(github_endpoint_state->'urls') = 'array'
    AND (NOT github_endpoint_state ? 'pending' OR jsonb_typeof(github_endpoint_state->'pending') = 'array')
    AND (NOT github_endpoint_state ? 'superseded' OR jsonb_typeof(github_endpoint_state->'superseded') = 'array')
    AND (NOT github_endpoint_state ? 'ref' OR jsonb_typeof(github_endpoint_state->'ref') = 'object')
  ) IS TRUE)
);
--> statement-breakpoint
GRANT UPDATE (github_endpoint_state) ON occ.oauth_clients TO occ_app;
