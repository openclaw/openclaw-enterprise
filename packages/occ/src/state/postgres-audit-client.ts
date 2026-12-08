import { AuditWriteFailure } from "@openclaw-enterprise/audit";
import { DependencyUnavailableError, PersistedStateInvalidError } from "../errors.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

export type PostgresRow = Record<string, unknown>;

export interface PostgresClient extends PostgresQueryClient {
  release(discard?: boolean): void;
  on?(event: "error", listener: (error: Error) => void): unknown;
  removeListener?(event: "error", listener: (error: Error) => void): unknown;
}

export interface PostgresPool {
  connect(): Promise<PostgresClient>;
  end(): Promise<void>;
}

export interface AuditClientLease {
  readonly client: PostgresClient;
  readonly isReleased: () => boolean;
  readonly isBroken: () => boolean;
  readonly transportError: () => Error | undefined;
  readonly markBroken: () => void;
}

export interface WithAuditClientOptions {
  readonly onCheckoutError?: (error: unknown) => never;
  readonly onAborted?: () => never;
  readonly abortedMessage?: string;
}

export const AUDIT_RECEIPT_TIMEOUTS = [
  ["lock_timeout", 1000],
  ["statement_timeout", 3000],
] as const;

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

export function jsonObject(value: unknown): Record<string, unknown> {
  const parsed = typeof value === "string" ? (JSON.parse(value) as unknown) : value;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PersistedStateInvalidError("Persisted platform state contains invalid JSON.");
  }
  return parsed as Record<string, unknown>;
}

/** Cancel a queued checkout without ever abandoning a later checked-out connection. */
export function checkoutAuditClient(
  pool: PostgresPool,
  signal: AbortSignal,
): Promise<PostgresClient> {
  return new Promise((resolve, reject) => {
    let completed = false;
    const cancel = () => {
      if (completed) {
        return;
      }
      completed = true;
      reject(new AuditWriteFailure("AUDIT_SHUTDOWN_TIMEOUT", "rejected"));
    };
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener("abort", cancel, { once: true });
    void pool.connect().then(
      (client) => {
        signal.removeEventListener("abort", cancel);
        if (completed) {
          try {
            client.release(true);
          } catch {
            /* Already closing. */
          }
          return;
        }
        completed = true;
        resolve(client);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", cancel);
        if (!completed) {
          completed = true;
          reject(error);
        }
      },
    );
  });
}

/** Checkout an isolated audit client, wire abort/transport listeners, and always release once. */
export async function withAuditClient<T>(
  pool: PostgresPool,
  signal: AbortSignal,
  work: (lease: AuditClientLease) => Promise<T>,
  options?: WithAuditClientOptions,
): Promise<T> {
  let client: PostgresClient;
  try {
    client = await checkoutAuditClient(pool, signal);
  } catch (error) {
    if (options?.onCheckoutError) {
      options.onCheckoutError(error);
    }
    throw error;
  }
  let released = false;
  let broken = false;
  let transportError: Error | undefined;
  const release = (discard: boolean) => {
    if (!released) {
      released = true;
      client.release(discard);
    }
  };
  const onError = (error: Error) => {
    transportError ??= error;
    broken = true;
  };
  const onAbort = () => {
    broken = true;
    release(true);
  };
  client.on?.("error", onError);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) {
      onAbort();
      if (options?.onAborted) {
        options.onAborted();
      }
      throw new Error(options?.abortedMessage ?? "Audit client operation aborted");
    }
    return await work({
      client,
      isReleased: () => released,
      isBroken: () => broken,
      transportError: () => transportError,
      markBroken: () => {
        broken = true;
      },
    });
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      release(broken);
    } finally {
      client.removeListener?.("error", onError);
    }
  }
}

export async function endAuditPoolBefore(pool: PostgresPool, deadline: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pool.end().then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(1, deadline - Date.now()));
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Cap transaction-local millisecond GUC timeouts using `current_setting(name)` instead of
 * scanning `pg_catalog.pg_settings` (which materializes every server GUC on every call).
 * Preserves `0` as unlimited, unit-suffixed values (`ms`/`s`/`min`/`h`/`d`), tighter caller
 * `SET LOCAL` values, and transaction-local scope (failing closed on unknown parameters).
 */
export async function capLocalTimeoutsMs(
  query: (
    statement: string,
    parameters?: readonly unknown[],
  ) => Promise<{ rows: unknown[]; rowCount: number | null }>,
  limits: readonly (readonly [name: string, maxMs: number])[],
): Promise<void> {
  const names = limits.map(([name]) => name);
  const maximums = limits.map(([, maxMs]) => maxMs);
  await query(
    `SELECT pg_catalog.set_config(
       limits.name,
       CASE WHEN limits.current_ms = 0 THEN limits.maximum::text
            ELSE LEAST(limits.current_ms, limits.maximum)::text END,
       true
     )
     FROM (
       SELECT
         v.name,
         v.maximum,
         round(EXTRACT(EPOCH FROM pg_catalog.current_setting(v.name)::interval) * 1000)::bigint AS current_ms
       FROM unnest($1::text[], $2::bigint[]) AS v(name, maximum)
     ) AS limits`,
    [names, maximums],
  );
}
