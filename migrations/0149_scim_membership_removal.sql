CREATE OR REPLACE FUNCTION occ.apply_scim_group_membership_delta() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE occ.scim_groups g
    SET member_count=g.member_count + CASE WHEN TG_OP='INSERT' THEN changes.delta ELSE -changes.delta END,
        updated_at=clock_timestamp()
    FROM (SELECT group_id,count(*)::integer AS delta FROM changed_memberships GROUP BY group_id) changes
    WHERE g.group_id=changes.group_id AND NOT g.deleted;
  UPDATE occ.scim_users u SET updated_at=clock_timestamp()
    WHERE u.resource_id IN (SELECT user_id FROM changed_memberships);
  IF TG_OP='INSERT' THEN
    IF EXISTS (
      SELECT FROM changed_memberships m
      JOIN occ.scim_groups g USING (group_id)
      JOIN occ.scim_users u ON u.resource_id=m.user_id
      JOIN occ.scim_sources s ON s.installation_id=g.installation_id
        AND s.source_id=g.source_id AND s.provider_id=g.provider_id
      WHERE g.deleted OR u.deleted OR g.iam_group_id IS NULL OR NOT s.enabled OR NOT s.groups_enabled
    ) THEN
      RAISE EXCEPTION 'Directory Group membership requires current resources' USING ERRCODE='23514';
    END IF;
    INSERT INTO occ.iam_group_memberships (namespace_id,group_id,principal_id)
      SELECT NULL,g.iam_group_id,h.principal_id FROM changed_memberships m
      JOIN occ.scim_groups g USING (group_id)
      JOIN occ.scim_users u ON u.resource_id=m.user_id
      JOIN occ.human_authentication_accounts h ON h.user_id=u.user_id;
  ELSE
    -- An empty first sync can cache a plan that scans the whole native group
    -- for each removal. Resolve both keys before joining native memberships.
    WITH removed AS MATERIALIZED (
      SELECT g.iam_group_id,h.principal_id FROM changed_memberships m
      JOIN occ.scim_groups g USING (group_id)
      JOIN occ.scim_users u ON u.resource_id=m.user_id
      JOIN occ.human_authentication_accounts h ON h.user_id=u.user_id
    )
    DELETE FROM occ.iam_group_memberships native USING removed
      WHERE native.group_id=removed.iam_group_id AND native.principal_id=removed.principal_id;
  END IF;
  RETURN NULL;
END $$;
