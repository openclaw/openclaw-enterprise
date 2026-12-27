import { immutableCopy } from "@openclaw-enterprise/utils";
import {
  CREDENTIAL_WITHDRAWAL_TARGET,
  credentialWithdrawalOperationId,
  credentialWithdrawalWorkKey,
} from "../controller-work.ts";
import { PersistedStateInvalidError, ScopeViolationError } from "../errors.ts";
import type {
  AgentOperation,
  PlatformOperation,
  PlatformOperationRepository,
} from "../ports/platform-operations.ts";
import { REPOSITORY_CLEANUP_KEY_SEPARATOR } from "../repository-withdrawal.ts";
import { decodeQueryRows, optionalText, text } from "./postgres-row-helpers.ts";
import {
  repositoryCleanupSql,
  type PostgresQueryClient,
  type PostgresWorkQueue,
} from "./postgres-work-queue.ts";

export interface PostgresOperationsDeps {
  readonly queue: PostgresWorkQueue;
  readonly requireInitialized: () => Promise<unknown>;
}

// Finished deployment work for a revision under its own reconcile key. Its actor must be
// nonempty and its timestamps finite and within the JavaScript Date range because the work
// decoder refuses both; every other column is bound by table constraints. A deployment inventory learns nothing from such a row, so it can skip it.
const SETTLED_REVISION_WORK_SQL = `(
  revision_id IS NOT NULL AND agent_id IS NOT NULL AND actor_id <> ''
  AND namespace_target IS NULL AND agent_target IS NULL
  AND idempotency_key = 'agent_revision:' || revision_id || ':reconcile'
  AND state NOT IN ('queued', 'claimed')
  AND isfinite(available_at) AND isfinite(created_at) AND isfinite(updated_at)
  AND (completed_at IS NULL OR isfinite(completed_at))
  AND (lease_expires_at IS NULL OR isfinite(lease_expires_at))
  AND greatest(available_at, created_at, updated_at, completed_at, lease_expires_at)
      < TIMESTAMPTZ '275760-01-01 00:00:00+00'
)`;

async function listLifecycleWorkRows(
  client: PostgresQueryClient,
  excludeSettledRevisions: boolean,
) {
  // CASE skips revision-specific regex compilation for ordinary lifecycle work.
  return decodeQueryRows(
    await client.query(
      `SELECT idempotency_key, namespace_id, agent_id, revision_id, actor_id,
              namespace_target, agent_target
       FROM occ.controller_work
       WHERE work_kind = 'lifecycle'
         AND CASE
           WHEN strpos(idempotency_key, '${REPOSITORY_CLEANUP_KEY_SEPARATOR}') = 0 THEN TRUE
           ELSE NOT ${repositoryCleanupSql("controller_work")}
         END
         ${excludeSettledRevisions ? `AND NOT ${SETTLED_REVISION_WORK_SQL}` : ""}
       ORDER BY created_at, idempotency_key`,
    ),
  );
}

