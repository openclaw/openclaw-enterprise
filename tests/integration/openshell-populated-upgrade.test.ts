import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { asRecord } from "../../packages/utils/src/index.ts";
import { importUpgradeController } from "../helpers/import-upgrade-controller.ts";
import { installedGatewayRpc } from "../helpers/installed-gateway-rpc.ts";
import { nativeWorkerHistoryEvidence } from "../helpers/native-worker-history-proof.ts";
import {
  applyPopulatedControllerUpgrade,
  recordUpgradeFailure,
} from "../helpers/populated-openshell-controller-upgrade.ts";
import * as Qa from "../helpers/qa-installation.mjs";
import { waitFor } from "../helpers/qa-wait.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

function input(key: string) {
  const value = process.env[key];
  assert.ok(value, `Set ${key} for the selected populated upgrade rehearsal`);
  return value;
}

type Fixture = Awaited<ReturnType<typeof Qa.createQaInstallation>>;
type Agent = Awaited<ReturnType<typeof Qa.createQaAgent>>;

// A new session after the upgrade never receives the marker in a prompt.
// Only messages from this particular live run can satisfy the assertion.
async function agentTurn(
  fixture: Fixture,
  agent: Agent,
  progress: { phase: string },
  operation: "write" | "read",
  command: string,
  instruction: string,
  expected: string,
) {
  progress.phase = `send-workspace-${operation}`;
  const rpc = installedGatewayRpc(
    async (script) => (await fixture.execRole(agent, "gateway", ["node", "-e", script])).stdout,
    30_000,
  );
  const message = `Use exec to run this exact command on the OpenClaw worker:\n${command}\n${instruction}`;
  const sessionKey = `agent:main:upgrade-${randomUUID()}`;
  const { runId } =
    asRecord(await rpc.call("chat.send", { sessionKey, message, idempotencyKey: randomUUID() })) ??
    {};
  assert.ok(typeof runId === "string" && runId);
  progress.phase = `wait-for-workspace-${operation}`;
  await waitFor(
    "OpenShell Agent to finish the submitted turn",
    async () => {
      const result = asRecord(await rpc.call("agent.wait", { runId, timeoutMs: 10_000 }));
      if (result?.status === "timeout" && result.endedAt === undefined) {
        return false;
      }
      assert.equal(result?.status, "ok");
      return true;
    },
    600_000,
  );
  progress.phase = `verify-workspace-${operation}-reply`;
  await waitFor(
    "the submitted turn's exact final reply",
    async () => {
      const history = asRecord(await rpc.readAvailableHistory(sessionKey, 100));
      if (!history) {
        return false;
      }
      const proof = nativeWorkerHistoryEvidence({
        messages: history.messages,
        runId,
        marker: expected,
        command,
        toolPrefix: "OCE_WORKSPACE=",
      });
      return (
        proof.tool &&
        proof.output?.trim() === `OCE_WORKSPACE=${expected}` &&
        proof.final &&
        proof.messages.filter((row) => row.role === "assistant").at(-1) === proof.final
      );
    },
    45_000,
  );
}

