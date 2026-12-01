import { unlink, writeFile } from "node:fs/promises";
import { createPostgresPool, PostgresPlatformState } from "@openclaw-enterprise/occ";
import { startRepositoryReceiptServer } from "./backends/repository-credentials/receipt-server.ts";
import {
  PreparedGitHubAppKeyError,
  startPreparedGitHubGitOwner,
} from "./backends/repository-credentials/prepared-git-owner.ts";
import { bindRepositoryGitTransport } from "./composition/repository-credentials/transport.ts";
import { repositoryGitAuthority } from "./composition/repository-credentials/custody-selection.ts";
import {
  loadInstallationConfiguration,
  loadOperationalLoggingConfiguration,
  loadStartupConfigurationSnapshot,
  readPublicCaBundle,
} from "./composition/installation-config.ts";
import { PresetFileError } from "./composition/installation-presets.ts";
import { createOccLogger, createWorkerLogEmitter, emitOccLogEvent } from "./logging.ts";
import { createControllerWorker, workerDatabasePoolOptions } from "./worker.ts";
import { closeWorkerComposition } from "./worker/shutdown.ts";
import {
  createWorkerHealthTracker,
  startWorkerHealthListener,
  workerHealthConfiguration,
} from "./worker/health-listener.ts";
import { workerEnvironmentSettings } from "./worker/timer-settings.ts";
import { PostgresMetricsSnapshot } from "@openclaw-enterprise/occ";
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

function configuration() {
  const mode = process.env.NODE_ENV;
  if (mode !== "development" && mode !== "production") {
    throw new Error("The controller worker requires development or production mode.");
  }

  const databaseUrl = process.env.OCC_DATABASE_URL;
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
      process.env.OCC_CONTROL_PLANE_AUDIT_ENABLED,
    ),
    ...workerEnvironmentSettings(process.env),
  };
}

// workerStartupFailureCode maps this message to the setting's code; the path is never logged.
function markerRefusal(name, cause) {
  return new Error(`${name} must identify an absolute writable path.`, { cause });
}

