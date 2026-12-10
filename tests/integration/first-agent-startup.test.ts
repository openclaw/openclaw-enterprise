import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import { chmod, cp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";

import {
  FirstAgentModelError,
  firstAgentPriorPatPolicy,
  firstAgentPriorPatPolicyWarning,
  firstAgentRevisionValuesMatch,
  verifyFirstAgentModel,
  type GatewaySelection,
  type ModelKubectl,
} from "../../scripts/first-agent-model.ts";
import {
  registerFirstAgentDeploymentCases,
  registerFirstAgentLockAndRecordCases,
} from "./first-agent-startup-lifecycle-cases.ts";
import { listen } from "../helpers/listen.ts";
import { commandPath, writeCommand } from "../helpers/fake-commands.ts";
import { servedAs } from "../helpers/agent-identity.ts";
import { withEnvironment } from "../helpers/environment.ts";
import { localFirstAgentStack } from "../helpers/local-first-agent-stack.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import type {
  RuntimeLogRecord,
  RuntimeLogStream,
} from "../../packages/contracts/src/runtime-logs.ts";
import {
  GATEWAY_SECURITY_DEFAULTS,
  withGatewaySecurityDefaults,
  withSetting,
} from "../helpers/admitted-configuration.ts";

const repository = await realpath(resolve(import.meta.dirname, "../.."));
const firstAgentScript = "scripts/first-agent.ts";
const firstAgent = join(repository, firstAgentScript);

type Fields = Record<string, unknown>;

function record(value: unknown): Fields {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Fields;
}

async function developmentState(directory: string): Promise<Fields> {
  return record(JSON.parse(await readFile(join(directory, "state.json"), "utf8")));
}

function firstAgentEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

async function fixture(t: TestContext, sandboxDriver: string) {
  const directory = await realpath(await temporaryDirectory(t, "oce-first-agent-startup-"));
  const tools = join(directory, "tools");
  const engineLog = join(directory, "engine.log");
  const keyPath = join(directory, "initial-admin-service-key.json");
  await mkdir(tools, { mode: 0o700 });
  await Promise.all([
    writeCommand(
      tools,
      "docker",
      'printf "%s\\n" "$*" "DOCKER_HOST=$DOCKER_HOST" "DOCKER_TLS=${DOCKER_TLS-unset}" "DOCKER_TLS_VERIFY=${DOCKER_TLS_VERIFY-unset}" "DOCKER_CERT_PATH=${DOCKER_CERT_PATH-unset}" > "$FIRST_AGENT_TEST_ENGINE_LOG"\nprintf "controller container is unavailable\\033[31m\\n" >&2\nprintf "%9000s" "" >&2\nexit 23\n',
    ),
    writeFile(join(directory, ".openclaw-development"), "openclaw-enterprise-development-v3\n", {
      mode: 0o600,
    }),
    writeFile(
      join(directory, "state.json"),
      `${JSON.stringify({
        version: 3,
        repository,
        computeDriver: "kubernetes",
        sandboxDriver,
        containerEngine: "docker",
        composeProject: "first-agent-startup-test",
        cluster: "occ-dev-first-agent-test",
        browserPort: 8443,
        browserOrigin: "https://console.occ-dev-first-agent-test.oce.localhost:8443",
        nativeAdminDomain: "agents.occ-dev-first-agent-test.oce.localhost",
        dockerHost: "unix:///tmp/first-agent-startup-test.sock",
        keyPath,
        keyOwned: true,
        installationId: "ins_test",
      })}\n`,
      { mode: 0o600 },
    ),
    writeFile(join(directory, "compose.yaml"), "services: {}\n", { mode: 0o600 }),
    writeFile(join(directory, "kubeconfig"), "{}\n", { mode: 0o600 }),
    writeFile(
      keyPath,
      `${JSON.stringify({
        data: { key: "test-service-key" },
      })}\n`,
      { mode: 0o600 },
    ),
  ]);
  const env = firstAgentEnvironment({
    FIRST_AGENT_TEST_ENGINE_LOG: engineLog,
    OCC_DEVELOPMENT_STATE_DIRECTORY: directory,
    PATH: commandPath(tools),
  });
  delete env.OCC_SERVICE_KEY_FILE;
  delete env.OCC_URL;
  return { directory, engineLog, env };
}

function spawnFirstAgent(
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; maxBuffer?: number },
) {
  const cwd = options.cwd ?? repository;
  return spawnSync(process.execPath, [join(cwd, firstAgentScript), ...args], {
    ...options,
    cwd,
    encoding: "utf8",
    timeout: 10_000,
  });
}

function runFirstAgent(env: NodeJS.ProcessEnv, ...args: string[]): string {
  const result = spawnFirstAgent(["state-contract-test", ...args], { env, maxBuffer: 16_384 });
  assert.equal(result.status, 1, result.error);
  const output = `${result.stdout}${result.stderr}`;
  assert.notEqual(
    output,
    "",
    `first-Agent exited without diagnostics (signal ${result.signal ?? "none"})`,
  );
  return output;
}

test("first-Agent starts without installed workspace dependencies", async (t) => {
  const directory = await realpath(await temporaryDirectory(t, "oce-first-agent-source-"));

  // Run the command with its local import graph so workspace dependencies and
  // unrelated controller files cannot hide an incomplete source delivery.
  for (const path of [
    "package.json",
    "apps/controller/src/console/agents/starter-model.mts",
    "apps/controller/src/gateway/native-admin-host.ts",
    "packages/contracts/src/api/plain-text.ts",
    "packages/contracts/src/runtime-failure.ts",
    "packages/occ/src/gateway-security-defaults.ts",
    firstAgentScript,
    "scripts/first-agent-api.ts",
    "scripts/first-agent-database.ts",
    "scripts/first-agent-diagnostics.ts",
    "scripts/first-agent-model.ts",
    "scripts/lib/podman-compose-provider.ts",
    "scripts/lib/private-owned-path.ts",
  ]) {
    const target = join(directory, path);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(repository, path), target);
  }
  const result = spawnFirstAgent(["--help"], { cwd: directory, env: firstAgentEnvironment() });

  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.match(result.stdout, /Usage: node scripts\/first-agent\.ts/);
  assert.match(result.stdout, /--control-ui/);
  assert.equal(result.stderr, "");
});

