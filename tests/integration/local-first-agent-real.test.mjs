import { setLocalSetupAudit } from "../../scripts/ci/first-agent-smoke/setup.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { selectFirstAgentModel, verifyFirstAgentModel } from "../../scripts/first-agent-model.ts";
import {
  allowAgentAuditRead,
  assertAgentAuditMessage,
  assertAgentTurnAudit,
  checkHttpTurnAudit,
} from "../../scripts/ci/first-agent-smoke/agents.ts";
import {
  apiProcess,
  createApi,
  expectPersistedRuntimeAudit,
  signInConsole,
} from "../../scripts/ci/first-agent-smoke/setup.ts";
import { waitFor } from "../../scripts/ci/first-agent-smoke/process.ts";
import {
  RUNTIME_AUDIT_ACTIONS,
  WORKSPACE_DEFAULTS,
  WORKSPACE_DEFAULTS_ID,
} from "../../packages/contracts/src/index.ts";
import { sanitizeRuntimeLogChunk } from "../../packages/occ/src/runtime-logs/sanitize.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import {
  assertManagedHarnessBinding,
  managedHarnessPodSelector,
} from "../helpers/openshell-kubernetes-real.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import {
  failNativeProvisioningDeadline,
  runtimeLogSources,
  waitForNativeProvisioning,
  waitForNativeRedeploy,
} from "../helpers/local-first-agent-native-diagnostics.ts";
import {
  assertNativeWorkerProofInController,
  nativeFirstAgentProofTimeout,
} from "../helpers/local-first-agent-native.mjs";
import { localOpenShellGatewayIdentity } from "../helpers/local-openshell-gateway.ts";
import {
  localFirstAgentStack,
  ownFirstAgentWork,
  measureFirstAgentStage,
  withoutModelCredentials,
} from "../helpers/local-first-agent-stack.mjs";
import {
  recordFirstAgentPodTiming,
  sampleFirstAgentCapacity,
} from "../helpers/local-first-agent-profile.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { verifyFirstAgentSandboxPolicy } from "../helpers/first-agent-sandbox-policy.ts";
import { registerNativeTerminalFailureCases } from "./local-first-agent-native-failure-cases.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const firstAgentScript = fileURLToPath(new URL("../../scripts/first-agent.ts", import.meta.url));
const selected = process.env.OCC_TEST_LOCAL_FIRST_AGENT_REAL === "1";
const selectedHarness = process.env.OCC_TEST_LOCAL_FIRST_AGENT_HARNESS ?? "openclaw";
assert.match(selectedHarness, /^(?:openclaw|codex)$/);
const selectedSandboxDriver = process.env.OCC_TEST_LOCAL_FIRST_AGENT_SANDBOX_DRIVER ?? "none";
assert.match(selectedSandboxDriver, /^(?:none|openshell)$/);
const selectedControlUi = process.env.OCC_TEST_LOCAL_FIRST_AGENT_CONTROL_UI === "1";
if (selectedSandboxDriver === "openshell") {
  assert.equal(selectedHarness, "codex", "OpenShell first-Agent proof requires dedicated Codex.");
}
if (selectedControlUi) {
  assert.equal(selectedSandboxDriver, "openshell");
  assert.equal(process.env.OCC_TEST_LOCAL_FIRST_AGENT_CONTROL_PLANE, "compose");
}
const execFileAsync = promisify(execFile);
const maxOutputLength = 32_768;
const commandTimeout = 30 * 60_000;
const refusalTimeout = 2 * 60_000;
const stackLifecycleTimeout = 25 * 60_000;
const nativeSetupExpiryTimeout = 11 * 60_000;
const credentialVariable = "OPENAI_API_KEY";
const sensitiveValues = new Set(
  [
    process.env.OPENAI_API_KEY,
    process.env.CODEX_ACCESS_TOKEN,
    process.env.OCC_TEST_FIRST_AGENT_TRACE_ADMIN_PASSWORD,
  ].filter(Boolean),
);

function redact(output) {
  for (const value of sensitiveValues) {
    output = output.replaceAll(value, "[redacted]");
  }
  return output;
}

function runFirstAgent({
  name,
  prompt,
  replaceKey = false,
  allowFailure = false,
  forbiddenOutput,
  env,
  signal,
  timeout = commandTimeout,
  harness = selectedHarness,
  controlUi = selectedControlUi,
}) {
  const args = [firstAgentScript, name, "--harness", harness];
  if (selectedSandboxDriver === "none") {
    args.push("--development");
  }
  if (controlUi) {
    args.push("--control-ui");
  }
  if (prompt !== undefined) {
    args.push("--prompt", prompt);
  }
  if (replaceKey) {
    args.push("--replace-key");
  }
  const captureLength =
    maxOutputLength + Math.max(0, ...[...sensitiveValues].map((value) => value.length));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let containedForbiddenOutput = false;
    let forceKill;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (forbiddenOutput && stdout.includes(forbiddenOutput)) {
        containedForbiddenOutput = true;
      }
      stdout = stdout.slice(-captureLength);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (forbiddenOutput && stderr.includes(forbiddenOutput)) {
        containedForbiddenOutput = true;
      }
      stderr = stderr.slice(-captureLength);
    });

    const abort = () => child.kill("SIGKILL");
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener("abort", abort, { once: true });
    }

    const commandTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      forceKill.unref();
    }, timeout);
    commandTimer.unref();

    function finish() {
      clearTimeout(commandTimer);
      clearTimeout(forceKill);
      signal.removeEventListener("abort", abort);
    }

    child.once("error", (error) => {
      finish();
      reject(new Error(`Could not start the first-Agent command: ${redact(error.message)}`));
    });
    child.once("close", (code, childSignal) => {
      finish();
      const output = {
        stdout: redact(stdout).slice(-maxOutputLength),
        stderr: redact(stderr).slice(-maxOutputLength),
        exitCode: code,
        containedForbiddenOutput,
      };
      if (timedOut || code === null || (!allowFailure && code !== 0)) {
        const cause = timedOut ? "timed out" : `exited ${code ?? childSignal}`;
        reject(new Error(`First-Agent command ${cause}.\n${output.stdout}\n${output.stderr}`));
        return;
      }
      resolve(output);
    });
  });
}

function readResult({ stdout, stderr }, expectedReply, { apiOrigin, browserOrigin }) {
  const diagnostic = `First-Agent command output:\n${stdout}\n${stderr}`;
  const agent = /^Agent ID: (agt_[A-Za-z0-9_-]+)\r?$/m.exec(stdout);
  const revision = /^Revision: (rev_[A-Za-z0-9_-]+)\r?$/m.exec(stdout);
  const harness = /^Harness: (openclaw|codex)\r?$/m.exec(stdout);
  const model = /^Model: ((?:openai|codex)\/[A-Za-z0-9._-]+)\r?$/m.exec(stdout);
  const proof = /^Model response verified: (FIRST_AGENT_[A-Fa-f0-9-]+)\r?$/m.exec(stdout);
  const consoleLine = /^Console: ([^\r\n]+)\r?$/m.exec(stdout);
  const controlUiLine = /^Control UI: ([^\r\n]+)\r?$/m.exec(stdout);
  const replyHeading = /(?:^|\n)Agent response:\r?\n/.exec(stdout);

  assert.ok(agent, `Missing Agent ID.\n${diagnostic}`);
  assert.equal(harness?.[1], selectedHarness, `Unexpected Harness.\n${diagnostic}`);
  assert.ok(revision, `Missing revision.\n${diagnostic}`);
  assert.ok(model, `Missing selected model.\n${diagnostic}`);
  assert.ok(proof, `Missing generated model verification nonce.\n${diagnostic}`);
  assert.ok(consoleLine, `Missing Console URL.\n${diagnostic}`);
  if (expectedReply === undefined) {
    assert.equal(replyHeading, null, "Nonce-only reuse must not issue a custom prompt");
  } else {
    assert.ok(replyHeading, `Missing custom model reply.\n${diagnostic}`);
    const reply = stdout.slice(replyHeading.index + replyHeading[0].length).replace(/\r?\n$/, "");
    assert.equal(reply, expectedReply, diagnostic);
  }

  let consoleUrl;
  try {
    consoleUrl = new URL(consoleLine[1]);
  } catch {
    throw new Error("First-Agent command returned an invalid Console URL.");
  }
  assert.equal(consoleUrl.origin, browserOrigin ?? apiOrigin);
  assert.equal(consoleUrl.protocol, browserOrigin === undefined ? "http:" : "https:");
  assert.ok(!consoleUrl.username && !consoleUrl.password && !consoleUrl.hash);
  assert.ok(
    consoleUrl.pathname === `/console/agents/${agent[1]}`,
    "The Console URL must identify the returned Agent",
  );
  const namespaces = consoleUrl.searchParams.getAll("namespace");
  assert.ok(
    namespaces.length === 1 && /^ns_[A-Za-z0-9_-]+$/.test(namespaces[0]),
    "The Console URL must identify one Namespace",
  );
  let controlUiOrigin;
  if (selectedControlUi) {
    assert.ok(controlUiLine, `Missing Control UI URL.\n${diagnostic}`);
    controlUiOrigin = new URL(controlUiLine[1]).origin;
    assert.equal(new URL(controlUiLine[1]).pathname, "/");
    assert.equal(new URL(controlUiOrigin).protocol, "https:");
  } else {
    assert.equal(controlUiLine, null, `Unexpected Control UI URL.\n${diagnostic}`);
  }
  return {
    identity: { agentId: agent[1], revisionId: revision[1] },
    proofNonce: proof[1],
    model: model[1],
    origin: apiOrigin,
    controlUiOrigin,
    namespaceId: namespaces[0],
  };
}

async function readPrivateJson(path, label) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    throw new Error(`Could not read ${label}.`);
  }
}

