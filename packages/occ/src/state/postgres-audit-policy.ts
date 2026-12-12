import { randomUUID } from "node:crypto";
import { effectiveCapturePolicy, type EffectiveCapturePolicy } from "@openclaw-enterprise/audit";
import type {
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
} from "@openclaw-enterprise/contracts";
import type { CaptureStartupSnapshot } from "../audit-capture-observer.ts";
import type {
  AuditMetadataRetention,
  AuditPolicyRecord,
  AuditStorageUsage,
} from "../ports/agent-audit.ts";
import { withAuditClient, type PostgresPool } from "./postgres-audit-client.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

type Row = Record<string, unknown>;
const DEFAULT_AUDIT_MAX_BYTES = 1073741824;
const stamp = (row: Row) => ({
  version: String(row.version),
  updatedBy: String(row.updated_by),
  updatedAt: (row.updated_at as Date).toISOString(),
});

function parseByteCount(value: unknown): number | null {
  if (typeof value !== "string" || !/^[0-9]+$/.test(value)) {
    return null;
  }
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function parseAuditBudget(raw: unknown): {
  readonly maxBytes: number | null;
  readonly maxBytesSource: "default" | "configured" | "unknown";
} {
  if (raw == null) {
    return { maxBytes: DEFAULT_AUDIT_MAX_BYTES, maxBytesSource: "default" };
  }
  const configured =
    typeof raw === "string" && /^[1-9][0-9]{0,15}$/.test(raw) ? parseByteCount(raw) : null;
  if (configured !== null && configured > 0) {
    return { maxBytes: configured, maxBytesSource: "configured" };
  }
  return { maxBytes: null, maxBytesSource: "unknown" };
}

function installationPolicyFromRow(row: Row): InstallationAuditCapturePolicy {
  const controls = {
    allowNamespaceOverride: row.allow_namespace_override === true,
    allowAuditDeletion: row.allow_audit_deletion === true,
  };
  return row.enabled === true
    ? {
        enabled: true,
        ...controls,
        contentRetentionDays: Number(row.content_retention_days),
        maxItemBytes: Number(row.max_item_bytes),
        capacityBytes: Number(row.capacity_bytes),
      }
    : { enabled: false, ...controls };
}

export function effectiveCapturePolicyFromRow(row: Row | undefined): EffectiveCapturePolicy {
  if (!row || typeof row.version !== "string") {
    return effectiveCapturePolicy();
  }
  const policy = installationPolicyFromRow(row);
  return effectiveCapturePolicy(
    { version: row.version, policy },
    typeof row.namespace_version === "string"
      ? { version: row.namespace_version, policy: { enabled: row.namespace_enabled === true } }
      : undefined,
  );
}

export function postgresAuditPolicy(query: PostgresQueryClient["query"]) {
  async function installation(
    installationId: string,
  ): Promise<AuditPolicyRecord<InstallationAuditCapturePolicy>> {
    const result = await query(
      "SELECT * FROM occ.installation_audit_capture_policy WHERE installation_id=$1 FOR SHARE",
      [installationId],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) {
      return {
        version: "off",
        policy: { enabled: false, allowNamespaceOverride: false, allowAuditDeletion: false },
      };
    }
    return {
      ...stamp(row),
      policy: installationPolicyFromRow(row),
    };
  }
  async function saveInstallation(
    installationId: string,
    actorId: string,
    policy: InstallationAuditCapturePolicy,
  ) {
    await query(
      `INSERT INTO occ.installation_audit_capture_policy
      (installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,content_retention_days,max_item_bytes,capacity_bytes,updated_by)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (installation_id) DO UPDATE SET version=excluded.version,enabled=excluded.enabled,
        allow_namespace_override=excluded.allow_namespace_override,allow_audit_deletion=excluded.allow_audit_deletion,
        content_retention_days=excluded.content_retention_days,max_item_bytes=excluded.max_item_bytes,
        capacity_bytes=excluded.capacity_bytes,updated_by=excluded.updated_by,updated_at=clock_timestamp()
      WHERE ROW(installation_audit_capture_policy.enabled,installation_audit_capture_policy.allow_namespace_override,
        installation_audit_capture_policy.allow_audit_deletion,installation_audit_capture_policy.content_retention_days,
        installation_audit_capture_policy.max_item_bytes,installation_audit_capture_policy.capacity_bytes)
        IS DISTINCT FROM ROW(excluded.enabled,excluded.allow_namespace_override,excluded.allow_audit_deletion,
        excluded.content_retention_days,excluded.max_item_bytes,excluded.capacity_bytes)`,
      [
        installationId,
        randomUUID(),
        policy.enabled,
        policy.allowNamespaceOverride,
        policy.allowAuditDeletion,
        policy.enabled ? policy.contentRetentionDays : null,
        policy.enabled ? policy.maxItemBytes : null,
        policy.enabled ? policy.capacityBytes : null,
        actorId,
      ],
    );
    return installation(installationId);
  }
  async function namespace(
    installationId: string,
    namespaceId: string,
  ): Promise<AuditPolicyRecord<NamespaceAuditCapturePolicy> | undefined> {
    const result = await query(
      "SELECT version,enabled,updated_by,updated_at FROM occ.namespace_audit_capture_policy WHERE installation_id=$1 AND namespace_id=$2",
      [installationId, namespaceId],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? { ...stamp(row), policy: { enabled: row.enabled === true } } : undefined;
  }
  async function saveNamespace(
    installationId: string,
    namespaceId: string,
    actorId: string,
    policy: NamespaceAuditCapturePolicy,
  ) {
    await query(
      `INSERT INTO occ.namespace_audit_capture_policy(namespace_id,installation_id,version,enabled,updated_by)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT (namespace_id) DO UPDATE SET version=excluded.version,
      enabled=excluded.enabled,updated_by=excluded.updated_by,updated_at=clock_timestamp()
      WHERE namespace_audit_capture_policy.enabled IS DISTINCT FROM excluded.enabled`,
      [namespaceId, installationId, randomUUID(), policy.enabled, actorId],
    );
  }
  async function holdNamespace(namespaceId: string): Promise<boolean> {
    return (
      (
        await query(
          "SELECT id FROM occ.namespaces WHERE id=$1 AND status='ready' AND deleted_at IS NULL FOR SHARE NOWAIT",
          [namespaceId],
        )
      ).rowCount === 1
    );
  }
  async function metadataRetention(
    installationId: string,
    options?: { readonly lock?: boolean },
  ): Promise<AuditMetadataRetention> {
    if (options?.lock) {
      // Serialize even the first policy write, when there is no row to lock.
      await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `occ-audit-metadata-retention:${installationId}`,
      ]);
    }
    const result = await query(
      "SELECT version,retention_days,updated_by,updated_at FROM occ.audit_metadata_retention_policy WHERE installation_id=$1",
      [installationId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? {
          retentionDays: row.retention_days === null ? null : Number(row.retention_days),
          ...stamp(row),
        }
      : { retentionDays: null, version: null };
  }
  async function saveMetadataRetention(
    installationId: string,
    actorId: string,
    retentionDays: number | null,
  ): Promise<AuditMetadataRetention> {
    try {
      const result = await query(
        `INSERT INTO occ.audit_metadata_retention_policy
          (installation_id, version, retention_days, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (installation_id) DO UPDATE SET version = excluded.version,
           retention_days = excluded.retention_days, updated_by = excluded.updated_by,
           updated_at = clock_timestamp()
         RETURNING version, updated_by, updated_at`,
        [installationId, randomUUID(), retentionDays, actorId],
      );
      return { retentionDays, ...stamp(result.rows[0] as Row) };
    } catch (error) {
      if (
        error instanceof Error &&
        "constraint" in error &&
        error.constraint === "audit_metadata_retention_policy_retention_days_check"
      ) {
        throw new RangeError("Audit metadata retention must be between 1 and 36500 days.", {
          cause: error,
        });
      }
      throw error;
    }
  }
  async function storageUsage(installationId: string): Promise<AuditStorageUsage> {
    const result = await query(
      `SELECT pg_total_relation_size('occ.audit_events'::regclass)::text AS events_bytes,
              pg_total_relation_size('occ.audit_content_descriptors'::regclass)::text AS descriptor_bytes,
              coalesce((SELECT used_bytes FROM occ.audit_content_usage WHERE installation_id=$1),0)::text AS encrypted_bytes,
              nullif(current_setting('occ.control_plane_audit_max_bytes',true),'') AS configured_cap,
              clock_timestamp() AS measured_at`,
      [installationId],
    );
    const row = result.rows[0] as Row;
    const events = parseByteCount(row.events_bytes);
    const descriptors = parseByteCount(row.descriptor_bytes);
    return {
      measuredAt: (row.measured_at as Date).toISOString(),
      auditEventsRelationBytes: events,
      descriptorsRelationBytes: descriptors,
      totalRelationBytes:
        events !== null && descriptors !== null && Number.isSafeInteger(events + descriptors)
          ? events + descriptors
          : null,
      ...parseAuditBudget(row.configured_cap),
      encryptedUsedBytes: parseByteCount(row.encrypted_bytes),
    };
  }
  return {
    installation,
    saveInstallation,
    namespace,
    saveNamespace,
    holdNamespace,
    metadataRetention,
    saveMetadataRetention,
    storageUsage,
  };
}

export async function loadEffectiveCapturePolicy(
  pool: PostgresPool,
  installationId: string,
  namespaceId: string,
  cancel: AbortSignal,
): Promise<EffectiveCapturePolicy> {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(2000)]);
  return withAuditClient(
    pool,
    signal,
    async ({ client }) => {
      const result = await client.query(
        `SELECT i.version,i.enabled,i.allow_namespace_override,i.allow_audit_deletion,
        i.content_retention_days,i.max_item_bytes,i.capacity_bytes,n.version AS namespace_version,n.enabled AS namespace_enabled
        FROM occ.installation_audit_capture_policy i LEFT JOIN occ.namespace_audit_capture_policy n
          ON n.installation_id=i.installation_id AND n.namespace_id=$2 WHERE i.installation_id=$1`,
        [installationId, namespaceId],
      );
      return effectiveCapturePolicyFromRow(result.rows[0] as Row | undefined);
    },
    { abortedMessage: "Audit policy lookup expired" },
  );
}

