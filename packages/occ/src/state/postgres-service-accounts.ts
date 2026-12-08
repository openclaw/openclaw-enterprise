import type { ServiceAccount } from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { ScopeViolationError } from "../errors.ts";
import type { NamespaceRepository } from "../ports/namespaces.ts";
import type { ServiceAccountRepository } from "../ports/service-accounts.ts";
import {
  decodeQueryRows,
  deleteResourceAccessBindings,
  optionalText,
  text,
  type PostgresRow,
} from "./postgres-row-helpers.ts";
import type { PostgresQueryClient } from "./postgres-work-queue.ts";

function serviceAccountFromRow(row: PostgresRow): Readonly<ServiceAccount> {
  const credentialSourceId = optionalText(row, "credential_source_id");
  return immutableCopy({
    id: text(row, "id"),
    namespaceId: text(row, "namespace_id"),
    name: text(row, "name"),
    ...(credentialSourceId === undefined ? {} : { credentialSourceId }),
  });
}

export interface PostgresServiceAccountsDeps {
  readonly requireInitialized: () => Promise<unknown>;
  readonly lockNamespace: NamespaceRepository["lockNamespace"];
}

export function postgresServiceAccounts(
  client: PostgresQueryClient,
  deps: PostgresServiceAccountsDeps,
): ServiceAccountRepository {
  const { requireInitialized, lockNamespace } = deps;

  const findServiceAccount = async (
    namespaceId: string,
    serviceAccountId: string,
    lock = false,
  ): Promise<Readonly<ServiceAccount> | undefined> => {
    const found = decodeQueryRows(
      await client.query(
        `SELECT s.id, s.namespace_id, s.name, s.credential_source_id
           FROM occ.service_accounts AS s
           JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
           WHERE s.namespace_id = $1 AND s.id = $2${lock ? " FOR UPDATE OF s" : ""}`,
        [namespaceId, serviceAccountId],
      ),
    )[0];
    return found === undefined ? undefined : serviceAccountFromRow(found);
  };

  const serviceAccounts: ServiceAccountRepository = {
    findServiceAccount,
    findServiceAccountByCredentialSource: async (namespaceId, sourceId) => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT s.id, s.namespace_id, s.name, s.credential_source_id
             FROM occ.service_accounts AS s
             JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
            WHERE s.namespace_id = $1 AND s.credential_source_id = $2`,
          [namespaceId, sourceId],
        ),
      )[0];
      return found === undefined ? undefined : serviceAccountFromRow(found);
    },
    listServiceAccounts: async (namespaceId) =>
      Object.freeze(
        decodeQueryRows(
          await client.query(
            `SELECT s.id, s.namespace_id, s.name, s.credential_source_id
               FROM occ.service_accounts AS s
               JOIN occ.namespaces AS n ON n.id = s.namespace_id AND n.deleted_at IS NULL
               WHERE s.namespace_id = $1
               ORDER BY s.name, s.id`,
            [namespaceId],
          ),
        ).map(serviceAccountFromRow),
      ),
    findServiceAccountBackendBinding: async (namespaceId, serviceAccountId) => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT b.backend_id, b.driver_id, b.workspace_id,
                    b.external_credential_id IS NOT NULL AS credential_issued
             FROM occ.service_account_driver_bindings AS b
             JOIN occ.namespaces AS n ON n.id = b.namespace_id AND n.deleted_at IS NULL
             WHERE b.namespace_id = $1 AND b.service_account_id = $2`,
          [namespaceId, serviceAccountId],
        ),
      )[0];
      return found === undefined
        ? undefined
        : immutableCopy({
            backendId: text(found, "backend_id"),
            driverId: text(found, "driver_id"),
            workspaceId: text(found, "workspace_id"),
            credentialIssued: found.credential_issued === true,
          });
    },
    lockServiceAccount: async (namespaceId, serviceAccountId) =>
      findServiceAccount(namespaceId, serviceAccountId, true),
    createServiceAccount: async (account) => {
      await requireInitialized();
      const namespace = await lockNamespace(account.namespaceId);
      if (
        namespace === undefined ||
        (namespace.status !== "provisioning" && namespace.status !== "ready")
      ) {
        throw new ScopeViolationError("The ServiceAccount belongs to an unavailable Namespace.");
      }
      await client.query(
        `INSERT INTO occ.service_accounts
         (id, namespace_id, name, credential_source_id)
         VALUES ($1, $2, $3, $4)`,
        [account.id, account.namespaceId, account.name, account.credentialSourceId ?? null],
      );
      return immutableCopy(account);
    },
    setCredentialSource: async (namespaceId, serviceAccountId, credentialSourceId) => {
      const updated = decodeQueryRows(
        await client.query(
          `UPDATE occ.service_accounts AS s
             SET credential_source_id = $3
             FROM occ.namespaces AS n
             WHERE s.namespace_id = $1 AND s.id = $2
               AND n.id = s.namespace_id AND n.deleted_at IS NULL
             RETURNING s.id, s.namespace_id, s.name, s.credential_source_id`,
          [namespaceId, serviceAccountId, credentialSourceId],
        ),
      )[0];
      return updated === undefined ? undefined : serviceAccountFromRow(updated);
    },
    hasReferences: async (namespaceId, serviceAccountId) => {
      if ((await findServiceAccount(namespaceId, serviceAccountId)) === undefined) {
        return false;
      }
      // One statement observes both sides of the worker's pending-to-active handoff.
      const found = decodeQueryRows(
        await client.query(
          `SELECT EXISTS (
               SELECT 1 FROM occ.agents
               WHERE namespace_id = $1 AND harness_auth_service_account_id = $2
             ) OR EXISTS (
               SELECT 1 FROM occ.agents AS a
               JOIN occ.agent_revisions AS r
                 ON r.namespace_id = a.namespace_id
                AND r.agent_id = a.id
                AND r.id = a.active_revision_id
               WHERE a.namespace_id = $1
                 AND r.admitted_spec #>> '{harness_auth,source,kind}' = 'service_account'
                 AND r.admitted_spec #>> '{harness_auth,source,id}' = $2
             ) OR EXISTS (
               SELECT 1 FROM occ.controller_work AS w
               JOIN occ.agent_revisions AS r
                 ON r.namespace_id = w.namespace_id
                AND r.agent_id = w.agent_id
                AND r.id = w.revision_id
               WHERE w.namespace_id = $1
                 AND w.state IN ('queued', 'claimed')
                 AND r.admitted_spec #>> '{harness_auth,source,kind}' = 'service_account'
                 AND r.admitted_spec #>> '{harness_auth,source,id}' = $2
             ) OR EXISTS (
               -- A queued or running guided provisioning plan creates its Agent from this
               -- account later. A failed plan does not block: nothing removes it, and
               -- reading or retrying it then names the deleted ServiceAccount.
               SELECT 1 FROM occ.agent_provisioning_work AS p
               WHERE p.namespace_id = $1 AND p.status IN ('queued', 'running')
                 AND p.plan #>> '{harnessAuth,source,kind}' = 'service_account'
                 AND p.plan #>> '{harnessAuth,source,id}' = $2
             ) AS present`,
          [namespaceId, serviceAccountId],
        ),
      )[0];
      return found?.present === true;
    },
    deleteServiceAccount: async (namespaceId, serviceAccountId) => {
      if (await serviceAccounts.hasReferences(namespaceId, serviceAccountId)) {
        throw new ScopeViolationError("The ServiceAccount is referenced by active platform state.");
      }
      const deleted = await client.query(
        `DELETE FROM occ.service_accounts AS s USING occ.namespaces AS n
         WHERE s.namespace_id = $1 AND s.id = $2
           AND n.id = s.namespace_id AND n.deleted_at IS NULL`,
        [namespaceId, serviceAccountId],
      );
      if (deleted.rowCount !== 1) {
        return false;
      }
      await deleteResourceAccessBindings(client, "service_account", serviceAccountId);
      return true;
    },
    findIssuedCredentialBinding: async (namespaceId, serviceAccountId) => {
      const found = decodeQueryRows(
        await client.query(
          `SELECT b.backend_id, b.workspace_id, b.external_account_id, b.external_credential_id
             FROM occ.service_account_driver_bindings AS b
             JOIN occ.namespaces AS n ON n.id = b.namespace_id AND n.deleted_at IS NULL
             WHERE b.namespace_id = $1 AND b.service_account_id = $2
               AND b.external_credential_id IS NOT NULL`,
          [namespaceId, serviceAccountId],
        ),
      )[0];
      return found === undefined
        ? undefined
        : immutableCopy({
            backendId: text(found, "backend_id"),
            workspaceId: text(found, "workspace_id"),
            externalAccountId: text(found, "external_account_id"),
            credentialId: text(found, "external_credential_id"),
          });
    },
  };

  return serviceAccounts;
}
