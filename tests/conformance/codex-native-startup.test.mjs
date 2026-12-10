import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT,
  codexLaunchEntrypoint,
  PLUGIN_RUNTIME_HELPERS,
  RUNTIME_WRAPPER_COMMAND,
} from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { CODEX_IMPORTED_PLUGINS_RUNTIME } from "../../apps/controller/src/drivers/compute/kubernetes/codex-imported-plugins-runtime.ts";
import { MANAGED_PLUGIN_CREDENTIAL_HELPER } from "../../apps/controller/src/drivers/sandbox/openshell/plugin-runtime.ts";
import { nodeProgramArguments } from "../../apps/controller/src/drivers/compute/node-program.ts";
import { workspaceSetupVerifier } from "../../apps/controller/src/drivers/compute/workspace-setup-runtime.ts";
import { sandboxCommand } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import {
  STAGED_HARNESS_ACTIVATE,
  STAGED_HARNESS_PREPARE,
  stagedHarnessSupervisor,
} from "../../apps/controller/src/drivers/sandbox/openshell/staged-harness.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitUntil } from "../helpers/wait-for.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { inspectOpenShellCodexCommand } from "../fixtures/openshell-codex-command.ts";
import { providerEndpointFixture } from "../fixtures/kubernetes-provider-endpoint.mjs";
import {
  modelProbeReliabilityCases,
  probeFailure,
  probeTimeout,
  transientProbeRetryCases,
} from "./codex-native-startup-retry-cases.ts";
import { startSupervisor } from "./workspace-node-supervisor-fixture.ts";

test("staged Codex account launch fits the native command limit with a workspace Node", () => {
  const child = codexLaunchEntrypoint({
    providerOwned: true,
    protected: false,
    openShellProgram: "account",
    withNode: true,
    workspaceSetup: false,
  });
  const launch = sandboxCommand(
    [...RUNTIME_WRAPPER_COMMAND, ...nodeProgramArguments(child)],
    [],
    true,
    "chatgptAuthTokens",
    undefined,
  );
  const staged = sandboxCommand(
    [...RUNTIME_WRAPPER_COMMAND, ...nodeProgramArguments(stagedHarnessSupervisor(launch))],
    [],
    true,
    "api_key",
    undefined,
  );
  assert.ok(Buffer.byteLength(JSON.stringify(staged)) <= 65_536);
});

test("staged local Codex plugins fit the OpenShell command limit with workspace setup and Node", () => {
  const setup = {
    id: "wks_45af12694dee471d92712910cfc50d74",
    namespaceId: "ns_b9ec26bf69674b39a9bc941c62294ec9",
    agentId: "ag_353002cbd1694c5193bc661b6db4ec76",
    defaultsId: "wd_be08fb6c185e4a93b65f38f92627e5e7",
  };
  const verifier = workspaceSetupVerifier(setup, { environment: "OPENCLAW_WORKSPACE_DIR" });
  for (const [openShellProgram, loginMode] of [
    ["ordinary", "api_key"],
    ["account", "chatgptAuthTokens"],
    ["pat", "codex_pat"],
  ]) {
    const child =
      verifier +
      codexLaunchEntrypoint({
        nativePlugins: true,
        providerOwned: true,
        protected: false,
        openShellProgram,
        withNode: true,
        workspaceSetup: true,
        directCredentialShellEnv: true,
      });
    const launch = sandboxCommand(
      [...RUNTIME_WRAPPER_COMMAND, ...nodeProgramArguments(child)],
      [],
      false,
      loginMode,
      setup,
    );
    const staged = sandboxCommand(
      [
        ...RUNTIME_WRAPPER_COMMAND,
        ...nodeProgramArguments(stagedHarnessSupervisor(launch, undefined, "codex")),
      ],
      [],
      false,
      "api_key",
      undefined,
    );
    for (const [phase, command] of Object.entries({ launch, staged })) {
      const size = Buffer.byteLength(JSON.stringify(command));
      assert.ok(size <= 65_536, `${openShellProgram} ${phase} command is ${size} bytes`);
    }
  }
});

test("public Codex MCP startup refuses a cached native OAuth login", async (t) => {
  const authArgs = new Function(
    "require",
    PLUGIN_RUNTIME_HELPERS +
      CODEX_IMPORTED_PLUGINS_RUNTIME +
      "\nreturn importedCodexAuthArguments;",
  )(createRequire(import.meta.url));
  const home = await temporaryDirectory(t, "oce-codex-public-");
  const manifest = { nativePlugins: [{ servers: [{ name: "inventory", tools: ["count"] }] }] };
  assert.deepEqual(authArgs(manifest, home), ["-c", 'mcp_oauth_credentials_store="file"']);
  await writeFile(join(home, ".credentials.json"), "{}");
  assert.throws(() => authArgs(manifest, home), /does not match the admitted release or policy/);
});

test("local Codex startup refuses unverified archives, escaping files and unbound MCP before install", async () => {
  const prepare = new Function(
    "require",
    "process",
    PLUGIN_RUNTIME_HELPERS +
      MANAGED_PLUGIN_CREDENTIAL_HELPER +
      CODEX_IMPORTED_PLUGINS_RUNTIME +
      "\nreturn prepareImportedCodexPlugins;",
  )(createRequire(import.meta.url), { env: {} });
  const digest = "a".repeat(64);
  const name = "oce-" + digest.slice(0, 24);
  const version = "1.0.0";
  const base = "plugins/" + name;
  const files = {
    ".agents/plugins/marketplace.json": JSON.stringify({
      name: "oce-imports",
      plugins: [
        {
          name,
          source: { source: "local", path: "./" + base },
          policy: { authentication: "ON_USE" },
        },
      ],
    }),
    [base + "/.codex-plugin/plugin.json"]: JSON.stringify({ name, version }),
  };
  const server = {
    name: "inventory",
    credentialEnvironment: "PLUGIN_MCP_INVENTORY_TOKEN",
    tools: ["count"],
  };
  function manifest(extra, servers = []) {
    const nativePluginArchive = gzipSync(JSON.stringify({ ...files, ...extra })).toString("base64");
    return {
      selections: {},
      nativePlugins: [{ name, digest, version, servers }],
      nativePluginArchive,
      nativePluginArchiveSha256: createHash("sha256").update(nativePluginArchive).digest("hex"),
    };
  }
  const mcp = (auth) => ({
    [base + "/.mcp.json"]: JSON.stringify({
      mcpServers: {
        inventory: {
          url: "https://inventory.example.test/mcp",
          ...auth,
          enabled_tools: server.tools,
        },
      },
    }),
  });
  const managed = mcp({ bearer_token_env_var: server.credentialEnvironment });
  const anonymous = { name: server.name, tools: server.tools };
  for (const input of [
    { ...manifest({}), nativePluginArchiveSha256: "0".repeat(64) },
    { ...manifest({}), nativePluginChunks: 1 },
    manifest({ [base + "/skills/count/../../.mcp.json"]: "unsafe" }),
    manifest(managed, [server]),
    manifest(managed, [anonymous]),
    manifest(mcp({ http_headers: { authorization: "unexpected" } }), [anonymous]),
    manifest(mcp({ env_http_headers: { authorization: "UNEXPECTED" } }), [anonymous]),
  ]) {
    await assert.rejects(
      prepare(input, "codex", ["app-server"], {
        env: { [server.credentialEnvironment]: "not-a-placeholder" },
      }),
      /does not match the admitted release or policy/,
    );
  }
});
test("local Codex startup refuses workspace grants beyond the selected server and tools", async () => {
  const verify = new Function(
    "require",
    PLUGIN_RUNTIME_HELPERS + CODEX_IMPORTED_PLUGINS_RUNTIME + "\nreturn checkImportedCodexPolicy;",
  )(createRequire(import.meta.url));
  const id = "inventory@oce-imports";
  const selected = [{ id, servers: [{ name: "stock", tools: ["count"] }] }];
  const policy = () => ({
    features: { plugins: true, apps: false, remote_plugin: false },
    plugins: {
      _default: { enabled: false },
      [id]: { enabled: true, mcp_servers: { stock: { enabled_tools: ["count"] } } },
    },
  });
  const check = (config) =>
    verify(
      async (method, { cwd }) => {
        assert.equal(method, "config/read");
        assert.equal(cwd, "/workspace");
        return { config };
      },
      selected,
      "/workspace",
    );
  await check(policy());
  const wider = policy();
  wider.plugins[id].mcp_servers.stock.enabled_tools.push("write");
  for (const config of [
    wider,
    { ...policy(), mcp_servers: { stock: { url: "https://other.example.test/mcp" } } },
    { ...policy(), plugins: { ...policy().plugins, "extra@elsewhere": { enabled: true } } },
  ]) {
    await assert.rejects(check(config), /does not match the admitted release or policy/);
  }
});

import { pluginRuntimeEnvironment } from "../../apps/controller/src/drivers/compute/plugin-runtime.ts";
import {
  checkCodexStartup,
  createCodexStartup,
  login,
  probe,
  timedOut,
} from "../fixtures/codex-native-startup.mjs";
import {
  checkBoundedOutputTail,
  checkBoundedProbeEvents,
  checkFailureOutputClasses,
  checkNoRetryOutput,
  checkProbeEventPrecedence,
  codexProbeEvents,
} from "./codex-failure-output-classifier-cases.ts";
import { registerCodexPatLoginRetryCases } from "./codex-native-startup-login-retry-cases.ts";

/** @type {import("../fixtures/codex-native-startup-types.ts").StartupExpectation & { code: "READY" }} */
const ready = {
  phases: [
    ["codex-login", "ok"],
    ["model-probe", "ok"],
    ["native-spawn", "ok"],
  ],
  code: "READY",
};
/**
 * @param {import("../fixtures/codex-native-startup-types.ts").LoginFailureCode} [code]
 * @returns {import("../fixtures/codex-native-startup-types.ts").StartupExpectation & { check: "login"; code: import("../fixtures/codex-native-startup-types.ts").LoginFailureCode }}
 */
function loginFailure(code = "LOGIN_FAILED") {
  return { phases: [["codex-login", "failed"]], check: "login", code };
}
const probeAuthenticationFailure = { ...probeFailure(), code: "AUTHENTICATION_FAILED" };

const { errorEvent, failedTurn } = codexProbeEvents;

