import { randomUUID } from "node:crypto";
import type {
  PlatformDriver,
  PlatformScope,
  PlatformUninstall,
} from "@openclaw-enterprise/contracts";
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

// Keep the number of revision transactions independent of the size of the history.
const REVISION_BATCH = 8;

/** Schedule ordinary revision withdrawal; only then release this Driver's Namespace effects. */
export async function reconcilePlatformUninstalls(
  state: PostgresPlatformState,
  drivers: readonly PlatformDriver[],
  signal: AbortSignal,
  queueOptions: PostgresWorkQueueOptions = {},
  onError: (error: unknown) => void = () => {},
): Promise<void> {
  const pending = await state.read((view) => view.installations.listPlatformUninstalls());
  for (const initial of pending.filter((entry) => entry.state === "uninstalling")) {
    signal.throwIfAborted();
    const batch = initial.remainingRevisions.slice(0, REVISION_BATCH);
    const results = new Map<string, "done" | "waiting" | "pending" | "failed">();
    for (const scope of batch) {
      signal.throwIfAborted();
      const key = platformUninstallWorkKey(initial.driverId, scope.revisionId, initial.attempt);
      try {
        const result = await state.transactWithQueue(
          async (unit, queue) => {
            const work = await queue.findWork(key);
            if (
              work?.state === "failed_permanent" &&
              work.reasonCode === "PLATFORM_AUTHORITY_WITHDRAWN"
            ) {
              return "done" as const;
            }
            const revision = await unit.revisions.findRevision(
              scope.namespaceId,
              scope.agentId,
              scope.revisionId,
            );
            if (!revision) {
              // Agent deletion already released its revision effects.
              return "done" as const;
            }
            if (work) {
              if (work.state === "failed_permanent") {
                return "failed" as const;
              }
              return (await queue.findWorkAttempt(key, ["PLATFORM_CLEANUP_PENDING"]))
                ? ("pending" as const)
                : ("waiting" as const);
            }
            // Acquire resource locks before the Driver barrier, as admission does.
            // An old sweep must not insert work after a retry has advanced the attempt.
            await unit.namespaces.lockNamespace(scope.namespaceId, { includeDeleted: true });
            await unit.agents.lockAgent(scope.namespaceId, scope.agentId);
            await unit.installations.holdPlatformDriver(initial.driverId, "shared");
            const current = await unit.installations.findPlatformUninstall(initial.driverId);
            if (current?.state !== "uninstalling" || current.attempt !== initial.attempt) {
              return "waiting" as const;
            }
            if (await queue.findWork(key)) {
              return "waiting" as const;
            }
            await queue.markPlatformWithdrawn(revision);
            await queue.enqueue({
              idempotencyKey: key,
              namespaceId: scope.namespaceId,
              agentId: scope.agentId,
              revisionId: revision.id,
              actorId: initial.requestedBy,
            });
            return "waiting" as const;
          },
          { ...queueOptions, readCommitted: true },
        );
        results.set(scope.revisionId, result);
      } catch (error) {
        signal.throwIfAborted();
        // Roll back only this row. The rest of the batch and unrelated queue
        // claims must still progress when one revision cannot be scheduled.
        onError(error);
        results.set(scope.revisionId, "pending");
      }
    }
    try {
      // The transaction lock serializes multiple workers and Namespace setup. A lost
      // connection releases it; the idempotent hook can run again after restart.
      await state.transactWithQueue(
        async (unit) => {
          await unit.installations.holdPlatformDriver(initial.driverId, "exclusive");
          const record = await unit.installations.findPlatformUninstall(initial.driverId);
          if (record?.state !== "uninstalling" || record.attempt !== initial.attempt) {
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
          // Merge only scopes still present under the barrier. Other workers may
          // have settled this batch or advanced the cursor while it was running.
          const untouched: PlatformScope[] = [];
          const retry: PlatformScope[] = [];
          let failure: string | undefined;
          for (const scope of record.remainingRevisions) {
            const result = results.get(scope.revisionId);
            if (!result) {
              untouched.push(scope);
            } else if (result !== "done") {
              retry.push(scope);
              if (result === "failed") {
                failure = "PLATFORM_REVISION_CLEANUP_FAILED";
                progress = { ...progress, state: "failed" };
              } else if (result === "pending" && !failure) {
                failure = "PLATFORM_REVISION_CLEANUP_PENDING";
              }
            }
          }
          // Keep a pending failure visible until all remaining scopes were
          // checked, or the outstanding cleanup has finished.
          if (
            untouched.length &&
            !failure &&
            record.failure === "PLATFORM_REVISION_CLEANUP_PENDING"
          ) {
            failure = record.failure;
          }
          const remaining = [...untouched, ...retry];
          progress = {
            ...progress,
            remainingRevisions: remaining,
            ...(failure ? { failure } : {}),
          };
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
          } else if (remaining[0]?.revisionId !== record.remainingRevisions[0]?.revisionId) {
            // Persist rotation across restarts. Moving the cursor alone is not
            // lifecycle progress and must not duplicate large audit snapshots.
            await unit.installations.savePlatformUninstall({
              ...progress,
              updatedAt: record.updatedAt,
            });
          }
        },
        { ...queueOptions, readCommitted: true },
      );
    } catch (error) {
      signal.throwIfAborted();
      onError(error);
    }
  }
}
