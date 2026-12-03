import { unlink, writeFile } from "node:fs/promises";
import {
  appendReceiptAuthorization,
  createPostgresPool,
  PostgresMetricsSnapshot,
  PostgresPlatformState,
  type InstalledDriver,
} from "@openclaw-enterprise/occ";
import type { ComputeDriver } from "@openclaw-enterprise/contracts";
import { startRepositoryReceiptServer } from "./backends/repository-credentials/receipt-server.ts";
import {
  PreparedGitHubAppKeyError,
  startPreparedGitHubGitOwner,
} from "./backends/repository-credentials/prepared-git-owner.ts";
import { bindRepositoryGitTransport } from "./composition/repository-credentials/transport.ts";
import { repositoryGitAuthority } from "./composition/repository-credentials/custody-selection.ts";
import { closeResources } from "./composition/close-resources.ts";
import {
  loadInstallationConfiguration,
  loadOperationalLoggingConfiguration,
  loadStartupConfigurationSnapshot,
  readPublicCaBundle,
  type StartupConfigurationSnapshot,
} from "./composition/installation-config.ts";
import { PresetFileError } from "./composition/installation-presets.ts";
import {
  createOccLogger,
  createWorkerLogEmitter,
  emitOccLogEvent,
  type OccLogger,
} from "./logging.ts";
import { createControllerWorker, workerDatabasePoolOptions } from "./worker.ts";
import {
  createWorkerHealthTracker,
  startWorkerHealthListener,
  workerHealthConfiguration,
  type RunningWorkerHealthListener,
  type WorkerHealthTracker,
} from "./worker/health-listener.ts";
import { closeWorkerComposition } from "./worker/shutdown.ts";
import { workerEnvironmentSettings } from "./worker/timer-settings.ts";
import { createOccMetrics } from "./metrics/index.ts";
import {
  startupDependencyFailure,
  startupConfigurationFailure,
  startupListenerFailure,
  installationSettingFailureCode,
} from "./startup-failure.ts";
import { metricsConfiguration, startMetricsListener } from "./metrics/listener.ts";
import {
  controlPlaneAuditDatabaseOptions,
  controlPlaneAuditEnabled,
} from "./composition/control-plane-audit.ts";

type WorkerEnvironment = Readonly<NodeJS.ProcessEnv>;

function configuration(environment: WorkerEnvironment): ReturnType<
  typeof workerEnvironmentSettings
> & {
  mode: "development" | "production";
  databaseUrl: string;
  controlPlaneAuditEnabled: boolean;
} {
  const mode = environment.NODE_ENV;
  if (mode !== "development" && mode !== "production") {
    throw new Error("The controller worker requires development or production mode.");
  }

  const databaseUrl = environment.OCC_DATABASE_URL ?? "";
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("A valid PostgreSQL connection URL must be explicitly configured.");
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error("A valid PostgreSQL connection URL must be explicitly configured.");
  }

  return {
    mode,
    databaseUrl,
    controlPlaneAuditEnabled: controlPlaneAuditEnabled(
      mode,
      environment.OCC_CONTROL_PLANE_AUDIT_ENABLED,
    ),
    ...workerEnvironmentSettings(environment),
  };
}

// workerStartupFailureCode maps this message to the setting's code; the path is never logged.
function markerRefusal(name: string, cause?: unknown) {
  return new Error(`${name} must identify an absolute writable path.`, { cause });
}

function missingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function workerStartupFailureCode(error: unknown): string {
  if (error instanceof PresetFileError) {
    return "PRESET_FILE_INVALID";
  }
  const message = error instanceof Error ? error.message : "";
  // Name the health marker setting an unusable path came from (finding 2327).
  if (/^OCC_WORKER_READINESS_PATH /.test(message)) {
    return "WORKER_READINESS_PATH_INVALID";
  }
  if (/^OCC_WORKER_LIVENESS_PATH /.test(message)) {
    return "WORKER_LIVENESS_PATH_INVALID";
  }
  if (/OCC_WORKER_HEALTH_|worker health listener/i.test(message)) {
    return "WORKER_HEALTH_CONFIGURATION_INVALID";
  }
  if (/stored Installation name breaks the Name rule/.test(message)) {
    return "INSTALLATION_NAME_INVALID";
  }
  if (/PostgreSQL connection URL/.test(message)) {
    return "DATABASE_CONFIGURATION_INVALID";
  }
  const settingCode = installationSettingFailureCode(message);
  if (settingCode !== undefined) {
    return settingCode;
  }
  if (/platform persistence repository|ECONNREFUSED|ECONNRESET|connect /i.test(message)) {
    return "PERSISTENCE_UNAVAILABLE";
  }
  return "WORKER_STARTUP_FAILED";
}

