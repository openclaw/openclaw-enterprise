import { randomUUID } from "node:crypto";
import type {
  InstallationAuditCapturePolicy,
  NamespaceAuditCapturePolicy,
} from "@openclaw-enterprise/contracts";
import type { AuditPolicyRecord } from "../ports/agent-audit.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

type Row = Record<string, unknown>;
const stamp = (row: Row) => ({
  version: String(row.version),
  updatedBy: String(row.updated_by),
  updatedAt: (row.updated_at as Date).toISOString(),
});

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
    const controls = {
      allowNamespaceOverride: row.allow_namespace_override === true,
      allowAuditDeletion: row.allow_audit_deletion === true,
    };
    return {
      ...stamp(row),
      policy:
        row.enabled === true
          ? {
              enabled: true,
              ...controls,
              contentRetentionDays: Number(row.content_retention_days),
              maxItemBytes: Number(row.max_item_bytes),
              capacityBytes: Number(row.capacity_bytes),
            }
          : { enabled: false, ...controls },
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
  async function metadataRetention(installationId: string) {
    const result = await query(
      "SELECT version,retention_days,updated_by,updated_at FROM occ.audit_metadata_retention_policy WHERE installation_id=$1",
      [installationId],
    );
    const row = result.rows[0] as Row | undefined;
    return row
      ? { retentionDays: Number(row.retention_days), ...stamp(row) }
      : { retentionDays: null, version: null };
  }
  async function storageUsage(installationId: string) {
    const result = await query(
      `SELECT pg_total_relation_size('occ.audit_events'::regclass)::text AS events_bytes,
              pg_total_relation_size('occ.audit_content_descriptors'::regclass)::text AS descriptor_bytes,
              coalesce((SELECT used_bytes FROM occ.audit_content_usage WHERE installation_id=$1),0)::text AS encrypted_bytes,
              nullif(current_setting('occ.control_plane_audit_max_bytes',true),'') AS configured_cap`,
      [installationId],
    );
    const row = result.rows[0] as Row;
    const byteCount = (value: unknown): number | null => {
      if (typeof value !== "string" || !/^[0-9]+$/.test(value)) {
        return null;
      }
      const number = Number(value);
      return Number.isSafeInteger(number) && number >= 0 ? number : null;
    };
    const events = byteCount(row.events_bytes);
    const descriptors = byteCount(row.descriptor_bytes);
    const configured = row.configured_cap;
    const cap = configured == null ? 1073741824 : byteCount(configured);
    const validCap =
      cap !== null &&
      cap > 0 &&
      (configured == null || /^[1-9][0-9]{0,15}$/.test(String(configured)));
    return {
      auditEventsRelationBytes: events,
      descriptorsRelationBytes: descriptors,
      totalRelationBytes:
        events !== null && descriptors !== null && Number.isSafeInteger(events + descriptors)
          ? events + descriptors
          : null,
      maxBytes: validCap ? cap : null,
      maxBytesSource:
        configured == null
          ? ("default" as const)
          : validCap
            ? ("configured" as const)
            : ("unknown" as const),
      encryptedUsedBytes: byteCount(row.encrypted_bytes),
    };
  }
  return {
    installation,
    saveInstallation,
    namespace,
    saveNamespace,
    holdNamespace,
    metadataRetention,
    storageUsage,
  };
}
