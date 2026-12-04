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

/** Called only by the independent writer, in the same transaction as metadata. */
export async function appendProtectedAuditContent(
  client: PostgresQueryClient,
  event: AuditEvent,
  content: readonly SealedAuditContent[] = [],
): Promise<number> {
  const descriptors = event.content ?? [];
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
  for (let ordinal = 0; ordinal < descriptors.length; ordinal++) {
    const descriptor = descriptors[ordinal]!;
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
        if (row?.original_status === "unavailable" && row.ref === null && payload) {
          lost++;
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
          throw new ResourceConflictError(
            "The content reference already identifies different evidence.",
          );
        }
      }
      await client.query("RELEASE SAVEPOINT audit_content_item");
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT audit_content_item");
      if (!policyFailure(error)) {
        throw error;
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
