// @ts-check

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { InstallationId } from "../packages/contracts/src/index.ts";
import {
  legacyProxyRetirement,
  preflight,
  readManifest,
  refuse,
  reportProtectedCleanup,
  requireMigrationReady,
  requireReceiptsMatchEntries,
  sandboxPolicyRetirement,
} from "./migration-history-preflight.ts";

const directory = fileURLToPath(new URL("../migrations", import.meta.url));
const dependency = createRequire(new URL("../packages/occ/package.json", import.meta.url));
const { drizzle } = dependency("drizzle-orm/node-postgres");
/** @type {{ readMigrationFiles: import("./migration-history-preflight.ts").MigrationReader }} */
const { readMigrationFiles } = dependency("drizzle-orm/migrator");
const lock = [1868785005, 1835624306];
const installationIdPattern =
  "pattern" in InstallationId && typeof InstallationId.pattern === "string"
    ? new RegExp(InstallationId.pattern, "u")
    : undefined;

// TODO: Remove the 0153 preflight and conversion when the minimum supported
// upgrade and database restore baseline includes migration 0153.
const credentialBindingMigration = "0153_credential_deployment_bindings";
const credentialBindingUpgradeRefusal = {
  code: "MIGRATION_CREDENTIAL_BINDING_UPGRADE",
  message:
    "Migration 0153 cannot safely match a saved credential policy to its binding or saved Harness credentials to their Source. Preserve the Agent revisions and reconcile their credential settings before retrying.",
};
const legacyCredentialBindings = `(admitted_spec->'credential_deployment') ? 'injectionPolicies'`;
// Earlier migrations handle Credential Gateway snapshots, which also carry sourceType.
const legacyHarnessSource = `admitted_spec #>> '{harness_auth,method}' = 'credential_source'
  AND (admitted_spec->'harness_auth') ? 'tokenServiceInstanceId'`;
const credentialBindingUpgradeGuard = `
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM occ.agent_revisions
    CROSS JOIN LATERAL (SELECT admitted_spec->'credential_deployment' AS policy) deployment
    WHERE (${legacyCredentialBindings}
      AND CASE
        WHEN jsonb_typeof(policy->'bindings') IS DISTINCT FROM 'array'
          OR jsonb_typeof(policy->'injectionPolicies') IS DISTINCT FROM 'array' THEN true
        ELSE jsonb_array_length(policy->'bindings') = 0
          OR jsonb_array_length(policy->'bindings') <> jsonb_array_length(policy->'injectionPolicies')
          OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(policy->'bindings') b
            WHERE COALESCE(btrim(b->>'bindingRef'), '') = ''
              OR b ? 'injectionPolicy'
              OR (b #>> '{consumer,kind}' = 'credential_source'
                  AND b #>> '{consumer,sourceId}' IS DISTINCT FROM b #>> '{sourceRef,id}')
              OR (SELECT count(*) FROM jsonb_array_elements(policy->'injectionPolicies') p
                  WHERE p->>'bindingRef'=b->>'bindingRef'
                    AND jsonb_typeof(p->'allowedRequests')='array'
                    AND p - 'bindingRef' - 'allowedRequests' = '{}'::jsonb) <> 1
          )
          OR (SELECT count(DISTINCT b->>'bindingRef') FROM jsonb_array_elements(policy->'bindings') b)
            <> jsonb_array_length(policy->'bindings')
      END)
      OR (${legacyHarnessSource}
        AND CASE
          WHEN jsonb_typeof(admitted_spec->'credential_sources') IS DISTINCT FROM 'array' THEN true
          ELSE (SELECT count(*) FROM jsonb_array_elements(admitted_spec->'credential_sources') source
                WHERE source->>'sourceId'=admitted_spec #>> '{harness_auth,sourceId}'
                  AND source->'sourceType'=admitted_spec #> '{harness_auth,sourceType}'
                  AND source->'tokenServiceInstanceId'=admitted_spec #> '{harness_auth,tokenServiceInstanceId}') <> 1
        END)
  ) THEN
    RAISE EXCEPTION 'Saved credential binding or Source association is missing or ambiguous' USING ERRCODE='55000';
  END IF;
END $$;`;

const convertCredentialBindings = `
UPDATE occ.agent_revisions r
SET admitted_spec = r.admitted_spec
  || CASE WHEN ${legacyHarnessSource} THEN jsonb_build_object(
    'harness_auth', (r.admitted_spec->'harness_auth') - 'sourceType' - 'tokenServiceInstanceId'
  ) ELSE '{}'::jsonb END
  || CASE WHEN ${legacyCredentialBindings} THEN jsonb_build_object(
    'credential_deployment', (r.admitted_spec->'credential_deployment') - 'injectionPolicies' ||
    jsonb_build_object('bindings', (
      SELECT jsonb_agg(
        CASE WHEN b.value #>> '{consumer,kind}' = 'credential_source'
          THEN b.value #- '{consumer,sourceId}' ELSE b.value END ||
        jsonb_build_object('injectionPolicy', p.value - 'bindingRef')
        ORDER BY b.position)
      FROM jsonb_array_elements(r.admitted_spec #> '{credential_deployment,bindings}')
        WITH ORDINALITY AS b(value, position)
      JOIN jsonb_array_elements(r.admitted_spec #> '{credential_deployment,injectionPolicies}') p(value)
        ON p.value->>'bindingRef'=b.value->>'bindingRef'
    ))
  ) ELSE '{}'::jsonb END
WHERE ${legacyCredentialBindings} OR (${legacyHarnessSource});`;

const gatewayInspectionPending = {
  code: "MIGRATION_GATEWAY_INSPECTION_PENDING",
  message:
    "Settle outstanding Gateway inspection cleanup on its original placement before upgrading.",
};

