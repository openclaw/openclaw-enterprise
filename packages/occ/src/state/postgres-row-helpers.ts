import { DatabaseError } from "pg";
import {
  AGENT_NAME_CONFLICT,
  AuditAppendUnavailableError,
  CallerStateDeniedError,
  CREDENTIAL_SOURCE_NAME_CONFLICT,
  DependencyUnavailableError,
  EGRESS_REVISION_INSTALLED_CONFLICT,
  EGRESS_SANDBOX_INSTALLED_CONFLICT,
  LegacyRepositoryPolicyResetNotReadyError,
  NAMESPACE_NAME_CONFLICT,
  PersistedStateInvalidError,
  PRESET_NAME_CONFLICT,
  RepositorySessionWithdrawnError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
  SERVICE_ACCOUNT_NAME_CONFLICT,
} from "../errors.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export type PostgresRow = Record<string, unknown>;

export function decodeRows(value: unknown[]): PostgresRow[] {
  return value.map((row) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new DependencyUnavailableError("The persistence repository returned invalid data.");
    }
    return row as PostgresRow;
  });
}

export function decodeQueryRows(result: { readonly rows: unknown[] }): PostgresRow[] {
  return decodeRows(result.rows);
}

export function text(row: PostgresRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new PersistedStateInvalidError("Persisted platform state is invalid or incomplete.");
  }
  return value;
}

export function boolean(row: PostgresRow, key: string): boolean {
  const value = row[key];
  if (typeof value !== "boolean") {
    throw new DependencyUnavailableError("Persisted platform state is invalid or incomplete.");
  }
  return value;
}

