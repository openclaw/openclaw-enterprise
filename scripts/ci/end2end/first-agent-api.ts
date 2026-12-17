import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import type { AgentRuntimeLogPageWire } from "../../../packages/contracts/src/api/resources.ts";
import {
  CODEX_FAILURE_OUTPUT_CLASSES,
  RUNTIME_COMPONENTS,
  RUNTIME_DIAGNOSTIC_CODES,
  type InstallationCapabilities,
} from "../../../packages/contracts/src/index.ts";
import { DEPLOYMENT_FAILURE_STEPS } from "../../../packages/occ/src/deployment-failure-steps.ts";
import { runtimeFailureCause } from "../../../packages/occ/src/runtime-failure-cause.ts";
import { createResourceScope } from "../../../tests/fixtures/repository-credentials/resources.ts";
import { installedGatewayRpc } from "../../../tests/helpers/installed-gateway-rpc.ts";
import { loadYaml } from "../../../tests/helpers/kubernetes-yaml.ts";
import { nativeWorkerHistoryEvidence } from "../../../tests/helpers/native-worker-history-proof.ts";
import { observeQaDeployment } from "../../../tests/helpers/qa-agent-deployment.ts";
import {
  createQaInstallation,
  managedQaHarnessPod,
  type createQaAgent,
} from "../../../tests/helpers/qa-installation.mjs";
import { stopQaAgent } from "../../../tests/helpers/qa-repository.ts";
import { grantQaSource, protectedText } from "../../../tests/helpers/qa-secrets.ts";
import { waitFor } from "../../../tests/helpers/qa-wait.ts";
import { slackReplyChallenge } from "../../../tests/helpers/slack-delivery.ts";
import { optionalRecord, record } from "../records.ts";
import type { FirstAgentConsole } from "./first-agent-console.ts";
import {
  configureGithub,
  githubChallenge,
  preflightGithub,
  verifyGithubGrant,
  verifyGithubTurn,
} from "./first-agent-github.ts";
import {
  configureLinear,
  linearChallenge,
  preflightLinear,
  verifyLinearInstallation,
  verifyLinearTurn,
} from "./first-agent-linear.ts";
import { configureSlack, preflightSlack, verifySlack } from "./first-agent-slack.ts";

type InstallationFixture = Awaited<ReturnType<typeof createQaInstallation>>;
export type Fixture = InstallationFixture & {
  installation: { id: string };
  namespace: { id: string };
  state: { platformNamespace: string; sandboxDriver: string };
  serviceKey: string;
  consoleUrl: string;
};

// The JS installer fills these fields after the launcher has returned.
function assertInstalled(f: InstallationFixture): asserts f is Fixture {
  const installed = record(f);
  assert.ok(typeof installed.serviceKey === "string" && installed.serviceKey);
  assert.ok(typeof installed.consoleUrl === "string" && installed.consoleUrl);
  assert.ok(typeof record(installed.state).platformNamespace === "string");
  assert.equal(record(installed.state).sandboxDriver, "openshell");
  assert.ok(typeof record(installed.installation).id === "string");
  assert.ok(typeof record(installed.namespace).id === "string");
}
export type Agent = Awaited<ReturnType<typeof createQaAgent>>;
type Scope = ReturnType<typeof createResourceScope>;
type OpenConsole = (fixture: Fixture) => Promise<FirstAgentConsole>;
const quickstart = fileURLToPath(
  new URL("../../../docs/snippets/openshell-quickstart/", import.meta.url),
);

