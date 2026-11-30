// @ts-check

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { InstallationId } from "../packages/contracts/src/index.ts";
import {
  preflight,
  readManifest,
  receiptsMatchEntries,
  refuse,
  requireReceiptsMatchEntries,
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
  const expected = manifest.entries;
  const providerCompleted = manifest.compatibleLineages?.providerCompleted;
  const providerCount = providerCompleted?.entries.length ?? 0;
  const providerLineage =
    providerCompleted !== undefined &&
    providerCount > 0 &&
    receipts.length >= providerCount &&
    receiptsMatchEntries(receipts, [
      ...providerCompleted.entries,
      ...expected.slice(providerCount),
    ]);
  if (!providerLineage) {
    requireReceiptsMatchEntries(receipts, expected);
  } else if (receipts.length === providerCount) {
    return "providerCompleted";
  }
  // The Provider and canonical lineages share every subsequent migration and catalog.
  return catalogAtMigrationCount(receipts.length, expected.length);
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
    return "preInstallationNetworkPolicyCeiling";
  }
  if (count === 101 && completedCount > 101) {
    return "preDynamicInstallationNetworkPolicyCeiling";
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
  return `LOCK TABLE ${tables} IN SHARE MODE NOWAIT`;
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
 * @param {Pick<import("pg").Pool, "connect">} pool
 * @param {{ checkOnly?: boolean; expectEmpty?: boolean; requireCurrent?: boolean; installationId?: string | undefined }} [options]
 */
export async function migrateWithHistory(
  pool,
  { checkOnly = false, expectEmpty = false, requireCurrent = false, installationId } = {},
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
    if (checkOnly) {
      await checkMigration0097(client, installedCount, migrations.length);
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
    // 0082 introduced device logins. Check before stopping writers, while cancellation
    // is still available. The 0095 transaction guards logins started after this read.
    if (checkOnly && installedCount >= 82 && installedCount < 95 && migrations.length >= 95) {
      const { rows } = await client.query(
        `SELECT 1 FROM occ.authentication_states
         WHERE kind = 'device_authorization' AND phase NOT IN ('ready', 'cancelled')
           AND expires_at > pg_catalog.now() LIMIT 1`,
      );
      if (rows.length > 0) {
        throw Object.assign(
          new Error("Cancel or let outstanding Codex device logins expire before cutover."),
          { code: "MIGRATION_DEVICE_LOGIN_PENDING" },
        );
      }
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
      await db.dialect.migrate(migrations, migrationSession, { migrationsFolder: directory });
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
