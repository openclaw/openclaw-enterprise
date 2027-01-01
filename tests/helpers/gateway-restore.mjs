import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

// The caller supplies the suite's explicit k3d selection. Only the archive PVC
// crosses the source/restore Pod boundary; neither Pod has a model Secret.
export async function withRestoreFixture(
  { kubectl, applyManifest, resource, waitFor, namespace, image },
  body,
) {
  const prefix = "restore-" + randomUUID().slice(0, 12);
  const archive = prefix + "-archive";
  const script = await readFile("tests/fixtures/gateway-routing/restore-state.mjs", "utf8");
  const labels = { "test.openclaw.dev/restore": prefix };
  const metadata = (name) => ({ name, namespace, labels });
  const created = [];
  const create = async (manifest) => {
    created.push([manifest.kind, manifest.metadata.name]);
    await applyManifest(JSON.stringify(manifest));
  };
  const remove = async (kind, name) => {
    await kubectl(
      "delete",
      kind,
      name,
      "-n",
      namespace,
      "--ignore-not-found=true",
      "--wait=true",
      "--timeout=90s",
    );
    assert.equal(
      (
        await kubectl("get", kind, name, "-n", namespace, "--ignore-not-found", "-o", "name")
      ).trim(),
      "",
    );
  };
  async function volume(name) {
    await create({
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: metadata(name),
      spec: {
        accessModes: ["ReadWriteOnce"],
        storageClassName: "local-path",
        resources: { requests: { storage: "1Gi" } },
      },
    });
  }
  let archiveCreated = false;
  async function pod(action, claim, variant = "normal") {
    const name = prefix + "-" + action + "-" + randomUUID().slice(0, 6);
    const volumes = [
      { name: "script", configMap: { name: prefix } },
      { name: "scratch", emptyDir: { medium: "Memory", sizeLimit: "2Gi" } },
      { name: "temp", emptyDir: { medium: "Memory", sizeLimit: "512Mi" } },
    ];
    const mounts = [
      { name: "script", mountPath: "/fixture", readOnly: true },
      { name: "scratch", mountPath: "/scratch" },
      { name: "temp", mountPath: "/tmp" },
    ];
    if (action === "restore" || action === "capture") {
      if (!archiveCreated) {
        await volume(archive);
        archiveCreated = true;
      }
      volumes.push({ name: "archive", persistentVolumeClaim: { claimName: archive } });
      mounts.push({ name: "archive", mountPath: "/archive", readOnly: action !== "capture" });
    }
    if (claim) {
      volumes.push({ name: "claim", persistentVolumeClaim: { claimName: claim } });
      if (action === "mounted") {
        mounts.push({ name: "claim", mountPath: "/claim" });
        for (const [subPath, dir] of [
          ["state", "state"],
          ["client", "client"],
          ["agent", "agents/main/agent"],
          ["workspace", "workspace"],
        ]) {
          mounts.push({ name: "claim", mountPath: "/home/node/.openclaw/" + dir, subPath });
        }
      } else {
        mounts.push({ name: "claim", mountPath: "/claim", readOnly: action === "inspect" });
      }
    }
    const spec = {
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      activeDeadlineSeconds: 300,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        runAsGroup: 1000,
        fsGroup: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      volumes,
      containers: [
        {
          name: "fixture",
          image,
          imagePullPolicy: "IfNotPresent",
          command: ["node", "/fixture/restore-state.mjs", action, variant],
          volumeMounts: mounts,
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
          resources: {
            requests: { cpu: "100m", memory: "256Mi" },
            limits: { cpu: "2", memory: "4Gi" },
          },
        },
      ],
    };
    if (action === "mounted") {
      const home = { name: "home", mountPath: "/home/node" };
      volumes.push({ name: "home", emptyDir: { medium: "Memory", sizeLimit: "32Mi" } });
      mounts.unshift(home);
      const { resources, securityContext } = spec.containers[0];
      spec.initContainers = [
        {
          name: "home",
          image,
          imagePullPolicy: "IfNotPresent",
          command: [
            "node",
            "-e",
            "require('node:fs').mkdirSync('/home/node/.openclaw',{recursive:true,mode:0o700})",
          ],
          volumeMounts: [home],
          resources,
          securityContext,
        },
      ];
    }
    if (action === "restore" && variant === "interrupt") {
      spec.terminationGracePeriodSeconds = 1;
    }
    try {
      await applyManifest(
        JSON.stringify({ apiVersion: "v1", kind: "Pod", metadata: metadata(name), spec }),
      );
      const result = await waitFor(
        "restore fixture " + action,
        async () => {
          const current = await resource("pod", name, namespace);
          if (
            action === "restore" &&
            variant === "interrupt" &&
            current.status.containerStatuses?.[0]?.state.running
          ) {
            const logs = await kubectl("logs", name, "-n", namespace, "-c", "fixture");
            if (logs.includes("restore-marker-written")) {
              throw new Error("kill restore Pod after marker");
            }
          }
          return ["Succeeded", "Failed"].includes(current.status.phase) ? current : undefined;
        },
        325000,
      );
      assert.equal(result.spec.automountServiceAccountToken, false);
      assert.deepEqual(result.spec.volumes.find((v) => v.name === "scratch").emptyDir, {
        medium: "Memory",
        sizeLimit: "2Gi",
      });
      assert.ok(!result.spec.volumes.some((v) => v.secret || v.projected));
      const logs = (await kubectl("logs", name, "-n", namespace, "-c", "fixture")).trim();
      if (result.status.phase !== "Succeeded") {
        const code = result.status.containerStatuses?.[0]?.state.terminated?.exitCode;
        throw new Error(action + " failed (" + code + "): " + logs.slice(-480));
      }
      return JSON.parse(logs.split("\n").at(-1));
    } finally {
      await remove("pod", name);
    }
  }
  const failures = [];
  let result;
  try {
    await create({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: metadata(prefix),
      spec: {
        podSelector: { matchLabels: labels },
        policyTypes: ["Ingress", "Egress"],
        ingress: [],
        egress: [],
      },
    });
    await create({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: metadata(prefix),
      immutable: true,
      data: { "restore-state.mjs": script },
    });
    result = await body({ pod, volume, remove, prefix });
  } catch (error) {
    failures.push(error);
  } finally {
    for (const [kind, name] of created.reverse()) {
      try {
        await remove(kind, name);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length) {
    throw new AggregateError(failures, "restore fixture or cleanup failed");
  }
  return result;
}

function claimName(agentId) {
  return "gateway-state-" + createHash("sha256").update(agentId).digest("hex").slice(0, 12);
}

async function agentClaim({ agentId, resources, namespace, waitFor }) {
  const name = claimName(agentId);
  const claim = await waitFor("test Agent Gateway claim", async () => {
    const list = await resources("pvc", namespace, "--field-selector", "metadata.name=" + name);
    return list[0];
  });
  assert.equal(claim.metadata.labels["openclaw.dev/agent"], agentId);
  assert.ok(claim.metadata.uid && !claim.metadata.deletionTimestamp);
  return claim;
}

// Record the actual Pod result, never a predicted success. The worker checks the
// same immutable result on retries. A new claim cannot inherit the old decision.
async function publishResult(options, claim, archive, refusal) {
  const { agentId, namespace, resource, resources, applyManifest, kubectl } = options;
  const { name, uid } = claim.metadata;
  assert.equal((await resource("pvc", name, namespace)).metadata.uid, uid);
  assert.equal(
    (await resources("deployments", namespace, "-l", "openclaw.dev/agent=" + agentId)).length,
    0,
    "workload started before the restore result",
  );
  await applyManifest(
    JSON.stringify({
      apiVersion: "networking.k8s.io/v1",
      kind: "NetworkPolicy",
      metadata: { name: "restore-check-isolation", namespace },
      spec: {
        podSelector: { matchLabels: { "test.openclaw.dev/restore-check": "true" } },
        policyTypes: ["Ingress", "Egress"],
        ingress: [],
        egress: [],
      },
    }),
  );
  await kubectl("annotate", "pvc", name, "-n", namespace, "test.openclaw.dev/archive=" + archive);
  await applyManifest(
    JSON.stringify({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "verified-restore-" + name.slice("gateway-state-".length), namespace },
      immutable: true,
      data: { agentId, claimUid: uid, archive, ...(refusal ? { refusal } : {}) },
    }),
  );
}

async function observeFailure(topology, agentId, revisionId, reason) {
  const path = "/namespaces/" + topology.namespaceId + "/agents/" + agentId;
  const { kubectl, resources, namespace, waitFor } = topology;
  await waitFor("failed restore deployment " + revisionId, async () => {
    const status = await topology.request("GET", path + "/deployments/" + revisionId);
    assert.equal(status.status, 200);
    assert.notEqual(status.data.status, "succeeded");
    return status.data.status === "failed";
  });
  const logs = await kubectl(
    "logs",
    "deployment/openclaw-enterprise-worker",
    "-n",
    topology.platformNamespace,
    "-c",
    "worker",
  );
  assert.ok(
    logs.split("\n").some((line) => {
      if (!line.includes("fixture.restore.refused")) {
        return false;
      }
      const event = JSON.parse(line);
      return (
        event.service === "occ-worker" &&
        event.event === "fixture.restore.refused" &&
        event.revisionId === revisionId &&
        event.agentId === agentId &&
        event.reason === reason
      );
    }),
    "missing worker refusal for " + revisionId,
  );
  const current = await topology.request("GET", path);
  assert.equal(current.status, 200);
  assert.ok(!current.data.activeRevisionId);
  for (const kind of ["deployments", "pods"]) {
    assert.equal(
      (await resources(kind, namespace, "-l", "openclaw.dev/agent=" + agentId)).length,
      0,
    );
  }
}

async function restartWorker({ resources, platformNamespace, kubectl, waitFor }) {
  const workers = () =>
    resources("pods", platformNamespace, "-l", "app.kubernetes.io/component=worker");
  const before = await workers();
  assert.equal(before.length, 1);
  await kubectl(
    "delete",
    "pod",
    before[0].metadata.name,
    "-n",
    platformNamespace,
    "--wait=true",
    "--timeout=120s",
  );
  await waitFor("replacement test worker", async () =>
    (await workers()).some(
      (pod) =>
        pod.metadata.uid !== before[0].metadata.uid &&
        pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"),
    ),
  );
}

// Restart the container, not the Pod: the next worker must see the same
// readiness volume after the old worker has drained and removed its marker.
async function terminateRestoreWorker({ resources, platformNamespace, kubectl, waitFor }) {
  const workers = () =>
    resources("pods", platformNamespace, "-l", "app.kubernetes.io/component=worker");
  const before = await workers();
  assert.equal(before.length, 1);
  const pod = before[0];
  const workerStatus = (item) => item.status.containerStatuses.find((c) => c.name === "worker");
  const previous = workerStatus(pod);
  assert.equal(previous.ready, true);
  await kubectl(
    "exec",
    "-n",
    platformNamespace,
    pod.metadata.name,
    "-c",
    "worker",
    "--",
    "node",
    "-e",
    "require('node:fs').accessSync(process.env.OCC_WORKER_READINESS_PATH);process.kill(1, 'SIGTERM');",
  );
  await waitFor("restore worker clean SIGTERM and readiness renewal", async () => {
    const [current] = await workers();
    assert.equal(current.metadata.uid, pod.metadata.uid);
    const status = workerStatus(current);
    if (status.restartCount === previous.restartCount) {
      return false;
    }
    assert.equal(status.restartCount, previous.restartCount + 1);
    assert.equal(status.lastState.terminated.exitCode, 0);
    return status.ready && status.containerID !== previous.containerID;
  });
}

// Leave the successful receipt and the original claim intact. A worker that
// trusts only the recorded digest and UID would incorrectly allow this retry.
export async function checkLostCompletion(options, topology, restored) {
  const { agentId, namespaceId, namespace, request, resources, waitFor } = options;
  const path = "/namespaces/" + namespaceId + "/agents/" + agentId;
  const stopped = await request("POST", path + "/stop");
  assert.equal(stopped.status, 202);
  await waitFor("verified Gateway stopped before removal of completion", async () => {
    for (const kind of ["deployments", "pods"]) {
      if ((await resources(kind, namespace, "-l", "openclaw.dev/agent=" + agentId)).length) {
        return false;
      }
    }
    return true;
  });
  const claim = await agentClaim(options);
  assert.equal(claim.metadata.uid, restored.claimUid);
  await withRestoreFixture(options, async ({ pod }) => {
    assert.equal((await pod("inspect", claim.metadata.name)).archive, restored.archive);
    await pod("remove-completion", claim.metadata.name);
    await assert.rejects(pod("inspect", claim.metadata.name), /interrupted restore/u);
  });
  await topology.stopWorkerObservation();
  const target = { ...options, platformNamespace: topology.platformNamespace };
  await terminateRestoreWorker(target);
  const retry = await request("POST", path + "/deploy", { development: true });
  assert.equal(retry.status, 202, JSON.stringify(retry.error));
  assert.notEqual(retry.data.id, options.revisionId);
  await observeFailure(target, agentId, retry.data.id, "invalid restore markers");
  assert.equal((await agentClaim(target)).metadata.uid, restored.claimUid);
}

export async function checkRefusedRestores(options, topology) {
  const { request, platformNamespace, namespaceId } = topology;
  for (const [variant, reason] of [
    ["approval", "stored approval"],
    ["plugin", "unbundled plugin"],
    ["interrupt", "invalid restore markers"],
  ]) {
    const { agentId, revisionId } = await options.admitAnother(variant);
    const path = "/namespaces/" + namespaceId + "/agents/" + agentId;
    const target = { ...options, agentId, platformNamespace, request, namespaceId };
    const claim = await agentClaim(target);
    const name = claim.metadata.name;
    const result = await withRestoreFixture(target, async ({ pod }) => {
      const capture = await pod("capture", undefined, variant);
      const refusal = await pod("restore", name, variant).then(
        () => null,
        (error) => error,
      );
      assert.ok(refusal instanceof Error, "unsafe archive reached publication");
      if (variant === "interrupt") {
        assert.match(refusal.message, /kill restore Pod after marker/u);
        await assert.rejects(pod("inspect", name), /interrupted restore/u);
        // Bind the archive to the claim without supplying a refusal. On both
        // deployments the worker must discover the missing completion marker.
        return { archive: capture.archive };
      }
      assert.deepEqual(await pod("inspect", name, "empty"), { empty: true });
      const category = ["stored approval", "unbundled plugin"].find((value) =>
        refusal.message.endsWith(value),
      );
      assert.equal(category, reason, refusal.message);
      return { archive: capture.archive, category };
    });
    await publishResult(target, claim, result.archive, result.category);
    await observeFailure(target, agentId, revisionId, reason);
    await restartWorker(target);
    const retry = await request("POST", path + "/deploy", { development: true });
    assert.equal(retry.status, 202);
    assert.notEqual(retry.data.id, revisionId);
    await observeFailure(target, agentId, retry.data.id, reason);
    await deleteRestoredAgent(target);
  }
}

export async function deleteRestoredAgent({
  agentId,
  namespaceId,
  adminRequest,
  namespace,
  resources,
  waitFor,
}) {
  const path = "/namespaces/" + namespaceId + "/agents/" + agentId;
  assert.equal((await adminRequest("DELETE", path)).status, 202);
  await waitFor("Agent deletion removes its restored claim", async () => {
    const agent = await adminRequest("GET", path);
    return (
      agent.status === 404 &&
      !(
        await resources("pvc", namespace, "--field-selector", "metadata.name=" + claimName(agentId))
      ).length
    );
  });
}

export async function restoreBeforeGateway(options, { failStart = false } = {}) {
  const claim = await agentClaim(options);
  const name = claim.metadata.name;
  return withRestoreFixture(options, async ({ pod }) => {
    const capture = await pod("capture");
    const published = await pod("restore", name);
    assert.equal(published.archive, capture.archive);
    assert.equal(published.credentialCheck, "clean");
    assert.deepEqual(await pod("mounted", name), { count: 2, clean: true });
    assert.equal((await pod("inspect", name)).archive, capture.archive);
    if (failStart) {
      await pod("block-start", name);
    }
    await publishResult(options, claim, capture.archive);
    return { ...capture, version: published.version, claimUid: claim.metadata.uid };
  });
}

async function deploymentResult(target, revisionId, expected) {
  const { agentId, namespaceId, request, waitFor } = target;
  const path = "/namespaces/" + namespaceId + "/agents/" + agentId + "/deployments/" + revisionId;
  return waitFor(
    "terminal " + expected + " deployment " + revisionId,
    async () => {
      const result = await request("GET", path);
      assert.equal(result.status, 200);
      assert.equal(result.data.deploymentId, revisionId);
      if (!["succeeded", "failed"].includes(result.data.status)) {
        return false;
      }
      assert.equal(result.data.status, expected, result.data.error?.code);
      return result.data;
    },
    360000,
  );
}

async function rejectChannelRedeployment(target, activeId) {
  const { agentId, namespaceId, configuration, request, resources, namespace } = target;
  const path = "/namespaces/" + namespaceId + "/agents/" + agentId;
  const revisions = async () => {
    const list = await request("GET", path + "/revisions");
    assert.equal(list.status, 200);
    return list.data.map(({ id }) => id).sort();
  };
  const workloads = async () => {
    const deployments = await resources(
      "deployments",
      namespace,
      "-l",
      "openclaw.dev/agent=" + agentId,
    );
    return deployments.map(({ metadata }) => [metadata.uid, metadata.generation]);
  };
  const before = await revisions();
  const running = await workloads();
  assert.equal(running.length, 1);
  const saved = await request(
    "PATCH",
    "/namespaces/" + namespaceId + "/configurations/" + configuration.id,
    {
      values: { ...configuration.values, channels: { slack: { enabled: true } } },
      expectedGeneration: configuration.generation,
    },
  );
  assert.equal(saved.status, 200, JSON.stringify(saved.error));
  assert.equal(saved.data.values.channels.slack.enabled, true);
  // Kubernetes Compute rejects enabled channels at Embedded admission. No
  // candidate revision can reach the worker, even with a completed restore.
  const refused = await request("POST", path + "/deploy", { development: true });
  assert.equal(refused.status, 400);
  assert.equal(
    refused.error.message,
    "Configuration setting channels.slack is enabled, but channels require a dedicated Agent workload.",
  );
  assert.deepEqual(await revisions(), before);
  assert.deepEqual(await workloads(), running);
  const current = await request("GET", path);
  assert.equal(current.status, 200);
  assert.equal(current.data.activeRevisionId, activeId);
}

export async function checkRestoreRecovery(options) {
  // Use a separate Agent: an ordinary deploy must never supply AC-1's first success.
  const target = { ...options, ...(await options.admitAnother("startup")) };
  const {
    agentId,
    revisionId,
    configuration,
    namespace,
    namespaceId,
    request,
    resources,
    waitFor,
    kubectl,
    gatewayConsumesRevision,
  } = target;
  const path = "/namespaces/" + namespaceId + "/agents/" + agentId;
  const selector = "openclaw.dev/agent=" + agentId;
  const restored = await restoreBeforeGateway(target, { failStart: true });
  const failed = await waitFor("restored Gateway init failure", async () => {
    const pods = await resources("pods", namespace, "-l", selector);
    return pods.find(
      (pod) =>
        gatewayConsumesRevision(pod, agentId, revisionId) &&
        pod.status.initContainerStatuses?.some(
          (c) => c.name === "prepare-private-state" && c.lastState?.terminated?.exitCode,
        ),
    );
  });
  const logs = await kubectl(
    "logs",
    failed.metadata.name,
    "-n",
    namespace,
    "-c",
    "prepare-private-state",
    "--previous",
  );
  assert.ok(/EEXIST.*gateway-state\/media/u.test(logs), "expected the fixture media obstruction");
  // Init exits are not Gateway crash loops. Wait for OCC to persist the failed
  // convergence result before Stop can replace a pending result with cancellation.
  const failure = await deploymentResult(target, revisionId, "failed");
  assert.equal(failure.error.code, "CONVERGENCE_DEADLINE_EXCEEDED");
  const stopped = await request("POST", path + "/stop");
  assert.equal(stopped.status, 202, JSON.stringify(stopped.error));
  await waitFor("failed Gateway workload removed before repair", async () => {
    for (const kind of ["deployments", "pods"]) {
      if ((await resources(kind, namespace, "-l", selector)).length) {
        return false;
      }
    }
    return true;
  });
  const claim = await agentClaim(target);
  assert.equal(claim.metadata.uid, restored.claimUid);
  // The archive and source are gone. Remove only the obstruction and re-read
  // the original completion evidence, without another restore or receipt.
  await withRestoreFixture(target, async ({ pod }) => {
    await pod("unblock-start", claim.metadata.name);
    assert.equal((await pod("inspect", claim.metadata.name)).archive, restored.archive);
  });
  const retry = await request("POST", path + "/deploy", { development: true });
  assert.equal(retry.status, 202, JSON.stringify(retry.error));
  assert.notEqual(retry.data.id, revisionId);
  assert.equal(retry.data.configurationId, configuration.id);
  assert.equal(retry.data.configurationGeneration, configuration.generation);
  await deploymentResult(target, retry.data.id, "succeeded");
  assert.equal((await agentClaim(target)).metadata.uid, restored.claimUid);
  // A stable claim UID is not proof of intact SQLite contents. Ask the live
  // replacement Gateway for the source keys and their seeded messages.
  const rpc = await target.retryGateway(agentId, retry.data.id);
  const listed = await rpc.call("sessions.list", { limit: 100 });
  assert.equal(restored.sessions.length, 2);
  for (const { key, message } of restored.sessions) {
    assert.ok(
      listed.sessions.some((session) => session.key === key),
      "missing restored session after retry",
    );
    await waitFor("seeded message in retry Gateway", async () => {
      const history = await rpc.readAvailableHistory(key, 100);
      return history?.messages.some((item) => JSON.stringify(item.content)?.includes(message));
    });
  }
  await rejectChannelRedeployment(target, retry.data.id);
  await deleteRestoredAgent(target);
}