test("verifier-only Codex refuses enabled plugins with API-key login before app-server spawn", (t) => {
  // Login/probe output is scripted here; the generated wrapper owns this refusal.
  // No fake plugin response is used to establish installation behavior.
  const runtime = createCodexStartup(t, {
    transportToken: "verifier",
    native: [
      login(),
      probe([
        { type: "turn.started" },
        { type: "item.completed", item: { type: "agent_message", text: "READY" } },
        { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
      ]),
    ],
    environment: pluginRuntimeEnvironment({
      kind: "codex",
      selections: { "codex-plugin:linear@openai-curated-remote": { enabled: true } },
    }),
  });
  assert.throws(() => runtime.start(), /API-key authentication cannot install them/);
  assert.equal(runtime.appServerStarts, 0);
  assert.equal(runtime.marker(), undefined);
  runtime.assertNativeScriptConsumed();
});

test("the OpenShell PAT launcher serves a disabled-only Agent without a plugin preparation session", (t) => {
  const runtime = createCodexStartup(t, {
    providerPat: true,
    transportToken: "verifier",
    environment: pluginRuntimeEnvironment({
      kind: "codex",
      selections: { "codex-plugin:linear@openai-curated-remote": { enabled: false } },
    }),
    native: [
      login(),
      probe([
        { type: "turn.started" },
        { type: "item.completed", item: { type: "agent_message", text: "READY" } },
        { type: "turn.completed" },
      ]),
    ],
  });
  runtime.start();
  runtime.assertNativeScriptConsumed();
  // A preparation session would start a second, stdio app-server before the serving process.
  assert.equal(runtime.appServerSpawns.length, 1);
  assert.ok(runtime.appServerSpawns[0].args.includes("ws://0.0.0.0:4500"));
  assert.ok(runtime.marker());
});

// Component conformance: scripted native output, real generated entrypoint and status handler.
test("Codex runtime gates startup and readiness on a successful native authentication turn", async (t) => {
  const started = { type: "turn.started" };
  const assistant = { type: "item.completed", item: { type: "agent_message", text: "READY" } };
  const completed = { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } };
  const missingModelMessage =
    "unexpected status 404 Not Found: The model `gpt-4.1` does not exist or you do not have access to it.";
  const advisory = {
    type: "item.completed",
    item: errorEvent("Model catalog metadata unavailable"),
  };
  const recoveredStreamError = errorEvent(
    "Reconnecting... 1/3 stream disconnected before completion",
  );
  const recoveredRetryingSamplingError = errorEvent(
    "Reconnecting... 2/3 stream disconnected - retrying sampling request",
  );
  const completedTurn = (...events) => [started, ...events, assistant, completed];
  // The pinned CLI reports the denied upgrade as retry errors and the HTTPS switch
  // as an advisory item. The fixture replays those events through the real wrapper.
  const threadStarted = { type: "thread.started", thread_id: "fixture-thread" };
  const completedFallbackTurn = (...events) => [threadStarted, ...completedTurn(...events)];
  const deniedUpgrade =
    'unexpected status 403 Forbidden: {"error":"unsupported_l7_protocol","detail":"HTTP upgrade is not supported for REST endpoints; use a separate protocol: websocket endpoint with explicit message rules"}, url: wss://chatgpt.com/backend-api/codex/responses';
  const detailFirstDenial =
    'unexpected status 403 Forbidden: {"detail":"HTTP upgrade is not supported for REST endpoints; use a separate protocol: websocket endpoint with explicit message rules","error":"unsupported_l7_protocol"}, url: wss://chatgpt.com/backend-api/codex/responses';
  const reconnectUpgrade = (cause = deniedUpgrade, attempts = "2/5") =>
    errorEvent("Reconnecting... " + attempts + " (" + cause + ")");
  const fallbackAdvisory = (cause) => ({
    type: "item.completed",
    item: {
      id: "item_0",
      ...errorEvent("Falling back from WebSockets to HTTPS transport. " + cause),
    },
  });
  const httpsFallback = fallbackAdvisory(deniedUpgrade);
  const denialWithExtraField = deniedUpgrade.replace('{"error"', '{"policy":"denied","error"');
  const forbiddenUpgradeFailure = probeFailure(
    { kind: "PROBE_STATUS", detail: "error-event" },
    { status: 403 },
  );
  const scenarios = [
    {
      name: "protected profile without enrollment refuses before any native process",
      protectedInference: "missing",
      native: [],
    },
    {
      name: "protected probe refuses an unexpected native stream retry",
      protectedInference: "signed",
      events: completedTurn(recoveredStreamError),
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      // Finding 1599: a protected profile retries nothing, so a transient failure that earns
      // an unprotected probe its one retry is held at once, after one business request.
      name: "protected transient probe error never starts a second business request",
      protectedInference: "signed",
      native: [login(), probe([started, errorEvent("connection refused")], { status: 1 })],
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      name: "protected transient failed turn never starts a second business request",
      protectedInference: "signed",
      native: [
        login(),
        probe([started, failedTurn("unexpected status 502: upstream")], { status: 1 }),
      ],
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "turn-failed" }, { status: 502 }),
    },
    {
      name: "provider PAT placeholder uses native auth storage before the model probe",
      providerPat: true,
      events: completedTurn(),
      expect: ready,
    },
    {
      name: "OpenShell provider PAT accepts the released error-first denial after HTTPS answers",
      providerPat: true,
      events: completedFallbackTurn(
        ...["2/5", "3/5", "4/5", "5/5"].map((attempts) =>
          reconnectUpgrade(deniedUpgrade, attempts),
        ),
        httpsFallback,
      ),
      expect: ready,
    },
    {
      name: "OpenShell provider PAT also accepts the equivalent detail-first denial",
      providerPat: true,
      events: completedFallbackTurn(
        reconnectUpgrade(detailFirstDenial),
        fallbackAdvisory(detailFirstDenial),
      ),
      expect: ready,
    },
    {
      name: "ordinary Codex authentication cannot recover an OpenShell upgrade denial",
      events: completedFallbackTurn(reconnectUpgrade(), httpsFallback),
      expect: forbiddenUpgradeFailure,
    },
    {
      name: "protected PAT authentication cannot recover an OpenShell upgrade denial",
      protectedInference: "signed",
      providerPat: true,
      events: completedFallbackTurn(reconnectUpgrade(), httpsFallback),
      expect: forbiddenUpgradeFailure,
    },
    ...[
      ["wrong host", deniedUpgrade.replace("chatgpt.com", "example.com")],
      ["wrong path", deniedUpgrade.replace("/responses", "/models")],
      ["query parameter", deniedUpgrade + "?fixture=1"],
      ["URL user information", deniedUpgrade.replace("wss://", "wss://fixture@")],
      ["wrong status", deniedUpgrade.replace("403 Forbidden", "401 Unauthorized")],
      [
        "method denied",
        deniedUpgrade.replace(
          "HTTP upgrade is not supported for REST endpoints; use a separate protocol: websocket endpoint with explicit message rules",
          "POST is not allowed for this endpoint",
        ),
      ],
      ["wrong protocol code", deniedUpgrade.replace("unsupported_l7_protocol", "policy_denied")],
      ["an unexpected body field", denialWithExtraField],
    ].map(([label, cause]) => ({
      name: "OpenShell provider PAT refuses a reconnect with " + label,
      providerPat: true,
      events: completedFallbackTurn(reconnectUpgrade(cause), httpsFallback),
      expect:
        label === "wrong status"
          ? probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }, { status: 401 })
          : forbiddenUpgradeFailure,
    })),
    ...[
      [
        "an invalid native retry limit",
        completedFallbackTurn(reconnectUpgrade(deniedUpgrade, "2/11"), httpsFallback),
      ],
      [
        "too many retry events",
        completedFallbackTurn(
          ...Array.from({ length: 11 }, () => reconnectUpgrade()),
          httpsFallback,
        ),
      ],
      [
        "an unrelated reconnect",
        completedFallbackTurn(reconnectUpgrade(), httpsFallback, recoveredStreamError),
      ],
      ["no fallback advisory", completedFallbackTurn(reconnectUpgrade())],
      ["a different fallback advisory", completedFallbackTurn(reconnectUpgrade(), advisory)],
      [
        "an unexpected field in the fallback advisory",
        completedFallbackTurn(reconnectUpgrade(), fallbackAdvisory(denialWithExtraField)),
      ],
      [
        "a second thread",
        completedFallbackTurn(
          reconnectUpgrade(),
          { ...threadStarted, thread_id: "second-thread" },
          httpsFallback,
        ),
      ],
      ["no thread marker", completedTurn(reconnectUpgrade(), httpsFallback)],
      [
        "a reconnect after the fallback advisory",
        completedFallbackTurn(reconnectUpgrade(), httpsFallback, reconnectUpgrade(), httpsFallback),
      ],
      [
        "a second turn",
        [...completedFallbackTurn(reconnectUpgrade(), httpsFallback), ...completedTurn()],
      ],
      [
        "a nonfinal turn completion",
        [...completedFallbackTurn(reconnectUpgrade(), httpsFallback), advisory],
      ],
      [
        "no turn completion",
        [threadStarted, started, reconnectUpgrade(), httpsFallback, assistant],
      ],
      [
        "no answer after the transport failure",
        [threadStarted, started, assistant, reconnectUpgrade(), httpsFallback, completed],
      ],
    ].map(([label, events]) => ({
      name: "OpenShell provider PAT remains unready with " + label,
      providerPat: true,
      events,
      expect: forbiddenUpgradeFailure,
    })),
    ...[
      ["a nonzero exit", { status: 1 }],
      ["a signal", { status: null, signal: "SIGTERM" }],
      ["a timeout", timedOut],
    ].map(([label, result]) => ({
      name: "OpenShell provider PAT remains unready after " + label,
      providerPat: true,
      events: completedFallbackTurn(reconnectUpgrade(), httpsFallback),
      result,
      expect: forbiddenUpgradeFailure,
    })),
    ...[
      failedTurn("unexpected status 403 Forbidden: credential rejected"),
      errorEvent("unexpected status 401 Unauthorized: credential rejected"),
    ].map((refusal) => ({
      name:
        "OpenShell provider PAT rejects a terminal HTTPS authorization failure in " + refusal.type,
      providerPat: true,
      events: [threadStarted, started, reconnectUpgrade(), httpsFallback, refusal],
      expect: probeAuthenticationFailure,
    })),
    {
      name: "OpenShell provider PAT rejects a tool event after fallback",
      providerPat: true,
      events: completedFallbackTurn(reconnectUpgrade(), httpsFallback, {
        type: "item.completed",
        item: { type: "command_execution" },
      }),
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "tool-event" }),
    },
    {
      name: "provider PAT metadata rejection keeps the revision unready",
      providerPat: true,
      native: [
        login({
          status: 1,
          stderr: "personal access token metadata request failed with status 401 Unauthorized",
        }),
      ],
      expect: loginFailure("AUTHENTICATION_FAILED"),
      loginClasses: ["http_401_403"],
    },
    {
      name: "verifier-only app server starts without exposing either token input",
      transportToken: "verifier",
      events: completedTurn(),
      expect: ready,
    },
    {
      name: "delayed retry uses only the remaining budget",
      native: [login(), probe([], timedOut, 30000), probe([], timedOut, 500)],
      retryAfterMs: 30500,
      expect: probeTimeout,
      probeCodes: ["MODEL_PROBE_TIMEOUT", "MODEL_PROBE_TIMEOUT"],
    },
    {
      name: "expired retry budget starts no process",
      native: [login(), probe([], timedOut, 30000)],
      retryAfterMs: 32000,
      expect: probeTimeout,
      probeCodes: ["MODEL_PROBE_TIMEOUT"],
    },
    {
      name: "tool output followed by timeout is not retried",
      events: [started, { type: "item.completed", item: { type: "command_execution" } }],
      result: {
        error: { code: "ETIMEDOUT" },
      },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "tool-event" }),
    },
    {
      name: "rejection followed by timeout is not retried",
      events: [errorEvent("authentication rejected")],
      result: {
        error: { code: "ETIMEDOUT" },
      },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      name: "malformed output followed by timeout is not retried",
      events: [],
      result: { error: { code: "ETIMEDOUT" }, stdout: "not-json" },
      expect: probeFailure({ kind: "INVALID_OUTPUT", detail: "json" }),
    },
    {
      name: "model timeout recovers on the second attempt",
      native: [login(), probe([], timedOut, 30000), probe(completedTurn())],
      retryAfterMs: 1000,
      expect: ready,
      probeCodes: ["MODEL_PROBE_TIMEOUT", "READY"],
    },
    {
      name: "model timeout exhausts two attempts",
      native: [login(), probe([], timedOut, 30000), probe([], timedOut, 30000)],
      retryAfterMs: 1000,
      expect: probeTimeout,
      probeCodes: ["MODEL_PROBE_TIMEOUT", "MODEL_PROBE_TIMEOUT"],
    },
    {
      name: "malformed model output is not retried",
      events: [],
      result: { stdout: "not-json" },
      expect: probeFailure({ kind: "INVALID_OUTPUT", detail: "json" }),
    },
    {
      name: "non-event model output is not retried",
      events: [],
      result: { stdout: "null" },
      expect: probeFailure({ kind: "INVALID_OUTPUT", detail: "shape" }),
    },
    { name: "failed login", native: [login({ status: 1 })], expect: loginFailure() },
    {
      name: "API-key login timeout is not retried",
      native: [login(timedOut)],
      expect: loginFailure(),
    },
    {
      name: "access-token spawn failure is not retried",
      loginMode: "codex_pat",
      native: [login({ status: null, error: { code: "ENOENT" } })],
      expect: loginFailure(),
      loginClasses: ["empty"],
    },
    {
      name: "access-token login refusal is not retried",
      loginMode: "codex_pat",
      native: [login({ status: 1 })],
      expect: loginFailure(),
      loginClasses: ["empty"],
    },
    {
      // Native text observed from codex-cli 0.154 with a revoked access token.
      name: "access-token login credential rejection is a deterministic authentication failure",
      loginMode: "codex_pat",
      native: [
        login({
          status: 1,
          stderr:
            "Error logging in with access token: personal access token metadata request failed with status 403 Forbidden\n",
        }),
      ],
      expect: loginFailure("AUTHENTICATION_FAILED"),
      loginClasses: ["http_401_403"],
    },
    {
      // Finding 2017: a transport error is a reliability failure, retried before it is held.
      name: "access-token login transport error is retried, then held as a login failure",
      loginMode: "codex_pat",
      native: Array.from({ length: 5 }, () =>
        login({
          status: 1,
          stderr:
            "Error logging in with access token: failed to request personal access token metadata: error sending request for url (https://auth.openai.com/)\n",
        }),
      ),
      expect: loginFailure(),
      loginClasses: ["network", "network", "network", "network", "network"],
      loginPauses: [1000, 2000, 4000, 8000],
    },
    {
      name: "access-token login recovers one timeout before probing",
      loginMode: "codex_pat",
      native: [login(timedOut), login(), probe(completedTurn())],
      expect: ready,
      loginClasses: ["timeout"],
    },
    {
      name: "access-token login stops after three timeouts",
      loginMode: "codex_pat",
      native: [login(timedOut, 30000), login(timedOut, 30000), login(timedOut, 30000)],
      expect: loginFailure(),
      loginClasses: ["timeout", "timeout", "timeout"],
    },
    {
      name: "service account token uses native access-token login before probe and clears credentials",
      loginMode: "codex_pat",
      events: completedTurn(),
      expect: ready,
    },
    {
      name: "nonfatal advisory followed by completed assistant turn",
      events: completedTurn(advisory),
      expect: ready,
    },
    {
      name: "recovered native stream error during active turn",
      events: completedTurn(recoveredStreamError),
      expect: ready,
    },
    {
      name: "recovered native sampling retry error during active turn",
      events: completedTurn(recoveredRetryingSamplingError),
      expect: ready,
    },
    {
      name: "fatal top-level error despite assistant output",
      events: [started, assistant, errorEvent("authentication failed"), completed],
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      name: "reconnecting error with auth marker remains fatal",
      events: completedTurn(
        errorEvent("Reconnecting... 1/3 stream disconnected before completion after 401 auth"),
      ),
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      name: "recovered native stream error with provider detail during active turn",
      events: completedTurn(
        errorEvent(
          "Reconnecting... 1/5 (stream disconnected before completion: connection reset by peer)",
        ),
      ),
      expect: ready,
    },
    {
      name: "reconnecting error after completed turn remains fatal",
      events: [started, assistant, completed, recoveredStreamError],
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      name: "reconnecting error before the turn starts remains fatal",
      events: [recoveredStreamError, started, assistant, completed],
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    ...[
      [
        "with auth detail",
        "Reconnecting... 1/3 stream disconnected before completion: 401 Unauthorized",
      ],
      [
        "with credential detail",
        "Reconnecting... 1/3 stream disconnected before completion: invalid credential",
      ],
      ["with an unknown reason", "Reconnecting... 1/3 request failed with status 500", 500],
      ["with trailing reason text", "Reconnecting... 1/3 stream disconnected before completionist"],
      ["not at the start", "Error: Reconnecting... 1/3 stream disconnected before completion"],
      ["past its retry limit", "Reconnecting... 4/3 stream disconnected before completion"],
      ["above the retry budget", "Reconnecting... 1/50 stream disconnected before completion"],
      ["with a zero attempt", "Reconnecting... 0/3 stream disconnected before completion"],
    ].map(([description, message, status]) => ({
      name: `reconnecting error ${description} remains fatal`,
      events: completedTurn(errorEvent(message)),
      expect: probeFailure(
        { kind: "PROBE_STATUS", detail: "error-event" },
        status ? { status } : undefined,
      ),
    })),
    {
      name: "unbounded reconnecting errors remain fatal",
      events: completedTurn(...Array.from({ length: 11 }, () => recoveredStreamError)),
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      name: "failed turn",
      events: [started, assistant, failedTurn("authentication failed")],
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "turn-failed" }),
    },
    {
      // Native terminal event observed from codex-cli 0.154 with an invalid API key.
      name: "provider credential rejection is a deterministic authentication failure",
      events: [
        started,
        errorEvent("unexpected status 401 Unauthorized: Incorrect API key provided"),
        failedTurn("unexpected status 401 Unauthorized: Incorrect API key provided"),
      ],
      result: { status: 1 },
      expect: probeAuthenticationFailure,
    },
    // A provider usage limit, quota or 429 is rate_limit, not a generic error-event or
    // failed turn. The log line keeps the HTTP status and a known code, never the text.
    {
      // Native text for an exhausted ChatGPT-plan Codex usage limit.
      name: "usage limit error event is a rate limit",
      events: [
        started,
        errorEvent(
          "You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again in 3 days.",
        ),
        failedTurn("You've hit your usage limit."),
      ],
      result: { status: 1 },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "rate_limit" }),
    },
    {
      name: "usage limit with a provider status and code is a rate limit",
      events: [
        started,
        errorEvent(
          'unexpected status 429 Too Many Requests: {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached for fixture-api-key"}}',
        ),
      ],
      result: { status: 1 },
      expect: probeFailure(
        { kind: "PROBE_STATUS", detail: "rate_limit" },
        { status: 429, code: "usage_limit_reached" },
      ),
    },
    {
      name: "exhausted 429 retries in a failed turn are a rate limit",
      events: [
        started,
        failedTurn("exceeded retry limit, last status: 429 Too Many Requests, request id: req_1"),
      ],
      result: { status: 1 },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "rate_limit" }, { status: 429 }),
    },
    {
      name: "exceeded API quota is a rate limit",
      events: [
        started,
        errorEvent(
          "Quota exceeded: You exceeded your current quota, please check your plan and billing details. (insufficient_quota)",
        ),
      ],
      result: { status: 1 },
      expect: probeFailure(
        { kind: "PROBE_STATUS", detail: "rate_limit" },
        { code: "insufficient_quota" },
      ),
    },
    {
      // Native text when a workspace owner's spend cap blocks the account.
      name: "workspace spend cap is a rate limit",
      events: [
        started,
        errorEvent(
          "You've reached the spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.",
        ),
      ],
      result: { status: 1 },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "rate_limit" }),
    },
    {
      name: "local disk quota is not a provider rate limit",
      events: [started, errorEvent("failed to write session: Disk quota exceeded")],
      result: { status: 1 },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "error-event" }),
    },
    {
      name: "completed turn without visible assistant",
      events: [started, advisory, completed],
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "no-reply" }),
    },
    {
      // Provider text that echoes the credential never reaches the cause.
      name: "provider text in a failed turn stays out of the cause",
      events: [
        started,
        failedTurn("unexpected status 400 Bad Request: model rejected for fixture-api-key"),
      ],
      result: { status: 1 },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "turn-failed" }, { status: 400 }),
    },
    {
      name: "a missing model is not retried",
      events: [
        started,
        failedTurn(
          'unexpected status 404 Not Found: {"error":{"code":"model_not_found","message":"no such model"}}',
        ),
      ],
      result: { status: 1 },
      expect: probeFailure(
        { kind: "PROBE_STATUS", detail: "model_not_found" },
        { status: 404, code: "model_not_found" },
      ),
    },
    // Stock Codex renders the provider's 404 message without its structured code.
    ...[
      ["the pinned CLI error names the requested model", missingModelMessage, 404, true],
      [
        "a reconnect repeats that refusal",
        `Reconnecting... 1/5 (${missingModelMessage}, request id: example)`,
        404,
        true,
      ],
      [
        "a missing endpoint is not a missing model",
        "unexpected status 404 Not Found: Unknown endpoint.",
        404,
        false,
      ],
      [
        "the provider names a different model",
        missingModelMessage.replace("gpt-4.1", "gpt-4.10"),
        404,
        false,
      ],
      [
        "a different status keeps its own cause",
        missingModelMessage.replace("404 Not Found", "400 Bad Request"),
        400,
        false,
      ],
      [
        "quoted status text is not a provider response",
        `example: ${missingModelMessage}`,
        404,
        false,
      ],
    ].map(([name, message, status, unavailable]) => ({
      name,
      events: [started, errorEvent(message)],
      result: { status: 1 },
      expect: probeFailure(
        { kind: "PROBE_STATUS", detail: unavailable ? "model_not_found" : "error-event" },
        unavailable ? { status, code: "model_not_found" } : { status },
      ),
    })),
    {
      name: "a server error naming the credential is not retried",
      events: [started, failedTurn("unexpected status 500: invalid api key for this server")],
      result: { status: 1 },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "turn-failed" }, { status: 500 }),
    },
    {
      name: "a rate limit with an overload marker is not retried",
      events: [started, failedTurn("rate limit reached while servers are overloaded")],
      result: { status: 1 },
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "rate_limit" }),
    },
    {
      // spawnSync kills a probe whose output overflows; that is not an outside kill.
      name: "a probe killed for oversized output is not retried",
      events: [],
      result: { status: null, signal: "SIGKILL", error: { code: "ENOBUFS" } },
      expect: probeFailure({ kind: "PROCESS_EXIT", detail: "error-ENOBUFS" }),
    },
    {
      name: "tool event despite completed assistant turn",
      events: completedTurn({
        type: "item.completed",
        item: { type: "command_execution", command: "echo READY", exit_code: 0 },
      }),
      expect: probeFailure({ kind: "PROBE_STATUS", detail: "tool-event" }),
    },
    {
      name: "nonzero native exit despite completed assistant turn",
      events: completedTurn(),
      result: { status: 1 },
      expect: probeFailure({ kind: "PROCESS_EXIT", detail: "exit-1" }),
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, (t) => {
      return checkCodexStartup(t, scenario);
    });
  }
});