test(
  "A populated OpenShell Agent retains its workspace across a Helm controller upgrade",
  {
    skip:
      process.env.OCC_TEST_OPENSHELL_POPULATED_UPGRADE !== "1" &&
      "requires the scheduled two-controller OpenShell rehearsal",
    timeout: 5_400_000,
  },
  async (t) => {
    const evidence = input("OCC_TEST_UPGRADE_EVIDENCE");
    const progress = { phase: "check-inputs" };
    t.after(async () => {
      if (!t.passed) {
        await recordUpgradeFailure(evidence, progress.phase);
      }
    });
    const incumbentRoot = input("OCC_TEST_UPGRADE_INCUMBENT_SOURCE");
    const incumbentImage = input("OCC_TEST_UPGRADE_INCUMBENT_IMAGE");
    const candidateImage = input("OCC_TEST_UPGRADE_CANDIDATE_IMAGE");
    const runtimeImage = input("OCC_TEST_UPGRADE_RUNTIME_IMAGE");
    input("OCC_TEST_QA_OPENAI_KEY_FILE");
    input("OCC_TEST_QA_OPENAI_MODEL");
    const started = Date.now();
    progress.phase = "install";
    // Local Setup runs the previous release's installer, chart and CLI against its
    // source-matched controller/runtime pair. It owns cleanup of this unique k3d cluster.
    process.env.OCC_TEST_QA_CONTROLLER_IMAGE = incumbentImage;
    process.env.OCC_TEST_QA_RUNTIME_IMAGE = runtimeImage;
    const privateArtifacts = await temporaryDirectory(t, "openshell-upgrade-fixture-");
    const f = await Qa.createQaInstallation(t, "kubernetes", privateArtifacts, {
      sandboxDriver: "openshell",
      launcherRepository: incumbentRoot,
      imageRegistryContainer: `oce-quickstart-images-${input("GITHUB_RUN_ID")}-${input("GITHUB_RUN_ATTEMPT")}`,
      repositoryInputs: false,
    });
    const fields = asRecord(f)!;
    const namespace = asRecord(fields.state)?.platformNamespace;
    const installationId = asRecord(fields.installation)?.id;
    const ca = fields.browserCA;
    assert.ok(
      typeof namespace === "string" && typeof installationId === "string" && typeof ca === "string",
    );
    progress.phase = "import-controller";
    await importUpgradeController(f.cluster, candidateImage);
    progress.phase = "prepare-presets";
    const presets = fields.presets;
    if (
      !Array.isArray(presets) ||
      !presets.some((preset) => asRecord(preset)?.name === "Standard OpenClaw")
    ) {
      await Qa.prepareQaBundledPresets(f);
      await Qa.loadQaPresets(f);
    }
    const drivers = asRecord(asRecord(fields.configuration)?.drivers);
    const sandboxId = asRecord(drivers?.sandbox)?.id;
    assert.ok(typeof sandboxId === "string" && sandboxId);
    progress.phase = "prepare-plugins";
    const plugins = drivers?.plugin;
    if (
      !Array.isArray(plugins) ||
      !plugins.some((driver) => asRecord(driver)?.id === "occ-plugin")
    ) {
      await Qa.prepareQaPluginCatalogs(f);
    }
    progress.phase = "create-agent";
    const agent = await Qa.createQaAgent(f, "OpenClaw", undefined, "-upgrade", {
      httpChat: true,
    });
    progress.phase = "check-initial-revision";
    const route = `/namespaces/${agent.namespaceId}/agents/${agent.id}`;
    const active = await f.api("GET", route);
    const revisionId = agent.revision.id;
    assert.equal(active.executionMode, "dedicated");
    assert.equal(active.activeRevisionId, revisionId);
    async function savedRevision() {
      const revision = await f.api("GET", `${route}/revisions/${revisionId}`);
      assert.equal(revision.id, revisionId);
      assert.equal(revision.agentId, agent.id);
      assert.equal(revision.namespaceId, agent.namespaceId);
      assert.equal(revision.sandboxDriverId, sandboxId);
      assert.ok(revision.configurationId && revision.configurationGeneration);
      return {
        configurationId: revision.configurationId,
        generation: revision.configurationGeneration,
      };
    }
    const saved = await savedRevision();

    // Observe the OpenShell-owned Harness and the supplier Gateway independently
    // of the controller's saved records. Only the OCC controller image changes.
    async function workloadImages() {
      const pod = await Qa.managedQaHarnessPod(f, agent);
      const worker = pod.spec.containers.find(
        (container: { name: string }) => container.name === "agent",
      );
      const gateway = await f.resource("statefulset", "openshell-gateway", namespace);
      const images = gateway.spec.template.spec.containers.map(
        (container: { image: string }) => container.image,
      );
      assert.ok(images.length > 0);
      assert.equal(worker?.image, runtimeImage);
      return { runtime: worker.image, openShellGateway: images };
    }
    progress.phase = "check-initial-workloads";
    const images = await workloadImages();
    const file = route + "/workspace/files/USER.md";
    const marker = `UPGRADE_${randomUUID()}`;
    const witnessPath = "/sandbox/oce/workspace/.oce-upgrade-read-check";
    await agentTurn(
      f,
      agent,
      progress,
      "write",
      `node -e 'const fs=require("node:fs"); fs.writeFileSync("/sandbox/oce/workspace/USER.md", "${marker}\\n"); fs.writeFileSync("${witnessPath}", require("node:crypto").randomUUID(), {flag:"wx"}); console.log("OCE_WORKSPACE=SAVED")'`,
      "After the command succeeds reply with only SAVED.",
      "SAVED",
    );
    progress.phase = "verify-workspace-before-upgrade";
    assert.equal((await f.api("GET", file)).content.trim(), marker);

    // USER.md can enter model context. This second value exists only on the actual
    // workspace volume, and its contents never enter either prompt.
    progress.phase = "read-workspace-witness";
    const worker = await Qa.managedQaHarnessPod(f, agent);
    const witness = (
      await f.kubectl(
        "-n",
        worker.metadata.namespace,
        "exec",
        worker.metadata.name,
        "-c",
        "agent",
        "--",
        "node",
        "-e",
        `process.stdout.write(require("node:fs").readFileSync("${witnessPath}", "utf8"))`,
      )
    ).trim();
    assert.match(witness, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    progress.phase = "upgrade-controller";
    const upgradeStarted = Date.now();
    await applyPopulatedControllerUpgrade({
      receiptDirectory: evidence,
      kubeconfig: join(f.stateDirectory, "kubeconfig"),
      context: `k3d-${f.cluster}`,
      namespace,
      url: f.consoleUrl,
      ca,
      serviceKeyFile: join(f.stateDirectory, "initial-admin-service-key.json"),
      installationId,
      incumbentImage,
      candidateImage,
    });
    const upgradeMs = Date.now() - upgradeStarted;
    progress.phase = "verify-installation";
    assert.equal((await f.api("GET", "/installation")).id, installationId);
    progress.phase = "verify-revision";
    assert.equal((await f.api("GET", route)).activeRevisionId, revisionId);
    assert.deepEqual(await savedRevision(), saved);
    progress.phase = "verify-workloads";
    assert.deepEqual(await workloadImages(), images);
    progress.phase = "verify-workspace-after-upgrade";
    // USER.md can also appear in model context. Read the actual workspace
    // through the new API before checking that the Agent can answer a fresh turn.
    assert.equal((await f.api("GET", file)).content.trim(), marker);
    await agentTurn(
      f,
      agent,
      progress,
      "read",
      `node -e 'const fs=require("node:fs"); console.log("OCE_WORKSPACE=" + fs.readFileSync("/sandbox/oce/workspace/USER.md","utf8").trim() + ":" + fs.readFileSync("${witnessPath}","utf8"))'`,
      "Reply with only the value after OCE_WORKSPACE= from the command output.",
      `${marker}:${witness}`,
    );
    progress.phase = "write-success-receipt";
    await writeFile(
      join(evidence, "upgrade.json"),
      JSON.stringify(
        {
          upgradeMs,
          elapsedMs: Date.now() - started,
          workspaceMarkerVerified: true,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600, flag: "wx" },
    );
  },
);
