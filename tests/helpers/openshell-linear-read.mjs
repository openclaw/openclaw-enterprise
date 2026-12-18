import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createQaInstallation } from "./qa-installation.mjs";
import { createNativePluginAssertions } from "./native-plugin-assertions.ts";
import { protectedText, redactQaError } from "./qa-secrets.ts";
import { waitFor } from "./qa-wait.ts";
import { loadYaml } from "./kubernetes-yaml.ts";

export const nativeReadScript = String.raw`
(async () => {
if (process.env.OPENCLAW_CODEX_PLUGINS_PREPARED !== "true") {
  throw new Error("OpenShell must prepare the selected plugins.");
}
const method = process.argv[1];
if (!["plugin/installed", "mcpServerStatus/list", "config/read"].includes(method)) throw new Error("Unsupported observation.");
const params = JSON.parse(process.argv[2] ?? "{}");
const token = process.env.APP_SERVER_TOKEN;
if (typeof token !== "string" || !token) throw new Error("Gateway transport token is required.");
const WebSocket = require("node:module").createRequire("/app/package.json")("ws");
const socket = new WebSocket(process.env.APP_SERVER_URL, {
  headers: { authorization: "Bearer " + token },
});
let settled = false;
const timeout = setTimeout(() => finish(), 15000);
function finish(result) {
  if (settled) return;
  settled = true;
  clearTimeout(timeout);
  socket.terminate();
  if (result === undefined) {
    process.stderr.write("Native installed-plugin observation failed.\n");
    process.exitCode = 1;
  } else process.stdout.write(JSON.stringify(result));
}
socket.on("error", () => finish());
socket.on("close", () => { if (!settled) finish(); });
socket.on("open", () => socket.send(JSON.stringify({ id: 1, method: "initialize", params: {
  clientInfo: { name: "oce-linear-proof", version: "1" }, capabilities: { experimentalApi: true },
} })));
socket.on("message", (data) => {
  try {
    const message = JSON.parse(data.toString());
    if (message.error) { finish(); return; }
    if (message.id === 1) {
      socket.send(JSON.stringify({ method: "initialized", params: {} }));
      socket.send(JSON.stringify({ id: 2, method, params }));
    } else if (message.id === 2) {
      if (method === "mcpServerStatus/list") { finish(message.result); return; }
      if (method === "config/read") {
        const config = message.result.config;
        finish({ features: config?.features, apps: config?.apps, plugins: config?.plugins });
        return;
      }
      const plugin = message.result.marketplaces.flatMap(market => market.plugins)
        .find(plugin => plugin.id === "linear@openai-curated-remote");
      finish({ installed: plugin?.installed === true, enabled: plugin?.enabled === true });
    }
  } catch { finish(); }
});
})().catch(() => {
  process.stderr.write("Native installed-plugin authentication failed.\n");
  process.exitCode = 1;
});
`;

