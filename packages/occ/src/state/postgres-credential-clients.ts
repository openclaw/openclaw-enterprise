import { immutableCopy } from "@openclaw-enterprise/utils";
import type { OAuthClient } from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError } from "../errors.ts";
import type {
  CredentialClientRepository,
  StoredCredentialClient,
} from "../ports/credential-clients.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

type Row = Record<string, unknown>;

function invalid(): never {
  throw new DependencyUnavailableError("Persisted credential client state is invalid.");
}

function text(row: Row, key: string): string {
  return typeof row[key] === "string" ? row[key] : invalid();
}

function timestamp(row: Row, key: string): string {
  const value = row[key];
  const date = value instanceof Date ? value : new Date(text(row, key));
  return Number.isFinite(date.getTime()) ? date.toISOString() : invalid();
}

function integer(row: Row, key: string): number {
  const value = Number(row[key]);
  return Number.isSafeInteger(value) ? value : invalid();
}

function registrationFromRow(row: Row): Readonly<StoredCredentialClient> {
  const common = {
    id: text(row, "id"),
    ...(row.namespace_id === null ? {} : { namespaceId: text(row, "namespace_id") }),
    displayName: text(row, "display_name"),
    createdAt: timestamp(row, "created_at"),
    ...(row.credential_service_instance_id === null
      ? {}
      : { credentialServiceInstanceId: text(row, "credential_service_instance_id") }),
    ...(row.registration_ref === null
      ? {}
      : { registrationRef: row.registration_ref as Record<string, string> }),
    ...(row.backend_ref === null ? {} : { backendRef: row.backend_ref as Record<string, string> }),
  };
  if (row.kind === "github-app") {
    return immutableCopy({
      ...common,
      kind: "github-app",
      appId: text(row, "app_id"),
      allowedTokenUrls: row.allowed_token_urls as string[],
    });
  }
  if (row.kind !== "oauth2") {
    return invalid();
  }
  return immutableCopy({
    ...common,
    kind: "oauth2",
    issuer: text(row, "issuer"),
    allowedTokenUrls: row.allowed_token_urls as string[],
    clientId: text(row, "client_id"),
    tokenEndpointAuthMethod:
      row.token_endpoint_auth_method as OAuthClient["tokenEndpointAuthMethod"],
  });
}

const unreferenced = `NOT EXISTS(SELECT 1 FROM occ.credential_sources s
                            WHERE s.oauth_client_id=r.id OR s.github_app_client_id=r.id)
  AND NOT EXISTS(SELECT 1 FROM occ.authentication_states a WHERE a.oauth_client_id=r.id)
  AND NOT EXISTS(SELECT 1 FROM occ.agents a
                 WHERE r.kind='github-app' AND a.repository_access->>'githubAppClientId'=r.id)`;

