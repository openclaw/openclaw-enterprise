#!/usr/bin/env node
// Per-merge smoke of a real local installation, needing no secrets.
//
//   node scripts/ci/first-agent-smoke.ts images   build the checkout's images
//   node scripts/ci/first-agent-smoke.ts run      install, deploy, chat, stop, start
//   node scripts/ci/first-agent-smoke.ts release-selection <file>  record build selection
//
// `images` builds the controller and runtime images from this checkout (reading
// the hosted image caches when available), adds a private test CA to the
// runtime image's trust store, and publishes both to a local registry, reachable
// on loopback, so Local Setup can select them by digest. `run` starts the
// Kubernetes-only Local Setup with those images, answers api.openai.com from a
// stand-in Responses provider, runs scripts/first-agent.ts for an embedded
// OpenClaw Agent, deploys one dedicated Codex Agent through the API, reads both
// Agents' logs through `occ agent logs`, stops and starts each once, and checks
// that every reported status matches the cluster and a real model turn.
import assert from "node:assert/strict";
import { randomBytes, randomUUID, scryptSync } from "node:crypto";
import { appendFile, readFile, realpath, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultAgentModel } from "../../apps/controller/src/console/agents/starter-model.mts";

import {
  proveControlledChannelProxy,
  readChannelProxyAddress,
} from "./first-agent-smoke/channel-proxy.ts";
import { buildImages, writeReleaseSelection } from "./first-agent-smoke/images.ts";
import { createStepRecorder, log, workDirectory } from "./first-agent-smoke/process.ts";
import {
  apiProcess,
  expectNoRuntimeAuditGrant,
  expectPersistedRuntimeAudit,
  clusterName,
  routeModelProvider,
  setLocalSetupAudit,
  startLocalSetup,
  type SmokeAgent,
  type SmokeStack,
} from "./first-agent-smoke/setup.ts";
import {
  allowAgentAuditRead,
  checkLinkedChat,
  checkHttpTurnAudit,
  chatCodexWithAudit,
  assertAgentToolAudit,
  assertAgentTurnAudit,
  checkCodexWorkspaceFile,
  createCodexAgent,
  deployAgentRevision,
  deployAgent,
  enableEmbeddedFileAuditTool,
  proveEmbeddedFileToolAudit,
  readLogs,
  runFirstAgent,
  stopAgent,
} from "./first-agent-smoke/agents.ts";
import {
  configureSmokeInstallation,
  diagnostics,
  proveRetirement,
  publicReadTurn,
  type RetirementNotices,
} from "./first-agent-smoke/reader.ts";
import { observeChannelProxyWorkspaceReads } from "./first-agent-smoke/workspace-reads.ts";

export {
  STOP_PHASE_TIMEOUT_MS,
  agentStopDiagnostic,
  createStepRecorder,
  modelContainer,
  observeAgentStop,
  run,
  smokeSlotNames,
  waitFor,
  workDirectory,
} from "./first-agent-smoke/process.ts";
export {
  bakeReferences,
  providerImageDockerfile,
  providerImageTag,
  publishPostgresImage,
  registryManifest,
  smokeBakeDefinition,
  smokeImageEnvironment,
} from "./first-agent-smoke/images.ts";
export {
  createApi,
  kubectl,
  routeModelProvider,
  setLocalSetupAudit,
  startLocalSetup,
  watchCluster,
} from "./first-agent-smoke/setup.ts";
export { assertChatReply, stoppedGatewaySummary } from "./first-agent-smoke/agents.ts";
export { clusterEventLines } from "./first-agent-smoke/reader.ts";

const { step, smokeStep, initialAdmissions, timings, writeTimingReport } = createStepRecorder();
const proofResults: string[] = [];
const retirementNotices: RetirementNotices = { completed: 0, rows: [] };