async function argumentChecks(t: TestContext) {
  // Valid arguments reach Local Setup. An absent child of a fresh directory keeps
  // that check from finding real state and contacting a cluster.
  const directory = await realpath(await temporaryDirectory(t, "oce-first-agent-args-"));
  const env = firstAgentEnvironment({
    OCC_DEVELOPMENT_STATE_DIRECTORY: join(directory, "missing"),
  });

  function check(
    args: readonly string[],
    expected: RegExp,
    excluded: RegExp,
    label = args.join(" "),
  ) {
    const result = spawnFirstAgent(args, { env });
    assert.ifError(result.error);
    assert.equal(
      result.status,
      1,
      `${label} exited with ${result.signal ?? result.status}. ${result.stderr}`,
    );
    assert.match(result.stderr, expected, label);
    assert.doesNotMatch(result.stderr, excluded, label);
  }

  return {
    reachesSetup(args: readonly string[], refusal: RegExp, label?: string) {
      check(args, /Local Kubernetes state or its recorded key was not found/, refusal, label);
    },
    refuses(args: readonly string[], refusal: RegExp, label?: string) {
      check(args, refusal, /Local Kubernetes state/, label);
    },
  };
}

test("first-Agent applies the Name rule before local setup", async (t) => {
  const { reachesSetup, refuses } = await argumentChecks(t);
  const nameRule = /line or paragraph separators/;
  reachesSetup(["🙂".repeat(200)], nameRule, "200 emoji");
  for (const name of ["🙂".repeat(201), "hello\u2028world", " padded"]) {
    refuses([name], nameRule);
  }
});

test("first-Agent accepts current Compose-backed Kubernetes development state", async (t) => {
  const { engineLog, env } = await fixture(t, "none");
  env.DOCKER_HOST = "unix:///tmp/other-first-agent.sock";
  env.DOCKER_TLS = "1";
  env.DOCKER_TLS_VERIFY = "1";
  env.DOCKER_CERT_PATH = "/tmp/other-first-agent-certificates";

  // Reaching the engine proves state admission succeeded without replacing the
  // external Compose behavior that this focused test does not exercise.
  const output = runFirstAgent(env);
  assert.match(
    output,
    /docker did not complete successfully.*controller container is unavailable/s,
  );
  assert.match(output, /\[stderr truncated\]/);
  assert.ok(output.length < 9_000, "first-Agent should not echo unbounded subprocess stderr");
  assert.equal(
    output.includes(String.fromCharCode(27)),
    false,
    "stderr must not inject terminal controls",
  );
  const invocation = await readFile(engineLog, "utf8");
  assert.match(invocation, /compose .* port controller 3000/);
  assert.match(invocation, /^DOCKER_HOST=unix:\/\/\/tmp\/first-agent-startup-test.sock$/m);
  assert.match(invocation, /^DOCKER_TLS=unset$/m);
  assert.match(invocation, /^DOCKER_TLS_VERIFY=unset$/m);
  assert.match(invocation, /^DOCKER_CERT_PATH=unset$/m);
});

test("existing Local Setup uses the same Compose provider for first-Agent and QA", async (t) => {
  const { directory, engineLog, env } = await fixture(t, "none");
  const tools = join(directory, "tools");
  const state = await developmentState(directory);
  const provider = await writeCommand(tools, "docker-compose");
  const portLookup = [
    'printf "%s\\n" "$*" "${PODMAN_COMPOSE_PROVIDER-unset}" > "$FIRST_AGENT_TEST_ENGINE_LOG"',
    "echo 127.0.0.1:18443",
  ].join("\n");
  await writeCommand(tools, "podman", portLookup);
  await writeCommand(tools, "docker", portLookup);

  async function check(engine: string, override: string | undefined, expected: string) {
    await writeFile(
      join(directory, "state.json"),
      JSON.stringify({ ...state, containerEngine: engine }),
    );
    const lookupEnv = {
      FIRST_AGENT_TEST_ENGINE_LOG: engineLog,
      OCC_DEVELOPMENT_STATE_DIRECTORY: directory,
      OCC_TEST_LOCAL_FIRST_AGENT_REAL: "1",
      OCC_TEST_LOCAL_FIRST_AGENT_SANDBOX_DRIVER: "none",
      OCC_URL: undefined,
      PATH: tools,
      PODMAN_COMPOSE_PROVIDER: override,
    };
    const args = `compose --project-directory ${repository} --project-name first-agent-startup-test -f ${join(directory, "compose.yaml")} port controller 3000`;
    async function expectLookup(caller: string) {
      assert.equal(await readFile(engineLog, "utf8"), `${args}\n${expected}\n`, caller);
      await rm(engineLog);
    }
    // A mismatched URL stops the operator after resolving the disposable controller port.
    assert.match(
      runFirstAgent({ ...env, ...lookupEnv, OCC_URL: "http://127.0.0.1:18444" }),
      /OCC_URL does not match the controller port/,
    );
    await expectLookup("first-Agent");
    const stack = await withEnvironment(lookupEnv, () => localFirstAgentStack(t));
    assert.equal(stack.environment.OCC_URL, "http://127.0.0.1:18443");
    await expectLookup("existing-stack QA");
  }

  await check("podman", undefined, "docker-compose");
  await check("podman", "", "docker-compose");
  await check("podman", "custom-provider", "custom-provider");
  await chmod(provider, 0o600);
  await check("podman", undefined, "podman-compose");
  await rm(provider);
  await mkdir(provider);
  await check("podman", undefined, "podman-compose");
  await check("docker", undefined, "unset");
  await check("docker", "custom-provider", "custom-provider");
});

test("first-Agent requires dedicated Codex for OpenShell before external calls", async (t) => {
  const { engineLog, env } = await fixture(t, "openshell");

  assert.match(runFirstAgent(env), /OpenShell first-Agent workflow requires --harness codex/);
  await assert.rejects(readFile(engineLog), { code: "ENOENT" });
});

