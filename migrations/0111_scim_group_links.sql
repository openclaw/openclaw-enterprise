-- A membership refers to a SCIM resource, never to a reusable account ID.
ALTER TABLE occ.scim_users ADD CONSTRAINT scim_users_source_resource_unique
  UNIQUE (installation_id, source_id, provider_id, resource_id);
--> statement-breakpoint
ALTER TABLE occ.scim_group_memberships
  DROP CONSTRAINT scim_group_memberships_installation_id_source_id_provider_fkey1,
  ADD CONSTRAINT scim_membership_user_resource
    FOREIGN KEY (installation_id, source_id, provider_id, user_id)
    REFERENCES occ.scim_users(installation_id, source_id, provider_id, resource_id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE occ.scim_users DROP CONSTRAINT scim_users_source_user_unique;
--> statement-breakpoint
ALTER TABLE occ.scim_groups ADD COLUMN iam_group_id text UNIQUE
  REFERENCES occ.iam_groups(id) ON DELETE RESTRICT;
--> statement-breakpoint
-- Only a directory write may change a linked Group's membership, even when
-- provisioning is paused. Keep the old deletion restriction on other Groups.
DROP TRIGGER iam_configured_group_membership_delete_only ON occ.iam_group_memberships;
--> statement-breakpoint
CREATE FUNCTION occ.guard_local_group_membership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target text;
BEGIN
  IF current_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid=TG_RELID)) THEN
    -- The directory triggers below run as the table owner.
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN
    target := OLD.group_id;
  ELSE
    target := NEW.group_id;
  END IF;
  IF EXISTS (SELECT FROM occ.scim_groups WHERE iam_group_id=target) THEN
    RAISE EXCEPTION 'Membership belongs to the directory' USING ERRCODE='55000';
  END IF;
  IF TG_OP='DELETE' THEN
    IF target NOT LIKE 'group\_config\_%' THEN
      RAISE EXCEPTION 'Group membership is not configured' USING ERRCODE='55000';
    END IF;
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_local_group_membership BEFORE INSERT OR DELETE ON occ.iam_group_memberships
FOR EACH ROW EXECUTE FUNCTION occ.guard_local_group_membership();
--> statement-breakpoint
-- Earlier versions retained native memberships for deleted Users. A later
-- provisioning cycle must never reactivate these obsolete grants.
DELETE FROM occ.iam_group_memberships m
  USING occ.human_authentication_accounts h,occ.scim_users u
  WHERE u.deleted AND u.user_id=h.user_id AND m.principal_id=h.principal_id;
--> statement-breakpoint
-- Detach *before* removing the directory edges. Deleting a Group ends
-- synchronization and retains its IAM memberships and AccessBindings.
CREATE FUNCTION occ.detach_scim_group() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.iam_group_id := NULL;
  NEW.member_count := 0;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER detach_scim_group BEFORE UPDATE OF deleted ON occ.scim_groups
FOR EACH ROW WHEN (NEW.deleted AND NOT OLD.deleted) EXECUTE FUNCTION occ.detach_scim_group();
--> statement-breakpoint
CREATE FUNCTION occ.link_scim_group() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target text;
  matches integer;
  -- Include non-ASCII spaces accepted by the profile and native name constraints.
  spaces text := U&'\0020\00a0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200a\2028\2029\202f\205f\3000\feff';
  group_name text := btrim(NEW.profile->>'displayName',spaces);