export async function loadCaptureStartup(
  pool: PostgresPool,
  installationId: string,
  signal: AbortSignal,
  recentNamespaceIds: readonly string[],
): Promise<CaptureStartupSnapshot> {
  return withAuditClient(
    pool,
    signal,
    async ({ client }) => {
      const result = await client.query(
        `SELECT p.version,p.enabled,p.allow_namespace_override,p.allow_audit_deletion,
        p.content_retention_days,p.max_item_bytes,p.capacity_bytes,o.namespace_id,
        o.version AS namespace_version,o.enabled AS namespace_enabled,o.recent
        FROM occ.installation i LEFT JOIN occ.installation_audit_capture_policy p ON p.installation_id=i.id
        LEFT JOIN LATERAL (
          (SELECT namespace_id,version,enabled,false AS recent FROM occ.namespace_audit_capture_policy
            WHERE installation_id=i.id AND p.allow_namespace_override ORDER BY namespace_id LIMIT 1025)
          UNION ALL
          SELECT requested.namespace_id,override.version,override.enabled,true AS recent
          FROM unnest($2::text[]) AS requested(namespace_id)
          LEFT JOIN occ.namespace_audit_capture_policy override ON override.installation_id=i.id AND override.namespace_id=requested.namespace_id AND p.allow_namespace_override
        ) o ON true
        WHERE i.id=$1`,
        [installationId, recentNamespaceIds.slice(0, 256)],
      );
      const first = result.rows[0] as Row | undefined;
      if (!first) {
        throw new Error("The Installation is unavailable");
      }
      const installation = {
        version: typeof first.version === "string" ? first.version : "off",
        policy: installationPolicyFromRow(first),
      };
      const selected = (result.rows as Row[]).flatMap((row) =>
        typeof row.namespace_id === "string"
          ? [
              {
                id: row.namespace_id,
                recent: row.recent === true,
                policy: effectiveCapturePolicy(
                  installation,
                  typeof row.namespace_version === "string"
                    ? {
                        version: row.namespace_version,
                        policy: { enabled: row.namespace_enabled === true },
                      }
                    : undefined,
                ),
              },
            ]
          : [],
      );
      return {
        installation,
        namespaces: selected.filter((item) => !item.recent).slice(0, 1024),
        recentNamespaces: selected.filter((item) => item.recent),
        completeOverrides: selected.filter((item) => !item.recent).length <= 1024,
      };
    },
    { abortedMessage: "Audit policy startup expired" },
  );
}