function decodeOperationRows(
  found: ReturnType<typeof decodeQueryRows>,
): readonly Readonly<PlatformOperation>[] {
  return Object.freeze(
    found.map((row): Readonly<PlatformOperation> => {
      const namespaceId = text(row, "namespace_id");
      const revisionId = optionalText(row, "revision_id");
      const agentId = optionalText(row, "agent_id");
      const base = {
        action: "reconcile" as const,
        namespaceId,
        resourceId: revisionId ?? agentId ?? namespaceId,
        actorId: text(row, "actor_id"),
      };
      // The three shapes are distinguished by which owner columns are
      // populated: a revision names one, Agent teardown names only its
      // Agent, and Namespace work names neither and carries a target.
      if (agentId === undefined) {
        const target = text(row, "namespace_target");
        if (target !== "ready" && target !== "deleted") {
          throw new PersistedStateInvalidError("Persisted Namespace work has an invalid target.");
        }
        return immutableCopy({ ...base, kind: "namespace", target });
      }
      if (revisionId === undefined) {
        const target = text(row, "agent_target");
        if (target !== "stopped" && target !== "deleted" && target !== "sandbox_policy") {
          throw new PersistedStateInvalidError("Persisted Agent work has an invalid target.");
        }
        if (target === "deleted") {
          return immutableCopy({ ...base, kind: "agent", target });
        }
        const key = text(row, "idempotency_key");
        const prefix = `agent:${agentId}:reconcile:${target}:`;
        if (!key.startsWith(prefix) || key.length === prefix.length) {
          throw new PersistedStateInvalidError(
            "Persisted Agent work has an invalid operation identity.",
          );
        }
        return immutableCopy({
          ...base,
          kind: "agent",
          target,
          operationId: key.slice(prefix.length),
        });
      }
      const revisionTarget = optionalText(row, "agent_target");
      if (revisionTarget === undefined) {
        return immutableCopy({ ...base, kind: "agent_revision" });
      }
      const operationId = credentialWithdrawalOperationId(revisionId, text(row, "idempotency_key"));
      if (revisionTarget !== CREDENTIAL_WITHDRAWAL_TARGET || operationId === undefined) {
        throw new PersistedStateInvalidError("Persisted AgentRevision work has an invalid target.");
      }
      return immutableCopy({
        ...base,
        kind: "agent_revision",
        target: revisionTarget,
        operationId,
      });
    }),
  );
}