test("first-Agent recognizes the prior OpenShell PAT policy only on an identified revision", () => {
  const savedRecord = {
    name: "first-agent",
    harness: "codex",
    sandboxDriver: "openshell",
    authMethod: "codex_pat",
  };
  const settings = (sandbox: string, approvalsReviewer = "user") => ({
    plugins: { entries: { codex: { config: { appServer: { sandbox, approvalsReviewer } } } } },
  });
  // Deployment adds the Agent name to the sole main entry of each revision snapshot and fills
  // the Gateway security defaults the Configuration leaves unset (all of them unless given).
  const values = (
    sandbox: string,
    approvalsReviewer?: string,
    defaults = GATEWAY_SECURITY_DEFAULTS,
  ): Fields => {
    const snapshot = record(servedAs(settings(sandbox, approvalsReviewer), savedRecord.name));
    return record(withGatewaySecurityDefaults(snapshot, defaults));
  };
  const configured = settings("read-only");
  const matches = (snapshot: Fields, priorRevisionId?: string) =>
    firstAgentRevisionValuesMatch(snapshot, configured, savedRecord, "rev_saved", priorRevisionId);

  const prior = values("workspace-write");
  assert.equal(matches(prior, "rev_saved"), true, "read the saved or active prior revision");
  assert.equal(matches(prior, "rev_other"), false, "do not adopt another obsolete revision");
  assert.equal(matches(prior), false, "a new deployment cannot freeze the obsolete policy");
  assert.equal(matches(values("danger-full-access")), true, "a new deployment uses current policy");
  assert.equal(
    matches(values("workspace-write", "auto_review"), "rev_saved"),
    false,
    "reviewer drift",
  );
  assert.equal(
    firstAgentRevisionValuesMatch(
      prior,
      configured,
      { ...savedRecord, authMethod: "api_key" },
      "rev_saved",
      "rev_saved",
    ),
    false,
    "the historical exception is exclusive to PAT revisions",
  );
  assert.equal(
    matches({ ...prior, tools: { allow: ["*"] } }, "rev_saved"),
    false,
    "the historical exception must retain unrelated configuration drift checks",
  );
  // Each admission fill landed separately, so a saved revision can lack any subset of the
  // defaults (finding 2770). Only the identified prior revision gets them filled before comparing.
  // The defaults that apply here: this Configuration enables no channel, so admission fills no
  // session.dmScope (finding 3191).
  const unfilled = values("danger-full-access", undefined, []);
  const applicable = GATEWAY_SECURITY_DEFAULTS.filter(
    (row) =>
      JSON.stringify(values("danger-full-access", undefined, [row])) !== JSON.stringify(unfilled),
  );
  assert.ok(!applicable.some(({ path }) => path.join(".") === "session.dmScope"));
  for (let mask = 0; mask < 2 ** applicable.length - 1; mask += 1) {
    const filled = applicable.filter((_, index) => mask & (1 << index));
    const snapshot = values("danger-full-access", undefined, filled);
    const missing = `without ${applicable
      .filter((row) => !filled.includes(row))
      .map(({ path }) => path.join("."))
      .join(", ")}`;
    assert.equal(matches(snapshot, "rev_saved"), true, `a prior revision ${missing}`);
    assert.equal(matches(snapshot, "rev_other"), false, `another revision ${missing}`);
    assert.equal(matches(snapshot), false, `a new deployment ${missing}`);
  }
  // The fill keeps explicit values, so a prior revision with another value is still drift.
  for (const { path, explicit } of GATEWAY_SECURITY_DEFAULTS) {
    const [first, ...rest] = path;
    assert.ok(first !== undefined);
    const snapshot = record(withSetting(values("danger-full-access"), [first, ...rest], explicit));
    assert.equal(matches(snapshot, "rev_saved"), false, `an explicit ${path.join(".")}`);
  }
  assert.equal(
    matches({
      ...values("danger-full-access"),
      messages: { queue: { allowCollaborativeSteering: false } },
    }),
    false,
    "admission leaves collaborative steering unset, so a strict value is drift",
  );
  assert.deepEqual(prior, values("workspace-write"), "reading never rewrites a frozen revision");
  assert.deepEqual(configured, settings("read-only"), "reading never rewrites configured settings");
});