export function optionalText(row: PostgresRow, key: string): string | undefined {
  const value = row[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  return text(row, key);
}

export function timestamp(row: PostgresRow, key: string): string {
  const value = row[key];
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (date === null || Number.isNaN(date.getTime())) {
    throw new PersistedStateInvalidError("Persisted platform state has an invalid timestamp.");
  }
  return date.toISOString();
}

export function timestampDate(row: PostgresRow, key: string): Date {
  return new Date(timestamp(row, key));
}

export function jsonObject(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PersistedStateInvalidError("Persisted platform state contains invalid JSON.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Unique constraints on caller-chosen names, mapped to the duplicate-name text the memory
 * store also raises. Identity (id) collisions stay generic. The caller was already authorized
 * to create (or rename) that resource kind in that scope, and the 409 alone reveals that the
 * name is taken, so naming the kind discloses nothing new.
 */
export const NAME_CONFLICTS: Readonly<Record<string, string>> = Object.freeze({
  oauth_template_callback_collision: "This callback belongs to different OAuth endpoints.",
  agents_namespace_id_name_unique: AGENT_NAME_CONFLICT,
  presets_namespace_id_name_unique: PRESET_NAME_CONFLICT,
  service_accounts_namespace_id_name_unique: SERVICE_ACCOUNT_NAME_CONFLICT,
  credential_sources_namespace_id_name_unique: CREDENTIAL_SOURCE_NAME_CONFLICT,
  // The inline `name ... UNIQUE` on occ.namespaces (0000_occ_initial.sql) gets this default name.
  namespaces_name_key: NAMESPACE_NAME_CONFLICT,
  // Not a name: the installation's inline UNIQUE (namespace_id, revision_id). A second
  // Sandbox for one revision is the state conflict the memory store raises, not an id collision.
  egress_installations_namespace_id_revision_id_key: EGRESS_REVISION_INSTALLED_CONFLICT,
  egress_installations_current_sandbox: EGRESS_SANDBOX_INSTALLED_CONFLICT,
});

export const AUDIT_ROW_CHECKS = new Set([
  "audit_events_id_format",
  "audit_events_outcome_valid",
  "audit_events_details_object",
]);

// Tiers that refuse workload-produced rows below the shared limit.
export const AUDIT_HEADROOM_CONSTRAINTS = new Set([
  "gateway_runtime_audit_capacity",
  "openshell_audit_capacity",
]);

export function databaseError(error: unknown): Error {
  if (
    error instanceof ScopeViolationError ||
    error instanceof DependencyUnavailableError ||
    !(error instanceof Error)
  ) {
    return error instanceof Error
      ? error
      : new DependencyUnavailableError("The platform persistence repository is unavailable.");
  }

  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const constraint =
    "constraint" in error && typeof error.constraint === "string" ? error.constraint : undefined;
  if (constraint === "control_plane_audit_capacity") {
    return new AuditAppendUnavailableError("AUDIT_CAPACITY_EXCEEDED");
  }
  if (constraint !== undefined && AUDIT_HEADROOM_CONSTRAINTS.has(constraint)) {
    return new AuditAppendUnavailableError("AUDIT_HEADROOM_EXCEEDED");
  }
  // Preserve the existing scope error for an audit row that violates the ledger schema.
  const invalidAuditRow =
    code === "23502" || (constraint !== undefined && AUDIT_ROW_CHECKS.has(constraint));
  if (
    ("table" in error && error.table === "audit_events" && !invalidAuditRow) ||
    constraint === "control_plane_audit_event_size"
  ) {
    return new AuditAppendUnavailableError();
  }
  if (code === "23514" && constraint === "held_authentication_session_is_current") {
    return new CallerStateDeniedError("The assigning session is no longer current.");
  }
  if (code === "23514" && constraint === "legacy_repository_policy_reset_not_ready") {
    return new LegacyRepositoryPolicyResetNotReadyError();
  }
  if (code === "23514" && constraint === "repository_session_admission_not_withdrawn") {
    return new RepositorySessionWithdrawnError();
  }
  if (code === "23505") {
    const nameConflict =
      constraint !== undefined && Object.hasOwn(NAME_CONFLICTS, constraint)
        ? NAME_CONFLICTS[constraint]
        : undefined;
    if (nameConflict !== undefined) {
      return new ResourceStateConflictError(nameConflict);
    }
    return new ResourceConflictError(
      "A platform resource with this identity or name already exists.",
    );
  }
  if (
    code === "23001" ||
    code === "23503" ||
    code === "23514" ||
    code === "23502" ||
    code === "55000"
  ) {
    return new ScopeViolationError("The resource violates its exact platform ownership or state.");
  }
  if (queryAbandonedByClient(error)) {
    return queryTimeoutFailure();
  }
  if (code === "55P03") {
    // A lock timeout is transient contention, retryable like a statement timeout (57014).
    return new DependencyUnavailableError("The platform persistence lock timeout expired.");
  }
  if (code === "40001" || code === "40P01") {
    // A serialization failure or deadlock aborts the whole transaction before
    // COMMIT (see commitOutcomeUnknown), so the caller can safely retry it.
    return new DependencyUnavailableError(
      "The platform persistence transaction conflicted with a concurrent transaction.",
    );
  }
  if (
    code?.startsWith("08") ||
    code?.startsWith("53") ||
    code?.startsWith("57") ||
    code === "3D000" ||
    code === "3F000" ||
    code === "42P01" ||
    code === "ECONNREFUSED" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT"
  ) {
    return new DependencyUnavailableError("The platform persistence repository is unavailable.");
  }
  return error;
}

/**
 * pg's client-side `query_timeout` rejects with this code-less error and leaves the statement
 * running on the connection, so anything queued after it would wait for it. The message comes
 * from pg/lib/client.js (`query_timeout` handling); recheck it when upgrading pg.
 */
export function queryAbandonedByClient(error: unknown): boolean {
  return error instanceof Error && !("code" in error) && error.message === "Query read timeout";
}

export function queryTimeoutFailure(): DependencyUnavailableError {
  return new DependencyUnavailableError("The platform persistence query timeout expired.");
}

export function commitOutcomeUnknown(error: unknown): boolean {
  const code =
    error instanceof DatabaseError && typeof error.code === "string" ? error.code : undefined;
  // Only server responses that establish transaction rejection prove no commit.
  // 40003 and arbitrary SQLSTATEs retain the possibly committed outcome.
  return !(
    code !== undefined &&
    (/^23[0-9A-Z]{3}$/.test(code) || code === "40001" || code === "40P01" || code === "25P02")
  );
}

// Deleting a Namespace resource also removes the AccessBindings that grant
// on it (as Agent deletion does), so none outlive their target or keep
// blocking deletion of the Role they reference. Resource ids are unique.
export async function deleteResourceAccessBindings(
  client: PostgresQueryClient,
  resourceKind: "configuration" | "preset" | "credential_source" | "service_account",
  resourceId: string,
): Promise<void> {
  await client.query(
    "DELETE FROM occ.iam_access_bindings WHERE resource_kind = $1 AND resource_id = $2",
    [resourceKind, resourceId],
  );
}
