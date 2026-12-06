import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { defaultAgentModel } from "../apps/controller/src/console/agents/starter-model.mts";
import { deriveNativeAdminHost } from "../apps/controller/src/gateway/native-admin-host.ts";
import {
  CREDENTIAL_SOURCE_ID_PATTERN,
  isName,
  isSecretId,
  NAME_RULE,
  UUID_V4,
} from "../packages/contracts/src/api/plain-text.ts";
import { createFirstAgentApi, FirstAgentHttpError, type FirstAgentApi } from "./first-agent-api.ts";
import { findFirstAgentSecret } from "./first-agent-database.ts";
import { collectFirstAgentDiagnostics } from "./first-agent-diagnostics.ts";
import {
  FIRST_AGENT_CREATE_CONFLICT_VERSION,
  FIRST_AGENT_REPLACING_KEY_VERSION,
  FirstAgentModelError,
  firstAgentPriorPatPolicy,
  firstAgentPriorPatPolicyWarning,
  firstAgentRevisionValuesMatch,
  reuseFirstAgentRecord,
  selectFirstAgentModel,
  usesModelSource,
  verifyFirstAgentModel,
} from "./first-agent-model.ts";
import { configurePodmanComposeProvider } from "./lib/podman-compose-provider.ts";
import { privateOwned } from "./lib/private-owned-path.ts";

type Fields = Record<string, unknown>;
type Harness = "openclaw" | "codex";
type AuthMethod = "api_key" | "codex_pat";
type Options = {
  name: string;
  harness: Harness;
  controlUi: boolean;
  prompt: string | undefined;
  replaceKey: boolean;
};
type RunOptions = { env?: NodeJS.ProcessEnv; input?: string; timeout?: number };

function fields(value: unknown, firstProperty: string): Fields {
  if (value === null || value === undefined) {
    throw new TypeError(`Cannot read properties of ${value} (reading '${firstProperty}')`);
  }
  return Object(value) as Fields;
}

function text(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("Expected a string.");
  }
  return value;
}

const invalidDatabaseInput = "Invalid local database input.";
const credentialSourceId = new RegExp(CREDENTIAL_SOURCE_ID_PATTERN, "u");
const agentIdPattern = new RegExp(`^agt_${UUID_V4}$`, "u");
const agentRevisionId = new RegExp(`^rev_${UUID_V4}$`, "u");
const replaceKeyAgain =
  "Keep the saved record. Resolve any reported controller error first. Then run the same First Agent command with --replace-key and supply the same intended model credential. This submits another update.";

function isModelCredentialId(id: unknown, usesSource: boolean): id is string {
  return usesSource ? typeof id === "string" && credentialSourceId.test(id) : isSecretId(id);
}

function isAgentRevisionId(id: unknown): id is string {
  return typeof id === "string" && agentRevisionId.test(id);
}

function databaseInput(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error(invalidDatabaseInput);
  }
  return value;
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

async function objectResponse(
  api: FirstAgentApi,
  firstProperty: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Fields> {
  return fields(await api(method, path, body), firstProperty);
}

function findFields(
  value: unknown,
  variable: string,
  firstProperty: string,
  predicate: (value: Fields) => boolean,
): Fields | undefined {
  if (!Array.isArray(value)) {
    if (value == null) {
      fields(value, "find");
    }
    throw new TypeError(`${variable}.find is not a function`);
  }
  const items: unknown[] = value;
  for (const item of items) {
    const candidate = fields(item, firstProperty);
    if (predicate(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

// Revisions list as summaries, newest first. Read the exact revision to check its snapshot.
async function newestRevisionId(api: FirstAgentApi, agentPath: string) {
  const revisions = await api("GET", `${agentPath}/revisions?limit=1`);
  if (!Array.isArray(revisions)) {
    throw new Error("The controller returned an invalid revision list.");
  }
  const [newest]: unknown[] = revisions;
  if (newest === undefined) {
    return;
  }
  const id =
    typeof newest === "object" && newest !== null && "id" in newest ? newest.id : undefined;
  if (!isAgentRevisionId(id)) {
    throw new Error("The controller returned an invalid newest Agent revision ID.");
  }
  return id;
}

async function readExactRevision(api: FirstAgentApi, agentPath: string, revisionId: unknown) {
  if (!isAgentRevisionId(revisionId)) {
    throw new Error("The Agent has an invalid recorded revision ID.");
  }
  const revision = await objectResponse(
    api,
    "configuration",
    "GET",
    `${agentPath}/revisions/${revisionId}`,
  );
  if (revision.id !== revisionId) {
    throw new Error("The controller did not return the requested Agent revision.");
  }
  return revision;
}

function modelTarget(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error(
      "A valid namespace ID, Agent ID, and deployed revision ID are required to check the model.",
    );
  }
  return value;
}

const failureState: { diagnostics?: () => Promise<string> } = {};

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function usage() {
  return `Usage: node scripts/first-agent.ts <name> [--harness openclaw|codex] [--control-ui] [--prompt <text>] [--replace-key]

Create and deploy an Agent in the local Kubernetes installation started by
./bin/occ dev up, then ask the actual model to return a random value.
The Agent stays running after this command exits. Reuse the same name to send
another prompt or verify it again.

  --harness <id>  Use embedded OpenClaw (default) or dedicated Codex.
  --control-ui    Enable durable native Control UI access through OCC.
  --prompt <text>  Ask the Agent an additional question and print its response.
  --replace-key    Replace this Agent's saved model key and deploy a new revision.

OPENCLAW_FIRST_AGENT_MODEL defaults to ${defaultAgentModel} for a new Agent. Set OPENAI_API_KEY,
use OPENAI_API_KEY_FILE, or enter the key at the hidden prompt. For dedicated Codex with OpenShell,
set CODEX_ACCESS_TOKEN or CODEX_ACCESS_TOKEN_FILE to use a personal access token. A normal repeat
uses the previously stored key. Set OCC_DEVELOPMENT_STATE_DIRECTORY if Local Setup
used a custom state directory.
`;
}

function parseArguments(argv: string[]): Options | undefined {
  if (argv.includes("--help") || argv.includes("-h")) {
    return undefined;
  }
  const result: Omit<Options, "name" | "harness"> & {
    name: string | undefined;
    harness: string;
  } = {
    name: undefined,
    harness: "openclaw",
    controlUi: false,
    prompt: undefined,
    replaceKey: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index];
    if (value === undefined) {
      break;
    }
    if (value === "--replace-key" && !result.replaceKey) {
      result.replaceKey = true;
    } else if (value === "--control-ui" && !result.controlUi) {
      result.controlUi = true;
    } else if (value === "--harness") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--harness requires openclaw or codex.");
      }
      result.harness = next;
      index++;
    } else if (value === "--prompt") {
      if (result.prompt !== undefined) {
        throw new Error("--prompt may be given once.");
      }
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--prompt requires text.");
      }
      result.prompt = next;
      index++;
    } else if (!value.startsWith("-") && result.name === undefined) {
      result.name = value;
    } else {
      throw new Error(`Unexpected argument. ${usage().split("\n")[0]}`);
    }
  }
  // The create-Agent body uses the Name schema. Count code points and refuse line
  // and paragraph separators, matching isName, before Local Setup is consulted.
  if (!isName(result.name)) {
    throw new Error(`Provide an Agent name of ${NAME_RULE}.`);
  }
  // The refusal says characters. String.length counts UTF-16 units, so 4,000
  // emoji (4,000 characters, 8,000 units) was refused. Count code points, as isName does.
  if (
    result.prompt !== undefined &&
    (!result.prompt.trim() || Array.from(result.prompt).length > 4_000)
  ) {
    throw new Error("The prompt must contain 1–4,000 characters.");
  }
  if (result.harness !== "openclaw" && result.harness !== "codex") {
    throw new Error("--harness must be openclaw or codex.");
  }
  return { ...result, name: result.name, harness: result.harness };
}

