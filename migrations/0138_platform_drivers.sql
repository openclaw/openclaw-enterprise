CREATE FUNCTION occ.platform_ids_valid(ids text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT cardinality(ids) <= 32 AND coalesce(array_ndims(ids),1) = 1
    AND cardinality(ids) = (SELECT count(DISTINCT id) FROM unnest(ids) id
      WHERE id ~ '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$')
$$;
--> statement-breakpoint
ALTER TABLE occ.agents ADD COLUMN platform_drivers text[] NOT NULL DEFAULT '{}'
  CONSTRAINT agents_platform_ids CHECK (occ.platform_ids_valid(platform_drivers));
--> statement-breakpoint
ALTER TABLE occ.agent_revisions ADD COLUMN platform jsonb NOT NULL DEFAULT '[]'
  CONSTRAINT revisions_platform_array CHECK (jsonb_typeof(platform) = 'array');
--> statement-breakpoint
ALTER TABLE occ.agents ADD COLUMN platform_state jsonb NOT NULL DEFAULT '{"imports":[],"withdrawn":[],"cleaned":[]}'
  CONSTRAINT agents_platform_state CHECK (jsonb_typeof(platform_state->'imports') = 'array'
    AND jsonb_typeof(platform_state->'withdrawn') = 'array'
    AND jsonb_typeof(platform_state->'cleaned') = 'array'
    AND platform_state ?& ARRAY['imports','withdrawn','cleaned']);
--> statement-breakpoint
ALTER TABLE occ.namespaces ADD COLUMN platform_ready text[] NOT NULL DEFAULT '{}';
--> statement-breakpoint
GRANT UPDATE (platform_ready) ON occ.namespaces TO occ_app;
--> statement-breakpoint
GRANT UPDATE (platform_state,platform_drivers) ON occ.agents TO occ_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.platform_ids_valid(text[]) TO occ_app;
--> statement-breakpoint
CREATE FUNCTION occ.platform_imports_valid(imports jsonb, ns text, agent text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT count(*) = count(DISTINCT item #>> '{file,version}')
    AND count(*) FILTER (WHERE item->>'status' = 'current')
      = count(DISTINCT item->>'driverId') FILTER (WHERE item->>'status' = 'current')
    AND coalesce(bool_and((
      item->>'status' IN ('pending','current','retired')
      AND item->>'driverId' ~ '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$'
      AND item #>> '{file,version}' ~ '^[a-f0-9-]{36}$'
      AND item #>> '{file,digest}' ~ '^[a-f0-9]{64}$'
      AND item #>> '{file,format}' IN ('opaque','kerberos-keytab')
      AND item #>> '{file,ref,id}' = concat_ws(':','platform',ns,agent,item->>'driverId',item #>> '{file,version}')
    ) IS TRUE),true)
  FROM jsonb_array_elements(imports) item
$$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION occ.platform_imports_valid(jsonb,text,text) TO occ_app;
--> statement-breakpoint
ALTER TABLE occ.agents ADD CONSTRAINT agents_platform_imports
  CHECK (occ.platform_imports_valid(platform_state->'imports',namespace_id,id));
