// Mounted by the k3d test beside worker.mjs. The shipped process never loads this file.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { checkClaimMarkers } from "./restore-evidence.mjs";
import { BatchV1Api, CoreV1Api, KubeConfig } from "@kubernetes/client-node";
import { createPostgresPool, PostgresPlatformState } from "@openclaw-enterprise/occ";
import {
  loadInstallationConfiguration,
  loadStartupConfigurationSnapshot,
} from "./composition/installation-config.ts";
import { kubernetesNamespaceName } from "./drivers/compute/kubernetes/index.ts";
import { createOccLogger, createWorkerLogEmitter } from "./logging.ts";
import { createControllerWorker, workerDatabasePoolOptions } from "./worker.ts";
import { workerEnvironmentSettings } from "./worker/timer-settings.ts";

const environment = process.env;
const mode = "production";
const startupConfiguration = await loadStartupConfigurationSnapshot({ mode, environment });
const logger = createOccLogger({
  component: "occ-worker",
  level: startupConfiguration.logging.level,
});
const { databaseTimeoutMs, ...timing } = workerEnvironmentSettings(environment);
const pool = await createPostgresPool(
  environment.OCC_DATABASE_URL,
  workerDatabasePoolOptions(databaseTimeoutMs),
);
const state = new PostgresPlatformState(pool);
const drivers = await loadInstallationConfiguration({
  mode,
  environment,
  processRole: "worker",
  startupConfiguration,
  gatewayRuntimeAudit: {
    register: (grant, replay) => state.registerGatewayRuntimeGrant(grant, replay),
    remove: (grant) => state.removeGatewayRuntimeGrant(grant),
    exists: (grant) => state.hasGatewayRuntimeGrant(grant),
  },
});
const kube = new KubeConfig();
kube.loadFromCluster();
const core = kube.makeApiClient(CoreV1Api);
const batch = kube.makeApiClient(BatchV1Api);

// Compute calls this existing hook after it owns the PVC and before it creates
// the Embedded workload. Only the fixture can attest the private marker pair.
async function beforeWorkloadStart(revision, _launch, signal) {
  assert.equal(revision.harness.mode, "embedded");
  assert.equal(
    Object.keys(revision.configuration.channels ?? {}).length,
    0,
    "restore requires a channel-free revision",
  );
  const namespace = kubernetesNamespaceName(revision.namespaceId);
  const suffix = createHash("sha256").update(revision.agentId).digest("hex").slice(0, 12);
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const receipt = await core
      .readNamespacedConfigMap({ namespace, name: "verified-restore-" + suffix })
      .catch((error) => {
        if (error.code !== 404) {
          throw error;
        }
        return undefined;
      });
    if (receipt) {
      const claim = await core.readNamespacedPersistentVolumeClaim({
        namespace,
        name: "gateway-state-" + suffix,
      });
      assert.equal(claim.metadata.labels["openclaw.dev/agent"], revision.agentId);
      assert.ok(!claim.metadata.deletionTimestamp);
      assert.equal(receipt.immutable, true);
      assert.equal(receipt.data.claimUid, claim.metadata.uid);
      assert.equal(receipt.data.agentId, revision.agentId);
      assert.equal(receipt.data.archive, claim.metadata.annotations["test.openclaw.dev/archive"]);
      assert.match(receipt.data.archive, /^[a-f0-9]{64}$/u);
      let reason = receipt.data.refusal;
      if (reason) {
        assert.ok(["stored approval", "unbundled plugin", "interrupted restore"].includes(reason));
      } else if (
        !(await checkClaimMarkers({
          core,
          batch,
          namespace,
          claim: claim.metadata,
          archive: receipt.data.archive,
          image: environment.OCC_TEST_RESTORE_IMAGE,
          signal,
        }))
      ) {
        reason = "invalid restore markers";
      }
      if (reason) {
        console.log(
          JSON.stringify({
            service: "occ-worker",
            event: "fixture.restore.refused",
            reason,
            agentId: revision.agentId,
            revisionId: revision.id,
          }),
        );
        throw new Error("Restore did not complete");
      }
      return;
    }
    await delay(750, undefined, { signal });
  }
  throw new Error("restore evidence not available");
}
assert.equal(drivers.configurationDriver.computeLifecycleHooks, undefined);
// Add a lifecycle contribution only to this worker's instance. Configuration,
// IAM, workload preparation and credential delivery still use the real Drivers.
Object.assign(drivers.configurationDriver, { computeLifecycleHooks: { beforeWorkloadStart } });
const heartbeat = (path) => () => writeFile(path, Date.now() + "\n", { mode: 0o600 });
const worker = createControllerWorker({
  mode,
  pool,
  drivers,
  ...timing,
  emit: createWorkerLogEmitter(logger),
  onHealthy: heartbeat(environment.OCC_WORKER_READINESS_PATH),
  onProgress: heartbeat(environment.OCC_WORKER_LIVENESS_PATH),
});
await worker.start();
process.once("SIGTERM", () => {
  void worker.stop();
});