export class UnsupportedPostgresVersionError extends Error {
  constructor() {
    super(
      "PostgreSQL versions before 17 cannot run OCE migration catalog checks (MAINTAIN privilege required). " +
        "Stopped before migration. Use the validated PostgreSQL 18.6 baseline, preserve any existing database, and rerun --check before installing or upgrading.",
    );
  }
}

/**
 * @param {import("./migration-history-preflight.ts").MigrationReceipt[]} receipts
 * @param {import("./migration-history-preflight.ts").MigrationManifest} manifest
 * @returns {import("./migration-history-preflight.ts").MigrationHistory}
 */
function classifyReceipts(receipts, manifest) {
  const provider = manifest.compatibleLineages?.providerCompleted?.entries;
  const lineage = requireReceiptsMatchEntries(receipts, manifest.entries, provider);
  if (lineage === "provider" && receipts.length === provider?.length) {
    return "providerCompleted";
  }
  // The Provider and canonical lineages share every subsequent migration and catalog.
  return catalogAtMigrationCount(receipts.length, manifest.entries.length);
}

/**
 * @param {number} count
 * @param {number} completedCount
 * @returns {import("./migration-history-preflight.ts").MigrationHistory}
 */
function catalogAtMigrationCount(count, completedCount) {
  if (count === 0) {
    return "empty";
  }
  if (count === 24) {
    return "prePresetsMain";
  }
  if (count === 25) {
    return "main";
  }
  if (count === 65 && completedCount > 65) {
    return "preAgentDeployIntent";
  }
  if (count === 66 && completedCount > 66) {
    return "preAgentCredentialSourceLimit";
  }
  if (count === 67 && completedCount > 67) {
    return "preAgentPluginDriver";
  }
  if (count === 68 && completedCount > 68) {
    return "preConnectionTemplates";
  }
  if (count === 69 && completedCount > 69) {
    return "preSavedConnections";
  }
  if (count === 70 && completedCount > 70) {
    return "preDefaultUsers";
  }
  if (count === 71 && completedCount > 71) {
    return "preHarnessOverrides";
  }
  if (count === 72 && completedCount > 72) {
    return "preAccountAdministrationPolicy";
  }
  if (count === 73 && completedCount > 73) {
    return "preFiniteRepositorySessionWithdrawal";
  }
  if (count === 74 && completedCount > 74) {
    return "preHumanAuthenticationResults";
  }
  if (count === 75 && completedCount > 75) {
    return "preNativeBrowserAccess";
  }
  if (count === 76 && completedCount > 76) {
    return "preControlPlaneAudit";
  }
  if (count === 77 && completedCount > 77) {
    return "prePendingSandboxPolicyApplication";
  }
  if (count === 78 && completedCount > 78) {
    return "prePredecessorReplacement";
  }
  if (count === 79 && completedCount > 79) {
    return "preRevisionRuntimeInputs";
  }
  if (count === 80 && completedCount > 80) {
    return "preRestartContinuation";
  }
  if (count === 81 && completedCount > 81) {
    return "preAuthenticationStates";
  }
  if (count === 82 && completedCount > 82) {
    return "preNativeRestartRecovery";
  }
  if (count === 83 && completedCount > 83) {
    return "preRevisionEgressInstallations";
  }
  if (count === 84 && completedCount > 84) {
    return "preStaticTokenServiceSources";
  }
  if (count === 85 && completedCount > 85) {
    return "preTokenServiceSourceOwnership";
  }
  if (count === 86 && completedCount > 86) {
    return "preRepositoryNetworkPolicy";
  }
  if (count === 87 && completedCount > 87) {
    return "preStandaloneCredentialDeployment";
  }
  if (count === 88 && completedCount > 88) {
    return "preStaticConnectionTemplates";
  }
  if (count === 89 && completedCount > 89) {
    return "preNativeGitDelivery";
  }
  if (count === 90 && completedCount > 90) {
    return "preAgentNetworkProxy";
  }
  if (count === 91 && completedCount > 91) {
    return "preAgentNetworkProxyAdmission";
  }
  if (count === 92 && completedCount > 92) {
    return "preAgentRepositoryApiLimits";
  }
  if (count === 93 && completedCount > 93) {
    return "preTokenServiceSourceBackendRef";
  }
  if (count === 94 && completedCount > 94) {
    return "preTokenServiceCredentialSources";
  }
  if (count === 95 && completedCount > 95) {
    return "preNamespaceGitHubAppClients";
  }
  if (count === 96 && completedCount > 96) {
    return "preOAuthEndpointAuthority";
  }
  if (count === 97 && completedCount > 97) {
    return "preSharedGitSourceRepositoryGrants";
  }
  if (count === 98 && completedCount > 98) {
    return "preGatewayStartupCredentials";
  }
  if (count === 99 && completedCount > 99) {
    return "preNativeGitHubPullRequestPublication";
  }
  if (count === 100 && completedCount > 100) {
    return "preAgentDeploymentSubjects";
  }
  if (count === 101 && completedCount > 101) {
    return "preNamespacePluginReleases";
  }
  if (count === 102 && completedCount > 102) {
    return "preStrandsBoxAgentGitHubPr";
  }
  if (count === 103 && completedCount > 103) {
    return "preNamespaceParticipantsRan";
  }
  if (count === 104 && completedCount > 104) {
    return "preNarrowGitHubTokenScopes";
  }
  if (count === 105 && completedCount > 105) {
    return "preCredentialClientReceipts";
  }
  if (count === 106 && completedCount > 106) {
    return "preOAuthClientTokenUrls";
  }
  if (count === 107 && completedCount > 107) {
    return "preCredentialRequestHeaders";
  }
  if (count === 108 && completedCount > 108) {
    return "preOAuthSourcePublication";
  }
  if (count === 109 && completedCount > 109) {
    return "preRuntimeAudit";
  }
  if (count === 110 && completedCount > 110) {
    return "preDirectTemplateCredentialSources";
  }
  if (count === 111 && completedCount > 111) {
    return "preSandboxAudit";
  }
  if (count === 112 && completedCount > 112) {
    return "preGitHubSourceLifecycle";
  }
  if (count === 113 && completedCount > 113) {
    return "preGitHubDiscovery";
  }
  if (count === 114 && completedCount > 114) {
    return "preLegacyProxySourceRetirement";
  }
  if (count === 115 && completedCount > 115) {
    return "preGitHubIssueCreation";
  }
  if (count === 116 && completedCount > 116) {
    return "preGitHubRepositoryReads";
  }
  if (count === 117 && completedCount > 117) {
    return "preUpstreamProxyCredentialSources";
  }
  if (count === 118 && completedCount > 118) {
    return "preServiceAccountSource";
  }
  if (count === 119 && completedCount > 119) {
    return "preEmbeddedModelCredentialSources";
  }
  if (count === 120 && completedCount > 120) {
    return "preConfigurationCredentialSources";
  }
  if (count === 121 && completedCount > 121) {
    return "preGitHubAssignmentVersion";
  }
  if (count === 122 && completedCount > 122) {
    return "preStrandsBoxGitHubRepositoryReads";
  }
  if (count === 123 && completedCount > 123) {
    return "preSandboxPolicyCapacity";
  }
  if (count === 124 && completedCount > 124) {
    return "preSandboxDeploymentNetworkGrants";
  }
  if (count === 125 && completedCount > 125) {
    return "preNamespaceCleanupOwner";
  }
  if (count === 126 && completedCount > 126) {
    return "preAgentRevisionDevelopment";
  }
  if (count === 127 && completedCount > 127) {
    return "preHarnessCredentialSources";
  }
  if (count === 128 && completedCount > 128) {
    return "preNamespaceSecretRetirement";
  }
  if (count === 129 && completedCount > 129) {
    return "preAuditMilestone4";
  }
  if (count === 130 && completedCount > 130) {
    return "preSandboxWildcardGrants";
  }
  if (count === 131 && completedCount > 131) {
    return "preGitHubActionsRepositoryReads";
  }
  if (count === 132 && completedCount > 132) {
    return "preScimDirectory";
  }
  if (count === 133 && completedCount > 133) {
    return "preScimGroupOwnership";
  }
  if (count === 134 && completedCount > 134) {
    return "prePullRequestCreationAnyExecutable";
  }
  if (count === 135 && completedCount > 135) {
    return "preGitHubChecksAndStatusesReads";
  }
  if (count === 136 && completedCount > 136) {
    return "preGitHubWriteSubtrees";
  }
  if (count === 137 && completedCount > 137) {
    return "preOptionalGoogleTemplate";
  }
  if (count === 138 && completedCount > 138) {
    return "preMultiServerMcpTemplates";
  }
  if (count === 139 && completedCount > 139) {
    return "preInstallationPluginReleases";
  }
  if (count === 140 && completedCount > 140) {
    return "preInstallationNetworkPolicyCeiling";
  }
  if (count === 141 && completedCount > 141) {
    return "preAuditMetadataRetention";
  }
  if (count === 142 && completedCount > 142) {
    return "preAuditOtlpOutbox";
  }
  if (count === 143 && completedCount > 143) {
    return "preNamespaceNoKeyUpdateLocks";
  }
  if (count === 144 && completedCount > 144) {
    return "preRetireProtectedRevisionSettings";
  }
  if (count === 145 && completedCount > 145) {
    return "preAdminSelectedMcpRecipients";
  }
  if (count === 146 && completedCount > 146) {
    return "preScimMembershipRemoval";
  }
  if (count === 147 && completedCount > 147) {
    return "preOidcGroupMappingIat";
  }
  if (count === 148 && completedCount > 148) {
    return "preModelProviders";
  }
  if (count === 149 && completedCount > 149) {
    return "preModelProviderBasePaths";
  }
  if (count === 150 && completedCount > 150) {
    return "preCredentialDeploymentBindings";
  }
  if (count === 151 && completedCount > 151) {
    return "preSharedSandboxNetworkPolicy";
  }
  if (count === 152 && completedCount > 152) {
    return "preModelProviderDiscovery";
  }
  if (count === 153 && completedCount > 153) {
    return "prePlatformDrivers";
  }
  if (count === 154 && completedCount > 154) {
    return "preOAuthModelProviders";
  }
  if (count === 155 && completedCount > 155) {
    return "preRetireSavedRepositoryPolicy";
  }
  if (count === 156 && completedCount > 156) {
    return "preModelProviderTemplates";
  }
  if (count === 157 && completedCount > 157) {
    return "preGcpWorkloadIdentity";
  }
  if (count === 158 && completedCount > 158) {
    return "preJwtBearerTemplates";
  }
  if (count === 159 && completedCount > 159) {
    return "preRepositoryTokenSources";
  }
  if (count === 160 && completedCount > 160) {
    return "preAgentInteract";
  }
  if (count === 161 && completedCount > 161) {
    return "preAgentSystemPrompt";
  }
  if (count === 162 && completedCount > 162) {
    return "preRepositoryMetadataReads";
  }
  if (count === 163 && completedCount > 163) {
    return "preGatewayVersionChecks";
  }
  if (count === 164 && completedCount > 164) {
    return "preGatewayVersionPlacements";
  }
  if (count === 165 && completedCount > 165) {
    return "preGatewayVersionContinuations";
  }
  if (count === completedCount) {
    return "completed";
  }
  if (count === 27) {
    return "repositoryCredentials";
  }
  if (count === 28) {
    return "repositoryRetention";
  }
  if (count === 29) {
    return "workspaceSetup";
  }
  if (count === 30) {
    return "agentProvisioning";
  }
  if (count === 31) {
    return "backendCompleted";
  }
  if (count === 32) {
    return "backendTerminology";
  }
  if (count === 33) {
    return "prePluginApprovers";
  }
  if (count === 34) {
    return "preBrokerReceipts";
  }
  if (count === 36) {
    return "preDeploymentProgress";
  }
  if (count === 35) {
    return "preAgentDeletion";
  }
  if (count === 37) {
    return "preHumanAuthentication";
  }
  if (count === 38) {
    return "preAgentDeletionTakeover";
  }
  if (count === 39) {
    return "preNamespaceDeletionTakeover";
  }
  if (count === 40) {
    return "preRepositoryAccess";
  }
  if (count === 41) {
    return "preRestrictionReadLogs";
  }
  if (count === 42) {
    return "preOAuth";
  }
  if (count === 43) {
    return "preCredentialWithdrawals";
  }
  if (count === 44) {
    return "preBrokerReceiptFence";
  }
  if (count === 45) {
    return "preModelProbeFailureCause";
  }
  if (count === 46) {
    return "preProvisioningConfigurationRelease";
  }
  if (count === 47) {
    return "preAdministratorCredentialSourceGrants";
  }
  if (count === 48) {
    return "preCodexPatSources";
  }
  if (count === 49) {
    return "preAgentCredentialSources";
  }
  if (count === 50) {
    return "preCredentialWithdrawalRequester";
  }
  if (count === 51) {
    return "preProvisioningDeploymentOutcome";
  }
  if (count === 52) {
    return "preComputePreparationFailureEvidence";
  }
  if (count === 53) {
    return "preCredentialSourcePat";
  }
  if (count === 54) {
    return "preComputeRevisionAdmission";
  }
  if (count === 55) {
    return "preHeldAuthenticationSession";
  }
  if (count === 56) {
    return "preCanonicalHarnessAuth";
  }
  if (count === 57) {
    return "preSandboxPolicies";
  }
  if (count === 58) {
    return "preSandboxPolicyAdministrator";
  }
  if (count === 59) {
    return "preCredentialProxy";
  }
  if (count === 62) {
    return "prePreparedAttemptSettlement";
  }
  if (count === 64) {
    return "preSelectedRepositorySet";
  }
  if (count === 63) {
    return "preGatewayManagedMode";
  }
  refuse("an incomplete or unsupported development history is installed");
}