async function readKubernetes({ stateDirectory, cluster, env }, args, label, output, signal) {
  const environment = { ...env };
  delete environment.OPENAI_API_KEY;
  delete environment.OPENAI_API_KEY_FILE;
  delete environment.CODEX_ACCESS_TOKEN;
  delete environment.CODEX_ACCESS_TOKEN_FILE;
  try {
    const { stdout } = await execFileAsync(
      "kubectl",
      [
        "--kubeconfig",
        join(stateDirectory, "kubeconfig"),
        "--context",
        `k3d-${cluster}`,
        ...args,
        ...(output === undefined ? [] : ["--output", output]),
      ],
      { env: environment, timeout: 20_000, signal, maxBuffer: 1024 * 1024 },
    );
    return output === "json" ? JSON.parse(stdout) : stdout;
  } catch {
    throw new Error(`Could not read ${label} in the local Kubernetes context.`);
  }
}

function readKubernetesJson(kube, args, label) {
  return readKubernetes(kube, args, label, "json");
}

async function readTokenServiceCustodyVersion(
  kube,
  { installationId, namespaceId, sourceId, secretNamespace },
) {
  // Read only owner and object metadata for this disposable Installation. The Source
  // API deliberately exposes no private storage version or Secret reference.
  const template = String.raw`{{range .items}}{{index .metadata.annotations "openclaw.dev/installation-id"}}{{"\t"}}{{index .metadata.annotations "openclaw.dev/private-secret-id"}}{{"\t"}}{{.metadata.uid}}{{"\t"}}{{.metadata.resourceVersion}}{{"\n"}}{{end}}`;
  const metadata = await readKubernetes(
    kube,
    [
      "get",
      "secrets",
      "--namespace",
      secretNamespace,
      "--selector",
      "app.kubernetes.io/managed-by=openclaw-enterprise",
    ],
    "the TokenService Source custody metadata",
    `go-template=${template}`,
  );
  const versions = metadata.split("\n").flatMap((line) => {
    const [owner, privateIdentity, uid, resourceVersion] = line.split("\t");
    if (owner !== installationId || !privateIdentity?.startsWith("[")) {
      return [];
    }
    const ref = JSON.parse(privateIdentity);
    return Array.isArray(ref) &&
      ref.length === 5 &&
      ref[0] === "token_service" &&
      ref[2] === "credential_source" &&
      ref[3] === namespaceId &&
      ref[4] === sourceId
      ? [{ uid, resourceVersion }]
      : [];
  });
  assert.equal(
    versions.length,
    1,
    "The selected TokenService must have one private Source receipt",
  );
  assert.ok(versions[0].uid && versions[0].resourceVersion);
  return versions[0];
}