// Finding 1576: one provider 5xx or dropped stream must not fail a deployment for good.
// A transient failure gets the single retry a model timeout gets, inside the same 61 s
// budget; the held cause is the last attempt's, marked as retried.
// Finding 2412: Codex runs hook commands outside its sandbox with its own environment, and
// sandboxed commands with the environment shell_environment_policy shapes. The sandbox
// cannot read the hook directory, so its commands keep the CA path the Pod set.
test("Codex app-server gives sandboxed commands the Pod's CA path, never the hook directory's", (t) => {
  const hookCa = "/home/node/.oce-native-hooks/gateway-ca.pem";
  const podCa = "/run/oce/repository-credentials/sessions/session/ca-bundle.pem";
  const readyTurn = probe([
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "READY" } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ]);
  for (const [name, shellCa, expected] of [
    ["without a hook CA copy, Codex keeps its settings", undefined, []],
    [
      "a Pod CA reaches sandboxed commands",
      podCa,
      ["-c", "shell_environment_policy.set.NODE_EXTRA_CA_CERTS=" + JSON.stringify(podCa)],
    ],
    [
      "without a Pod CA, sandboxed commands get none",
      "",
      ["-c", 'shell_environment_policy.exclude=["NODE_EXTRA_CA_CERTS"]'],
    ],
  ]) {
    const runtime = createCodexStartup(t, {
      native: [login(), readyTurn],
      environment: {
        NODE_EXTRA_CA_CERTS: hookCa,
        ...(shellCa === undefined ? {} : { OPENCLAW_SHELL_NODE_EXTRA_CA_CERTS: shellCa }),
      },
    });
    runtime.start();
    runtime.assertNativeScriptConsumed();
    assert.equal(runtime.appServerSpawns.length, 1, name);
    const [{ args, env }] = runtime.appServerSpawns;
    const caArguments = args.flatMap((argument, index) =>
      argument.includes("NODE_EXTRA_CA_CERTS") ? [args[index - 1], argument] : [],
    );
    assert.deepEqual(caArguments, expected, name);
    // Hook commands inherit the app-server's own environment.
    assert.equal(env.NODE_EXTRA_CA_CERTS, hookCa, name);
    assert.equal(Object.hasOwn(env, "OPENCLAW_SHELL_NODE_EXTRA_CA_CERTS"), false, name);
  }
});

