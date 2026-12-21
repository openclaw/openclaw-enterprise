import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { exampleTransferManifest } from "../fixtures/platform/example-transfer.ts";
import { loadYaml } from "./kubernetes-yaml.ts";
import { retryKubectlRead } from "./kubernetes-real.ts";

const digest = (source) => createHash("sha256").update(source).digest("hex");
const destination = "media/inbound/openclaw-staged-example/payload.bin";
const fixture = (name) =>
  readFile(new URL("../fixtures/platform/" + name, import.meta.url), "utf8");

export async function platformExtensions() {
  const manifest = await exampleTransferManifest();
  const [sample] = loadYaml(manifest).gateway.extensions;
  assert.equal(sample.id, "sample-file");
  // A plugin that only registers hooks also has to load, without a service.
  const hook = {
    id: "observe-start",
    inline: `export default function register(api) {
      if (api.registrationMode === "full") api.on("gateway_start", () => {})
    }`,
  };
  const publisher = {
    id: "write-during-stop",
    inline: await fixture("write-during-stop.mjs"),
  };
  const failing = {
    id: "fail-start",
    inline: `export default function register(api) {
      if (api.registrationMode !== "full") return
      api.registerService({
        id: api.id, apiVersion: 2,
        async start() { throw new Error("Deliberate startup failure") }
      })
    }`,
  };
  return {
    manifest,
    hook,
    publisher,
    failing,
    expected: [
      { registrationId: "data", id: hook.id, sha256: digest(hook.inline) },
      { registrationId: "observer", id: publisher.id, sha256: digest(publisher.inline) },
      { registrationId: "example-transfer", id: sample.id, sha256: digest(sample.inline) },
    ],
  };
}

export async function verifyFailedExtension({
  t,
  k,
  until,
  request,
  agentPath,
  gatewayNamespace,
  harnessNamespace,
  development,
  restartWorker,
}) {
  const api = async (method, suffix, body, status = 200) => {
    const response = await request(method, agentPath + suffix, body);
    assert.equal(response.status, status, JSON.stringify(response.error));
    return response.data;
  };
  await api("PATCH", "", { platformDrivers: ["failed-extension"] });
  const probe = await fixture("gateway-probe.mjs");
  // Exercise the ordinary deadline and failed-candidate cleanup on a shorter
  // budget only for this deployment. A deadline alone is not failure evidence.
  await restartWorker(120000);
  try {
    const revision = await api("POST", "/deploy", development ? { development } : undefined, 202);
    // The managed Harness keeps its Agent labels across revisions. This
    // candidate launches after explicit Stop and before its successor.
    const pods = async (namespace) =>
      JSON.parse(
        await k(
          "get",
          "pods",
          "-n",
          namespace,
          "-l",
          "openclaw.dev/agent=" + revision.agentId,
          "-o",
          "json",
        ),
      ).items;
    const status = async () => {
      const deployment = await api("GET", "/deployments/" + revision.id);
      // OCC can select a revision before activation. The deployment result
      // and the live Gateway determine whether it ever became ready.
      assert.notEqual(deployment.status, "succeeded", "failed service was admitted");
      return deployment;
    };
    const currentGateways = async () =>
      (await pods(gatewayNamespace)).filter(
        (item) =>
          !item.metadata.deletionTimestamp &&
          item.metadata.labels["openclaw.dev/workload-role"] === "gateway" &&
          item.metadata.labels["openclaw.dev/revision"] === revision.id,
      );
    const candidate = await until("live Gateway service failure", async () => {
      const deployment = await status();
      assert.notEqual(deployment.status, "failed", JSON.stringify(deployment.error));
      const [pod] = await currentGateways();
      const gateway = pod?.status.containerStatuses?.find((c) => c.name === "gateway");
      if (!gateway?.state.running) {
        return;
      }
      assert.equal(gateway.ready, false);
      const state = await retryKubectlRead(() =>
        k(
          "exec",
          "-n",
          gatewayNamespace,
          pod.metadata.name,
          "-c",
          "gateway",
          "--",
          "node",
          "--input-type=module",
          "-e",
          probe,
          "failed-start",
        ),
      ).catch(async (error) => {
        // OpenShell can replace the bootstrap Gateway while we probe it.
        // Never suppress an exec failure on the current Pod.
        if ((await currentGateways()).some((item) => item.metadata.uid === pod.metadata.uid)) {
          throw error;
        }
        return undefined;
      });
      return state === "service-failed" && pod;
    });
    const snapshot = candidate.spec.volumes.find((v) => v.name === "openclaw-configuration")
      .configMap.name;
    const snapshotPresent = async () =>
      (
        await k(
          "get",
          "configmap",
          snapshot,
          "-n",
          gatewayNamespace,
          "--ignore-not-found",
          "-o",
          "name",
        )
      ).trim();
    assert.ok(await snapshotPresent());
    await until(
      "failed extension candidate cleanup",
      async () => {
        const deployment = await status();
        if (deployment.status !== "failed") {
          return false;
        }
        assert.equal(deployment.error?.code, "CONVERGENCE_DEADLINE_EXCEEDED");
        return (
          (await api("GET", "")).activeRevisionId === undefined &&
          !(await pods(gatewayNamespace)).length &&
          !(await pods(harnessNamespace)).length &&
          !(await snapshotPresent())
        );
      },
      240,
    );
    t.diagnostic(
      "The live registry reported service-failed. The unready candidate and its snapshot were retired.",
    );
    return revision.id;
  } finally {
    await restartWorker();
  }
}