async function readSmokeImageEnvironment(): Promise<NodeJS.ProcessEnv> {
  const contents = await readFile(join(workDirectory, "images.json"), "utf8").catch(
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw error;
    },
  );
  if (contents === undefined) {
    return process.env;
  }
  const saved: unknown = JSON.parse(contents);
  assert.ok(
    saved && typeof saved === "object" && !Array.isArray(saved),
    "Invalid smoke images.json",
  );
  // Replace the entire selection, including any optional settings absent from this build.
  const images: NodeJS.ProcessEnv = {};
  for (const name of [
    "OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER",
    "OCC_DEVELOPMENT_POSTGRES_IMAGE",
    "OCC_DEVELOPMENT_CONTROLLER_IMAGE",
    "OCC_KUBERNETES_RUNTIME_IMAGE",
    "OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY",
    "OCC_FIRST_AGENT_SMOKE_PROVIDER_IMAGE",
  ]) {
    const value: unknown = Reflect.get(saved, name);
    assert.ok(value === undefined || typeof value === "string", `Invalid ${name} in images.json`);
    images[name] = value;
  }
  assert.ok(
    images.OCC_DEVELOPMENT_CONTROLLER_IMAGE && images.OCC_KUBERNETES_RUNTIME_IMAGE,
    "Missing controller or runtime image in images.json",
  );
  return images;
}