// A Sandbox whose egress is an explicit proxy (loopback only, HTTPS_PROXY in the Harness
// environment) can reach the model only through it, so the program Compute renders for a
// provider-owned Sandbox other than OpenShell carries the standard proxy settings into the
// authentication probe when they are set. OpenShell's egress is transparent and its admitted
// commands keep their bytes, so its programs never carry them.
test("Codex authentication probe carries proxy settings only for an explicit-proxy launch", (t) => {
  const readyTurn = probe([
    { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: "READY" } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ]);
  const proxy = {
    HTTPS_PROXY: "http://127.0.0.1:3128",
    https_proxy: "http://127.0.0.1:3129",
    HTTP_PROXY: "http://127.0.0.1:3130",
    http_proxy: "http://127.0.0.1:3131",
    ALL_PROXY: "socks5://127.0.0.1:1080",
    all_proxy: "socks5://127.0.0.1:1081",
    NO_PROXY: "127.0.0.1,.fixture-no-proxy.test",
    no_proxy: ".fixture-lower-no-proxy.test",
  };
  const fixed = ["CODEX_HOME", "HOME", "PATH", "RUST_LOG"];
  const unrelated = { FTP_PROXY: "http://127.0.0.1:2121", OPENCLAW_UNRELATED: "1" };
  const openShellCa = { SSL_CERT_FILE: "/run/openshell/ca-bundle.crt" };
  const explicitProxy = codexLaunchEntrypoint({
    providerOwned: true,
    protected: false,
    explicitProxy: true,
  });
  for (const [name, entrypoint, environment, expected] of [
    [
      "an OpenShell launch keeps its probe environment",
      undefined,
      { ...openShellCa, ...proxy, ...unrelated },
      openShellCa,
    ],
    [
      "an explicit-proxy launch without proxy settings keeps the same environment",
      explicitProxy,
      { ...openShellCa, ...unrelated },
      openShellCa,
    ],
    ["an explicit proxy reaches the probe", explicitProxy, { ...proxy, ...unrelated }, proxy],
    [
      "empty proxy settings stay out",
      explicitProxy,
      Object.fromEntries(Object.keys(proxy).map((key) => [key, ""])),
      {},
    ],
  ]) {
    const runtime = createCodexStartup(t, { native: [login(), readyTurn], environment });
    runtime.start(entrypoint);
    runtime.assertNativeScriptConsumed();
    assert.equal(runtime.probeSpawns.length, 1, name);
    const [{ env }] = runtime.probeSpawns;
    assert.deepEqual(Object.keys(env).sort(), [...fixed, ...Object.keys(expected)].sort(), name);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(env[key], value, name);
    }
    // The serving app-server inherits the Harness environment as before.
    assert.equal(runtime.appServerSpawns.length, 1, name);
    for (const [key, value] of Object.entries(environment)) {
      assert.equal(runtime.appServerSpawns[0].env[key], value, name);
    }
    // No proxy value reaches a diagnostic line.
    for (const value of Object.values(proxy)) {
      assert.ok(!runtime.diagnostics.some((line) => line.includes(value)), name);
    }
  }
});

test("Compute preserves admitted Codex commands and forwards proxy settings on new provider launches", async (t) => {
  const environment = {
    HTTPS_PROXY: "http://127.0.0.1:3128",
    https_proxy: "http://127.0.0.1:3129",
    FTP_PROXY: "ignored",
  };
  for (const [label, implementation, legacy, forwards] of [
    ["existing non-OpenShell Sandbox", "fixture-provider", true, false],
    ["new non-OpenShell Sandbox", "fixture-provider", false, true],
    ["new OpenShell Sandbox", "openshell", false, false],
  ]) {
    await t.test(label, async (t) => {
      const fixture = providerEndpointFixture();
      // The fixture's original revision was admitted for OpenShell. Its pre-marker
      // provider snapshot is the same one non-OpenShell revisions used before this change.
      const prior = fixture.revision.compute.admission;
      assert.ok(prior?.endsWith("openshell-codex-launch:v1:"));
      const legacyAdmission = prior.slice(0, -"openshell-codex-launch:v1:".length);
      Object.assign(fixture.sandbox, { implementation });
      const revision = {
        ...fixture.revision,
        compute: {
          ...fixture.revision.compute,
          admission: legacy ? legacyAdmission : fixture.driver.admitRevision(fixture.revision),
        },
      };
      await fixture.prepare(revision);
      fixture.setGatewayServing();
      await fixture.prepare(revision);
      assert.equal(fixture.provisions.length, 1);
      const { command } = fixture.provisions[0].requirements;
      if (legacy) {
        // Keep the pre-proxy launch shape for this persisted admission. The
        // workspace supervisor now opts its OpenClaw child into namespace proof.
        assert.equal(
          createHash("sha256").update(JSON.stringify(command)).digest("hex"),
          "03d7beedec322d2fe8dab06e09d3c0f892eba4a6b798f27dea071719811ca41d",
          "a stored Sandbox must keep the command for its pre-proxy admission",
        );
      }
      const { supervisor, codex } = inspectOpenShellCodexCommand(t, command, {
        compact: false,
        current: false,
      });
      const runtime = createCodexStartup(t, {
        environment,
        native: [
          login(),
          probe([
            { type: "turn.started" },
            { type: "item.completed", item: { type: "agent_message", text: "READY" } },
            { type: "turn.completed" },
          ]),
        ],
      });
      runtime.start(codex);
      runtime.assertNativeScriptConsumed();
      assert.equal(runtime.appServerStarts, 1);
      const [{ env }] = runtime.probeSpawns;
      assert.equal(env.HTTPS_PROXY, forwards ? environment.HTTPS_PROXY : undefined);
      assert.equal(env.https_proxy, forwards ? environment.https_proxy : undefined);
      assert.equal(env.FTP_PROXY, undefined);
      if (forwards) {
        // Observe both children of the delivered supervisor, before native code
        // runs. Only Codex should inherit the provider's proxy, not the file worker.
        const directory = await mkdtemp(join(tmpdir(), "codex-proxy-supervisor-"));
        const observed = await startSupervisor(t, directory, {
          entrypoint: supervisor,
          env: { ...environment, OPENCLAW_NODE_SETUP_CODE: "fixture-node-setup" },
          child: [
            "const [events, kind] = process.argv.slice(2);",
            "const args = Object.keys(process.env).filter(key => /_proxy$/i.test(key)).sort();",
            'require("node:fs").appendFileSync(events, JSON.stringify({ kind, args, pid: process.pid }) + "\\n");',
            "setInterval(() => {}, 60_000);",
          ],
        });
        const rows = await observed.waitFor("Codex and file worker reported proxy keys", (events) =>
          ["codex", "node"].every((kind) => events.some((event) => event.kind === kind)),
        );
        assert.deepEqual(rows.find((row) => row.kind === "node")?.args, []);
        assert.deepEqual(
          rows.find((row) => row.kind === "codex")?.args,
          Object.keys(environment).sort(),
        );
      }
    });
  }
});