function workerStartupFailureCode(error) {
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

let worker;
let pool;
let readinessPath;
let livenessPath;
let logger;
let logging;
let startupConfiguration;
let metricsPool;
let metricsListener;
let metricsClosing;
let healthTracker;
let healthListener;
let receiptServer;
let repositoryGitTransport;
let preparedRepositoryGit;
let sandboxOwner;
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
  const { databaseUrl, mode, databaseTimeoutMs, ...options } = configuration();
  const metricsSettings = metricsConfiguration(process.env, mode);
  const healthSettings = workerHealthConfiguration(process.env, mode, metricsSettings?.port);
  startupConfiguration = await loadStartupConfigurationSnapshot({ mode });
  logging = startupConfiguration.logging;
  logger = createOccLogger({ component: "occ-worker", level: logging.level });
  readinessPath = process.env.OCC_WORKER_READINESS_PATH;
  livenessPath = process.env.OCC_WORKER_LIVENESS_PATH;
  for (const [name, marker] of [
    ["OCC_WORKER_READINESS_PATH", readinessPath],
    ["OCC_WORKER_LIVENESS_PATH", livenessPath],
  ]) {
    if (marker === undefined) {
      continue;
    }
    if (!marker.startsWith("/")) {
      throw markerRefusal(name);
    }
    try {
      await unlink(marker);
    } catch (error) {
      if (error?.code !== "ENOENT") {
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
        if (error?.code !== "ENOENT") {
          throw error;
        }
      });
      await writeFile(probe, "", { flag: "wx", mode: 0o600 });
      await unlink(probe);
    } catch (cause) {
      throw markerRefusal("OCC_WORKER_READINESS_PATH", cause);
    }
  }
  const drivers = await loadInstallationConfiguration({ mode, startupConfiguration });
  sandboxOwner = drivers?.protectedDriver ?? drivers?.credentialDeliveryRegistration;
  let computeDriver;
  if (drivers === undefined && mode === "development") {
    const { createDevelopmentDockerComputeDriver } =
      await import("./composition/development-postgres.ts");
    computeDriver = createDevelopmentDockerComputeDriver();
    if (typeof computeDriver.preflight === "function") {
      await computeDriver.preflight();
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
  const repositoryOwner = drivers?.repositoryOwner;
  if (repositoryOwner?.controlSocket !== undefined) {
    receiptServer = await startRepositoryReceiptServer({
      ...repositoryOwner,
      state: new PostgresPlatformState(pool),
    });
  }
  if (repositoryOwner && drivers.preparedRepositoryGit) {
    const { issuerCaPath, ...owner } = drivers.preparedRepositoryGit;
    preparedRepositoryGit = await startPreparedGitHubGitOwner({
      ...repositoryOwner,
      ...owner,
      ...(issuerCaPath ? { ca: Buffer.from(await readPublicCaBundle(issuerCaPath)) } : {}),
      pool,
      registry: drivers.repositoryRegistry,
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
  let metrics;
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
  healthTracker =
    healthSettings === undefined
      ? undefined
      : createWorkerHealthTracker({
          pollIntervalMs: options.pollIntervalMs,
          leaseDurationMs: options.leaseDurationMs,
          databaseTimeoutMs,
        });
  worker = createControllerWorker({
    metrics,
    pool,
    mode,
    ...options,
    emit: createWorkerLogEmitter(logger),
    ...(drivers === undefined ? { computeDriver } : { drivers }),
    // Native prepared Git: a deployment waits for its version's first GitHub token (finding 2415).
    ...(preparedRepositoryGit?.revisionMaterial === undefined
      ? {}
      : {
          repositoryGitMaterial: preparedRepositoryGit.revisionMaterial,
          observeNativeRepositoryWithdrawal: preparedRepositoryGit.observeNativeWithdrawal,
        }),
    ...(readinessPath === undefined && healthTracker === undefined
      ? {}
      : {
          onHealthy: async () => {
            healthTracker?.recordHealthy();
            if (readinessPath !== undefined) {
              await writeFile(readinessPath, `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 });
            }
          },
        }),
    ...(livenessPath === undefined && healthTracker === undefined
      ? {}
      : {
          onProgress: async () => {
            healthTracker?.recordProgress();
            if (livenessPath !== undefined) {
              await writeFile(livenessPath, `${Date.now()}\n`, { encoding: "utf8", mode: 0o600 });
            }
          },
        }),
  });
  await worker.start();
  if (healthSettings !== undefined && healthTracker !== undefined) {
    healthListener = await startWorkerHealthListener(healthTracker, healthSettings);
  }

  let closing = false;
  async function shutdown() {
    if (closing) {
      return;
    }
    closing = true;
    try {
      await closeWorkerComposition({
        readinessPath,
        markStopping: healthTracker === undefined ? undefined : () => healthTracker.markStopping(),
        healthListener,
        repositoryGitTransport,
        preparedRepositoryGit,
        receiptServer,
        closeMetrics,
        worker,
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
  await healthListener?.close().catch(() => {});
  await repositoryGitTransport?.close().catch(() => {});
  await preparedRepositoryGit?.close().catch(() => {});
  await receiptServer?.close().catch(() => {});
  await closeMetrics().catch(() => {});
  if (readinessPath !== undefined) {
    await unlink(readinessPath).catch(() => {});
  }
  if (worker !== undefined) {
    // The worker closes its Sandbox registration; before it exists, close it here.
    await worker.stop().catch(() => {});
  } else {
    await sandboxOwner?.close().catch(() => {});
    await pool?.end();
  }
  try {
    const mode = process.env.NODE_ENV === "production" ? "production" : "development";
    logging =
      logging ??
      startupConfiguration?.logging ??
      (await loadOperationalLoggingConfiguration({ mode }));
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