export function postgresCredentialClients(
  client: PostgresQueryClient,
  requireInitialized: () => Promise<unknown>,
): CredentialClientRepository {
  return {
    list: async () =>
      Object.freeze(
        (
          await client.query(
            "SELECT * FROM occ.oauth_clients WHERE cleanup_after IS NULL ORDER BY id",
            [],
          )
        ).rows.map((row) => registrationFromRow(row as Row)),
      ),
    countNamespace: async (namespaceId) =>
      integer(
        (
          await client.query("SELECT count(*) AS n FROM occ.oauth_clients WHERE namespace_id=$1", [
            namespaceId,
          ])
        ).rows[0] as Row,
        "n",
      ),
    find: async (registrationId) => {
      const [row] = (
        await client.query(
          `SELECT * FROM occ.oauth_clients WHERE id = $1 AND cleanup_after IS NULL`,
          [registrationId],
        )
      ).rows;
      return row === undefined ? undefined : registrationFromRow(row as Row);
    },
    lock: async (id) => {
      const [row] = (
        await client.query(
          "SELECT * FROM occ.oauth_clients WHERE id=$1 AND cleanup_after IS NULL FOR UPDATE",
          [id],
        )
      ).rows;
      return row === undefined ? undefined : registrationFromRow(row as Row);
    },
    listCleanups: async (limit) =>
      (
        await client.query(
          "SELECT id FROM occ.oauth_clients WHERE cleanup_after<=now() AND registration_state<>'teardown' ORDER BY cleanup_after,id LIMIT $1",
          [limit],
        )
      ).rows.map((row) => text(row as Row, "id")),
    lockReservation: async (id) => {
      const [row] = (
        await client.query(
          "SELECT * FROM occ.oauth_clients WHERE id=$1 AND registration_state='reserved' AND cleanup_after>clock_timestamp() FOR UPDATE",
          [id],
        )
      ).rows;
      return row === undefined ? undefined : registrationFromRow(row as Row);
    },
    publish: async (id, backendRef) => {
      const result = await client.query(
        `UPDATE occ.oauth_clients SET registration_state='published', backend_ref=$2, cleanup_after=NULL
         WHERE id=$1 AND registration_state='reserved'`,
        [id, backendRef ?? null],
      );
      if (result.rowCount !== 1) {
        invalid();
      }
    },
    failRegistration: async (id, outcome) => {
      await client.query(
        outcome === "no_write"
          ? "DELETE FROM occ.oauth_clients WHERE id=$1 AND registration_state='reserved'"
          : "UPDATE occ.oauth_clients SET registration_state='failed' WHERE id=$1 AND registration_state='reserved'",
        [id],
      );
    },
    recordOrphan: async (id, backendRef) => {
      const result = await client.query(
        `UPDATE occ.oauth_clients SET backend_ref=$2,
           registration_state=CASE WHEN registration_state='teardown' THEN 'teardown' ELSE 'failed' END
         WHERE id=$1 AND registration_state<>'published'
           AND registration_ref IS NOT NULL AND backend_ref IS NULL`,
        [id, backendRef],
      );
      if (result.rowCount !== 1) {
        invalid();
      }
    },
    lockForCleanup: async (id) => {
      const [row] = (
        await client.query(
          `SELECT * FROM occ.oauth_clients WHERE id=$1 AND cleanup_after<=now()
         AND registration_state<>'teardown' FOR UPDATE SKIP LOCKED`,
          [id],
        )
      ).rows as Row[];
      return (
        row && {
          client: registrationFromRow(row),
          published: row.registration_state === "published",
        }
      );
    },
    deferCleanup: async (id, cleanupAfter) => {
      await client.query(
        `UPDATE occ.oauth_clients SET cleanup_after=$2,
           registration_state=CASE WHEN registration_state='published' THEN 'published' ELSE 'failed' END
         WHERE id=$1 AND cleanup_after IS NOT NULL AND registration_state<>'teardown'`,
        [id, cleanupAfter],
      );
    },
    claimNamespaceCleanups: async (namespaceId) => {
      // A locked, overdue registration may still be creating its secret. It remains a blocker.
      const result = await client.query(
        `UPDATE occ.oauth_clients SET registration_state='teardown' WHERE id IN (
           SELECT r.id FROM occ.oauth_clients r
           WHERE r.namespace_id=$1 AND r.registration_ref IS NOT NULL
             AND (r.registration_state='failed' OR (r.registration_state='reserved' AND r.cleanup_after<=now()))
             AND ${unreferenced}
           FOR UPDATE SKIP LOCKED
         )`,
        [namespaceId],
      );
      return result.rowCount ?? 0;
    },
    lockNamespaceCleanups: async (namespaceId) => {
      const rows = (
        await client.query(
          "SELECT * FROM occ.oauth_clients WHERE namespace_id=$1 ORDER BY id FOR UPDATE",
          [namespaceId],
        )
      ).rows as Row[];
      return rows.map((row) =>
        row.registration_state === "teardown" ? registrationFromRow(row) : invalid(),
      );
    },
    create: async (registration, cleanupAfter) => {
      await requireInitialized();
      const oauth = registration.kind === "oauth2" ? registration : undefined;
      await client.query(
        `INSERT INTO occ.oauth_clients
         (id, kind, namespace_id, issuer, client_id, credential_service_instance_id, created_at, display_name,
          token_endpoint_auth_method, app_id, cleanup_after, registration_state, registration_ref, allowed_token_urls)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          registration.id,
          registration.kind,
          registration.namespaceId ?? null,
          oauth?.issuer ?? null,
          oauth?.clientId ?? null,
          registration.credentialServiceInstanceId ?? null,
          registration.createdAt,
          registration.displayName,
          oauth?.tokenEndpointAuthMethod ?? null,
          registration.kind === "github-app" ? registration.appId : null,
          cleanupAfter ?? null,
          cleanupAfter === undefined ? "published" : "reserved",
          registration.registrationRef ?? null,
          registration.allowedTokenUrls,
        ],
      );
      return immutableCopy(registration);
    },
    delete: async (id, retainForCleanup) => {
      const mutation = retainForCleanup
        ? "UPDATE occ.oauth_clients r SET cleanup_after=now()"
        : "DELETE FROM occ.oauth_clients r";
      const result = await client.query(`${mutation} WHERE r.id=$1 AND ${unreferenced}`, [id]);
      return result.rowCount === 1;
    },
  };
}