test("a rejected Codex proxy credential stays out of diagnostics and the held failure", (t) => {
  const sentinel = ["invented", "proxy", "password"].join("-");
  const url = syntheticCredentialUrl({
    protocol: "http",
    username: "fixture",
    password: sentinel,
    host: "127.0.0.1",
    port: 3128,
    pathname: "/",
  });
  const message = "unexpected status 407 Proxy Authentication Required: " + url;
  const runtime = createCodexStartup(t, {
    environment: { HTTPS_PROXY: url },
    native: [
      login(),
      probe([{ type: "turn.started" }, failedTurn(message)], { status: 1, stderr: message }),
    ],
  });
  runtime.start(
    codexLaunchEntrypoint({ providerOwned: true, protected: false, explicitProxy: true }),
  );
  runtime.assertNativeScriptConsumed();
  assert.equal(runtime.appServerStarts, 0);
  assert.equal(runtime.probeSpawns[0].env.HTTPS_PROXY, url);
  const failure = runtime.status().runtimeFailure;
  assert.equal(failure?.code, "MODEL_PROBE_FAILED");
  assert.deepEqual(failure.cause, { kind: "PROBE_STATUS", detail: "turn-failed" });
  assert.ok(!(JSON.stringify(failure) + runtime.diagnostics.join("\n")).includes(sentinel));
});

test("Codex runtime retries a transient startup model probe failure once", async (t) => {
  const killed = probe([], { status: null, signal: "SIGKILL" });
  const scenarios = [
    ...transientProbeRetryCases({ killed, ready, probeFailure }),
    {
      // Only a detail token is marked as retried; a cause with no detail keeps none.
      name: "a wrapper error after a transient failure holds a cause with no detail",
      // A non-string stdout makes the wrapper throw.
      native: [login(), killed, probe([], { stdout: 1 })],
      retryAfterMs: 1000,
      expect: probeFailure({ kind: "WRAPPER_ERROR" }),
      probeCodes: ["MODEL_PROBE_FAILED", "MODEL_PROBE_FAILED"],
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, (t) => checkCodexStartup(t, scenario));
  }
});

// Owner rule (finding 2017): a reliability failure (network, timeout, provider or proxy
// 5xx) of the native login or the model check is retried within the step's existing time
// budget; a security failure (a credential rejection, 401 or 403, another 4xx, TLS) or
// unclassified output is held at once, as before.
test("Codex runtime retries a reliability failure of its login or model check, never a security failure", async (t) => {
  const started = { type: "turn.started" };
  const assistant = { type: "item.completed", item: { type: "agent_message", text: "READY" } };
  const completed = { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } };
  const success = probe([started, assistant, completed]);
  await registerCodexPatLoginRetryCases(t, { success, ready, loginFailure });
  const probeScenarios = modelProbeReliabilityCases({
    started,
    success,
    ready,
    probeFailure,
    probeTimeout,
  });
  for (const scenario of probeScenarios) {
    // checkCodexStartup is async since protected startup awaits its release.
    await t.test(scenario.name, (t) => checkCodexStartup(t, scenario));
  }
});

test("a no-retry marker anywhere in the output vetoes a retry, whatever its class", () => {
  checkNoRetryOutput();
});

// Finding 2017: a failed login or model check logs only the class of Codex's error output.
// Fake credentials, a JWT, a bearer header and a URL with a query string in that output
// must never reach the held status or any log line.
const fakeSecrets = [
  "sk-proj-FAKE0123456789abcdefghijklmnopqrstuv",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlLXVzZXIifQ.ZmFrZS1zaWduYXR1cmU",
  "at-fixture-token",
  "code=fake-authorization-code",
];
const secretOutput = (text) =>
  `${text} (https://auth.example.invalid/oauth/token?${fakeSecrets[3]}) ` +
  `Authorization: Bearer ${fakeSecrets[1]} key ${fakeSecrets[0]} token ${fakeSecrets[2]}\n`;
const leaked = new RegExp(
  [
    ...fakeSecrets.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    "Bearer",
    "example\\.invalid",
    "://",
    "error sending",
    "dns error",
    "certificate",
    "Service Unavailable",
  ].join("|"),
  "i",
);

test("Codex runtime logs a failed login or model check's output class, never the output", async (t) => {
  const loginFailed = (code = "LOGIN_FAILED") => ({
    phases: [["codex-login", "failed"]],
    check: "login",
    code,
  });
  const probeExit = {
    phases: [
      ["codex-login", "ok"],
      ["model-probe", "failed"],
    ],
    check: "model-probe",
    code: "MODEL_PROBE_FAILED",
    cause: { kind: "PROCESS_EXIT", detail: "exit-1" },
  };
  // The 2017 shape: Codex exits 1 before printing any event.
  const exited = (stderr) => probe([], { status: 1, stderr });
  const pat = { loginMode: "codex_pat" };
  // A reliability class is retried (finding 2017): five attempts, each logging its class.
  const attempts = 5;
  const everyAttempt = (step) => Array.from({ length: attempts }, () => step);
  const retried = (failureClass) => ({
    loginClasses: Array.from({ length: attempts }, () => failureClass),
    loginPauses: [1000, 2000, 4000, 8000],
  });
  // The model check retries a reliability class once and holds the second exit.
  const probeExitRetried = {
    ...probeExit,
    cause: { kind: "PROCESS_EXIT", detail: "exit-1-attempt2" },
  };
  const probeRetried = {
    retryAfterMs: 1000,
    lastProbeCause: { kind: "PROCESS_EXIT", detail: "exit-1" },
    probeCodes: ["MODEL_PROBE_FAILED", "MODEL_PROBE_FAILED"],
  };
  const scenarios = [
    {
      name: "a login transport error is network",
      ...pat,
      native: everyAttempt(
        login({
          status: 1,
          stderr: secretOutput(
            "Error logging in with access token: failed to request personal access token metadata: error sending request for url",
          ),
        }),
      ),
      expect: loginFailed(),
      failureClass: "network",
      ...retried("network"),
    },
    {
      name: "a login DNS failure is network",
      ...pat,
      native: everyAttempt(
        login({
          status: 1,
          stderr: secretOutput("dns error: failed to lookup address information"),
        }),
      ),
      expect: loginFailed(),
      failureClass: "network",
      ...retried("network"),
    },
    {
      name: "a login provider 5xx is http_5xx",
      ...pat,
      native: everyAttempt(
        login({ status: 1, stderr: secretOutput("unexpected status 503 Service Unavailable") }),
      ),
      expect: loginFailed(),
      failureClass: "http_5xx",
      ...retried("http_5xx"),
    },
    {
      name: "a login credential rejection is http_401_403",
      ...pat,
      native: [
        login({
          status: 1,
          stderr: secretOutput(
            "personal access token metadata request failed with status 401 Unauthorized",
          ),
        }),
      ],
      expect: loginFailed("AUTHENTICATION_FAILED"),
      failureClass: "http_401_403",
      loginClasses: ["http_401_403"],
    },
    {
      name: "another login 4xx is http_other",
      ...pat,
      native: [login({ status: 1, stderr: secretOutput("last status: 429 Too Many Requests") })],
      expect: loginFailed(),
      failureClass: "http_other",
      loginClasses: ["http_other"],
    },
    {
      name: "a rejected proxy certificate is tls",
      ...pat,
      native: [
        login({ status: 1, stderr: secretOutput("invalid peer certificate: UnknownIssuer") }),
      ],
      expect: loginFailed(),
      failureClass: "tls",
      loginClasses: ["tls"],
    },
    {
      name: "three login timeouts are timeout",
      ...pat,
      native: [login(timedOut), login(timedOut), login(timedOut)],
      expect: loginFailed(),
      failureClass: "timeout",
      loginClasses: ["timeout", "timeout", "timeout"],
    },
    {
      name: "a silent login failure is empty",
      ...pat,
      native: [login({ status: 1, stderr: "" })],
      expect: loginFailed(),
      failureClass: "empty",
      loginClasses: ["empty"],
    },
    {
      name: "unrecognized login output is unknown",
      ...pat,
      native: [login({ status: 1, stderr: secretOutput("something else went wrong") })],
      expect: loginFailed(),
      failureClass: "unknown",
      loginClasses: ["unknown"],
    },
    {
      name: "a probe that exits before any event with a transport error is network",
      native: [
        login(),
        exited(secretOutput("Error: error sending request for url")),
        exited(secretOutput("Error: error sending request for url")),
      ],
      expect: probeExitRetried,
      failureClass: "network",
      ...probeRetried,
    },
    {
      name: "a probe that exits before any event with a provider 5xx is http_5xx",
      native: [
        login(),
        exited(secretOutput("Error: unexpected status 502 Bad Gateway")),
        exited(secretOutput("Error: unexpected status 502 Bad Gateway")),
      ],
      expect: probeExitRetried,
      failureClass: "http_5xx",
      ...probeRetried,
    },
    {
      name: "a probe that exits before any event with a 403 is http_401_403",
      native: [login(), exited(secretOutput("Error: unexpected status 403 Forbidden"))],
      expect: probeExit,
      failureClass: "http_401_403",
    },
    {
      name: "a probe that exits silently is empty",
      native: [login(), exited("")],
      expect: probeExit,
      failureClass: "empty",
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (t) => {
      const { status, diagnostics } = await checkCodexStartup(t, scenario);
      assert.doesNotMatch(JSON.stringify(status) + diagnostics.join("\n"), leaked);
      // The held status keeps its existing shape: the class is a log field only.
      assert.equal(JSON.stringify(status).includes("failureClass"), false);
    });
  }
});