async function exists(path: string) {
  try {
    await privateOwned(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function parseJson(value: string, description: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${description} is not valid JSON.`);
  }
}

async function loadLocalInstallation(harness: Harness, controlUi: boolean) {
  const selected = process.env.OCC_DEVELOPMENT_STATE_DIRECTORY;
  const directory = selected
    ? isAbsolute(selected)
      ? resolve(selected)
      : selected
    : join(await realpath(tmpdir()), "openclaw-development");
  if (!isAbsolute(directory) || (await realpath(directory)) !== directory) {
    throw new Error(
      "OCC_DEVELOPMENT_STATE_DIRECTORY must select the canonical directory printed by Local Setup.",
    );
  }
  await privateOwned(directory, true);
  for (const file of [".openclaw-development", "state.json", "kubeconfig"]) {
    await privateOwned(join(directory, file));
  }
  if (
    (await readFile(join(directory, ".openclaw-development"), "utf8")) !==
    "openclaw-enterprise-development-v3\n"
  ) {
    throw new Error("The selected directory was not created by Kubernetes Local Setup.");
  }
  const state = fields(
    parseJson(
      await readFile(join(directory, "state.json"), "utf8"),
      "The recorded Local Setup state",
    ),
    "version",
  );
  if (
    state.version !== 3 ||
    state.computeDriver !== "kubernetes" ||
    (state.sandboxDriver !== "none" && state.sandboxDriver !== "openshell") ||
    (state.containerEngine !== "docker" && state.containerEngine !== "podman") ||
    (state.deploymentMode !== "" &&
      state.deploymentMode !== undefined &&
      state.deploymentMode !== "k3d") ||
    (state.deploymentMode === "k3d"
      ? state.composeProject !== "" ||
        !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(String(state.platformNamespace ?? "")) ||
        typeof state.apiPort !== "number" ||
        !Number.isInteger(state.apiPort) ||
        state.apiPort < 1 ||
        state.apiPort > 65535
      : !/^[a-z0-9][a-z0-9_-]*$/.test(String(state.composeProject ?? ""))) ||
    !/^occ-dev-[a-z0-9][a-z0-9-]*$/.test(String(state.cluster ?? "")) ||
    typeof state.dockerHost !== "string" ||
    !state.dockerHost.startsWith("unix:///") ||
    typeof state.repository !== "string" ||
    !isAbsolute(state.repository) ||
    (await realpath(state.repository)) !== (await realpath(root)) ||
    typeof state.keyPath !== "string" ||
    !isAbsolute(state.keyPath) ||
    (state.keyOwned && state.keyPath !== join(directory, "initial-admin-service-key.json"))
  ) {
    throw new Error("The recorded Kubernetes Local Setup state does not belong to this checkout.");
  }
  if (state.sandboxDriver === "openshell" && harness !== "codex") {
    throw new Error(
      "The OpenShell first-Agent workflow requires --harness codex so its authenticated app server runs in dedicated mode.",
    );
  }
  let browserOrigin: URL;
  try {
    browserOrigin = new URL(String(state.browserOrigin));
  } catch {
    throw new Error("The recorded Local Setup browser origin is invalid.");
  }
  const cookieDomain = `${state.cluster}.oce.localhost`;
  const expectedBrowserHost = `console.${cookieDomain}`;
  const expectedNativeAdminDomain = `agents.${cookieDomain}`;
  if (
    typeof state.browserPort !== "number" ||
    !Number.isInteger(state.browserPort) ||
    state.browserPort < 1 ||
    state.browserPort > 65535 ||
    Number(browserOrigin.port || 443) !== state.browserPort ||
    browserOrigin.protocol !== "https:" ||
    browserOrigin.hostname !== expectedBrowserHost ||
    browserOrigin.pathname !== "/" ||
    browserOrigin.username ||
    browserOrigin.password ||
    browserOrigin.search ||
    browserOrigin.hash ||
    state.browserOrigin !== browserOrigin.origin ||
    state.nativeAdminDomain !== expectedNativeAdminDomain
  ) {
    throw new Error("The recorded Local Setup native admin endpoint is invalid.");
  }
  const nativeAdmin = {
    browserOrigin: browserOrigin.origin,
    domain: state.nativeAdminDomain,
    bootstrapWorkspace: state.deploymentMode === "k3d",
  };
  if (controlUi && state.sandboxDriver !== "openshell") {
    throw new Error("The first-Agent Control UI requires the OpenShell Sandbox Driver.");
  }
  if (state.deploymentMode !== "k3d") {
    await privateOwned(join(directory, "compose.yaml"));
  }
  await privateOwned(state.keyPath);
  if (
    process.env.OCC_SERVICE_KEY_FILE &&
    (await realpath(process.env.OCC_SERVICE_KEY_FILE)) !== (await realpath(state.keyPath))
  ) {
    throw new Error(
      "OCC_SERVICE_KEY_FILE must match the initial administrator key recorded by Local Setup.",
    );
  }
  const key = fields(
    parseJson(await readFile(state.keyPath, "utf8"), "The recorded Local Setup administrator key"),
    "data",
  );
  const keyData = key.data == null ? {} : fields(key.data, "key");
  if (typeof keyData.key !== "string" || keyData.key.length === 0) {
    throw new Error("The recorded Local Setup administrator key is missing its credential.");
  }
  if (typeof state.installationId !== "string" || state.installationId.length === 0) {
    throw new Error("Local Setup has no confirmed Installation ID. Complete Local Setup first.");
  }

  const containerEngine = state.containerEngine;
  const environment: NodeJS.ProcessEnv = { ...process.env, DOCKER_HOST: state.dockerHost };
  // The recorded endpoint is a local Unix socket, not a TLS daemon connection.
  delete environment.DOCKER_TLS;
  delete environment.DOCKER_TLS_VERIFY;
  delete environment.DOCKER_CERT_PATH;
  delete environment.OPENAI_API_KEY;
  delete environment.OPENAI_API_KEY_FILE;
  delete environment.CODEX_ACCESS_TOKEN;
  delete environment.CODEX_ACCESS_TOKEN_FILE;
  configurePodmanComposeProvider(containerEngine, environment);
  const composeBase = [
    "compose",
    "--project-directory",
    state.repository,
    "--project-name",
    String(state.composeProject),
    "-f",
    join(directory, "compose.yaml"),
  ];
  const compose = (...args: string[]) =>
    run(containerEngine, [...composeBase, ...args], { env: environment });
  const kubectl = (...args: unknown[]) => {
    const last = args.at(-1);
    const options = typeof last === "object" ? last : {};
    const commandArgs = typeof last === "object" ? args.slice(0, -1) : args;
    return run(
      "kubectl",
      [
        "--kubeconfig",
        join(directory, "kubeconfig"),
        "--context",
        `k3d-${state.cluster}`,
        ...commandArgs.map(text),
      ],
      { ...options, env: environment },
    );
  };
  let origin: URL;
  if (state.deploymentMode === "k3d") {
    origin = loopbackOrigin(`http://127.0.0.1:${state.apiPort}`);
  } else {
    const endpoints = (await compose("port", "controller", "3000"))
      .trim()
      .split("\n")
      .filter(Boolean);
    if (endpoints.length !== 1) {
      throw new Error("Local Setup did not publish exactly one loopback controller endpoint.");
    }
    origin = loopbackOrigin(`http://${endpoints[0]}`);
  }
  if (process.env.OCC_URL && loopbackOrigin(process.env.OCC_URL).port !== origin.port) {
    throw new Error("OCC_URL does not match the controller port recorded by Local Setup.");
  }
  const config = fields(
    parseJson(
      await kubectl("config", "view", "--minify", "-o", "json"),
      "The recorded Kubernetes context",
    ),
    "clusters",
  );
  const cluster: unknown = Array.isArray(config.clusters) ? config.clusters[0] : undefined;
  const clusterData = cluster == null ? undefined : fields(cluster, "cluster").cluster;
  const server = clusterData == null ? undefined : fields(clusterData, "server").server;
  if (config["current-context"] !== `k3d-${state.cluster}` || !server) {
    throw new Error("The recorded Kubernetes context does not match Local Setup.");
  }
  loopbackOrigin(String(server), "https:");

  const database = (sql: string, variables: Record<string, string>) => {
    const args = Object.entries(variables).flatMap(([name, value]) => {
      if (!/^[a-z_]+$/.test(name)) {
        throw new Error(invalidDatabaseInput);
      }
      return ["--set", `${name}=${value}`];
    });
    const psql = [
      "psql",
      "-X",
      "-q",
      "-t",
      "-A",
      "--set",
      "ON_ERROR_STOP=1",
      ...args,
      "--username",
      "postgres",
      "--dbname",
      "openclaw_enterprise",
    ];
    if (state.deploymentMode === "k3d") {
      // Local Setup runs PostgreSQL as a StatefulSet; let kubectl resolve its Pod
      // (postgres-0 today) instead of naming a Pod that may be renamed.
      return kubectl(
        "-n",
        String(state.platformNamespace),
        "exec",
        "-i",
        "statefulset/postgres",
        "-c",
        "postgres",
        "--",
        ...psql,
        { input: sql },
      );
    }
    return run(containerEngine, [...composeBase, "exec", "-T", "postgres", ...psql], {
      env: environment,
      input: sql,
    });
  };
  return {
    directory,
    key: { data: { key: keyData.key } },
    installationId: state.installationId,
    origin,
    kubectl,
    checkProvisioning: () =>
      run(join(root, "bin", "occ"), ["dev", "check"], {
        env: { ...environment, OCC_DEVELOPMENT_STATE_DIRECTORY: directory },
      }),
    database,
    sandboxDriver: state.sandboxDriver,
    nativeAdmin,
  };
}

function loopbackOrigin(raw: string, protocol = "http:") {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Local Setup returned an invalid endpoint.");
  }
  if (
    url.protocol !== protocol ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(`Local Setup endpoints must be ${protocol} loopback origins.`);
  }
  return url;
}

function run(
  binary: string,
  args: string[],
  { env, input, timeout = 45_000 }: RunOptions = {},
): Promise<string> {
  return new Promise((resolveResult, reject) => {
    const maxErrorBytes = 8 * 1024;
    const child = spawn(binary, args, { cwd: root, env, stdio: ["pipe", "pipe", "pipe"], timeout });
    const output: Buffer[] = [];
    const errorOutput: Buffer[] = [];
    let length = 0;
    let errorLength = 0;
    let errorTruncated = false;
    let settled = false;
    const fail = (message: string) => {
      if (!settled) {
        settled = true;
        reject(new Error(message));
      }
    };
    child.on("error", () =>
      fail(`${binary} could not run. Check that Local Setup is running and the tool is on PATH.`),
    );
    child.stdout.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 5 * 1024 * 1024) {
        child.kill();
        fail(`${binary} returned too much output.`);
      } else {
        output.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const remaining = maxErrorBytes - errorLength;
      if (remaining > 0) {
        const retained = chunk.subarray(0, remaining);
        errorOutput.push(retained);
        errorLength += retained.length;
      }
      errorTruncated ||= chunk.length > remaining;
    });
    child.stdin.on("error", () => {});
    child.on("close", (code, signal) => {
      if (settled) {
        return;
      }
      if (code !== 0) {
        const detail = Buffer.concat(errorOutput)
          .toString("utf8")
          .replace(/\p{Cc}+/gu, " ")
          .trim();
        const reason = detail
          ? `${detail}${errorTruncated ? " [stderr truncated]" : ""}`
          : "Check that the local stack and selected resources are available.";
        fail(
          `${binary} did not complete successfully${signal ? ` (${signal})` : ` (exit ${code})`}. ${reason}`,
        );
        return;
      }
      settled = true;
      resolveResult(Buffer.concat(output).toString("utf8"));
    });
    child.stdin.end(input);
  });
}