test("first-Agent flags a prior OpenShell PAT revision and points at --replace-key", () => {
  const values = (sandbox: string) => ({
    plugins: {
      entries: { codex: { config: { appServer: { sandbox, approvalsReviewer: "user" } } } },
    },
  });
  const record = { harness: "codex", sandboxDriver: "openshell", authMethod: "codex_pat" };
  const prior = values("workspace-write");
  assert.equal(firstAgentPriorPatPolicy(prior, record, "rev_saved", "rev_saved"), true);
  for (const sandbox of ["danger-full-access", "read-only"]) {
    assert.equal(
      firstAgentPriorPatPolicy(values(sandbox), record, "rev_saved", "rev_saved"),
      false,
      sandbox,
    );
  }
  assert.equal(firstAgentPriorPatPolicy(prior, record, "rev_saved"), false, "a new deployment");
  assert.equal(firstAgentPriorPatPolicy(prior, record, "rev_saved", "rev_other"), false);
  assert.equal(
    firstAgentPriorPatPolicy(prior, { ...record, authMethod: "api_key" }, "rev_saved", "rev_saved"),
    false,
  );
  for (const other of [{ sandboxDriver: undefined }, { harness: "openclaw" }]) {
    assert.equal(
      firstAgentPriorPatPolicy(prior, { ...record, ...other }, "rev_saved", "rev_saved"),
      false,
      JSON.stringify(other),
    );
  }
  const warning = firstAgentPriorPatPolicyWarning("rev_saved");
  assert.match(warning, /rev_saved/);
  assert.match(warning, /workspace-write/);
  assert.match(warning, /shell tools fail/);
  assert.match(warning, /--replace-key/);
  assert.match(warning, /current sandbox mode \(danger-full-access/);
});

test("first-Agent admits dedicated Codex Control UI with OpenShell development state", async (t) => {
  const { engineLog, env } = await fixture(t, "openshell");

  assert.match(
    runFirstAgent(env, "--harness", "codex", "--control-ui"),
    /docker did not complete successfully/,
  );
  assert.match(await readFile(engineLog, "utf8"), /compose .* port controller 3000/);
});

test("first-Agent validates launcher-owned HTTPS endpoints before external calls", async (t) => {
  const { directory, engineLog, env } = await fixture(t, "none");
  const state = await developmentState(directory);
  assert.ok(typeof state.browserOrigin === "string");
  // Browser settings are mandatory even when this setup disables Agent browser access.
  const invalidSettings = [
    ["missing origin", { browserOrigin: undefined }],
    ["missing domain", { nativeAdminDomain: undefined }],
    ["unowned domain", { nativeAdminDomain: "agents.other.oce.localhost" }],
    ["unowned origin", { browserOrigin: "https://console.other.oce.localhost:8443" }],
    ["insecure origin", { browserOrigin: state.browserOrigin.replace("https:", "http:") }],
    ["mismatched port", { browserPort: 8444 }],
    ["missing port", { browserPort: undefined }],
    ["invalid port", { browserPort: 65536 }],
    ["invalid browser domain", { browserDomain: "Oce.Localtest.me" }],
    // A recorded domain must also be the one in the recorded origin and Agent domain.
    ["unowned browser domain", { browserDomain: "oce.localtest.me" }],
    // Local Setup records a custom domain only for the Kubernetes control plane;
    // the Compose controller admits only .localhost browser origins.
    ["Compose browser domain", withBrowserDomain(state, "oce.localtest.me")],
  ] as const;
  for (const [label, change] of invalidSettings) {
    await writeFile(join(directory, "state.json"), JSON.stringify({ ...state, ...change }));
    assert.match(runFirstAgent(env), /recorded Local Setup .* is invalid/, label);
    await assert.rejects(readFile(engineLog), { code: "ENOENT" });
  }
  await writeFile(join(directory, "state.json"), JSON.stringify(state));
  assert.match(
    runFirstAgent(env, "--control-ui"),
    /Control UI requires the OpenShell Sandbox Driver/,
  );
  await assert.rejects(readFile(engineLog), { code: "ENOENT" });
});

// OCC_DEVELOPMENT_BROWSER_DOMAIN replaces oce.localhost in every recorded browser host.
function withBrowserDomain(state: Fields, browserDomain: string): Fields {
  return {
    ...state,
    browserDomain,
    browserOrigin: String(state.browserOrigin).replace(".oce.localhost", `.${browserDomain}`),
    nativeAdminDomain: String(state.nativeAdminDomain).replace(
      ".oce.localhost",
      `.${browserDomain}`,
    ),
  };
}

test("first-Agent admits a native admin origin on the default HTTPS port", async (t) => {
  const { directory, engineLog, env } = await fixture(t, "openshell");
  const state = await developmentState(directory);
  const host = "console.occ-dev-first-agent-test.oce.localhost";
  // Only the canonical origin emitted by Local Setup is accepted.
  for (const [browserOrigin, admitted] of [
    [`https://${host}`, true],
    [`https://${host}:443`, false],
    [`https://${host}:443/`, false],
    [`https://${host}/`, false],
    [`https://${host}:0443`, false],
  ] as const) {
    await rm(engineLog, { force: true });
    await writeFile(
      join(directory, "state.json"),
      `${JSON.stringify({
        ...state,
        browserOrigin,
        browserPort: 443,
        nativeAdminDomain: "agents.occ-dev-first-agent-test.oce.localhost",
      })}\n`,
      { mode: 0o600 },
    );
    const output = runFirstAgent(env, "--harness", "codex", "--control-ui");
    if (admitted) {
      assert.match(output, /docker did not complete successfully/, browserOrigin);
    } else {
      assert.match(output, /native admin endpoint is invalid/, browserOrigin);
      await assert.rejects(readFile(engineLog), { code: "ENOENT" });
    }
  }
});

// The k3d fixture refuses embedded Source discovery and fails the direct Codex
// PostgreSQL lookup unless the case supplies its own response.
async function k3dFixture(t: TestContext, sandboxDriver = "none", handleRequest?: RequestListener) {
  const fixtureState = await fixture(t, sandboxDriver);
  const { directory } = fixtureState;
  const server = createServer(
    handleRequest ??
      ((request, response) => {
        if (request.url === "/namespaces/ns_test/credential-sources") {
          response.writeHead(403, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "FORBIDDEN" } }));
          return;
        }
        const routes: Fields = {
          "/installation": { id: "ins_test" },
          "/namespaces": [{ id: "ns_test", name: "default" }],
          "/namespaces/ns_test": { id: "ns_test", status: "ready" },
          "/namespaces/ns_test/agents": [],
        };
        const data = routes[request.url ?? ""];
        response.writeHead(data === undefined ? 404 : 200, { "content-type": "application/json" });
        response.end(
          JSON.stringify(data === undefined ? { error: { code: "NOT_FOUND" } } : { data }),
        );
      }),
  );
  const requests: string[] = [];
  server.on("request", ({ method, url }) => requests.push(`${method} ${url}`));
  const apiPort = await listen(t, server);
  const state = await developmentState(directory);
  await writeFile(
    join(directory, "state.json"),
    `${JSON.stringify({
      ...state,
      deploymentMode: "k3d",
      composeProject: "",
      platformNamespace: "occ-system",
      apiPort,
    })}\n`,
    { mode: 0o600 },
  );
  const context = "k3d-occ-dev-first-agent-test";
  await writeFile(
    join(directory, "kubeconfig"),
    JSON.stringify({
      "current-context": context,
      contexts: [{ name: context, context: { cluster: context } }],
      clusters: [{ name: context, cluster: { server: "https://127.0.0.1:6443" } }],
    }),
    { mode: 0o600 },
  );
  await writeCommand(
    join(directory, "tools"),
    "kubectl",
    `if test -n "$OPENAI_API_KEY$OPENAI_API_KEY_FILE$CODEX_ACCESS_TOKEN$CODEX_ACCESS_TOKEN_FILE"; then
  echo "Model credentials reached kubectl" >&2; exit 72
fi
case "$*" in
  *" get deployment "*) test "$FIRST_AGENT_TEST_CONTROLLER_UNAVAILABLE" != 1 || exit 1; printf '%s' '${JSON.stringify(
    {
      items: [
        {
          kind: "Deployment",
          name: "agent-sandbox-controller",
          namespace: "agent-sandbox-system",
          uid: "00000000-0000-4000-8000-000000000002",
          selectorApp: "agent-sandbox-controller",
          selectorLabels: 1,
          readyReplicas: 1,
          availableReplicas: 1,
        },
      ],
    },
  )}' ;;
  *" get nodes "*) printf '%s' '{"items":[{"status":{"nodeInfo":{"operatingSystem":"linux","architecture":"amd64"}}}]}' ;;
  *" config view "*) printf '%s' '${JSON.stringify({
    "current-context": context,
    clusters: [{ cluster: { server: "https://127.0.0.1:6443" } }],
  })}' ;;
  *" exec "*)
    printf "%s\\n" "$*" > "$FIRST_AGENT_TEST_ENGINE_LOG"
    if test "$FIRST_AGENT_TEST_DROP_PSQL_REPLY" = 1; then exit 0; fi
    exit 23 ;;
  *) exit 64 ;;
esac
`,
  );
  return { ...fixtureState, context, requests };
}