test("the Codex failure output classifier maps output to a closed class", () => {
  checkFailureOutputClasses(fakeSecrets.join(" "));
});

test("the Codex failure output classifier reads a bounded tail in linear time", () => {
  checkBoundedOutputTail();
});

// Finding 2043: codex exec --json reports a failed turn or a fatal error on stdout, as a
// turn.failed or error event, often with nothing on stderr. The model check's class reads
// those events' messages too, still logging only the class.
test("Codex runtime classifies a failed model check's stdout error events, never logging them", async (t) => {
  const started = { type: "turn.started" };
  const quiet = { status: 1, stderr: "" };
  // Fake secrets without a credential marker, so a transient failure keeps its retry.
  const transientSecrets = (text) =>
    `${text} (https://api.example.invalid/v1/responses?key=${fakeSecrets[0]}) ` +
    `Bearer ${fakeSecrets[1]} token ${fakeSecrets[2]}`;
  const held = (detail, provider) => probeFailure({ kind: "PROBE_STATUS", detail }, provider);
  const networkWait = errorEvent(
    "Reconnecting... waiting for network (Connection failed: error sending request)",
  );
  const unreachable = probe([started, networkWait, networkWait], timedOut, 30000);
  const scenarios = [
    {
      name: "a 401 failed turn with empty stderr is http_401_403",
      events: [
        started,
        failedTurn(secretOutput("unexpected status 401 Unauthorized: Incorrect API key provided")),
      ],
      result: quiet,
      expect: probeAuthenticationFailure,
      failureClass: "http_401_403",
    },
    {
      name: "a 5xx error event with empty stderr is http_5xx",
      events: [started, errorEvent(secretOutput("unexpected status 502 Bad Gateway"))],
      result: quiet,
      expect: held("error-event", { status: 502 }),
      failureClass: "http_5xx",
    },
    {
      name: "a retried 5xx failed turn is http_5xx on each attempt",
      native: [
        login(),
        probe(
          [started, failedTurn(transientSecrets("unexpected status 503 Service Unavailable"))],
          quiet,
        ),
        probe(
          [started, failedTurn(transientSecrets("unexpected status 503 Service Unavailable"))],
          quiet,
        ),
      ],
      retryAfterMs: 1000,
      expect: held("turn-failed-attempt2", { status: 503 }),
      lastProbeCause: { kind: "PROBE_STATUS", detail: "turn-failed" },
      probeCodes: ["MODEL_PROBE_FAILED", "MODEL_PROBE_FAILED"],
      probeFailureClasses: ["http_5xx", "http_5xx"],
    },
    {
      name: "a failed turn naming a transport error is network",
      events: [
        started,
        failedTurn(
          secretOutput("stream disconnected before completion: error sending request for url"),
        ),
      ],
      result: quiet,
      expect: held("turn-failed"),
      failureClass: "network",
    },
    {
      name: "a TLS error event is tls",
      events: [started, errorEvent(secretOutput("invalid peer certificate: UnknownIssuer"))],
      result: quiet,
      expect: held("error-event"),
      failureClass: "tls",
    },
    {
      // Codex waits for the network until the wrapper's timeout: the wait names the cause.
      name: "a network wait until the timeout is network, not timeout",
      native: [login(), unreachable, unreachable],
      retryAfterMs: 1000,
      expect: held("error-event-attempt2"),
      lastProbeCause: { kind: "PROBE_STATUS", detail: "error-event" },
      probeCodes: ["MODEL_PROBE_FAILED", "MODEL_PROBE_FAILED"],
      probeFailureClasses: ["network", "network"],
    },
    {
      name: "a failed turn without a known marker is unknown",
      events: [started, failedTurn(secretOutput("something else went wrong"))],
      result: quiet,
      expect: held("turn-failed"),
      failureClass: "unknown",
    },
    {
      // A status on stderr outranks transport text in an event, and the reverse.
      name: "the more specific class wins across stderr and events",
      events: [started, failedTurn(secretOutput("error sending request for url"))],
      result: { status: 1, stderr: secretOutput("Error: unexpected status 403 Forbidden") },
      expect: held("turn-failed"),
      failureClass: "http_401_403",
    },
    {
      // A recovered stream notice names nothing; the held error event after it does.
      // A recovered notice is read too: the class names the output, the cause the failure.
      name: "a recovered stream notice naming a transport error classifies a later tool event",
      events: [
        started,
        errorEvent(
          "Reconnecting... 1/3 stream disconnected before completion: error sending request for url",
        ),
        { type: "item.completed", item: { type: "command_execution" } },
      ],
      result: quiet,
      expect: held("tool-event"),
      failureClass: "network",
    },
    {
      name: "a held error event after a recovered stream notice names its own class",
      events: [
        started,
        errorEvent("Reconnecting... 1/3 stream disconnected before completion"),
        errorEvent("Reconnecting... 2/3 error sending request"),
      ],
      result: quiet,
      expect: held("error-event"),
      failureClass: "network",
    },
    // Malformed stdout is not read: the class comes from stderr alone, as before.
    {
      name: "malformed stdout naming a status classifies stderr alone",
      events: [],
      result: {
        status: 1,
        stdout: `${JSON.stringify(failedTurn("unexpected status 401 Unauthorized"))}\nnot-json`,
        stderr: "",
      },
      expect: probeFailure({ kind: "INVALID_OUTPUT", detail: "json" }),
      failureClass: "empty",
    },
    {
      name: "non-event stdout naming a status classifies stderr alone",
      events: [],
      result: {
        status: 1,
        stdout: `${JSON.stringify(failedTurn("unexpected status 401 Unauthorized"))}\nnull`,
        stderr: secretOutput("error sending request for url"),
      },
      expect: probeFailure({ kind: "INVALID_OUTPUT", detail: "shape" }),
      failureClass: "network",
    },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async (t) => {
      const { status, diagnostics } = await checkCodexStartup(t, scenario);
      assert.doesNotMatch(JSON.stringify(status) + diagnostics.join("\n"), leaked);
      assert.equal(JSON.stringify(status).includes("failureClass"), false);
    });
  }
});

test("the Codex model check classifier reads only error event messages, most specific first", () => {
  checkProbeEventPrecedence();
});

test("the Codex model check classifier reads a bounded share of stdout events in linear time", () => {
  checkBoundedProbeEvents();
});

const directCredentialReader = fileURLToPath(
  new URL("../../deploy/runtime/openshell-direct-credentials.cjs", import.meta.url),
);

function runDirectCredentialReader(toolData, program = "") {
  return spawnSync(
    process.execPath,
    [
      directCredentialReader,
      process.execPath,
      "-e",
      program ||
        "process.stdout.write(JSON.stringify({ crm: process.env.CRM_API_TOKEN ?? null, billing: process.env.BILLING_API_TOKEN ?? null }))",
    ],
    {
      env: toolData === undefined ? {} : { OPENCLAW_WORKER_TOOL_DATA: toolData },
      encoding: "utf8",
    },
  );
}

test("the direct credential reader refuses malformed tool data without echoing it", () => {
  const gitPlaceholder = `openshell:resolve:env:s${"c".repeat(64)}_GITHUB_TOKEN`;
  const crmPlaceholder = `openshell:resolve:env:s${"b".repeat(64)}_OCE_SRC_CRM`;
  // Without tool data (Dedicated Codex) or without the record, the command runs unchanged.
  for (const toolData of [undefined, JSON.stringify({ gitPlaceholder })]) {
    const result = runDirectCredentialReader(toolData);
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), { crm: null, billing: null });
  }
  for (const toolData of [
    "",
    "null",
    "[]",
    "7",
    `{"gitPlaceholder":"${gitPlaceholder}"`,
    JSON.stringify({
      gitPlaceholder,
      directCredentialPlaceholders: { CRM_API_TOKEN: crmPlaceholder },
    }),
    JSON.stringify({
      gitPlaceholder,
      directCredentialPlaceholders: `{"CRM_API_TOKEN":"${gitPlaceholder}`,
    }),
    JSON.stringify({
      gitPlaceholder,
      directCredentialPlaceholders: JSON.stringify([crmPlaceholder]),
    }),
    ...["[]", "7", "true", '""', "null"].map((record) =>
      JSON.stringify({ directCredentialPlaceholders: record }),
    ),
    JSON.stringify({ directCredentialPlaceholders: JSON.stringify({ crm: crmPlaceholder }) }),
    JSON.stringify({
      directCredentialPlaceholders: JSON.stringify({ CRM_API_TOKEN: "raw-secret" }),
    }),
  ]) {
    const result = runDirectCredentialReader(toolData);
    // The command never starts, and no part of the tool data reaches the output.
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "Direct credential placeholders are malformed.\n");
  }
  const failed = runDirectCredentialReader(
    JSON.stringify({
      directCredentialPlaceholders: JSON.stringify({ CRM_API_TOKEN: crmPlaceholder }),
    }),
    "process.exit(7)",
  );
  assert.equal(failed.status, 7);
});

test("the direct credential reader reports a command it cannot start with the shell's exit codes", () => {
  const launch = (command) =>
    spawnSync(process.execPath, [directCredentialReader, command], { env: {}, encoding: "utf8" });
  const missing = launch("/nonexistent/oce-direct-credential-command");
  assert.equal(missing.status, 127);
  assert.equal(missing.stderr, "Command not found. Check that it is installed and on PATH.\n");
  // A directory is found but cannot be executed, even by root.
  const notExecutable = launch(fileURLToPath(new URL(".", import.meta.url)));
  assert.equal(notExecutable.status, 126);
  assert.equal(
    notExecutable.stderr,
    "Cannot execute the command (EACCES). Check its permissions.\n",
  );
});