/** @param {import("pg").PoolClient} client @param {string} installationId */
async function requireInstallation(client, installationId) {
  const { rows: installations } = await client.query(
    "SELECT id = $1 AS matches FROM occ.installation LIMIT 2",
    [installationId],
  );
  if (installations.length !== 1 || installations[0]?.matches !== true) {
    refuse("the selected migration database does not own the expected Installation");
  }
}

// Resolve and quote table names before BEGIN. LOCK must precede the first
// snapshot so a REPEATABLE READ migrator sees commits up to lock acquisition.
// EXCLUSIVE conflicts with ROW SHARE (SELECT ... FOR UPDATE/SHARE) as well as
// DML locks, while still allowing plain SELECT (ACCESS SHARE).
/** @param {import("pg").PoolClient} client */
async function maintenanceLockStatement(client) {
  const { rows } = await client.query(`
    SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I', schemaname, tablename),
                                 ', ' ORDER BY schemaname, tablename) AS tables
    FROM pg_catalog.pg_tables WHERE schemaname IN ('occ', 'drizzle')`);
  const tables = rows[0]?.tables;
  if (typeof tables !== "string" || !tables) {
    refuse("no tables found for a pending separate migration");
  }
  return `LOCK TABLE ${tables} IN EXCLUSIVE MODE NOWAIT`;
}