// Use the shipped controller's existing route key, cluster DNS and CA. This
// client sends a normal Agent request through OCE routing without extracting a
// Gateway password or changing any running workload.
async function sendLinearRead({ namespaceId, agentId, sessionKey, prompt }) {
  const assert = (await import("node:assert/strict")).default;
  const { readFile } = await import("node:fs/promises");
  const { createRequire } = await import("node:module");
  const { resolve } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { randomUUID } = await import("node:crypto");
  const require = createRequire(resolve("apps/controller/package.json"));
  const { GatewayClient } = await import(
    pathToFileURL(require.resolve("@openclaw/gateway-client"))
  );
  const { loadYaml } = await import(pathToFileURL(require.resolve("@kubernetes/client-node")));
  let stage = "configuration";
  let client;
  let timer;
  try {
    const startup = loadYaml(await readFile(process.env.OCC_CONFIG_PATH, "utf8"));
    const { effectiveComputeSelection } = await import(
      pathToFileURL(require.resolve("./src/composition/gateway-routing.ts"))
    );
    const { gatewayRouting: routing } = effectiveComputeSelection(
      startup.drivers.compute,
      true,
      process.env.OCC_CHART_GATEWAY_ROUTING,
    ).configuration;
    const { gatewayRoutingHostname } = await import(
      pathToFileURL(require.resolve("./src/drivers/compute/kubernetes/gateway-routing-hostname.ts"))
    );
    const hostname = routing.hostname || gatewayRoutingHostname(routing);
    assert.ok(hostname && !hostname.includes("*"));
    const authority =
      hostname +
      (routing.endpointPort && routing.endpointPort !== 443 ? ":" + routing.endpointPort : "");
    const key = await readFile(process.env.OCC_GATEWAY_API_KEY_PATH, "utf8");
    const connected = Promise.withResolvers();
    const signal = AbortSignal.timeout(600_000);
    client = new GatewayClient({
      url: `wss://${authority}/namespaces/${namespaceId}/agents/${agentId}`,
      clientName: "gateway-client",
      mode: "backend",
      role: "operator",
      scopes: [],
      deviceIdentity: null,
      minProtocol: 4,
      maxProtocol: 4,
      edgeAuthHeaders: { "x-api-key": key },
      onHelloOk: connected.resolve,
      onConnectError: connected.reject,
    });
    stage = "connect";
    timer = setTimeout(() => connected.reject(new Error("Gateway hello timeout")), 15_000);
    client.start();
    const hello = await connected.promise;
    clearTimeout(timer);
    assert.equal(hello.auth.role, "operator");
    assert.ok(hello.auth.scopes.includes("operator.admin"));
    const call = (method, params) => client.request(method, params, { signal, timeoutMs: 30_000 });
    stage = "send";
    const sent = await call("chat.send", {
      sessionKey,
      message: prompt,
      idempotencyKey: randomUUID(),
    });
    assert.ok(sent.runId);
    stage = "completion";
    let result;
    do {
      result = await call("agent.wait", { runId: sent.runId, timeoutMs: 3_000 });
    } while (
      !signal.aborted &&
      !["ok", "error"].includes(result.status) &&
      result.endedAt === undefined
    );
    signal.throwIfAborted();
    assert.equal(result.status, "ok");
    process.stdout.write(
      "OCE_LINEAR_READ " + JSON.stringify({ ok: true, runId: sent.runId }) + "\n",
    );
  } catch {
    process.stdout.write("OCE_LINEAR_READ " + JSON.stringify({ ok: false, stage }) + "\n");
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    await client?.stopAndWait({ timeoutMs: 1_000 }).catch(() => undefined);
  }
}