function fingerprint(id: string) {
  assert.ok(typeof id === "string" && id.length > 0);
  return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

const progress: string[] = [];

export function stage(name: string, ...ids: string[]) {
  // Retain only fixed stage names and ID fingerprints if setup or cleanup fails.
  assert.ok(ids.every((id) => /^[a-f0-9]{24}$/.test(id)));
  const line = [name, ...ids].join(" ");
  progress.push(line);
  const surface =
    process.env.OCC_TEST_FIRST_AGENT_SCENARIO === "first-agent/console" ? "Console" : "API";
  process.stdout.write(`First Agent ${surface} — ${line}\n`);
}

async function installation(scope: Scope, directory: string) {
  const f = await createQaInstallation(scope, "kubernetes", directory, {
    repositoryInputs: false,
    sandboxDriver: "openshell",
    sandboxNetworkPolicyFile: join(quickstart, "plugin-network-policy.yaml"),
    channelEgress: true,
  });
  assertInstalled(f);
  await f.run("node", [join(quickstart, "configure-installation.mts")]);
  const installation = loadYaml(
    await readFile(join(f.stateDirectory, "installation.yaml"), "utf8"),
  );
  const compute = record(record(record(installation).drivers).compute);
  assert.ok(record(record(compute.configuration).runtime).channelEgress);
  await f.saveInstallation(installation);
  const current = await f.api("GET", "/installation");
  assert.equal(current.id, f.installation.id);
  const capabilities: InstallationCapabilities = current.capabilities;
  assert.ok(capabilities.agentProvisioning?.executionModes.includes("dedicated"));
  assert.equal(capabilities.dedicatedModelDelivery, "proxy");
  assert.ok(capabilities.modelCredentialSourcePresets?.includes("codex-pat"));
  assert.ok(
    capabilities.pluginCatalogs?.some(
      ({ harnessId, pluginPolicies }) =>
        harnessId === "codex" && pluginPolicies.driver.id === "codex-plugin",
    ),
  );
  const backends: { type: string }[] = await f.api("GET", "/backends");
  for (const type of ["openshell", "github"]) {
    assert.ok(backends.some((backend) => backend.type === type));
  }
  // The launcher creates a fresh default Namespace for this installation alone.
  assert.deepEqual(await f.api("GET", `/namespaces/${f.namespace.id}/agents`), []);
  return f;
}

async function createAgent(
  f: Fixture,
  model: string,
  token: string,
  afterDelete: Scope,
  ui?: FirstAgentConsole,
) {
  const base = `/namespaces/${f.namespace.id}`;
  const name = `first-agent-${f.suffix}`;
  const owned = new Set([name + "-model", name + "-slack_app_token", name + "-slack_bot_token"]);
  // Guided creation can add a reusable Namespace role. Only remove it if
  // this isolated run created it and Agent deletion removed its bindings.
  const roleId = `role_${f.namespace.id}_agent_credential_source_operate`;
  const priorRoles: { id: string }[] = ui ? await f.api("GET", base + "/iam/roles") : [];
  // Register before any POST. Reconcile uncertain responses by exact run-owned names
  // on the private installation. Do not retry creation or remove unrelated resources.
  afterDelete.after(async () => {
    const roles: { id: string; name: string }[] = await f.api("GET", base + "/iam/roles");
    const bindings: { id: string; roleId: string }[] = await f.api(
      "GET",
      base + "/iam/access-bindings",
    );
    const sources: { id: string; name: string; type: string }[] = await f.api(
      "GET",
      base + "/credential-sources",
    );
    for (const role of roles.filter((r) => owned.has(r.name))) {
      for (const binding of bindings.filter((b) => b.roleId === role.id)) {
        await f.api("DELETE", base + "/iam/access-bindings/" + binding.id);
      }
      await f.api("DELETE", base + "/iam/roles/" + role.id);
    }
    for (const source of sources.filter((s) => s.type === "static" && owned.has(s.name))) {
      await f.api("DELETE", base + "/credential-sources/" + source.id);
    }
    if (ui && !priorRoles.some((r) => r.id === roleId) && roles.some((r) => r.id === roleId)) {
      assert.ok(!bindings.some((binding) => binding.roleId === roleId));
      await f.api("DELETE", base + "/iam/roles/" + roleId);
    }
  });
  const source = await f.api("POST", base + "/credential-sources", {
    name: name + "-model",
    type: "static",
    config: { provider_preset: "codex-pat" },
    secret: token,
  });
  assert.equal(source.state, "ready");
  const config = JSON.parse(
    await f.run("jq", [
      "-n",
      "--arg",
      "model",
      model,
      "-f",
      join(quickstart, "codex-configuration.jq"),
    ]),
  );
  let configurationId: string | undefined;
  afterDelete.after(async () => {
    if (configurationId) {
      await f.api("DELETE", base + "/configurations/" + configurationId);
    }
  });
  const tracked: Agent[] = f.agents;
  f.resources.after(async () => {
    const agents: { id: string; name: string; configurationId: string }[] = await f.api(
      "GET",
      base + "/agents",
    );
    const matches = agents.filter((a) => a.name === name);
    assert.ok(matches.length <= 1);
    const current = matches[0];
    const [agent] = tracked;
    if (agent) {
      assert.equal(current?.id, agent.id);
    }
    if (!current) {
      return;
    }
    // The browser may lose the provisioning response after OCC saved both
    // resources. Recover only this unique Agent in the initially empty Namespace.
    if (!configurationId) {
      assert.ok(ui);
      configurationId = current.configurationId;
    }
    assert.equal(current.configurationId, configurationId);
    const path = base + "/agents/" + current.id;
    await f.api("DELETE", path);
    await waitFor(
      "Agent deletion",
      async () => {
        const response = await fetch(f.apiUrl + path, {
          headers: { "x-api-key": f.serviceKey },
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        await response.body?.cancel();
        assert.ok([200, 404].includes(response.status));
        return response.status === 404;
      },
      480_000,
      { interval: 5000 },
    );
    if (agent) {
      agent.stopped = true;
    }
  });
  if (ui) {
    const { agent, revision } = await ui.create(name, model, source.id, config);
    configurationId = agent.configurationId;
    assert.ok(
      agent.name === name && agent.namespaceId === f.namespace.id && configurationId && agent.id,
    );
    // The provisioning operation already granted the Source and deployed v1.
    const trackedAgent: Agent = { ...agent, preset: "Codex" };
    tracked.push(trackedAgent);
    return { agent: trackedAgent, initialRevision: revision };
  }
  configurationId = (await f.api("POST", base + "/configurations", config)).id;
  assert.ok(configurationId);
  const agent: Agent = await f.api("POST", base + "/agents", {
    name,
    configurationId,
    executionMode: "dedicated",
    gatewayManagedMode: true,
    harnessAuth: { method: "credential_source", sourceId: source.id },
    credentialSources: [{ sourceId: source.id }],
  });
  assert.ok(
    agent.id &&
      agent.namespaceId === f.namespace.id &&
      agent.name === name &&
      agent.configurationId === configurationId,
  );
  agent.preset = "Codex";
  tracked.push(agent);
  await grantQaSource(f, agent.namespaceId, agent.servicePrincipalId, source.id, name + "-model");
  await f.api("POST", base + "/agents/" + agent.id + "/runtime-credentials", {});
  return { agent, initialRevision: undefined };
}

// Managed workers have no revision label. Match the held attempt in the
// run-owned worker's log, starting at this deployment, even if it never became Ready.
async function reportProbeClass(f: Fixture, agent: Agent, since: Date, detail: string) {
  const pod = await managedQaHarnessPod(f, agent, { requireReady: false });
  const args = f.kubectlArguments(
    "-n",
    pod.metadata.namespace,
    "logs",
    pod.metadata.name,
    "-c",
    "agent",
    "--request-timeout=10s",
    "--limit-bytes=131072",
    "--timestamps",
    "--since-time=" + since.toISOString(),
  );
  const logs = await f.run("kubectl", args, { privateFailureOutput: true, timeout: 15_000 });
  const attempt = detail.endsWith("-attempt2") ? 2 : 1;
  const exit = detail.replace(/-attempt2$/, "");
  const matches = [];
  for (const line of logs.split("\n")) {
    const separator = line.indexOf(" ");
    if (separator < 0 || !(Date.parse(line.slice(0, separator)) >= since.getTime())) {
      continue;
    }
    let event;
    try {
      event = optionalRecord(JSON.parse(line.slice(separator + 1)));
    } catch {
      continue;
    }
    if (event?.event !== "codex.model_probe" || event.code !== "MODEL_PROBE_FAILED") {
      continue;
    }
    const cause = runtimeFailureCause(event.cause);
    if (
      event.attempt === attempt &&
      Number.isInteger(event.exitCode) &&
      cause?.kind === "PROCESS_EXIT" &&
      cause.detail === "exit-" + String(event.exitCode) &&
      cause.detail === exit
    ) {
      matches.push(CODEX_FAILURE_OUTPUT_CLASSES.find((value) => value === event.failureClass));
    }
  }
  stage(
    "Codex probe output class " + (matches.length === 1 && matches[0] ? matches[0] : "unavailable"),
  );
}

// Check which model requests the Supervisor observed. Never print a URL,
// response, user identifier or unrecognized field from a provider or subprocess.
async function reportModelRequests(f: Fixture, path: string, revision: string, since: Date) {
  const seconds = Math.ceil((Date.now() - since.getTime()) / 1000);
  const page: AgentRuntimeLogPageWire = await f.api(
    "GET",
    path + "/runtime/logs?source=sandbox&tailLines=1000&sinceSeconds=" + seconds,
  );
  assert.equal(page.revisionId, revision);
  assert.equal(page.source, "sandbox");
  const routes = new Map([
    ["GET https://auth.openai.com/api/accounts/v1/user-auth-credential/whoami", "identity"],
    ["GET https://chatgpt.com/backend-api/codex/models", "catalog"],
    ["POST https://chatgpt.com/backend-api/codex/responses", "inference"],
  ]);
  const seen = new Set<string>();
  for (const item of page.records) {
    if (item.type !== "line" || item.kind !== "sandbox" || typeof item.fields?.url !== "string") {
      continue;
    }
    const url = URL.parse(item.fields.url);
    const route = url && routes.get([item.fields.method, url.origin + url.pathname].join(" "));
    const decision = item.decision?.decision;
    if (route && (decision === "allowed" || decision === "denied")) {
      seen.add(route + " " + decision);
    }
  }
  const partial =
    page.truncated || page.withheld > 0 || page.records.some((item) => item.type === "gap");
  const coverage = partial ? " (partial log)" : "";
  stage("OpenShell model requests observed " + ([...seen].join(", ") || "none") + coverage);
}

async function reportDeploymentFailure(
  f: Fixture,
  agent: Agent,
  previous: string | undefined,
  since: Date,
) {
  const revision = agent.revision?.id;
  if (!revision || revision === previous) {
    stage("deployment request failed before a revision was returned");
    return;
  }
  const path = `/namespaces/${agent.namespaceId}/agents/${agent.id}/deployments/${revision}`;
  const status = record(await f.api("GET", path));
  const error = optionalRecord(status.error);
  const code = Object.keys(DEPLOYMENT_FAILURE_STEPS).find((value) => value === error?.code);
  stage("deployment failure " + (code ?? "unclassified"));
  const data = optionalRecord(error?.data);
  const preparation = optionalRecord(data?.preparation);
  const reason = ["retry_limit", "deadline", "unknown"].find(
    (value) => preparation?.reason === value,
  );
  if (reason) {
    stage("workload preparation " + reason);
  }
  const failure = optionalRecord(data?.runtimeFailure);
  const component = RUNTIME_COMPONENTS.find((value) => value === failure?.component);
  const check = RUNTIME_DIAGNOSTIC_CODES.find((value) => value === failure?.code);
  const cause = runtimeFailureCause(failure?.cause);
  if (component && check) {
    stage([component, check, cause?.kind, cause?.detail].filter(Boolean).join(" "));
  }
  if (component !== "agent" || check !== "MODEL_PROBE_FAILED") {
    return;
  }
  if (cause?.kind === "PROCESS_EXIT" && cause.detail?.startsWith("exit-")) {
    await reportProbeClass(f, agent, since, cause.detail).catch(() =>
      stage("Codex probe output class unavailable"),
    );
  }
  await reportModelRequests(f, path, revision, since).catch(() =>
    stage("OpenShell model requests unavailable"),
  );
}

async function deploy(
  f: Fixture,
  agent: Agent,
  ui?: FirstAgentConsole,
  initialRevision?: { id: string },
) {
  const previous = agent.revision?.id;
  if (previous) {
    // End the prior Socket Mode consumer before activating the new configuration.
    await stopQaAgent(f, agent);
  }
  const since = new Date();
  async function submitOrObserve() {
    if (initialRevision) {
      return observeQaDeployment(f, agent, initialRevision);
    }
    return ui ? ui.deploy(agent) : f.deployAndWait(agent);
  }
  const { revision, status } = await submitOrObserve().catch(async (error: unknown) => {
    await reportDeploymentFailure(f, agent, previous, since).catch(() =>
      stage("deployment diagnostics unavailable"),
    );
    throw error;
  });
  stage("verify the active revision and its OpenShell Sandbox");
  assert.notEqual(revision.id, previous);
  assert.equal(status.status, "succeeded");
  assert.deepEqual(status.warnings ?? [], []);
  const saved = await f.api("GET", `/namespaces/${agent.namespaceId}/agents/${agent.id}`);
  assert.equal(saved.activeRevisionId, revision.id);
  assert.equal(saved.configurationId, agent.configurationId);
  stage("check managed Pod ownership");
  const harness = await managedQaHarnessPod(f, agent);
  const gateway = await f.pod(agent, "gateway");
  assert.notEqual(harness.metadata.uid, gateway.metadata.uid);

  // The managed Pod keeps its identity across revisions. Compute parks the
  // Agent Service on an inactive selector with the current network profile.
  stage("check the Agent Service network profile");
  const { openShellAgentName } =
    await import("../../../tests/helpers/openshell-kubernetes-real.mjs");
  const service = openShellAgentName(agent.id);
  const expected = {
    "app.kubernetes.io/name": service + "-inactive",
    "openclaw.dev/agent": agent.id,
    "openclaw.dev/namespace": agent.namespaceId,
    "openclaw.dev/network-profile": "provider-fenced-v1",
    "openclaw.dev/revision": revision.id,
    "openclaw.dev/workload-role": "agent",
  };
  await waitFor(
    "Agent Service for the active revision",
    async () => {
      const { items } = record(
        JSON.parse(
          await f.kubectl(
            "get",
            "services",
            "-A",
            "--field-selector",
            "metadata.name=" + service,
            "-o",
            "json",
          ),
        ),
      );
      assert.ok(Array.isArray(items) && items.length <= 1);
      const selector = optionalRecord(optionalRecord(items[0])?.spec)?.selector;
      return isDeepStrictEqual(selector, expected);
    },
    60_000,
  );
  stage("deployed revision", fingerprint(revision.id));
  return fingerprint(revision.id);
}

// The installed Gateway authenticates the client with the Pod's own credentials.
// Only reread a submitted turn. Never send it again to recover a lost reply.
async function chat(
  f: Fixture,
  agent: Agent,
  ui: FirstAgentConsole | undefined,
  message: string,
  expected: string,
  reopen?: string,
) {
  const rpc = installedGatewayRpc(
    async (script) => (await f.execRole(agent, "gateway", ["node", "-e", script])).stdout,
    30_000,
  );
  const key = reopen ?? `agent:main:first-agent-${randomUUID()}`;
  const { sessionKey, runId } = ui
    ? await ui.chat(agent, message, expected, reopen)
    : {
        sessionKey: key,
        runId: record(
          await rpc.call("chat.send", { sessionKey: key, message, idempotencyKey: randomUUID() }),
        ).runId,
      };
  if (reopen) {
    assert.equal(sessionKey, reopen);
  }
  assert.ok(typeof runId === "string" && runId);
  stage("wait for the submitted turn");
  await waitFor(
    "completed Agent turn",
    async () => {
      const result = record(await rpc.call("agent.wait", { runId, timeoutMs: 10_000 }));
      if (result.status === "timeout" && result.endedAt === undefined) {
        return false;
      }
      assert.equal(result.status, "ok");
      return true;
    },
    600_000,
  );
  stage("check the submitted turn's final answer");
  await waitFor(
    "the submitted turn's exact final answer",
    async () => {
      const history = await rpc.readAvailableHistory(sessionKey, 100);
      if (!history) {
        return false;
      }
      const proof = nativeWorkerHistoryEvidence({
        messages: record(history).messages,
        runId,
        marker: expected,
        plainChat: true,
        toolPrefix: "",
      });
      return Boolean(
        proof.final && proof.messages.filter((m) => m.role === "assistant").at(-1) === proof.final,
      );
    },
    45_000,
  );
  const { sessionId } = record(
    record(await rpc.call("sessions.describe", { key: sessionKey, agentId: "main" })).session,
  );
  assert.ok(typeof sessionId === "string" && sessionId);
  return { sessionId: fingerprint(sessionId), sessionKey, runId };
}

async function journey(scope: Scope, directory: string, openConsole?: OpenConsole) {
  const env = process.env;
  const model = env.OCC_TEST_QA_CODEX_MODEL;
  assert.ok(model?.trim() && model);
  process.env.TMPDIR = join(directory, "work");
  const file = (name: string) => join(directory, "private", name);
  env.OCC_TEST_QA_GITHUB_APP_KEY_FILE = file("github");
  const token = await protectedText(file("codex"), "Codex account", { exactMode: 0o600 });
  for (const image of [env.OCC_DEVELOPMENT_CONTROLLER_IMAGE, env.OCC_KUBERNETES_RUNTIME_IMAGE]) {
    assert.ok(image && /@sha256:[0-9a-f]{64}$/.test(image));
  }
  env.OCC_TEST_QA_CONTROLLER_IMAGE = env.OCC_DEVELOPMENT_CONTROLLER_IMAGE;
  env.OCC_TEST_QA_RUNTIME_IMAGE = env.OCC_KUBERNETES_RUNTIME_IMAGE;
  env.OCC_TEST_QA_SOURCE_SHA = env.GITHUB_SHA;
  stage("check accounts and read-only fixtures");
  preflightLinear();
  const slack = await preflightSlack(directory);
  const github = await preflightGithub();

  stage("start one isolated installation");
  const f = await installation(scope, directory);
  stage("installation and Namespace", fingerprint(f.installation.id), fingerprint(f.namespace.id));
  const afterDelete = createResourceScope({ cleanupTimeoutMs: 90_000 });
  f.resources.after(() => afterDelete.close());
  const ui = await openConsole?.(f);
  stage("create and deploy one Agent");
  const { agent, initialRevision } = await createAgent(f, model, token, afterDelete, ui);
  stage("Agent", fingerprint(agent.id));
  const initial = await deploy(f, agent, ui, initialRevision);
  await ui?.verifyCreated(agent);
  const preference = "saffron-" + randomUUID();
  const name = "Wren-" + f.suffix;
  const marker = "ONBOARDED_" + randomUUID();
  stage("onboard and save the preference");
  const original = await chat(
    f,
    agent,
    ui,
    `Complete first-run onboarding. Your name is ${name}, my name is Alex and my preferred project color is ${preference}. Use defaults for the rest. Save your name to IDENTITY.md and my preference to USER.md. Follow BOOTSTRAP.md and remove it when finished. Reply with exactly ${marker}.`,
    marker,
  );
  stage("read back the saved identity and preference");
  for (const [path, value] of [
    ["USER.md", preference],
    ["IDENTITY.md", name],
  ] as const) {
    const saved = await f.api(
      "GET",
      `/namespaces/${agent.namespaceId}/agents/${agent.id}/workspace/files/${path}`,
    );
    assert.ok(typeof saved.content === "string" && saved.content.includes(value));
  }

  stage("original chat", original.sessionId);
  stage("connect Slack and check one threaded answer");
  await configureSlack(f, agent, slack, ui);
  const channel = await deploy(f, agent, ui);
  const first = await verifySlack(f, agent, slack);

  stage("Slack thread", fingerprint(first.native.sessionId));
  stage("grant one repository and verify a read and sibling denial");
  await configureGithub(f, agent, github, afterDelete.after, ui);
  const repository = await deploy(f, agent, ui);
  await verifyGithubGrant(f, agent, github);
  const git = githubChallenge(github, false);
  const gitMarker = "GIT_" + randomUUID();
  const gitTurn = await chat(
    f,
    agent,
    ui,
    `${git.prompt} Reply with exactly ${gitMarker} followed by a space and the digest.`,
    `${gitMarker} ${git.expected}`,
  );
  stage("match the GitHub command and digest to the native turn");
  const read = await verifyGithubTurn(f, agent, github, gitTurn.sessionKey, gitMarker, false);

  stage("GitHub turn", fingerprint(read.turnId));
  stage("add Linear and verify a fresh provider result");
  await configureLinear(f, agent, ui);
  const plugin = await deploy(f, agent, ui);
  stage("verify the installed Linear plugin");
  await verifyLinearInstallation(f, agent);
  const linearMarker = "LINEAR_READ_" + randomUUID();
  const linear = linearChallenge(linearMarker);
  const turn = await chat(
    f,
    agent,
    ui,
    `${linear.prompt} Reply with exactly ${linearMarker} followed by a space and the Linear label.`,
    `${linearMarker} ${linear.expected}`,
  );
  stage("match the Linear tool result to the submitted turn");
  const tool = await verifyLinearTurn(f, agent, turn.sessionKey, linearMarker);
  assert.equal(tool.runId, turn.runId);

  stage("Linear turn", fingerprint(tool.runId));
  stage("verify both results on a new Slack mention");
  await verifyGithubGrant(f, agent, github);
  const { nonce } = slackReplyChallenge();
  const secondGit = githubChallenge(github, true);
  const secondLinear = linearChallenge(nonce);
  const combined = await verifySlack(f, agent, slack, {
    nonce,
    prompt: secondGit.prompt + " " + secondLinear.prompt,
    githubValue: secondGit.expected,
    linearValue: secondLinear.expected,
  });
  stage("combined Slack thread", fingerprint(combined.native.sessionId));
  const key = combined.native.sessionKey;
  const secondRead = await verifyGithubTurn(f, agent, github, key, nonce, true);
  assert.equal(secondRead.turnId, combined.native.nativeTurnPrefix);
  const secondTool = await verifyLinearTurn(f, agent, key, nonce, secondGit.expected);

  stage(
    "combined GitHub and Linear turns",
    fingerprint(secondRead.turnId),
    fingerprint(secondTool.runId),
  );
  stage("reopen the original conversation and check recall");
  const recall = await chat(
    f,
    agent,
    ui,
    "What project color did I ask you to remember during onboarding? Reply only with the exact value.",
    preference,
    original.sessionKey,
  );
  assert.equal(recall.sessionId, original.sessionId);
  assert.notEqual(recall.runId, original.runId);
  stage("recalled chat", recall.sessionId);
  return {
    ...(ui && { consoleProof: ui.proof }),
    installation: fingerprint(f.installation.id),
    namespace: fingerprint(f.namespace.id),
    agent: fingerprint(agent.id),
    revisions: [initial, channel, repository, plugin],
    onboarding: original.sessionId,
    recall: recall.sessionId,
    slack: [fingerprint(first.native.sessionId), fingerprint(combined.native.sessionId)],
    github: [fingerprint(read.turnId), fingerprint(secondRead.turnId)],
    linear: [fingerprint(tool.runId), fingerprint(secondTool.runId)],
  };
}

async function main(openConsole?: OpenConsole) {
  const {
    GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_SHA: sha,
    RUNNER_TEMP: root,
    OCC_TEST_FIRST_AGENT_DIRECTORY: directory,
  } = process.env;
  assert.ok(
    root && run && attempt === "1" && sha && directory === join(root, "first-agent-api-" + run),
  );
  const scenario = openConsole ? "first-agent/console" : "first-agent/api";
  assert.equal(process.env.OCC_TEST_FIRST_AGENT_SCENARIO, scenario);
  const scope = createResourceScope({ cleanupTimeoutMs: 1_800_000 });
  let result;
  try {
    result = await journey(scope, directory, openConsole);
  } catch (error) {
    stage("journey failed, cleaning up partial setup");
    try {
      await scope.close(error);
    } catch (failure) {
      if (failure !== error) {
        stage("cleanup also failed");
      }
      throw failure;
    }
    throw error;
  }
  stage("remove owned messages, Agent, grants and installation");
  await scope.close();
  await writeFile(
    join(root, "first-agent-api-result.json"),
    JSON.stringify({
      scenario,
      target: "local-k3d",
      sha,
      run,
      attempt,
      ...result,
    }),
    { flag: "wx", mode: 0o600 },
  );
}

async function reportFailure(error: unknown) {
  process.exitCode = 1;
  // A failed assertion can contain Slack or provider data. Report only the
  // local source line, as in the k3d quickstart browser check.
  if (error instanceof Error) {
    const frame = error.stack
      ?.slice(error.toString().length)
      .match(
        /^ +at [^\r\n]*\/(first-agent-(?:api|console(?:-create|-chat)?|slack|github|linear)|slack-(?:delivery|web-api|native-evidence)|k3d-quickstart\/browser)\.ts:(\d{1,5}):\d+\)?$/m,
      );
    if (frame) {
      stage(`failed check ${frame[1]}.ts line ${frame[2]}`);
    }
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary && progress.length) {
    await appendFile(
      summary,
      "### First Agent incomplete\n\n- " + progress.join("\n- ") + "\n",
    ).catch(() => {
      console.error("Could not save progress. See the job log.");
    });
  }
  // Provider errors and subprocess diagnostics can contain credentials.
  process.stderr.write(
    "First Agent failed. See the last stage. No private output was published.\n",
  );
}

export async function runFirstAgent(openConsole?: OpenConsole) {
  await main(openConsole).catch(reportFailure);
}

if (import.meta.main) {
  await runFirstAgent();
}