/** @param {import("pg").PoolClient} client @param {string} statement */
async function lockMaintenanceTables(client, statement) {
  try {
    await client.query(statement);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "55P03")) {
      throw error;
    }
    throw Object.assign(
      new Error(
        "A conflicting database lock blocked the separate migration. Keep writers stopped, " +
          "reconcile outstanding transactions, the original Job and migration history. Do not replay the Job.",
      ),
      { code: "MIGRATION_DATABASE_BUSY" },
    );
  }
}

/**
 * @param {import("pg").PoolClient} client
 * @param {number} installedCount
 * @param {number} targetCount
 */
async function checkMigration0095(client, installedCount, targetCount) {
  // 0095 retires Credential Gateway, legacy ServiceAccount PATs, pre-cutover OAuth custody,
  // and standalone v8 Repository revisions without Source-backed authorization. Check the
  // same blockers as 0095 before writers stop; apply rechecks atomically in SQL.
  if (installedCount === 0 || installedCount >= 95 || targetCount < 95) {
    return;
  }
  const checks = [
    // 0007 created occ.service_accounts with credential.
    installedCount >= 8
      ? `EXISTS (
          SELECT 1 FROM occ.service_accounts
          WHERE credential->>'kind' = 'access_token' AND credential ? 'secretRef'
        ) AS service_account_pat`
      : "false AS service_account_pat",
    // 0070 added owner_capability = 'token_service', occ.saved_connections, and occ.connection_token_custody.
    installedCount >= 70
      ? `(EXISTS (SELECT 1 FROM occ.credential_sources WHERE owner_capability = 'token_service' AND type = 'oauth2-refresh-token')
          OR EXISTS (SELECT 1 FROM occ.saved_connections)
          OR EXISTS (SELECT 1 FROM occ.connection_token_custody)) AS oauth_custody`
      : "false AS oauth_custody",
    // 0082 created occ.authentication_states.
    installedCount >= 82
      ? `EXISTS (
          SELECT 1 FROM occ.authentication_states
          WHERE kind = 'device_authorization'
            AND phase NOT IN ('ready', 'cancelled')
            AND expires_at > pg_catalog.now()
        ) AS device_login`
      : "false AS device_login",
    // 0069 created occ.oauth_clients with secret_driver_id.
    installedCount >= 69
      ? `EXISTS (
          SELECT 1 FROM occ.oauth_clients WHERE secret_driver_id IS NOT NULL
        ) AS confidential_oauth_client`
      : "false AS confidential_oauth_client",
    // 0082 created occ.authentication_states; 0069 created occ.oauth_connection_template_versions.
    installedCount >= 82
      ? `EXISTS (
          SELECT 1 FROM occ.authentication_states a
          LEFT JOIN occ.oauth_connection_template_versions v
            ON v.template_id = a.connection_template_id AND v.version = a.connection_template_version
          WHERE a.kind = 'oauth_connection' AND v.oauth_client_id IS NULL
        ) AS oauth_consent_missing_client`
      : "false AS oauth_consent_missing_client",
    // 0088 introduced standalone v8 execution admission.
    installedCount >= 88
      ? `EXISTS (
          SELECT 1 FROM occ.agent_revisions
          WHERE admitted_spec #>> '{execution_admission,mode}' = 'standalone'
            AND admitted_spec #> '{execution_admission,version}' = '8'::jsonb
            AND admitted_spec ? 'repository_credentials'
            AND admitted_spec #> '{repository_credentials,authorization}' IS DISTINCT FROM '"credential_source"'::jsonb
        ) AS standalone_repository_revision`
      : "false AS standalone_repository_revision",
  ];
  // 0032 created occ.credential_sources; 0060 added owner_capability (defaulting existing rows to
  // credential_gateway), occ.egress_installations, and occ.egress_send_receipts; 0043 added
  // occ.credential_withdrawals; 0084 added occ.egress_installations.retired (default false).
  if (installedCount >= 33) {
    const legacyFilter =
      installedCount >= 60 ? "WHERE owner_capability = 'credential_gateway'" : "";
    let egressInstallationRef = "";
    if (installedCount >= 84) {
      egressInstallationRef = `OR EXISTS (
        SELECT 1 FROM occ.egress_installations i
        WHERE (i.namespace_id, i.agent_id, i.revision_id) = (r.namespace_id, r.agent_id, r.id)
          AND NOT i.retired
      )`;
    } else if (installedCount >= 60) {
      egressInstallationRef = `OR EXISTS (
        SELECT 1 FROM occ.egress_installations i
        WHERE (i.namespace_id, i.agent_id, i.revision_id) = (r.namespace_id, r.agent_id, r.id)
      )`;
    }
    const withdrawalCheck =
      installedCount >= 44
        ? `OR EXISTS (
            SELECT 1 FROM occ.credential_withdrawals w
            WHERE (w.namespace_id, w.credential_source_id) = (s.namespace_id, s.id)
              AND w.state = 'pending'
          )`
        : "";
    const sendReceiptCheck =
      installedCount >= 60
        ? `OR EXISTS (
            SELECT 1 FROM occ.egress_send_receipts r
            WHERE r.authorized_dispatch IS NOT NULL AND NOT r.settled
              AND r.binding #>> '{material,source,namespaceId}' = s.namespace_id
              AND r.binding #>> '{material,source,source,id}' = s.id
          )`
        : "";
    checks.push(
      `EXISTS (
        WITH legacy AS (
          SELECT namespace_id, id FROM occ.credential_sources ${legacyFilter}
        ), referenced_revisions AS (
          SELECT r.namespace_id, r.admitted_spec
          FROM occ.agent_revisions r
          WHERE EXISTS (
            SELECT 1 FROM occ.agents a
            WHERE (a.namespace_id, a.id, a.active_revision_id) = (r.namespace_id, r.agent_id, r.id)
          ) OR EXISTS (
            SELECT 1 FROM occ.controller_work w
            WHERE (w.namespace_id, w.agent_id, w.revision_id) = (r.namespace_id, r.agent_id, r.id)
              AND w.state IN ('queued', 'claimed')
          ) ${egressInstallationRef}
        )
        SELECT 1 FROM legacy s WHERE
          EXISTS (
            SELECT 1 FROM referenced_revisions r WHERE r.namespace_id = s.namespace_id AND (
              (r.admitted_spec #>> '{harness_auth,method}' = 'credential_source'
                AND r.admitted_spec #>> '{harness_auth,sourceId}' = s.id)
              OR r.admitted_spec->'credential_sources' @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('sourceId', s.id))
            )
          ) OR EXISTS (
            SELECT 1 FROM occ.agent_provisioning_work w WHERE w.namespace_id = s.namespace_id
              AND w.status IN ('queued', 'running') AND (
                (w.plan #>> '{harnessAuth,method}' = 'credential_source' AND w.plan #>> '{harnessAuth,sourceId}' = s.id)
                OR w.plan->'credentialSources' @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('sourceId', s.id))
              )
          ) ${withdrawalCheck} ${sendReceiptCheck}
      ) AS credential_gateway_pending`,
    );
  } else {
    checks.push("false AS credential_gateway_pending");
  }

  /** @type {{ rows: { service_account_pat: boolean, oauth_custody: boolean, device_login: boolean, confidential_oauth_client: boolean, oauth_consent_missing_client: boolean, standalone_repository_revision: boolean, credential_gateway_pending: boolean }[] }} */
  const { rows } = await client.query(`SELECT ${checks.join(", ")}`);
  const status = rows[0];
  if (!status) {
    throw new Error("Could not check credential cutover prerequisites for migration 0095.");
  }
  const cutoverBlockers = [
    status.service_account_pat && "issued ServiceAccount access-token credentials",
    status.oauth_custody && "existing OAuth custody",
    status.confidential_oauth_client && "confidential OAuth Clients",
    status.oauth_consent_missing_client && "pending OAuth consent missing its selected Client",
    status.standalone_repository_revision &&
      "retained standalone Repository revisions without Source-backed authorization",
    status.credential_gateway_pending && "active Credential Gateway delivery or pending work",
  ].filter(Boolean);
  if (cutoverBlockers.length > 0) {
    if (status.device_login) {
      cutoverBlockers.push("outstanding Codex device logins");
    }
    throw Object.assign(
      new Error(
        `Migration 0095 is blocked by ${cutoverBlockers.join("; ")}. ` +
          "Resolve these prerequisites on the installed release before upgrading (see docs/guides/deploy/production-upgrade-credentials.md).",
      ),
      { code: "MIGRATION_CREDENTIAL_CUTOVER_BLOCKED" },
    );
  }
  if (status.device_login) {
    throw Object.assign(
      new Error("Cancel or let outstanding Codex device logins expire before cutover."),
      { code: "MIGRATION_DEVICE_LOGIN_PENDING" },
    );
  }
}