// spawnSync would block this process's fake controller, so wait asynchronously.
async function runFirstAgentAsync(env: NodeJS.ProcessEnv, ...args: string[]): Promise<string> {
  const child = spawn(process.execPath, [firstAgent, "state-contract-test", ...args], {
    cwd: repository,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  assert.equal(status, 1, output);
  return output;
}

const lifecycleDependencies = { k3dFixture, runFirstAgentAsync, firstAgent, repository };
registerFirstAgentDeploymentCases(lifecycleDependencies);

test("first-Agent runs psql through the k3d PostgreSQL StatefulSet", async (t) => {
  const { engineLog, env, context } = await k3dFixture(t);

  const output = await runFirstAgentAsync(env, "--harness", "codex");
  assert.match(output, /kubectl did not complete successfully \(exit 23\)/);
  assert.match(
    await readFile(engineLog, "utf8"),
    new RegExp(
      `^--kubeconfig \\S+ --context ${context} -n occ-system exec -i statefulset/postgres -c postgres -- psql `,
    ),
  );
});

test("first-Agent continues Kubernetes Local Setup with a recorded browser domain", async (t) => {
  const { directory, engineLog, env, requests } = await k3dFixture(t);
  // Launcher-shaped k3d state with OCC_DEVELOPMENT_BROWSER_DOMAIN: the helper
  // accepts the recorded hosts and reaches the controller and PostgreSQL.
  const state = await developmentState(directory);
  await writeFile(
    join(directory, "state.json"),
    JSON.stringify(withBrowserDomain(state, "oce.localtest.me")),
    { mode: 0o600 },
  );

  const output = await runFirstAgentAsync(env, "--harness", "codex");
  assert.match(output, /kubectl did not complete successfully \(exit 23\)/);
  assert.match(await readFile(engineLog, "utf8"), /exec -i statefulset\/postgres/);
  assert.ok(requests.includes("GET /installation"), requests.join("\n"));
});

test("first-Agent stops before credential enrollment when a successful PostgreSQL exec returns nothing", async (t) => {
  const { engineLog, env, requests } = await k3dFixture(t);
  const output = await runFirstAgentAsync(
    {
      ...env,
      FIRST_AGENT_TEST_DROP_PSQL_REPLY: "1",
      OPENAI_API_KEY: "test-model-key",
      OPENAI_API_KEY_FILE: undefined,
      CODEX_ACCESS_TOKEN: undefined,
      CODEX_ACCESS_TOKEN_FILE: undefined,
    },
    "--harness",
    "codex",
  );

  assert.match(await readFile(engineLog, "utf8"), /exec -i statefulset\/postgres/);
  assert.deepEqual(
    requests.filter((request) => !request.startsWith("GET ")),
    [],
  );
  assert.doesNotMatch(output, /Saving the model credential/);
  assert.match(output, /unexpected Secret lookup result/);
});

test("first-Agent refuses missing or mismatched confirmed Installation state", async (t) => {
  for (const scenario of ["missing", "mismatched"]) {
    const requests: string[] = [];
    // A controller response must not silently rebind this helper to another Installation.
    const { directory, engineLog, env } = await k3dFixture(t, "none", (request, response) => {
      requests.push(request.url ?? "");
      assert.equal(request.headers["x-api-key"], "test-service-key");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: { id: "ins_00000000-0000-4000-8000-000000000099" } }));
    });
    if (scenario === "missing") {
      const state = await developmentState(directory);
      delete state.installationId;
      await writeFile(join(directory, "state.json"), JSON.stringify(state), { mode: 0o600 });
    }
    const output = await runFirstAgentAsync(env);
    assert.match(
      output,
      scenario === "missing"
        ? /Local Setup has no confirmed Installation ID/
        : /The controller Installation does not match Local Setup's administrator key/,
    );
    assert.deepEqual(requests, scenario === "missing" ? [] : ["/installation"]);
    await assert.rejects(readFile(engineLog), { code: "ENOENT" });
  }
});

registerFirstAgentLockAndRecordCases(lifecycleDependencies);

test("first-Agent counts a prompt's characters as code points", async (t) => {
  const { reachesSetup, refuses } = await argumentChecks(t);
  const prompt = (text: string) => ["MyAgent", "--prompt", text];
  const lengthError = /1–4,000 characters/;
  // 4,000 emoji are 4,000 characters and 8,000 UTF-16 units.
  for (const character of ["😀", "a"]) {
    reachesSetup(prompt(character.repeat(4_000)), lengthError, `4,000 × ${character}`);
    refuses(prompt(character.repeat(4_001)), lengthError, `4,001 × ${character}`);
  }
  refuses(prompt("   "), lengthError, "blank prompt");
});

test("first-Agent does not take the next flag as the prompt or harness", async (t) => {
  const { reachesSetup, refuses } = await argumentChecks(t);
  const missingPrompt = /--prompt requires text/;
  for (const flag of ["--replace-key", "--control-ui"]) {
    refuses(["MyAgent", "--prompt", flag], missingPrompt);
  }
  refuses(["MyAgent", "--harness", "--prompt", "hello"], /--harness requires openclaw or codex/);
  reachesSetup(["MyAgent", "--prompt", "hello", "--replace-key"], missingPrompt);
});

