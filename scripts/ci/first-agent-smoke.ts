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

import { proveControlledChannelProxy } from "./first-agent-smoke/channel-proxy.ts";
import { buildImages, writeReleaseSelection } from "./first-agent-smoke/images.ts";
import { createStepRecorder, log, workDirectory } from "./first-agent-smoke/process.ts";
import {
  apiProcess,
  expectNoRuntimeAuditGrant,
  runtimeAuditRowCount,
  expectPersistedRuntimeAudit,
  checkMessageDisclosure,
  checkHistoricalAuditMessage,
  checkPostgresOutage,
  clusterName,
  routeModelProvider,
  setLocalSetupAudit,
  startLocalSetup,
  type LocalSetup,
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
  chatTurn,
  checkCodexWorkspaceFile,
  createCodexAgent,
  deployAgentRevision,
  deployAgent,
  enableEmbeddedFileAuditTool,
  proveCodexAuditInterruptions,
  proveEmbeddedFileToolAudit,
  proveEmbeddedProtocols,
  proveEmbeddedRetries,
  proveRuntimeAuditQueueFull,
  proveRuntimeAuditAgentCapacity,
  readLogs,
  runFirstAgent,
  startAuditSwitchChat,
  stopAgent,
  waitForAuditMode,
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

async function smoke() {
  if (!process.env.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY) {
    try {
      const images: unknown = JSON.parse(
        await readFile(join(workDirectory, "images.json"), "utf8"),
      );
      Object.assign(process.env, images);
    } catch {
      throw new Error("Run `node scripts/ci/first-agent-smoke.ts images` first.");
    }
  }
  const modelDirectory = process.env.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY;
  const adminPassword = randomUUID();
  const environment: NodeJS.ProcessEnv & { OCC_DEVELOPMENT_STATE_DIRECTORY: string } = {
    ...process.env,
    OPENCLAW_DEV_PASSWORD: adminPassword,
    OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
    OCC_DEVELOPMENT_CONTROL_PLANE: "kubernetes",
    OCC_DEVELOPMENT_SANDBOX_DRIVER: "none",
    OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
    OCC_DEVELOPMENT_STATE_DIRECTORY: join(await realpath(workDirectory), "local-setup"),
    OCC_DEVELOPMENT_KUBERNETES_CLUSTER: clusterName,
    OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "900",
  };
  delete environment.OCC_DEVELOPMENT_SIGN_IN;
  delete environment.OPENAI_API_KEY;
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
  let diagnosticStack: (LocalSetup & Partial<SmokeStack>) | undefined;
  const auditFailures: string[] = [];
  // Keep a failed audit phase visible in the timing report. Finish every
  // independent check before stopping Agents or changing the audit setting.
  async function auditStep(
    phase: Parameters<typeof smokeStep>[0],
    ...checks: (() => Promise<void>)[]
  ) {
    try {
      await smokeStep(phase, async () => {
        const results = await Promise.allSettled(checks.map((check) => check()));
        const errors = results.filter((result) => result.status === "rejected");
        if (errors.length > 0) {
          throw new Error(errors.map(({ reason }) => String(reason)).join("\n"));
        }
      });
    } catch (error) {
      const message = `${phase}: ${String(error)}`;
      log(message);
      auditFailures.push(message);
    }
  }
  try {
    const installed = await smokeStep("local-setup", () => startLocalSetup(environment));
    diagnosticStack = installed;
    const agents: SmokeAgent[] = [];
    const setup = Object.assign(installed, { agents });
    const namespaces = (await setup.api("GET", "/namespaces")) as { name: string; id: string }[];
    const namespaceId = namespaces.find(({ name }) => name === "default")?.id;
    const initialized = Object.assign(setup, { namespaceId });
    assert.ok(initialized.namespaceId, "Local Setup created no default Namespace");
    const stack = initialized as SmokeStack;
    const [reader] = await Promise.all([
      smokeStep("install-reader", async () => {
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
        assert.equal(
          ordinaryAudit.status,
          404,
          "the ordinary API listener exposes audit ingestion",
        );
        return installedReader;
      }),
      smokeStep("route-model", () =>
        routeModelProvider(
          stack,
          modelDirectory,
          process.env.OCC_FIRST_AGENT_SMOKE_PROVIDER_IMAGE ||
            process.env.OCC_KUBERNETES_RUNTIME_IMAGE,
          {
            credentialLabels: { salt: credentialSalt.toString("hex"), hashes: credentialHashes },
            slackStandIn: true,
            auditFailures: true,
          },
        ),
      ),
    ]);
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
    await Promise.all([
      auditStep("codex-chat", async () => {
        const first = await checkLinkedChat(
          stack,
          codex.agent,
          codex.revisionId,
          codexReader,
          "codex",
        );
        linkedEventId = first.turn.id;
        await checkMessageDisclosure(stack, linkedEventId, first.text, codexReader.readMessage);
        await checkHistoricalAuditMessage(
          stack,
          linkedEventId,
          first.text,
          codexReader.readMessage,
        );
        await checkHttpTurnAudit(stack, codex.agent, codex.revisionId, codexReader, "codex");
        await expectPersistedRuntimeAudit(stack, codex.revisionId, await readCodexAudit());
      }),
      auditStep("embedded-audit", async () => {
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
    ]);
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
    const retiredRevision = await smokeStep("reader-retirement", () =>
      proveRetirement(stack, codex, control, reader, proofResults, retirementNotices),
    );
    await smokeStep("agent-logs", () =>
      Promise.all([
        readLogs(stack, embedded.agent, "gateway"),
        readLogs(stack, codex.agent, "gateway"),
        readLogs(stack, codex.agent, "agent"),
      ]),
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
    const workspaceAfterStart = `<!-- First Agent Smoke after start ${randomUUID()} -->\n`;
    await step("write and read Codex workspace after start", () =>
      checkCodexWorkspaceFile(stack, codex.agent, workspaceAfterStart, { write: true }),
    );
    await auditStep(
      "chat-after-start",
      async () => {
        await checkHttpTurnAudit(
          stack,
          embedded.agent,
          embeddedRevision,
          embeddedReader,
          "embedded-openclaw",
        );
        await proveEmbeddedFileToolAudit(stack, embedded.agent, embeddedRevision, embeddedReader);
        await proveEmbeddedRetries(stack, embedded.agent, embeddedRevision, readEmbeddedAudit);
        await expectPersistedRuntimeAudit(stack, embeddedRevision, await readEmbeddedAudit());
      },
      async () => {
        await chatCodexWithAudit(
          stack,
          codex.agent,
          codexRevision,
          readCodexAudit,
          "codex-after-stop",
        );
        if (linkedEventId) {
          // A serving replacement must never supply history for its predecessor's audit event.
          await assert.rejects(codexReader.readMessage(linkedEventId), /HTTP 404$/);
        }
        await expectPersistedRuntimeAudit(stack, codexRevision.id, await readCodexAudit());
      },
    );
    assert.deepEqual(await apiProcess(stack), servingApi, "the API restarted during enrollment");
    await auditStep("codex-audit-interruptions", async () => {
      await proveCodexAuditInterruptions(stack, codex.agent, codexRevision.id, readCodexAudit);
      assert.deepEqual(
        await apiProcess(stack),
        servingApi,
        "the API restarted during Gateway recovery",
      );
    });
    await smokeStep("audit-switch", async () => {
      const chats = await Promise.all([
        startAuditSwitchChat(
          stack,
          embedded.agent,
          embeddedRevision,
          embeddedReader,
          "embedded-openclaw",
        ),
        startAuditSwitchChat(stack, codex.agent, codexRevision.id, codexReader, "codex"),
      ]);
      await stopAgent(stack, control.agent);
      await setLocalSetupAudit(stack, false);
      await Promise.all(chats.map((chat) => chat.whileDisabled()));

      // The control Agent starts its new revision while logging is off.
      const revisionId = await deployAgent(stack, control.agent);
      await chatTurn(stack, control.agent, revisionId);
      assert.equal(await runtimeAuditRowCount(stack, revisionId), "0");
      await setLocalSetupAudit(stack, true);
      await Promise.all(chats.map((chat) => chat.afterEnable()));
      const controlReader = await allowAgentAuditRead(stack, control.agent, adminPassword);
      await waitForAuditMode(stack, control.agent, revisionId, "codex", true);
      await chatCodexWithAudit(stack, control.agent, revisionId, controlReader.readAudit);
    });
    await smokeStep("http-chat-audit-recovery", () =>
      checkPostgresOutage(stack, embedded.agent, embeddedRevision),
    );
    await smokeStep("runtime-audit-queue-full", () =>
      proveRuntimeAuditQueueFull(stack, embedded.agent, embeddedRevision),
    );
    const protocolRevision = await smokeStep("embedded-model-protocol-audit", () =>
      proveEmbeddedProtocols(stack, embedded.agent, readEmbeddedAudit),
    );
    await smokeStep("runtime-audit-agent-capacity", () =>
      proveRuntimeAuditAgentCapacity(stack, embedded.agent, protocolRevision, embeddedReader),
    );
    assert.equal(auditFailures.length, 0, auditFailures.join("\n"));
    assert.ok(modelDirectory, "First Agent smoke has no controlled provider directory");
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
      await proveControlledChannelProxy(
        stack,
        [codex, control],
        modelDirectory,
        workspaceReads.step,
      );
      workspaceReads.assertComplete();
    });
  } catch (error) {
    await diagnostics(diagnosticStack);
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