async function modelKey(authMethod: AuthMethod) {
  const variable = authMethod === "codex_pat" ? "CODEX_ACCESS_TOKEN" : "OPENAI_API_KEY";
  const fileVariable = `${variable}_FILE`;
  if (process.env[variable] && process.env[fileVariable]) {
    throw new Error(`Set only one of ${variable} and ${fileVariable}.`);
  }
  let value = process.env[variable];
  if (process.env[fileVariable]) {
    const path = process.env[fileVariable];
    if (!isAbsolute(path)) {
      throw new Error(`${fileVariable} must name an absolute private file.`);
    }
    await privateOwned(path);
    value = (await readFile(path, "utf8")).replace(/\r?\n$/, "");
  }
  if (!value) {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new Error(`Set ${variable} or ${fileVariable} when no terminal is available.`);
    }
    const sink = new Writable({
      write(_chunk: unknown, _encoding, done) {
        done();
      },
    });
    const reader = createInterface({ input: process.stdin, output: sink, terminal: true });
    process.stderr.write("Model credential (hidden): ");
    try {
      value = await new Promise((resolveInput, reject) => {
        let answered = false;
        reader.once("SIGINT", () => {
          reader.close();
        });
        reader.once("close", () => {
          if (!answered) {
            reject(new Error("Model credential input was cancelled."));
          }
        });
        reader.question("", (answer) => {
          answered = true;
          resolveInput(answer);
          reader.close();
        });
      });
    } finally {
      reader.close();
      process.stderr.write("\n");
    }
  }
  if (
    !value ||
    value.length > 65_536 ||
    value.includes("\r") ||
    value.includes("\n") ||
    value.includes("\0")
  ) {
    throw new Error("The model credential must be a nonempty single line.");
  }
  return value;
}

