import { randomUUID } from "node:crypto";
import type { PlatformDriver, PlatformUninstall } from "@openclaw-enterprise/contracts";
import {
  namespaceCleanupPlan,
  platformUninstallWorkKey,
  type PlatformUnitOfWork,
  type PostgresPlatformState,
  type PostgresWorkQueueOptions,
} from "@openclaw-enterprise/occ";

async function saveProgress(unit: PlatformUnitOfWork, progress: PlatformUninstall): Promise<void> {
  const installation = await unit.installations.getInstallation();
  if (!installation) {
    throw new Error("Platform uninstall requires an Installation.");
  }
  await unit.installations.savePlatformUninstall(progress);
  await unit.audit.append({
    id: `aud_${randomUUID()}`,
    installationId: installation.id,
    occurredAt: progress.updatedAt,
    kind: "mutation",
    source: "occ",
    actorId: progress.requestedBy,
    action: "openclaw.platform_drivers.uninstall.progress",
    resource: { kind: "installation", id: installation.id },
    outcome: progress.failure ? "failure" : "success",
    details: {
      driverId: progress.driverId,
      state: progress.state,
      attempt: progress.attempt,
      remainingRevisions: progress.remainingRevisions,
      remainingNamespaces: progress.remainingNamespaces,
      ...(progress.failure ? { reasonCode: progress.failure } : {}),
    },
  });
}

/** Schedule ordinary revision withdrawal; only then release this Driver's Namespace effects. */
export async function reconcilePlatformUninstalls(
  state: PostgresPlatformState,
  drivers: readonly PlatformDriver[],
  signal: AbortSignal,
  queueOptions: PostgresWorkQueueOptions = {},
): Promise<void> {
  const pending = await state.read((view) => view.installations.listPlatformUninstalls());
  for (const initial of pending.filter((entry) => entry.state === "uninstalling")) {
    signal.throwIfAborted();
    // Queue insertion takes resource foreign-key locks. Do this before the Driver
    // barrier lock: admission holds Namespace/Agent locks before sharing that barrier.
    for (const scope of initial.remainingRevisions) {
      await state.transactWithQueue(
        async (unit, queue) => {
          const revision = await unit.revisions.findRevision(
            scope.namespaceId,
            scope.agentId,
            scope.revisionId,
          );
          if (!revision) {
            return;
          }
          await queue.markPlatformWithdrawn(revision);
          await queue.enqueue({
            idempotencyKey: platformUninstallWorkKey(
              initial.driverId,
              revision.id,
              initial.attempt,
            ),
            namespaceId: scope.namespaceId,
            agentId: scope.agentId,
            revisionId: revision.id,
            actorId: initial.requestedBy,
          });
        },
        { ...queueOptions, readCommitted: true },
      );
    }
    // The transaction lock serializes multiple workers and Namespace setup. A lost
    // connection releases it; the idempotent hook can run again after restart.
    await state.transactWithQueue(
      async (unit, queue) => {
        await unit.installations.holdPlatformDriver(initial.driverId, "exclusive");
        const record = await unit.installations.findPlatformUninstall(initial.driverId);
        if (record?.state !== "uninstalling") {
          return;
        }
        const { failure: _previousFailure, ...previous } = record;
        let progress: PlatformUninstall = { ...previous, updatedAt: new Date().toISOString() };
        const driver = drivers.find(
          (item) => item.id === record.driverId && item.implementation === record.implementation,
        );
        if (!driver) {
          await saveProgress(unit, {
            ...progress,
            state: "failed",
            failure: "PLATFORM_DRIVER_CONFIGURATION_MISSING",
          });
          return;
        }
        const remaining = [];
        let failure: string | undefined;
        for (const scope of record.remainingRevisions) {
          const revision = await unit.revisions.findRevision(
            scope.namespaceId,
            scope.agentId,
            scope.revisionId,
          );
          if (!revision) {
            // Agent deletion already released its revision effects and removed the row.
            continue;
          }
          const key = platformUninstallWorkKey(record.driverId, revision.id, record.attempt);
          const work = await queue.findWork(key);
          if (
            work?.state === "failed_permanent" &&
            work.reasonCode === "PLATFORM_AUTHORITY_WITHDRAWN"
          ) {
            continue;
          }
          remaining.push(scope);
          if (work?.state === "failed_permanent") {
            failure = "PLATFORM_REVISION_CLEANUP_FAILED";
            progress = { ...progress, state: "failed" };
            continue;
          }
          if (await queue.findWorkAttempt(key, ["PLATFORM_CLEANUP_PENDING"])) {
            failure = "PLATFORM_REVISION_CLEANUP_PENDING";
          }
        }
        progress = { ...progress, remainingRevisions: remaining, ...(failure ? { failure } : {}) };
        if (!remaining.length && progress.state === "uninstalling") {
          const namespaceId = record.remainingNamespaces[0];
          if (namespaceId) {
            // Normal Namespace deletion can finish while revision cleanup retries.
            // Its tombstone still supplies the scope for external Driver dependencies.
            const namespaceRecord = await unit.namespaces.findNamespaceRecord(namespaceId, {
              includeDeleted: true,
            });
            const namespace = namespaceRecord
              ? namespaceCleanupPlan(namespaceRecord).namespace
              : undefined;
            if (!namespace) {
              await saveProgress(unit, {
                ...progress,
                state: "failed",
                failure: "PLATFORM_NAMESPACE_SCOPE_MISSING",
              });
              return;
            }
            try {
              if (namespace) {
                const result = await driver.uninstallNamespace({
                  namespace,
                  signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
                });
                if (
                  result.namespaceId !== namespaceId ||
                  result.namespaceDeleted !== true ||
                  result.failure
                ) {
                  progress = {
                    ...progress,
                    state: "failed",
                    failure: "PLATFORM_NAMESPACE_CLEANUP_FAILED",
                  };
                }
              }
              if (progress.state !== "failed") {
                progress = {
                  ...progress,
                  remainingNamespaces: record.remainingNamespaces.slice(1),
                };
              }
            } catch {
              signal.throwIfAborted();
              progress = {
                ...progress,
                state: "failed",
                failure: "PLATFORM_NAMESPACE_CLEANUP_FAILED",
              };
            }
          }
          if (!progress.remainingNamespaces.length && progress.state === "uninstalling") {
            progress = { ...progress, state: "uninstalled" };
          }
        }
        if (
          progress.state !== record.state ||
          progress.failure !== record.failure ||
          progress.remainingRevisions.length !== record.remainingRevisions.length ||
          progress.remainingNamespaces.length !== record.remainingNamespaces.length
        ) {
          await saveProgress(unit, progress);
        }
      },
      { ...queueOptions, readCommitted: true },
    );
  }
}