export async function verifyGatewayTransfer({
  t,
  k,
  until,
  pod,
  harness,
  revision,
  pool,
  expected,
}) {
  const exec = (target, container, ...args) =>
    k(
      "exec",
      "-n",
      target.metadata.namespace,
      target.metadata.name,
      "-c",
      container,
      "--",
      ...args,
    );
  const gateway = (...args) => exec(pod, "gateway", "node", "--input-type=module", "-e", ...args);
  const agent = (...args) => exec(harness, "agent", ...args);
  const snapshotName = pod.spec.volumes.find(({ name }) => name === "openclaw-configuration")
    .configMap.name;
  const snapshot = JSON.parse(
    await k("get", "configmap", snapshotName, "-n", pod.metadata.namespace, "-o", "json"),
  );
  assert.equal(snapshot.immutable, true);
  const {
    rows: [record],
  } = await pool.query(
    `SELECT r.platform,e.details FROM occ.agent_revisions r
       JOIN occ.audit_events e ON e.resource_id=r.id
      WHERE r.id=$1 AND e.action='openclaw.agents.deploy'
        AND e.kind='mutation' AND e.outcome='success'`,
    [revision.id],
  );
  assert.deepEqual(record.details.gatewayExtensions, expected);
  for (const { registrationId, id, sha256 } of expected) {
    const { manifest } = record.platform.find((entry) => entry.id === registrationId);
    const [descriptor] = manifest.gateway.extensions;
    assert.deepEqual(Object.keys(descriptor).sort(), ["id", "sha256"]);
    assert.equal(descriptor.id, id);
    assert.equal(descriptor.sha256, sha256);
    assert.equal(digest(snapshot.data["extension-" + sha256]), sha256);
  }
  // Query the live registry and enrolled device from inside this Gateway. A
  // second CLI registry or a copied module cannot prove the plugin is active.
  const probe = await fixture("gateway-probe.mjs");
  const observe = async () =>
    JSON.parse(await retryKubectlRead(() => gateway(probe, JSON.stringify(expected))));
  const first = await observe();
  assert.equal(first.revisionId, revision.id);
  assert.ok(first.nodeId && Number.isFinite(first.connectedAtMs));
  const root = (await agent("printenv", "OPENCLAW_WORKSPACE_DIR")).trim();
  assert.equal(first.remoteRoot, root);
  const file = join(root, destination);

  // Read the real Harness mount independently of the Gateway and the RPC receipt.
  const expectBytes = async (hex, stage, path = file) => {
    await until(stage + " in the Harness workspace", async () => {
      const current = await retryKubectlRead(() =>
        agent(
          "node",
          "-e",
          `
          const fs = require("node:fs");
          const path = process.argv[1];
          if (fs.existsSync(path)) process.stdout.write(fs.readFileSync(path).toString("hex"));
        `,
          path,
        ),
      );
      return current === hex;
    });
  };
  await expectBytes("000102ff", "initial four-byte RFC payload");
  t.diagnostic(
    "Gateway extension active on " +
      revision.id +
      ". Exact four-byte example verified in the Harness.",
  );

  // Only the Gateway input changes. Keep both the plugin instance and the
  // revision alive while the Harness receives a different binary payload.
  const changed = randomBytes(17).toString("hex");
  await gateway(
    `
    import { writeFileSync, renameSync } from "node:fs";
    const [, source, hex] = process.argv;
    writeFileSync(source + ".next", Buffer.from(hex, "hex"), { flag: "wx", mode: 0o600 });
    renameSync(source + ".next", source);
  `,
    first.source,
    changed,
  );
  await expectBytes(changed, "updated Gateway payload");
  const reconnect = await fixture("reconnect.py");
  const observation = JSON.parse(await agent("python3", "-c", reconnect, file));
  assert.equal(observation.writes, 1);
  await expectBytes(changed, "republished Gateway payload");
  const last = await observe();
  assert.equal(last.revisionId, revision.id);
  assert.equal(last.nodeId, first.nodeId);
  assert.equal(last.source, first.source, "the same Gateway service must republish");
  assert.ok(last.connectedAtMs > first.connectedAtMs, "the enrolled node must reconnect");
  const active = await pool.query("SELECT 1 FROM occ.agents WHERE active_revision_id=$1", [
    revision.id,
  ]);
  assert.equal(active.rowCount, 1, "the tested revision must still serve after reconnect");
  t.diagnostic(
    "Live Gateway update verified. No duplicate writes during unchanged polls. " +
      "One fresh write on the same node after reconnect (" +
      observation.elapsedMs +
      " ms).",
  );
  // Keep the RFC file separate from the in-flight overwrite. Stop permits
  // either outcome for that write, but must preserve the confirmed file.
  const pending = join(root, "media/inbound/openclaw-staged-example/retirement.bin");
  const retireDuringWrite = async (retire) => {
    const trigger = (phase) =>
      gateway(
        'import {writeFileSync} from "node:fs"; writeFileSync(process.argv[1], "1");',
        "/tmp/" + phase + "-retirement-write",
      );
    await trigger("prepare");
    await expectBytes(
      Buffer.from("initial").toString("hex"),
      "retirement service baseline",
      pending,
    );
    let ended;
    const lease = agent("python3", "-c", await fixture("hold-write.py"), pending).then(
      () => {
        ended = new Error("Write barrier expired before retirement");
      },
      (error) => {
        ended = error;
      },
    );
    const waitForSignal = (state) =>
      until(
        "Harness write barrier " + state,
        async () => {
          if (ended) {
            throw ended;
          }
          const value = await agent("sh", "-c", "cat /tmp/retirement-write 2>/dev/null || true");
          return value === state;
        },
        35,
      );
    await waitForSignal("ready");
    await trigger("arm");
    await waitForSignal("pending");
    if (ended) {
      throw ended;
    }
    // SIGIO means the node's real writable open has reached the Harness.
    // The lease holder exits with the old Pod or its bounded wait.
    const successor = await retire();
    await lease;
    t.diagnostic("Requested retirement during a dispatched File Transfer overwrite.");
    return successor;
  };
  const verifySuccessor = async (replacement) => {
    assert.notEqual(replacement.metadata.uid, harness.metadata.uid);
    await exec(replacement, "agent", "python3", "-c", reconnect, pending, "successor");
    const retained = await exec(
      replacement,
      "agent",
      "node",
      "-e",
      'process.stdout.write(require("node:fs").readFileSync(process.argv[1]).toString("hex"));',
      file,
    );
    assert.equal(retained, changed);
    t.diagnostic("The successor retained the RFC payload and received no retired writes.");
  };
  return { retireDuringWrite, verifySuccessor };
}
