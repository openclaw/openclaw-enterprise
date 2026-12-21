import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { UUID_V4 } from "../packages/contracts/src/api/plain-text.ts";
import { catalogDigest, initialSchemaState, migrationCatalog } from "./migration-catalog.ts";

type MigrationSession = Parameters<typeof migrationCatalog>[0];

type JournalEntry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};

type ManifestEntry = JournalEntry & { sha256: string };

export type MigrationHistory =
  keyof typeof import("../migrations/meta/_canonical-history.json").catalogs;

export type MigrationManifest = {
  entries: ManifestEntry[];
  catalogs: Partial<Record<MigrationHistory, string>> & { completed: string };
  initialSchemaStates: { absent: unknown; ownerOnly: unknown };
  ledgerCatalogs: { initialized: string; completed: string };
  compatibleLineages?: { providerCompleted?: { entries: ManifestEntry[] } };
  logicalRestoreCatalogs?: Record<string, unknown>;
};

type MigrationMetadata = {
  sql: string[];
  folderMillis: number;
  hash: string;
  bps: boolean;
};

export type MigrationReader = (config: { migrationsFolder: string }) => MigrationMetadata[];

export type MigrationReceipt = {
  id: number;
  hash: string;
  created_at: string | number | null;
};

export function refuse(reason: string): never {
  throw Object.assign(new Error(`Unsupported migration history: ${reason}.`), {
    code: "MIGRATION_HISTORY_UNSUPPORTED",
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isManifestEntry(value: unknown): value is ManifestEntry {
  return (
    isRecord(value) &&
    typeof value.idx === "number" &&
    typeof value.version === "string" &&
    typeof value.when === "number" &&
    typeof value.tag === "string" &&
    typeof value.breakpoints === "boolean" &&
    typeof value.sha256 === "string"
  );
}

function isManifestEntryList(value: unknown): value is ManifestEntry[] {
  return Array.isArray(value) && value.every(isManifestEntry);
}

function isMigrationManifest(value: Record<string, unknown>): value is MigrationManifest {
  const {
    entries,
    catalogs,
    initialSchemaStates,
    ledgerCatalogs,
    compatibleLineages,
    logicalRestoreCatalogs,
  } = value;
  return (
    isManifestEntryList(entries) &&
    isRecord(catalogs) &&
    typeof catalogs.completed === "string" &&
    Object.values(catalogs).every((catalog) => typeof catalog === "string") &&
    isRecord(initialSchemaStates) &&
    "absent" in initialSchemaStates &&
    "ownerOnly" in initialSchemaStates &&
    isRecord(ledgerCatalogs) &&
    typeof ledgerCatalogs.initialized === "string" &&
    typeof ledgerCatalogs.completed === "string" &&
    (compatibleLineages === undefined ||
      (isRecord(compatibleLineages) &&
        (compatibleLineages.providerCompleted === undefined ||
          (isRecord(compatibleLineages.providerCompleted) &&
            isManifestEntryList(compatibleLineages.providerCompleted.entries))))) &&
    (logicalRestoreCatalogs === undefined || isRecord(logicalRestoreCatalogs))
  );
}

export async function readManifest(
  directory: string,
  readMigrationFiles: MigrationReader,
): Promise<{ manifest: MigrationManifest; migrations: MigrationMetadata[] }> {
  const manifest: unknown = JSON.parse(
    await readFile(join(directory, "meta/_canonical-history.json"), "utf8"),
  );
  const journal: unknown = JSON.parse(
    await readFile(join(directory, "meta/_journal.json"), "utf8"),
  );
  if (!isRecord(manifest) || !Array.isArray(manifest.entries)) {
    refuse(
      "the canonical migration manifest is invalid; preserve the database and run --check with an intact matching release",
    );
  }
  const entries: unknown[] = manifest.entries;
  if (!entries.every(isRecord)) {
    refuse(
      "a canonical migration entry is invalid; preserve the database and run --check with an intact matching release",
    );
  }
  const expected = entries.map(({ sha256: _hash, ...entry }) => entry);
  if (
    manifest.version !== 1 ||
    !isRecord(journal) ||
    journal.version !== "7" ||
    journal.dialect !== "postgresql" ||
    !isDeepStrictEqual(journal.entries, expected)
  ) {
    refuse("the journal differs from the reviewed source manifest");
  }
  if (!isRecord(manifest.catalogs) || typeof manifest.catalogs.completed !== "string") {
    refuse("the completed catalog has not been qualified");
  }
  const migrations = readMigrationFiles({ migrationsFolder: directory });
  if (migrations.length !== entries.length) {
    refuse("the migration source set differs");
  }
  let previousTimestamp: number | undefined;
  for (const [index, entry] of entries.entries()) {
    const migration = migrations[index];
    if (
      previousTimestamp !== undefined &&
      typeof entry.when === "number" &&
      entry.when <= previousTimestamp
    ) {
      refuse(`migration timestamp does not advance for ${entry.tag}`);
    }
    if (
      migration === undefined ||
      migration.hash !== entry.sha256 ||
      migration.folderMillis !== entry.when
    ) {
      refuse(`source bytes differ for ${entry.tag}`);
    }
    previousTimestamp = migration.folderMillis;
  }
  if (!isMigrationManifest(manifest)) {
    refuse(
      "the canonical migration manifest is invalid; preserve the database and run --check with an intact matching release",
    );
  }
  return { manifest, migrations };
}

async function requireInitialSchema(
  client: MigrationSession,
  schema: string,
  manifest: MigrationManifest,
): Promise<void> {
  const state = await initialSchemaState(client, schema);
  if (
    !isDeepStrictEqual(state, manifest.initialSchemaStates.absent) &&
    !isDeepStrictEqual(state, manifest.initialSchemaStates.ownerOnly)
  ) {
    refuse(`the initial ${schema} schema state is not reviewed`);
  }
}

async function requireMigrationRoles(client: MigrationSession): Promise<void> {
  const { rows: roles } = await client.query<{ limited: boolean | null }>(`
    SELECT current_user = 'occ_migrator' AND session_user = current_user
      AND pg_catalog.has_database_privilege(current_user, pg_catalog.current_database(), 'CREATE')
      AND NOT pg_catalog.has_database_privilege('occ_app', pg_catalog.current_database(), 'CREATE')
      AND NOT pg_catalog.pg_has_role('occ_app', 'occ_migrator', 'MEMBER')
      AND NOT pg_catalog.pg_has_role('occ_migrator', 'occ_app', 'MEMBER')
      AND (SELECT count(*)=2 AND bool_and(rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
        AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication)
        FROM pg_catalog.pg_roles WHERE rolname IN ('occ_app','occ_migrator')) AS limited`);
  if (roles[0]?.limited !== true) {
    refuse("the application and migration roles are not separated");
  }
  const { rows: schemas } = await client.query<{
    owned: boolean;
    app_create: boolean;
    other_create: boolean;
  }>(`
    SELECT nspowner = current_user::pg_catalog.regrole AS owned,
      pg_catalog.has_schema_privilege('occ_app', oid, 'CREATE') AS app_create,
      EXISTS (SELECT 1 FROM pg_catalog.aclexplode(nspacl) x
        WHERE x.grantee<>nspowner AND x.privilege_type='CREATE') AS other_create
    FROM pg_catalog.pg_namespace WHERE nspname IN ('occ','drizzle')`);
  if (schemas.some((schema) => !schema.owned || schema.app_create || schema.other_create)) {
    refuse("a database schema has unexpected ownership or CREATE grants");
  }
}

function firstReceiptMismatch(
  receipts: readonly MigrationReceipt[],
  entries: readonly ManifestEntry[],
): string | undefined {
  let previousId = 0;
  for (const [index, receipt] of receipts.entries()) {
    const entry = entries[index];
    if (entry === undefined) {
      return `has no entry for extra receipt ${index + 1}`;
    }
    if (
      !Number.isSafeInteger(receipt.id) ||
      receipt.id <= previousId ||
      receipt.hash !== entry.sha256 ||
      Number(receipt.created_at) !== entry.when
    ) {
      return `first differs at receipt ${index + 1}`;
    }
    previousId = receipt.id;
  }
}

export function requireReceiptsMatchEntries(
  receipts: readonly MigrationReceipt[],
  entries: readonly ManifestEntry[],
  provider: readonly ManifestEntry[] = [],
): "canonical" | "provider" {
  let providerMismatch: string | undefined;
  if (provider.length > 0 && receipts.length >= provider.length) {
    providerMismatch = firstReceiptMismatch(receipts, [
      ...provider,
      ...entries.slice(provider.length),
    ]);
    if (!providerMismatch) {
      return "provider";
    }
  }
  const canonicalMismatch = firstReceiptMismatch(receipts, entries);
  if (canonicalMismatch) {
    refuse(
      "the applied receipts differ from canonical history; pre-merge preview histories are unsupported. " +
        `Canonical history ${canonicalMismatch}. ` +
        (providerMismatch ? `Provider history ${providerMismatch}. ` : "") +
        "Preserve the database with its matching release or explicitly reset a disposable preview",
    );
  }
  return "canonical";
}

async function requireUnambiguousTerminologyData(client: MigrationSession): Promise<void> {
  const { rows } = await client.query<{ compatible: boolean }>(`
    SELECT NOT (
      EXISTS (
        SELECT 1 FROM occ.agents
        WHERE harness_auth ?& ARRAY['providerBinding', 'backendBinding']
      ) OR EXISTS (
        SELECT 1 FROM occ.agent_revisions
        WHERE (admitted_spec #> '{harness_auth}') ?& ARRAY['providerBinding', 'backendBinding']
      ) OR EXISTS (
        SELECT 1
        FROM occ.agent_revisions AS revision
        CROSS JOIN LATERAL jsonb_array_elements(
          revision.admitted_spec #> '{repository_credentials,bindings}'
        ) AS binding
        WHERE jsonb_typeof(revision.admitted_spec #> '{repository_credentials,bindings}') = 'array'
          AND binding ?& ARRAY['providerId', 'backendId']
      ) OR EXISTS (
        SELECT 1 FROM occ.presets
        WHERE (template #> '{agent}') ?& ARRAY['providerId', 'backendId']
      ) OR EXISTS (
        SELECT 1 FROM occ.repository_session_attempts
        WHERE (cleanup_context #> '{binding}') ?& ARRAY['providerId', 'backendId']
      ) OR EXISTS (
        SELECT 1 FROM occ.agent_provisioning_work
        WHERE plan ?& ARRAY['providerId', 'backendId']
      )
    ) AS compatible`);
  if (rows[0]?.compatible !== true) {
    refuse("Provider and Backend terminology data is ambiguous");
  }
}

export async function preflight(
  client: MigrationSession,
  manifest: MigrationManifest,
  classifyReceipts: (receipts: MigrationReceipt[], manifest: MigrationManifest) => MigrationHistory,
): Promise<{ history: MigrationHistory; installedCount: number }> {
  await requireMigrationRoles(client);
  const ledger = catalogDigest(await migrationCatalog(client, "drizzle"));
  let receipts: MigrationReceipt[] = [];
  if (
    ledger === manifest.ledgerCatalogs.initialized ||
    ledger === manifest.ledgerCatalogs.completed
  ) {
    ({ rows: receipts } = await client.query<MigrationReceipt>(
      "SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id",
    ));
  } else {
    await requireInitialSchema(client, "drizzle", manifest);
  }
  const shape = classifyReceipts(receipts, manifest);
  if (shape === "empty") {
    await requireInitialSchema(client, "occ", manifest);
  } else if (ledger !== manifest.ledgerCatalogs.completed) {
    refuse("the Drizzle ledger objects or privileges have changed");
  }
  const native = manifest.catalogs[shape];
  const actual = catalogDigest(await migrationCatalog(client));
  const aliases =
    typeof native === "string" ? manifest.logicalRestoreCatalogs?.[native] : undefined;
  if (actual !== native && !(Array.isArray(aliases) && aliases.includes(actual))) {
    refuse(`catalog objects or effective grants differ for ${shape}`);
  }
  if (shape === "providerCompleted" || shape === "backendCompleted") {
    await requireUnambiguousTerminologyData(client);
  }
  return { history: shape, installedCount: receipts.length };
}

const namespace = new RegExp(`^(?:ns_${UUID_V4}|-)$`, "u");
const agent = new RegExp(`^(?:agt_${UUID_V4}|-)$`, "u");
// Report each affected Agent once, even if a different Agent blocks the upgrade.
export async function reportProtectedCleanup(
  client: MigrationSession,
  report: (line: string) => void,
): Promise<void> {
  const { rows } = await client.query<{ namespace_id: string; agent_id: string }>(
    `SELECT DISTINCT namespace_id, agent_id FROM occ.agent_revisions
     WHERE admitted_spec #>> '{execution_admission,mode}' = 'protected'
     ORDER BY namespace_id, agent_id`,
  );
  for (const { namespace_id: ns, agent_id: id } of rows) {
    if (ns !== "-" && namespace.test(ns) && id !== "-" && agent.test(id)) {
      report(`Legacy Proxy cleanup: ${ns} ${id} Remove retired settings automatically`);
    }
  }
}

export async function requireSavedRepositoryPoliciesReady(
  client: MigrationSession,
  protectedCleanupPending: boolean,
  report?: (line: string) => void,
): Promise<void> {
  // A pending 0147 clears lists on Agents with protected history after its own
  // guard passes. All other saved keys, including deny-all [], survive to validation.
  const { rows } = await client.query<{ namespace_id: string; agent_id: string }>(
    `SELECT p.namespace_id, p.agent_id FROM occ.sandbox_policies p
     WHERE p.document ? 'repositoryNetworkPolicy' AND NOT ($1 AND EXISTS (
       SELECT 1 FROM occ.agent_revisions r
       WHERE (r.namespace_id, r.agent_id) = (p.namespace_id, p.agent_id)
         AND r.admitted_spec #>> '{execution_admission,mode}' = 'protected'
     ))
     ORDER BY p.namespace_id, p.agent_id`,
    [protectedCleanupPending],
  );
  if (!rows.length) {
    return;
  }
  for (const { namespace_id: ns, agent_id: id } of rows) {
    if (ns !== "-" && namespace.test(ns) && id !== "-" && agent.test(id)) {
      report?.(`Saved repository policy blocker: ${ns} ${id}`);
    }
  }
  throw Object.assign(
    new Error(
      "Saved repository lists block the upgrade. An empty list denies repository access. " +
        "Preserve the policies and defer the upgrade until their owners can reconcile them safely.",
    ),
    { code: "MIGRATION_SAVED_REPOSITORY_POLICY" },
  );
}

const retirementActions = new Map([
  ["stop", "Stop Agent"],
  ["clear", "Clear saved repository selections"],
  ["work", "Settle pending work"],
  ["withdrawal", "Settle credential withdrawal"],
  ["delivery", "Settle credential delivery"],
  ["git", "Retire Git credentials with original issuer"],
]);

// Never forward database error text or arbitrary saved settings to the operator log.
// Older guards have no detail. Keep the same refusal if no safe rows are available.
function retirementReport(detail: unknown, label: string): string {
  if (typeof detail !== "string") {
    return "";
  }
  let blockers: unknown;
  try {
    blockers = JSON.parse(detail);
  } catch {
    return "";
  }
  if (!Array.isArray(blockers)) {
    return "";
  }
  let report = "";
  for (const row of blockers) {
    if (!Array.isArray(row) || row.length !== 3) {
      continue;
    }
    const [namespaceId, agentId, reason]: unknown[] = row;
    const action = typeof reason === "string" ? retirementActions.get(reason) : undefined;
    if (
      typeof namespaceId === "string" &&
      namespace.test(namespaceId) &&
      typeof agentId === "string" &&
      agent.test(agentId) &&
      action !== undefined
    ) {
      report += `\n${label} blocker: ${namespaceId} ${agentId} ${action}`;
    }
  }
  return report;
}

export const legacyProxyRetirement = {
  code: "MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING",
  message:
    "Legacy Proxy retirement requires settlement. " +
    "Stop affected Agents and settle their pending legacy Proxy work on the installed controller before retrying the upgrade. " +
    "If protected Git tokens remain after Stop, ask the credential owner to retire them with the original Driver registration and issuer. " +
    "If either is unavailable, preserve the database and defer the upgrade.",
  report: (detail: unknown) => retirementReport(detail, "Legacy Proxy"),
};

export const sandboxPolicyRetirement = {
  code: "MIGRATION_SANDBOX_NETWORK_POLICY_PENDING",
  message:
    "Incompatible sandbox network policies still need execution or cleanup. " +
    "Stop affected Agents and let the original Worker settle pending work. " +
    "After the upgrade, deploy new revisions from reviewed settings.",
  report: (detail: unknown) => retirementReport(detail, "Sandbox policy"),
};

export async function requireMigrationReady(
  client: MigrationSession,
  guard: string,
  refusal: { code: string; message: string; report?: (detail: unknown) => string },
): Promise<void> {
  // Run the same verified guard as the migration, with writes disabled.
  await client.query("BEGIN READ ONLY");
  try {
    await client.query(guard);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "55000") {
      const report = refusal.report?.("detail" in error ? error.detail : undefined) ?? "";
      throw Object.assign(new Error(refusal.message + report), { code: refusal.code });
    }
    throw error;
  } finally {
    await client.query("ROLLBACK");
  }
}
