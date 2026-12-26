-- Earlier migrations can leave deferred checks pending in the same transaction.
SET CONSTRAINTS ALL IMMEDIATE;
--> statement-breakpoint
ALTER TABLE occ.oauth_connection_template_versions
  DROP CONSTRAINT oauth_connection_template_versions_discovery,
  ADD CONSTRAINT oauth_connection_template_versions_discovery CHECK (
    (mode = 'manual' AND observed_metadata IS NULL) OR
    (mode = 'mcp_discovery' AND observed_metadata IS NOT NULL
      AND jsonb_typeof(observed_metadata) = 'object'
      AND observed_metadata ?& ARRAY['resource','serverUrl','issuer','authorizationUrl','tokenUrl']
      AND observed_metadata->>'issuer' = issuer
      AND observed_metadata->>'authorizationUrl' = authorization_url
      AND observed_metadata->>'tokenUrl' = token_url
      AND CASE WHEN observed_metadata ? 'mcpServers' THEN
        jsonb_typeof(observed_metadata->'mcpServers') = 'array'
        AND jsonb_typeof(observed_metadata->'sharedGrantGroup') = 'string'
        AND observed_metadata ? 'sharedGrantGroup'
        AND jsonb_array_length(observed_metadata->'mcpServers') BETWEEN 2 AND 16
        AND jsonb_array_length(observed_metadata->'mcpServers') = jsonb_array_length(destinations)
      ELSE jsonb_array_length(destinations) = 1 END)
  );
--> statement-breakpoint
SET CONSTRAINTS ALL DEFERRED;
