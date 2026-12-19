import { immutableCopy } from "@openclaw-enterprise/utils";
import type {
  OAuthClient,
  GitHubAppInstallation,
  GitHubRepositoryLimit,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError, ResourceStateConflictError } from "../errors.ts";
import type {
  CredentialClientRepository,
  StoredCredentialClient,
} from "../ports/credential-clients.ts";
import { jwtVersionFromRow } from "./postgres-connection-templates.ts";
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
    ...(row.token_service_instance_id === null
      ? {}
      : { tokenServiceInstanceId: text(row, "token_service_instance_id") }),
    ...(row.registration_ref === null
      ? {}
      : { registrationRef: row.registration_ref as Record<string, string> }),
    ...(row.backend_ref === null ? {} : { backendRef: row.backend_ref as Record<string, string> }),
  };
  if (row.kind === "github-app") {
    const installations = (row.approvals ?? []) as GitHubAppInstallation[];
    const urls = row.allowed_token_urls as string[];
    return immutableCopy({
      ...common,
      kind: "github-app",
      appId: text(row, "app_id"),
      ...(row.github_registration_id != null && {
        registrationId: text(row, "github_registration_id"),
        githubOrigin: text(row, "github_origin"),
        ...(urls.length > 0 && { fixedTokenUrls: true as const }),
        installations,
      }),
      // A live Client without fixed URLs derives every destination from current approvals.
      allowedTokenUrls:
        row.github_registration_id !== null && !urls.length
          ? installations.map((i) => i.tokenUrl)
          : urls,
    });
  }
  if (row.kind === "oauth2-signing") {
    const approval = row.signing_template as Row;
    const template = jwtVersionFromRow({ ...approval, version_created_at: approval.created_at });
    return immutableCopy({
      ...common,
      kind: "oauth2-signing",
      issuer: text(row, "issuer"),
      ...(row.subject !== null && { subject: text(row, "subject") }),
      ...(row.key_id !== null && { keyId: text(row, "key_id") }),
      connectionTemplateId: template.templateId,
      connectionTemplateVersion: template.version,
      template,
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

const registrations = `SELECT c.*,
  (SELECT jsonb_agg(approval ORDER BY installation_id) FROM occ.github_installations WHERE client_id=c.id) AS approvals
  FROM occ.oauth_clients c`;

const unreferenced = `NOT EXISTS(SELECT 1 FROM occ.credential_sources s
                            WHERE s.oauth_client_id=r.id OR s.github_app_client_id=r.id)
  AND NOT EXISTS(SELECT 1 FROM occ.authentication_states a WHERE a.oauth_client_id=r.id)
  AND NOT EXISTS(SELECT 1 FROM occ.agents a
                 WHERE r.kind='github-app' AND a.repository_access->>'githubAppClientId'=r.id)`;

export function postgresCredentialClients(
  client: PostgresQueryClient,
  requireInitialized: () => Promise<unknown>,
): CredentialClientRepository {
  // READ COMMITTED takes a snapshot before a lock wait. Read the child rows
  // after acquiring the Client so a concurrent removal cannot survive the wait.
  async function lockedRegistration(row: Row) {
    if (row.github_registration_id === null) {
      return registrationFromRow(row);
    }
    const { rows } = await client.query(
      "SELECT approval FROM occ.github_installations WHERE client_id=$1 ORDER BY installation_id",
      [row.id],
    );
    return registrationFromRow({ ...row, approvals: (rows as Row[]).map((r) => r.approval) });
  }
  async function lock(id: string) {
    const [row] = (
      await client.query(
        "SELECT * FROM occ.oauth_clients WHERE id=$1 AND cleanup_after IS NULL FOR UPDATE",
        [id],
      )
    ).rows as Row[];
    return row && lockedRegistration(row);
  }
  async function writeApprovals(id: string, approvals: readonly GitHubAppInstallation[]) {
    await client.query(
      "DELETE FROM occ.github_installations WHERE client_id=$1 AND NOT (installation_id=ANY($2::text[]))",
      [id, approvals.map((a) => a.installationId)],
    );
    await client.query(
      `INSERT INTO occ.github_installations(client_id,installation_id,approval)
      SELECT $1, approval->>'installationId',approval FROM jsonb_array_elements($2::jsonb) approval
      ON CONFLICT (client_id,installation_id) DO UPDATE SET approval=excluded.approval`,
      [id, JSON.stringify(approvals)],
    );
  }
  return {
    githubPolicy: async (id, installation, includeUnassigned = false) => {
      const [row] = (
        await client.query(
          `WITH assigned AS (
          SELECT repository_id,repository,
            jsonb_agg(jsonb_build_object('namespaceId',namespace_id,'access',access)
              || CASE WHEN publish_pull_request THEN '{"apiLimits":{"pull_requests":"write"}}'::jsonb ELSE '{}'::jsonb END
              ORDER BY namespace_id) AS namespaces
          FROM occ.github_repository_assignments
          WHERE client_id=$1 AND installation_id=$2
          GROUP BY repository_id,repository
        )
        SELECT github_policy_version AS version,
        COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
            'repositoryId',repository_id,'repository',COALESCE(a.repository,l.repository),
            'installationLimit',l.access,'namespaces',COALESCE(a.namespaces,'[]'::jsonb))) ORDER BY repository_id)
          FROM assigned a FULL JOIN occ.github_repository_limits l USING (repository_id)
          WHERE $3 OR a.repository_id IS NOT NULL),'[]'::jsonb) AS repositories
        FROM occ.installation`,
          [id, installation, includeUnassigned],
        )
      ).rows as Row[];
      if (!row) {
        return invalid();
      }
      return immutableCopy({
        version: text(row, "version"),
        repositories: row.repositories as GitHubRepositoryLimit[],
      });
    },
    lockGitHubPolicy: async () =>
      text(
        (await client.query("SELECT github_policy_version FROM occ.installation FOR UPDATE"))
          .rows[0] as Row,
        "github_policy_version",
      ),
    advanceGitHubPolicy: async () =>
      text(
        (
          await client.query(
            "UPDATE occ.installation SET github_policy_version=gen_random_uuid() RETURNING github_policy_version",
          )
        ).rows[0] as Row,
        "github_policy_version",
      ),
    githubAssignments: async (ids) =>
      (
        await client.query(
          `SELECT DISTINCT client_id AS "clientId",installation_id AS "installationId"
      FROM occ.github_repository_assignments WHERE repository_id=ANY($1::text[])`,
          [ids],
        )
      ).rows as { clientId: string; installationId: string }[],
    setGitHubInstallations: writeApprovals,
    setGitHubLimit: async ({ repositoryId, repository, access }) => {
      if (access === null) {
        await client.query("DELETE FROM occ.github_repository_limits WHERE repository_id=$1", [
          repositoryId,
        ]);
        return;
      }
      // Permanently narrow grants. Lifting a limit must never restore old access.
      if (access === "none") {
        await client.query("DELETE FROM occ.github_repository_assignments WHERE repository_id=$1", [
          repositoryId,
        ]);
      } else if (access === "read") {
        await client.query(
          "UPDATE occ.github_repository_assignments SET access='read',publish_pull_request=false WHERE repository_id=$1 AND access='write'",
          [repositoryId],
        );
      }
      await client.query(
        `INSERT INTO occ.github_repository_limits(repository_id,repository,access) VALUES ($1,$2,$3)
        ON CONFLICT (repository_id) DO UPDATE SET repository=excluded.repository,access=excluded.access`,
        [repositoryId, repository, access],
      );
    },
    setGitHubAssignments: async (id, installation, { repositoryId, repository, namespaces }) => {
      await client.query(
        "DELETE FROM occ.github_repository_assignments WHERE client_id=$1 AND installation_id=$2 AND repository_id=$3",
        [id, installation, repositoryId],
      );
      if (namespaces.length) {
        await client.query(
          `INSERT INTO occ.github_repository_assignments
          (client_id,installation_id,repository_id,repository,namespace_id,access,publish_pull_request)
          SELECT $1,$2,$3,$4,a->>'namespaceId',a->>'access',a ? 'apiLimits' FROM jsonb_array_elements($5::jsonb) a`,
          [id, installation, repositoryId, repository, JSON.stringify(namespaces)],
        );
      }
    },
    list: async () =>
      Object.freeze(
        (
          await client.query(`${registrations} WHERE cleanup_after IS NULL ORDER BY id`, [])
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
        await client.query(`${registrations} WHERE id = $1 AND cleanup_after IS NULL`, [
          registrationId,
        ])
      ).rows;
      return row === undefined ? undefined : registrationFromRow(row as Row);
    },
    lock,
    async lockForGitHubReview(id, edit) {
      // Withdrawal inserts work with a Namespace foreign key. Take the Namespace lock
      // before the Client, as draft saves and deployment do: repository-assignment and
      // installation-limit edits use FOR NO KEY UPDATE, while other review/discovery
      // paths use FOR SHARE. Both serialize with lockNamespace() (FOR NO KEY UPDATE)
      // without blocking concurrent foreign-key checks (FOR KEY SHARE). Only an
      // Installation limit change can withdraw grants through other Clients.
      const affected = `SELECT namespace_id FROM occ.github_repository_assignments
        WHERE client_id=$1 OR repository_id=ANY($2::text[])`;
      const repositories = edit && "repositoryIds" in edit ? edit.repositoryIds : [];
      const targets = edit && "namespaceIds" in edit ? edit.namespaceIds : [];
      const held = await client.query(
        `SELECT id FROM occ.namespaces WHERE id IN (${affected}) OR id=ANY($3::text[])
         ORDER BY id FOR ${edit ? "NO KEY UPDATE" : "SHARE"}`,
        [id, repositories, targets],
      );
      const registration = await lock(id);
      // A new assignment can commit during either wait. Refuse before signing.
      const added = await client.query(
        `SELECT 1 FROM (${affected}) a WHERE NOT (namespace_id=ANY($3::text[])) LIMIT 1`,
        [id, repositories, held.rows.map((r) => text(r as Row, "id"))],
      );
      if (added.rows.length) {
        throw new ResourceStateConflictError("GitHub assignments changed. Refresh and retry.");
      }
      return registration;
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
      return row === undefined ? undefined : lockedRegistration(row as Row);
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
          `${registrations} WHERE id=$1 AND cleanup_after<=now()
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
        await client.query(`${registrations} WHERE namespace_id=$1 ORDER BY id FOR UPDATE`, [
          namespaceId,
        ])
      ).rows as Row[];
      return rows.map((row) =>
        row.registration_state === "teardown" ? registrationFromRow(row) : invalid(),
      );
    },
    create: async (registration, cleanupAfter) => {
      await requireInitialized();
      const oauth = registration.kind === "oauth2" ? registration : undefined;
      const signing = registration.kind === "oauth2-signing" ? registration : undefined;
      const fixedUrls =
        registration.kind === "oauth2-signing" ||
        (registration.kind === "github-app" &&
          registration.installations &&
          !registration.fixedTokenUrls)
          ? []
          : registration.allowedTokenUrls;
      await client.query(
        `INSERT INTO occ.oauth_clients
         (id, kind, namespace_id, issuer, client_id, token_service_instance_id, created_at, display_name,
          token_endpoint_auth_method, app_id, cleanup_after, registration_state, registration_ref, allowed_token_urls,github_registration_id,github_origin,
          subject,key_id,connection_template_id,connection_template_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,$15,$16,$17,$18,$19,$20)`,
        [
          registration.id,
          registration.kind,
          registration.namespaceId ?? null,
          oauth?.issuer ?? signing?.issuer ?? null,
          oauth?.clientId ?? null,
          registration.tokenServiceInstanceId ?? null,
          registration.createdAt,
          registration.displayName,
          oauth?.tokenEndpointAuthMethod ?? null,
          registration.kind === "github-app" ? registration.appId : null,
          cleanupAfter ?? null,
          cleanupAfter === undefined ? "published" : "reserved",
          registration.registrationRef ?? null,
          fixedUrls,
          registration.kind === "github-app" ? (registration.registrationId ?? null) : null,
          registration.githubOrigin ?? null,
          signing?.subject ?? null,
          signing?.keyId ?? null,
          signing?.connectionTemplateId ?? null,
          signing?.connectionTemplateVersion ?? null,
        ],
      );
      if (registration.kind === "github-app" && registration.installations) {
        await writeApprovals(registration.id, registration.installations);
      }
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
