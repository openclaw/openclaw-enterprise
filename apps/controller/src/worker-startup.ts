import { randomBytes } from "node:crypto";
import { stat, unlink, writeFile } from "node:fs/promises";
import {
  createPostgresPool,
  PostgresMetricsSnapshot,
  PostgresPlatformState,
} from "@openclaw-enterprise/occ";
import type { ComputeDriver } from "@openclaw-enterprise/contracts";
import { startRepositoryReceiptServer } from "./backends/repository-credentials/receipt-server.ts";
import {
  PreparedGitHubAppKeyError,
  startPreparedGitHubGitOwner,
} from "./backends/repository-credentials/prepared-git-owner.ts";
import { repositoryGitAuthority } from "./composition/repository-credentials/custody-selection.ts";
import { closeDriverResources, closeResources } from "./composition/close-resources.ts";
import {
  loadInstallationConfiguration,
  loadOperationalLoggingConfiguration,
  loadStartupConfigurationSnapshot,
  readPublicCaBundle,
  type InstallationRuntimeDrivers,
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
import { loadAuditOtlpCollector } from "./worker/audit-otlp-collector.ts";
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

async function rejectSharedMarkers(readinessPath: string, livenessPath: string, suffix = "") {
  const ready = await stat(readinessPath + suffix, { bigint: true }).catch((cause: unknown) => {
    // The sibling probe must exist. The actual readiness marker normally does not.
    if (suffix || fileErrorCode(cause) !== "ENOENT") {
      throw markerRefusal("OCC_WORKER_READINESS_PATH", cause);
    }
  });
  if (!ready) {
    return;
  }
  const live = await stat(livenessPath + suffix, { bigint: true }).catch((cause: unknown) => {
    // A valid liveness name can be too long with the suffix. Its actual write is checked next.
    const code = fileErrorCode(cause);
    if (code !== "ENOENT" && !(suffix && code === "ENAMETOOLONG")) {
      throw markerRefusal("OCC_WORKER_LIVENESS_PATH", cause);
    }
  });
  if (live && ready.dev === live.dev && ready.ino === live.ino) {
    throw new Error("OCC_WORKER_LIVENESS_PATH must differ from OCC_WORKER_READINESS_PATH.");
  }
}

async function writeInitialLiveness(livenessPath: string) {
  try {
    await writeFile(livenessPath, `${Date.now()}\n`, { flag: "wx", mode: 0o600 });
  } catch (cause) {
    throw markerRefusal("OCC_WORKER_LIVENESS_PATH", cause);
  }
}

// Probe a sibling so readiness cannot appear before queue health (finding 2311).
async function initializeMarkers(
  readinessPath: string | undefined,
  livenessPath: string | undefined,
) {
  if (readinessPath === undefined) {
    if (livenessPath !== undefined) {
      await writeInitialLiveness(livenessPath);
    }
    return;
  }
  const suffix = `.${randomBytes(4).toString("hex")}`;
  const probe = readinessPath + suffix;
  try {
    await writeFile(probe, "", { flag: "wx", mode: 0o600 });
  } catch (cause) {
    throw markerRefusal("OCC_WORKER_READINESS_PATH", cause);
  }
  try {
    if (livenessPath !== undefined) {
      await rejectSharedMarkers(readinessPath, livenessPath, suffix);
      // Both files must fit at once, even on a volume with a file quota.
      await writeInitialLiveness(livenessPath);
      // Windows can assign a short name only when the actual liveness file appears.
      await rejectSharedMarkers(readinessPath, livenessPath);
    }
  } finally {
    await unlink(probe).catch((cause: unknown) => {
      throw markerRefusal("OCC_WORKER_READINESS_PATH", cause);
    });
  }
}

function fileErrorCode(error: unknown) {
  return error instanceof Error && "code" in error ? error.code : undefined;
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
  let auditPool: Awaited<ReturnType<typeof createPostgresPool>> | undefined;
  let cleanupReadinessPath: string | undefined;
  let startupConfiguration: StartupConfigurationSnapshot | undefined;
  let metricsPool: Awaited<ReturnType<typeof createPostgresPool>> | undefined;
  let metricsListener: Awaited<ReturnType<typeof startMetricsListener>> | undefined;
  let metricsClosing: Promise<void> | undefined;
  let receiptServer: Awaited<ReturnType<typeof startRepositoryReceiptServer>> | undefined;
  let preparedRepositoryGit: Awaited<ReturnType<typeof startPreparedGitHubGitOwner>> | undefined;
  let drivers: InstallationRuntimeDrivers | undefined;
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
    startupConfiguration = await loadStartupConfigurationSnapshot({ mode, environment });
    const logger = createOccLogger({
      component: "occ-worker",
      level: startupConfiguration.logging.level,
    });
    const auditOtlp = await loadAuditOtlpCollector(environment, mode).catch(() => {
      emitOccLogEvent(logger, {
        event: "audit.otlp_health",
        code: "AUDIT_OTLP_CONFIGURATION_INVALID",
      });
      return undefined;
    });
    const readinessPath = environment.OCC_WORKER_READINESS_PATH;
    const livenessPath = environment.OCC_WORKER_LIVENESS_PATH;
    const markers = [
      ["OCC_WORKER_READINESS_PATH", readinessPath],
      ["OCC_WORKER_LIVENESS_PATH", livenessPath],
    ] as const;
    for (const [name, marker] of markers) {
      if (marker !== undefined && !marker.startsWith("/")) {
        throw markerRefusal(name);
      }
    }
    // A Windows short name may alias the marker but not its suffixed probe.
    if (readinessPath !== undefined && livenessPath !== undefined) {
      await rejectSharedMarkers(readinessPath, livenessPath);
    }
    cleanupReadinessPath = readinessPath;
    for (const [name, marker] of markers) {
      if (marker === undefined) {
        continue;
      }
      try {
        await unlink(marker);
      } catch (error) {
        if (fileErrorCode(error) !== "ENOENT") {
          throw markerRefusal(name, error);
        }
      }
    }
    // Reclaim distinct stale markers before allocating the temporary probe.
    await initializeMarkers(readinessPath, livenessPath);
    const databasePoolOptions = workerDatabasePoolOptions(databaseTimeoutMs);
    pool = await createPostgresPool(databaseUrl, databasePoolOptions);
    // Work completion observations can be active even when optional recording is off.
    auditPool = await createPostgresPool(databaseUrl, {
      ...controlPlaneAuditDatabaseOptions,
      max: 1,
    });
    const workerState = new PostgresPlatformState(pool, {
      ...(auditPool
        ? {
            auditPool,
            auditDelivery: {
              report: (health) =>
                emitOccLogEvent(logger, { event: "audit.delivery_health", ...health }),
            },
          }
        : {}),
    });
    drivers = await loadInstallationConfiguration({
      mode,
      processRole: "worker",
      environment,
      startupConfiguration,
      gatewayRuntimeAudit: {
        register: (grant, replay) => workerState.registerGatewayRuntimeGrant(grant, replay),
        remove: (grant) => workerState.removeGatewayRuntimeGrant(grant),
        exists: (grant) => workerState.hasGatewayRuntimeGrant(grant),
      },
    });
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
        ...(options.controlPlaneAuditEnabled && {
          auditAuthorization: workerState.observeReceiptAuthorization,
        }),
        ...(issuerCaPath ? { ca: Buffer.from(await readPublicCaBundle(issuerCaPath)) } : {}),
        pool,
        registry: repositoryRegistry,
        repositoryGitCustody: repositoryGitAuthority(drivers),
        report: (code, context, severity = "error") =>
          emitOccLogEvent(logger, { event: `worker.${severity}`, code, ...context }),
      });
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
    const runningWorker = createControllerWorker({
      ...(metrics === undefined ? {} : { metrics }),
      ...(auditOtlp === undefined ? {} : { auditOtlp }),
      pool,
      ...(auditPool ? { auditPool } : {}),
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
      ...(readinessPath === undefined
        ? {}
        : {
            onHealthy: () =>
              writeFile(readinessPath, `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 }),
          }),
      ...(livenessPath === undefined
        ? {}
        : {
            onProgress: () =>
              writeFile(livenessPath, `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 }),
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
          ...(preparedRepositoryGit === undefined ? {} : { preparedRepositoryGit }),
          ...(receiptServer === undefined ? {} : { receiptServer }),
          closeMetrics: async () => {
            await workerState.auditDelivery.close();
            await closeMetrics();
          },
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
    await closeResources(preparedRepositoryGit, receiptServer, {
      close: closeMetrics,
    }).catch(() => {});
    if (cleanupReadinessPath !== undefined) {
      await unlink(cleanupReadinessPath).catch(() => {});
    }
    if (worker !== undefined) {
      // The Worker owns Driver cleanup after construction.
      await worker.stop().catch(() => {});
    } else {
      await closeDriverResources(
        drivers,
        { close: () => auditPool?.end() ?? Promise.resolve() },
        { close: () => pool?.end() ?? Promise.resolve() },
      ).catch(() => {});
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