async function smoke() {
  const images = await readSmokeImageEnvironment();
  const modelDirectory = images.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY;
  if (!modelDirectory) {
    throw new Error("Run `node scripts/ci/first-agent-smoke.ts images` first.");
  }
  const adminPassword = randomUUID();
  const environment: NodeJS.ProcessEnv & { OCC_DEVELOPMENT_STATE_DIRECTORY: string } = {
    ...process.env,
    ...images,
    OPENCLAW_DEV_PASSWORD: adminPassword,
    OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
    OCC_DEVELOPMENT_CONTROL_PLANE: "kubernetes",
    OCC_DEVELOPMENT_SANDBOX_DRIVER: "none",
    OCC_DEVELOPMENT_CHANNEL_EGRESS: "1",
    OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
    OCC_DEVELOPMENT_STATE_DIRECTORY: join(await realpath(workDirectory), "local-setup"),
    OCC_DEVELOPMENT_KUBERNETES_CLUSTER: clusterName,
    OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "900",
  };
  delete environment.OCC_DEVELOPMENT_SIGN_IN;
  delete environment.OPENAI_API_KEY;
  const installed = await smokeStep("local-setup", () => startLocalSetup(environment)).catch(
    async (error: unknown) => {
      await diagnostics(undefined);
      throw error;
    },
  );
  // No model or Agents exist yet. Report a bridge failure without collecting their logs.
  await step("check the local k3d bridge for channel proxies", () =>
    readChannelProxyAddress(installed.state.cluster),
  );
  const modelCredentials = {
    embedded: `sk-oce-smoke-${randomUUID()}`,
    codex: `sk-oce-smoke-${randomUUID()}`,
    "reader-control": `sk-oce-smoke-${randomUUID()}`,
  };
  const credentialSalt = randomBytes(16);
  const credentialHashes = Object.fromEntries(
    Object.entries(modelCredentials).map(([label, value]) => [
      label,
      scryptSync(value, credentialSalt, 32).toString("hex"),
    ]),
  );
  // Run every audit check to completion so each appears in the timing report.
  async function settleAll(
    operations: readonly (() => Promise<void>)[],
    { sequential = false } = {},
  ) {
    const results: PromiseSettledResult<void>[] = [];
    if (sequential) {
      for (const operation of operations) {
        results.push(...(await Promise.allSettled([operation()])));
      }
    } else {
      results.push(...(await Promise.allSettled(operations.map((operation) => operation()))));
    }
    const errors = results.filter((result) => result.status === "rejected");
    if (errors.length > 0) {
      throw new Error(errors.map(({ reason }) => String(reason)).join("\n"));
    }
  }
  try {
    const agents: SmokeAgent[] = [];
    const setup = Object.assign(installed, { agents });
    const namespaces = (await setup.api("GET", "/namespaces")) as { name: string; id: string }[];
    const namespaceId = namespaces.find(({ name }) => name === "default")?.id;
    const initialized = Object.assign(setup, { namespaceId });
    assert.ok(initialized.namespaceId, "Local Setup created no default Namespace");
    const stack = initialized as SmokeStack;
    // Routing restarts CoreDNS. The reader's Helm upgrade needs DNS to reach PostgreSQL.
    await smokeStep("route-model", () =>
      routeModelProvider(
        stack,
        modelDirectory,
        images.OCC_FIRST_AGENT_SMOKE_PROVIDER_IMAGE || images.OCC_KUBERNETES_RUNTIME_IMAGE,
        {
          credentialLabels: { salt: credentialSalt.toString("hex"), hashes: credentialHashes },
          slackStandIn: true,
        },
      ),
    );
    const reader = await smokeStep("install-reader", async () => {
      const installedReader = await configureSmokeInstallation(stack);
      // Gateway audit ingestion is available only on the chart's private listener.
      const ordinaryAudit = await fetch(new URL("/internal/runtime-audit", stack.origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      await ordinaryAudit.body?.cancel();
      assert.equal(ordinaryAudit.status, 404, "the ordinary API listener exposes audit ingestion");
      return installedReader;
    });
    // Both Codex revisions must enroll after the serving API has started.
    const servingApi = await apiProcess(stack);
    const [embedded, codex, control] = await initialAdmissions({
      embedded: () => runFirstAgent(stack, modelCredentials.embedded),
      codex: () => createCodexAgent(stack, reader, "codex", modelCredentials.codex),
      control: () =>
        createCodexAgent(stack, reader, "reader-control", modelCredentials["reader-control"]),
    });
    const codexReader = await allowAgentAuditRead(stack, codex.agent, adminPassword);
    const embeddedReader = await allowAgentAuditRead(stack, embedded.agent, adminPassword);
    const readCodexAudit = codexReader.readAudit;
    const readEmbeddedAudit = embeddedReader.readAudit;
    let linkedEventId: string | undefined;
    // Both readers modify IAM grants in this Namespace. A concurrent grant can block
    // the other reader's audit requests, so finish each check before starting the next.
    const initialAuditChecks = [
      () =>
        smokeStep("codex-chat", async () => {
          const first = await checkLinkedChat(
            stack,
            codex.agent,
            codex.revisionId,
            codexReader,
            "codex",
          );
          linkedEventId = first.turn.id;
          await checkHttpTurnAudit(stack, codex.agent, codex.revisionId, codexReader, "codex");
          await expectPersistedRuntimeAudit(stack, codex.revisionId, await readCodexAudit());
        }),
      () =>
        smokeStep("embedded-audit", async () => {
          await assertAgentTurnAudit(readEmbeddedAudit, {
            label: embedded.agent.label,
            revisionId: embedded.revisionId,
            runtimeSource: "openclaw",
            model: defaultAgentModel,
          });
          await checkLinkedChat(
            stack,
            embedded.agent,
            embedded.revisionId,
            embeddedReader,
            "openclaw",
          );
          await expectPersistedRuntimeAudit(stack, embedded.revisionId, await readEmbeddedAudit());
        }),
    ];
    await settleAll(initialAuditChecks, { sequential: true });
    await smokeStep("public-read", async () => {
      const previousIds = new Set((await readCodexAudit()).events.map(({ id }) => id));
      await publicReadTurn(stack, codex, reader);
      const events = await assertAgentToolAudit(readCodexAudit, {
        label: codex.agent.label,
        revisionId: codex.revisionId,
        runtimeSource: "codex",
        toolName: "exec",
        previousIds,
        expected: "admitted-success",
      });
      const audit = JSON.stringify(events);
      assert.ok(!audit.includes(reader.marker), "command audit disclosed the tool output");
      assert.ok(
        !audit.includes("/repos/example/public-project/pulls/27"),
        "command audit disclosed its arguments",
      );
      await expectPersistedRuntimeAudit(stack, codex.revisionId, await readCodexAudit());
    });
    await smokeStep("agent-logs", () =>
      Promise.all([
        readLogs(stack, embedded.agent, "gateway"),
        readLogs(stack, codex.agent, "gateway"),
        readLogs(stack, codex.agent, "agent"),
      ]),
    );
    const retiredRevision = await smokeStep("reader-retirement", () =>
      proveRetirement(stack, codex, control, reader, proofResults, retirementNotices),
    );
    const workspaceBeforeStop = `<!-- First Agent Smoke before stop ${randomUUID()} -->\n`;
    await step("write and read Codex workspace before stop", () =>
      checkCodexWorkspaceFile(stack, codex.agent, workspaceBeforeStop, { write: true }),
    );
    await smokeStep("stop-agents", async () => {
      await Promise.all([stopAgent(stack, embedded.agent), stopAgent(stack, codex.agent)]);
      for (const revisionId of [embedded.revisionId, codex.revisionId, retiredRevision]) {
        await expectNoRuntimeAuditGrant(stack, revisionId);
      }
    });
    const workspaceAfterStart = `<!-- First Agent Smoke after start ${randomUUID()} -->\n`;
    const strictRevision = await embeddedReader.withCapture(async () => {
      const [embeddedRevision, codexRevision] = await smokeStep("start-agents", async () => {
        await enableEmbeddedFileAuditTool(stack, embedded.agent);
        return Promise.all([
          deployAgent(stack, embedded.agent),
          deployAgentRevision(stack, codex.agent),
        ]);
      });
      assert.notEqual(embeddedRevision, embedded.revisionId, "start must admit a new revision");
      assert.ok(codexRevision.id !== retiredRevision, "Codex start must admit a new revision");
      // Read the previous edit before writing again so a fresh workspace cannot pass.
      await step("read saved Codex workspace after start", () =>
        checkCodexWorkspaceFile(stack, codex.agent, workspaceBeforeStop),
      );

      await step("write and read Codex workspace after start", () =>
        checkCodexWorkspaceFile(stack, codex.agent, workspaceAfterStart, { write: true }),
      );
      await smokeStep("chat-after-start", async () => {
        await settleAll([
          async () => {
            await checkHttpTurnAudit(
              stack,
              embedded.agent,
              embeddedRevision,
              embeddedReader,
              "embedded-openclaw",
              { capture: true },
            );
            await proveEmbeddedFileToolAudit(
              stack,
              embedded.agent,
              embeddedRevision,
              embeddedReader,
              ["admitted-success", "admitted-failure"],
              true,
            );
          },
          async () => {
            await chatCodexWithAudit(
              stack,
              codex.agent,
              codexRevision,
              codexReader,
              "codex-after-stop",
            );
            if (linkedEventId) {
              // A serving replacement must never supply history for its predecessor's audit event.
              await assert.rejects(codexReader.readMessage(linkedEventId), /HTTP 404$/);
            }
            await expectPersistedRuntimeAudit(stack, codexRevision.id, await readCodexAudit());
          },
        ]);
        // withDelayedToolAudit alters occ.audit_events; run it only after Codex writes settle.
        await proveEmbeddedFileToolAudit(
          stack,
          embedded.agent,
          embeddedRevision,
          embeddedReader,
          ["admission-refused"],
          true,
        );
        await expectPersistedRuntimeAudit(stack, embeddedRevision, await readEmbeddedAudit());
      });
      return embeddedRevision;
    });
    assert.deepEqual(await apiProcess(stack), servingApi, "the API restarted during enrollment");
    const controlWorkspace = `<!-- First Agent Smoke channel proxy control ${randomUUID()} -->\n`;
    const controlWorkspaceDuringMove = `<!-- First Agent Smoke during peer move ${randomUUID()} -->\n`;
    await step("write and read the control Agent's workspace before channel setup", () =>
      checkCodexWorkspaceFile(stack, control.agent, controlWorkspace, { write: true }),
    );
    const workspaceReads = observeChannelProxyWorkspaceReads(
      smokeStep,
      stack,
      { agent: codex.agent, savedEdit: workspaceAfterStart },
      {
        agent: control.agent,
        savedEdit: controlWorkspace,
        replacementEdit: controlWorkspaceDuringMove,
      },
    );
    await smokeStep("controlled-channel-proxy", async () => {
      await codexReader.withCapture(() =>
        proveControlledChannelProxy(
          stack,
          [codex, control],
          modelDirectory,
          workspaceReads,
          codexReader,
        ),
      );
      workspaceReads.assertComplete();
    });
    await step("opt in to async tool audit and deploy a new embedded revision", async () => {
      await setLocalSetupAudit(stack, true, undefined, undefined, "async");
      // The running revision must still refuse a tool when its required write fails.
      await proveEmbeddedFileToolAudit(stack, embedded.agent, strictRevision, embeddedReader, [
        "admission-refused",
      ]);
      await embeddedReader.withCapture(async () => {
        const next = await deployAgent(stack, embedded.agent);
        assert.notEqual(next, strictRevision);
        await proveEmbeddedFileToolAudit(
          stack,
          embedded.agent,
          next,
          embeddedReader,
          ["async-success"],
          true,
        );
        await expectPersistedRuntimeAudit(stack, next, await readEmbeddedAudit());
      });
    });
  } catch (error) {
    await diagnostics(installed);
    throw error;
  }
}

async function summarize() {
  const lines = ["| Step | Seconds | Result |", "| --- | ---: | --- |"];
  for (const { name, seconds, status } of timings) {
    lines.push(`| ${name} | ${seconds} | ${status} |`);
  }
  for (const proof of proofResults) {
    lines.push("", `Public reader: ${proof}`);
  }
  try {
    const disk = await statfs("/");
    lines.push("", `Free disk: ${Math.round((disk.bavail * disk.bsize) / 1024 ** 3)} GiB`);
  } catch {
    // Informational only.
  }
  log(`\n${lines.join("\n")}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(
      process.env.GITHUB_STEP_SUMMARY,
      `### First Agent smoke\n\n${lines.join("\n")}\n`,
    );
  }
}

async function writeRetirementNoticeOutput() {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) {
    return;
  }
  const phase = timings.find(({ phase }) => phase === "reader-retirement");
  try {
    const output = { status: phase?.status ?? "unreached", ...retirementNotices };
    await appendFile(outputPath, `retirement-notices=${JSON.stringify(output)}\n`);
  } catch {
    // The job's notice check is advisory.
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  try {
    if (command === "release-selection") {
      await writeReleaseSelection(process.argv[3]);
    } else if (command === "images" || command === "prepared-git-images") {
      await buildImages(step, { preparedGit: command === "prepared-git-images" });
    } else if (command === "run") {
      await smoke();
    } else {
      throw new Error(
        "Usage: node scripts/ci/first-agent-smoke.ts images|prepared-git-images|run|release-selection <file>",
      );
    }
  } catch (error) {
    const failure = error as Error;
    process.stderr.write(`first-agent-smoke: ${failure.stack ?? failure.message}\n`);
    process.exitCode = 1;
  } finally {
    try {
      if (command !== "release-selection") {
        await summarize();
      }
    } finally {
      if (command === "run" && process.env.GITHUB_ACTIONS === "true") {
        if (process.env.RUNNER_TEMP) {
          await writeTimingReport(process.env.RUNNER_TEMP);
        }
        await writeRetirementNoticeOutput();
      }
    }
  }
}