async function requestLocalApi(
  origin,
  serviceKey,
  method,
  path,
  body,
  signal = AbortSignal.timeout(20_000),
) {
  let response;
  try {
    response = await fetch(new URL(path, origin), {
      method,
      redirect: "error",
      signal,
      headers: {
        "x-api-key": serviceKey,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new Error(`The local controller did not answer ${method} ${path}.`);
  }
  assert.ok(
    response.ok,
    `The local controller returned HTTP ${response.status} for ${method} ${path}.`,
  );
  let envelope;
  try {
    envelope = await response.json();
  } catch {
    throw new Error("The local controller returned invalid JSON.");
  }
  assert.ok(envelope?.data, "The local controller response is missing its data field");
  return envelope.data;
}

test("the first-Agent command advertises its default and preserves explicit or recorded model selections", async () => {
  const { stdout } = await execFileAsync(process.execPath, [firstAgentScript, "--help"], {
    cwd: repoRoot,
  });
  assert.match(stdout, /OPENCLAW_FIRST_AGENT_MODEL defaults to gpt-6-astra for a new Agent/);
  assert.equal(selectFirstAgentModel(undefined, undefined), "gpt-6-astra");
  assert.equal(selectFirstAgentModel("gpt-4.1", undefined), "gpt-4.1");
  assert.equal(selectFirstAgentModel(undefined, { model: "gpt-5.1" }), "gpt-5.1");
  assert.equal(selectFirstAgentModel("gpt-4.1", { model: "gpt-4.1" }), "gpt-4.1");
  assert.throws(
    () => selectFirstAgentModel("gpt-6-astra", { model: "gpt-4.1" }),
    /recorded Namespace or model differs/,
  );
  assert.throws(
    () => selectFirstAgentModel("openai/gpt-6-astra", undefined),
    /plain OpenAI model ID/,
  );
});

test("the first-Agent model check discovers the gateway in the tenant namespace", async () => {
  const namespaceId = "ns_first_agent_placement";
  const agentId = "agt_first_agent_placement";
  const revisionId = "rev_first_agent_placement";
  const digest = (value) => createHash("sha256").update(value).digest("hex").slice(0, 12);
  const revisionConfigMap = `gateway-${digest(agentId)}-rev-${digest(revisionId)}`;

  const calls = [];
  const kubectl = async (...args) => {
    calls.push(args);
    if (args[0] === "get" && args[1] === "namespaces") {
      return JSON.stringify({ items: [{ metadata: { name: "tenant-runtime" } }] });
    }
    if (args[0] === "get" && args[1] === "pods") {
      return JSON.stringify({
        items: [
          {
            metadata: { name: "gateway-pod" },
            spec: { volumes: [{ configMap: { name: revisionConfigMap } }] },
            status: {
              phase: "Running",
              conditions: [{ type: "Ready", status: "True" }],
            },
          },
        ],
      });
    }
    if (args[0] === "exec") {
      const input = args.at(-1)?.input ?? "";
      const nonce = /FIRST_AGENT_[0-9a-f-]+/u.exec(input)?.[0];
      assert.ok(nonce, "the gateway probe must include its verification nonce");
      return JSON.stringify({ nonce });
    }
    throw new Error(`Unexpected kubectl invocation: ${args.join(" ")}`);
  };

  await verifyFirstAgentModel(kubectl, {
    namespaceId,
    agentId,
    revisionId,
    expectProviderKey: false,
  });

  const namespaceCall = calls.find((args) => args[0] === "get" && args[1] === "namespaces");
  assert.equal(
    namespaceCall?.[namespaceCall.indexOf("-l") + 1],
    `openclaw.dev/namespace=${namespaceId}`,
  );
  const execCall = calls.find((args) => args[0] === "exec");
  assert.equal(execCall?.[execCall.indexOf("--namespace") + 1], "tenant-runtime");
});

registerNativeTerminalFailureCases();

test("the missed native handoff deadline reports only Pod readiness and fixed runtime output for its exact revision", async (t) => {
  const namespaceId = `ns_${randomUUID()}`;
  const agentId = `agt_${randomUUID()}`;
  const revisionId = `rev_${randomUUID()}`;
  const provisioningPath = `/namespaces/${namespaceId}/agents/provision/work`;
  const deploymentPath = `/namespaces/${namespaceId}/agents/${agentId}/deployments/${revisionId}`;
  const provisioned = {
    workId: "work",
    url: provisioningPath,
    phase: "handoff",
    status: "queued",
    agentId,
    revisionId,
  };
  const deployment = {
    namespaceId,
    agentId,
    deploymentId: revisionId,
    status: "running",
    progress: { lastAttempt: { code: "REVISION_INCOMPLETE" } },
  };

  async function observe(responses, expectedPaths) {
    const calls = [];
    const request = async (method, path, body, signal) => {
      calls.push({ method, path, body, signal });
      return responses[calls.length - 1];
    };
    let observation;
    await assert.rejects(
      failNativeProvisioningDeadline({
        request,
        provisioned,
        namespaceId,
        provisioningPath,
        signal: AbortSignal.timeout(30_000),
      }),
      (error) => {
        const message = error.message;
        assert.doesNotMatch(message, /private-sentinel|ns_|agt_|rev_/);
        const [, json] = message.match(/did not become ready before the deadline: (.*)$/) ?? [];
        assert.ok(json);
        observation = JSON.parse(json);
        return true;
      },
    );
    const signal = calls[0]?.signal;
    assert.ok(signal instanceof AbortSignal);
    assert.deepEqual(
      calls.map(({ path }) => path),
      expectedPaths,
    );
    for (const call of calls) {
      assert.equal(call.signal, signal, "all reads must share the original diagnostic budget");
      assert.equal(call.method, "GET");
      assert.equal(call.body, undefined);
    }
    return observation;
  }

  const gateway = { role: "gateway", phase: "Running", ready: false, name: "private-sentinel" };
  const agent = {
    role: "agent",
    phase: "Running",
    ready: true,
    events: [{ message: "private-sentinel" }],
  };
  const logPaths = runtimeLogSources.map(
    (source) => `${deploymentPath}/runtime/logs?source=${source}&tailLines=1000`,
  );
  const runtimePaths = [deploymentPath, `${deploymentPath}/runtime`];
  const readyPods = [{ ...gateway, ready: true }, agent];
  const readyRuntime = { revisionId, pods: readyPods };
  const pendingPaths = [...runtimePaths, ...logPaths];

  await t.test("count known events without publishing values retained by the log API", async () => {
    const phase = "private-sentinel-phase";
    const event = "runtime.startup_phase";
    const raw = JSON.stringify({ event, phase, code: "SYNTHETIC_SENTINEL", ms: 987654 });
    const { records } = sanitizeRuntimeLogChunk({
      stream: { source: "agent", container: "agent" },
      lines: [{ raw, time: "2026-01-02T03:04:05Z" }],
      truncated: false,
    });
    // Prove that the marker reaches the assertion's input through the production sanitizer.
    assert.equal(records[0]?.fields?.phase, phase);
    const sandbox = ["DENIED", "ALLOWED", "SENTINEL"].map((action) => ({
      type: "line",
      kind: "sandbox",
      message: "private-sentinel",
      fields: { action, rule_type: "private-sentinel" },
    }));
    const logged = await observe(
      [
        deployment,
        readyRuntime,
        { revisionId, source: "agent", records },
        { revisionId, source: "sandbox", records: sandbox },
        { revisionId: "another-revision", source: "gateway", records },
      ],
      pendingPaths,
    );
    assert.deepEqual(logged.runtimeOutput, {
      agent: { records: 1, events: { [event]: 1 }, decisions: {} },
      sandbox: { records: 3, events: {}, decisions: { DENIED: 1, ALLOWED: 1, other: 1 } },
      gateway: "unavailable",
    });
  });

  await t.test("request no log pages without exactly one ready Pod per role", async () => {
    for (const pods of [
      undefined,
      [],
      [gateway],
      [gateway, agent],
      [readyPods[0], { ...agent, role: "private-sentinel" }],
      [{ ...gateway, phase: "private-sentinel" }, agent],
      [readyPods[0], { ...agent, ready: false }],
      [readyPods[0], { ...agent, ready: { value: "private-sentinel" } }],
      [readyPods[0], readyPods[0], agent],
      [...readyPods, agent],
    ]) {
      const observed = await observe([deployment, { revisionId, pods }], runtimePaths);
      assert.equal(observed.runtimeOutput, undefined);
      if (pods?.length === 1) {
        assert.deepEqual(observed.runtimeAfterDeadline, {
          gateway: { count: "one", phase: "Running", ready: false },
          agent: { count: "zero" },
        });
      }
    }
    const observed = await observe(
      [deployment, { ...readyRuntime, revisionId: "another-revision" }],
      runtimePaths,
    );
    assert.equal(observed.runtimeAfterDeadline, "unavailable");
    assert.equal(observed.runtimeOutput, undefined);
  });

  await t.test(
    "keep workspace-node pending and exclude a log page with the wrong source",
    async () => {
      const lastAttempt = { code: "WORKSPACE_NODE_PENDING" };
      const observed = await observe(
        [
          { ...deployment, progress: { lastAttempt } },
          readyRuntime,
          { revisionId, source: "gateway", records: [] },
        ],
        pendingPaths,
      );
      const ready = { count: "one", phase: "Running", ready: true };
      assert.deepEqual(observed.runtimeAfterDeadline, { gateway: ready, agent: ready });
      assert.equal(observed.deployment.lastAttemptCode, lastAttempt.code);
      assert.deepEqual(observed.runtimeOutput, {
        agent: "unavailable",
        sandbox: "unavailable",
        gateway: "unavailable",
      });
    },
  );

  await observe([{ ...deployment, deploymentId: "another-revision" }], [deploymentPath]);
  const late = { ...provisioned, status: "succeeded" };
  const observation = await observe(
    [{ ...deployment, status: "succeeded" }, late],
    [deploymentPath, provisioningPath],
  );
  assert.equal(observation.provisioningAfterDeployment.status, "succeeded");
  // A late response for another revision of the same work cannot explain this deadline.
  const stale = await observe(
    [
      { ...deployment, status: "succeeded" },
      { ...late, revisionId: `rev_${randomUUID()}` },
    ],
    [deploymentPath, provisioningPath],
  );
  assert.equal(stale.provisioningAfterDeployment, "unavailable");

  const agentPath = `/namespaces/${namespaceId}/agents/${agentId}`;
  const activeAgent = { namespaceId, id: agentId, activeRevisionId: revisionId };
  const ready = { ...deployment, status: "succeeded" };
  const calls = [];
  const poll = (work, readAgent) =>
    waitForNativeProvisioning({
      namespaceId,
      provisioningPath,
      signal: AbortSignal.timeout(30_000),
      request: async (_method, path) => {
        calls.push(path);
        if (path === provisioningPath) {
          return work;
        }
        if (path === deploymentPath) {
          return ready;
        }
        if (path === agentPath) {
          return readAgent();
        }
        throw new Error("Unexpected First Agent request");
      },
    });
  assert.deepEqual(await poll(late, () => activeAgent), { revisionId, nativeAgent: activeAgent });
  assert.deepEqual(calls.splice(0), [provisioningPath, deploymentPath, agentPath]);
  // A completed work item cannot select an arbitrary controller route.
  await assert.rejects(
    poll({ ...late, agentId: "../private-sentinel" }, () => activeAgent),
    /invalid revision binding/,
  );
  assert.deepEqual(calls.splice(0), [provisioningPath]);
  // A late Agent response triggers diagnostic readback, even when all three records agree.
  t.mock.timers.enable({ apis: ["Date"] });
  await assert.rejects(
    poll(late, () => {
      t.mock.timers.tick(8 * 60_000);
      return activeAgent;
    }),
    /did not become ready before the deadline/,
  );
  assert.deepEqual(calls, [provisioningPath, deploymentPath, agentPath, deploymentPath]);
});

test(
  "a local Kubernetes installer can deploy and reuse an Agent but cannot replace its key after external changes",
  {
    skip: selected
      ? false
      : "set OCC_TEST_LOCAL_FIRST_AGENT_REAL=1 to run against a disposable local Kubernetes installation",
    timeout:
      2 * commandTimeout +
      refusalTimeout +
      stackLifecycleTimeout +
      2 * nativeFirstAgentProofTimeout +
      nativeSetupExpiryTimeout +
      17 * 60_000,
  },
  async (context) => {
    if (selectedSandboxDriver === "openshell") {
      const endpoint = process.env.OCC_TEST_OPENSHELL_MODEL_BASE_URL?.trim();
      assert.ok(
        !endpoint || URL.parse(endpoint)?.href.replace(/\/$/u, "") === "https://api.openai.com/v1",
        "The first-Agent installer requires the public OpenAI endpoint",
      );
    }
    assert.ok(
      process.env[credentialVariable],
      `${credentialVariable} is required for the first invocation`,
    );
    if (selectedSandboxDriver === "openshell") {
      assert.ok(
        !process.env.OCC_TEST_LOCAL_FIRST_AGENT_NATIVE_PROVIDER_FILE,
        "The native First Agent proof requires the approved TokenService OpenAI preset.",
      );
    }
    const own = ownFirstAgentWork(context);
    let finishCapacity = () => {};
    context.after(() => finishCapacity());
    // The Kubernetes-only profile can change the chart on the stack this test creates.
    const auditAdministratorPassword =
      selectedSandboxDriver === "openshell" &&
      process.env.OCC_TEST_LOCAL_FIRST_AGENT_CONTROL_PLANE === "kubernetes" &&
      process.env.OCC_DEVELOPMENT_STATE_DIRECTORY === undefined
        ? randomUUID()
        : undefined;
    const stack = await localFirstAgentStack(context, {
      modelCredential: "openai",
      administratorPassword: auditAdministratorPassword,
    });
    const stateDirectory = stack.directory;
    assert.ok(
      stateDirectory && isAbsolute(stateDirectory),
      "The selected or provisioned local Kubernetes installation must have an absolute state directory",
    );
    const state = await stat(stateDirectory);
    assert.ok(state.isDirectory(), "The local Kubernetes installation state must be a directory");
    const recorded = await readPrivateJson(
      join(stateDirectory, "state.json"),
      "the Local Setup state",
    );
    assert.ok(
      typeof recorded?.keyPath === "string" && isAbsolute(recorded.keyPath),
      "The Local Setup state must record an absolute administrator key path",
    );
    assert.ok(
      /^occ-dev-[a-z0-9][a-z0-9-]*$/.test(recorded.cluster ?? ""),
      "The Local Setup state must identify a disposable Kubernetes context",
    );
    const chartStack = {
      directory: stateDirectory,
      state: recorded,
      kubeconfig: join(stateDirectory, "kubeconfig"),
      context: `k3d-${recorded.cluster}`,
    };
    const chartOptions = {
      env: withoutModelCredentials(process.env),
      signal: context.signal,
    };
    let servingApi;
    if (auditAdministratorPassword !== undefined) {
      assert.equal(recorded.deploymentMode, "k3d");
      sensitiveValues.add(auditAdministratorPassword);
      await setLocalSetupAudit(chartStack, true, chartOptions);
      servingApi = await apiProcess(chartStack, chartOptions);
    }
    const keyFile = await stat(recorded.keyPath);
    assert.ok(
      keyFile.isFile() && (keyFile.mode & 0o077) === 0,
      "The recorded Local Setup administrator key must be private",
    );
    const administratorKey = await readPrivateJson(
      recorded.keyPath,
      "the Local Setup administrator key",
    );
    const serviceKey = administratorKey?.data?.key;
    assert.ok(
      typeof serviceKey === "string" && serviceKey.length > 0,
      "The recorded administrator service key is missing",
    );
    sensitiveValues.add(serviceKey);

    const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
    const name = `first-agent-${suffix}`;
    const firstReply = `FIRST_AGENT_${suffix.toUpperCase()}_ONE`;
    const env = { ...stack.environment, OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes" };
    delete env.OPENAI_API_KEY_FILE;
    delete env.CODEX_ACCESS_TOKEN_FILE;
    delete env.CODEX_ACCESS_TOKEN;
    const promptFor = (reply) => `Reply with exactly ${reply} and no other text.`;
    const resultOrigins = {
      apiOrigin: env.OCC_URL,
      browserOrigin: recorded.browserOrigin,
    };

    const expectedModel = env.OPENCLAW_FIRST_AGENT_MODEL || "gpt-6-astra";
    let nativeNamespace;
    let nativeWork;
    if (selectedSandboxDriver === "openshell") {
      assert.ok(
        typeof recorded.installationId === "string" && recorded.installationId.length > 0,
        "Local Setup must record the authenticated Installation ID",
      );
      const installation = await requestLocalApi(env.OCC_URL, serviceKey, "GET", "/installation");
      assert.equal(
        installation.id,
        recorded.installationId,
        "The administrator key must authenticate the recorded Installation",
      );
      const namespaces = await requestLocalApi(env.OCC_URL, serviceKey, "GET", "/namespaces");
      const defaults = namespaces.filter(({ name }) => name === "default");
      assert.equal(defaults.length, 1, "Local Setup must own exactly one default Namespace");
      nativeNamespace = await requestLocalApi(
        env.OCC_URL,
        serviceKey,
        "GET",
        `/namespaces/${defaults[0].id}`,
      );
      assert.equal(nativeNamespace.status, "ready");
    }
    const runNative = async (nativeContext) => {
      const base = `/namespaces/${nativeNamespace.id}`;
      const request = (method, path, body, signal) =>
        requestLocalApi(
          env.OCC_URL,
          serviceKey,
          method,
          path,
          body,
          AbortSignal.any([nativeContext.signal, signal ?? AbortSignal.timeout(20_000)]),
        );
      const configuration = createHarnessConfiguration("openclaw", expectedModel);
      const initialWorkspaceFiles = { ...WORKSPACE_DEFAULTS };
      if (auditAdministratorPassword !== undefined) {
        // A stock profile leaves BOOTSTRAP.md pending. Give the audit Agent a
        // name so setup finishes before the worker must return only the nonce.
        initialWorkspaceFiles["IDENTITY.md"] = "# Identity\n- **Name:** Audit Agent\n";
      }
      const installation = await request("GET", "/installation");
      assert.equal(installation.capabilities?.nativeWorkers?.support, "pinned-runtime");
      assert.ok(installation.capabilities?.modelCredentialSourcePresets?.includes("openai"));
      // Enroll the native Agent's own separate Source through the selected TokenService.
      const nativeSource = await request("POST", `${base}/credential-sources`, {
        name: `first-agent-native-${suffix}`,
        type: "static",
        config: { provider_preset: "openai" },
        secret: process.env.OPENAI_API_KEY,
      });
      assert.equal(nativeSource.type, "static");
      assert.equal(nativeSource.state, "ready");
      assert.equal(nativeSource.config.provider_preset, "openai");
      // Regular staged deployment freezes the authorized Source and policy in one revision.
      const kube = { stateDirectory, cluster: recorded.cluster, env };
      const nativeRequestedAt = Date.now();
      const { revisionId: initialRevisionId, nativeAgent } = await measureFirstAgentStage(
        nativeContext,
        "native-deploy",
        async () => {
          const nativeConfiguration = await request("POST", `${base}/configurations`, {
            kind: "agent",
            values: { ...configuration, tools: { allow: ["exec"] } },
          });
          const agent = await request("POST", `${base}/agents`, {
            name: `first-agent-native-${suffix}`,
            executionMode: "dedicated",
            configurationId: nativeConfiguration.id,
            harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
            credentialSources: [{ sourceId: nativeSource.id }],
            initialWorkspaceFiles,
            workspaceDefaultsId: WORKSPACE_DEFAULTS_ID,
          });
          const agentPath = `${base}/agents/${agent.id}`;
          const revision = await request("POST", `${agentPath}/deploy`);
          const ready = await waitForNativeRedeploy({
            request,
            namespaceId: nativeNamespace.id,
            agentId: agent.id,
            revisionId: revision.id,
            signal: nativeContext.signal,
          });
          assert.equal(ready.deployment?.status, "succeeded");
          assert.equal(ready.agent?.activeRevisionId, revision.id);
          return { revisionId: revision.id, nativeAgent: ready.agent };
        },
      );
      assert.equal(nativeAgent.executionMode, "dedicated");
      assert.deepEqual(nativeAgent.harnessAuth, {
        method: "credential_source",
        sourceId: nativeSource.id,
      });
      assert.deepEqual(nativeAgent.credentialSources, [{ sourceId: nativeSource.id }]);
      const nativePath = `${base}/agents/${nativeAgent.id}`;
      const revision = await request("GET", `${nativePath}/revisions/${initialRevisionId}`);
      assert.equal(revision.harness.id, "openclaw");
      assert.equal(revision.harness.mode, "dedicated");
      const createReader = () =>
        allowAgentAuditRead(
          { ...chartStack, namespaceId: nativeNamespace.id },
          nativeAgent,
          auditAdministratorPassword,
        );
      const reader = auditAdministratorPassword === undefined ? undefined : await createReader();
      const readAudit = reader?.readAudit;
      const access = await request("GET", `${base}/iam/access-bindings`);
      assert.ok(
        access.some(
          (binding) =>
            binding.subjectId === nativeAgent.servicePrincipalId &&
            binding.resourceKind === "credential_source" &&
            binding.resourceId === nativeSource.id,
        ),
      );
      assert.equal(
        access.some(
          (binding) =>
            binding.subjectId === nativeAgent.servicePrincipalId &&
            binding.resourceKind === "secret",
        ),
        false,
        "The native Agent must not gain underlying Secret access",
      );
      // Change owner-maintained bytes after setup: a replacement must reuse
      // the workspace rather than silently restoring the initial templates.
      const retainedMarker = `NATIVE_RETAINED_WORKSPACE_${randomUUID()}`;
      const retainedFiles = {
        ...initialWorkspaceFiles,
        "USER.md": `${initialWorkspaceFiles["USER.md"]}\n<!-- ${retainedMarker} -->\n`,
      };
      const workspaceRoot = revision.configuration.agents.defaults.workspace;
      assert.ok(workspaceRoot?.startsWith("/"));
      const workspaceFile = {
        path: join(workspaceRoot, "USER.md"),
        content: retainedFiles["USER.md"],
      };
      const proofOptions = (revisionId) => ({
        stateDirectory,
        state: recorded,
        environment: env,
        namespaceId: nativeNamespace.id,
        agentId: nativeAgent.id,
        workspaceFile,
        credentialProxyScope: stack.ownsInstallation
          ? { actorId: nativeAgent.servicePrincipalId, sourceId: nativeSource.id, revisionId }
          : undefined,
      });
      async function proveNativeTurn(revisionId, options) {
        try {
          return await assertNativeWorkerProofInController(nativeContext, {
            ...proofOptions(revisionId),
            ...options,
          });
        } catch (error) {
          if (readAudit && error instanceof Error) {
            // Keep the original failure and its CI fields. Expose only event counts
            // so a failed real turn can be traced without disclosing messages.
            const page = await readAudit().catch(() => undefined);
            if (page) {
              const events = page.events.filter(
                (event) =>
                  event.event === "runtime_activity" &&
                  event.details.agentRevisionId === revisionId,
              );
              const counts = new Map();
              for (const { action, details } of events) {
                if (RUNTIME_AUDIT_ACTIONS.includes(action)) {
                  const knownOutcome = [
                    "succeeded",
                    "failed",
                    "cancelled",
                    "blocked",
                    "unknown",
                  ].includes(details.outcome);
                  const key = knownOutcome ? `${action} (${details.outcome})` : action;
                  counts.set(key, (counts.get(key) ?? 0) + 1);
                }
              }
              error.message += ` (audit event counts: ${JSON.stringify(Object.fromEntries(counts))})`;
            }
          }
          throw error;
        }
      }
      async function checkAudit(revisionId, proof, requireSuccess = true) {
        if (readAudit === undefined) {
          return;
        }
        const turn = await assertAgentTurnAudit(readAudit, {
          label: "Dedicated OpenClaw",
          revisionId,
          runtimeSource: "openclaw",
          sessionId: proof.session.sessionId,
          turnId: proof.runId,
          requireSuccess,
        });
        await expectPersistedRuntimeAudit(chartStack, revisionId, await readAudit(), chartOptions);
        return turn;
      }
      let linkedEventId;
      async function checkNormalChat(stage, revisionId, expectedNodeId, previous) {
        if (readAudit === undefined) {
          return;
        }
        // A failed model must still leave a link to the saved input. Check the
        // original reply and tool requirements in their own subtests.
        let proof;
        let turn;
        await nativeContext.test(
          `dedicated OpenClaw links the saved message to the turn on the ${stage} revision`,
          async () => {
            proof = await proveNativeTurn(revisionId, {
              plainChat: true,
              expectedNodeId,
              session: previous?.session,
              sessionFile: previous?.sessionFile,
            });
            turn = await checkAudit(revisionId, proof, false);
            // If the first proof failed partway through granting access, start
            // the replacement check with a known metadata-only reader.
            const messageReader =
              stage === "replacement" && !linkedEventId ? await createReader() : reader;
            await assertAgentAuditMessage(messageReader, turn, proof.source, {
              checkGrant: !linkedEventId,
            });
            if (linkedEventId) {
              // The transcript survived. Only the active revision may return its messages.
              await assert.rejects(reader.readMessage(linkedEventId), /HTTP 404$/);
            }
            linkedEventId = turn.id;
          },
        );
        if (proof) {
          await nativeContext.test(
            `dedicated OpenClaw answers chat and records its model response on the ${stage} revision`,
            async () => {
              assert.equal(
                proof.replied,
                true,
                "the dedicated worker did not return the requested reply",
              );
              assert.equal(turn?.details.outcome, "succeeded");
              // The worker's committed assistant message must produce an observation for
              // this exact turn, including after a revision replaces the first worker.
              const response = await waitFor(
                `dedicated OpenClaw model response on ${revisionId}`,
                async () => {
                  const page = await readAudit();
                  const event = page.events.find(
                    ({ action, details }) =>
                      action === "openclaw.runtime.model_response.observed" &&
                      details.agentRevisionId === revisionId &&
                      details.sessionId === proof.session.sessionId &&
                      details.turnId === proof.runId,
                  );
                  return { done: event !== undefined, value: event };
                },
                60_000,
              );
              assert.equal(response.details.provider, "openai");
              assert.equal(response.details.model, expectedModel);
              assert.match(response.details.responseIdHash, /^sha256:[0-9a-f]{16}$/u);
            },
          );
        }
        return proof?.session;
      }
      const readProviderRevision = async (revisionId, stage, requestedAt) => {
        const pods = await readKubernetesJson(
          kube,
          [
            "get",
            "pods",
            "--all-namespaces",
            "--selector",
            managedHarnessPodSelector(nativeNamespace.id, nativeAgent.id),
          ],
          "the native OpenShell Harness",
        );
        assert.equal(pods.items.length, 1);
        const pod = pods.items[0];
        assert.ok(pod.metadata.uid);
        assert.ok(
          pod.status.conditions.some(({ type, status }) => type === "Ready" && status === "True"),
        );
        const owner = pod.metadata.ownerReferences.find(({ kind }) => kind === "Sandbox");
        assert.ok(owner?.name && owner.uid, "OpenShell must own the native Harness Pod");
        const sandbox = await readKubernetesJson(
          kube,
          ["get", "sandboxes.agents.x-k8s.io", owner.name, "--namespace", pod.metadata.namespace],
          "the native Harness's provider-owned Sandbox",
        );
        assertManagedHarnessBinding(
          pod.metadata.namespace,
          { namespaceId: nativeNamespace.id, agentId: nativeAgent.id },
          sandbox,
          pod,
        );
        const container = pod.spec.containers.find(({ name }) => name === "agent");
        assert.ok(container, "The Sandbox must contain its native Harness");
        assert.equal(workspaceRoot, "/sandbox/oce/workspace");
        const mount = container.volumeMounts.find(({ mountPath }) => mountPath === "/sandbox");
        assert.ok(mount, "The native Harness must mount the OpenShell-managed workspace volume");
        assert.notEqual(mount.readOnly, true);
        const volume = pod.spec.volumes.find(({ name }) => name === mount.name);
        const claimName = volume?.persistentVolumeClaim?.claimName;
        assert.ok(claimName);
        const claim = await readKubernetesJson(
          kube,
          ["get", "pvc", claimName, "--namespace", pod.metadata.namespace],
          "the OpenShell-managed workspace claim",
        );
        assert.ok(claim.metadata.uid);
        const workspaceStorage = { claimName, uid: claim.metadata.uid };
        // Match RPC node observations to this revision's configured workspace node.
        // Kubernetes supplies the public identity independently of the setup Secret.
        const gatewayPods = await readKubernetesJson(
          kube,
          [
            "get",
            "pods",
            "--all-namespaces",
            "--selector",
            `openclaw.dev/agent=${nativeAgent.id},openclaw.dev/revision=${revisionId},openclaw.dev/workload-role=gateway,openclaw.dev/namespace=${nativeNamespace.id}`,
          ],
          "the native Gateway's workspace-node identity",
        );
        const gateways = gatewayPods.items.filter((item) => !item.metadata.deletionTimestamp);
        assert.equal(gateways.length, 1);
        const nodeIds = gateways[0].spec.containers.flatMap((item) =>
          (item.env ?? [])
            .filter(({ name }) => name === "OPENCLAW_WORKSPACE_NODE_ID")
            .map(({ value }) => value),
        );
        assert.equal(nodeIds.length, 1);
        assert.ok(
          typeof nodeIds[0] === "string" && /^[a-f0-9]{64}$/.test(nodeIds[0]),
          "The native Gateway must name its exact workspace node",
        );
        recordFirstAgentPodTiming(nativeContext, stage, "harness", pod, requestedAt);
        recordFirstAgentPodTiming(nativeContext, stage, "gateway", gateways[0], requestedAt);
        return {
          pod,
          sandbox,
          workspaceStorage,
          expectedNodeId: nodeIds[0],
          gatewayPod: gateways[0],
        };
      };
      const initialProvider = await readProviderRevision(
        initialRevisionId,
        "native-initial",
        nativeRequestedAt,
      );
      const setupSecrets = await readKubernetesJson(
        kube,
        [
          "get",
          "secrets",
          "--namespace",
          initialProvider.gatewayPod.metadata.namespace,
          "--selector",
          `openclaw.dev/agent=${nativeAgent.id},openclaw.dev/namespace=${nativeNamespace.id}`,
        ],
        "the native Agent's setup Secret",
      );
      const setups = setupSecrets.items.filter(
        (secret) => secret.data?.setupId !== undefined && secret.data?.setupCode !== undefined,
      );
      assert.equal(setups.length, 1, "the native Agent must own exactly one setup Secret");
      const setupName = setups[0].metadata.name;
      const readSetup = async () => {
        const secret = await readKubernetesJson(
          kube,
          [
            "get",
            "secret",
            setupName,
            "--namespace",
            initialProvider.gatewayPod.metadata.namespace,
          ],
          "the retained native setup Secret",
        );
        assert.equal(secret.metadata.labels?.["openclaw.dev/namespace"], nativeNamespace.id);
        assert.equal(secret.metadata.labels?.["openclaw.dev/agent"], nativeAgent.id);
        const decode = (key) => Buffer.from(secret.data?.[key] ?? "", "base64").toString();
        assert.ok(decode("setupCode").length > 0);
        // Failed comparisons may print this snapshot: include a digest, never the bearer.
        return {
          uid: secret.metadata.uid,
          setupId: decode("setupId"),
          setupCodeDigest: createHash("sha256").update(decode("setupCode")).digest("hex"),
          expiresAtMs: Number(decode("expiresAtMs")),
          deviceId: decode("deviceId"),
          enrolledRevisionId: decode("enrolledRevisionId"),
        };
      };
      const readCompletion = async (provider, setupId) =>
        JSON.parse(
          await readKubernetes(
            kube,
            [
              "exec",
              provider.gatewayPod.metadata.name,
              "--namespace",
              provider.gatewayPod.metadata.namespace,
              "--container",
              "gateway",
              "--",
              "node",
              "/app/openclaw.mjs",
              "gateway",
              "call",
              "device.pair.setupStatus",
              "--params",
              JSON.stringify({ setupId }),
              "--json",
              "--timeout",
              "10000",
            ],
            "the native setup completion",
            undefined,
            nativeContext.signal,
          ),
        );
      const initialSetup = await readSetup();
      assert.ok(initialSetup.uid && initialSetup.setupId);
      assert.equal(initialSetup.deviceId, initialProvider.expectedNodeId);
      assert.equal(initialSetup.enrolledRevisionId, initialRevisionId);
      assert.ok(Number.isSafeInteger(initialSetup.expiresAtMs) && initialSetup.expiresAtMs > 0);
      const completion = await readCompletion(initialProvider, initialSetup.setupId);
      assert.equal(completion.completion?.deviceId, initialProvider.expectedNodeId);
      assert.equal(completion.deliveryUncertain, undefined);
      assert.ok(Number.isSafeInteger(completion.completion.ts) && completion.completion.ts > 0);
      // Native setup status retains its delivery receipt for 20 minutes. The
      // durable Agent-owned Secret and device remain authoritative afterward.
      const completionRetainedUntil = completion.completion.ts + 20 * 60_000;
      const firstSession = await checkNormalChat(
        "first",
        initialRevisionId,
        initialProvider.expectedNodeId,
      );
      let firstNativeProof;
      async function checkInitialFilesAndExec() {
        // Reading through the real Console workspace route proves private setup
        // bytes are usable by the enrolled worker, not merely accepted at admission.
        for (const [filename, content] of Object.entries(initialWorkspaceFiles)) {
          const file = await request("GET", `${nativePath}/workspace/files/${filename}`);
          assert.equal(file.name, filename);
          assert.equal(file.content, content);
        }
        await request("PUT", `${nativePath}/workspace/files/USER.md`, {
          content: retainedFiles["USER.md"],
        });
        firstNativeProof = await measureFirstAgentStage(nativeContext, "native-model", () =>
          proveNativeTurn(initialRevisionId, {
            expectedNodeId: initialProvider.expectedNodeId,
            session: firstSession,
          }),
        );
        assert.equal(
          firstNativeProof.hostname,
          initialProvider.pod.spec.hostname ?? initialProvider.pod.metadata.name,
          "The initial native model turn and exec must run in the first revision's Harness Pod",
        );
        // The tool request and the reply after its result need separate model calls.
        await checkAudit(initialRevisionId, firstNativeProof);
      }
      if (reader === undefined) {
        await checkInitialFilesAndExec();
      } else {
        // A failed subtest keeps the suite red while the replacement can still run normal chat.
        await nativeContext.test(
          "the first native worker reads its workspace and runs exec",
          checkInitialFilesAndExec,
        );
        await nativeContext.test(
          "dedicated OpenClaw links HTTP turns in the same session to their saved messages",
          async (httpContext) => {
            // A failed browser test may have stopped before granting access to its reader.
            const httpReader = await createReader();
            await httpReader.grantContent();
            const commandOptions = { ...chartOptions, signal: httpContext.signal };
            await checkHttpTurnAudit(
              { ...chartStack, commandOptions, api: createApi(env.OCC_URL, serviceKey) },
              { id: nativeAgent.id, label: "Dedicated OpenClaw" },
              initialRevisionId,
              httpReader,
              "dedicated-openclaw",
            );
            await expectPersistedRuntimeAudit(
              chartStack,
              initialRevisionId,
              await httpReader.readAudit(),
              commandOptions,
            );
          },
        );
      }

      // Keep the genuine Gateway expiry. The successor must reuse the saved device
      // credential even though the original one-shot setup can no longer enroll it.
      const remaining = Math.max(0, initialSetup.expiresAtMs - Date.now());
      assert.ok(remaining <= nativeSetupExpiryTimeout, "native setup expiry must be bounded");
      await delay(remaining + 1, undefined, { signal: nativeContext.signal });
      assert.ok(Date.now() >= initialSetup.expiresAtMs);
      assert.deepEqual(await readSetup(), initialSetup);
      const replacementRequestedAt = Date.now();
      const replacement = await measureFirstAgentStage(
        nativeContext,
        "native-redeploy",
        async () => {
          const stopped = await request(
            "POST",
            `${nativePath}/stop?expectedActiveRevisionId=${initialRevisionId}`,
          );
          assert.equal(stopped.desiredRuntimeState, "stopped");
          await waitUntil(
            "the initial staged OpenClaw revision to stop",
            async () => {
              const agent = await request("GET", nativePath);
              return (
                agent.desiredRuntimeState === "stopped" && agent.activeRevisionId === undefined
              );
            },
            { timeoutMs: 4 * 60_000, intervalMs: 2000 },
          );
          const replacement = await request("POST", `${nativePath}/deploy`);
          assert.notEqual(replacement.id, initialRevisionId);
          assert.equal(replacement.harness.id, "openclaw");
          assert.equal(replacement.harness.mode, "dedicated");
          const { deployment: replacementDeployment, agent: replacementAgent } =
            await waitForNativeRedeploy({
              request,
              namespaceId: nativeNamespace.id,
              agentId: nativeAgent.id,
              revisionId: replacement.id,
              signal: nativeContext.signal,
            });
          assert.equal(replacementDeployment?.status, "succeeded");
          assert.equal(replacementAgent?.activeRevisionId, replacement.id);
          return replacement;
        },
      );
      const replacementProvider = await readProviderRevision(
        replacement.id,
        "native-replacement",
        replacementRequestedAt,
      );
      if (readAudit !== undefined) {
        assert.deepEqual(
          await apiProcess(chartStack, chartOptions),
          servingApi,
          "The API must serve both native revisions without restarting for enrollment",
        );
      }
      assert.equal(replacementProvider.expectedNodeId, initialProvider.expectedNodeId);
      const { enrolledRevisionId, ...retainedSetup } = await readSetup();
      assert.equal(enrolledRevisionId, replacement.id);
      assert.deepEqual(retainedSetup, {
        uid: initialSetup.uid,
        setupId: initialSetup.setupId,
        setupCodeDigest: initialSetup.setupCodeDigest,
        expiresAtMs: initialSetup.expiresAtMs,
        deviceId: initialSetup.deviceId,
      });
      const replacementCompletion = await readCompletion(replacementProvider, initialSetup.setupId);
      if (Date.now() < completionRetainedUntil || Object.keys(replacementCompletion).length > 0) {
        assert.deepEqual(replacementCompletion, completion);
      }
      // An aged-out receipt may be empty; the exact Secret, setup digest,
      // device, revision, retained files and real model/exec proofs still apply.
      assert.notEqual(replacementProvider.pod.metadata.uid, initialProvider.pod.metadata.uid);
      assert.equal(
        replacementProvider.sandbox.metadata.uid,
        initialProvider.sandbox.metadata.uid,
        "OpenShell must replace the Harness without recreating its Sandbox",
      );
      assert.deepEqual(replacementProvider.workspaceStorage, initialProvider.workspaceStorage);
      await checkNormalChat(
        "replacement",
        replacement.id,
        replacementProvider.expectedNodeId,
        firstNativeProof,
      );
      if (!firstNativeProof) {
        // The failed initial subtest produced no verified session or file to resume.
        return;
      }
      for (const [filename, content] of Object.entries(retainedFiles)) {
        const file = await request("GET", `${nativePath}/workspace/files/${filename}`);
        assert.equal(file.name, filename);
        assert.equal(file.content, content, `Redeployment must preserve ${filename}`);
      }
      const replacementNativeProof = await measureFirstAgentStage(
        nativeContext,
        "native-resumed-model",
        () =>
          proveNativeTurn(replacement.id, {
            expectedNodeId: replacementProvider.expectedNodeId,
            session: firstNativeProof.session,
            sessionFile: firstNativeProof.sessionFile,
          }),
      );
      assert.equal(
        replacementNativeProof.hostname,
        replacementProvider.pod.spec.hostname ?? replacementProvider.pod.metadata.name,
        "The replacement native model turn and exec must run in the new revision's Harness Pod",
      );
      assert.equal(replacementNativeProof.profileId, firstNativeProof.profileId);
      assert.equal(replacementNativeProof.providerId, firstNativeProof.providerId);
      assert.deepEqual(
        replacementNativeProof.session,
        firstNativeProof.session,
        "The replacement must resume the exact native session created before redeployment",
      );
      assert.deepEqual(
        replacementNativeProof.sessionFile,
        firstNativeProof.sessionFile,
        "The resumed exec must read the relative file written before redeployment",
      );
      await checkAudit(replacement.id, replacementNativeProof);

      // The Agent API must remove both OpenShell-owned resources; cluster cleanup
      // alone would not show that the normal deletion workflow can release them.
      await request("DELETE", nativePath);
      await waitUntil(
        "final deletion of the native Sandbox and workspace",
        async () => {
          const remaining = await request("GET", `${base}/agents`);
          if (remaining.some(({ id }) => id === nativeAgent.id)) {
            return false;
          }
          for (const [kind, name] of [
            ["sandboxes.agents.x-k8s.io", replacementProvider.sandbox.metadata.name],
            ["persistentvolumeclaim", replacementProvider.workspaceStorage.claimName],
          ]) {
            const found = await readKubernetes(
              kube,
              [
                "get",
                kind,
                name,
                "--namespace",
                replacementProvider.pod.metadata.namespace,
                "--ignore-not-found",
                "-o",
                "name",
              ],
              "retained OpenShell resources after Agent deletion",
              undefined,
              nativeContext.signal,
            );
            if (found.trim() !== "") {
              return false;
            }
          }
          return true;
        },
        { timeoutMs: 4 * 60_000, intervalMs: 2000 },
      );
    };
    // Distinct Agents and sources share only the already-ready Namespace. Keep
    // mutation/denial checks below the join and retain each real identity proof.
    finishCapacity = sampleFirstAgentCapacity(context);
    const nativeTest =
      selectedSandboxDriver === "openshell"
        ? context.test(
            "staged native OpenClaw redeployment resumes the same session with retained files and required-worker execution",
            {
              timeout:
                16 * 60_000 + 2 * nativeFirstAgentProofTimeout + nativeSetupExpiryTimeout + 30_000,
              signal: context.signal,
            },
            (nativeContext) => {
              nativeWork = own(runNative(nativeContext));
              return nativeWork;
            },
          )
        : undefined;

    // The unique Agent remains until the fixture or the owner destroys the selected disposable stack.
    const first = readResult(
      await own(
        measureFirstAgentStage(context, "initial-deploy-and-model", () =>
          runFirstAgent({
            name,
            prompt: promptFor(firstReply),
            env,
            signal: context.signal,
          }),
        ),
      ),
      firstReply,
      resultOrigins,
    );

    assert.equal(
      first.model,
      `${selectedHarness === "codex" ? "codex" : "openai"}/${expectedModel}`,
    );
    const traceBackend = process.env.OCC_TEST_FIRST_AGENT_TEMPO_URL;
    let sampledModelTraceId;
    if (traceBackend !== undefined) {
      assert.equal(recorded.deploymentMode, "k3d");
      const search = new URL("/api/search", traceBackend);
      assert.equal(search.protocol, "http:");
      assert.equal(search.hostname, "127.0.0.1", "Tempo proof requires a loopback port forward");
      assert.ok(!search.username && !search.password);
      const observationUnit = selectedHarness === "openclaw" ? "request" : "turn";
      search.searchParams.set(
        "q",
        `{ resource.openclaw.namespace.id = ${JSON.stringify(first.namespaceId)} && resource.openclaw.agent.id = ${JSON.stringify(first.identity.agentId)} && resource.openclaw.revision.id = ${JSON.stringify(first.identity.revisionId)} && span:name = "openclaw.harness.run" && span.openclaw.outcome = "completed" } && { span:name = "openclaw.model.call" && span.openclaw.model_call.observation_unit = "${observationUnit}" }`,
      );
      // Match a model call within the completed turn so a standalone readiness probe
      // cannot satisfy the proof. Embedded OpenClaw observes requests and Codex observes turns.
      await waitUntil(
        `the first Agent's ${selectedHarness} turn trace`,
        async () => {
          const response = await fetch(search, { signal: AbortSignal.timeout(5_000) });
          assert.equal(response.status, 200);
          const result = await response.json();
          sampledModelTraceId = result.traces?.find(
            (trace) => /^[a-f0-9]{32}$/.test(trace.traceID) && trace.durationMs > 0,
          )?.traceID;
          return sampledModelTraceId !== undefined;
        },
        { timeoutMs: 60_000, intervalMs: 1_000 },
      );
    }
    const base = `/namespaces/${first.namespaceId}`;
    const agentPath = `${base}/agents/${first.identity.agentId}`;
    const traceAdminPassword = process.env.OCC_TEST_FIRST_AGENT_TRACE_ADMIN_PASSWORD;
    if (traceAdminPassword !== undefined) {
      assert.ok(
        sampledModelTraceId,
        "Select the disposable Tempo endpoint for Console trace proof",
      );
      const administrator = await signInConsole(chartStack, {
        email: "admin@development.openclaw.invalid",
        password: traceAdminPassword,
      });
      const credentials = {
        email: `trace-viewer-${randomUUID()}@development.openclaw.invalid`,
        password: randomUUID(),
      };
      const { principalId } = await administrator("POST", "/api/auth/accounts", credentials);
      const viewer = await signInConsole(chartStack, credentials);
      const grant = async (permissions) => {
        const role = await administrator("POST", `${base}/iam/roles`, {
          name: `Trace proof ${randomUUID()}`,
          permissions,
        });
        return administrator("POST", `${base}/iam/access-bindings`, {
          subjectKind: "identity",
          subjectId: principalId,
          roleId: role.id,
          resourceKind: "agent",
          resourceId: first.identity.agentId,
        });
      };
      await grant([
        { action: "read", resourceKind: "agent" },
        { action: "interact", resourceKind: "agent" },
        { action: "read", resourceKind: "agent_revision" },
      ]);
      const traces = `${agentPath}/deployments/${first.identity.revisionId}/traces`;
      await assert.rejects(viewer("GET", traces), /HTTP 403$/);
      // Read a real model turn through OCC using the same human session after a direct grant.
      const binding = await grant([{ action: "read_traces", resourceKind: "agent" }]);
      await waitUntil(
        "first Agent model trace in OCC",
        async () => {
          const page = await viewer("GET", traces);
          return page.traces.some(({ id }) => id === sampledModelTraceId);
        },
        { timeoutMs: 60_000, intervalMs: 1000 },
      );
      const timeline = await viewer("GET", `${traces}/${sampledModelTraceId}`);
      assert.ok(
        timeline.spans.some((span) => span.phase === "harness" && span.outcome === "completed"),
      );
      assert.ok(timeline.spans.some((span) => span.phase === "model"));
      assert.ok(!JSON.stringify(timeline).includes(firstReply));
      await administrator("DELETE", `${base}/iam/access-bindings/${binding.id}`);
      await assert.rejects(viewer("GET", traces), /HTTP 403$/);
    }
    if (selectedSandboxDriver === "openshell") {
      // The successful model turn uses the approved Source. It must not enable
      // editing or leave a broad transport grant on this fresh Agent.
      const network = await requestLocalApi(
        first.origin,
        serviceKey,
        "GET",
        `${agentPath}/sandbox-policy/networking`,
      );
      assert.equal(network.editingEnabled, false);
      assert.deepEqual(network.policy.additions, []);
      if (stack.ownsInstallation) {
        assert.deepEqual(network.ceiling, []);
      }
      const kube = { stateDirectory, cluster: recorded.cluster, env };
      const deployments = await readKubernetesJson(
        kube,
        [
          "get",
          "deployments",
          "--all-namespaces",
          "--selector",
          `openclaw.dev/agent=${first.identity.agentId}`,
        ],
        "the Agent Gateway",
      );
      // Compute labels only the Pod template with its workload role, not the Deployment.
      const gateways = deployments.items.filter(
        (deployment) =>
          deployment.spec.template.metadata.labels?.["openclaw.dev/workload-role"] === "gateway",
      );
      assert.equal(gateways.length, 1);
      const gateway = gateways[0];
      const appServerUrl = gateway.spec.template.spec.containers[0].env.find(
        ({ name: variable }) => variable === "APP_SERVER_URL",
      )?.value;
      const appServerScheme = recorded.deploymentMode === "k3d" ? "wss" : "ws";
      assert.match(
        appServerUrl ?? "",
        new RegExp(`^${appServerScheme}://[a-z0-9-]+--[a-z0-9-]+\\.openshell\\.localhost:8080/$`),
      );
      const openShellNamespace =
        recorded.deploymentMode === "k3d" ? recorded.platformNamespace : "openshell-system";
      const openShellGateway = await readKubernetesJson(
        kube,
        ["get", "service", "openshell-gateway", "--namespace", openShellNamespace],
        "the OpenShell Gateway Service",
      );
      assert.deepEqual(gateway.spec.template.spec.hostAliases, [
        {
          ip: openShellGateway.spec.clusterIP,
          hostnames: [new URL(appServerUrl).hostname],
        },
      ]);
      const namespaces = await readKubernetesJson(
        kube,
        ["get", "namespaces", "--selector", `openclaw.dev/namespace=${first.namespaceId}`],
        "the Agent Namespace",
      );
      assert.equal(namespaces.items.length, 1);
      assert.equal(
        gateway.metadata.namespace,
        namespaces.items[0].metadata.name,
        "the dedicated Gateway must share the single-cluster tenant namespace",
      );
      if (recorded.sandboxNetworkPolicies?.some(({ name: rule }) => rule === "python-web")) {
        // Read the actual provider-created Sandbox after normal Agent deployment:
        // a rendered Installation alone would not prove delivery to OpenShell.
        const safeEnvironment = { ...env };
        delete safeEnvironment.OPENAI_API_KEY;
        delete safeEnvironment.OPENAI_API_KEY_FILE;
        const sandboxName = new URL(appServerUrl).hostname.split("--")[1].split(".")[0];
        const kubectl = [
          "--kubeconfig",
          join(stateDirectory, "kubeconfig"),
          "--context",
          `k3d-${recorded.cluster}`,
        ];
        await verifyFirstAgentSandboxPolicy({
          startForward: () =>
            spawn(
              "kubectl",
              [
                ...kubectl,
                "port-forward",
                "--namespace",
                openShellNamespace,
                "--address",
                "127.0.0.1",
                "service/openshell-gateway",
                "0:8080",
              ],
              { env: safeEnvironment, stdio: ["ignore", "pipe", "ignore"] },
            ),
          parentSignal: context.signal,
          sandbox: { name: sandboxName, workspace: namespaces.items[0].metadata.name },
          readTlsIdentity:
            recorded.deploymentMode === "k3d"
              ? (signal) =>
                  localOpenShellGatewayIdentity(
                    context,
                    kubectl,
                    safeEnvironment,
                    openShellNamespace,
                    signal,
                  )
              : undefined,
          createClient: (options) => new GrpcOpenShellGatewayClient(options),
          checkPolicy(sandbox) {
            const rule = sandbox.spec?.policy?.network_policies?.["python-web"];
            assert.ok(rule, "the startup rule must reach the deployed Agent's actual Sandbox");
            assert.deepEqual(
              rule.binaries.map(({ path }) => path),
              ["/usr/bin/python3.11"],
            );
            assert.deepEqual(
              rule.endpoints.map(({ host, ports }) => ({ host, ports })),
              [{ host: "example.com", ports: [443] }],
            );
            const policies = sandbox.spec.policy.network_policies;
            if (stack.ownsInstallation) {
              assert.ok(policies["oce-public-git-reads"]);
              assert.equal(Object.hasOwn(policies, "source-control"), false);
            }
            assert.ok(policies["workspace-node-enrollment"]);
          },
        });
      } else if (stack.ownsInstallation) {
        assert.fail("Fresh OpenShell setup did not record the python-web startup rule.");
      } else {
        context.diagnostic(
          "Existing stack has no python-web startup rule; override delivery was not exercised.",
        );
      }
      // Both OpenShell fixtures use single-cluster runtime Compute with private
      // Gateway routing. The newly admitted first-Agent revision enables HTTP chat.
      const { agentId, revisionId } = first.identity;
      const admitted = await requestLocalApi(
        first.origin,
        serviceKey,
        "GET",
        `${agentPath}/revisions/${revisionId}`,
      );
      assert.equal(admitted.id, revisionId);
      // Admission pins the Harness workspace to the managed OpenShell mount.
      assert.equal(admitted.configuration.agents.defaults.workspace, "/sandbox/oce/workspace");
      assert.equal(
        admitted.configuration.gateway?.http?.endpoints?.chatCompletions?.enabled,
        true,
        "The admitted first-Agent revision must enable HTTP chat",
      );
      const services = await readKubernetesJson(
        kube,
        [
          "get",
          "services",
          "--namespace",
          namespaces.items[0].metadata.name,
          "--selector",
          `openclaw.dev/agent=${agentId}`,
        ],
        "the Agent Services",
      );
      const agentSuffix = sha256Hex(agentId, 12);
      const gatewayName = gateway.metadata.name;
      const harnessName = `agent-${agentSuffix}`;
      const chatName = `chat-${agentSuffix}-rev-${sha256Hex(revisionId, 12)}`;
      assert.deepEqual(
        services.items.map((service) => service.metadata.name).sort(),
        [gatewayName, harnessName, chatName].sort(),
        "The Agent must have exactly its Gateway, parked Harness and revision-scoped chat Services",
      );
      const gatewayService = services.items.find(
        (service) => service.metadata.name === gatewayName,
      );
      const harnessService = services.items.find(
        (service) => service.metadata.name === harnessName,
      );
      const chatService = services.items.find((service) => service.metadata.name === chatName);
      const gatewaySelector = {
        "openclaw.dev/namespace": first.namespaceId,
        "openclaw.dev/agent": agentId,
        "openclaw.dev/workload-role": "gateway",
        "app.kubernetes.io/name": gateway.spec.template.metadata.labels["app.kubernetes.io/name"],
      };
      assert.deepEqual(gatewayService.spec.selector, gatewaySelector);
      // The direct Harness Service stays parked so it cannot bypass the
      // provider's authenticated route.
      assert.equal(harnessService.spec.selector["openclaw.dev/namespace"], first.namespaceId);
      assert.equal(harnessService.spec.selector["openclaw.dev/agent"], agentId);
      assert.equal(harnessService.spec.selector["openclaw.dev/revision"], revisionId);
      assert.equal(harnessService.spec.selector["openclaw.dev/workload-role"], "agent");
      assert.equal(
        harnessService.spec.selector["app.kubernetes.io/name"],
        `${harnessName}-inactive`,
      );
      assert.equal(
        chatService.metadata.labels["app.kubernetes.io/managed-by"],
        "openclaw-enterprise",
      );
      assert.equal(chatService.metadata.labels["openclaw.dev/revision"], revisionId);
      assert.equal(chatService.metadata.annotations?.["openclaw.dev/revision-id"], revisionId);
      assert.equal(chatService.spec.type, "ClusterIP");
      assert.deepEqual(chatService.spec.ports, gatewayService.spec.ports);
      assert.deepEqual(chatService.spec.selector, {
        ...gatewaySelector,
        "openclaw.dev/revision": revisionId,
      });
      // The Service inventory cannot prove where the revision's HTTP chat route
      // sends traffic. Bind that exact POST path to the observed Service and port.
      const routes = await readKubernetesJson(
        kube,
        [
          "get",
          "httproutes",
          "--namespace",
          namespaces.items[0].metadata.name,
          "--selector",
          `openclaw.dev/agent=${agentId}`,
        ],
        "the Agent revision's HTTP chat route",
      );
      const chatPath = `/http-chat/namespaces/${first.namespaceId}/agents/${agentId}/revisions/${revisionId}/v1/chat/completions`;
      const chatRoutes = routes.items.filter((route) =>
        route.spec.rules.some((rule) =>
          rule.matches.some((match) => match.path?.value === chatPath),
        ),
      );
      assert.equal(chatRoutes.length, 1);
      const chatRoute = chatRoutes[0];
      assert.equal(chatRoute.metadata.annotations["openclaw.dev/agent-revision-id"], revisionId);
      assert.equal(chatRoute.spec.rules.length, 1);
      const chatRule = chatRoute.spec.rules[0];
      assert.deepEqual(chatRule.matches, [
        { method: "POST", path: { type: "Exact", value: chatPath } },
      ]);
      assert.equal(chatRule.backendRefs.length, 1);
      const chatBackend = chatRule.backendRefs[0];
      assert.equal(chatBackend.kind, "Service");
      assert.equal(chatBackend.group, "");
      assert.equal(chatBackend.name, chatService.metadata.name);
      assert.equal(
        chatBackend.namespace ?? chatRoute.metadata.namespace,
        chatService.metadata.namespace,
      );
      assert.equal(chatBackend.port, chatService.spec.ports[0].port);
    }
    const reuseEnv = { ...env };
    delete reuseEnv.OPENCLAW_FIRST_AGENT_MODEL;
    delete reuseEnv.OPENAI_API_KEY;
    delete reuseEnv.OPENAI_API_KEY_FILE;
    delete reuseEnv.CODEX_ACCESS_TOKEN;
    delete reuseEnv.CODEX_ACCESS_TOKEN_FILE;
    const second = readResult(
      await own(
        measureFirstAgentStage(context, "reuse-model", () =>
          runFirstAgent({
            name,
            env: reuseEnv,
            signal: context.signal,
          }),
        ),
      ),
      undefined,
      resultOrigins,
    );

    assert.deepEqual(
      second.identity,
      first.identity,
      "Reusing the name must preserve the Agent ID and active revision",
    );
    assert.equal(
      second.model,
      first.model,
      "A repeat without an override must reuse the recorded model",
    );
    if (nativeTest) {
      await nativeTest;
      // A timed-out subtest can finish reporting before its body stops. Drain the
      // body before mutating the dedicated Agent, even when the native proof failed.
      await Promise.allSettled([nativeWork]);
      context.signal.throwIfAborted();
      assert.equal(
        first.namespaceId,
        nativeNamespace.id,
        "Both scenarios must use the actual default Namespace",
      );
    }
    finishCapacity();
    const refusedModel = await own(
      runFirstAgent({
        name,
        env: { ...reuseEnv, OPENCLAW_FIRST_AGENT_MODEL: "gpt-test-conflicting-selection" },
        allowFailure: true,
        signal: context.signal,
        timeout: refusalTimeout,
      }),
    );
    assert.notEqual(refusedModel.exitCode, 0);
    assert.match(
      `${refusedModel.stdout}\n${refusedModel.stderr}`,
      /recorded Namespace or model differs/,
    );
    assert.notEqual(
      second.proofNonce,
      first.proofNonce,
      "Each invocation must verify a fresh model response",
    );
    assert.ok(
      first.origin === second.origin && first.namespaceId === second.namespaceId,
      "Both invocations must use the same local controller and Namespace",
    );

    const agent = await requestLocalApi(first.origin, serviceKey, "GET", agentPath);
    assert.ok(
      /^cfg_[A-Za-z0-9_-]+$/.test(agent.configurationId ?? ""),
      "The public Agent must expose its Configuration",
    );
    const custodyKube = { stateDirectory, cluster: recorded.cluster, env: stack.environment };
    assert.match(agent.harnessAuth?.sourceId ?? "", /^cs_[A-Za-z0-9_-]+$/);
    assert.equal(agent.harnessAuth?.method, "credential_source");
    assert.deepEqual(agent.credentialSources, [{ sourceId: agent.harnessAuth.sourceId }]);
    const source = await requestLocalApi(
      first.origin,
      serviceKey,
      "GET",
      `${base}/credential-sources/${agent.harnessAuth.sourceId}`,
    );
    assert.equal(source.type, "static");
    assert.equal(source.state, "ready");
    assert.equal(source.config.provider_preset, "openai");
    assert.equal(Object.hasOwn(source, "secret"), false);
    // Helm gives each release a private custody Namespace. Read the Namespace
    // selected by the running API before comparing the Source receipt.
    const secretNamespace =
      recorded.deploymentMode === "k3d"
        ? (
            await readKubernetes(
              custodyKube,
              [
                "get",
                "deployment/openclaw-enterprise-api",
                "--namespace",
                recorded.platformNamespace,
              ],
              "the API's installation Secret Namespace",
              'jsonpath={.spec.template.spec.containers[?(@.name=="api")].env[?(@.name=="OCC_INSTALLATION_SECRET_NAMESPACE")].value}',
            )
          ).trim()
        : "oce-installation-secrets";
    assert.ok(secretNamespace, "The local API must select an installation Secret Namespace");
    const readCustodyVersion = () =>
      readTokenServiceCustodyVersion(custodyKube, {
        installationId: recorded.installationId,
        namespaceId: first.namespaceId,
        sourceId: source.id,
        secretNamespace,
      });

    const bindings = await requestLocalApi(
      first.origin,
      serviceKey,
      "GET",
      `${base}/iam/access-bindings`,
    );
    assert.ok(
      bindings.some(
        (binding) =>
          binding.subjectId === agent.servicePrincipalId &&
          binding.resourceKind === "credential_source" &&
          binding.resourceId === source.id,
      ),
      "The Agent must receive exact CredentialSource access.",
    );
    assert.equal(
      bindings.some(
        (binding) =>
          binding.subjectId === agent.servicePrincipalId && binding.resourceKind === "secret",
      ),
      false,
      "The Source-backed Agent must not receive public Secret access.",
    );
    const originalSourceVersion = await readCustodyVersion();
    const configurationPath = `${base}/configurations/${agent.configurationId}`;
    const original = await requestLocalApi(first.origin, serviceKey, "GET", configurationPath);
    assert.equal(original.values.agents.defaults.model, first.model);
    assert.deepEqual(
      original.values.models.providers[selectedHarness === "codex" ? "codex" : "openai"].models,
      [{ id: expectedModel, name: expectedModel }],
    );
    assert.ok(
      Number.isInteger(original.generation),
      "The public Configuration must expose its generation",
    );
    assert.ok(
      original.values?.tools?.deny?.includes("*"),
      "The native Configuration must deny tools before the regression check",
    );
    if (selectedControlUi) {
      assert.equal(original.generation, 2);
      assert.equal(original.values.gateway.publicOrigin, first.controlUiOrigin);
      assert.deepEqual(original.values.gateway.controlUi, {
        enabled: true,
        allowedOrigins: [first.controlUiOrigin],
      });
      assert.equal(original.values.gateway.auth.mode, "trusted-proxy");
      assert.deepEqual(original.values.gateway.auth.identityScopes, {
        "occ-workspace-files": ["operator.admin"],
      });
    }
    try {
      const changed = await requestLocalApi(first.origin, serviceKey, "PATCH", configurationPath, {
        values: {
          ...original.values,
          tools: { allow: ["*"] },
        },
      });
      assert.equal(changed.id, original.id, "The edit must preserve the Configuration ID");
      assert.deepEqual(
        changed.values.tools,
        { allow: ["*"] },
        "The public edit must replace the tool policy",
      );
      assert.equal(
        changed.generation,
        original.generation + 1,
        "The public edit must advance the Configuration generation",
      );

      const replacementKey = "first-agent-replacement-should-not-be-written";
      sensitiveValues.add(replacementKey);
      const refused = await own(
        runFirstAgent({
          name,
          replaceKey: true,
          allowFailure: true,
          forbiddenOutput: replacementKey,
          env: { ...reuseEnv, [credentialVariable]: replacementKey },
          signal: context.signal,
          timeout: refusalTimeout,
        }),
      );
      const refusedSecretVersion = await readCustodyVersion();
      assert.deepEqual(
        refusedSecretVersion,
        originalSourceVersion,
        "A refused key replacement must not mutate the exact Kubernetes Secret",
      );
      assert.notEqual(
        refused.exitCode,
        0,
        "An externally changed Configuration must block key replacement",
      );
      // Control UI checks its pinned generation first. Other profiles use the full
      // Configuration comparison, which also catches changes to the helper's defaults.
      assert.match(
        `${refused.stdout}\n${refused.stderr}`,
        selectedControlUi
          ? /Configuration generation changed outside this helper/
          : /Configuration does not match this version of the helper/,
      );
      assert.equal(
        refused.containedForbiddenOutput,
        false,
        "The replacement value must not be printed",
      );
      const unchanged = await requestLocalApi(first.origin, serviceKey, "GET", agentPath);
      assert.equal(
        unchanged.activeRevisionId,
        first.identity.revisionId,
        "A refused key replacement must leave the active revision unchanged",
      );
    } finally {
      await requestLocalApi(first.origin, serviceKey, "PATCH", configurationPath, {
        values: original.values,
      });
    }
    // Preserve the underlying error if the native body rejected after its deadline.
    await nativeWork;
  },
);