test("model verification retains safe failure metadata without forwarding probe output", async (t) => {
  let responseStatus = 503;
  let responseBody: string | ((body: unknown) => string) = "private-upstream-body";
  let requests = 0;
  let stall: "headers" | "body" | undefined;
  let deadlines: number[] = [];
  const server = createServer(async (request, response) => {
    requests++;
    if (!request.headers.authorization) {
      response.writeHead(401).end();
      return;
    }
    if (stall === "headers") {
      return;
    }
    response.writeHead(responseStatus);
    if (stall === "body") {
      response.flushHeaders();
      return;
    }
    if (typeof responseBody === "function") {
      let body = "";
      const chunks: AsyncIterable<unknown, unknown, unknown> = request;
      for await (const chunk of chunks) {
        assert.ok(Buffer.isBuffer(chunk));
        body += chunk.toString();
      }
      response.end(responseBody(JSON.parse(body)));
    } else {
      response.end(responseBody);
    }
  });
  const port = await listen(t, server);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
  let suppliedOutput: string | undefined;
  const kubectl: ModelKubectl = async (...args) => {
    if (args[1] === "namespaces") {
      return JSON.stringify({ items: [{ metadata: { name: "tenant" } }] });
    }
    if (args[1] === "pods") {
      return JSON.stringify({
        items: [
          {
            metadata: { name: "gateway", uid: "gateway-uid" },
            spec: {
              volumes: [
                { configMap: { name: `gateway-${hash("agent")}-rev-${hash("revision")}` } },
              ],
            },
            status: {
              phase: "Running",
              conditions: [{ type: "Ready", status: "True" }],
              containerStatuses: [{ name: "gateway", restartCount: 2 }],
            },
          },
        ],
      });
    }
    if (suppliedOutput !== undefined) {
      return suppliedOutput;
    }
    // Run the serialized probe in a Node VM with synthetic process I/O. The fetch
    // adapter sends real HTTP to the loopback fixture and controls timeout and abort cases.
    let output = "";
    const options = args.at(-1);
    const program = args.at(-2);
    assert.ok(typeof options === "object" && options !== null && "input" in options);
    const { input } = options;
    assert.ok(typeof input === "string");
    assert.ok(typeof program === "string");
    const { nonce } = record(JSON.parse(input));
    assert.ok(typeof nonce === "string");
    assert.ok(!program.includes(nonce));
    const completion: unknown = runInNewContext(program, {
      AbortSignal: {
        timeout: (milliseconds: number) => {
          deadlines.push(milliseconds);
          return AbortSignal.timeout(
            stall === "headers" && milliseconds === 160_000 ? 100 : milliseconds,
          );
        },
      },
      process: {
        env: { OPENCLAW_GATEWAY_PASSWORD: "synthetic-password" },
        stdin: Readable.from([input]),
        stdout: {
          write: (value: string) => {
            output += value;
          },
        },
      },
      fetch: async (url: string, options: RequestInit) => {
        assert.equal(url, "http://127.0.0.1:8080/v1/chat/completions");
        const destination = `http://127.0.0.1:${port}/v1/chat/completions`;
        if (stall !== "body" || !new Headers(options.headers).has("authorization")) {
          return fetch(destination, options);
        }
        // Abort after the actual 200 headers arrive, before the server sends a body.
        const controller = new AbortController();
        const result = await fetch(destination, { ...options, signal: controller.signal });
        controller.abort();
        return result;
      },
    });
    await completion;
    return output;
  };
  const sessionKey = "agent:main:git-withdrawal-00000000-0000-4000-8000-000000000001";
  let interval: FirstAgentModelError["requestInterval"];
  const readInterval = () => interval;
  let selectedGateway: GatewaySelection | undefined;
  const verify = (
    code: FirstAgentModelError["code"],
    status: number | undefined,
    selectedSession: string | null = sessionKey,
  ) =>
    assert.rejects(
      verifyFirstAgentModel(kubectl, {
        namespaceId: "namespace",
        agentId: "agent",
        revisionId: "revision",
        expectProviderKey: false,
        onGatewaySelected: (target) => {
          selectedGateway = target;
        },
        sessionKey: selectedSession ?? undefined,
      }),
      (error: unknown) => {
        assert.ok(error instanceof FirstAgentModelError);
        interval = error.requestInterval;
        assert.equal(error.code, code);
        assert.equal(error.status, status);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(error.message + JSON.stringify(error), /private-|synthetic-password/);
        return true;
      },
    );

  // Only embedded OpenClaw expects the Gateway to receive the model key at startup.
  await assert.rejects(
    verifyFirstAgentModel(kubectl, {
      namespaceId: "namespace",
      agentId: "agent",
      revisionId: "revision",
    }),
    { code: "missing_provider_key", message: /Credential Source/ },
  );
  assert.equal(requests, 0);

  await verify("upstream", 503, null);
  assert.deepEqual(selectedGateway, { pod: "gateway", uid: "gateway-uid", restartCount: 2 });
  assert.equal(requests, 2, "one unauthenticated check and one authorized request; no replay");
  assert.equal(interval, undefined);
  responseStatus = 500;
  const start = Date.now();
  await verify("upstream", 500);
  const timed = readInterval();
  assert.ok(timed);
  assert.ok(timed.start >= start && timed.end <= Date.now() && timed.start <= timed.end);
  assert.equal(requests, 4, "diagnostic timing must not replay a model request");
  assert.equal(Object.isFrozen(interval), true);
  for (const invalid of [
    null,
    {},
    { start: "private-start", end: 1 },
    { start: 2, end: 1 },
    { start: 0, end: 180001 },
  ]) {
    suppliedOutput = JSON.stringify({ error: "upstream", status: 500, requestInterval: invalid });
    await verify("upstream", 500);
    assert.equal(interval, undefined, "invalid timing cannot replace the original HTTP failure");
  }
  suppliedOutput = undefined;
  responseStatus = 401;
  await verify("authorization", 401);
  responseStatus = 200;
  stall = "headers";
  deadlines = [];
  await verify("unavailable", undefined);
  assert.deepEqual(deadlines, [15_000, 160_000]);
  stall = "body";
  await verify("response_format", undefined);
  stall = undefined;
  suppliedOutput = JSON.stringify({
    error: "private-unknown",
    status: 503,
    cause: "private-cause",
  });
  await verify("unexpected", undefined);
  // Successful exec does not authorize the wire payload to claim a local catch,
  // nor a status/category pair that the serialized probe could never emit.
  for (const invalid of [
    { error: "execution" },
    { error: "invalid_result" },
    { error: "authorization", status: 200 },
    { error: "upstream", status: 404 },
    { error: "endpoint", status: 503 },
    { error: "unauthenticated", status: 401 },
    { error: "nonce", status: 200 },
    { error: "upstream", status: "private-status" },
  ]) {
    await t.test(`${invalid.error}/${invalid.status ?? "absent"}`, async () => {
      suppliedOutput = JSON.stringify(invalid);
      await verify("unexpected", undefined);
    });
  }
  suppliedOutput = undefined;
  const id = "chatcmpl_20000000-0000-4000-8000-000000000001";
  let completionId = id;
  const verifyModel = (prompt?: string) =>
    verifyFirstAgentModel(kubectl, {
      namespaceId: "namespace",
      agentId: "agent",
      revisionId: "revision",
      expectProviderKey: false,
      sessionKey,
      prompt,
    });
  const customPrompt = "Describe the weather in one sentence.";
  const customAnswer = "  The sky is clear.\n";
  let reply = (_prompt: string, nonce: string): Fields => ({
    role: "assistant",
    content: nonce,
  });
  responseBody = (body) => {
    const { messages } = record(body);
    assert.ok(Array.isArray(messages));
    const prompts: unknown[] = messages;
    const { role, content } = record(prompts[0]);
    assert.equal(role, "user");
    assert.ok(typeof content === "string");
    if (content === customPrompt) {
      return JSON.stringify({
        id,
        choices: [{ message: { role: "assistant", content: customAnswer } }],
      });
    }
    const nonce = content.match(
      /^Reply with exactly this nonce and no other text: (FIRST_AGENT_[0-9a-f-]+)$/,
    );
    assert.ok(nonce?.[1]);
    return JSON.stringify({ id: completionId, choices: [{ message: reply(content, nonce[1]) }] });
  };

  // Every false proof carries the real nonce from the outgoing request, so the
  // pre-fix substring parser accepts it and the missing rejection fails the test.
  const invalidReplies = [
    ["missing role", "response_format", (_prompt, nonce) => ({ content: nonce })],
    ["wrong role", "response_format", (_prompt, nonce) => ({ role: "user", content: nonce })],
    ["prompt echo", "nonce", (prompt) => ({ role: "assistant", content: prompt })],
    [
      "repeated nonce",
      "nonce",
      (_prompt, nonce) => ({ role: "assistant", content: `${nonce} ${nonce}` }),
    ],
    [
      "message refusal",
      "response_format",
      (_prompt, nonce) => ({ role: "assistant", content: nonce, refusal: "private-refusal" }),
    ],
    [
      "refusal part",
      "response_format",
      (_prompt, nonce) => ({
        role: "assistant",
        content: [
          { type: "text", text: nonce },
          { type: "refusal", refusal: "private-refusal" },
        ],
      }),
    ],
    [
      "incorrect part type",
      "response_format",
      (_prompt, nonce) => ({
        role: "assistant",
        content: [{ type: "image_url", text: nonce }],
      }),
    ],
    [
      "malformed text part",
      "response_format",
      (_prompt, nonce) => ({
        role: "assistant",
        content: [
          { type: "text", text: nonce },
          { type: "text", text: { value: 42 } },
        ],
      }),
    ],
  ] satisfies [string, FirstAgentModelError["code"], typeof reply][];
  for (const [name, code, invalidReply] of invalidReplies) {
    await t.test(name, async () => {
      reply = invalidReply;
      await verify(code, undefined);
    });
  }

  reply = (_prompt, nonce) => ({ role: "assistant", content: nonce, refusal: null });
  const before = requests;
  const proof = await verifyModel();
  assert.equal(proof.runId, id);
  assert.equal(requests - before, 2, "one denial and one accepted nonce request");

  reply = () => ({ role: "assistant", content: proof.nonce });
  await verify("nonce", undefined);

  for (const [format, wrap] of [
    ["surrounding whitespace", (nonce) => ` \t${nonce}\n`],
    ["final period", (nonce) => `${nonce}.`],
    ["single quotes", (nonce) => `' ${nonce} '`],
    ["double quotes and final period", (nonce) => `"${nonce}" . `],
    ["inline backticks", (nonce) => "`" + nonce + "`"],
    ["untagged multiline fence", (nonce) => "```\n " + nonce + " \n```"],
  ] satisfies [string, (nonce: string) => string][]) {
    reply = (_prompt, nonce) => ({ role: "assistant", content: wrap(nonce) });
    assert.equal((await verifyModel()).runId, id, format);
  }

  // A tagged CRLF fence spans both supported text-part shapes. The custom
  // response still reaches the caller with its original whitespace.
  reply = (_prompt, nonce) => ({
    role: "assistant",
    content: [
      { type: "text", text: "```text\r\n" + nonce.slice(0, 12) },
      { type: "text", text: { value: nonce.slice(12) + "\r\n```." } },
    ],
  });
  assert.equal((await verifyModel(customPrompt)).response, customAnswer);

  for (const wrap of [
    (nonce: string) => `${nonce} is ready`,
    (nonce: string) => `"${nonce}'`,
    (nonce: string) => "```text\n" + nonce,
    (nonce: string) => `"${nonce}."`,
  ]) {
    reply = (_prompt, nonce) => ({ role: "assistant", content: wrap(nonce) });
    await verify("nonce", undefined);
  }

  reply = (_prompt, nonce) => ({ role: "assistant", content: `${nonce}synthetic-password` });
  await verify("credential", undefined);
  reply = (_prompt, nonce) => ({ role: "assistant", content: nonce + "x".repeat(20_000) });
  await verify("response_size", undefined);

  reply = (_prompt, nonce) => ({ role: "assistant", content: nonce });
  completionId = "private-invalid-id";
  await verify("response_format", undefined);

  suppliedOutput = "private-invalid-json";
  await verify("invalid_result", undefined);
});