function nativeConfiguration(
  model: unknown,
  harness: Harness,
  nativeAdminOrigin?: unknown,
  bootstrapWorkspace = false,
) {
  const selected = `${harness === "codex" ? "codex" : "openai"}/${model}`;
  const provider =
    harness === "codex"
      ? {
          codex: {
            baseUrl: "http://127.0.0.1:9",
            api: "openai-responses",
            models: [{ id: model, name: model }],
          },
        }
      : {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            api: "openai-responses",
            apiKey: { source: "env", provider: "model", id: "OPENAI_API_KEY" },
            models: [{ id: model, name: model }],
          },
        };
  return {
    kind: "agent",
    values: {
      gateway: {
        mode: "local",
        bind: "lan",
        ...(nativeAdminOrigin === undefined ? {} : { publicOrigin: nativeAdminOrigin }),
        controlUi:
          nativeAdminOrigin === undefined
            ? { enabled: false }
            : { enabled: true, allowedOrigins: [nativeAdminOrigin] },
        auth: {
          ...(nativeAdminOrigin === undefined
            ? {}
            : {
                mode: "trusted-proxy",
                trustedProxy: {
                  userHeader: "x-occ-identity",
                  requiredHeaders: ["x-openclaw-scopes"],
                  allowUsers: ["occ-workspace-files"],
                },
                identityScopes: { "occ-workspace-files": ["operator.admin"] },
              }),
          password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" },
        },
        http: { endpoints: { chatCompletions: { enabled: true } } },
      },
      agents: {
        defaults: {
          model: selected,
          ...(bootstrapWorkspace ? {} : { skipBootstrap: true }),
          models: { [selected]: { agentRuntime: { id: harness } } },
        },
      },
      tools: { deny: ["*"] },
      ...(harness === "openclaw"
        ? { secrets: { providers: { model: { source: "env", allowlist: ["OPENAI_API_KEY"] } } } }
        : {}),
      models: { providers: provider },
      ...(harness === "codex"
        ? {
            plugins: {
              allow: ["codex"],
              entries: {
                codex: {
                  enabled: true,
                  config: {
                    appServer: {
                      mode: "guardian",
                      approvalPolicy: "on-request",
                      sandbox: "read-only",
                      transport: "websocket",
                      url: "${APP_SERVER_URL}",
                      authToken: "${APP_SERVER_TOKEN}",
                    },
                  },
                },
              },
            },
          }
        : {}),
    },
  };
}

function expectedHarnessAuth(record: Fields) {
  return usesModelSource(record.harness, record.sandboxDriver)
    ? { method: "credential_source", sourceId: record.credentialSourceId }
    : {
        method: "api_key",
        source: { kind: "secret", namespaceId: record.namespaceId, id: record.secretId },
      };
}

/** The Agent lists every bound source; harnessAuth names the listed credential source. */
function expectedCredentialSources(record: Fields) {
  return usesModelSource(record.harness, record.sandboxDriver)
    ? [{ sourceId: record.credentialSourceId }]
    : undefined;
}

function assertManagedAgent(agent: Fields, record: Fields) {
  if (
    agent.configurationId !== record.configurationId ||
    !isDeepStrictEqual(agent.harnessAuth, expectedHarnessAuth(record)) ||
    !isDeepStrictEqual(agent.credentialSources, expectedCredentialSources(record)) ||
    agent.executionMode !== (record.harness === "codex" ? "dedicated" : "embedded") ||
    agent.backendId !== null ||
    Object.keys(agent.plugins ?? {}).length
  ) {
    throw new Error(
      "The Agent's Configuration, credentials, Backend, or tools changed outside this helper. Use a different name or manage this Agent through OCC.",
    );
  }
}

function assertManagedConfiguration(
  configuration: Fields,
  record: Fields,
  expected: ReturnType<typeof nativeConfiguration>,
) {
  if (
    configuration.id !== record.configurationId ||
    configuration.namespaceId !== record.namespaceId ||
    configuration.kind !== expected.kind ||
    configuration.generation !== (record.configurationGeneration ?? 1) ||
    !isDeepStrictEqual(configuration.values, expected.values) ||
    Object.keys(configuration.secretBindings ?? {}).length
  ) {
    throw new Error(
      "This Agent's Configuration does not match this version of the helper. Use a new Agent name or manage this Agent through OCC.",
    );
  }
}

function assertManagedRevision(
  revision: Fields,
  record: Fields,
  expected: ReturnType<typeof nativeConfiguration>,
  priorRevisionId?: unknown,
) {
  const frozen = structuredClone(expected);
  if (record.sandboxDriver === "openshell" && record.harness === "codex") {
    Object.assign(frozen.values.agents.defaults, { workspace: "/sandbox/enterprise" });
  }
  const { logging, diagnostics, ...values } = fields(revision.configuration ?? {}, "logging");
  const level = logging == null ? undefined : fields(logging, "level").level;
  const harness = revision.harness == null ? undefined : fields(revision.harness, "id");
  if (
    revision.agentId !== record.agentId ||
    revision.namespaceId !== record.namespaceId ||
    revision.configurationId !== record.configurationId ||
    revision.configurationKind !== expected.kind ||
    revision.configurationGeneration !== record.configurationGeneration ||
    !firstAgentRevisionValuesMatch(values, frozen.values, record, revision.id, priorRevisionId) ||
    !["debug", "info", "warn", "error"].some((value) => value === level) ||
    !isDeepStrictEqual(logging, { level, consoleLevel: level, consoleStyle: "json" }) ||
    !isDeepStrictEqual(diagnostics, { otel: { logs: false } }) ||
    harness?.id !== record.harness ||
    harness?.mode !== (record.harness === "codex" ? "dedicated" : "embedded") ||
    !isDeepStrictEqual(revision.harnessAuth, expectedHarnessAuth(record)) ||
    revision.backendId !== null ||
    Object.keys(revision.secretBindings ?? {}).length ||
    revision.plugins !== undefined
  ) {
    throw new Error(
      "This Agent revision does not match this version of the helper. Use a new Agent name or manage this Agent through OCC.",
    );
  }
  return firstAgentPriorPatPolicy(values, record, revision.id, priorRevisionId);
}

function assertManagedCredentialSource(source: Fields, record: Fields) {
  if (
    source.name !== record.credentialSourceName ||
    source.type !== "static" ||
    fields(source.config ?? {}, "provider_preset").provider_preset !==
      (record.authMethod === "codex_pat" ? "codex-pat" : "openai") ||
    source.state !== "ready"
  ) {
    throw new Error("The recorded CredentialSource does not belong to this local first-agent run.");
  }
}