test("stagedHarnessSupervisor forwards direct template placeholders in toolData for Dedicated OpenClaw and merges with repository toolData", async (t) => {
  const modelPlaceholder = `openshell:resolve:env:s${"a".repeat(64)}_OPENAI_API_KEY`;
  const crmPlaceholder = `openshell:resolve:env:s${"b".repeat(64)}_OCE_SRC_CRM`;
  const billingPlaceholder = "openshell:resolve:env:v1_BILLING_API_TOKEN";
  const gitPlaceholder = `openshell:resolve:env:s${"c".repeat(64)}_GITHUB_TOKEN`;

  const crmProjection = {
    bindingRef: "credential_source:cs_crm",
    environment: "CRM_API_TOKEN",
    runtimeEnvironment: "OCE_SRC_CRM",
    placeholder: { kind: "runtime" },
    direct: true,
  };

  async function runScenario(
    subtest,
    { workerRepositories, forwardDirectPlaceholders, projections, activateEnv },
  ) {
    const home = await temporaryDirectory(subtest, "staged-direct-placeholder-");
    const marker = join(home, "launch.json");
    const launcher = stagedHarnessSupervisor(
      [
        process.execPath,
        "-e",
        `const fs = require("node:fs");
        const marker = ${JSON.stringify(marker)};
        fs.writeFileSync(marker + ".tmp", JSON.stringify({
          model: process.env.OPENAI_API_KEY,
          crm: process.env.CRM_API_TOKEN,
          billing: process.env.BILLING_API_TOKEN,
          workerExecution: process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? null
        }));
        fs.renameSync(marker + ".tmp", marker);`,
      ],
      workerRepositories,
      forwardDirectPlaceholders,
    );
    const supervisor = spawn(process.execPath, ["-e", launcher], {
      env: {
        HOME: home,
        OPENCLAW_NODE_WORKER_EXECUTION: JSON.stringify({
          toolData: { directCredentialPlaceholders: '{"INHERITED":"bad"}' },
        }),
      },
      stdio: "ignore",
    });
    subtest.after(() => supervisor.kill());
    await waitUntil(
      "staged supervisor socket",
      () => existsSync(join(home, ".oce-staged-harness.sock")),
      5000,
    );
    const prepared = spawnSync(process.execPath, ["-e", STAGED_HARNESS_PREPARE], {
      env: { HOME: home },
      input: JSON.stringify(projections),
    });
    assert.equal(prepared.status, 0);
    const activated = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
      env: { HOME: home, ...activateEnv },
    });
    if (activated.status !== 0) {
      assert.equal(activated.status, 1);
      assert.equal(activated.stderr.toString(), "");
      assert.equal(existsSync(marker), false);
      return undefined;
    }
    await waitUntil("staged launch marker", () => existsSync(marker), 5000);
    return JSON.parse(readFileSync(marker, "utf8"));
  }

  await t.test(
    "Dedicated OpenClaw forwards deterministic directCredentialPlaceholders without repository",
    async (sub) => {
      const outcome = await runScenario(sub, {
        workerRepositories: undefined,
        forwardDirectPlaceholders: true,
        projections: [
          { bindingRef: "model", environment: "OPENAI_API_KEY", placeholder: { kind: "runtime" } },
          crmProjection,
          {
            bindingRef: "credential_source:cs_billing",
            environment: "BILLING_API_TOKEN",
            placeholder: { kind: "runtime" },
            direct: true,
          },
        ],
        activateEnv: {
          OPENAI_API_KEY: modelPlaceholder,
          OCE_SRC_CRM: crmPlaceholder,
          BILLING_API_TOKEN: billingPlaceholder,
        },
      });
      assert.ok(outcome);
      assert.equal(outcome.model, modelPlaceholder);
      assert.equal(outcome.crm, crmPlaceholder);
      assert.equal(outcome.billing, billingPlaceholder);
      assert.deepEqual(JSON.parse(outcome.workerExecution), {
        toolData: {
          directCredentialPlaceholders: JSON.stringify({
            BILLING_API_TOKEN: billingPlaceholder,
            CRM_API_TOKEN: crmPlaceholder,
          }),
        },
      });
      // OpenClaw gives exec tools only OPENCLAW_WORKER_TOOL_DATA, the JSON of this
      // toolData. The image's reader turns it back into the bound variable names.
      const tool = runDirectCredentialReader(
        JSON.stringify(JSON.parse(outcome.workerExecution).toolData),
      );
      assert.equal(tool.status, 0);
      assert.equal(tool.stderr, "");
      assert.deepEqual(JSON.parse(tool.stdout), {
        crm: crmPlaceholder,
        billing: billingPlaceholder,
      });
    },
  );

  await t.test(
    "Dedicated OpenClaw merges repository and directCredentialPlaceholders cleanly",
    async (sub) => {
      const outcome = await runScenario(sub, {
        workerRepositories: ["acme/demo"],
        forwardDirectPlaceholders: true,
        projections: [
          {
            bindingRef: "repository",
            environment: "GITHUB_TOKEN",
            placeholder: { kind: "runtime" },
          },
          crmProjection,
        ],
        activateEnv: {
          GITHUB_TOKEN: gitPlaceholder,
          OCE_SRC_CRM: crmPlaceholder,
        },
      });
      assert.ok(outcome);
      assert.equal(Object.hasOwn(outcome, "model"), false);
      assert.equal(Object.hasOwn(outcome, "billing"), false);
      assert.deepEqual(JSON.parse(outcome.workerExecution), {
        gitConfigFile: "/usr/local/lib/oce/openshell-worker.gitconfig",
        toolData: {
          gitRepositories: "acme/demo",
          gitPlaceholder,
          directCredentialPlaceholders: JSON.stringify({
            CRM_API_TOKEN: crmPlaceholder,
          }),
        },
      });
      const tool = runDirectCredentialReader(
        JSON.stringify(JSON.parse(outcome.workerExecution).toolData),
      );
      assert.equal(tool.status, 0);
      assert.deepEqual(JSON.parse(tool.stdout), { crm: crmPlaceholder, billing: null });
    },
  );

  await t.test(
    "Dedicated Codex omits OPENCLAW_NODE_WORKER_EXECUTION for direct placeholders",
    async (sub) => {
      const outcome = await runScenario(sub, {
        workerRepositories: undefined,
        forwardDirectPlaceholders: false,
        projections: [crmProjection],
        activateEnv: { OCE_SRC_CRM: crmPlaceholder },
      });
      assert.ok(outcome);
      assert.equal(outcome.crm, crmPlaceholder);
      assert.equal(Object.hasOwn(outcome, "model"), false);
      assert.equal(Object.hasOwn(outcome, "billing"), false);
      assert.equal(outcome.workerExecution, null);
    },
  );

  for (const { name, projections, activateEnv } of [
    {
      name: "reserved model environment",
      projections: [
        {
          ...crmProjection,
          environment: "OPENAI_API_KEY",
          runtimeEnvironment: undefined,
        },
      ],
      activateEnv: { OPENAI_API_KEY: modelPlaceholder },
    },
    {
      name: "reserved runtime prefix",
      projections: [{ ...crmProjection, environment: "OPENCLAW_SECRET_TOKEN" }],
      activateEnv: { OCE_SRC_CRM: crmPlaceholder },
    },
    {
      name: "duplicate environment",
      projections: [crmProjection, { ...crmProjection, bindingRef: "credential_source:cs_crm_2" }],
      activateEnv: { OCE_SRC_CRM: crmPlaceholder },
    },
    {
      name: "non-runtime placeholder",
      projections: [
        {
          ...crmProjection,
          runtimeEnvironment: undefined,
          placeholder: { kind: "proxy", value: "raw-secret" },
        },
      ],
      activateEnv: {},
    },
    {
      name: "swapped placeholder suffix for aliased projection",
      projections: [crmProjection],
      activateEnv: { OCE_SRC_CRM: billingPlaceholder },
    },
    {
      name: "swapped placeholder suffix for unaliased projection",
      projections: [
        {
          bindingRef: "credential_source:cs_billing",
          environment: "BILLING_API_TOKEN",
          placeholder: { kind: "runtime" },
          direct: true,
        },
      ],
      activateEnv: { BILLING_API_TOKEN: crmPlaceholder },
    },
    ...[
      "CREDSD_TOKEN",
      "PATH",
      "LD_PRELOAD",
      "NODE_OPTIONS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "APP_TOKEN_SHA",
    ].map((blocked) => ({
      name: `denylisted direct environment ${blocked}`,
      projections: [
        {
          bindingRef: `credential_source:cs_${blocked.toLowerCase()}`,
          environment: blocked,
          runtimeEnvironment: "OCE_SRC_BLOCKED",
          placeholder: { kind: "runtime" },
          direct: true,
        },
      ],
      activateEnv: { OCE_SRC_BLOCKED: "openshell:resolve:env:v1_OCE_SRC_BLOCKED" },
    })),
  ]) {
    await t.test(`Dedicated OpenClaw refuses a direct projection with ${name}`, async (sub) => {
      const outcome = await runScenario(sub, {
        forwardDirectPlaceholders: true,
        projections,
        activateEnv,
      });
      assert.ok(outcome === undefined);
    });
  }
});

