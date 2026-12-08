LOCK TABLE occ.agents, occ.agent_revisions, occ.agent_provisioning_work, occ.presets IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
-- Upgrade preflight also runs this read-only before stopping Agents. The oldest
-- supported histories do not have Presets or a provisioning queue yet.
DO $$
DECLARE blocked boolean := false;
BEGIN
  IF to_regclass('occ.agent_provisioning_work') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM occ.agent_provisioning_work
      WHERE plan #>> '{harnessAuth,source,kind}' = 'secret'
        AND (
          status IN ('queued', 'running')
          -- With no original Secret, the installed release already rejects retry.
          -- Keep the failed record and its cleanup evidence.
          OR (status = 'failed' AND EXISTS (
            SELECT 1 FROM occ.secrets s
            WHERE s.namespace_id = agent_provisioning_work.namespace_id
              AND s.id = plan #>> '{harnessAuth,source,id}'
          ))
        )
    ) INTO blocked;
  END IF;
  IF NOT blocked AND to_regclass('occ.presets') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM occ.presets
      WHERE template #> '{agent,harnessAuth,source}' IS NOT NULL
        AND template #>> '{agent,harnessAuth,source,kind}' IS DISTINCT FROM 'service_account'
    ) INTO blocked;
  END IF;
  IF blocked
    OR EXISTS (SELECT 1 FROM occ.agents WHERE harness_auth #>> '{source,kind}' = 'secret')
    OR EXISTS (SELECT 1 FROM occ.agent_revisions WHERE admitted_spec #>> '{harness_auth,source,kind}' = 'secret')
  THEN
    RAISE EXCEPTION 'Retire Harness Secret references from Agent drafts, Presets, retained revisions and pending or retryable provisioning on the installed release before upgrading.'
      USING ERRCODE = '55000';
  END IF;
END;
$$;
--> statement-breakpoint
-- A password variable could only fill the model prompt. No value was stored.
-- Keep the Preset's login hint and all unrelated settings and variables.
UPDATE occ.presets AS p
SET template = jsonb_set(p.template #- '{agent,harnessAuth,secret}', '{variables}', (
  SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
  FROM jsonb_each(p.template->'variables')
  WHERE value->>'type' <> 'password'
))
WHERE p.template @? '$.variables.* ? (@.type == "password")';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION occ.harness_auth_is_valid(binding jsonb, owner_namespace text, resolved boolean)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(
    jsonb_typeof(binding) = 'object'
    AND jsonb_typeof(binding->'method') = 'string'
    AND CASE
      WHEN binding->>'method' = 'runtime' THEN binding = '{"method":"runtime"}'::jsonb
      WHEN binding->>'method' = 'codex_pat' THEN
        (binding ?& ARRAY['method', 'source'])
        AND (binding - 'method' - 'source'
          - CASE WHEN resolved THEN 'credential' ELSE 'method' END
          - CASE WHEN resolved THEN 'backendBinding' ELSE 'method' END) = '{}'::jsonb
        AND jsonb_typeof(binding->'source') = 'object'
        AND ((binding->'source') ?& ARRAY['kind', 'namespaceId', 'id'])
        AND ((binding->'source') - 'kind' - 'namespaceId' - 'id') = '{}'::jsonb
        AND binding #>> '{source,kind}' = 'service_account'
        AND binding #>> '{source,namespaceId}' = owner_namespace
        AND (binding #>> '{source,id}') ~ '^sa_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND (NOT resolved OR (
          jsonb_typeof(binding->'credential') = 'object'
          AND ((binding->'credential') ?& ARRAY['kind', 'secretRef'])
          AND ((binding->'credential') - 'kind' - 'secretRef') = '{}'::jsonb
          AND binding #>> '{credential,kind}' = 'access_token'
          AND jsonb_typeof(binding #> '{credential,secretRef}') = 'object'
          AND ((binding #> '{credential,secretRef}') ?& ARRAY['name', 'key'])
          AND ((binding #> '{credential,secretRef}') - 'name' - 'key') = '{}'::jsonb
          AND jsonb_typeof(binding #> '{credential,secretRef,name}') = 'string'
          AND char_length(binding #>> '{credential,secretRef,name}') BETWEEN 1 AND 253
          AND (binding #>> '{credential,secretRef,name}') ~ '^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$'
          AND jsonb_typeof(binding #> '{credential,secretRef,key}') = 'string'
          AND char_length(binding #>> '{credential,secretRef,key}') BETWEEN 1 AND 253
          AND (binding #>> '{credential,secretRef,key}') ~ '^[-._a-zA-Z0-9]+$'
          AND (binding #>> '{credential,secretRef,key}') NOT IN ('.', '..')
          AND jsonb_typeof(binding->'backendBinding') = 'object'
          AND ((binding->'backendBinding') ?& ARRAY['backendId', 'driverId', 'workspaceId', 'credentialIssued'])
          AND ((binding->'backendBinding') - 'backendId' - 'driverId' - 'workspaceId' - 'credentialIssued') = '{}'::jsonb
          AND jsonb_typeof(binding #> '{backendBinding,backendId}') = 'string'
          AND btrim(binding #>> '{backendBinding,backendId}') <> ''
          AND jsonb_typeof(binding #> '{backendBinding,driverId}') = 'string'
          AND btrim(binding #>> '{backendBinding,driverId}') <> ''
          AND jsonb_typeof(binding #> '{backendBinding,workspaceId}') = 'string'
          AND btrim(binding #>> '{backendBinding,workspaceId}') <> ''
          AND binding #> '{backendBinding,credentialIssued}' = 'true'::jsonb
        ))
      WHEN binding->>'method' = 'credential_source' THEN
        (binding ?& ARRAY['method', 'sourceId'])
        AND jsonb_typeof(binding->'sourceId') = 'string'
        AND (binding->>'sourceId') ~ '^cs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND CASE WHEN resolved THEN
          jsonb_typeof(binding->'sourceType') = 'string'
          AND (binding->>'sourceType') ~ '^[a-z][a-z0-9-]{0,63}$'
          AND CASE WHEN binding ? 'tokenServiceInstanceId' THEN
            (binding - 'method' - 'sourceId' - 'sourceType' - 'tokenServiceInstanceId' - 'startup') = '{}'::jsonb
            AND (NOT (binding ? 'startup') OR (
              binding->>'sourceType' = 'static' AND binding->'startup' IN (
                '{"delivery":"direct","loginMode":"api_key"}'::jsonb,
                '{"delivery":"direct","loginMode":"codex_pat"}'::jsonb,
                '{"delivery":"interceptor","loginMode":"api_key"}'::jsonb
              )
            ))
            AND jsonb_typeof(binding->'tokenServiceInstanceId') = 'string'
            AND (binding->>'tokenServiceInstanceId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          ELSE
            (binding - 'method' - 'sourceId' - 'credentialGatewayId' - 'sourceType' - 'loginMode') = '{}'::jsonb
            AND jsonb_typeof(binding->'credentialGatewayId') = 'string'
            AND btrim(binding->>'credentialGatewayId') <> ''
            AND jsonb_typeof(binding->'loginMode') = 'string'
            AND binding->>'loginMode' IN ('api_key', 'codex_pat', 'chatgptAuthTokens')
          END
        ELSE (binding - 'method' - 'sourceId') = '{}'::jsonb END
      ELSE false
    END, false);
$$;
--> statement-breakpoint
ALTER TABLE occ.agents
  DROP CONSTRAINT agents_harness_auth_secret_owner,
  DROP COLUMN harness_auth_secret_id;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions
  DROP CONSTRAINT agent_revisions_execution_admission,
  ADD CONSTRAINT agent_revisions_execution_admission CHECK (COALESCE(
        jsonb_typeof(admitted_spec->'execution_admission') = 'object'
        AND occ.repository_git_network_admission_is_valid(admitted_spec)
        AND (admitted_spec->'execution_admission') ?& ARRAY['version', 'mode']
        AND ((admitted_spec->'execution_admission') - 'version' - 'mode' - 'repositoryNetworkPolicyVersion') = '{}'::jsonb
        AND (
          (admitted_spec->'execution_admission'->>'mode' = 'unprotected'
            AND admitted_spec #> '{execution_admission,version}' = '2'::jsonb
            AND NOT (admitted_spec ? 'egress_plan')
            AND NOT ((admitted_spec->'harness_auth') ? 'protectedExecutionVersion'))
          OR (admitted_spec->'execution_admission'->>'mode' = 'protected'
            AND admitted_spec ? 'egress_plan'
            AND admitted_spec #> '{harness_auth,protectedExecutionVersion}'
              = admitted_spec #> '{execution_admission,version}'
            AND (
                admitted_spec #>> '{execution_admission,version}' IN ('3','4','5','6','7','9')
                AND CASE WHEN admitted_spec #>> '{execution_admission,version}' = '7'
                  THEN admitted_spec #> '{egress_plan,policyReductionVersion}' = '2'::jsonb
                  ELSE NOT (admitted_spec->'egress_plan' ? 'policyReductionVersion') OR
                    (admitted_spec #>> '{execution_admission,version}' = '3' AND admitted_spec #> '{egress_plan,policyReductionVersion}' = '1'::jsonb) END
                AND ((admitted_spec #>> '{execution_admission,version}') IN ('4','5','6','7','9'))
                  = ((admitted_spec->'egress_plan') ? 'repositoryGit')
                AND (NOT ((admitted_spec->'egress_plan') ? 'repositoryGit')
                  OR (jsonb_typeof(admitted_spec->'repository_credentials')='object'
                    AND admitted_spec #> '{egress_plan,repositoryGit}' = admitted_spec->'repository_credentials'))
                AND CASE WHEN admitted_spec #>> '{execution_admission,version}' = '5'
                    THEN admitted_spec #>> '{egress_plan,repositoryGitAuthorization}' = 'online-request'
                    WHEN admitted_spec #>> '{execution_admission,version}' = '6' THEN
                      admitted_spec #>> '{egress_plan,repositoryGitAuthorization}' = 'request-hook-observed'
                      AND admitted_spec #>> '{egress_plan,repositoryGit,bindings,0,profile}' = 'github-installation'
                      AND jsonb_array_length(admitted_spec #> '{egress_plan,repositoryGit,bindings}') = 1
                    WHEN admitted_spec #>> '{execution_admission,version}' = '9' THEN
                      admitted_spec #>> '{egress_plan,repositoryGitAuthorization}' = 'network-policy'
                    ELSE NOT ((admitted_spec->'egress_plan') ? 'repositoryGitAuthorization') END
                AND
                jsonb_typeof(admitted_spec #> '{egress_plan,driver}') = 'object'
                AND length(admitted_spec #>> '{egress_plan,driver,id}') > 0
                AND length(admitted_spec #>> '{egress_plan,driver,implementation}') > 0
                AND admitted_spec #>> '{egress_plan,driver,configurationId}' ~ '^[0-9a-f]{64}$'
              ))
          OR (admitted_spec #>> '{execution_admission,mode}' = 'standalone'
            AND admitted_spec #> '{execution_admission,version}' = '8'::jsonb
            AND NOT (admitted_spec ? 'egress_plan')
            AND NOT ((admitted_spec->'harness_auth') ? 'protectedExecutionVersion')
            AND NOT ((admitted_spec->'harness_auth') ? 'startup')
            AND occ.standalone_credential_deployment_is_valid(admitted_spec, namespace_id))
        )
        AND (admitted_spec #>> '{execution_admission,mode}' = 'standalone' OR (
          NOT (admitted_spec ? 'credential_deployment')
          AND (
            (NOT ((admitted_spec->'harness_auth') ? 'tokenServiceInstanceId')
              AND NOT COALESCE(jsonb_path_exists(admitted_spec->'credential_sources', '$[*] ? (exists(@.tokenServiceInstanceId))'), false))
            OR (admitted_spec #>> '{execution_admission,mode}' = 'unprotected'
              AND ((admitted_spec #>> '{harness,id}' = 'openclaw'
                  AND admitted_spec #>> '{harness,mode}' = 'embedded'
                  AND NOT ((admitted_spec->'harness_auth') ? 'startup'))
                OR (admitted_spec #>> '{harness,id}' = 'codex'
                  AND admitted_spec #>> '{harness,mode}' = 'dedicated'
                  AND (admitted_spec->'harness_auth') ? 'startup'))
              AND admitted_spec #>> '{harness_auth,method}' = 'credential_source'
              AND admitted_spec #>> '{harness_auth,sourceType}' = 'static'
              AND jsonb_typeof(admitted_spec #> '{harness_auth,tokenServiceInstanceId}') = 'string'
              AND COALESCE(jsonb_path_query_array(admitted_spec->'credential_sources', '$[*] ? (exists(@.tokenServiceInstanceId))'), '[]'::jsonb) IN (
                '[]'::jsonb,
                jsonb_build_array(jsonb_build_object(
                  'sourceId', admitted_spec #> '{harness_auth,sourceId}',
                  'sourceType', 'static',
                  'tokenServiceInstanceId', admitted_spec #> '{harness_auth,tokenServiceInstanceId}'
                ))))
          )
        )), false)) NOT VALID;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions VALIDATE CONSTRAINT agent_revisions_execution_admission;
--> statement-breakpoint
ALTER TABLE occ.agent_revisions ADD COLUMN development boolean NOT NULL DEFAULT false;
