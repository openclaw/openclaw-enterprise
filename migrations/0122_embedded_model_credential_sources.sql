-- An unprotected embedded OpenClaw revision delivers its static model Source via its Gateway.
-- Preserve the standalone gate for other TokenService credential snapshots.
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
            AND occ.standalone_credential_deployment_is_valid(admitted_spec, namespace_id))
        )
        AND (admitted_spec #>> '{execution_admission,mode}' = 'standalone' OR (
          NOT (admitted_spec ? 'credential_deployment')
          AND (
            (NOT ((admitted_spec->'harness_auth') ? 'tokenServiceInstanceId')
              AND NOT COALESCE(jsonb_path_exists(admitted_spec->'credential_sources', '$[*] ? (exists(@.tokenServiceInstanceId))'), false))
            OR (admitted_spec #>> '{execution_admission,mode}' = 'unprotected'
              AND admitted_spec #>> '{harness,id}' = 'openclaw'
              AND admitted_spec #>> '{harness,mode}' = 'embedded'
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