test("first-Agent diagnostics bind runtime streams and bound the authenticated HTTP read", async (t) => {
  const { createFirstAgentApi } = await import("../../scripts/first-agent-api.ts");
  const { collectFirstAgentDiagnostics } = await import("../../scripts/first-agent-diagnostics.ts");
  const { sanitizeRuntimeLogChunk, runtimeLogGap } =
    await import("../../packages/occ/src/runtime-logs/sanitize.ts");
  const replay = record(
    JSON.parse(
      await readFile(
        join(
          repository,
          "tests/fixtures/runtime-logs/replay/codex-model-connection-failures.golden.json",
        ),
        "utf8",
      ),
    ),
  );
  assert.ok(Array.isArray(replay.records));
  const replayRecords: unknown[] = replay.records;
  const targets = (["gateway", "agent"] as const).map((role) => ({
    role,
    name: `${role}-pod`,
    uid: `${role}-uid`,
    container: role === "agent" ? "sandbox" : "gateway",
    restartCount: 0,
  }));
  type Container = {
    name: string;
    state: string;
    ready: boolean;
    restartCount: number;
    lastTermination?: null;
  };
  const description = {
    revisionId: "revision",
    harness: { state: "running" },
    pods: targets.map((target) => ({
      ...target,
      ready: true,
      containers: [
        {
          name: target.container,
          state: "running",
          ready: true,
          restartCount: 0,
          lastTermination: null,
        },
      ] as Container[],
    })),
    sources: targets.map((target) => ({
      id: target.role,
      kind: "container",
      available: true,
      pods: [target],
    })),
  };
  let mode = "normal";
  let reads: URL[] = [];
  // Exercise the real CLI HTTP reader and evidence reducer. The server supplies the
  // documented runtime API envelope; this is not a Kubernetes/OpenShell runtime proof.
  const server = createServer((request, response) => {
    assert.equal(request.headers["x-api-key"], "synthetic-service-key");
    assert.equal(request.method, "GET");
    assert.ok(request.url);
    const url = new URL(request.url, "http://localhost");
    reads.push(url);
    response.setHeader("content-type", "application/json");
    if (mode === "oversized") {
      response.end(JSON.stringify({ data: "private-response".repeat(10_000) }));
      return;
    }
    if (mode === "denied") {
      response.writeHead(403);
      response.end(JSON.stringify({ error: { code: "FORBIDDEN", message: "private-denial" } }));
      return;
    }
    if (mode === "stalled") {
      response.write("{");
      return;
    }
    if (url.pathname.endsWith("/runtime")) {
      const data = structuredClone(description);
      if (mode === "pod-replaced") {
        data.pods[0]!.uid = "replacement-uid";
      }
      if (mode === "extra-gateway") {
        data.pods.push({ ...data.pods[0]!, name: "other-gateway", uid: "other-uid" });
        data.sources[0]!.pods.push({ ...targets[0]!, name: "other-gateway", uid: "other-uid" });
      }
      if (mode === "gateway-init") {
        data.pods[0]!.containers.push({
          name: "initialize-workspace",
          state: "terminated",
          ready: false,
          restartCount: 0,
        });
        data.sources[0]!.pods.push({ ...targets[0]!, container: "initialize-workspace" });
      }
      response.end(JSON.stringify({ data }));
      return;
    }
    const target = targets.find((item) => item.role === url.searchParams.get("source"));
    assert.ok(target);
    assert.equal(url.searchParams.get("pod"), target.name);
    assert.equal(url.searchParams.get("container"), target.container);
    assert.equal(url.searchParams.has("sensitiveContent"), false);
    const stream: RuntimeLogStream = {
      source: target.role,
      pod: target.name,
      podUid: target.uid,
      container: target.container,
      restartCount: mode === "restarted" ? 1 : 0,
    };
    let records: (Fields | RuntimeLogRecord)[] = replayRecords.map((value) => ({
      ...record(value),
      stream,
    }));
    if (mode === "private-prose") {
      // Real API sanitization removes credential patterns, but retains some free-form
      // operational prose. The CLI promises a narrower, fixed diagnostic summary.
      const sanitized = sanitizeRuntimeLogChunk({
        stream,
        truncated: false,
        lines: [
          {
            level: "warn",
            subsystem: "openai-compat",
            message: "Provider returned confidential launch schedule",
          },
          {
            level: "error",
            target: "codex_app_server",
            message: "Provider returned confidential business plan",
          },
          {
            level: "error",
            target: "codex_api::endpoint::responses_websocket",
            message:
              "failed to connect to websocket: HTTP error: 403 confidential provider reason, url: wss://provider.invalid/responses",
          },
          {
            level: "error",
            target: "codex_api::endpoint::responses_websocket",
            message:
              "failed to connect to websocket: IO error: confidential network detail, url: wss://provider.invalid/responses",
          },
          {
            level: "error",
            target: "codex_api::endpoint::responses_websocket",
            message:
              "failed to connect to websocket: TLS error: confidential certificate detail, url: wss://provider.invalid/responses",
          },
        ].map((value) => ({ time: null, raw: JSON.stringify(value) })),
      }).records;
      assert.ok(
        sanitized.some(
          (record) => record.type === "line" && record.message.includes("confidential"),
        ),
        "the real sanitizer retains prose that the CLI must omit",
      );
      records = [...sanitized];
    }
    if (mode === "truncated" || mode === "window_exceeded" || mode === "stream_replaced") {
      records.push(runtimeLogGap(mode, stream));
    }
    records.push({
      type: "line",
      kind: "codex",
      contentClass: "activity",
      level: "error",
      message: "private-agent-output",
      stream,
    });
    response.end(
      JSON.stringify({
        data: {
          revisionId: "revision",
          source: target.role,
          stream,
          records,
          withheld: mode === "incomplete" ? 1 : 0,
          truncated: false,
        },
      }),
    );
  });
  const port = await listen(t, server);
  const api = createFirstAgentApi({
    origin: `http://127.0.0.1:${port}`,
    key: { data: { key: "synthetic-service-key" } },
  });
  const collect = () =>
    collectFirstAgentDiagnostics(api, {
      namespaceId: "namespace",
      agentId: "agent",
      revisionId: "revision",
      gateway: { pod: "gateway-pod", uid: "gateway-uid", restartCount: 0 },
    });
  const output = await collect();
  assert.match(output, /agent\/sandbox: running, ready=true, restarts=0/);
  assert.match(output, /codex\.connection httpStatus=401/);
  assert.match(output, /codex\.connection failureClass=network/);
  assert.match(output, /codex\.connection fallback=http/);
  assert.match(output, /codex\.connection retrying/);
  assert.doesNotMatch(output, /private-agent-output|synthetic-service-key/);
  assert.equal(reads.length, 3);
  assert.ok(
    reads.every((url) =>
      url.pathname.startsWith("/namespaces/namespace/agents/agent/deployments/revision/runtime"),
    ),
  );
  await t.test("withholds free-form provider prose after real API sanitization", async () => {
    mode = "private-prose";
    const summary = await collect();
    assert.doesNotMatch(summary, /confidential|provider\.invalid/);
    assert.match(summary, /codex\.connection httpStatus=403/);
    assert.match(summary, /codex\.connection failureClass=network/);
    assert.match(summary, /codex\.connection failureClass=tls/);
  });
  for (const gap of ["truncated", "window_exceeded"]) {
    await t.test(`retains observations beside a same-stream ${gap} gap`, async () => {
      mode = gap;
      const summary = await collect();
      assert.match(summary, /401/);
      assert.match(summary, /incomplete log evidence/);
    });
  }
  for (const topology of ["extra-gateway", "gateway-init"]) {
    await t.test(`keeps the selected Gateway with ${topology}`, async () => {
      mode = topology;
      reads = [];
      const summary = await collect();
      assert.equal(
        reads.filter(
          (url) =>
            url.pathname.endsWith("/runtime/logs") && url.searchParams.get("source") === "gateway",
        ).length,
        1,
      );
      assert.match(summary, /gateway\/gateway: running/);
      assert.doesNotMatch(summary, /gateway: .*unavailable|gateway: .*replaced/);
    });
  }
  mode = "stream_replaced";
  const changedStream = await collect();
  assert.match(changedStream, /log stream unavailable or replaced/);
  assert.doesNotMatch(changedStream, /httpStatus=401|failureClass=network/);
  mode = "pod-replaced";
  reads = [];
  assert.match(await collect(), /original Pod unavailable or replaced/);
  assert.ok(reads.every((url) => url.searchParams.get("source") !== "gateway"));
  mode = "restarted";
  const replaced = await collect();
  assert.match(replaced, /log stream unavailable or replaced/);
  assert.doesNotMatch(replaced, /httpStatus=401|failureClass=network/);
  mode = "incomplete";
  assert.match(await collect(), /incomplete log evidence/);
  for (mode of ["denied", "oversized"]) {
    const unavailable = await collect();
    assert.match(unavailable, /Runtime evidence unavailable/);
    assert.doesNotMatch(unavailable, /private-|FORBIDDEN/);
  }
  mode = "stalled";
  const start = Date.now();
  assert.match(await collect(), /Runtime evidence unavailable/);
  assert.ok(Date.now() - start < 15_000, "a stalled response body must not hold the CLI open");
});
