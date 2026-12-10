import type { SealedAuditContent } from "@openclaw-enterprise/audit";
import type { AuditContentDescriptor, AuditEvent } from "@openclaw-enterprise/contracts";
import { ResourceConflictError, ScopeViolationError } from "../errors.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

function reference(descriptor: AuditContentDescriptor): string | undefined {
  return "ref" in descriptor ? descriptor.ref : undefined;
}
function policyFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "P0001" || error.code === "53400")
  );
}

async function matchingTerminalDescriptor(
  client: PostgresQueryClient,
  event: AuditEvent,
  ordinal: number,
  descriptor: AuditContentDescriptor,
  payload: SealedAuditContent,
): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM occ.audit_content_descriptors
    WHERE event_id=$1 AND ordinal=$2 AND namespace_id=$3 AND agent_id=$4 AND kind=$5 AND policy_version=$6
      AND original_status=$7 AND ref=$8::uuid AND expires_at=$9::timestamptz
      AND (removed_at IS NOT NULL OR expires_at <= clock_timestamp())`,
    [
      event.id,
      ordinal,
      event.namespaceId,
      event.resource.id,
      descriptor.kind,
      descriptor.capturePolicyVersion,
      descriptor.status,
      reference(descriptor),
      payload.expiresAt,
    ],
  );
  return result.rowCount === 1;
}

async function effectivePolicy(
  client: PostgresQueryClient,
  event: AuditEvent,
): Promise<{ version: string; enabled: boolean }> {
  const installation = await client.query(
    `SELECT version,enabled,allow_namespace_override FROM occ.installation_audit_capture_policy WHERE installation_id=$1 FOR SHARE`,
    [event.installationId],
  );
  const row = installation.rows[0] as
    { version: string; enabled: boolean; allow_namespace_override: boolean } | undefined;
  if (!row) {
    return { version: "off", enabled: false };
  }
  await client.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [
    `occ.audit-content-policy:${event.installationId}:${event.namespaceId}`,
  ]);
  const override = row.allow_namespace_override
    ? ((
        await client.query(
          "SELECT version,enabled FROM occ.namespace_audit_capture_policy WHERE installation_id=$1 AND namespace_id=$2",
          [event.installationId, event.namespaceId],
        )
      ).rows[0] as { version: string; enabled: boolean } | undefined)
    : undefined;
  return {
    version: override ? `${row.version}.${override.version}` : row.version,
    enabled: row.enabled && override?.enabled !== false,
  };
}

/** Called only by the independent writer, in the same transaction as metadata. */
export async function appendProtectedAuditContent(
  client: PostgresQueryClient,
  event: AuditEvent,
  content: readonly SealedAuditContent[] = [],
  recoverCommittedLoss = false,
  replayRefs?: readonly (string | null)[],
): Promise<number> {
  const descriptors = event.content ?? [];
  if (
    replayRefs &&
    (replayRefs.length !== descriptors.length ||
      descriptors.some(
        (d, ordinal) =>
          d.status !== "unavailable" && !(d.status === "disabled" && replayRefs[ordinal] === null),
      ))
  ) {
    throw new ScopeViolationError("Runtime replay proof does not match unavailable descriptors.");
  }
  if (!descriptors.length && !content.length) {
    return 0;
  }
  if (
    event.resource.kind !== "agent" ||
    !event.namespaceId ||
    event.resource.namespaceId !== event.namespaceId ||
    descriptors.length > 16
  ) {
    throw new ScopeViolationError("Protected audit content requires an exact Agent event.");
  }
  const payloads = new Map<string, SealedAuditContent>();
  for (const payload of content) {
    const ref = reference(payload.descriptor);
    if (!ref || payloads.has(ref)) {
      throw new ScopeViolationError("Duplicate protected content reference.");
    }
    payloads.set(ref, payload);
  }
  let lost = 0;
  const current = descriptors.some((descriptor) => descriptor.status === "disabled")
    ? await effectivePolicy(client, event)
    : undefined;
  for (let ordinal = 0; ordinal < descriptors.length; ordinal++) {
    const original = descriptors[ordinal]!;
    const staleDisabled =
      original.status === "disabled" &&
      current &&
      (current.enabled || current.version !== original.capturePolicyVersion);
    const descriptor: AuditContentDescriptor = staleDisabled
      ? {
          kind: original.kind,
          status: "unavailable",
          capturePolicyVersion: original.capturePolicyVersion,
        }
      : original;
    const ref = reference(descriptor);
    const payload = ref ? payloads.get(ref) : undefined;
    if (
      descriptor.status === "expired" ||
      (ref && !payload) ||
      (!ref && payload) ||
      (payload &&
        (payload.descriptor.kind !== descriptor.kind ||
          payload.descriptor.status !== descriptor.status ||
          payload.descriptor.capturePolicyVersion !== descriptor.capturePolicyVersion))
    ) {
      throw new ScopeViolationError("Protected content does not match its descriptor.");
    }
    if (ref) {
      payloads.delete(ref);
    }
    await client.query("SAVEPOINT audit_content_item");
    try {
      const inserted = await client.query(
        `INSERT INTO occ.audit_content_descriptors(event_id,ordinal,namespace_id,agent_id,kind,original_status,policy_version,ref,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz) ON CONFLICT (event_id,ordinal) DO NOTHING`,
        [
          event.id,
          ordinal,
          event.namespaceId,
          event.resource.id,
          descriptor.kind,
          descriptor.status,
          descriptor.capturePolicyVersion,
          ref ?? null,
          payload?.expiresAt ?? null,
        ],
      );
      if (!inserted.rowCount) {
        const previous = await client.query(
          `SELECT original_status, ref, removed_at, expires_at = $7::timestamptz AS same_expiry FROM occ.audit_content_descriptors WHERE event_id=$1 AND ordinal=$2
           AND namespace_id=$3 AND agent_id=$4 AND kind=$5 AND policy_version=$6`,
          [
            event.id,
            ordinal,
            event.namespaceId,
            event.resource.id,
            descriptor.kind,
            descriptor.capturePolicyVersion,
            payload?.expiresAt ?? null,
          ],
        );
        const row = previous.rows[0] as
          | {
              original_status: string;
              ref: string | null;
              removed_at: Date | null;
              same_expiry: boolean | null;
            }
          | undefined;
        if (replayRefs && row) {
          const expected = replayRefs[ordinal];
          const matchingCapture =
            typeof expected === "string" &&
            row.ref === expected &&
            ["captured", "truncated", "redacted"].includes(row.original_status);
          const matchingTerminal =
            row.ref === null &&
            (row.original_status === "unavailable" ||
              (expected === null && row.original_status === "disabled"));
          if (matchingCapture || matchingTerminal) {
            if (
              recoverCommittedLoss &&
              ["unavailable", "truncated"].includes(row.original_status)
            ) {
              lost++;
            }
            await client.query("RELEASE SAVEPOINT audit_content_item");
            continue;
          }
          throw new ResourceConflictError(
            "The runtime replay does not match the committed content.",
          );
        }
        if (
          row?.ref === null &&
          ((original.status === "disabled" && row.original_status === "disabled") ||
            (row.original_status === "unavailable" && (payload || staleDisabled)))
        ) {
          // A committed disposition is authoritative on an exact delivery retry,
          // even if policy changed after the first COMMIT acknowledgement was lost.
          if (recoverCommittedLoss && row.original_status === "unavailable") {
            lost++;
          }
          await client.query("RELEASE SAVEPOINT audit_content_item");
          continue;
        }
        if (
          !row ||
          row.original_status !== descriptor.status ||
          row.ref !== (ref ?? null) ||
          (payload && !row.same_expiry)
        ) {
          throw new ResourceConflictError(
            "The content ordinal already identifies different evidence.",
          );
        }
        if (row.removed_at !== null) {
          // Expiry/deletion is terminal. A retry of the original observation
          // must neither restore content nor manufacture a new loss incident.
          await client.query("RELEASE SAVEPOINT audit_content_item");
          continue;
        }
      }
      if (payload && ref) {
        const sealed = Buffer.from(payload.sealed, "base64");
        await client.query(
          `INSERT INTO occ.audit_content_payloads(ref,installation_id,key_id,media_type,sealed)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT (ref) DO NOTHING`,
          [ref, event.installationId, payload.keyId, payload.mediaType, sealed],
        );
        const same = await client.query(
          `SELECT p.ref FROM occ.audit_content_payloads p JOIN occ.audit_content_descriptors d USING (ref)
           WHERE p.ref=$1 AND p.installation_id=$2 AND p.key_id=$3 AND p.media_type=$4 AND p.sealed=$5 AND d.expires_at=$6::timestamptz`,
          [ref, event.installationId, payload.keyId, payload.mediaType, sealed, payload.expiresAt],
        );
        if (same.rowCount !== 1) {
          if (await matchingTerminalDescriptor(client, event, ordinal, descriptor, payload)) {
            await client.query("RELEASE SAVEPOINT audit_content_item");
            continue;
          }
          throw new ResourceConflictError(
            "The content reference already identifies different evidence.",
          );
        }
      }
      if (
        inserted.rowCount &&
        (staleDisabled ||
          (replayRefs && descriptor.status === "unavailable") ||
          ((event.source === "openclaw" || event.source === "codex") &&
            (descriptor.status === "unavailable" || descriptor.status === "truncated")))
      ) {
        lost++;
      } else if (
        recoverCommittedLoss &&
        !inserted.rowCount &&
        (descriptor.status === "unavailable" || descriptor.status === "truncated")
      ) {
        lost++;
      }
      await client.query("RELEASE SAVEPOINT audit_content_item");
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT audit_content_item");
      if (!policyFailure(error)) {
        throw error;
      }
      // Expiry can commit after the optimistic replay check and before the
      // payload insert. Recheck the exact immutable descriptor after rollback;
      // expiration is already terminal even if its cleanup worker is pending.
      if (
        payload &&
        ref &&
        (await matchingTerminalDescriptor(client, event, ordinal, descriptor, payload))
      ) {
        await client.query("RELEASE SAVEPOINT audit_content_item");
        continue;
      }
      lost++;
      try {
        await client.query(
          `INSERT INTO occ.audit_content_descriptors(event_id,ordinal,namespace_id,agent_id,kind,original_status,policy_version)
           VALUES($1,$2,$3,$4,$5,'unavailable',$6) ON CONFLICT (event_id,ordinal) DO NOTHING`,
          [
            event.id,
            ordinal,
            event.namespaceId,
            event.resource.id,
            descriptor.kind,
            descriptor.capturePolicyVersion,
          ],
        );
      } catch (fallbackError) {
        await client.query("ROLLBACK TO SAVEPOINT audit_content_item");
        if (!policyFailure(fallbackError)) {
          throw fallbackError;
        }
      }
      await client.query("RELEASE SAVEPOINT audit_content_item");
    }
  }
  if (payloads.size) {
    throw new ScopeViolationError("Protected content has no matching descriptor.");
  }
  return lost;
}