/**
 * @param {import("pg").PoolClient} client
 * @param {number} installedCount
 * @param {number} targetCount
 */
async function checkMigration0097(client, installedCount, targetCount) {
  // 0095 changes OAuth custody. Once installed, check the same blockers in
  // the same order as 0097 before writers stop. Apply rechecks in SQL.
  if (installedCount >= 95 && installedCount < 97 && targetCount >= 97) {
    /** @type {{ rows: { source: boolean, consent: boolean, confidential: boolean }[] }} */
    const { rows } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM occ.credential_sources WHERE oauth_provenance = 'connection_template') AS source,
              EXISTS (SELECT 1 FROM occ.authentication_states WHERE kind = 'oauth_connection') AS consent,
              EXISTS (SELECT 1 FROM occ.oauth_clients WHERE kind = 'oauth2' AND token_service_instance_id IS NOT NULL) AS confidential`,
    );
    if (!rows[0]) {
      throw new Error("Could not check OAuth prerequisites for migration 0097.");
    }
    const { source, consent, confidential } = rows[0];
    if (source || consent) {
      const blockers = [
        consent && "retained OAuth consent",
        source && "template-backed OAuth Sources",
      ]
        .filter(Boolean)
        .join(" and ");
      throw Object.assign(
        new Error(
          `Migration 0097 is blocked by ${blockers}. Ask the credential owner to reconcile these records on the installed release before upgrading.`,
        ),
        { code: "MIGRATION_OAUTH_CONNECTIONS_PENDING" },
      );
    }
    if (confidential) {
      throw Object.assign(
        new Error(
          "Migration 0097 is blocked by confidential OAuth Clients. " +
            "Ask the Client owner to remove these Clients on the installed release and complete private-material cleanup before retrying the upgrade.",
        ),
        { code: "MIGRATION_OAUTH_CLIENT_CLEANUP_REQUIRED" },
      );
    }
  }
}

/**
 * @param {import("pg").PoolClient} client
 * @param {number} installedCount
 * @param {number} targetCount
 */
async function checkMigration0120(client, installedCount, targetCount) {
  // These counts cover the schemas that store upstream proxy Namespace Secret selections.
  if (installedCount < 91 || installedCount >= 118 || targetCount < 118) {
    return;
  }
  const { rows } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM occ.agents WHERE network_proxy_secret_id IS NOT NULL)
       OR EXISTS (SELECT 1 FROM occ.agent_revisions WHERE network_proxy_secret_id IS NOT NULL)
       OR EXISTS (
         SELECT 1 FROM occ.agent_provisioning_work
         WHERE status IN ('queued', 'running') AND (plan->'networkProxy') ? 'credentialSecretId'
       ) AS legacy_proxy_references`,
  );
  if (rows[0]?.legacy_proxy_references === true) {
    throw Object.assign(
      new Error(
        "Migration 0120 is blocked by legacy authenticated Network proxy selections. " +
          "Clear old proxy credentials from Agent drafts and settle pending provisioning work on the installed release. " +
          "Back up any data you need. Deletion permanently removes the workspace and version history. " +
          "Delete an Agent only if a retained revision uses the old credential. Recreate it with a Source after the upgrade.",
      ),
      { code: "MIGRATION_LEGACY_PROXY_REFERENCES" },
    );
  }
}

