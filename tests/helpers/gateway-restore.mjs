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
    await volume(archive);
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

// Separate claims protect the successful browser case from deliberate failures.
export async function checkRefusedRestores(options) {
  for (const [variant, reason] of [
    ["approval", /stored approval/u],
    ["plugin", /unbundled plugin/u],
    ["interrupt", /kill restore Pod after marker/u],
  ]) {
    await withRestoreFixture(options, async ({ pod, volume, prefix }) => {
      const name = prefix + "-refused";
      await volume(name);
      await pod("capture", undefined, variant);
      await assert.rejects(pod("restore", name, variant), reason);
      if (variant === "interrupt") {
        // A new process must still see the partial marker. It cannot publish a receipt.
        await assert.rejects(pod("inspect", name), /interrupted restore/u);
      } else {
        assert.deepEqual(await pod("inspect", name, "empty"), { empty: true });
      }
    });
  }
}

export async function restoreBeforeGateway(options) {
  const { agentId, namespace, resource, resources, waitFor, applyManifest, kubectl } = options;
  const suffix = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
  const name = "gateway-state-" + suffix;
  const claim = await waitFor("test Agent Gateway claim", async () => {
    const list = await resources("pvc", namespace, "--field-selector", "metadata.name=" + name);
    return list[0];
  });
  assert.equal(claim.metadata.labels["openclaw.dev/agent"], agentId);
  const expected = await withRestoreFixture(options, async ({ pod }) => {
    // pod() waits for deletion, not just process exit. The source is gone
    // before its matched local identity becomes available to the target.
    const capture = await pod("capture");
    const published = await pod("restore", name);
    assert.equal(published.archive, capture.archive);
    assert.equal(published.credentialCheck, "clean");
    assert.deepEqual(await pod("mounted", name), { count: 2, clean: true });
    const inspected = await pod("inspect", name);
    assert.equal(inspected.archive, capture.archive);
    return { ...capture, version: published.version };
  });
  assert.equal((await resource("pvc", name, namespace)).metadata.uid, claim.metadata.uid);
  const deployments = await resources(
    "deployments",
    namespace,
    "-l",
    "openclaw.dev/agent=" + agentId,
  );
  assert.equal(deployments.length, 0, "Gateway workload must wait for verified state");
  // A deployment may retry with a new revision. Never authorize a replacement PVC.
  await kubectl(
    "annotate",
    "pvc",
    name,
    "-n",
    namespace,
    "test.openclaw.dev/archive=" + expected.archive,
  );
  await applyManifest(
    JSON.stringify({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "verified-restore-" + suffix, namespace },
      immutable: true,
      data: { agentId, claimUid: claim.metadata.uid, archive: expected.archive },
    }),
  );
  return expected;
}