export async function startWorker(environment: WorkerEnvironment): Promise<void> {
  let worker: ReturnType<typeof createControllerWorker> | undefined;
  let pool: Awaited<ReturnType<typeof createPostgresPool>> | undefined;
  let cleanupReadinessPath: string | undefined;
  let startupConfiguration: StartupConfigurationSnapshot | undefined;
  let metricsPool: Awaited<ReturnType<typeof createPostgresPool>> | undefined;
  let metricsListener: Awaited<ReturnType<typeof startMetricsListener>> | undefined;
  let metricsClosing: Promise<void> | undefined;
  let healthTracker: WorkerHealthTracker | undefined;
  let healthListener: RunningWorkerHealthListener | undefined;
  let receiptServer: Awaited<ReturnType<typeof startRepositoryReceiptServer>> | undefined;
  let repositoryGitTransport: Awaited<ReturnType<typeof bindRepositoryGitTransport>>;
  let preparedRepositoryGit: Awaited<ReturnType<typeof startPreparedGitHubGitOwner>> | undefined;
  let sandboxOwner: InstalledDriver | undefined;
  async function closeMetrics() {
    metricsClosing ??= (async () => {
      try {
        await metricsListener?.close();
      } finally {
        await metricsPool?.end();
      }
    })();
    return metricsClosing;
  }
  try {
    const { databaseUrl, mode, databaseTimeoutMs, ...options } = configuration(environment);
    const metricsSettings = metricsConfiguration(environment, mode);
    const healthSettings = workerHealthConfiguration(environment, mode, metricsSettings?.port);
    startupConfiguration = await loadStartupConfigurationSnapshot({ mode, environment });
    const logger = createOccLogger({
      component: "occ-worker",
      level: startupConfiguration.logging.level,
    });
    const readinessPath = environment.OCC_WORKER_READINESS_PATH;
    cleanupReadinessPath = readinessPath;
    const livenessPath = environment.OCC_WORKER_LIVENESS_PATH;
    for (const [name, marker] of [
      ["OCC_WORKER_READINESS_PATH", readinessPath],
      ["OCC_WORKER_LIVENESS_PATH", livenessPath],
    ] as const) {
      if (marker === undefined) {
        continue;
      }
      if (!marker.startsWith("/")) {
        throw markerRefusal(name);
      }
      try {
        await unlink(marker);
      } catch (error) {
        if (!missingFile(error)) {
          throw markerRefusal(name, error);
        }
      }
    }
    // Startup (Installation and IAM load, Compute preflight) counts against the liveness
    // bound, and an unwritable path fails here rather than as a restart loop later.
    if (livenessPath !== undefined) {
      try {
        await writeFile(livenessPath, `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 });
      } catch (cause) {
        throw markerRefusal("OCC_WORKER_LIVENESS_PATH", cause);
      }
    }
    // The readiness marker appears only once queue health is observed, so its directory is probed
    // through a sibling file. An unwritable path left the worker running but never Ready
    // (finding 2311).
    if (readinessPath !== undefined) {
      const probe = `${readinessPath}.${process.pid}.probe`;
      try {
        await unlink(probe).catch((error) => {
          if (!missingFile(error)) {
            throw error;
          }
        });
        await writeFile(probe, "", { flag: "wx", mode: 0o600 });
        await unlink(probe);
      } catch (cause) {
        throw markerRefusal("OCC_WORKER_READINESS_PATH", cause);
      }
    }
    const databasePoolOptions = workerDatabasePoolOptions(databaseTimeoutMs);
    pool = await createPostgresPool(databaseUrl, {
      ...databasePoolOptions,
      ...(options.controlPlaneAuditEnabled
        ? {
            connectionTimeoutMillis: Math.min(
              databasePoolOptions.connectionTimeoutMillis,
              controlPlaneAuditDatabaseOptions.connectionTimeoutMillis,
            ),
            query_timeout: Math.min(
              databasePoolOptions.query_timeout,
              controlPlaneAuditDatabaseOptions.query_timeout,
            ),
          }
        : {}),
    });
    const workerState = new PostgresPlatformState(pool);
    const drivers = await loadInstallationConfiguration({
      mode,
      environment,
      startupConfiguration,
      ...(options.controlPlaneAuditEnabled &&
        environment.OCC_CHART_OPENSHELL_AUDIT === "true" && {
          sandboxRuntimeAudit: {
            bind: async (revision, id) => {
              if (!(await workerState.bindSandboxRuntimeAudit(revision, id))) {
                // OCC accepts and drops this Sandbox's network decisions: no Gateway grant
                // (for example an execution-cluster revision).
                emitOccLogEvent(logger, {
                  event: "worker.openshell-audit-unbound-warning",
                  namespaceId: revision.namespaceId,
                  agentId: revision.agentId,
                  revisionId: revision.id,
                  sandboxId: id,
                  reason: "no_gateway_grant",
                });
              }
            },
            unbind: (revision) => workerState.unbindSandboxRuntimeAudit(revision),
          },
        }),
      gatewayRuntimeAudit: {
        register: (grant, replay) => workerState.registerGatewayRuntimeGrant(grant, replay),
        remove: (grant) => workerState.removeGatewayRuntimeGrant(grant),
        exists: (grant) => workerState.hasGatewayRuntimeGrant(grant),
      },
    });
    sandboxOwner = drivers?.protectedDriver ?? drivers?.credentialDeliveryRegistration;
    let computeDriver: ComputeDriver | undefined;
    if (drivers === undefined && mode === "development") {
      const { createDevelopmentDockerComputeDriver } =
        await import("./composition/development-postgres.ts");
      computeDriver = createDevelopmentDockerComputeDriver();
      if (typeof computeDriver.preflight === "function") {
        await computeDriver.preflight();
      }
    }
    const repositoryOwner = drivers?.repositoryOwner;
    if (repositoryOwner?.controlSocket !== undefined) {
      receiptServer = await startRepositoryReceiptServer({
        ...repositoryOwner,
        controlSocket: repositoryOwner.controlSocket,
        state: workerState,
      });
    }
    if (repositoryOwner && drivers?.preparedRepositoryGit) {
      const { repositoryRegistry } = drivers;
      if (repositoryRegistry === undefined) {
        throw new Error(
          "Prepared repository Git requires the selected GitHub repository registry.",
        );
      }
      const { issuerCaPath, ...owner } = drivers.preparedRepositoryGit;
      preparedRepositoryGit = await startPreparedGitHubGitOwner({
        ...repositoryOwner,
        ...owner,
        ...(options.controlPlaneAuditEnabled && { auditAuthorization: appendReceiptAuthorization }),
        ...(issuerCaPath ? { ca: Buffer.from(await readPublicCaBundle(issuerCaPath)) } : {}),
        pool,
        registry: repositoryRegistry,
        ...repositoryGitAuthority(drivers),
        report: (code, context, severity = "error") =>
          emitOccLogEvent(logger, { event: `worker.${severity}`, code, ...context }),
      });
      repositoryGitTransport = await bindRepositoryGitTransport(
        drivers,
        preparedRepositoryGit.protectedGit,
        pool,
        (event) => emitOccLogEvent(logger, event),
      );
    } else if (drivers?.repositoryGitDriver || drivers?.repositoryTransport) {
      throw new Error("The repository Git transport requires its selected prepared owner.");
    }
    let metrics: ReturnType<typeof createOccMetrics> | undefined;
    if (metricsSettings !== undefined) {
      metricsPool = await createPostgresPool(databaseUrl, {
        max: 1,
        connectionTimeoutMillis: 500,
        statement_timeout: 1500,
        query_timeout: 1500,
        options: "-c default_transaction_read_only=on",
      });
      metricsPool.on("error", () =>
        emitOccLogEvent(logger, { event: "worker.error", code: "METRICS_DATABASE_UNAVAILABLE" }),
      );
      const snapshot = new PostgresMetricsSnapshot(metricsPool);
      metrics = createOccMetrics("worker", () => snapshot.collect());
      metricsListener = await startMetricsListener(metrics, metricsSettings);
    }
    if (healthSettings !== undefined) {
      healthTracker = createWorkerHealthTracker({
        pollIntervalMs: options.pollIntervalMs,
        leaseDurationMs: options.leaseDurationMs,
        databaseTimeoutMs,
      });
      // Bind before starting the worker loop so bind errors fail fast before claiming work
      // and kubelet probes receive 503 until the first progress and health observations arrive.
      healthListener = await startWorkerHealthListener(healthTracker, healthSettings);
    }
    const activeHealthTracker = healthTracker;
    const runningWorker = createControllerWorker({
      ...(metrics === undefined ? {} : { metrics }),
      pool,
      mode,
      ...options,
      emit: createWorkerLogEmitter(logger),
      ...(drivers === undefined ? {} : { drivers }),
      ...(computeDriver === undefined ? {} : { computeDriver }),
      // Native prepared Git: a deployment waits for its version's first GitHub token (finding 2415).
      ...(preparedRepositoryGit?.revisionMaterial === undefined
        ? {}
        : {
            repositoryGitMaterial: preparedRepositoryGit.revisionMaterial,
            observeNativeRepositoryWithdrawal: preparedRepositoryGit.observeNativeWithdrawal,
          }),
      ...(readinessPath === undefined && activeHealthTracker === undefined
        ? {}
        : {
            onHealthy: async () => {
              activeHealthTracker?.recordHealthy();
              if (readinessPath !== undefined) {
                await writeFile(readinessPath, `${Date.now()}\n`, {
                  encoding: "utf8",
                  mode: 0o600,
                });
              }
            },
          }),
      ...(livenessPath === undefined && activeHealthTracker === undefined
        ? {}
        : {
            onProgress: async () => {
              activeHealthTracker?.recordProgress();
              if (livenessPath !== undefined) {
                await writeFile(livenessPath, `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 });
              }
            },
          }),
    });
    worker = runningWorker;
    await runningWorker.start();

    let closing = false;
    async function shutdown() {
      if (closing) {
        return;
      }
      closing = true;
      try {
        await closeWorkerComposition({
          ...(readinessPath === undefined ? {} : { readinessPath }),
          ...(activeHealthTracker === undefined
            ? {}
            : { markStopping: () => activeHealthTracker.markStopping() }),
          ...(healthListener === undefined ? {} : { healthListener }),
          ...(repositoryGitTransport === undefined ? {} : { repositoryGitTransport }),
          ...(preparedRepositoryGit === undefined ? {} : { preparedRepositoryGit }),
          ...(receiptServer === undefined ? {} : { receiptServer }),
          closeMetrics,
          worker: runningWorker,
        });
        process.exitCode = 0;
      } catch {
        emitOccLogEvent(logger, { event: "worker.error", code: "SHUTDOWN_FAILED" });
        process.exitCode = 1;
      }
    }
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (error) {
    healthTracker?.markStopping();
    await closeResources(
      healthListener,
      repositoryGitTransport,
      preparedRepositoryGit,
      receiptServer,
      {
        close: closeMetrics,
      },
    ).catch(() => {});
    if (cleanupReadinessPath !== undefined) {
      await unlink(cleanupReadinessPath).catch(() => {});
    }
    if (worker !== undefined) {
      // The worker closes its Sandbox registration; before it exists, close it here.
      await worker.stop().catch(() => {});
    } else {
      await closeResources(sandboxOwner, { close: () => pool?.end() }).catch(() => {});
    }
    let logger: OccLogger;
    try {
      const mode = environment.NODE_ENV === "production" ? "production" : "development";
      const logging =
        startupConfiguration?.logging ??
        (await loadOperationalLoggingConfiguration({ mode, environment }));
      logger = createOccLogger({
        component: "occ-worker",
        level: logging.level,
        destination: "stderr",
      });
    } catch {
      logger = createOccLogger({ component: "occ-worker", level: "info", destination: "stderr" });
    }
    emitOccLogEvent(logger, {
      event: "worker.startup-error",
      ...((error instanceof PreparedGitHubAppKeyError
        ? { code: error.code, reason: error.reason }
        : undefined) ??
        startupDependencyFailure(error) ??
        startupConfigurationFailure(error) ??
        startupListenerFailure(error) ?? { code: workerStartupFailureCode(error) }),
    });
    process.exitCode = 1;
  }
}