test("OpenShell Dedicated Codex forwards direct credential placeholders through shell_environment_policy.set without exposing secrets or reserved vars", async (t) => {
  const modelPlaceholder = `openshell:resolve:env:s${"a".repeat(64)}_OPENAI_API_KEY`;
  const partnerPlaceholder = `openshell:resolve:env:s${"b".repeat(64)}_OCE_SRC_PARTNER`;
  const billingPlaceholder = "openshell:resolve:env:v1_BILLING_SECRET_KEY";
  const codexAccountPlaceholder = `openshell:resolve:env:s${"c".repeat(64)}_CODEX_ACCESS_TOKEN`;

  await t.test(
    "stagedHarnessSupervisor in codex mode exports validated direct placeholders in OPENCLAW_SHELL_DIRECT_PLACEHOLDERS and omits OPENCLAW_NODE_WORKER_EXECUTION",
    async (sub) => {
      const home = await temporaryDirectory(sub, "staged-codex-direct-");
      const marker = join(home, "launch.json");
      const launcher = stagedHarnessSupervisor(
        [
          process.execPath,
          "-e",
          `const fs = require("node:fs");
          const marker = ${JSON.stringify(marker)};
          fs.writeFileSync(marker + ".tmp", JSON.stringify({
            model: process.env.OPENAI_API_KEY,
            partner: process.env.PARTNER_API_TOKEN,
            billing: process.env.BILLING_SECRET_KEY,
            directShellEnv: process.env[${JSON.stringify(CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT)}] ?? null,
            workerExecution: process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? null
          }));
          fs.renameSync(marker + ".tmp", marker);`,
        ],
        undefined,
        "codex",
      );
      const supervisor = spawn(process.execPath, ["-e", launcher], {
        env: {
          HOME: home,
          OPENCLAW_NODE_WORKER_EXECUTION: JSON.stringify({ inherited: true }),
          [CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT]: JSON.stringify({ INHERITED: "bad" }),
        },
        stdio: "ignore",
      });
      sub.after(() => supervisor.kill());
      await waitUntil(
        "staged codex supervisor socket",
        () => existsSync(join(home, ".oce-staged-harness.sock")),
        5000,
      );
      const prepared = spawnSync(process.execPath, ["-e", STAGED_HARNESS_PREPARE], {
        env: { HOME: home },
        input: JSON.stringify([
          { bindingRef: "model", environment: "OPENAI_API_KEY", placeholder: { kind: "runtime" } },
          {
            bindingRef: "credential_source:cs_partner",
            environment: "PARTNER_API_TOKEN",
            runtimeEnvironment: "OCE_SRC_PARTNER",
            placeholder: { kind: "runtime" },
            direct: true,
          },
          {
            bindingRef: "credential_source:cs_billing",
            environment: "BILLING_SECRET_KEY",
            placeholder: { kind: "runtime" },
            direct: true,
          },
        ]),
      });
      assert.equal(prepared.status, 0);
      const activated = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
        env: {
          HOME: home,
          OPENAI_API_KEY: modelPlaceholder,
          OCE_SRC_PARTNER: partnerPlaceholder,
          BILLING_SECRET_KEY: billingPlaceholder,
        },
      });
      assert.equal(activated.status, 0);
      await waitUntil("staged codex launch marker", () => existsSync(marker), 5000);
      const outcome = JSON.parse(readFileSync(marker, "utf8"));
      assert.equal(outcome.model, modelPlaceholder);
      assert.equal(outcome.partner, partnerPlaceholder);
      assert.equal(outcome.billing, billingPlaceholder);
      assert.equal(outcome.workerExecution, null);
      assert.deepEqual(JSON.parse(outcome.directShellEnv), {
        BILLING_SECRET_KEY: billingPlaceholder,
        PARTNER_API_TOKEN: partnerPlaceholder,
      });

      // Verify codex mode refuses reserved/denylisted direct projections too.
      const deniedHome = await temporaryDirectory(sub, "staged-codex-direct-denied-");
      const deniedMarker = join(deniedHome, "denied.json");
      const deniedLauncher = stagedHarnessSupervisor(
        [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(deniedMarker)}, "bad")`,
        ],
        undefined,
        "codex",
      );
      const deniedSup = spawn(process.execPath, ["-e", deniedLauncher], {
        env: { HOME: deniedHome },
        stdio: "ignore",
      });
      sub.after(() => deniedSup.kill());
      await waitUntil(
        "denied codex supervisor socket",
        () => existsSync(join(deniedHome, ".oce-staged-harness.sock")),
        5000,
      );
      assert.equal(
        spawnSync(process.execPath, ["-e", STAGED_HARNESS_PREPARE], {
          env: { HOME: deniedHome },
          input: JSON.stringify([
            {
              bindingRef: "credential_source:cs_bad",
              environment: "OPENAI_API_KEY",
              placeholder: { kind: "runtime" },
              direct: true,
            },
          ]),
        }).status,
        0,
      );
      assert.equal(
        spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
          env: { HOME: deniedHome, OPENAI_API_KEY: modelPlaceholder },
        }).status,
        1,
      );
      assert.equal(existsSync(deniedMarker), false);
    },
  );

  await t.test(
    "codex app-server receives shell_environment_policy.set only for admitted direct placeholders and never for model, account, or proxy vars",
    (sub) => {
      const readyTurn = probe([
        { type: "turn.started" },
        { type: "item.completed", item: { type: "agent_message", text: "READY" } },
        { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
      ]);
      const entrypoint = codexLaunchEntrypoint({
        providerOwned: true,
        protected: false,
        openShellProgram: "ordinary",
        directCredentialShellEnv: true,
      });
      const runtime = createCodexStartup(sub, {
        native: [login(), readyTurn],
        environment: {
          HTTPS_PROXY: "http://127.0.0.1:3128",
          GITHUB_TOKEN: `openshell:resolve:env:s${"d".repeat(64)}_GITHUB_TOKEN`,
          PARTNER_API_TOKEN: partnerPlaceholder,
          BILLING_SECRET_KEY: billingPlaceholder,
          [CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT]: JSON.stringify({
            PARTNER_API_TOKEN: partnerPlaceholder,
            BILLING_SECRET_KEY: billingPlaceholder,
          }),
        },
      });
      runtime.start(entrypoint);
      runtime.assertNativeScriptConsumed();
      assert.equal(runtime.probeSpawns.length, 1);
      assert.equal(Object.hasOwn(runtime.probeSpawns[0].env, "PARTNER_API_TOKEN"), false);
      assert.equal(Object.hasOwn(runtime.probeSpawns[0].env, "BILLING_SECRET_KEY"), false);
      assert.equal(
        Object.hasOwn(runtime.probeSpawns[0].env, CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT),
        false,
      );
      assert.equal(runtime.appServerSpawns.length, 1);
      const [{ args, env }] = runtime.appServerSpawns;
      const setArgs = args.flatMap((argument, index) =>
        argument.startsWith("shell_environment_policy.set.") ? [args[index - 1], argument] : [],
      );
      assert.ok(
        setArgs.includes(
          "shell_environment_policy.set.BILLING_SECRET_KEY=" + JSON.stringify(billingPlaceholder),
        ),
      );
      assert.ok(
        setArgs.includes(
          "shell_environment_policy.set.PARTNER_API_TOKEN=" + JSON.stringify(partnerPlaceholder),
        ),
      );
      // Verify deterministic sorted order (BILLING_SECRET_KEY before PARTNER_API_TOKEN)
      assert.ok(
        args.indexOf(
          "shell_environment_policy.set.BILLING_SECRET_KEY=" + JSON.stringify(billingPlaceholder),
        ) <
          args.indexOf(
            "shell_environment_policy.set.PARTNER_API_TOKEN=" + JSON.stringify(partnerPlaceholder),
          ),
      );
      // Critical invariants: model, account, proxy, and internal transport vars stay out.
      for (const forbidden of [
        "OPENAI_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "GITHUB_TOKEN",
        "HTTPS_PROXY",
        CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT,
      ]) {
        assert.equal(
          args.some((arg) => arg.includes(`shell_environment_policy.set.${forbidden}=`)),
          false,
          `${forbidden} must never enter shell_environment_policy.set`,
        );
      }
      assert.equal(
        args.some((arg) => arg.includes("ignore_default_excludes")),
        false,
        "the launch leaves ignore_default_excludes at the Codex default (true in 0.164.0)",
      );
      assert.equal(
        Object.hasOwn(env, CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT),
        false,
        "internal transport env var must be removed before spawning codex app-server",
      );
    },
  );

  await t.test(
    "codex app-server refuses tampered or non-placeholder direct shell environment entries before spawning",
    (sub) => {
      const readyTurn = probe([
        { type: "turn.started" },
        { type: "item.completed", item: { type: "agent_message", text: "READY" } },
        { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
      ]);
      const entrypoint = codexLaunchEntrypoint({
        providerOwned: true,
        protected: false,
        openShellProgram: "ordinary",
        directCredentialShellEnv: true,
      });
      for (const [label, extraEnv] of [
        [
          "reserved OPENAI_API_KEY",
          {
            [CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT]: JSON.stringify({
              OPENAI_API_KEY: modelPlaceholder,
            }),
          },
        ],
        [
          "reserved CODEX_ACCESS_TOKEN",
          {
            [CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT]: JSON.stringify({
              CODEX_ACCESS_TOKEN: codexAccountPlaceholder,
            }),
          },
        ],
        [
          "raw non-placeholder secret value",
          {
            PARTNER_API_TOKEN: "sk-real-secret-value-123456",
            [CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT]: JSON.stringify({
              PARTNER_API_TOKEN: "sk-real-secret-value-123456",
            }),
          },
        ],
        [
          "TOML injection key name",
          {
            "FOO.BAR": partnerPlaceholder,
            [CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT]: JSON.stringify({
              "FOO.BAR": partnerPlaceholder,
            }),
          },
        ],
        [
          "mismatched process.env value",
          {
            PARTNER_API_TOKEN: billingPlaceholder,
            [CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT]: JSON.stringify({
              PARTNER_API_TOKEN: partnerPlaceholder,
            }),
          },
        ],
      ]) {
        const runtime = createCodexStartup(sub, {
          native: [login(), readyTurn],
          environment: extraEnv,
        });
        assert.throws(
          () => runtime.start(entrypoint),
          /Invalid direct credential shell environment/,
          label,
        );
        assert.equal(runtime.appServerSpawns.length, 0, label);
      }
    },
  );

  await t.test(
    "staged Codex account launch with directCredentialShellEnv fits the native command limit and without direct bindings omits the helper",
    () => {
      const withoutDirect = codexLaunchEntrypoint({
        providerOwned: true,
        protected: false,
        openShellProgram: "account",
        withNode: true,
        workspaceSetup: false,
      });
      assert.equal(withoutDirect.includes(CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT), false);
      const withDirect = codexLaunchEntrypoint({
        providerOwned: true,
        protected: false,
        openShellProgram: "account",
        withNode: true,
        workspaceSetup: false,
        directCredentialShellEnv: true,
      });
      const launch = sandboxCommand(
        [...RUNTIME_WRAPPER_COMMAND, ...nodeProgramArguments(withDirect)],
        [],
        true,
        "chatgptAuthTokens",
        undefined,
      );
      const staged = sandboxCommand(
        [
          ...RUNTIME_WRAPPER_COMMAND,
          ...nodeProgramArguments(stagedHarnessSupervisor(launch, undefined, "codex")),
        ],
        [],
        true,
        "api_key",
        undefined,
      );
      assert.ok(Buffer.byteLength(JSON.stringify(staged)) <= 65_536);
    },
  );
});