BEGIN
  IF NOT EXISTS (SELECT FROM occ.scim_sources
      WHERE installation_id=NEW.installation_id AND source_id=NEW.source_id
        AND provider_id=NEW.provider_id AND enabled AND groups_enabled FOR SHARE) THEN
    RAISE EXCEPTION 'Directory Groups are unavailable' USING ERRCODE='23514';
  END IF;
  IF NEW.deleted THEN
    DELETE FROM occ.scim_group_memberships WHERE group_id=NEW.group_id;
    RETURN NULL;
  END IF;
  IF NEW.iam_group_id IS NOT NULL AND OLD.profile->>'displayName'=NEW.profile->>'displayName' THEN
    RETURN NULL;
  END IF;
  IF char_length(group_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Directory Group name is invalid' USING ERRCODE='23514';
  END IF;
  -- Match only Installation Groups. A Namespace's private names are never candidates.
  LOCK TABLE occ.iam_groups IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*),min(id) INTO matches,target FROM occ.iam_groups
    WHERE namespace_id IS NULL AND lower(btrim(name,spaces) COLLATE "default")=lower(group_name)
      AND id IS DISTINCT FROM NEW.iam_group_id;
  IF matches>1 OR (matches=1 AND NEW.iam_group_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Directory Group name is ambiguous' USING ERRCODE='23505';
  END IF;
  IF NEW.iam_group_id IS NOT NULL THEN
    UPDATE occ.iam_groups SET name=group_name WHERE id=NEW.iam_group_id;
    RETURN NULL;
  END IF;
  IF matches=0 THEN
    target := 'group_scim_' || gen_random_uuid()::text;
    INSERT INTO occ.iam_groups (id,namespace_id,name) VALUES (target,NULL,group_name);
  END IF;
  UPDATE occ.scim_groups SET iam_group_id=target WHERE group_id=NEW.group_id;
  -- First sync replaces all local memberships. For existing directory data
  -- the saved edges become authoritative only when the administrator opts in.
  DELETE FROM occ.iam_group_memberships WHERE group_id=target;
  INSERT INTO occ.iam_group_memberships (namespace_id,group_id,principal_id)
    SELECT NULL,target,h.principal_id FROM occ.scim_group_memberships m
    JOIN occ.scim_users u ON u.resource_id=m.user_id
    JOIN occ.human_authentication_accounts h ON h.user_id=u.user_id
    WHERE m.group_id=NEW.group_id AND NOT u.deleted;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.link_scim_group() FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE TRIGGER link_scim_group AFTER INSERT OR UPDATE OF profile,deleted ON occ.scim_groups
FOR EACH ROW EXECUTE FUNCTION occ.link_scim_group();
--> statement-breakpoint
-- Previously descriptive records gain no permissions on migration. Upgrade
-- their links in the same transaction as the first explicit Group enable.
CREATE FUNCTION occ.enable_scim_group_links() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE occ.scim_groups SET profile=profile
    WHERE installation_id=NEW.installation_id AND source_id=NEW.source_id AND provider_id=NEW.provider_id
      AND NOT deleted AND iam_group_id IS NULL;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.enable_scim_group_links() FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE TRIGGER enable_scim_group_links AFTER UPDATE OF groups_enabled ON occ.scim_sources
FOR EACH ROW WHEN (NEW.groups_enabled AND NOT OLD.groups_enabled)
EXECUTE FUNCTION occ.enable_scim_group_links();
--> statement-breakpoint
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
    DELETE FROM occ.iam_group_memberships native
      USING changed_memberships m, occ.scim_groups g, occ.scim_users u, occ.human_authentication_accounts h
      WHERE g.group_id=m.group_id AND u.resource_id=m.user_id AND h.user_id=u.user_id
        AND native.group_id=g.iam_group_id AND native.principal_id=h.principal_id;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- User deletion also withdraws locally managed memberships, including those
-- retained by a prior Group deletion. Account reactivation does not run this.
CREATE FUNCTION occ.withdraw_scim_user_memberships() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM occ.scim_group_memberships WHERE user_id=NEW.resource_id) THEN
    RAISE EXCEPTION 'Directory User still has memberships' USING ERRCODE='23514';
  END IF;
  DELETE FROM occ.iam_group_memberships m USING occ.human_authentication_accounts h
    WHERE h.user_id=NEW.user_id AND m.principal_id=h.principal_id;
  RETURN NULL;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION occ.withdraw_scim_user_memberships() FROM PUBLIC, occ_app;
--> statement-breakpoint
CREATE TRIGGER withdraw_scim_user_memberships AFTER UPDATE OF deleted ON occ.scim_users
FOR EACH ROW WHEN (NEW.deleted AND NOT OLD.deleted) EXECUTE FUNCTION occ.withdraw_scim_user_memberships();