/**
 * @param {Pick<import("pg").Pool, "connect">} pool
 * @param {{ checkOnly?: boolean; expectEmpty?: boolean; requireCurrent?: boolean; installationId?: string | undefined; reportCleanup?: (line: string) => void; reportAgentInteract?: (pending: boolean) => void }} [options]
 */
export async function migrateWithHistory(
  pool,
  {
    checkOnly = false,
    expectEmpty = false,
    requireCurrent = false,
    installationId,
    reportCleanup,
    reportAgentInteract,
  } = {},
) {
  if (installationId !== undefined && !installationIdPattern?.test(installationId)) {
    refuse("an expected Installation ID is invalid");
  }
  const { manifest, migrations } = await readManifest(directory, readMigrationFiles);
  const client = await pool.connect();
  let locked = false;
  try {
    /** @type {{ rows: { compatible: boolean }[] }} */
    const { rows } = await client.query(
      "SELECT pg_catalog.current_setting('server_version_num')::pg_catalog.int4 >= 170000 AS compatible",
    );
    if (rows[0]?.compatible !== true) {
      throw new UnsupportedPostgresVersionError();
    }
    await client.query("SELECT pg_catalog.pg_advisory_lock($1, $2)", lock);
    locked = true;
    const { history, installedCount } = await preflight(client, manifest, classifyReceipts);
    // Check first-install intent while holding the migration lock. A separate --check
    // could observe empty history and then lose a race to another installer.
    if (expectEmpty && history !== "empty") {
      throw Object.assign(
        new Error(
          "First installation requires empty migration history; this database already has recognized OCE migrations. " +
            "Preserve the database, inspect the original installation attempt, and use --check to inspect migration history without applying changes.",
        ),
        { code: "MIGRATION_HISTORY_NOT_EMPTY" },
      );
    }
    if (installationId !== undefined) {
      if (history === "empty") {
        refuse("the selected migration database has empty Installation history");
      }
      await requireInstallation(client, installationId);
    }
    if (requireCurrent) {
      if (history !== "completed") {
        throw Object.assign(
          new Error(
            "The separate database deployment has not completed the candidate migration history. " +
              "Keep writers stopped, reconcile the migration, and retry the service deployment.",
          ),
          { code: "MIGRATION_HISTORY_PENDING" },
        );
      }
      return history;
    }
    // Migration 0086 cannot preserve an unfinished managed registration. Detect it
    // while the old controller can still reconcile it. Apply repeats the check,
    // and the migration constraint still guards changes after this read.
    if (history === "preTokenServiceSourceOwnership") {
      const { rows } = await client.query(
        "SELECT 1 FROM occ.credential_sources WHERE token_service_instance_id IS NOT NULL AND state = 'registering' LIMIT 1",
      );
      if (rows.length > 0) {
        throw Object.assign(
          new Error(
            "Migration 0086 is blocked by an unfinished TokenService registration. " +
              "Reconcile the registration with its original owner before retrying the upgrade.",
          ),
          { code: "MIGRATION_REGISTRATION_PENDING" },
        );
      }
    }
    const credentialBindings = manifest.entries.findIndex(
      ({ tag }) => tag === credentialBindingMigration,
    );
    const needsCredentialBindingUpgrade = installedCount <= credentialBindings;
    // Check before stopping writers, while the old controller can still retire affected
    // records. The SQL migrations repeat these checks atomically on apply.
    if (checkOnly) {
      const placementIndex = manifest.entries.findIndex(
        ({ tag }) => tag === "0167_gateway_version_placements",
      );
      if (installedCount === placementIndex) {
        // Only the immediate predecessor can contain the old inspection intent. Earlier
        // schemas do not have its columns. Reuse the exact guard, without locking writers.
        const guard = migrations[placementIndex]?.sql[1];
        if (!guard) {
          refuse("the Gateway placement migration has no cleanup guard");
        }
        await requireMigrationReady(client, guard, gatewayInspectionPending);
      }
      await checkMigration0095(client, installedCount, migrations.length);
      // Standalone credential delivery first appears in migration 0088.
      if (installedCount >= 88 && needsCredentialBindingUpgrade) {
        await requireMigrationReady(
          client,
          credentialBindingUpgradeGuard,
          credentialBindingUpgradeRefusal,
        );
      }
      await checkMigration0097(client, installedCount, migrations.length);
      // 0060 introduced the Proxy. The first supported history with it is 0062,
      // which already has both the enrollment and prepared Git tables.
      const settings = manifest.entries.findIndex(({ tag }) =>
        tag.endsWith("_retire_protected_revision_settings"),
      );
      if (installedCount >= 62 && installedCount <= settings) {
        // Skip the migration lock. Run the guard that reports each affected Agent
        // before an earlier migration can refuse the same work without details.
        const guard = migrations[settings]?.sql[1];
        if (!guard) {
          refuse("the pending protected revision cleanup has no readiness guard");
        }
        if (reportCleanup) {
          await reportProtectedCleanup(client, reportCleanup);
        }
        await requireMigrationReady(client, guard, legacyProxyRetirement);
      }
      const retirement = manifest.entries.findIndex(({ tag }) =>
        tag.endsWith("_retire_legacy_proxy_sources"),
      );
      if (installedCount >= 62 && installedCount <= retirement) {
        const guard = migrations[retirement]?.sql[0];
        if (!guard) {
          refuse("the pending legacy Proxy retirement has no readiness guard");
        }
        await requireMigrationReady(client, guard, legacyProxyRetirement);
      }
      // 0084 added the retirement marker used by the guard. Agent selectors
      // first became valid in 0101. Use the same guard again under lock on apply.
      const network = manifest.entries.findIndex(({ tag }) =>
        tag.endsWith("_shared_sandbox_network_policy"),
      );
      if (installedCount >= 84 && installedCount <= network) {
        const guard = migrations[network]?.sql[1];
        if (!guard) {
          refuse("the pending sandbox network policy migration has no readiness guard");
        }
        await requireMigrationReady(client, guard, sandboxPolicyRetirement);
      }
      await checkMigration0120(client, installedCount, migrations.length);
      const bindings = manifest.entries.findIndex(({ tag }) =>
        tag.endsWith("_configuration_credential_sources"),
      );
      if (installedCount > 0 && installedCount <= bindings) {
        // Skip the migration's exclusive lock. Writers stay live during preflight.
        const guard = migrations[bindings]?.sql[1];
        if (!guard) {
          refuse("the pending Configuration binding migration has no readiness guard");
        }
        await requireMigrationReady(client, guard, {
          code: "MIGRATION_LEGACY_CONFIGURATION_BINDINGS",
          message:
            "Remove Namespace Secret bindings from Configuration drafts and settle pending provisioning on the installed release. " +
            "Back up any data you need. Delete an Agent only if a retained revision contains an old binding. " +
            "Deletion permanently removes its workspace and version history.",
        });
      }
      const models = manifest.entries.findIndex(({ tag }) =>
        tag.endsWith("_harness_credential_sources"),
      );
      if (installedCount > 0 && installedCount <= models) {
        const guard = migrations[models]?.sql[1];
        if (!guard) {
          refuse("the pending Harness binding migration has no readiness guard");
        }
        await requireMigrationReady(client, guard, {
          code: "MIGRATION_LEGACY_HARNESS_BINDINGS",
          message:
            "On the installed release, remove Namespace Secret references from Agent drafts and Presets. " +
            "Retry failed provisioning and let pending work finish. " +
            "If you abandon a failed request, delete its model Secret only after retiring its other uses. " +
            "Back up affected workspaces before deleting Agents with old revisions. " +
            "Deleting an Agent permanently removes its workspace and version history.",
        });
      }
      const secrets = manifest.entries.findIndex(({ tag }) =>
        tag.endsWith("_retire_namespace_secrets"),
      );
      if (installedCount > 0 && installedCount <= secrets) {
        const guard = migrations[secrets]?.sql[1];
        if (!guard) {
          refuse("the pending Namespace Secret retirement has no readiness guard");
        }
        await requireMigrationReady(client, guard, {
          code: "MIGRATION_NAMESPACE_SECRETS_REMAIN",
          message:
            "Remove Namespace Secret references and delete each Secret through the installed OCC API. Retry after its storage owner confirms deletion.",
        });
      }
      const interact = manifest.entries.findIndex(({ tag }) => tag === "0163_agent_interact");
      const pending = installedCount > 0 && installedCount <= interact;
      // Only inspect post-0131 policy here. Earlier histories still admit Secret
      // permissions, which 0131 removes before the same guard runs on apply.
      if (pending && installedCount > secrets) {
        const guard = migrations[interact]?.sql[1];
        if (!guard) {
          refuse("the pending Agent chat permission migration has no readiness guard");
        }
        await requireMigrationReady(client, guard, {
          code: "MIGRATION_AGENT_INTERACT_INVALID",
          message:
            "Agent chat access cannot be preserved. Review invalid, duplicate or oversized IAM Role permissions and any agent:interact grant without agent:operate on the installed release before retrying.",
        });
      }
      reportAgentInteract?.(pending);
    }
    if (!checkOnly) {
      if (history === "completed") {
        // Keep Drizzle's refusal on read-only sessions, including standbys,
        // without overriding the operator's transaction mode.
        /** @type {{ rows: { transaction_read_only: string }[] }} */
        const { rows } = await client.query("SHOW transaction_read_only");
        if (rows[0]?.transaction_read_only === "off") {
          return history;
        }
      }
      // Pass the verified SQL to Drizzle's stock migrator without reading mutable
      // source files again. Its receipt read and transaction share this backend.
      const db = drizzle(client);
      const session = db.session;
      // Only the Installation-specific maintenance Job requires stopped writers.
      // Preserve Drizzle's own receipt selection, transaction and SQL bytes.
      const migrationSession =
        installationId === undefined || history === "completed"
          ? session
          : {
              execute: session.execute.bind(session),
              all: session.all.bind(session),
              /** @param {(tx: unknown) => Promise<void>} apply */
              transaction: async (apply) => {
                const statement = await maintenanceLockStatement(client);
                return session.transaction(async (/** @type {unknown} */ tx) => {
                  await lockMaintenanceTables(client, statement);
                  await requireInstallation(client, installationId);
                  await apply(tx);
                });
              },
            };
      if (needsCredentialBindingUpgrade) {
        // Preserve the verified 0153 SQL and receipt. Run the one-time data conversion
        // after 0153 drops the old checks and before it validates the new representation.
        const statements = migrations[credentialBindings]?.sql;
        const validate = statements?.findIndex((statement) =>
          statement.includes("ADD CONSTRAINT agent_revisions_credential_deployment CHECK"),
        );
        if (statements === undefined || validate === undefined || validate < 1) {
          refuse("migration 0153 has no credential binding validation statement");
        }
        statements.splice(
          validate,
          0,
          credentialBindingUpgradeGuard,
          "ALTER TABLE occ.agent_revisions DISABLE TRIGGER agent_revisions_are_immutable",
          convertCredentialBindings,
          "ALTER TABLE occ.agent_revisions ENABLE TRIGGER agent_revisions_are_immutable",
        );
      }
      try {
        await db.dialect.migrate(migrations, migrationSession, { migrationsFolder: directory });
      } catch (error) {
        // A 0166 writer can commit after --check. Report only the verified guard's
        // fixed refusal, not arbitrary PostgreSQL messages, parameters or details.
        const failure =
          error instanceof Error && error.cause instanceof Error ? error.cause : error;
        if (
          history === "preGatewayVersionPlacements" &&
          failure instanceof Error &&
          "code" in failure &&
          failure.code === "55000" &&
          failure.message === gatewayInspectionPending.message
        ) {
          throw Object.assign(new Error(gatewayInspectionPending.message), {
            code: gatewayInspectionPending.code,
          });
        }
        throw error;
      }
    }
    return history;
  } finally {
    try {
      if (locked) {
        await client.query("SELECT pg_catalog.pg_advisory_unlock($1, $2)", lock);
      }
    } finally {
      client.release();
    }
  }
}