async function ensureModelCredentialGrant(
  api: FirstAgentApi,
  base: string,
  agent: Fields,
  source: Fields,
  resourceKind: "secret" | "credential_source",
) {
  const permissions = [{ action: "operate", resourceKind }];
  const suffix = createHash("sha256")
    .update(text(agent.id))
    .update("\0")
    .update(text(source.id))
    .digest("hex")
    .slice(0, 16);
  const label = resourceKind === "secret" ? "Secret" : "source";
  const roleName = `Local first Agent ${label} ${suffix}`;
  const roles = await api("GET", `${base}/iam/roles`);
  let role = findFields(roles, "roles", "name", (candidate) => candidate.name === roleName);
  if (role === undefined) {
    role = await objectResponse(api, "permissions", "POST", `${base}/iam/roles`, {
      name: roleName,
      permissions,
    });
  }
  if (!isDeepStrictEqual(role.permissions, permissions)) {
    throw new Error("The first-Agent model credential IAM Role changed outside this helper.");
  }
  const expected = {
    subjectKind: "identity",
    subjectId: agent.servicePrincipalId,
    roleId: role.id,
    resourceKind,
    resourceId: source.id,
  };
  const bindings = await api("GET", `${base}/iam/access-bindings`);
  const exact = findFields(bindings, "bindings", "subjectKind", (binding) =>
    Object.entries(expected).every(([key, value]) => binding[key] === value),
  );
  if (exact === undefined) {
    await api("POST", `${base}/iam/access-bindings`, expected);
  }
}

async function saveOpenShellModelNetwork(
  api: ReturnType<typeof createFirstAgentApi>,
  kubectl: Awaited<ReturnType<typeof loadLocalInstallation>>["kubectl"],
  agentPath: string,
  authMethod: AuthMethod,
) {
  const path = `${agentPath}/sandbox-policy/networking`;
  const view = await objectResponse(api, "policy", "GET", path);
  const policy = fields(view.policy, "version");
  const nodes = fields(
    parseJson(await kubectl("get", "nodes", "-o", "json"), "Local nodes"),
    "items",
  );
  const architectures = new Set(
    (Array.isArray(nodes.items) ? nodes.items : []).map((node) => {
      const info = fields(
        fields(fields(node, "status").status, "nodeInfo").nodeInfo,
        "architecture",
      );
      return info.operatingSystem === "linux" ? info.architecture : undefined;
    }),
  );
  const architecture = architectures.values().next().value;
  if (architectures.size !== 1 || (architecture !== "amd64" && architecture !== "arm64")) {
    throw new Error(
      "The OpenShell First Agent requires a single supported Linux node architecture.",
    );
  }
  const codexPackage = architecture === "amd64" ? "-linux-x64/" : "-linux-arm64/";
  const hosts =
    authMethod === "codex_pat" ? ["auth.openai.com", "chatgpt.com"] : ["api.openai.com"];
  const applies = (grant: Fields, host: string) =>
    grant.host === host &&
    typeof grant.binary === "string" &&
    grant.binary.includes(codexPackage) &&
    grant.binary.endsWith("/bin/codex") &&
    Array.isArray(grant.ports) &&
    grant.ports.some((port) => {
      const range = fields(port, "from");
      return (
        typeof range.from === "number" &&
        range.from <= 443 &&
        typeof range.to === "number" &&
        range.to >= 443
      );
    });
  if (!Array.isArray(policy.additions) || !Array.isArray(view.ceiling)) {
    throw new Error("Could not read the Agent's approved OpenShell network policy.");
  }
  const additions = [...policy.additions];
  for (const host of hosts) {
    if (additions.some((grant) => applies(fields(grant, "binary"), host))) {
      continue;
    }
    const approved = view.ceiling
      .map((grant) => fields(grant, "binary"))
      .filter((grant) => applies(grant, host) && grant.requestPolicy === undefined);
    if (approved.length !== 1) {
      throw new Error(
        `The Local Setup ceiling must approve one Codex executable for ${host}:443. Check the OpenShell network settings.`,
      );
    }
    additions.push({
      id: text(approved[0]!.id),
      binary: text(approved[0]!.binary),
      host,
      ports: [{ from: 443, to: 443 }],
    });
  }
  if (additions.length === policy.additions.length) {
    return;
  }
  if (view.editingEnabled !== true) {
    await api("PATCH", `${path}/editing`, { enabled: true });
  }
  await api("PUT", path, { expectedVersion: policy.version, additions });
}

async function withRecord<T>(
  directory: string,
  name: string,
  action: (record: unknown, save: (value: unknown) => Promise<void>) => Promise<T>,
) {
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 32);
  const path = join(directory, `first-agent-${digest}.json`);
  const lockPath = `${path}.lock`;
  const handle = await open(lockPath, "wx", 0o600).catch((error: unknown) => {
    if (errorCode(error) === "EEXIST") {
      throw new Error(
        `A first-agent lock exists at ${lockPath}. Wait for any command using this Agent name to finish and retry. If the lock persists, inspect it before removal.`,
        { cause: error },
      );
    }
    throw error;
  });
  try {
    await handle.chmod(0o600);
    await handle.writeFile(String(process.pid));
    const save = async (value: unknown) => {
      const temporary = `${path}.${randomUUID()}`;
      try {
        const file = await open(temporary, "wx", 0o600);
        try {
          // Creation mode is filtered by umask; subsequent commands need to read the record.
          await file.chmod(0o600);
          await file.writeFile(`${JSON.stringify(value)}\n`);
        } finally {
          await file.close();
        }
        await rename(temporary, path);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    };
    const record = (await exists(path))
      ? parseJson(await readFile(path, "utf8"), "The local first-agent record")
      : undefined;
    return await action(record, save);
  } finally {
    await handle.close().catch(() => {
      process.stderr.write(`first-agent: Could not close the owned lock at ${lockPath}.\n`);
      process.exitCode = 1;
    });
    await unlink(lockPath).catch(() => {
      process.stderr.write(
        `first-agent: Could not release the owned lock at ${lockPath}. Inspect it before retrying.\n`,
      );
      process.exitCode = 1;
    });
  }
}

async function waitFor<T>(description: string, operation: () => Promise<T>, timeout = 8 * 60_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await operation();
    if (result) {
      return result;
    }
    await delay(2_000);
  }
  throw new Error(
    `Timed out waiting for ${description}. Check the Kubernetes worker, then rerun the command with the same Agent name.`,
  );
}

function progress(message: string) {
  process.stderr.write(`${message}\n`);
}

function pendingDeploymentReason(progress: unknown): string | undefined {
  if (typeof progress !== "object" || progress === null || !("lastAttempt" in progress)) {
    return;
  }
  switch (errorCode(progress.lastAttempt)) {
    case "REVISION_INCOMPLETE":
      return "was waiting for the Agent runtime to become ready";
    case "WORKSPACE_NODE_PENDING":
      return "was waiting for the workspace node to connect to the gateway";
    case "WORKSPACE_NODE_BINDING_PENDING":
      return "was waiting for the gateway to apply the workspace node binding";
    case "REVISION_IMAGE_PULL_FAILED":
      return "could not pull a container image for this Agent. Ask an Installation administrator to check the image reference and the cluster's registry access";
    case "REVISION_UNSCHEDULABLE":
      return "found that the cluster could not schedule this Agent's Pods";
    case "NAMESPACE_POD_QUOTA_EXCEEDED":
      return "found that the Namespace's Pod quota was full. Stop an unused Agent you own in this Namespace or ask an Installation administrator to raise the quota";
    case "PREDECESSOR_STOP_YIELDED":
      return "was waiting for the previous gateway to stop";
  }
}