export async function verifyOpenShellLinearRead(context, artifacts) {
  const token = await protectedText(process.env.OCC_TEST_QA_CODEX_TOKEN_FILE, "Codex credential");
  const model = process.env.OCC_TEST_QA_CODEX_MODEL;
  const prompt = process.env.OCC_TEST_CODEX_LINEAR_PROMPT;
  const toolName = process.env.OCC_TEST_CODEX_LINEAR_TOOL_NAME;
  const resultPattern = process.env.OCC_TEST_CODEX_LINEAR_RESULT_EXPECT;
  assert.ok(model?.trim(), "Select an authorized Codex model with OCC_TEST_QA_CODEX_MODEL");
  assert.ok(prompt?.trim(), "OCC_TEST_CODEX_LINEAR_PROMPT must request a harmless Linear read");
  assert.ok(toolName?.trim(), "OCC_TEST_CODEX_LINEAR_TOOL_NAME must identify the real read tool");
  assert.ok(
    resultPattern?.trim(),
    "OCC_TEST_CODEX_LINEAR_RESULT_EXPECT must identify known Linear data",
  );

  const quickstart = fileURLToPath(
    new URL("../../docs/snippets/openshell-quickstart/", import.meta.url),
  );
  const f = await createQaInstallation(context, "kubernetes", artifacts, {
    repositoryInputs: false,
    sandboxDriver: "openshell",
    sandboxNetworkPolicyFile: join(quickstart, "plugin-network-policy.yaml"),
  });
  const native = createNativePluginAssertions({
    execGateway: (target, args) => f.execRole(target, "gateway", args),
    execCodex: (target, args) => f.execRole(target, "agent", args),
    waitFor,
    proofMode: "codex",
  });
  let deployedAgent;
  let sessionKey;
  try {
    // Start with the shipped architecture-specific ceiling. Apply the operator's catalog
    // and artifact configuration before the first Agent deployment.
    await f.run("node", [join(quickstart, "configure-installation.mts")]);
    const installation = loadYaml(
      await readFile(join(f.stateDirectory, "installation.yaml"), "utf8"),
    );
    await f.saveInstallation(installation);
    const base = `/namespaces/${f.namespace.id}`;
    const name = `linear-read-${f.suffix}`;
    const source = await f.api("POST", `${base}/credential-sources`, {
      name: `${name}-source`,
      type: "static",
      config: { provider_preset: "codex-pat" },
      secret: token,
    });
    assert.equal(source.state, "ready");
    const configuration = await f.api(
      "POST",
      `${base}/configurations`,
      JSON.parse(
        await f.run("jq", [
          "-n",
          "--arg",
          "model",
          model,
          "-f",
          join(quickstart, "codex-configuration.jq"),
        ]),
      ),
    );
    const agent = await f.api("POST", `${base}/agents`, {
      name,
      configurationId: configuration.id,
      executionMode: "dedicated",
      gatewayManagedMode: true,
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    });
    agent.preset = "Codex";
    f.agents.push(agent);

    // Catalog discovery uses no credential. The Agent has operate access only to
    // its own model Source and obtains its transport through the supported API.
    const agentPath = `${base}/agents/${agent.id}`;
    const { plugins } = await f.api("POST", `${agentPath}/plugins`, { q: "linear" });
    const [linear] = plugins.filter(
      (entry) => entry.name === "Linear" && entry.available !== false,
    );
    assert.equal(linear?.id, "codex-plugin:linear@openai-curated-remote");
    const pluginId = linear.id;
    await f.api("PATCH", agentPath, {
      configurationId: configuration.id,
      plugins: {
        [pluginId]: {
          enabled: true,
          toolDefaults: { enabled: true, approval: "write_actions", reviewer: "human" },
        },
      },
    });
    const role = await f.api("POST", `${base}/iam/roles`, {
      name: `${name}-source-use`,
      permissions: [{ action: "operate", resourceKind: "credential_source" }],
    });
    await f.api("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: agent.servicePrincipalId,
      roleId: role.id,
      resourceKind: "credential_source",
      resourceId: source.id,
    });
    await f.api("POST", `${agentPath}/runtime-credentials`, {});
    deployedAgent = agent;
    const { revision, status: deployment } = await f.deployAndWait(agent);
    assert.equal((await f.api("GET", agentPath)).activeRevisionId, revision.id);
    assert.deepEqual(
      deployment.warnings ?? [],
      [],
      "Linear must be installed without an authentication warning",
    );
    assert.equal(agent.revision.plugins.plugins[pluginId].enabled, true);

    // Kubernetes access below observes the deployed runtime and forwards its API;
    // it does not change configuration, credentials, Pods, or native state.
    const harness = await f.pod(agent, "agent");
    assert.equal(harness.metadata.labels["openclaw.dev/network-profile"], "provider-fenced-v1");
    const owner = harness.metadata.ownerReferences?.find(({ kind }) => kind === "Sandbox");
    assert.ok(owner?.name && owner.uid, "OpenShell must own the actual Codex Harness Pod");
    const sandbox = await f.resource(
      "sandboxes.agents.x-k8s.io",
      owner.name,
      harness.metadata.namespace,
    );
    assert.equal(sandbox.metadata.uid, owner.uid);

    // Query installed state from the Gateway's existing authorized connection
    // inputs. Its reusable transport token never leaves the Gateway container.
    const installed = await f.execRole(agent, "gateway", [
      "node",
      "-e",
      nativeReadScript,
      "plugin/installed",
    ]);
    assert.deepEqual(JSON.parse(installed.stdout), { installed: true, enabled: true });
    sessionKey = `agent:main:linear-read-${randomUUID()}`;
    const turnMarker = `LINEAR_READ_${randomUUID()}`;
    const routed = await f.run(
      "kubectl",
      [
        "--kubeconfig",
        join(f.stateDirectory, "kubeconfig"),
        "--context",
        `k3d-${f.cluster}`,
        "exec",
        "-i",
        "--namespace",
        f.state.platformNamespace,
        "deployment/openclaw-enterprise-api",
        "-c",
        "api",
        "--",
        "node",
        "--input-type=module",
        "-",
      ],
      {
        input: `await (${sendLinearRead.toString()})(${JSON.stringify({
          namespaceId: agent.namespaceId,
          agentId: agent.id,
          sessionKey,
          prompt: `${prompt}\nUse only the installed Linear plugin for a fresh read. Do not make changes, run shell commands, or use unrelated tools. If Linear is unavailable, report that directly. Include this marker in your final response: ${turnMarker}`,
        })});`,
        timeout: 660_000,
        allowExitCodes: [0, 1],
        privateFailureOutput: true,
      },
    );
    const receipt = routed.split("\n").find((line) => line.startsWith("OCE_LINEAR_READ "));
    assert.ok(receipt, "OCE Gateway route must return a turn receipt");
    const turn = JSON.parse(receipt.slice("OCE_LINEAR_READ ".length));
    assert.equal(turn.ok, true, `OCE Gateway turn failed at ${turn.stage}`);
    // A model claim is insufficient: require the exact native call linked to a
    // successful result matching known Linear data in this marked Agent turn.
    const toolEvidence = await native
      .assertSessionToolCallEvidence(agent, {
        sessionKey,
        turnMarker,
        toolName,
        resultPattern,
      })
      .catch(() => {
        // The assertion's diagnostics can contain the private upstream result.
        throw new Error("The marked Linear turn has no verified call and matching result.");
      });
    const evidence = await f.record("linear-read", {
      agentId: agent.id,
      revisionId: agent.revision.id,
      pluginId,
      toolName,
      installedAndUsed: true,
      nativeToolResultVerified: true,
      gatewayRunId: turn.runId,
      sessionId: toolEvidence.sessionId,
      toolCallId: toolEvidence.toolCallId,
      setup: "shipped Kubernetes/OpenShell installation and public OCE provisioning APIs",
    });
    return {
      evidence,
      outcome: "Linear read through the installed plugin in a real OpenShell Agent turn",
    };
  } catch (error) {
    // Preserve private, bounded failure evidence before normal API cleanup. Raw
    // runtime logs are not public QA artifacts and never replace the failed assertion.
    if (deployedAgent?.revision !== undefined) {
      const base = `/namespaces/${deployedAgent.namespaceId}/agents/${deployedAgent.id}/deployments/${deployedAgent.revision.id}`;
      for (const source of ["agent", "gateway"]) {
        try {
          const logs = await f.api("GET", `${base}/runtime/logs?source=${source}&tailLines=200`);
          await writeFile(
            join(f.directory, `linear-failure-${source}.json`),
            JSON.stringify(logs),
            { mode: 0o600 },
          );
        } catch {
          /* Keep the original failure if logs are unavailable. */
        }
      }
      let binding;
      if (sessionKey !== undefined) {
        try {
          binding = await native.readCodexSessionBinding(deployedAgent, { sessionKey });
        } catch {
          /* A turn can fail before it creates a native binding. */
        }
      }
      for (const [method, params, name] of [
        ["mcpServerStatus/list", { threadId: binding?.threadId, serverName: "codex_apps" }, "mcp"],
        ["config/read", { includeLayers: false }, "plugin-config"],
      ]) {
        try {
          const status = await f.execRole(deployedAgent, "gateway", [
            "node",
            "-e",
            nativeReadScript,
            method,
            JSON.stringify(params),
          ]);
          await writeFile(join(f.directory, `linear-failure-${name}.json`), status.stdout, {
            mode: 0o600,
          });
        } catch {
          /* Keep the original failure if native observation is unavailable. */
        }
      }
      await f.record("linear-failure", {
        agentId: deployedAgent.id,
        revisionId: deployedAgent.revision.id,
        privateDiagnostics: f.directory,
      });
    }
    throw redactQaError(error);
  }
}