export function postgresOperations(
  client: PostgresQueryClient,
  deps: PostgresOperationsDeps,
): PlatformOperationRepository {
  const { queue, requireInitialized } = deps;

  return {
    append: async (operation, requestId) => {
      await requireInitialized();
      const namespaceId = operation.namespaceId;
      if (namespaceId === undefined) {
        throw new ScopeViolationError("Controller work requires an exact Namespace owner.");
      }

      let agentId: string | undefined;
      let revisionId: string | undefined;
      let namespaceTarget: "ready" | "deleted" | undefined;
      let agentTarget: AgentOperation["target"];
      if (operation.kind === "namespace") {
        if (namespaceId !== operation.resourceId) {
          throw new ScopeViolationError("Namespace work does not match its exact owner.");
        }
        namespaceTarget = operation.target;
      } else if (operation.kind === "agent_revision") {
        revisionId = operation.resourceId;
        const owner = decodeQueryRows(
          await client.query(
            "SELECT agent_id FROM occ.agent_revisions WHERE namespace_id = $1 AND id = $2",
            [namespaceId, revisionId],
          ),
        )[0];
        if (owner === undefined) {
          throw new ScopeViolationError("AgentRevision work does not match its exact owner.");
        }
        agentId = text(owner, "agent_id");
        agentTarget = operation.target;
      } else if (operation.kind === "agent") {
        // Validate the Agent-wide target before resolving its exact owner.
        if (namespaceId === operation.resourceId) {
          throw new ScopeViolationError("Agent work must name its exact Agent.");
        }
        const owner = decodeQueryRows(
          await client.query("SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2", [
            namespaceId,
            operation.resourceId,
          ]),
        )[0];
        if (owner === undefined) {
          throw new ScopeViolationError("Agent work does not match its exact owner.");
        }
        agentId = text(owner, "id");
        agentTarget = operation.target;
      } else {
        throw new ScopeViolationError("Unsupported controller work resource kind.");
      }

      await queue.enqueue(
        {
          idempotencyKey:
            operation.kind === "agent"
              ? operation.target !== "deleted"
                ? `agent:${operation.resourceId}:${operation.action}:${operation.target}:${operation.operationId}`
                : `agent:${operation.resourceId}:${operation.action}:${operation.target}`
              : operation.kind === "agent_revision" &&
                  operation.target === CREDENTIAL_WITHDRAWAL_TARGET
                ? credentialWithdrawalWorkKey(operation.resourceId, operation.operationId)
                : `${operation.kind}:${operation.resourceId}:${operation.action}${
                    namespaceTarget === undefined ? "" : `:${namespaceTarget}`
                  }`,
          namespaceId,
          ...(agentId === undefined ? {} : { agentId }),
          ...(revisionId === undefined ? {} : { revisionId }),
          ...(namespaceTarget === undefined ? {} : { namespaceTarget }),
          ...(agentTarget === undefined ? {} : { agentTarget }),
          actorId: operation.actorId,
        },
        requestId,
      );
    },
    list: async () => {
      await requireInitialized();
      return decodeOperationRows(await listLifecycleWorkRows(client, false));
    },
    listUnsettledOperations: async () => {
      await requireInitialized();
      return decodeOperationRows(await listLifecycleWorkRows(client, true));
    },
    enqueueGatewayVersionCheck: async (input, requestId) => {
      await requireInitialized();
      return queue.enqueue({ ...input, kind: "gateway_version" }, requestId);
    },
    retryFailedAgentDeletion: async (namespaceId, agentId, initiatingActorId, actorId) => {
      await requireInitialized();
      // Work actor identity is frozen for the application role; this
      // definer function is the one path that may hand terminal teardown
      // to another caller after OCC has verified the takeover.
      const retried = await client.query(
        "SELECT occ.retry_failed_agent_deletion($1::text, $2::text, $3::text, $4::text) AS retried",
        [namespaceId, agentId, initiatingActorId, actorId],
      );
      return (retried.rows[0] as { retried?: unknown } | undefined)?.retried === true;
    },
    retryFailedNamespaceDeletion: async (namespaceId, initiatingActorId, actorId) => {
      await requireInitialized();
      // created_at is immutable, so a retry keeps the original convergence
      // deadline: the retried pass succeeds only once teardown has finished.
      // Work actor identity is frozen for the application role; this
      // definer function is the one path that may hand terminal teardown
      // to another caller after OCC has verified the takeover.
      const retried = await client.query(
        "SELECT occ.retry_failed_namespace_deletion($1::text, $2::text, $3::text) AS retried",
        [namespaceId, initiatingActorId, actorId],
      );
      return (retried.rows[0] as { retried?: unknown } | undefined)?.retried === true;
    },
    findWork: async (idempotencyKey) => {
      await requireInitialized();
      return queue.findWork(idempotencyKey);
    },
    findWorkByKeys: async (idempotencyKeys) => {
      await requireInitialized();
      return queue.findWorkByKeys(idempotencyKeys);
    },
    findWorkAttempt: async (idempotencyKey) => {
      await requireInitialized();
      return queue.findWorkAttempt(idempotencyKey);
    },
    hasRepositoryExecutionRedeployRequired: async (owner) => {
      await requireInitialized();
      return queue.hasRepositoryExecutionRedeployRequired(owner);
    },
    hasOutstandingCredentialWithdrawalWork: async (namespaceId, revisionId) => {
      await requireInitialized();
      const found = await client.query(
        `SELECT 1 FROM occ.controller_work
         WHERE namespace_id = $1 AND revision_id = $2 AND agent_target = $3
           AND state IN ('queued', 'claimed')
         LIMIT 1`,
        [namespaceId, revisionId, CREDENTIAL_WITHDRAWAL_TARGET],
      );
      return found.rowCount === 1;
    },
    expediteCredentialWithdrawalWork: async (namespaceId, revisionId) => {
      await requireInitialized();
      const expedited = await client.query(
        `UPDATE occ.controller_work
         SET available_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE namespace_id = $1 AND revision_id = $2 AND agent_target = $3
           AND state = 'queued' AND available_at > clock_timestamp()`,
        [namespaceId, revisionId, CREDENTIAL_WITHDRAWAL_TARGET],
      );
      return (expedited.rowCount ?? 0) > 0;
    },
  };
}