async function main(options: Options) {
  let local: Awaited<ReturnType<typeof loadLocalInstallation>>;
  try {
    local = await loadLocalInstallation(options.harness, options.controlUi);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new Error(
        "Local Kubernetes state or its recorded key was not found. Run Local Setup first, using the same checkout and OCC_DEVELOPMENT_STATE_DIRECTORY.",
        { cause: error },
      );
    }
    throw error;
  }
  let provisioningChecked = false;
  async function checkProvisioning() {
    if (local.sandboxDriver !== "openshell" || provisioningChecked) {
      return;
    }
    progress("Checking the managed Agent Sandbox controller before deploying...");
    await local.checkProvisioning();
    provisioningChecked = true;
  }
  const api = createFirstAgentApi(local);
  const installation = await objectResponse(api, "id", "GET", "/installation");
  if (installation.id !== local.installationId) {
    throw new Error("The controller Installation does not match Local Setup's administrator key.");
  }
  const namespaces = await api("GET", "/namespaces");
  const namespace = findFields(namespaces, "namespaces", "name", ({ name }) => name === "default");
  if (!namespace) {
    throw new Error(
      "No Namespace named default exists. Local Setup creates it, and a deleted Namespace name cannot be reused; start a new Local Setup to use this command.",
    );
  }
  const selectedNamespaceId = namespace.id;
  const base = `/namespaces/${selectedNamespaceId}`;
  await waitFor("the default Namespace to be ready", async () => {
    const selected = await objectResponse(api, "status", "GET", base);
    if (["failed", "deleting"].some((value) => value === selected.status)) {
      throw new Error(
        `The default Namespace is ${selected.status}. Inspect the local Kubernetes worker before retrying.`,
      );
    }
    return selected.status === "ready";
  });

  await withRecord(local.directory, options.name, async (existing, save) => {
    const configuredModel = process.env.OPENCLAW_FIRST_AGENT_MODEL;
    const usesSource = usesModelSource(options.harness, local.sandboxDriver);
    // Validate every saved record before the model check reads it.
    const reused =
      existing === undefined
        ? undefined
        : reuseFirstAgentRecord(existing, {
            name: options.name,
            namespaceId: namespace.id,
            harness: options.harness,
            sandboxDriver: local.sandboxDriver,
            controlUi: options.controlUi,
          });
    const model: unknown = selectFirstAgentModel(configuredModel, existing);
    const record: Fields =
      reused === undefined
        ? {
            version: 3,
            authMethod:
              process.env.CODEX_ACCESS_TOKEN || process.env.CODEX_ACCESS_TOKEN_FILE
                ? "codex_pat"
                : "api_key",
            name: options.name,
            namespaceId: namespace.id,
            model,
            harness: options.harness,
            sandboxDriver: local.sandboxDriver,
            controlUi: options.controlUi,
            ...(usesSource
              ? { credentialSourceName: `first-agent-openai-${randomUUID()}` }
              : { secretName: `first-agent-${randomUUID()}` }),
          }
        : fields(reused, "authMethod");
    const authMethod = record.authMethod;
    if (
      (authMethod !== "api_key" && authMethod !== "codex_pat") ||
      (authMethod === "codex_pat" &&
        (options.harness !== "codex" || local.sandboxDriver !== "openshell"))
    ) {
      throw new Error(
        "Personal access tokens in this helper require OpenShell with dedicated Codex.",
      );
    }
    if (
      (process.env.CODEX_ACCESS_TOKEN || process.env.CODEX_ACCESS_TOKEN_FILE) &&
      (process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY_FILE)
    ) {
      throw new Error("Select only one model authentication method.");
    }
    const savedId = usesSource ? record.credentialSourceId : record.secretId;
    if (savedId !== undefined && !isModelCredentialId(savedId, usesSource)) {
      const kind = usesSource ? "Credential Source" : "Secret";
      const command = usesSource ? "credential-source" : "secret";
      throw new Error(
        `The local first-Agent record has an invalid saved ${kind} reference. Keep the record. Ask the Local Setup operator to find the default Namespace ID with occ namespace list, then check the recorded ${kind} name with occ --namespace <namespace-id> ${command} list. A new Agent name starts a separate run.`,
      );
    }
    const replacementPending = record.version === FIRST_AGENT_REPLACING_KEY_VERSION;
    let replacementKey: string | undefined;
    if (replacementPending) {
      const savedName = usesSource ? record.credentialSourceName : record.secretName;
      if (
        savedId === undefined ||
        record.pendingKeyReplacement !== savedId ||
        !isName(savedName) ||
        (record.revisionId !== undefined &&
          (record.agentId === undefined || !isAgentRevisionId(record.revisionId)))
      ) {
        throw new Error(
          "The saved key replacement is invalid. Keep the First Agent record for recovery.",
        );
      }
      if (!options.replaceKey) {
        throw new Error(`The previous model key replacement is unconfirmed. ${replaceKeyAgain}`);
      }
      replacementKey = await modelKey(authMethod);
    }
    // A repeat turn on an existing revision does not need the provisioning controller.
    if (!record.agentId || options.replaceKey) {
      await checkProvisioning();
    }
    if (existing === undefined) {
      await save(record);
    }
    const agents = await api("GET", `${base}/agents`);
    let agent = findFields(agents, "agents", "name", ({ name }) => name === options.name);
    if (
      agent &&
      agent.id !== record.agentId &&
      (replacementPending ||
        record.agentId !== undefined ||
        !record.configurationId ||
        agent.configurationId !== record.configurationId)
    ) {
      throw new Error(
        replacementPending
          ? "An Agent with this name already exists outside this helper. This retry made no changes. Keep the record and ask the Local Setup operator to reconcile the pending credential update and the other Agent."
          : "An Agent with this name already exists outside this helper. Choose another name; the existing Agent was not changed.",
      );
    }
    if (record.agentId !== undefined && !agent) {
      throw new Error(
        replacementPending
          ? "The recorded Agent is missing. This retry made no changes. Keep the record and ask the Local Setup operator to reconcile the pending credential update."
          : "This Agent was removed after the helper created it. Choose a new name; its recorded resources were not changed.",
      );
    }

    const baseConfiguration = nativeConfiguration(model, options.harness);
    async function ensureManagedConfiguration(selectedAgent: Fields) {
      if (record.controlUi && record.controlUiOrigin === undefined) {
        const target = new URL(local.nativeAdmin.browserOrigin);
        target.hostname = deriveNativeAdminHost(
          String(installation.id),
          { id: String(selectedAgent.id), namespaceId: String(selectedAgent.namespaceId) },
          String(local.nativeAdmin.domain),
        );
        record.controlUiOrigin = target.origin;
        await save(record);
      }
      const expected = nativeConfiguration(
        model,
        options.harness,
        record.controlUiOrigin,
        Boolean(record.controlUi && local.nativeAdmin.bootstrapWorkspace),
      );
      let stored = await objectResponse(
        api,
        record.controlUi ? "generation" : "id",
        "GET",
        `${base}/configurations/${record.configurationId}`,
      );
      if (record.controlUi) {
        if (stored.generation === 1) {
          record.configurationGeneration = 1;
          assertManagedConfiguration(stored, record, baseConfiguration);
          progress("Enabling durable native Control UI access...");
          stored = await objectResponse(
            api,
            "generation",
            "PATCH",
            `${base}/configurations/${record.configurationId}`,
            {
              expectedGeneration: stored.generation,
              values: expected.values,
            },
          );
        }
        if (stored.generation !== 2) {
          throw new Error(
            "This Agent's Configuration generation changed outside this helper. Use a new Agent name or manage this Agent through OCC.",
          );
        }
        record.configurationGeneration = 2;
      } else {
        record.configurationGeneration = 1;
      }
      assertManagedConfiguration(stored, record, expected);
      await save(record);
      return expected;
    }

    let beforeReplacement: string | undefined;
    // Saved revisions frozen with the former PAT policy: reported if this run verifies one.
    const priorPatRevisions = new Set<unknown>();
    async function prepareManagedAgent(selectedAgent: Fields) {
      assertManagedAgent(selectedAgent, record);
      if (
        options.replaceKey &&
        (typeof selectedAgent.id !== "string" ||
          !agentIdPattern.test(selectedAgent.id) ||
          selectedAgent.name !== options.name ||
          selectedAgent.namespaceId !== selectedNamespaceId)
      ) {
        throw new Error("The controller did not confirm the Agent for the model key replacement.");
      }
      if (record.agentId !== selectedAgent.id) {
        record.agentId = selectedAgent.id;
        await save(record);
      }
      const agentPath = `${base}/agents/${selectedAgent.id}`;
      if (options.replaceKey) {
        beforeReplacement = await newestRevisionId(api, agentPath);
      }
      const expectedConfiguration = await ensureManagedConfiguration(selectedAgent);
      for (const revisionId of new Set(
        [selectedAgent.activeRevisionId, record.revisionId, beforeReplacement].filter(Boolean),
      )) {
        const storedRevision = await readExactRevision(api, agentPath, revisionId);
        if (assertManagedRevision(storedRevision, record, expectedConfiguration, revisionId)) {
          priorPatRevisions.add(revisionId);
        }
      }
      return expectedConfiguration;
    }
    let expectedConfiguration = agent ? await prepareManagedAgent(agent) : undefined;

    const resourceKind = usesSource ? "credential_source" : "secret";
    let enrolled = false;
    let modelCredential: Fields;
    let enteredCredential: string | undefined;
    if (resourceKind === "credential_source") {
      const sources = await api("GET", `${base}/credential-sources`);
      const source = record.credentialSourceId
        ? findFields(sources, "sources", "id", ({ id }) => id === record.credentialSourceId)
        : findFields(
            sources,
            "sources",
            "name",
            ({ name }) => name === record.credentialSourceName,
          );
      if (source === undefined && record.credentialSourceId) {
        throw new Error(
          "The model Source was removed. Run first-Agent with a new Agent name and enroll the credential through TokenService.",
        );
      }
      if (source === undefined) {
        progress("Enrolling the model credential in TokenService...");
        enteredCredential = await modelKey(authMethod);
        modelCredential = await objectResponse(api, "name", "POST", `${base}/credential-sources`, {
          name: record.credentialSourceName,
          type: "static",
          config: { provider_preset: authMethod === "codex_pat" ? "codex-pat" : "openai" },
          secret: enteredCredential,
        });
        enrolled = true;
      } else {
        modelCredential = source;
      }
      assertManagedCredentialSource(modelCredential, record);
      record.credentialSourceId = modelCredential.id;
      await save(record);
    } else {
      if (!record.secretId) {
        record.secretId = await findFirstAgentSecret(
          local.database,
          databaseInput(namespace.id),
          databaseInput(record.secretName),
        );
        if (!record.secretId) {
          progress("Saving the model credential in the local platform Secret...");
          enteredCredential = await modelKey(authMethod);
          const secret = await objectResponse(api, "id", "POST", `${base}/secrets`, {
            name: record.secretName,
            value: enteredCredential,
          });
          record.secretId = secret.id;
          enrolled = true;
        }
        await save(record);
      }
      modelCredential = await objectResponse(
        api,
        "name",
        "GET",
        `${base}/secrets/${record.secretId}`,
      );
      if (modelCredential.id !== record.secretId || modelCredential.name !== record.secretName) {
        throw new Error("The recorded Secret does not belong to this local first-agent run.");
      }
    }

    const value =
      options.replaceKey && !enrolled
        ? (replacementKey ?? (await modelKey(authMethod)))
        : undefined;
    const credentialId = modelCredential.id;
    if (value !== undefined && !isModelCredentialId(credentialId, usesSource)) {
      throw new Error(
        "The model credential has an invalid saved reference. Keep the First Agent record for recovery.",
      );
    }

    // Finish the stopped Agent create and save its ID before a replacement can take effect.
    if (!record.configurationId) {
      const configuration = await objectResponse(
        api,
        "id",
        "POST",
        `${base}/configurations`,
        baseConfiguration,
      );
      record.configurationId = configuration.id;
      assertManagedConfiguration(configuration, record, baseConfiguration);
      record.configurationGeneration = configuration.generation;
      await save(record);
    }
    if (!agent) {
      progress(`Creating Agent ${options.name}...`);
      try {
        agent = await objectResponse(api, "configurationId", "POST", `${base}/agents`, {
          name: options.name,
          configurationId: record.configurationId,
          executionMode: record.harness === "codex" ? "dedicated" : "embedded",
          harnessAuth: expectedHarnessAuth(record),
          ...(expectedCredentialSources(record) === undefined
            ? {}
            : { credentialSources: expectedCredentialSources(record) }),
        });
      } catch (error) {
        if (!replacementPending && error instanceof FirstAgentHttpError && error.status === 409) {
          // A known conflict cannot be recovered as a lost successful create, even if the
          // other Agent uses the same Configuration and credential.
          record.version = FIRST_AGENT_CREATE_CONFLICT_VERSION;
          record.agentCreateConflict = true;
          await save(record);
        }
        throw error;
      }
    }
    expectedConfiguration ??= await prepareManagedAgent(agent);
    const agentPath = `${base}/agents/${agent.id}`;

    if (value !== undefined) {
      // Older helpers must refuse this record while the PATCH may have taken effect.
      record.version = FIRST_AGENT_REPLACING_KEY_VERSION;
      record.pendingKeyReplacement = credentialId;
      await save(record);
      progress("Replacing the saved model credential...");
      let previousRevisionId: string | undefined;
      try {
        const replacement = await objectResponse(
          api,
          "name",
          "PATCH",
          `${base}/${usesSource ? "credential-sources" : "secrets"}/${credentialId}`,
          usesSource ? { secret: value } : { value },
        );
        if (replacement.id !== credentialId || replacement.name !== modelCredential.name) {
          throw new Error("The controller did not confirm the same model credential.");
        }
        if (usesSource) {
          assertManagedCredentialSource(replacement, record);
        }
        enteredCredential = value;
        // A deployment admitted while PATCH was in flight might still use the old value.
        previousRevisionId = await newestRevisionId(api, agentPath);
        if (previousRevisionId === undefined && beforeReplacement !== undefined) {
          throw new Error("The controller returned no Agent revisions after PATCH.");
        }
      } catch (cause) {
        const reason = cause instanceof Error ? `${cause.message}\n` : "";
        throw new Error(
          `${reason}Could not confirm the model key replacement. ${replaceKeyAgain}`,
          {
            cause,
          },
        );
      }
      record.previousRevisionId = previousRevisionId;
      delete record.revisionId;
      record.version = 3;
      delete record.pendingKeyReplacement;
      await save(record);
    }

    progress("Authorizing the Agent to use its exact model credential...");
    await ensureModelCredentialGrant(api, base, agent, modelCredential, resourceKind);
    const credentials = await objectResponse(
      api,
      "transportConfigured",
      "GET",
      `${agentPath}/runtime-credentials`,
    );
    if (!credentials.transportConfigured) {
      await checkProvisioning();
      await api("POST", `${agentPath}/runtime-credentials`, {});
    }

    if (!record.revisionId) {
      const newest = await newestRevisionId(api, agentPath);
      if (record.previousRevisionId === null) {
        // A saved v3 null means an acknowledged replacement still needs its revision check.
        record.previousRevisionId = newest;
        await save(record);
      }
      const latest = newest ? await readExactRevision(api, agentPath, newest) : undefined;
      if (latest) {
        assertManagedRevision(latest, record, expectedConfiguration, record.previousRevisionId);
      }
      if (latest && latest.id !== record.previousRevisionId) {
        record.revisionId = latest.id;
      } else {
        const beforeDeploy = await objectResponse(
          api,
          "id",
          "GET",
          `${base}/configurations/${record.configurationId}`,
        );
        assertManagedConfiguration(beforeDeploy, record, expectedConfiguration);
        await checkProvisioning();
        if (local.sandboxDriver === "openshell") {
          await saveOpenShellModelNetwork(api, local.kubectl, agentPath, authMethod);
        }
        progress("Deploying the Agent to local Kubernetes...");
        const revision = await objectResponse(api, "configuration", "POST", `${agentPath}/deploy`);
        if (!isAgentRevisionId(revision.id)) {
          throw new Error("The controller returned an invalid deployed Agent revision ID.");
        }
        assertManagedRevision(revision, record, expectedConfiguration);
        record.revisionId = revision.id;
      }
      await save(record);
    }
    // A later deploy, such as the `occ agent deploy` that Stop's notice suggests, supersedes
    // the recorded revision, which then never becomes active again (finding 3131). Follow the
    // newest revision when it passes the same drift check.
    const managedConfiguration = expectedConfiguration;
    async function followNewestRevision() {
      const newest = await newestRevisionId(api, agentPath);
      if (newest === undefined || newest === record.revisionId) {
        return false;
      }
      const revision = await readExactRevision(api, agentPath, newest);
      if (assertManagedRevision(revision, record, managedConfiguration, revision.id)) {
        priorPatRevisions.add(revision.id);
      }
      progress(
        `Revision ${record.revisionId} was superseded; following revision ${revision.id}...`,
      );
      record.revisionId = revision.id;
      await save(record);
      return true;
    }
    await followNewestRevision();
    progress("Waiting for the selected revision and Kubernetes gateway...");
    let lastWaitReason: string | undefined;
    await waitFor("the Agent revision to become active", async () => {
      const [observedValue, deploymentValue] = await Promise.all([
        api("GET", agentPath),
        api("GET", `${agentPath}/deployments/${record.revisionId}`),
      ]);
      const observed = fields(observedValue, "desiredRuntimeState");
      if (observed.desiredRuntimeState === "stopped") {
        throw new Error(
          `Agent ${options.name} is stopped. Run "occ --namespace ${namespace.id} agent deploy ${agent.id}" to start it, then rerun this command with the same Agent name.`,
        );
      }
      const deployment = fields(deploymentValue, "status");
      if (
        deployment.status === "failed" &&
        (deployment.error == null ? undefined : fields(deployment.error, "code").code) ===
          "REVISION_SUPERSEDED" &&
        (await followNewestRevision())
      ) {
        lastWaitReason = undefined;
        return false;
      }
      if (deployment.status === "failed") {
        const failureCode =
          deployment.error == null ? undefined : fields(deployment.error, "code").code;
        const code = /^[A-Z0-9_]+$/.test(String(failureCode ?? "")) ? ` (${failureCode})` : "";
        let advice = "Inspect the deployment in the Console and the controller worker logs.";
        if (failureCode === "RUNTIME_AUTHENTICATION_FAILED") {
          advice = `Check the model key and access to ${model}; use --replace-key to store a new key and deploy again.`;
        } else if (failureCode === "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE") {
          advice =
            "The Codex runtime's managed permission policy is incompatible with this deployment. Review the configured sandbox, permission profile, and approval reviewer with your policy administrator before deploying again.";
        }
        throw new Error(`The Agent deployment failed${code}. ${advice}`);
      }
      if (deployment.status === "queued" || deployment.status === "running") {
        const reason = pendingDeploymentReason(deployment.progress);
        if (reason !== undefined && reason !== lastWaitReason) {
          progress(`The last deployment attempt ${reason}.`);
          lastWaitReason = reason;
        }
      }
      return observed.activeRevisionId === record.revisionId && deployment.status === "succeeded";
    });
    progress(
      `Locating the Kubernetes gateway and waiting for a real response from ${record.harness === "codex" ? "codex" : "openai"}/${model}...`,
    );
    const namespaceId = modelTarget(namespace.id);
    const agentId = modelTarget(agent.id);
    const revisionId = modelTarget(record.revisionId);
    const proof = await verifyFirstAgentModel(local.kubectl, {
      namespaceId,
      agentId,
      revisionId,
      onGatewaySelected: (gateway) => {
        failureState.diagnostics = () =>
          collectFirstAgentDiagnostics(api, {
            namespaceId,
            agentId,
            revisionId,
            gateway,
          });
      },
      prompt: options.prompt,
      apiKey: enteredCredential,
      // Only embedded OpenClaw calls the model from the Gateway. Dedicated Codex keeps the
      // model credential in its Codex Pod or OpenShell Sandbox, never in the Gateway.
      expectProviderKey: record.harness === "openclaw",
    });
    delete failureState.diagnostics;
    const consoleUrl = new URL(`/console/agents/${agent.id}`, local.nativeAdmin.browserOrigin);
    consoleUrl.searchParams.set("namespace", String(namespace.id));
    // Before the result, so the response on stdout cannot bury it.
    if (priorPatRevisions.has(record.revisionId)) {
      progress(firstAgentPriorPatPolicyWarning(record.revisionId));
    }
    process.stdout.write(
      `Agent: ${options.name}\nAgent ID: ${agent.id}\nRevision: ${record.revisionId}\nHarness: ${record.harness}\nModel: ${record.harness === "codex" ? "codex" : "openai"}/${model}\nModel response verified: ${proof.nonce}\nConsole: ${consoleUrl}\n`,
    );
    if (record.controlUiOrigin !== undefined) {
      process.stdout.write(`Control UI: ${record.controlUiOrigin}/\n`);
    }
    if (proof.response !== undefined) {
      process.stdout.write(`\nAgent response:\n${proof.response}\n`);
    }
  });
}

try {
  const options = parseArguments(process.argv.slice(2));
  if (options === undefined) {
    process.stdout.write(usage());
  } else {
    await main(options);
  }
} catch (error) {
  process.stderr.write(`first-agent: ${fields(error, "message").message}\n`);
  process.exitCode = 1;
  const diagnostics = failureState.diagnostics;
  if (error instanceof FirstAgentModelError && diagnostics) {
    process.stderr.write(`${await diagnostics()}\n`);
  }
}
