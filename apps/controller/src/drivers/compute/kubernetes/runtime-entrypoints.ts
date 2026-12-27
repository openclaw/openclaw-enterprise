import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  reservedGatewayPluginIds,
  gatewayExtensionConflict,
  EXTENSION_ROOT,
  SYSTEM_PROMPT_ID,
  SYSTEM_PROMPT_PATH,
} from "./gateway-extension-policy.ts";
import { MANAGED_PLUGIN_CREDENTIAL_HELPER } from "../../sandbox/openshell/plugin-runtime.ts";
import { CODEX_PLUGIN_STDIO_HELPER } from "./codex-plugin-stdio.ts";
import { CODEX_IMPORTED_PLUGINS_RUNTIME } from "./codex-imported-plugins-runtime.ts";
import { PLUGIN_RUNTIME_TRANSLATOR_SOURCE } from "../../plugin/runtime-translator.ts";
import { isManagedMcpToolName } from "../../plugin/mcp-tool-name.ts";
import { openClawMcpToolNames } from "../openclaw-mcp-tools.ts";
import { GATEWAY_TOOL_POLICY_RUNTIME } from "../gateway-tool-policy.ts";
import {
  EXITED_OPENCLAW_STATE_RELEASE,
  OPENCLAW_STATE_LOCK_INSPECTION,
  unverifiableStateLockLine,
} from "../embedded-gateway-owner.ts";
import { OPENCLAW_CONFIG_ISSUE_HELPER } from "../openclaw-config-issues.ts";
import {
  compactNodeChildArguments,
  nodeProgramArguments,
  withoutLineComments,
} from "../node-program.ts";
import { HARNESS_EGRESS_ENROLLMENT_HELPER } from "../harness-egress-enrollment.ts";
import {
  DELIBERATE_RESTART_EXIT_STATUS,
  DELIBERATE_RESTART_MESSAGE,
  OPENCLAW_WORKSPACE_SEED_ARGUMENTS,
  UNEXPLAINED_EXITS_MESSAGE,
  gatewayManagedModeEnvironment,
  gatewayNodeOptionsEnvironment,
  openClawStateMigrationHelper,
  startupPhaseHelper,
} from "../runtime-startup.ts";

type RuntimeVocabulary = Pick<
  typeof import("@openclaw-enterprise/contracts"),
  "RUNTIME_DIAGNOSTIC_CHECKS" | "RUNTIME_DIAGNOSTIC_CODES" | "RUNTIME_FAILURE_CHECKS"
>;

function isStringArray(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || typeof value[index] !== "string") {
      return false;
    }
  }
  return true;
}

function isRuntimeVocabulary(value: unknown): value is RuntimeVocabulary {
  return (
    typeof value === "object" &&
    value !== null &&
    "RUNTIME_DIAGNOSTIC_CHECKS" in value &&
    isStringArray(value.RUNTIME_DIAGNOSTIC_CHECKS) &&
    "RUNTIME_DIAGNOSTIC_CODES" in value &&
    isStringArray(value.RUNTIME_DIAGNOSTIC_CODES) &&
    "RUNTIME_FAILURE_CHECKS" in value &&
    isStringArray(value.RUNTIME_FAILURE_CHECKS)
  );
}

// The in-image supervisor and checkout-only CI load the renderer without workspace
// dependencies. Compiled callers load the compiler's separate contracts output.
const require = createRequire(import.meta.url);
const vocabulary: unknown = new URL(import.meta.url).pathname.endsWith(".ts")
  ? require("../../../../../../packages/contracts/src/runtime-failure.ts")
  : require("../../../../../../packages/contracts/dist/runtime-failure.js");
if (!isRuntimeVocabulary(vocabulary)) {
  throw new Error("Invalid runtime failure vocabulary.");
}
const { RUNTIME_DIAGNOSTIC_CHECKS, RUNTIME_DIAGNOSTIC_CODES, RUNTIME_FAILURE_CHECKS } = vocabulary;

// Match the pinned OpenClaw service stop budget: 315s drain, 10s cleanup,
// and 5s supervisor margin. Idle Gateways exit as soon as their work settles.
export const GATEWAY_STOP_TIMEOUT_MS = 330_000;

// Every runtime wrapper runs under tini. As PID 1, Node ignores SIGTERM until
// a wrapper installs its handler, and cannot run one inside a blocking model
// probe, so a Pod stop waited for SIGKILL. Under tini the wrapper exits on
// SIGTERM in every phase, and container exit ends its children. -e 143 reports
// that termination as exit 0, as a running wrapper does. -s keeps reaping
// orphans when a Sandbox provider runs this below PID 1.
export const RUNTIME_WRAPPER_COMMAND: readonly string[] = Object.freeze([
  "/usr/bin/tini",
  "-s",
  "-e",
  "143",
  "--",
  "node",
  "-e",
]);

// Setup initContainers (workspace, private state, repository material) also run
// Node, which as PID 1 ignored SIGTERM, so a Pod deleted mid-setup waited for
// SIGKILL. Under tini Node takes the default SIGTERM action; a stopped setup
// keeps its failing exit status.
export const SETUP_WRAPPER_COMMAND: readonly string[] = Object.freeze([
  "/usr/bin/tini",
  "-s",
  "--",
  "node",
  "-e",
]);
export const MANAGED_CONFIGURATION_DIRECTORY = "/etc/openclaw-managed";
// Under the Harness HOME; Compute renders the same path into the Gateway's relay config.
export const NATIVE_HOOK_CREDENTIAL_DIRECTORY = ".oce-native-hooks";

export const PLUGIN_APP_SERVER_TOKEN_HMAC_DOMAIN = "openclaw-plugin-runtime/app-server-token/v1";
export const RUNTIME_READINESS_PATH = "/readyz";

const PLUGIN_APP_SERVER_TOKEN_DERIVATION_HELPER = String.raw`
function derivePluginAppServerTokenFromBase(baseToken, revisionId, startupId) {
  if (
    typeof baseToken !== "string" ||
    baseToken.length === 0 ||
    typeof revisionId !== "string" ||
    revisionId.length === 0 ||
    typeof startupId !== "string" ||
    startupId.length === 0
  ) {
    throw new Error("Codex app-server token derivation inputs are invalid.");
  }
  return createHmac("sha256", baseToken)
    .update(${JSON.stringify(PLUGIN_APP_SERVER_TOKEN_HMAC_DOMAIN)})
    .update("\0")
    .update(revisionId)
    .update("\0")
    .update(startupId)
    .digest("hex");
}
`;

// A readiness check can spawn "openclaw node identity" or open a Codex app-server
// WebSocket, so concurrent requests share the running check instead of each starting
// another (finding 1789). No answer is cached: a request after it settles checks again.
// Each check bounds itself (2 s), and the shared check has an outer deadline too: a
// check that never settles answers "not ready" after 5 s and frees the slot, so it
// cannot stall every later probe (finding 2941).
const RUNTIME_READINESS_RESPONSE_HELPER = String.raw`
const RUNTIME_READINESS_DEADLINE_MS = 5000;
let runtimeReadinessCheck;
function sharedRuntimeReadiness(readiness) {
  if (runtimeReadinessCheck !== undefined) return runtimeReadinessCheck;
  let deadline;
  runtimeReadinessCheck = Promise.race([
    (async () => {
      try {
        return await readiness() === true;
      } catch {
        return false;
      }
    })(),
    new Promise((resolve) => {
      deadline = setTimeout(() => resolve(false), RUNTIME_READINESS_DEADLINE_MS);
      deadline.unref?.();
    }),
  ]).finally(() => {
    clearTimeout(deadline);
    runtimeReadinessCheck = undefined;
  });
  return runtimeReadinessCheck;
}
async function answerRuntimeReadiness(response, readiness) {
  const ready = await sharedRuntimeReadiness(readiness);
  if (response.destroyed) return;
  response.writeHead(ready ? 200 : 503, { "cache-control": "no-store" });
  response.end();
}
// A request target that is not a URL path, such as "//", gets 400: an uncaught
// parse error would end the wrapper, and the restart would probe the model again.
function runtimeRequestPathname(request, response) {
  try {
    return new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  } catch {
    response.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ error: "bad_request" }));
    return undefined;
  }
}
`;

// A supervisor's readiness server on the Compute status port. It also serves a
// startup failure the supervisor holds (heldRuntimeStatus, set by
// SUPERVISOR_HELD_FAILURE_HELPER) on the status path, in the Codex status shape.
const RUNTIME_READINESS_SERVER_HELPER = String.raw`
${RUNTIME_READINESS_RESPONSE_HELPER}
let heldRuntimeStatus;
let runtimeReadinessServing = false;
function startRuntimeReadinessServer(readiness) {
  const port = Number(process.env.OPENCLAW_RUNTIME_STATUS_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("Runtime status port is invalid.");
  }
  runtimeReadinessServing = true;
  const server = readinessCreateServer((request, response) => {
    const pathname = runtimeRequestPathname(request, response);
    if (pathname === undefined) return;
    if (request.method === "GET" && pathname === RUNTIME_STATUS_PATH && heldRuntimeStatus !== undefined) {
      response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(heldRuntimeStatus);
      return;
    }
    if (request.method !== "GET" || pathname !== ${JSON.stringify(RUNTIME_READINESS_PATH)}) {
      response.writeHead(404, { "cache-control": "no-store" });
      response.end();
      return;
    }
    void answerRuntimeReadiness(response, readiness);
  });
  // A bind failure leaves the runtime unready instead of ending it: a restart
  // would run Doctor again before failing the same way.
  server.on("error", (error) => {
    console.error("Runtime readiness server failed: " + (error?.code ?? "unknown"));
  });
  server.listen(port, "0.0.0.0");
}
`;

// The status path Compute reads a held startup failure from, and the closed
// vocabulary of checks and codes a runtime may report, injected from the contract
// OCC records them by (finding 1674). Shared by the Codex Harness and the
// dedicated OpenClaw worker programs.
const RUNTIME_STATUS_CONSTANTS_HELPER = String.raw`
const RUNTIME_STATUS_PATH = "/openclaw/runtime/status";
const RUNTIME_DIAGNOSTIC_CODES = new Set(${JSON.stringify(RUNTIME_DIAGNOSTIC_CODES)});
const RUNTIME_FAILURE_CHECKS = new Set(${JSON.stringify(RUNTIME_FAILURE_CHECKS)});
const RUNTIME_DIAGNOSTIC_CHECKS = new Set(${JSON.stringify(RUNTIME_DIAGNOSTIC_CHECKS)});
`;

// A provider-owned Harness (a Codex app-server or a dedicated OpenClaw worker) gets
// only the transport token's verifier and no Compute status port, and Compute cannot
// reach it through a Pod proxy. While a startup failure is held nothing else listens
// on the Harness port, so the failure is served there, through the provider's
// bearer-passthrough exposure, to a caller presenting the token the verifier names.
// Compute reads it and fails the revision with the code the status port would have
// reported. The response carries codes and fixed text only, never provider output.
const HELD_RUNTIME_FAILURE_TRANSPORT_HELPER = String.raw`
function requireNonEmptyString(value, description) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(description + " is missing.");
  }
  return value;
}

function runtimeStatusPort() {
  if (process.env.OPENCLAW_RUNTIME_STATUS_PORT === undefined) return undefined;
  const port = Number(process.env.OPENCLAW_RUNTIME_STATUS_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("Runtime status port is invalid.");
  }
  return port;
}

function serveHeldRuntimeFailureToTransportPeer(check, code, cause) {
  const verifier = process.env.APP_TOKEN_SHA;
  const port = Number(process.env.APP_SERVER_PORT);
  if (
    runtimeStatusPort() !== undefined ||
    typeof verifier !== "string" ||
    !/^[a-f0-9]{64}$/.test(verifier) ||
    !Number.isSafeInteger(port) || port < 1 || port > 65535
  ) {
    return;
  }
  if (!RUNTIME_FAILURE_CHECKS.has(check)) {
    throw new Error("Runtime failure check is invalid.");
  }
  if (!RUNTIME_DIAGNOSTIC_CODES.has(code)) {
    throw new Error("Runtime failure code is invalid.");
  }
  const { createHash: heldFailureHash, timingSafeEqual: heldFailureEqual } = require("node:crypto");
  const expected = Buffer.from(verifier, "hex");
  const body = JSON.stringify({
    runtimeFailure: {
      component: "agent",
      check,
      checkedAt: new Date().toISOString(),
      code,
      ...(cause === undefined ? {} : { cause }),
    },
  });
  const unavailable = JSON.stringify({ error: "runtime_failure_held", code });
  const server = require("node:http").createServer((request, response) => {
    const authorization = typeof request.headers.authorization === "string"
      ? /^Bearer ([!-~]+)$/i.exec(request.headers.authorization)
      : null;
    const supplied = authorization === null
      ? undefined
      : heldFailureHash("sha256").update(authorization[1]).digest();
    if (supplied === undefined || !heldFailureEqual(supplied, expected)) {
      response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const pathname = runtimeRequestPathname(request, response);
    if (pathname === undefined) return;
    // Anything else, such as the Agent Gateway's app-server upgrade, is told the
    // Harness is unavailable and why, by code only, not that the route is missing.
    if (request.method !== "GET" || pathname !== RUNTIME_STATUS_PATH) {
      response.writeHead(503, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(unavailable);
      return;
    }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(body);
  });
  // Keep holding the failure even if it cannot be served; Compute then times out.
  server.on("error", (error) => {
    console.error("Held runtime failure server failed: " + (error?.code ?? "unknown"));
  });
  server.listen(port, "0.0.0.0");
}
`;

// Reserve bundled credential names even when no package is selected.
const managedPluginCredentialEnvironments = JSON.parse(
  readFileSync(new URL("../../../../plugins/marketplace.json", import.meta.url), "utf8"),
).plugins.flatMap(({ name }: { name: string }) => {
  const release = JSON.parse(
    readFileSync(
      new URL(`../../../../plugins/${name}/ai.openclaw.oce/release.json`, import.meta.url),
      "utf8",
    ),
  );
  return Object.values(release.credentials).map(
    (slot) => (slot as { delivery: { env: string } }).delivery.env,
  );
});

export const MANAGED_PLUGIN_ENVIRONMENT = "OPENCLAW_MANAGED_PLUGIN_JSON";

function managedInstallHelpers(role: "gateway" | "harness", inlineMcp: boolean): string {
  // OpenShell compares the entire worker command on adoption. Leave workers
  // without inline MCP unchanged when the inline descriptor changes.
  const invalidId = inlineMcp
    ? 'typeof id !== "string"'
    : 'id !== undefined && id !== "occ-import:" + releaseSha256';
  const invalidName = inlineMcp
    ? "!manifestName.trim() || manifestName.length > 128"
    : "!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(manifestName)";
  const bindingUrl = inlineMcp ? 'url.split("?", 1)[0]' : "url";
  const credential = '"PLUGIN_MCP_" + suffix.toUpperCase() + "_TOKEN"';
  const invalidAccess = inlineMcp
    ? `(anonymous === true
          ? environment !== undefined || !Array.isArray(toolNames) || !toolNames.length
          : anonymous !== undefined || environment !== ${credential})`
    : `environment !== ${credential}`;
  const delivery = inlineMcp
    ? `...(anonymous ? { public: true, clearEnv: ${credential} } : { delivery: { env: environment } })`
    : "delivery: { env: environment }";
  return String.raw`
function verifiedPluginFile(path, expected) {
  const bytes = require("node:fs").readFileSync(path);
  if (require("node:crypto").createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("The managed plugin failed its image integrity check: " + path);
  }
  return bytes;
}

function managedPluginInstallations() {
  const selection = process.env[${JSON.stringify(MANAGED_PLUGIN_ENVIRONMENT)}];
  if (selection === undefined) return [];
  const settings = JSON.parse(selection);
  return (Array.isArray(settings) ? settings : [settings]).map(readManagedPluginInstallation);
}

const isManagedMcpToolName = ${isManagedMcpToolName.toString()};
function validateManagedMcpTools(toolNames, approvalToolNames) {
  if (!Array.isArray(toolNames) || !toolNames.every(isManagedMcpToolName) ||
      new Set(toolNames).size !== toolNames.length) {
    throw new Error("The selected MCP tools must have distinct literal names.");
  }
  if (!Array.isArray(approvalToolNames) || !approvalToolNames.every((name) => toolNames.includes(name)) ||
      new Set(approvalToolNames).size !== approvalToolNames.length) {
    throw new Error("MCP human approval is limited to selected upstream tools.");
  }
}

function readManagedPluginInstallation({ id, kind, packageName, releaseSha256, slotId, toolNames = [], approvalToolNames = [], manifestName, server, url, environment${inlineMcp ? ", public: anonymous" : ""} }) {
  if (kind === "imported-mcp") {
    const suffix = require("node:crypto").createHash("sha256").update(${inlineMcp ? "id" : "releaseSha256"} + ":" + manifestName + ":" + ${bindingUrl}).digest("hex").slice(0, 24);
    const endpoint = require("node:url").URL.parse(url);
    if (typeof releaseSha256 !== "string" || !/^[a-f0-9]{64}$/.test(releaseSha256) ||
        (${invalidId}) ||
        typeof manifestName !== "string" || ${invalidName} || Object.hasOwn(Object.prototype, manifestName) ||
        server !== (/^[a-zA-Z](?:[a-zA-Z0-9_-]{0,21}[a-zA-Z0-9])?$/.test(manifestName) ? manifestName : "import_" + suffix.slice(0,16)) ||
        ${invalidAccess} ||
        !endpoint || endpoint.href !== url || endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
        ${inlineMcp ? "" : "endpoint.search || "}endpoint.hash) throw new Error("Invalid revision-owned MCP connection.");
    validateManagedMcpTools(toolNames, approvalToolNames);
    return { id, imported: true,${role === "gateway" ? " releaseSha256," : ""}
      mcp: { server, localServer: "oce_mcp_" + server, url, ${delivery}, toolNames, approvalToolNames } };
  }
  if (kind !== undefined || typeof packageName !== "string" || !/^[a-z][a-z0-9-]*$/.test(packageName)) {
    throw new Error("The managed plugin package type or name is invalid.");
  }
  const root = "/usr/local/lib/oce/plugin-catalog/" + packageName;
  const release = releaseSha256 === undefined ? undefined
    : JSON.parse(verifiedPluginFile(root + "/ai.openclaw.oce/release.json", releaseSha256));
  const credential = release?.credentials?.[slotId];
  const skills = root + "/skills";
  let skill;
  if (release?.skill !== undefined) {
    const directory = skills + "/" + release.skill;
    skill = { directory, instructions: directory + "/SKILL.md" };
  }
  const mcpServer = credential?.mcp?.server;
  if (release?.mcpServersSha256 !== undefined && !mcpServer) {
    throw new Error("The managed MCP package has no credential for these tools.");
  }
  validateManagedMcpTools(toolNames, approvalToolNames);
  if (!mcpServer && toolNames.length) throw new Error("The selected package has no MCP server.");
  const mcp = mcpServer && {
    delivery: credential.delivery,
    server: mcpServer,
    localServer: "oce_mcp_" + mcpServer,
    toolNames,
    approvalToolNames,
  };
  return { id, root, release, skills, skill, mcp };
}
`;
}

// The Harness supervisor (Codex with its workspace node) and the dedicated OpenClaw worker
// can hold a startup failure before the child that would report it starts: a failed state
// migration, a failed native workspace setup, or the worker's model check. Compute reads
// the hold on its private status port; a Sandbox provider's caller reads it on the Harness
// port. Both carry the check and code; the worker's model check adds its cause from a
// closed vocabulary. Any other cause, such as setup's message, stays in the container
// log (finding 2686).
const SUPERVISOR_HELD_FAILURE_HELPER = String.raw`
${RUNTIME_READINESS_SERVER_HELPER}
${RUNTIME_STATUS_CONSTANTS_HELPER}
${HELD_RUNTIME_FAILURE_TRANSPORT_HELPER}
function publishRuntimeFailure(check, code, cause) {
  if (runtimeStatusPort() === undefined) return;
  if (!RUNTIME_FAILURE_CHECKS.has(check)) {
    throw new Error("Runtime failure check is invalid.");
  }
  if (!RUNTIME_DIAGNOSTIC_CODES.has(code)) {
    throw new Error("Runtime failure code is invalid.");
  }
  const { OPENCLAW_AGENT_REVISION_ID: revisionId, OPENCLAW_RUNTIME_STATUS_CONTAINER: container, OPENCLAW_POD_UID: podUid } = process.env;
  // Compute accepts only a status naming its exact revision, container and Pod.
  if (!revisionId || !container || !podUid) return;
  heldRuntimeStatus = JSON.stringify({
    revisionId,
    container,
    podUid,
    runtimeFailure: {
      component: container,
      check,
      checkedAt: new Date().toISOString(),
      code,
      ...(cause === undefined ? {} : { cause }),
    },
  });
}
function holdStartupFailure(check, code) {
  publishRuntimeFailure(check, code);
  if (runtimeStatusPort() !== undefined && !runtimeReadinessServing) {
    startRuntimeReadinessServer(() => false);
  }
  serveHeldRuntimeFailureToTransportPeer(check, code);
  setInterval(() => {}, 3600000);
}
`;

const OPENCLAW_PLUGIN_INSTALL_HELPERS = String.raw`
function openClawPluginPackageSpec(plugin) {
  const packageName = requireNonEmptyString(plugin.packageName, "OpenClaw plugin package name");
  const version = requireNonEmptyString(plugin.version, "OpenClaw plugin version");
  return packageName + "@" + version;
}

function runOpenClaw(args, description, diagnostic) {
  const result = pluginSpawnSync("node", ["/app/openclaw.mjs", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error !== undefined || typeof result.status !== "number") {
    throw new Error(description + " failed.");
  }
  if (result.status !== 0 && diagnostic !== undefined) {
    throw new PluginTerminalDiagnosticError(diagnostic, description + " failed.");
  }
  if (result.status !== 0) {
    throw new Error(description + " failed.");
  }
  return result.stdout;
}

function runOpenClawJson(args, description) {
  const stdout = runOpenClaw(args, description);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(description + " returned invalid JSON.");
  }
}

function installRecordIntegrity(record) {
  return record?.integrity ?? record?.npmIntegrity ?? record?.acceptedSurfaceIntegrity;
}

function assertPathInside(parent, child, description) {
  const root = pluginResolve(parent);
  const candidate = pluginResolve(child);
  if (candidate !== root && !candidate.startsWith(root + "/")) {
    throw new Error(description + " does not resolve inside the admitted install path.");
  }
}

function verifyOpenClawPluginInstall(plugin) {
  const nativeId = requireNonEmptyString(plugin.nativeId, "OpenClaw plugin native ID");
  const packageName = requireNonEmptyString(plugin.packageName, "OpenClaw plugin package name");
  const version = requireNonEmptyString(plugin.version, "OpenClaw plugin version");
  const report = runOpenClawJson(["plugins", "inspect", nativeId, "--json"], "OpenClaw plugin inspect");
  if (report?.plugin?.id !== nativeId) {
    throw new Error("OpenClaw plugin installed identity does not match the admitted release.");
  }
  if (report.plugin.version !== version) {
    throw new Error("OpenClaw plugin runtime version does not match the admitted release.");
  }
  const record = report.install;
  if (record?.source !== "npm") {
    throw new Error("OpenClaw plugin install record source does not match the admitted release.");
  }
  if (record.resolvedName !== packageName) {
    throw new Error("OpenClaw plugin installed package does not match the admitted release.");
  }
  if ((record.resolvedVersion ?? record.version) !== version) {
    throw new Error("OpenClaw plugin installed version does not match the admitted release.");
  }
  if (plugin.integrity !== undefined && installRecordIntegrity(record) !== plugin.integrity) {
    throw new Error("OpenClaw plugin installed integrity does not match the admitted release.");
  }
  const installPath = requireNonEmptyString(record.installPath, "OpenClaw plugin install path");
  const rootDir = requireNonEmptyString(report.plugin.rootDir, "OpenClaw plugin runtime root directory");
  assertPathInside(installPath, rootDir, "OpenClaw plugin runtime root directory");
  if (typeof report.plugin.source === "string" && report.plugin.source.startsWith("/")) {
    assertPathInside(installPath, report.plugin.source, "OpenClaw plugin runtime source");
  }
}

function installOpenClawPlugins(runtime, failures = []) {
  const artifact =
    runtime.manifest?.kind === "openclaw"
      ? pluginRuntimeTranslator.openClawRuntimeArtifact(runtime.manifest.selections ?? {}, failures, runtime.manifest.pluginApprovers)
      : { installs: [] };
  const installs = artifact.installs ?? [];
  const failed = [...failures];
  const successfulPluginIds = [];
  const failedIds = pluginFailureIds(failed);
  const originalTools = readOpenClawConfig().tools;
  applyOpenClawPluginConfiguration(runtime, failed);
  for (const plugin of installs) {
    if (failedIds.has(plugin.pluginId)) continue;
    const spec = openClawPluginPackageSpec(plugin);
    try {
      runOpenClaw(
        ["plugins", "install", spec, "--pin", "--force", "--no-enable"],
        "OpenClaw plugin install",
        pluginDiagnostic(plugin.pluginId, "PLUGIN_INSTALL_FAILED"),
      );
      successfulPluginIds.push(plugin.pluginId);
    } catch (error) {
      if (isPluginTerminalDiagnosticError(error)) {
        if (!pluginBestEffortEnabled()) throw error;
        failed.push(error.diagnostic);
        failedIds.add(error.diagnostic.pluginId);
        continue;
      }
      throw error;
    }
  }
  if (successfulPluginIds.length > 0) {
    runOpenClawJson(["plugins", "registry", "--refresh", "--json"], "OpenClaw plugin registry refresh");
  }
  // Rebuild grants from the operator's policy so failed installs cannot leave
  // generated allow entries behind or erase an original restrictive allowlist.
  const installedConfig = readOpenClawConfig();
  installedConfig.tools = originalTools;
  writeOpenClawConfig(installedConfig);
  const overlay = applyOpenClawPluginConfiguration(runtime, failed, { allowManagedOpenClawPluginReplacement: true });
  if (overlay !== undefined) {
    assertConfigContainsOverlay(readOpenClawConfig(), overlay);
  }
  for (const plugin of installs) {
    if (failedIds.has(plugin.pluginId)) continue;
    verifyOpenClawPluginInstall(plugin);
  }
  return { successfulPluginIds, failures: failed };
}
`;

// pluginTimerMs reads a Harness timer setting as whole milliseconds from 1 to 2147483647, the
// longest delay a Node.js timer honours (MAX_TIMER_DELAY_MS in @openclaw-enterprise/utils, which
// this script cannot import). The request timeout feeds AbortSignal.timeout, where Number() read
// "12abc" as NaN, "" as 0 and 3e9 as a timer that fires after 1 ms (finding 2312); the install
// deadline shares the bound. Whole-line comments here cost nothing at runtime: nodeProgramArguments
// drops them before the dedicated Harness command is measured against the exec string budget.
const OPENCLAW_PLUGIN_CONFIGURATION_HELPERS = String.raw`// The Gateway serves browsers through an OCC-authenticated public origin only
// when native admin routes that exact origin to it with trusted-proxy auth.
function gatewayServesPublicOrigin(config) {
  const gateway = config?.gateway;
  const raw = gateway?.publicOrigin;
  return (
    typeof raw === "string" &&
    /^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/.test(raw) &&
    gateway.auth?.mode === "trusted-proxy" &&
    Array.isArray(gateway.controlUi?.allowedOrigins) &&
    gateway.controlUi.allowedOrigins.includes(raw)
  );
}

function conflictingApproverList(configured, managedList) {
  return isPlainObject(configured) && Object.hasOwn(configured, "approvers") &&
    managedList !== undefined &&
    (!Array.isArray(configured.approvers) ||
      !pluginDeepEqual(
        configured.approvers.map((id) => typeof id === "string" ? id.toLowerCase() : id).sort(),
        managedList.map((id) => id.toLowerCase()).sort(),
      ));
}

function assertNoOpenClawPluginConfigConflict(base, overlay, options = {}) {
  const managedApprovers = objectAtPath(overlay, ["approvals", "plugin", "slack"]);
  const configuredApprovers = objectAtPath(base, ["approvals", "plugin", "slack"]);
  if (managedApprovers !== undefined && configuredApprovers !== undefined) {
    // A native child list must not bypass an inherited Agent or plugin approver list.
    const managedDefault = managedApprovers.approvers;
    const configuredPlugins = isPlainObject(configuredApprovers.plugins)
      ? Object.entries(configuredApprovers.plugins)
      : [];
    const conflictingPlugin = configuredPlugins.some(([pluginId, configuredPlugin]) => {
      const managedPlugin = isPlainObject(managedApprovers.plugins)
        ? managedApprovers.plugins[pluginId]
        : undefined;
      const pluginList = managedPlugin?.approvers ?? managedDefault;
      if (conflictingApproverList(configuredPlugin, pluginList)) return true;
      const configuredTools = isPlainObject(configuredPlugin?.tools)
        ? Object.entries(configuredPlugin.tools)
        : [];
      return configuredTools.some(([toolId, configuredTool]) => {
        const managedTool = isPlainObject(managedPlugin?.tools)
          ? managedPlugin.tools[toolId]
          : undefined;
        return conflictingApproverList(configuredTool, managedTool?.approvers ?? pluginList);
      });
    });
    if (conflictingApproverList(configuredApprovers, managedDefault) || conflictingPlugin) {
      throw new Error("OpenClaw plugin approval configuration conflicts with managed Agent approvers.");
    }
  }
  const baseEntries = objectAtPath(base, ["plugins", "entries"]);
  const overlayEntries = objectAtPath(overlay, ["plugins", "entries"]);
  if (overlayEntries === undefined) return;
  const policyIds = (value) => Array.isArray(value)
    ? value.map((id) => id.trim().toLowerCase()).filter(Boolean)
    : [];
  const allow = policyIds(base?.plugins?.allow);
  const deny = policyIds(base?.plugins?.deny);
  for (const pluginId of Object.keys(overlayEntries)) {
    if (overlayEntries[pluginId].enabled === true) {
      let conflict;
      if (base?.plugins?.enabled === false) conflict = "plugins.enabled is false";
      else if (deny.includes(pluginId)) conflict = "plugins.deny includes the plugin";
      else if (allow.length > 0 && !allow.includes(pluginId)) conflict = "plugins.allow excludes the plugin";
      if (conflict !== undefined) {
        throw new Error("OpenClaw plugin configuration conflicts with managed plugin selection " + pluginId + ": " + conflict + ". Update Configuration or the Agent plugin selection.");
      }
    }
    if (pluginId === "codex") continue;
    if (
      baseEntries?.[pluginId] !== undefined &&
      JSON.stringify(baseEntries[pluginId]) !== JSON.stringify(overlayEntries[pluginId])
    ) {
      if (
        options.allowManagedOpenClawPluginReplacement === true &&
        isManagedOpenClawPluginEntry(baseEntries[pluginId], pluginId) &&
        isManagedOpenClawPluginEntry(overlayEntries[pluginId], pluginId)
      ) {
        continue;
      }
      throw new Error("OpenClaw plugin configuration conflicts with managed plugin selections.");
    }
  }
  const overlayBridge = objectAtPath(overlay, ["plugins", "entries", "codex", "config", "codexPlugins"]);
  if (overlayBridge === undefined) return;
  const baseBridge = objectAtPath(base, ["plugins", "entries", "codex", "config", "codexPlugins"]);
  if (baseBridge === undefined) return;
  if (JSON.stringify(baseBridge) !== JSON.stringify(overlayBridge)) {
    throw new Error("OpenClaw Codex bridge configuration conflicts with managed Codex plugin selections.");
  }
}

function mergeOpenClawPluginConfiguration(base, overlay, options = {}) {
  assertNoOpenClawPluginConfigConflict(base, overlay, options);
  const next = mergeConfig(base, overlay);
  for (const key of ["allow", "alsoAllow", "deny"]) {
    const baseAllow = Array.isArray(base?.tools?.[key]) ? base.tools[key] : [];
    const overlayAllow = Array.isArray(overlay?.tools?.[key]) ? overlay.tools[key] : [];
    if (overlayAllow.length === 0) continue;
    next.tools[key] = [
      ...baseAllow,
      ...overlayAllow.filter((tool) => !baseAllow.includes(tool)),
    ];
  }
  const overlayEntries = objectAtPath(overlay, ["plugins", "entries"]);
  if (overlayEntries !== undefined) {
    const disabledManagedTools = Object.entries(overlayEntries)
      .filter(([pluginId, entry]) => pluginId !== "codex" && isManagedOpenClawPluginEntry(entry, pluginId) && entry.enabled === false)
      .map(([pluginId]) => pluginId);
    if (disabledManagedTools.length > 0 && Array.isArray(next.tools?.alsoAllow)) {
      next.tools.alsoAllow = next.tools.alsoAllow.filter((tool) => !disabledManagedTools.includes(tool));
    }
  }
  return next;
}

`;

function pluginRuntimeHelpers(
  includeOpenClawInstaller: boolean,
  includeWorkspaceProbeTransport = false,
  inspectedWorkspace = false,
  immutableProviderCommand = false,
  localCodexPlugins = false,
): string {
  // Provider-owned commands must match the stored admission byte for byte. Managed
  // PAT launches already skip disabled-only preparation with the transport verifier.
  const skipDisabledCatalog = immutableProviderCommand
    ? ""
    : " || !hasEnabledPluginSelections(runtime)";
  // Keep the shared OpenShell launcher within its command size limit.
  const transport = includeWorkspaceProbeTransport
    ? {
        parameter: ", transport",
        options: "...transport?.options, ",
        client: "...transport?.client,\n        ",
      }
    : { parameter: "", options: "", client: "" };
  // Local Codex installs use the pinned marketplace. Only include the hosted
  // translator, configuration and install helpers for launches that use them.
  const translator = localCodexPlugins
    ? ""
    : `const pluginRuntimeTranslator = (${PLUGIN_RUNTIME_TRANSLATOR_SOURCE})();`;
  return String.raw`
${translator}
const {
  dirname: pluginDirname,
  resolve: pluginResolve,
} = require("node:path");
const {
  existsSync: pluginExistsSync,
  mkdirSync: pluginMkdirSync,
  mkdtempSync: pluginMkdtempSync,
  readFileSync: pluginReadFileSync,
  rmSync: pluginRmSync,
  writeFileSync: pluginWriteFileSync,
} = require("node:fs");
const { tmpdir: pluginTmpdir } = require("node:os");
const {
  createHmac,
  timingSafeEqual: pluginTimingSafeEqual,
  randomUUID: pluginRandomUUID,
} = require("node:crypto");
const { spawnSync: pluginSpawnSync } = require("node:child_process");
const { createServer: pluginCreateServer, get: pluginHttpGet } = require("node:http");
const { isDeepStrictEqual: pluginDeepEqual } = require("node:util");

function pluginTimerMs(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!/^\d+$/.test(process.env[name] ?? fallback) || value < 1 || value > 2147483647) {
    throw new Error(name + " must be 1 to 2147483647 ms.");
  }
  return value;
}
const CODEX_PLUGIN_RUNTIME_REQUEST_TIMEOUT_MS = pluginTimerMs("OPENCLAW_PLUGIN_RUNTIME_REQUEST_TIMEOUT_MS", "10000");
const CODEX_PLUGIN_RUNTIME_INSTALL_DEADLINE_MS = pluginTimerMs("OPENCLAW_PLUGIN_RUNTIME_INSTALL_DEADLINE_MS", "60000");
const PLUGIN_STATUS_PATH = "/openclaw/plugin-runtime/status";
const REMOTE_PLUGIN_STATUS_PATH = "/openclaw/plugin-runtime/remote-status";
${RUNTIME_STATUS_CONSTANTS_HELPER}
const RUNTIME_DIAGNOSTICS_PATH = "/openclaw/runtime/diagnostics";
const RUNTIME_IMAGE_PATH = "/openclaw/runtime/image";
const RUNTIME_READINESS_PATH = ${JSON.stringify(RUNTIME_READINESS_PATH)};
const PLUGIN_DIAGNOSTIC_CODES = new Set(["PLUGIN_INSTALL_FAILED", "PLUGIN_AUTH_REQUIRED"]);
const pluginBaseAppServerToken = process.env.APP_SERVER_TOKEN;

${PLUGIN_APP_SERVER_TOKEN_DERIVATION_HELPER}
${RUNTIME_READINESS_RESPONSE_HELPER}
${HELD_RUNTIME_FAILURE_TRANSPORT_HELPER}

class PluginTerminalDiagnosticError extends Error {
  constructor(diagnostic, message) {
    super(message);
    this.diagnostic = diagnostic;
  }
}

class CodexAppServerRequestError extends Error {
  constructor(method, message) {
    super(message);
    this.method = method;
  }
}

function readRuntimePayload() {
  const encoded = process.env.OPENCLAW_PLUGIN_RUNTIME_JSON;
  const manifestPath = process.env.OPENCLAW_PLUGIN_RUNTIME_MANIFEST;
  if (encoded === undefined && manifestPath === undefined) return undefined;
  if (encoded !== undefined) return JSON.parse(encoded);
  return {
    manifest: JSON.parse(pluginReadFileSync(manifestPath, "utf8")),
    codexConfigurationToml:
      process.env.OPENCLAW_PLUGIN_CODEX_CONFIG_TOML === undefined
        ? undefined
        : pluginReadFileSync(process.env.OPENCLAW_PLUGIN_CODEX_CONFIG_TOML, "utf8"),
  };
}

function readPluginRuntime(kind) {
  const runtime = readRuntimePayload();
  if (runtime === undefined) return undefined;
  if (runtime.manifest?.kind !== kind) throw new Error("Plugin runtime artifact kind mismatch.");
  return runtime;
}

function readGatewayPluginRuntime() {
  const runtime = readRuntimePayload();
  if (runtime === undefined) return undefined;
  if (runtime.manifest?.kind === "openclaw" || runtime.manifest?.kind === "codex") {
    return runtime;
  }
  throw new Error("Plugin runtime artifact kind mismatch.");
}

function safeRuntimePath(root, relative) {
  if (typeof relative !== "string" || relative.length === 0 || relative.startsWith("/")) {
    throw new Error("Plugin runtime path must be relative.");
  }
  const resolved = pluginResolve(root, relative);
  const normalizedRoot = pluginResolve(root);
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + "/")) {
    throw new Error("Plugin runtime path escapes its target directory.");
  }
  return resolved;
}

function writeCodexConfigToml(runtime) {
  if (runtime.manifest?.kind !== "codex") {
    throw new Error("Codex plugin runtime artifact kind mismatch.");
  }
  if (runtime.codexConfigurationToml === undefined) {
    throw new Error("Codex plugin config.toml is missing.");
  }
  const target = safeRuntimePath(process.env.CODEX_HOME, "config.toml");
  pluginMkdirSync(pluginDirname(target), { recursive: true });
  pluginWriteFileSync(target, runtime.codexConfigurationToml, { mode: 0o600 });
}

function pluginRuntimeReady() {
  const marker = process.env.OPENCLAW_PLUGIN_READY_MARKER;
  if (marker !== undefined) pluginWriteFileSync(marker, "ready\n", { mode: 0o600 });
}

function pluginRuntimeStatusContainer() {
  return requireNonEmptyString(process.env.OPENCLAW_PLUGIN_STATUS_CONTAINER, "Plugin status container");
}

function pluginRuntimeRevisionId() {
  return requireNonEmptyString(process.env.OPENCLAW_AGENT_REVISION_ID, "Plugin status revision ID");
}

function pluginRuntimeStatusPort() {
  if (process.env.OPENCLAW_PLUGIN_STATUS_PORT === undefined) return undefined;
  const port = Number(process.env.OPENCLAW_PLUGIN_STATUS_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("Plugin status port is invalid.");
  }
  return port;
}

function runtimeStatusContainer() {
  return requireNonEmptyString(process.env.OPENCLAW_RUNTIME_STATUS_CONTAINER, "Runtime status container");
}

let pluginStatusReport = {
  revisionId: process.env.OPENCLAW_AGENT_REVISION_ID ?? "",
  container: process.env.OPENCLAW_PLUGIN_STATUS_CONTAINER ?? "",
  startupId: pluginRandomUUID(),
  podUid: process.env.OPENCLAW_POD_UID ?? "",
  phase: "starting",
  successfulPluginIds: [],
  failures: [],
};

let runtimeStartupFailure;
// The workspace node OpenClaw itself reports applied (its file-transfer plugin
// loaded from a config with the node), and the current reason it is not.
let runtimeWorkspaceNodeId;
let runtimeWorkspaceNodeFailure;${
    inspectedWorkspace ? "\nlet refreshRuntimeWorkspaceNodeBinding;" : ""
  }

function publishPluginRuntimeStatus(report) {
  if (pluginRuntimeStatusPort() === undefined) return;
  const successfulPluginIds = [...new Set(report.successfulPluginIds ?? [])];
  const failures = [
    ...new Map((report.failures ?? []).map((failure) => [failure.pluginId, pluginDiagnostic(failure.pluginId, failure.code)])).values(),
  ];
  if (successfulPluginIds.some((pluginId) => failures.some((failure) => failure.pluginId === pluginId))) {
    throw new Error("Plugin status report cannot mark a plugin successful and failed.");
  }
  pluginStatusReport = {
    ...pluginStatusReport,
    revisionId: pluginRuntimeRevisionId(),
    container: pluginRuntimeStatusContainer(),
    podUid: requireNonEmptyString(process.env.OPENCLAW_POD_UID, "Plugin status Pod UID"),
    phase: report.phase,
    successfulPluginIds,
    failures,
  };
}

function publishRuntimeFailure(check, code, cause) {
  if (runtimeStatusPort() === undefined) return;
  if (!RUNTIME_FAILURE_CHECKS.has(check)) {
    throw new Error("Runtime failure check is invalid.");
  }
  if (!RUNTIME_DIAGNOSTIC_CODES.has(code)) {
    throw new Error("Runtime failure code is invalid.");
  }
  runtimeStartupFailure = {
    component: runtimeStatusContainer(),
    check,
    checkedAt: new Date().toISOString(),
    code,
    ...(cause === undefined ? {} : { cause }),
  };
}

function publishRuntimeReady() {
  if (runtimeStatusPort() === undefined) return;
  runtimeStartupFailure = undefined;
}

function runtimeDiagnosticCheck(check, state, checkedAt, code) {
  if (!RUNTIME_DIAGNOSTIC_CHECKS.has(check)) {
    throw new Error("Runtime diagnostic check is invalid.");
  }
  if (code !== undefined && !RUNTIME_DIAGNOSTIC_CODES.has(code)) {
    throw new Error("Runtime diagnostic code is invalid.");
  }
  return {
    component: runtimeStatusContainer(),
    check,
    state,
    checkedAt,
    ...(code === undefined ? {} : { code }),
  };
}

function runtimeStatusReport() {${
    inspectedWorkspace ? "\n  refreshRuntimeWorkspaceNodeBinding?.();" : ""
  }
  return {
    revisionId: requireNonEmptyString(process.env.OPENCLAW_AGENT_REVISION_ID, "Runtime status revision ID"),
    container: runtimeStatusContainer(),
    podUid: requireNonEmptyString(process.env.OPENCLAW_POD_UID, "Runtime status Pod UID"),
    ...(runtimeStartupFailure === undefined ? {} : { runtimeFailure: runtimeStartupFailure }),
    ...(runtimeWorkspaceNodeId === undefined ? {} : { workspaceNodeId: runtimeWorkspaceNodeId }),
    ...(runtimeWorkspaceNodeFailure === undefined ? {} : { workspaceNodeFailure: runtimeWorkspaceNodeFailure }),
  };
}

function remotePluginStatusAuthorization() {
  const token = requireNonEmptyString(pluginBaseAppServerToken, "Plugin status base token");
  return "Bearer " + createHmac("sha256", token)
    .update("openclaw-plugin-status/v1\\0" + pluginRuntimeRevisionId()).digest("hex");
}

function statusCheckFromBoolean(check, value, checkedAt, failureCode) {
  if (value === true) return runtimeDiagnosticCheck(check, "succeeded", checkedAt);
  if (value === false) return runtimeDiagnosticCheck(check, "failed", checkedAt, failureCode);
  return runtimeDiagnosticCheck(check, "unknown", checkedAt, "INCOMPATIBLE_RESPONSE");
}

function clearTimer(timer) {
  clearTimeout(timer);
}

function armTimer(callback, timeoutMs) {
  const timer = setTimeout(callback, timeoutMs);
  if (typeof timer === "object" && typeof timer.unref === "function") timer.unref();
  return timer;
}

// Connect-error codes with which the Gateway refuses this CLI's own credentials.
// They follow from the admitted configuration (D381: no gateway.auth.password,
// so the in-Pod CLI connects with none), so every later call is refused too.
// Refusals that can clear by themselves are excluded: rate limiting, pairing,
// device identity, and a token mismatch, which OpenClaw retries with a device token.
// AUTH_UNAUTHORIZED is OpenClaw's catch-all; the one transient reason behind it
// (a failed local interface check) applies only to a non-loopback client, and
// this CLI always connects over 127.0.0.1. Re-check the set if that changes.
const GATEWAY_AUTH_REFUSAL_CODES = new Set([
  "AUTH_UNAUTHORIZED",
  "AUTH_TOKEN_MISSING",
  "AUTH_TOKEN_NOT_CONFIGURED",
  "AUTH_PASSWORD_MISSING",
  "AUTH_PASSWORD_MISMATCH",
  "AUTH_PASSWORD_NOT_CONFIGURED",
]);

// OpenClaw's internal reason for a refusal, such as trusted_proxy_untrusted_source,
// kept only when it is a plain token so it is safe to log.
function gatewayAuthRefusalReason(error) {
  const reason = error.details.authReason;
  return typeof reason === "string" && /^[a-z0-9_]{1,64}$/u.test(reason) ? reason : undefined;
}

function gatewayRefusedAuthentication(gatewayRuntime, error) {
  return (
    typeof gatewayRuntime?.isGatewayClientRequestError === "function" &&
    gatewayRuntime.isGatewayClientRequestError(error) === true &&
    error.retryable !== true &&
    isPlainObject(error.details) &&
    GATEWAY_AUTH_REFUSAL_CODES.has(error.details.code)
  );
}

// The Gateway resolves its loaded channel plugins plus manifest plugins for the channels the
// Configuration sets up, so channels.status for a channel the Agent does not use is refused
// as INVALID_REQUEST "unknown channel: <id>" (src/gateway/server-methods/channels.ts in the
// pinned OpenClaw). A configured channel whose plugin failed to load still resolves and takes
// the status path.
function gatewayRefusedUnknownChannel(gatewayRuntime, error, channel) {
  return (
    typeof channel === "string" &&
    typeof gatewayRuntime?.isGatewayClientRequestError === "function" &&
    gatewayRuntime.isGatewayClientRequestError(error) === true &&
    error.gatewayCode === "INVALID_REQUEST" &&
    error.message === "unknown channel: " + channel
  );
}

// Query the running Gateway through OpenClaw's public SDK. Starting a CLI here
// also starts its launcher/respawn lifecycle; killing that launcher cannot bound
// a probe whose descendant still owns stdout.
function callNativeGateway(method, params, timeoutMs, abortSignal, maxBytes = 65536${transport.parameter}) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    let settled = false;
    let timer;
    let gatewayRuntime;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      abortSignal?.removeEventListener?.("abort", cancel);
      resolve(result);
    };
    const cancel = () => {
      controller.abort();
      finish({ ok: false, code: "UNAVAILABLE" });
    };
    if (abortSignal?.aborted) {
      cancel();
      return;
    }
    timer = armTimer(cancel, timeoutMs);
    abortSignal?.addEventListener?.("abort", cancel, { once: true });
    Promise.resolve().then(async () => {
      if (settled) return;
      gatewayRuntime = require("openclaw/plugin-sdk/gateway-runtime");
      const value = await gatewayRuntime.callGatewayFromCli(method, { ${transport.options}json: true, timeout: String(timeoutMs) }, params, {
        ${transport.client}progress: false,
        // Status probes must not initialize shared state alongside Gateway startup.
        sharedStateMode: "read-only",
        signal: controller.signal,
      });
      if (settled) return;
      if (Buffer.byteLength(JSON.stringify(value), "utf8") > maxBytes) {
        finish({ ok: false, code: "INCOMPATIBLE_RESPONSE" });
        return;
      }
      finish({ ok: true, value });
    }).catch((error) => {
      if (gatewayRuntime?.isGatewayTransportError(error)) {
        finish({ ok: false, code: "UNAVAILABLE" });
        return;
      }
      finish({
        ok: false,
        code: "PROBE_FAILED",
        ...(gatewayRefusedUnknownChannel(gatewayRuntime, error, params?.channel) ? { unknownChannel: true } : {}),
        ...(gatewayRefusedAuthentication(gatewayRuntime, error)
          ? { authenticationRefused: true, authenticationRefusalReason: gatewayAuthRefusalReason(error) }
          : {}),
      });
    });
  });
}

// No Slack channel: the expected answer for an Agent that does not use Slack, so nothing
// past configuration was checked.
function notConfiguredSlackChecks(checkedAt) {
  return [
    runtimeDiagnosticCheck("configuration", "failed", checkedAt, "NOT_CONFIGURED"),
    runtimeDiagnosticCheck("authentication", "unknown", checkedAt),
    runtimeDiagnosticCheck("connectivity", "unknown", checkedAt),
  ];
}

function unknownSlackChecks(checkedAt, code) {
  return [
    runtimeDiagnosticCheck("configuration", "unknown", checkedAt, code),
    runtimeDiagnosticCheck("authentication", "unknown", checkedAt, code),
    runtimeDiagnosticCheck("connectivity", "unknown", checkedAt, code),
  ];
}

const SAFE_AUTHENTICATION_REJECTION_CODES = new Set([
  "auth_failed",
  "authentication_failed",
  "invalid_auth",
  "account_inactive",
  "not_authed",
  "token_revoked",
  "missing_token",
  "missing_user_token",
]);

function normalizedAuthenticationRejectionCode(value) {
  const normalizedCode = value?.trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  return SAFE_AUTHENTICATION_REJECTION_CODES.has(normalizedCode) ? normalizedCode : undefined;
}

function probeErrorAuthenticationCode(error) {
  const direct = normalizedAuthenticationRejectionCode(error);
  if (direct !== undefined) return direct;
  const wrapped = error.match(/^An API error occurred:\s*([a-z_][a-z0-9_]*)(?:$|;)/i)?.[1];
  return normalizedAuthenticationRejectionCode(wrapped);
}

function credentialRejectionCode(probe) {
  if (!isPlainObject(probe) || probe.ok !== false) return undefined;
  const rawCode = typeof probe.error === "string" ? probe.error : undefined;
  if (rawCode !== undefined && probeErrorAuthenticationCode(rawCode) !== undefined) {
    return "AUTHENTICATION_FAILED";
  }
  return "PROBE_FAILED";
}

function authenticationCheckFromProbe(probe, checkedAt) {
  if (!isPlainObject(probe) || typeof probe.ok !== "boolean") {
    return runtimeDiagnosticCheck("authentication", "unknown", checkedAt, "INCOMPATIBLE_RESPONSE");
  }
  if (probe.ok === true) return runtimeDiagnosticCheck("authentication", "succeeded", checkedAt);
  const code = credentialRejectionCode(probe);
  return runtimeDiagnosticCheck(
    "authentication",
    code === "AUTHENTICATION_FAILED" ? "failed" : "unknown",
    checkedAt,
    code,
  );
}

function connectivityCheckFromConnected(connected, checkedAt) {
  if (connected === true) return runtimeDiagnosticCheck("connectivity", "succeeded", checkedAt);
  if (connected === false) {
    return runtimeDiagnosticCheck("connectivity", "failed", checkedAt, "DISCONNECTED");
  }
  return runtimeDiagnosticCheck("connectivity", "unknown", checkedAt, "INCOMPATIBLE_RESPONSE");
}

function slackChecksFromStatusPayload(payload, checkedAt) {
  const channelSummary = isPlainObject(payload?.channels) ? payload.channels.slack : undefined;
  const accountsByChannel = isPlainObject(payload?.channelAccounts) ? payload.channelAccounts : undefined;
  const defaultAccounts = isPlainObject(payload?.channelDefaultAccountId)
    ? payload.channelDefaultAccountId
    : undefined;
  const defaultAccountId =
    typeof defaultAccounts?.slack === "string" && defaultAccounts.slack.length > 0
      ? defaultAccounts.slack
      : undefined;
  if (!isPlainObject(channelSummary) || !Array.isArray(accountsByChannel?.slack) || defaultAccountId === undefined) {
    return unknownSlackChecks(checkedAt, "INCOMPATIBLE_RESPONSE");
  }
  const accounts = accountsByChannel.slack.filter(isPlainObject);
  const account = accounts.find((candidate) => candidate.accountId === defaultAccountId);
  if (!isPlainObject(account)) return unknownSlackChecks(checkedAt, "INCOMPATIBLE_RESPONSE");
  const configured =
    typeof channelSummary.configured === "boolean"
      ? channelSummary.configured
      : typeof account.configured === "boolean"
        ? account.configured
        : undefined;
  if (configured === false) return notConfiguredSlackChecks(checkedAt);
  const probe = isPlainObject(account.probe) ? account.probe : undefined;
  const connected =
    typeof channelSummary.connected === "boolean"
      ? channelSummary.connected
      : typeof account.connected === "boolean"
        ? account.connected
        : undefined;
  return [
    statusCheckFromBoolean("configuration", configured, checkedAt, "NOT_CONFIGURED"),
    authenticationCheckFromProbe(probe, checkedAt),
    connectivityCheckFromConnected(connected, checkedAt),
  ];
}

async function slackChannelDiagnosticChecks(checkedAt, abortSignal) {
  if (runtimeStatusContainer() !== "gateway") return [];
  const result = await callNativeGateway(
    "channels.status",
    { channel: "slack", probe: true, timeoutMs: 5000 },
    6000,
    abortSignal,
  );
  if (!result.ok) {
    return result.unknownChannel === true
      ? notConfiguredSlackChecks(checkedAt)
      : unknownSlackChecks(checkedAt, result.code);
  }
  return slackChecksFromStatusPayload(result.value, checkedAt);
}

async function runtimeDiagnosticsReport(abortSignal) {
  const observedAt = new Date().toISOString();
  return {
    revisionId: requireNonEmptyString(process.env.OPENCLAW_AGENT_REVISION_ID, "Runtime status revision ID"),
    container: runtimeStatusContainer(),
    podUid: requireNonEmptyString(process.env.OPENCLAW_POD_UID, "Runtime status Pod UID"),
    observedAt,
    checks: (await slackChannelDiagnosticChecks(observedAt, abortSignal)).slice(0, 32),
  };
}

function startPluginRuntimeStatusServer(readiness) {
  const port = runtimeStatusPort() ?? pluginRuntimeStatusPort();
  if (port === undefined) return;
  const server = pluginCreateServer(async (request, response) => {
    const pathname = runtimeRequestPathname(request, response);
    if (pathname === undefined) return;
    if (request.method === "GET" && pathname === RUNTIME_READINESS_PATH) {
      await answerRuntimeReadiness(response, readiness);
      return;
    }
    const remote = pathname === REMOTE_PLUGIN_STATUS_PATH && process.env.OPENCLAW_REMOTE_PLUGIN_STATUS === "true";
    if (remote) {
      const expected = Buffer.from(remotePluginStatusAuthorization());
      const supplied = Buffer.from(typeof request.headers.authorization === "string" ? request.headers.authorization : "");
      if (expected.length !== supplied.length || !pluginTimingSafeEqual(expected, supplied)) {
        response.writeHead(401, { "content-type": "application/json", "cache-control": "no-store" });
        response.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
    }
    if (
      request.method !== "GET" ||
      !remote && ![
        RUNTIME_STATUS_PATH,
        RUNTIME_DIAGNOSTICS_PATH,
        PLUGIN_STATUS_PATH,
        RUNTIME_IMAGE_PATH,
      ].includes(pathname)
    ) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    if (pathname === RUNTIME_IMAGE_PATH) {
      let commit = null;
      try {
        const metadata = JSON.parse(pluginReadFileSync("/opt/oce/runtime/build.json", "utf8"));
        if (typeof metadata.commit === "string" && /^[a-f0-9]{40}$/.test(metadata.commit)) commit = metadata.commit;
      } catch {}
      response.writeHead(200, { "content-type": "application/json" });
      let openclawCommit = null;
      try {
        const provenance = JSON.parse(pluginReadFileSync("/opt/oce/runtime/provenance.json", "utf8"));
        if (provenance.source === "https://github.com/openclaw/openclaw" &&
            typeof provenance.commit === "string" && /^[a-f0-9]{40}$/.test(provenance.commit)) {
          openclawCommit = provenance.commit;
        }
      } catch {}
      response.end(JSON.stringify({ commit, openclawCommit }));
      return;
    }
    if (pathname === RUNTIME_STATUS_PATH) {
      if (runtimeStatusPort() === undefined) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(runtimeStatusReport()));
      return;
    }
    if (pathname === RUNTIME_DIAGNOSTICS_PATH) {
      if (runtimeStatusPort() === undefined) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const abortController = new AbortController();
      const abort = () => abortController.abort();
      request.on?.("aborted", abort);
      response.on?.("close", abort);
      try {
        const report = await runtimeDiagnosticsReport(abortController.signal);
        if (abortController.signal.aborted) return;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(report));
      } catch {
        if (!abortController.signal.aborted) {
          response.writeHead(503, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "unavailable" }));
        }
      } finally {
        request.off?.("aborted", abort);
        response.off?.("close", abort);
      }
      return;
    }
    if (pluginRuntimeStatusPort() === undefined) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(pluginStatusReport));
  });
  server.listen(port, "0.0.0.0");
}

function pluginBestEffortEnabled() {
  return pluginRuntimeStatusPort() !== undefined;
}

function derivePluginAppServerToken(startupId) {
  return derivePluginAppServerTokenFromBase(
    requireNonEmptyString(pluginBaseAppServerToken, "Codex app-server base token"),
    pluginRuntimeRevisionId(),
    requireNonEmptyString(startupId, "Plugin runtime startup ID"),
  );
}

function pluginDiagnostic(pluginId, code) {
  requireNonEmptyString(pluginId, "Plugin diagnostic plugin ID");
  if (!PLUGIN_DIAGNOSTIC_CODES.has(code)) {
    throw new Error("Plugin diagnostic code is invalid.");
  }
  return { pluginId, code };
}

function isPluginDiagnostic(value) {
  return (
    isPlainObject(value) &&
    typeof value.pluginId === "string" &&
    value.pluginId.length > 0 &&
    PLUGIN_DIAGNOSTIC_CODES.has(value.code)
  );
}

function isPluginTerminalDiagnosticError(error) {
  return error instanceof PluginTerminalDiagnosticError && isPluginDiagnostic(error.diagnostic);
}

function readOpenClawConfig() {
  return JSON.parse(pluginReadFileSync(process.env.OPENCLAW_CONFIG_PATH, "utf8"));
}

function writableOpenClawConfigPath() {
  if (typeof process.env.OPENCLAW_STATE_DIR === "string" && process.env.OPENCLAW_STATE_DIR.length > 0) {
    return safeRuntimePath(process.env.OPENCLAW_STATE_DIR, "openclaw.json");
  }
  return safeRuntimePath(requireNonEmptyString(process.env.HOME, "OpenClaw runtime home"), ".openclaw/openclaw.json");
}

let atomicOpenClawConfigWrites = false;
function writeOpenClawConfig(config) {
  const target = writableOpenClawConfigPath();
  pluginMkdirSync(pluginDirname(target), { recursive: true });
  if (atomicOpenClawConfigWrites) {
    const temporary = target + ".oce-write.pending";
    try {
      pluginWriteFileSync(temporary, JSON.stringify(config), { mode: 0o600 });
      require("node:fs").renameSync(temporary, target);
    } finally { pluginRmSync(temporary, { force: true }); }
  } else {
    pluginWriteFileSync(target, JSON.stringify(config), { mode: 0o600 });
  }
  process.env.OPENCLAW_CONFIG_PATH = target;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
  }
  return value;
}

function mergeConfig(base, overlay) {
  if (!isPlainObject(base) || !isPlainObject(overlay)) return cloneJson(overlay);
  const next = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    next[key] = key in next ? mergeConfig(next[key], value) : cloneJson(value);
  }
  return next;
}

function objectAtPath(root, path) {
  let current = root;
  for (const segment of path) {
    if (!isPlainObject(current)) return undefined;
    current = current[segment];
  }
  return isPlainObject(current) ? current : undefined;
}

function isManagedOpenClawPluginEntry(value, pluginId) {
  if (!isPlainObject(value) || typeof value.enabled !== "boolean") return false;
  const keys = Object.keys(value);
  if (keys.length === 1) return true;
  const managedConfig = pluginRuntimeTranslator.openClawManagedEntryConfig(pluginId);
  return (
    keys.length === 2 &&
    hasOwn(value, "config") &&
    managedConfig !== undefined &&
    pluginDeepEqual(value.config, managedConfig)
  );
}

${includeOpenClawInstaller ? OPENCLAW_PLUGIN_CONFIGURATION_HELPERS : ""}function pluginFailureIds(failures) {
  return new Set((failures ?? []).map((failure) => failure.pluginId));
}

function hasEnabledPluginSelections(runtime) {
  return Object.values(runtime?.manifest?.selections ?? {}).some((selection) => selection?.enabled === true);
}

function readPluginFailuresFromEnvironment() {
  const encoded = process.env.OPENCLAW_PLUGIN_FAILURES_JSON;
  if (encoded === undefined || encoded.length === 0) return [];
  const parsed = JSON.parse(encoded);
  if (!Array.isArray(parsed)) throw new Error("Plugin failure set is invalid.");
  return parsed.map((failure) => pluginDiagnostic(failure.pluginId, failure.code));
}

async function readPeerPluginRuntimeStatus() {
  let url;
  const remote = process.env.OPENCLAW_PEER_PLUGIN_STATUS_URL;
  if (remote !== undefined) {
    url = new URL(remote);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error("Peer plugin status requires a verified HTTPS endpoint.");
    }
  } else {
    if (typeof process.env.APP_SERVER_URL !== "string" || !process.env.APP_SERVER_URL.startsWith("ws://")) return undefined;
    url = new URL(process.env.APP_SERVER_URL.replace(/^ws:/, "http:"));
    url.port = String(pluginRuntimeStatusPort() ?? "");
    url.pathname = PLUGIN_STATUS_PATH;
  }
  const response = await fetch(url, {
    signal: AbortSignal.timeout(CODEX_PLUGIN_RUNTIME_REQUEST_TIMEOUT_MS),
    redirect: "error",
    ...(remote === undefined ? {} : { headers: { authorization: remotePluginStatusAuthorization() } }),
  });
  if (response.status !== 200) throw new Error("Peer plugin runtime status is unavailable.");
  const status = await response.json();
  if (
    !isPlainObject(status) ||
    status.revisionId !== pluginRuntimeRevisionId() ||
    status.container !== "agent" ||
    typeof status.startupId !== "string" ||
    status.startupId.length === 0 ||
    typeof status.podUid !== "string" ||
    status.podUid.length === 0 ||
    status.phase !== "ready" ||
    !Array.isArray(status.successfulPluginIds) ||
    status.successfulPluginIds.some((pluginId) => typeof pluginId !== "string" || pluginId.length === 0) ||
    !Array.isArray(status.failures)
  ) {
    throw new Error("Peer plugin runtime status is not ready.");
  }
  if (!status.failures.every(isPluginDiagnostic)) {
    throw new Error("Peer plugin runtime status returned invalid diagnostics.");
  }
  const failures = status.failures.map((failure) => pluginDiagnostic(failure.pluginId, failure.code));
  const successfulPluginIds = [...new Set(status.successfulPluginIds)];
  if (successfulPluginIds.some((pluginId) => failures.some((failure) => failure.pluginId === pluginId))) {
    throw new Error("Peer plugin runtime status is inconsistent.");
  }
  return {
    revisionId: status.revisionId,
    container: status.container,
    startupId: status.startupId,
    podUid: status.podUid,
    phase: status.phase,
    successfulPluginIds,
    failures,
  };
}

// The Gateway may start before its Harness is ready: on a first dedicated
// deploy both are created together, and the agent Service lists the Harness
// only once it is ready. This wait has no deadline and never rejects, so a slow
// Harness cannot crash-loop the Gateway; the controller's convergence deadline
// governs a Harness that never reports. The Gateway stays unready meanwhile.
async function waitForPeerPluginRuntimeStatus() {
  let lastReportedAt;
  for (;;) {
    let reason;
    try {
      const status = await readPeerPluginRuntimeStatus();
      if (status !== undefined) return status;
      reason = "Peer plugin runtime status endpoint is not configured.";
    } catch (error) {
      reason = pluginRuntimeErrorMessage(error);
    }
    if (lastReportedAt === undefined || Date.now() - lastReportedAt >= 30_000) {
      lastReportedAt = Date.now();
      console.error("Waiting for Harness plugin runtime status: " + reason);
    }
    await pluginRuntimeDelay(250);
  }
}

function samePluginIds(left, right) {
  const leftIds = new Set(left ?? []);
  const rightIds = new Set(right ?? []);
  return leftIds.size === rightIds.size && [...leftIds].every((id) => rightIds.has(id));
}

function samePluginFailures(left, right) {
  return JSON.stringify([...(left ?? [])].sort((a, b) => a.pluginId.localeCompare(b.pluginId))) ===
    JSON.stringify([...(right ?? [])].sort((a, b) => a.pluginId.localeCompare(b.pluginId)));
}

function openClawPluginConfiguration(runtime, failures = [], base) {
  if (runtime.manifest?.kind === "openclaw") {
    return pluginRuntimeTranslator.openClawRuntimeArtifact(
      runtime.manifest.selections ?? {},
      failures,
      runtime.manifest.pluginApprovers,
      gatewayServesPublicOrigin(base),
    ).configuration;
  }
  if (runtime.manifest?.kind === "codex") {
    return pluginRuntimeTranslator.codexOpenClawConfiguration(
      runtime.manifest.selections ?? {},
      failures,
      {
        ...runtime.manifest,
        dedicatedCodex: process.env.APP_SERVER_URL !== undefined,
        baseProxyEnabled: base?.plugins?.entries?.codex?.config?.appServer?.networkProxy?.enabled === true,
      },
    );
  }
  return undefined;
}

class PluginApproverConfigurationError extends Error {
  constructor() {
    super("The selected OpenClaw gateway image cannot validate approvals.plugin.slack. Use a gateway image with Slack plugin approver support, or omit the Agent, plugin, and tool approver overrides.");
  }
}

let validatedPluginApproverConfiguration;

function validateOpenClawPluginApprovers(overlay) {
  const candidate = JSON.stringify({ approvals: overlay.approvals });
  if (candidate === validatedPluginApproverConfiguration) return;
  let directory;
  try {
    directory = pluginMkdtempSync(pluginResolve(pluginTmpdir(), "oce-plugin-approvers-"));
    const configPath = pluginResolve(directory, "openclaw.json");
    pluginWriteFileSync(configPath, candidate, { mode: 0o600 });
    // Probe only the exact generated approval policy: selected external plugins
    // may not be installed yet, so a full-config check would reject them early.
    const result = pluginSpawnSync("node", ["/app/openclaw.mjs", "config", "validate", "--json"], {
      cwd: directory,
      env: { ...process.env, OPENCLAW_CONFIG_PATH: configPath },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    if (result.error !== undefined || result.status !== 0 || JSON.parse(result.stdout)?.valid !== true) {
      throw new PluginApproverConfigurationError();
    }
    validatedPluginApproverConfiguration = candidate;
  } catch {
    throw new PluginApproverConfigurationError();
  } finally {
    if (directory !== undefined) {
      pluginRmSync(directory, { recursive: true, force: true });
    }
  }
}

function holdPluginApproverConfigurationFailure(error) {
  if (!(error instanceof PluginApproverConfigurationError)) return false;
  publishRuntimeFailure("plugin-approvers", "INCOMPATIBLE_RESPONSE");
  console.error(error.message);
  // Keep startup evidence available without launching an invalid gateway or
  // discarding the admitted policy through a restart loop.
  setInterval(() => {}, 3600000);
  return true;
}

function applyOpenClawPluginConfiguration(runtime, failures = [], options = {}) {
  const base = readOpenClawConfig();
  const overlay = openClawPluginConfiguration(runtime, failures, base);
  if (overlay === undefined) return;
  if (objectAtPath(overlay, ["approvals", "plugin", "slack"]) !== undefined) {
    const slack = objectAtPath(base, ["channels", "slack"]);
    if (slack === undefined || slack.enabled === false) {
      // Stored approver policy applies when Slack is configured. Omitting this
      // generated overlay preserves explicit deny lists in the admitted manifest.
      delete overlay.approvals.plugin.slack;
      if (Object.keys(overlay.approvals.plugin).length === 0) delete overlay.approvals.plugin;
      if (Object.keys(overlay.approvals).length === 0) delete overlay.approvals;
    } else {
      validateOpenClawPluginApprovers(overlay);
    }
  }
  // Native allow and alsoAllow are mutually exclusive. Keep grants in the
  // configured policy form so both application and verification use that form.
  if (base?.tools?.allow?.length > 0 && Array.isArray(overlay?.tools?.alsoAllow)) {
    overlay.tools.allow = overlay.tools.alsoAllow;
    delete overlay.tools.alsoAllow;
  }
  writeOpenClawConfig(mergeOpenClawPluginConfiguration(base, overlay, options));
  return overlay;
}

function assertConfigContainsOverlay(base, overlay, path) {
  if (isPlainObject(overlay)) {
    if (!isPlainObject(base)) throw new Error("OpenClaw plugin effective config is missing an object.");
    for (const [key, value] of Object.entries(overlay)) {
      assertConfigContainsOverlay(base[key], value, path === undefined ? key : path + "." + key);
    }
    return;
  }
  if (["tools.allow", "tools.alsoAllow", "tools.deny"].includes(path) && Array.isArray(base) && Array.isArray(overlay)) {
    for (const tool of overlay) {
      if (!base.includes(tool)) {
        throw new Error("OpenClaw plugin effective config does not match admitted configuration.");
      }
    }
    return;
  }
  if (JSON.stringify(base) !== JSON.stringify(overlay)) {
    throw new Error("OpenClaw plugin effective config does not match admitted configuration.");
  }
}

function assertCodexPluginRuntime(runtime) {
  if (runtime.manifest?.kind !== "codex") {
    throw new Error("Codex plugin runtime artifact kind mismatch.");
  }
  if (!isPlainObject(runtime.manifest.selections ?? {})) {
    throw new Error("Codex plugin selections are invalid.");
  }
  if ((runtime.manifest.providerTools !== undefined || runtime.manifest.egressEnrollment !== undefined) &&
      (runtime.manifest.providerTools !== "none" ||
       !isPlainObject(runtime.manifest.egressEnrollment) ||
       (runtime.manifest.egressEnrollment.inference === true &&
        (runtime.manifest.modelEndpoint?.modelProvider !== "openai-compatible" ||
         typeof runtime.manifest.modelEndpoint.baseUrl !== "string")))) {
    throw new Error("Codex protected inference profile is invalid.");
  }
}
${includeOpenClawInstaller ? OPENCLAW_PLUGIN_INSTALL_HELPERS : ""}
function pluginRuntimeDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pluginRuntimeErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function codexAppServerUrl() {
  return "ws://127.0.0.1:" + requireNonEmptyString(process.env.APP_SERVER_PORT, "Codex app-server port");
}

function codexAppServerHeaders() {
  return { Authorization: "Bearer " + requireNonEmptyString(process.env.APP_SERVER_TOKEN, "Codex app-server token") };
}

function createPluginWebSocket(url, options) {
  try {
    const WebSocketConstructor = require("ws");
    return new WebSocketConstructor(url, options);
  } catch {
    throw new Error("Codex app-server plugin runtime WebSocket client is unavailable.");
  }
}

function isJsonRpcError(value) {
  return (
    isPlainObject(value) &&
    Number.isInteger(value.code) &&
    typeof value.message === "string"
  );
}

function isAppSummary(value) {
  return (
    isPlainObject(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.name === "string" &&
    (value.needsAuth === undefined || typeof value.needsAuth === "boolean") &&
    (value.category === undefined || value.category === null || typeof value.category === "string") &&
    (value.description === undefined ||
      value.description === null ||
      typeof value.description === "string") &&
    (value.installUrl === undefined ||
      value.installUrl === null ||
      typeof value.installUrl === "string")
  );
}

function codexAppServerRequestSequence(requests, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = createPluginWebSocket(codexAppServerUrl(), { headers: codexAppServerHeaders() });
    const results = [];
    let requestIndex = 0;
    let settled = false;
    const timeout = setTimeout(() => {
      const method = requests[requestIndex]?.method ?? "unknown";
      finish(new Error("Codex app-server plugin runtime request timed out during " + method + "."));
    }, timeoutMs);

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        socket.close();
      } catch {}
      if (error) reject(error);
      else resolve(value);
    }

    function sendNext() {
      const request = requests[requestIndex];
      socket.send(JSON.stringify({ id: requestIndex + 1, method: request.method, params: request.params }));
    }

    function sendInitialized() {
      socket.send(JSON.stringify({ method: "initialized", params: {} }));
    }

    socket.on("open", sendNext);
    socket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch {
        finish(new Error("Codex app-server plugin runtime response was invalid JSON."));
        return;
      }
      if (!isPlainObject(message)) {
        finish(new Error("Codex app-server plugin runtime response was malformed."));
        return;
      }
      if (message.id !== requestIndex + 1) return;
      // Codex 0.156.0's app-server protocol uses id plus exactly one of
      // result or error; its pinned schema omits a jsonrpc response field.
      const hasResult = hasOwn(message, "result");
      const hasError = hasOwn(message, "error");
      if (hasResult === hasError) {
        finish(new Error("Codex app-server plugin runtime response was malformed."));
        return;
      }
      if (hasError) {
        const method = requests[requestIndex]?.method ?? "unknown";
        if (!isJsonRpcError(message.error)) {
          finish(new Error("Codex app-server plugin runtime response was malformed."));
          return;
        }
        finish(new CodexAppServerRequestError(method, "Codex app-server plugin runtime request failed during " + method + ": " + (message.error.message ?? "unknown error")));
        return;
      }
      results.push(message.result);
      if (requests[requestIndex]?.method === "initialize") sendInitialized();
      requestIndex += 1;
      if (requestIndex >= requests.length) {
        finish(undefined, results);
      } else {
        sendNext();
      }
    });
    socket.on("error", () => {
      finish(new Error("Codex app-server plugin runtime transport failed."));
    });
    socket.on("close", () => {
      if (!settled) finish(new Error("Codex app-server plugin runtime transport closed."));
    });
  });
}

function codexPluginInitializeParams() {
  return {
    clientInfo: {
      name: "openclaw-enterprise-plugin-runtime",
      title: "OpenClaw Enterprise Plugin Runtime",
      version: "1.0.0",
    },
    capabilities: { experimentalApi: true },
  };
}
async function codexAppServerRequest(method, params) {
  const responses = await codexAppServerRequestSequence(
    [
      {
        method: "initialize",
        params: codexPluginInitializeParams(),
      },
      { method, params },
    ],
    CODEX_PLUGIN_RUNTIME_REQUEST_TIMEOUT_MS,
  );
  return responses[1];
}

${
  localCodexPlugins
    ? ""
    : String.raw`function codexConfigPathSegment(segment) {
  requireNonEmptyString(segment, "Codex config path segment");
  return /^[A-Za-z0-9_-]+$/.test(segment) ? segment : JSON.stringify(segment);
}

function codexPluginConfigEdits(configuration) {
  return [
    ...["apps", "plugins", "remote_plugin"].map((feature) => ({
      keyPath: "features." + feature,
      mergeStrategy: "replace",
      value: configuration.features?.[feature] === true,
    })),
    // Project the complete OCE-owned policy without retaining native table entries.
    ...["apps", "plugins"].map((keyPath) => ({
      keyPath,
      mergeStrategy: "replace",
      value: configuration[keyPath],
    })),
  ];
}

async function writeCodexPluginConfiguration(configuration, request = codexAppServerRequest) {
  const effective = await readCodexPluginConfiguration(request);
  const edits = codexPluginConfigEdits(configuration);
  // Replacing a user table does not erase descendants inherited from other
  // config layers. Materialize the selection and approval policy at those keys.
  // Native requirements still apply independently; readback below remains mandatory.
  for (const [appId, actual] of Object.entries(effective?.apps ?? {})) {
    if (appId === "_default") continue;
    const app = configuration.apps?.[appId];
    const path = "apps." + codexConfigPathSegment(appId);
    if (app === undefined) {
      edits.push({ keyPath: path + ".enabled", mergeStrategy: "replace", value: false });
      continue;
    }
    if (app.enabled === false) continue;
    for (const [toolName, tool] of Object.entries(actual?.tools ?? {})) {
      for (const [field, defaultField] of [
        ["enabled", "default_tools_enabled"],
        ["approval_mode", "default_tools_approval_mode"],
      ]) {
        const expected = app.tools?.[toolName]?.[field] ?? app[defaultField];
        if (tool[field] == null || expected === undefined) continue;
        edits.push({
          keyPath: path + ".tools." + codexConfigPathSegment(toolName) + "." + field,
          mergeStrategy: "replace",
          value: expected,
        });
      }
    }
    for (const [linkId, link] of Object.entries(actual?.links ?? {})) {
      for (const field of ["default_tools_approval_mode", "approvals_reviewer"]) {
        if (link[field] == null || app[field] === undefined) continue;
        edits.push({
          keyPath: path + ".links." + codexConfigPathSegment(linkId) + "." + field,
          mergeStrategy: "replace",
          value: app[field],
        });
      }
    }
  }
  await request("config/batchWrite", {
    edits,
    reloadUserConfig: true,
  });
}

async function readCodexPluginConfiguration(request = codexAppServerRequest) {
  // Match the dedicated Harness workspace; a thread-agnostic read omits its
  // trusted .codex layers and can validate a different policy than the Agent uses.
  const response = await request("config/read", {
    cwd: process.env.OPENCLAW_WORKSPACE_DIR || "/home/node/workspace",
  });
  return response?.config;
}

function verifyCodexPluginConfiguration(configuration, effective) {
  assertConfigContainsOverlay(effective, configuration);
  for (const [id, policy] of Object.entries(effective.plugins ?? {})) {
    // Only explicit enablement overrides the verified default-off policy.
    if (id !== "_default" && !hasOwn(configuration.plugins, id) && policy?.enabled === true) {
      throw new Error("Codex effective plugins configuration enables an unselected entry; remove the native override or update the Agent selection.");
    }
  }
  for (const [appId, actual] of Object.entries(effective.apps ?? {})) {
    const app = configuration.apps?.[appId];
    if (app === undefined) {
      // An explicit app entry overrides _default.enabled. Unselected disabled
      // entries are harmless; never admit an enabled app outside the selection.
      if (actual.enabled !== false) {
        throw new Error("Codex effective app policy conflicts with the selected apps; remove the unselected enabled app.");
      }
      continue;
    }
    // Failed-only bindings are disabled by the required-field check above.
    // Their inherited defaults and tool exceptions cannot enable a disabled app.
    if (appId !== "_default" && app.enabled === false) continue;
    for (const [field, value] of Object.entries(actual)) {
      if (field === "tools" || field === "links" || value == null) continue;
      if (field === "approvals_reviewer" && app.approvals_reviewer === undefined) continue;
      // Codex serializes global category defaults as true, optional fields as
      // null, and an empty exposure list imposes no additional restriction.
      if (field === "omit_tools_from" && Array.isArray(value) && value.length === 0 && app[field] === undefined) continue;
      // Category values inherit; resolve OCE's intended defaults, not the native
      // values being checked. Explicit tool enablement still requires an exact match.
      const expected = ["destructive_enabled", "open_world_enabled"].includes(field)
        ? app[field] ?? configuration.apps?._default?.[field] ?? true
        : app[field];
      if (JSON.stringify(value) !== JSON.stringify(expected)) {
        throw new Error("Codex effective app policy conflicts at apps." + appId + "." + field + "; remove the native override or update the Agent policy.");
      }
    }
    if (appId === "_default") continue;
    // Native tables merge across layers; replacing the user app table does not
    // remove inherited tool exceptions. Null fields mean inheritance, not overrides.
    for (const [toolName, tool] of Object.entries(actual?.tools ?? {})) {
      for (const [field, defaultField] of [
        ["enabled", "default_tools_enabled"],
        ["approval_mode", "default_tools_approval_mode"],
      ]) {
        const expected = app.tools?.[toolName]?.[field] ?? app[defaultField];
        if (tool[field] != null && tool[field] !== expected) {
          throw new Error("Codex effective tool policy conflicts with the admitted " + field + "; remove the native tool override or update the Agent policy.");
        }
      }
    }
    for (const link of Object.values(actual?.links ?? {})) {
      if (link.default_tools_approval_mode != null &&
          link.default_tools_approval_mode !== app.default_tools_approval_mode) {
        throw new Error("Codex effective account policy conflicts with the admitted approval default; remove the native account override or update the Agent policy.");
      }
    }
  }
}

async function verifyCodexReviewerConfiguration(configuration, effective, request) {
  const requestedApps = Object.entries(configuration.apps ?? {})
    .filter(([, app]) => app.approvals_reviewer !== undefined);
  if (requestedApps.length === 0) return;
  const response = await request("configRequirements/read", {});
  if (!isPlainObject(response) ||
      (response.requirements !== null && !isPlainObject(response.requirements))) {
    throw new Error("Codex reviewer requirements are unavailable; use a runtime supporting configRequirements/read.");
  }
  const requirements = response.requirements ?? {};
  const allowed = requirements.allowedApprovalsReviewers;
  const requiredModels = requirements.autoReview?.requiredOnModels ?? [];
  if ((allowed != null && (!Array.isArray(allowed) || allowed.some((value) => !["user", "auto_review"].includes(value)))) ||
      !Array.isArray(requiredModels) || requiredModels.some((value) => typeof value !== "string")) {
    throw new Error("Codex reviewer requirements are invalid; verify the runtime's managed requirements.");
  }
  for (const [appId, app] of requestedApps) {
    const reviewer = app.approvals_reviewer;
    const actual = effective?.apps?.[appId];
    if (actual?.approvals_reviewer !== reviewer ||
        Object.values(actual?.links ?? {}).some((link) => link?.approvals_reviewer != null && link.approvals_reviewer !== reviewer)) {
      throw new Error("Codex effective app or account reviewer conflicts with toolDefaults.reviewer; remove the conflicting override.");
    }
    if (allowed != null && !allowed.includes(reviewer)) {
      throw new Error("Codex managed requirements forbid the requested reviewer; choose an allowed reviewer or omit the override.");
    }
    if (reviewer === "auto_review") {
      const approval = effective?.approval_policy;
      if (approval !== "on-request" && !(isPlainObject(approval) && isPlainObject(approval.granular))) {
        throw new Error("Codex automatic reviewer requires session approval on-request or granular; verify a compatible effective policy before enabling it.");
      }
    } else if (requiredModels.length > 0) {
      const model = effective?.model;
      // Native required-model matching strips one valid provider prefix.
      const slug = typeof model === "string" ? model.replace(/^[A-Za-z0-9_-]+\/([^/]*)$/, "$1") : undefined;
      if (slug === undefined || requiredModels.includes(slug)) {
        throw new Error("Codex managed model requirements prevent verifying the human reviewer; choose auto or a permitted model.");
      }
    }
  }
  // TODO: establish compatible start/resume and turn routing before claiming
  // enforcement; these checks verify startup configuration, not future turns.
}

function codexPluginSlug(plugin) {
  const registry = requireNonEmptyString(plugin.registry, "Codex plugin registry");
  const nativeId = requireNonEmptyString(plugin.nativeId, "Codex plugin native ID");
  const suffix = "@" + registry;
  return nativeId.endsWith(suffix) ? nativeId.slice(0, -suffix.length) : nativeId;
}

function codexSummaryMatchesInstall(summary, plugin) {
  const slug = codexPluginSlug(plugin);
  return summary?.id === plugin.nativeId || summary?.id === slug || summary?.name === slug;
}

function verifyCodexPluginDetail(plugin, readParams, detail) {
  const summary = detail?.plugin?.summary;
  if (summary?.installed !== true || summary?.enabled !== true) {
    throw new Error("Codex plugin was not installed and enabled before runtime readiness.");
  }
  if (detail.plugin.marketplaceName !== undefined && detail.plugin.marketplaceName !== plugin.registry) {
    throw new Error("Codex plugin installed marketplace does not match the admitted release.");
  }
  if (!codexSummaryMatchesInstall(summary, plugin) && summary.remotePluginId !== readParams.pluginName) {
    throw new Error("Codex plugin installed identity does not match the admitted release.");
  }
}

function enabledCodexSelectionIds(selections) {
  return new Set(
    Object.entries(selections ?? {})
      .filter(([, selection]) => isPlainObject(selection) && selection.enabled === true)
      .map(([pluginId]) => pluginId),
  );
}`
}

async function readCodexToolStatuses(request = codexAppServerRequest) {
  const statuses = [];
  const cursors = new Set();
  let cursor;
  // Bound startup discovery even if a server keeps returning fresh cursors.
  for (let page = 0; page < 100; page += 1) {
    const response = await request("mcpServerStatus/list", {
      detail: "toolsAndAuthOnly",
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (
      !isPlainObject(response) || !Array.isArray(response.data) ||
      (response.nextCursor !== null &&
        (typeof response.nextCursor !== "string" || response.nextCursor.trim().length === 0))
    ) {
      throw new Error("Codex tool discovery returned invalid pagination data.");
    }
    statuses.push(...response.data);
    if (response.nextCursor === null) return statuses;
    if (cursors.has(response.nextCursor)) {
      throw new Error("Codex tool discovery returned a repeated cursor.");
    }
    cursors.add(response.nextCursor);
    cursor = response.nextCursor;
  }
  throw new Error("Codex tool discovery exceeded its page limit.");
}

${
  localCodexPlugins
    ? ""
    : String.raw`async function readCodexPluginDetails(readParamsList, read = (params) => codexAppServerRequest("plugin/read", params)) {
  const details = [];
  // Bound concurrent authenticated requests and drain each batch before a
  // retry or any installation/configuration write can start.
  for (let offset = 0; offset < readParamsList.length; offset += 4) {
    const results = await Promise.allSettled(readParamsList.slice(offset, offset + 4).map(
      async (params, index) => read(params, offset + index),
    ));
    const failure = results.find((result) => result.status === "rejected");
    if (failure !== undefined) throw failure.reason;
    details.push(...results.map((result) => result.value));
  }
  return details;
}

async function searchCodexSelectionParams(selections, request, deadline) {
  const resolved = [];
  for (const selection of pluginRuntimeTranslator.codexSearchPlan(selections)) {
    let cursor;
    const seen = new Set();
    for (;;) {
      const response = await request("plugin/search", {
        ...selection.params, ...(cursor === undefined ? {} : { cursor }),
      });
      if (Date.now() >= deadline) {
        throw new Error("Codex plugin search deadline expired.");
      }
      const params = pluginRuntimeTranslator.codexReadParamsFromSearch(selection.pluginId, response);
      if (params !== undefined) {
        resolved.push(params);
        break;
      }
      if (typeof response.nextCursor !== "string" || response.nextCursor.length === 0) {
        throw new Error("Codex plugin catalog did not contain the selected plugin.");
      }
      if (seen.has(response.nextCursor)) {
        throw new Error("Codex plugin search repeated its cursor.");
      }
      cursor = response.nextCursor;
      seen.add(cursor);
    }
  }
  return resolved;
}

async function installCodexSelectionSet(selections, failures, request, deadline = Date.now() + CODEX_PLUGIN_RUNTIME_INSTALL_DEADLINE_MS) {
  if (Object.keys(selections).length === 0) return { successfulPluginIds: [], failures: [] };
  const enabledPluginIds = enabledCodexSelectionIds(selections);
  const readParamsList = await searchCodexSelectionParams(selections, request, deadline);
  const resolvedDetails = await readCodexPluginDetails(readParamsList, (params) => request("plugin/read", params));
  const failed = [...failures];
  const failedIds = pluginFailureIds(failed);
  const successfulPluginIds = [];
  const installs = pluginRuntimeTranslator.codexInstallPlan(selections, resolvedDetails);
  // Native installation reports connector auth only for enabled plugins.
  // Grant validated selections before installation; app grants still wait for revalidation.
  await request("config/batchWrite", {
    edits: [{ keyPath: "plugins", mergeStrategy: "replace", value: {
      _default: { enabled: false },
      ...Object.fromEntries(installs.map((plugin) => [plugin.nativeId, {
        enabled: enabledPluginIds.has(plugin.pluginId) && !failedIds.has(plugin.pluginId),
      }])),
    } }],
    reloadUserConfig: true,
  });
  for (const readParams of readParamsList) {
    const selectedPlugin = installs.find(
      (candidate) => candidate.remotePluginId === readParams.pluginName,
    );
    if (selectedPlugin !== undefined && !enabledPluginIds.has(selectedPlugin.pluginId)) continue;
    if (selectedPlugin !== undefined && failedIds.has(selectedPlugin.pluginId)) continue;
    let install;
    try {
      install = await request("plugin/install", readParams);
    } catch (error) {
      if (
        error instanceof CodexAppServerRequestError &&
        error.method === "plugin/install" &&
        selectedPlugin !== undefined
      ) {
        if (!pluginBestEffortEnabled()) {
          throw new PluginTerminalDiagnosticError(
            pluginDiagnostic(selectedPlugin.pluginId, "PLUGIN_INSTALL_FAILED"),
            "Codex plugin installation failed.",
          );
        }
        const diagnostic = pluginDiagnostic(selectedPlugin.pluginId, "PLUGIN_INSTALL_FAILED");
        failed.push(diagnostic);
        failedIds.add(diagnostic.pluginId);
        continue;
      }
      throw error;
    }
    if (!isPlainObject(install)) {
      throw new Error("Codex plugin installation returned invalid data.");
    }
    if (install.authPolicy !== "ON_INSTALL" && install.authPolicy !== "ON_USE") {
      throw new Error("Codex plugin installation returned invalid authentication data.");
    }
    const appsNeedingAuth = install.appsNeedingAuth;
    if (appsNeedingAuth !== undefined && !Array.isArray(appsNeedingAuth)) {
      throw new Error("Codex plugin installation returned invalid authentication data.");
    }
    if ((appsNeedingAuth ?? []).some((app) => !isAppSummary(app))) {
      throw new Error("Codex plugin installation returned invalid authentication data.");
    }
    if ((appsNeedingAuth ?? []).length > 0) {
      if (selectedPlugin !== undefined) {
        if (!pluginBestEffortEnabled()) {
          throw new PluginTerminalDiagnosticError(
            pluginDiagnostic(selectedPlugin.pluginId, "PLUGIN_AUTH_REQUIRED"),
            "Codex plugin installation requires connector authentication.",
          );
        }
        const diagnostic = pluginDiagnostic(selectedPlugin.pluginId, "PLUGIN_AUTH_REQUIRED");
        failed.push(diagnostic);
        failedIds.add(diagnostic.pluginId);
        continue;
      }
      throw new Error("Codex plugin installation requires connector authentication.");
    }
    if (selectedPlugin !== undefined) successfulPluginIds.push(selectedPlugin.pluginId);
  }
  const enabledSelections = Object.fromEntries(
    Object.entries(selections).filter(([pluginId]) => enabledPluginIds.has(pluginId) && !failedIds.has(pluginId)),
  );
  const toolStatuses = pluginRuntimeTranslator.codexNeedsToolInventory(enabledSelections)
    ? await readCodexToolStatuses(request)
    : [];
  const effectiveResolvedArtifact = pluginRuntimeTranslator.codexRuntimeArtifact(selections, resolvedDetails, failed, toolStatuses);
  const installedDetails = await readCodexPluginDetails(readParamsList, (readParams, index) => {
    const selectedPlugin = installs.find(
      (candidate) => candidate.remotePluginId === readParams.pluginName,
    );
    if (
      selectedPlugin !== undefined &&
      (failedIds.has(selectedPlugin.pluginId) || !enabledPluginIds.has(selectedPlugin.pluginId))
    ) {
      return resolvedDetails[index];
    }
    return request("plugin/read", readParams);
  });
  const installedArtifact = pluginRuntimeTranslator.codexRuntimeArtifact(selections, installedDetails, failed, toolStatuses);
  if (JSON.stringify(installedArtifact.installs) !== JSON.stringify(effectiveResolvedArtifact.installs)) {
    throw new Error("Codex plugin installed release metadata does not match startup resolution.");
  }
  if (JSON.stringify(installedArtifact.configuration) !== JSON.stringify(effectiveResolvedArtifact.configuration)) {
    throw new Error("Codex plugin installed app mapping does not match startup resolution.");
  }
  // Remote plugin/read reports catalog metadata, not cached bundle contents.
  // Recheck the admitted release and app mapping before granting apps.
  await writeCodexPluginConfiguration(effectiveResolvedArtifact.configuration, request);
  const enabledReadParams = readParamsList.filter((readParams) => installs.some(
    (plugin) => plugin.remotePluginId === readParams.pluginName &&
      !failedIds.has(plugin.pluginId) && enabledPluginIds.has(plugin.pluginId),
  ));
  const enabledDetails = await readCodexPluginDetails(enabledReadParams, (params) => request("plugin/read", params));
  for (const plugin of effectiveResolvedArtifact.installs) {
    if (failedIds.has(plugin.pluginId) || !enabledPluginIds.has(plugin.pluginId)) continue;
    const readParams = enabledReadParams.find((candidate) => candidate.pluginName === plugin.remotePluginId);
    if (readParams === undefined) {
      throw new Error("Codex plugin installed identity does not match the selected catalog entry.");
    }
    const detail = enabledDetails[enabledReadParams.indexOf(readParams)];
    verifyCodexPluginDetail(plugin, readParams, detail);
  }
  // TODO: use native effective app/tool policy introspection when available.
  // Codex 0.156 config/read omits managed app requirements applied at execution;
  // this readback verifies loaded configuration, not future thread policy.
  const effectiveConfiguration = await readCodexPluginConfiguration(request);
  await verifyCodexReviewerConfiguration(effectiveResolvedArtifact.configuration, effectiveConfiguration, request);
  verifyCodexPluginConfiguration(effectiveResolvedArtifact.configuration, effectiveConfiguration);
  return { successfulPluginIds, failures: failed };
}

// Codex serves the curated remote catalog only to ChatGPT logins and rejects an
// API-key login ("api key auth is not supported"), so retrying cannot succeed.
// Disable every enabled selection as an authentication requirement and turn the
// plugin features off instead of holding the Harness unready.
async function disableCodexSelectionsWithoutChatGptLogin(selections, failures, request) {
  const failed = [...failures];
  const failedIds = pluginFailureIds(failed);
  for (const pluginId of enabledCodexSelectionIds(selections)) {
    if (failedIds.has(pluginId)) continue;
    const diagnostic = pluginDiagnostic(pluginId, "PLUGIN_AUTH_REQUIRED");
    if (!pluginBestEffortEnabled()) {
      throw new PluginTerminalDiagnosticError(
        diagnostic,
        "Codex plugins require a ChatGPT login; API-key authentication cannot install them.",
      );
    }
    failed.push(diagnostic);
    failedIds.add(pluginId);
  }
  if (Object.keys(selections).length > 0) {
    const configuration = {
      features: { apps: false, plugins: false, remote_plugin: false },
      apps: { _default: { enabled: false } },
      plugins: { _default: { enabled: false } },
    };
    // The app-server may still be starting: retry like the ChatGPT install path.
    const deadline = Date.now() + CODEX_PLUGIN_RUNTIME_INSTALL_DEADLINE_MS;
    let lastError = new Error("Codex plugin disable deadline expired before the first attempt.");
    while (Date.now() < deadline) {
      try {
        await writeCodexPluginConfiguration(configuration, request);
        verifyCodexPluginConfiguration(configuration, await readCodexPluginConfiguration(request));
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        await pluginRuntimeDelay(250);
      }
    }
    if (lastError !== undefined) {
      const failure = new Error("Codex plugin disable did not reach readiness: " + pluginRuntimeErrorMessage(lastError));
      failure.startupCode = codexPluginStartupFailureCode(lastError);
      throw failure;
    }
  }
  return { successfulPluginIds: [], failures: failed };
}

async function installCodexPlugins(runtime, failures = [], request) {
  assertCodexPluginRuntime(runtime);
  const selections = runtime.manifest.selections ?? {};
  // The owner supplies the authenticated native session. Never fall back to
  // ambient credentials when a nonempty preparation has no valid caller.
  if (Object.keys(selections).length > 0 && typeof request !== "function") {
    throw new Error("Codex plugin preparation requires a native request caller.");
  }
  if (process.env.CODEX_LOGIN_MODE === "api_key"${skipDisabledCatalog}) {
    return disableCodexSelectionsWithoutChatGptLogin(selections, failures, request);
  }
  const deadline = Date.now() + CODEX_PLUGIN_RUNTIME_INSTALL_DEADLINE_MS;
  let lastError = new Error("Codex plugin installation deadline expired before the first attempt.");
  let result = { successfulPluginIds: [], failures };
  while (Date.now() < deadline) {
    try {
      result = await installCodexSelectionSet(selections, failures, request, deadline);
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
      await pluginRuntimeDelay(250);
    }
  }
  if (lastError !== undefined) {
    const failure = new Error("Codex plugin installation did not reach readiness: " + pluginRuntimeErrorMessage(lastError));
    failure.startupCode = codexPluginStartupFailureCode(lastError);
    throw failure;
  }
  return result;
}`
}

// A fixed cause code for remote logs; the message, which can carry native
// Codex error text, stays in local container output.
function codexPluginStartupFailureCode(error) {
  switch (pluginRuntimeErrorMessage(error)) {
    case "Codex plugin catalog did not contain the selected plugin.":
      return "PLUGIN_NOT_IN_CATALOG";
    case "Codex plugin detail did not contain the selected plugin.":
      return "PLUGIN_DETAIL_MISSING";
    default:
      return "PLUGIN_NOT_READY";
  }
}
`;
}

export const PLUGIN_RUNTIME_HELPERS = pluginRuntimeHelpers(true);

// Holds unready until an explicit restart; readiness polls never submit model calls.
// A failed probe's cause is a closed kind and a fixed token, never native output,
// provider text or a credential; the controller drops a cause outside that vocabulary.
const AUTH_PROBE_FAILURE_HELPER = String.raw`
function holdFailedAuthentication(check = "model-probe", code = "UNAVAILABLE", cause) {
  publishRuntimeFailure(check, code, cause);
  serveHeldRuntimeFailureToTransportPeer(check, code, cause);
  console.error("Harness model authentication probe failed.");
  setInterval(() => {}, 3600000);
}
function probeFailure(kind, detail) {
  return { code: "MODEL_PROBE_FAILED", cause: detail === undefined ? { kind } : { kind, detail } };
}
// The probe log line names the provider's HTTP status and a known error code read
// from its message, never the message: provider text can echo the credential.
const PROVIDER_ERROR_CODES = ["usage_limit_reached", "rate_limit_exceeded", "rate_limit_error", "insufficient_quota", "invalid_api_key", "model_not_found", "server_error", "overloaded_error"];
function providerErrorSummary(text) {
  if (typeof text !== "string") return {};
  const status = /(?:\bstatus:? |\bHTTP |^)([45][0-9]{2})\b/i.exec(text)?.[1];
  const code = PROVIDER_ERROR_CODES.find((name) => text.includes(name));
  return { ...(status && { providerStatus: Number(status) }), ...(code && { providerCode: code }) };
}
function probeExitFailure({ error, status, signal }) {
  return probeFailure("PROCESS_EXIT", /^E[A-Z0-9]{1,15}$/.test(error?.code) ? "error-" + error.code
    : Number.isInteger(status) && status > 0 && status < 1000 ? "exit-" + status
    : /^SIG[A-Z0-9]{1,10}$/.test(signal) ? "signal-" + signal : undefined);
}
`;

// The native probe disables tools and fallback and performs a bounded model turn.
// Its JSON status, not its process exit status alone, establishes provider acceptance.
//
// The probe is a whole embedded agent run. Its local work (Node and OpenClaw
// boot, SQLite session state, cleanup) took about 16 CPU-seconds on the runtime
// image, on one core however many it may use. --probe-timeout bounds OpenClaw's
// whole isolated completion, its local agent preparation included, not only the
// model turn. A fixed 30-second cap let the example 500m CPU limit starve that
// local work into MODEL_PROBE_TIMEOUT before the turn finished. The cap is now
// the 15-second timeout, 5 seconds of slack, and 45 CPU-seconds of local work at
// the container's CPU limit (cgroup cpu.max, at most one core), at most 600 s.
// A probe that reaches the cap after waiting for CPU for over a quarter of the
// time reports MODEL_PROBE_CPU_STARVED: a restart would get the same CPU. The
// same holds when OpenClaw's own timer fires first (status "timeout"), but its
// window is only the last 15 s: Node and OpenClaw boot before it start, and at
// 500m that boot alone is throttled 6-7 s of a ~24 s hung-provider probe, over a
// quarter of the whole run. So a CLI timeout is judged on its window only, from
// per-second samples a preload in the CLI takes: it is CPU starvation when over
// a quarter of the window waited for CPU and no 5 s stretch of it was idle
// (each second under a tenth waiting). A hung provider leaves the CLI idle for
// most of the window; its own local work there at the limit still read up to
// 26% waiting on a remote test VM, so the quarter alone misread 2 of 40 hung
// probes (finding 2675). Without a window reading it stays MODEL_PROBE_TIMEOUT.
// The preload (OPENCLAW_PROBE_CPU_WINDOW) samples the cgroup each second on the
// CLI's main thread with the wrapper's own cpuWaitSample and, at exit, writes
// the samples from the last one at least 15 s old, then the exit sample.
// The wait is the larger of the cgroup cpu.pressure delta (throttling and node
// contention) and the cpu.stat throttled time (throttling only), each used only
// when both of its samples are valid: on one CI VM pressure read 8x low and hid
// a starved probe as a timeout (finding 2271). throttled_usec adds up every
// CPU's throttled time (about 9x the wall time in a starved test run), so it
// is capped at the throttled periods' wall time (nr_throttled x cpu.max period).
// OpenClaw buckets provider 401/403 and invalid-key responses as "auth". Only
// that deterministic rejection fails the deployment before its deadline.
// The turn allows 256 output tokens. A reasoning model spends output tokens on
// thinking before any text; at 16 it returned none and the probe failed.
// The Gateway times its model-probe phase from wrapper start: it is the first step.
// At the cap only the probe's own process is killed; its children can still
// write into the probe directory, so removing it can fail (ENOTEMPTY). Removal
// retries briefly, then the event reports only the error code as cleanupError
// and the probe result stands: a failed cleanup must not lose it (finding 2610).
// Generated code stays compact: the Gateway program is near the exec limit.
// Only embedded Gateways probe the model in the Gateway process. Keep the exact
// program used by dedicated Gateway fingerprints and provider-owned workers.
const createProbeDirectory = 'fs.mkdtempSync(temporary + "/openclaw-auth-probe-")';
const openClawAuthProbeHelpers = (embedded: boolean) => String.raw`
${AUTH_PROBE_FAILURE_HELPER}
function probeOpenClawAuthenticationFailure() {
  const fs = require("node:fs");
  const [quota, period] = cpuCgroupFile(fs, "cpu.max").split(" ");
  const capMs = Math.min(600000, OPENCLAW_PROBE_TIMEOUT_MS + 5000 + Math.ceil(45000 / Math.min(1, quota / period || 1)));
  const before = cpuWaitSample(fs);
  const cleanup = {};
  let code = runOpenClawAuthenticationProbe(fs, capMs, cleanup), cause, provider;
  if (typeof code === "object") ({ code, cause, ...provider } = code);
  const { elapsedMs, cpuWaitMs, pressureWaitMs, throttledWaitMs } = cpuWaitBetween(before, cpuWaitSample(fs));
  if (code === "CAP") code = cpuStarved(elapsedMs, cpuWaitMs);
  console.error(JSON.stringify({ event: "openclaw.model_probe", elapsedMs, capMs, cpuWaitMs, pressureWaitMs, throttledWaitMs, code: code ?? "READY", cause, ...provider, ...cleanup }));
  return code === undefined ? undefined : { code, cause };
}

// The full probe needs 10-20 s of local work before its model request. A
// rejected credential is found first with one empty request to the default
// endpoint, sent with the credential exactly as OpenClaw sends it: the provider
// authenticates before validating, so only 401 means rejection. Anything else
// (400, an error, the 10 s limit) proves nothing and the full probe decides,
// so acceptance still needs a real model turn. A configured endpoint, API,
// headers or request option other than allowPrivateNetwork, a model whose API or
// endpoint differs from the provider's, or an Anthropic setup token, skips this
// request. The request goes to the
// path of the configured API: a key may be scoped to one endpoint, and OpenAI
// answers 401 for a missing scope. A 401 is classified from the provider's error
// code and a few fixed OpenAI and Anthropic phrases into a closed vocabulary (the
// body itself is never kept): "missing_api_key" means the request arrived without
// a usable credential (OpenAI answers "Missing bearer or basic authentication in
// header", code null, to an absent, empty, schemeless or duplicated Authorization
// header), which under a Sandbox provider points at the credential proxy rather
// than the key. "responseHeaderMarker" reports which response header names were
// seen, never their values, and never names the provider (the log omits it):
// "provider-like" (OpenAI's x-request-id plus an openai-* or x-openai-* header, or
// Anthropic's request-id plus x-should-retry), "openshell-policy" (the
// X-OpenShell-Policy header the OpenShell supervisor stamps on its own answers,
// today 403/502), "mixed" (both) or "none". It is an observation, not an origin:
// the relay forwards an upstream 401 with its headers intact. "bodyShape" names the
// 401 body's form ("json-error-code", "json-error-no-code": an error object with or
// without a non-null code, "json-no-error", "non-json" or "empty"; absent if the
// body could not be read); "providerErrorCode" and
// "providerErrorType" carry error.code and error.type only when they are in the
// closed sets below, else "other". The child alone reads the body and writes only
// those tokens to stdout; the parent keeps a token only if it is in the same sets,
// so message text, header values and the body never leave the child.
const UPFRONT_ENDPOINTS = {
  openai: ["https://api.openai.com/v1", { "openai-responses": "/responses", "openai-completions": "/chat/completions" }, (key) => ({ authorization: "Bearer " + key })],
  anthropic: ["https://api.anthropic.com", { "anthropic-messages": "/v1/messages" }, (key) => !key.startsWith("sk-ant-oat") && { "x-api-key": key, "anthropic-version": "2023-06-01" }],
};
const UPFRONT_REJECTION_CODES = { 4: "invalid_api_key", 5: "missing_api_key", 6: "insufficient_permissions" };
const UPFRONT_HEADER_MARKERS = { 0: "none", 10: "provider-like", 20: "openshell-policy", 30: "mixed" };
const UPFRONT_BODY_SHAPES = ["json-error-code", "json-error-no-code", "json-no-error", "non-json", "empty"];
const UPFRONT_ERROR_CODES = ["invalid_api_key", "insufficient_permissions", "invalid_organization", "mismatched_organization", "no_organization", "invalid_project", "mismatched_project", "account_deactivated", "deactivated_workspace", "ip_not_authorized"];
const UPFRONT_ERROR_TYPES = ["invalid_request_error", "authentication_error", "permission_error"];
const upfrontToken = (name, value, names) => (names.includes(value) ? { [name]: value } : {});
function credentialRejectedUpfront(provider, fragment, key, stage) {
  fragment ??= {};
  const [base, paths, authorize] = UPFRONT_ENDPOINTS[provider] ?? [];
  const headers = authorize?.(key.trim());
  const api = fragment.api ?? Object.keys(paths ?? {})[0];
  if (!headers || Object.keys(fragment).some((name) => !["baseUrl", "api", "models", "request"].includes(name)) ||
    Object.keys(fragment.request ?? {}).some((name) => name !== "allowPrivateNetwork") ||
    String(fragment.baseUrl ?? base).replace(/\/+$/, "") !== base || !Object.hasOwn(paths, api) ||
    JSON.stringify(fragment.models ?? []).includes('"headers"') ||
    (Array.isArray(fragment.models) && fragment.models.some((model) => (model?.api !== undefined && model.api !== api) || model?.baseUrl !== undefined))) return false;
  const path = paths[api];
  stage("preflight");
  // The exit status is a 401's header marker (0, 10, 20 or 30) plus its class (3:
  // unclassified, 4-6: the codes above); anything else proves nothing.
  const { status, stdout } = require("node:child_process").spawnSync(process.execPath, ["-e",
    'fetch(process.env.U,{method:"POST",headers:JSON.parse(process.env.H),body:"{}",signal:AbortSignal.timeout(8000)}).then(async(r)=>{if(r.status!==401)process.exit(0);const n=[...r.headers.keys()],p=(r.headers.has("x-request-id")&&n.some((k)=>/^(x-)?openai-/.test(k)))||(r.headers.has("request-id")&&r.headers.has("x-should-retry")),o=r.headers.has("x-openshell-policy"),s=o?(p?30:20):p?10:0;let t,e,b="";try{t=await r.text()}catch{}if(typeof t==="string")if(!t.trim())b="empty";else try{const j=JSON.parse(t);b="json-no-error";if(j?.error&&typeof j.error==="object"&&!Array.isArray(j.error)){e=j.error;b=e.code==null?"json-error-no-code":"json-error-code"}}catch{b="non-json"}const c=e?.code,m=typeof e?.message==="string"?e.message:"",k=(x,l)=>x==null?"":JSON.parse(l).includes(x)?x:"other";try{require("node:fs").writeSync(1,JSON.stringify([b,k(c,process.env.C),k(e?.type,process.env.T)]))}catch{}process.exit(s+(c==="invalid_api_key"||/invalid x-api-key/i.test(m)?4:/didn.t provide an api key|no api key provided|x-api-key header is required|missing bearer or basic authentication/i.test(m)?5:c==="insufficient_permissions"||/insufficient permissions|missing scopes/i.test(m)?6:3))},()=>process.exit(0))',
  ], {
    env: { U: base + path, H: JSON.stringify({ ...headers, "content-type": "application/json" }), C: JSON.stringify(UPFRONT_ERROR_CODES), T: JSON.stringify(UPFRONT_ERROR_TYPES), NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, SSL_CERT_FILE: process.env.SSL_CERT_FILE },
    stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 1024, timeout: 10000, killSignal: "SIGKILL",
  });
  if (!Number.isInteger(status)) return false;
  const rejection = status % 10;
  const marker = UPFRONT_HEADER_MARKERS[status - rejection];
  if (!(rejection >= 3 && rejection <= 6) || marker === undefined) return false;
  let tokens;
  try { tokens = JSON.parse(stdout); } catch {}
  const [bodyShape, errorCode, errorType] = Array.isArray(tokens) ? tokens : [];
  return { providerStatus: 401, responseHeaderMarker: marker, ...(UPFRONT_REJECTION_CODES[rejection] === undefined ? {} : { providerCode: UPFRONT_REJECTION_CODES[rejection] }),
    ...upfrontToken("bodyShape", bodyShape, UPFRONT_BODY_SHAPES), ...upfrontToken("providerErrorCode", errorCode, [...UPFRONT_ERROR_CODES, "other"]), ...upfrontToken("providerErrorType", errorType, [...UPFRONT_ERROR_TYPES, "other"]) };
}

function cpuCgroupFile(fs, name) { try { return fs.readFileSync("/sys/fs/cgroup/" + name, "utf8"); } catch { return ""; } }
function cpuWaitSample(fs) {
  const period = cpuCgroupFile(fs, "cpu.max").split(" ")[1], stat = cpuCgroupFile(fs, "cpu.stat");
  return [Date.now(), ...[/^some .*total=(\d+)/m.exec(cpuCgroupFile(fs, "cpu.pressure")), /throttled_usec (\d+)/.exec(stat), /nr_throttled (\d+)/.exec(stat)].map((m, i) => (m?.[1] * (i === 2 ? period : 1)) / 1000)];
}
function cpuWaitBetween(before, after) {
  const [elapsedMs, pressure, throttled, periods] = after.map((total, i) => { const wait = total - before[i]; return Number.isFinite(total) && Number.isFinite(before[i]) && wait >= 0 ? wait : NaN; });
  const pressureWaitMs = Math.round(pressure), throttledWaitMs = Math.round(Math.min(throttled, periods));
  const waits = [pressureWaitMs, throttledWaitMs].filter(Number.isFinite);
  return { elapsedMs, cpuWaitMs: waits.length ? Math.max(...waits) : NaN, pressureWaitMs, throttledWaitMs };
}
const cpuStarved = (elapsedMs, cpuWaitMs) => (cpuWaitMs > elapsedMs / 4 ? "MODEL_PROBE_CPU_STARVED" : "MODEL_PROBE_TIMEOUT");
const OPENCLAW_PROBE_TIMEOUT_MS = 15000;
const OPENCLAW_PROBE_CPU_WINDOW = (file) => "try{if(require(\"node:worker_threads\").isMainThread){const fs=require(\"node:fs\");" + cpuCgroupFile + cpuWaitSample +
  "const a=[cpuWaitSample(fs)];setInterval(()=>a.push(cpuWaitSample(fs)),1000).unref();process.on(\"exit\",()=>{try{const e=cpuWaitSample(fs);fs.writeFileSync(" +
  JSON.stringify(file) + ",JSON.stringify([...a.slice(Math.max(0,a.findLastIndex((s)=>s[0]<=e[0]-" + OPENCLAW_PROBE_TIMEOUT_MS + "))),e]))}catch{}})}}catch{}";
function cpuWindowFailure(samples) {
  const window = cpuWaitBetween(samples[0], samples.at(-1));
  let idleMs = 0, stretchMs = 0;
  for (let i = 1; i < samples.length; i++) {
    const step = cpuWaitBetween(samples[i - 1], samples[i]);
    stretchMs = step.cpuWaitMs <= step.elapsedMs / 10 ? stretchMs + step.elapsedMs : 0;
    idleMs = Math.max(idleMs, stretchMs);
  }
  return { code: idleMs < 5000 ? cpuStarved(window.elapsedMs, window.cpuWaitMs) : "MODEL_PROBE_TIMEOUT", timeoutWindowMs: window.elapsedMs, timeoutWindowCpuWaitMs: window.cpuWaitMs, timeoutWindowIdleMs: idleMs };
}

function runOpenClawAuthenticationProbe(fs, capMs, cleanup) {
  const stageStartedAt = Date.now();
  const stage = (stage) => console.error(JSON.stringify({ event: "openclaw.model_probe_stage", stage, elapsedMs: Date.now() - stageStartedAt, capMs }));
  stage("prepare");
  const { spawnSync } = require("node:child_process");
  const temporary = (process.env.TMPDIR || "/tmp").replace(/\/+$/, "");
  ${
    embedded
      ? `let directory;
  try {
    directory = ${createProbeDirectory};
  } catch {
    return probeFailure("WRAPPER_ERROR");
  }`
      : `const directory = ${createProbeDirectory};`
  }
  try {
    const model = process.env.OPENCLAW_HARNESS_MODEL;
    const provider = process.env.OPENCLAW_HARNESS_PROVIDER;
    const credentialEnvironment = process.env.OPENCLAW_HARNESS_CREDENTIAL_ENV;
    if (typeof provider !== "string" || typeof credentialEnvironment !== "string" ||
      typeof model !== "string" || !model.startsWith(provider + "/") ||
      !process.env[credentialEnvironment]?.trim()) return "UNAVAILABLE";
    const configuration = JSON.parse(process.env.OPENCLAW_HARNESS_PROBE_CONFIG);
    if (configuration.agents?.defaults?.model !== model) return "UNAVAILABLE";
    const rejected = credentialRejectedUpfront(provider, configuration.models?.providers?.[provider], process.env[credentialEnvironment], stage);
    if (rejected !== false) return { code: "AUTHENTICATION_FAILED", ...rejected };
    configuration.agents.defaults.workspace = directory + "/workspace";
    fs.mkdirSync(directory + "/workspace", { mode: 0o700 });
    const configPath = directory + "/openclaw.json";
    fs.writeFileSync(configPath, JSON.stringify(configuration), { mode: 0o600 });
    const windowPath = directory + "/cpu-window.json";
    fs.writeFileSync(directory + "/cpu-window.cjs", OPENCLAW_PROBE_CPU_WINDOW(windowPath), { mode: 0o600 });
    stage("spawn");
    const result = spawnSync("node", [
      "--require", directory + "/cpu-window.cjs",
      "/app/openclaw.mjs", "models", "status", "--json", "--probe",
      "--probe-provider", provider, "--probe-concurrency", "1",
      "--probe-timeout", String(OPENCLAW_PROBE_TIMEOUT_MS), "--probe-max-tokens", "256",
    ], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        TMPDIR: directory,
        OPENCLAW_STATE_DIR: directory + "/state",
        OPENCLAW_CONFIG_PATH: configPath,
        NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
        NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
        SSL_CERT_FILE: process.env.SSL_CERT_FILE,
        [credentialEnvironment]: process.env[credentialEnvironment],
      },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout: capMs, killSignal: "SIGKILL", maxBuffer: 262144,
    });
    stage("returned");
    if (result.error?.code === "ETIMEDOUT") return "CAP";
    if (result.status !== 0 || result.error) return probeExitFailure(result);
    let output;
    try { output = JSON.parse(result.stdout); } catch { return probeFailure("INVALID_OUTPUT", "json"); }
    const results = output?.auth?.probes?.results;
    // Configured custom-provider env references are reported by native OpenClaw as
    // models.json; built-in ambient credentials retain the env source requirement.
    const source = credentialEnvironment === "OCE_MODEL_API_KEY" ? "models.json" : "env";
    if (!Array.isArray(results) || results.length !== 1 ||
      results[0]?.provider !== provider || results[0].model !== model ||
      results[0].source !== source) return probeFailure("INVALID_OUTPUT", "shape");
    const status = results[0].status;
    if (status === "ok") return undefined;
    if (status === "auth") return "AUTHENTICATION_FAILED";
    if (status === "timeout") {
      try { return cpuWindowFailure(JSON.parse(fs.readFileSync(windowPath, "utf8"))); } catch { return "MODEL_PROBE_TIMEOUT"; }
    }
    return { ...probeFailure("PROBE_STATUS", ["format", "rate_limit", "billing", "unknown", "no_model"].includes(status) ? status : "other"), ...providerErrorSummary(results[0].error) };
  } catch {
    return probeFailure("WRAPPER_ERROR");
  } finally {
    stage("cleanup");
    try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
    catch (error) { cleanup.cleanupError = /^E[A-Z0-9]{1,15}$/.test(error?.code) ? error.code : "other"; }
    stage("complete");
  }
}
`;

const WORKSPACE_ASSET_HELPERS = String.raw`
const { cpSync, existsSync, lstatSync, readdirSync, symlinkSync } = require("node:fs");
const runtimeHomeDirectory = process.env.HOME || "/home/node";
if (!runtimeHomeDirectory.startsWith("/")) {
  throw new Error("The runtime HOME must be an absolute path.");
}
const runtimeAssetsDirectory = runtimeHomeDirectory + "/openclaw-runtime-assets";
const runtimeOpenClawDirectory = runtimeHomeDirectory + "/.openclaw";

function clearDirectoryContents(directory) {
  mkdirSync(directory, { recursive: true });
  for (const entry of readdirSync(directory)) {
    rmSync(join(directory, entry), { recursive: true, force: true });
  }
}

function publishImageTree(source, destination, required) {
  if (!existsSync(source)) {
    if (required) {
      throw new Error("Required runtime asset tree is missing: " + source);
    }
    clearDirectoryContents(destination);
    return;
  }
  if (!lstatSync(source).isDirectory()) {
    throw new Error("Runtime asset tree is not a directory: " + source);
  }
  if (required && readdirSync(source).length === 0) {
    throw new Error("Required runtime asset tree is empty: " + source);
  }
  mkdirSync(runtimeAssetsDirectory, { recursive: true });
  clearDirectoryContents(destination);
  cpSync(source, destination, { recursive: true });
}

function initializeRuntimeAssets() {
  publishImageTree("/app/skills", runtimeAssetsDirectory + "/bundled-skills", true);
  publishImageTree("/app/custodian-skills", runtimeAssetsDirectory + "/custodian-skills", false);
  publishImageTree("/app/plugin-skills", runtimeAssetsDirectory + "/plugin-skills", false);
  process.env.OPENCLAW_BUNDLED_SKILLS_DIR = runtimeAssetsDirectory + "/bundled-skills";
}

function publishAgentPluginSkillPath() {
  mkdirSync(runtimeOpenClawDirectory, { recursive: true });
  rmSync(runtimeOpenClawDirectory + "/plugin-skills", { recursive: true, force: true });
  symlinkSync(runtimeAssetsDirectory + "/plugin-skills", runtimeOpenClawDirectory + "/plugin-skills", "dir");
}

`;

export const GATEWAY_RUNTIME_ENTRYPOINT = gatewayRuntimeEntrypoint(false, "embedded");

type GatewayWorkspaceNodeProfile =
  | {
      readonly kind: "inspected-dedicated-codex";
      readonly revisionId: string;
      readonly bindingPath: string;
    }
  | { readonly kind: "inspected-dedicated-openclaw"; readonly revisionId: string };

function inspectedWorkspaceNodeRuntime(profile: GatewayWorkspaceNodeProfile): string {
  const nativeWorker = profile.kind === "inspected-dedicated-openclaw";
  return String.raw`
const inspectedWorkspaceNode = ${JSON.stringify(profile)};

function requireInspectedWorkspaceNodeLaunch(initialConfigPath) {
  if (
    ${
      nativeWorker
        ? 'process.env.APP_SERVER_URL !== undefined || process.env.OPENCLAW_NATIVE_WORKER_PROFILE !== "dedicated-native" || workspaceNodeBindingPath !== undefined || (process.env.OPENCLAW_WORKSPACE_NODE_ID !== undefined && !/^[a-f0-9]{64}$/u.test(process.env.OPENCLAW_WORKSPACE_NODE_ID)) ||'
        : "!process.env.APP_SERVER_URL || process.env.OPENCLAW_NATIVE_WORKER_PROFILE !== undefined || process.env.OPENCLAW_WORKSPACE_NODE_ID !== undefined || workspaceNodeBindingPath !== inspectedWorkspaceNode.bindingPath ||"
    }
    process.env.OPENCLAW_AGENT_REVISION_ID !== inspectedWorkspaceNode.revisionId ||
    initialConfigPath !== "/etc/openclaw/openclaw.json"
  ) {
    throw new Error("Inspected workspace replies require the admitted dedicated Harness launch and revision-owned node binding.");
  }
}

function configureInspectedWorkspacePairing(config) {
  const gateway = config.gateway ??= {};
  const nodes = gateway.nodes ??= {};
  const pairing = nodes.pairing === undefined ? (nodes.pairing = {}) : nodes.pairing;
  if (
    !isPlainObject(pairing) ||
    (pairing.autoApproveLocal !== undefined && pairing.autoApproveLocal !== false) ||
    (pairing.sshVerify !== undefined && pairing.sshVerify !== false) ||
    (pairing.autoApproveCidrs !== undefined &&
      (!Array.isArray(pairing.autoApproveCidrs) || pairing.autoApproveCidrs.length > 0))
  ) {
    throw new Error("Inspected workspace node pairing requires explicit approval or a node-only setup code.");
  }
  // Both implicit approval paths default on in OpenClaw. Setup-code pairing
  // and saved device-token authentication have independent admission paths.
  pairing.autoApproveLocal = false;
  pairing.sshVerify = false;
}

function requireInspectedFileTransferPolicy(fileConfig, workspaceNodeId, remoteRoot) {
  if (fileConfig === undefined) return;
  const nodes = fileConfig?.nodes;
  const workspaces = fileConfig?.workspaces;
  if (
    !isPlainObject(fileConfig) ||
    (nodes !== undefined && (!isPlainObject(nodes) || hasOwn(nodes, "*"))) ||
    (workspaces !== undefined && !isPlainObject(workspaces))
  ) {
    throw new Error("Inspected workspace replies require an exact File Transfer node policy.");
  }
  // Before the controller supplies the authenticated binding, only a new
  // workspace may bootstrap. Existing rights could otherwise dispatch on the
  // inspected connection before its reply bounds are configured.
  if (!workspaceNodeId &&
      (Object.keys(nodes ?? {}).length > 0 || Object.keys(workspaces ?? {}).length > 0)) {
    throw new Error("Existing File Transfer policies require the enrolled inspected node binding before startup.");
  }
  if (workspaces && hasOwn(workspaces, "main")) {
    const main = workspaces.main;
    if (!workspaceNodeId || !isPlainObject(main) ||
        main.nodeId !== workspaceNodeId || main.remoteRoot !== remoteRoot) {
      throw new Error("The configured workspace conflicts with the enrolled inspected node.");
    }
  }
  for (const [nodeId, policy] of Object.entries(nodes ?? {})) {
    if (!isPlainObject(policy) ||
        (policy.boundedReplies !== undefined && typeof policy.boundedReplies !== "boolean") ||
        (nodeId !== workspaceNodeId && policy.boundedReplies === true) ||
        (nodeId === workspaceNodeId && policy.boundedReplies === false)) {
      throw new Error("The File Transfer reply profile conflicts with the enrolled inspected node.");
    }
  }
  if (workspaceNodeId && (!nodes || !hasOwn(nodes, workspaceNodeId))) {
    // Bootstrap defaults are for a new policy only. A new exact entry could
    // shadow a display-name rule or override previously configured denials.
    if (nodes !== undefined || workspaces !== undefined ||
        fileConfig.literalGrants !== undefined || fileConfig.pendingReapprovals !== undefined) {
      throw new Error("The enrolled inspected node has no exact File Transfer policy in the configured node map.");
    }
  }
  if (fileConfig.policyVersion !== 2 &&
      (fileConfig.policyVersion !== undefined || nodes !== undefined ||
       fileConfig.literalGrants !== undefined || fileConfig.pendingReapprovals !== undefined)) {
    throw new Error("Review existing File Transfer approvals before selecting inspected workspace replies.");
  }
}
`;
}

function gatewayExtensionRuntime(ids: readonly string[], systemPrompt: boolean): string {
  return String.raw`
const gatewayExtensionIds = ${JSON.stringify(ids)};
const gatewayExtensionConflict = ${gatewayExtensionConflict.toString()};
const extensionDirectory = (id) => ${JSON.stringify(EXTENSION_ROOT)} + "/" + id;

function configureGatewayExtensions(config, initialConfigPath) {
  // A restart in this Pod can encounter the entries the previous launcher wrote.
  const retained = initialConfigPath === writableOpenClawConfigPath();${
    systemPrompt
      ? String.raw`
  // Only this launch profile admits the prompt image path. Do not change
  // the conflict function embedded in older revisions' frozen commands.
  const checked = cloneJson(config);
  if (checked.plugins?.load?.paths) {
    checked.plugins.load.paths = checked.plugins.load.paths.filter((path) => path !== ${JSON.stringify(SYSTEM_PROMPT_PATH)});
  }`
      : ""
  }
  if (gatewayExtensionConflict(${systemPrompt ? "checked" : "config"}, gatewayExtensionIds, retained, ${JSON.stringify(ids.length ? reservedGatewayPluginIds(ids, systemPrompt) : [])})) {
    throw new Error("The Gateway configuration conflicts with a Platform extension.");
  }
  const plugins = config.plugins ??= {};
  const entries = plugins.entries ??= {};
  for (const id of gatewayExtensionIds) entries[id] = { enabled: true };
  const load = plugins.load ??= {};
  load.paths = [...new Set([...(load.paths ?? []), ...gatewayExtensionIds.map(extensionDirectory)])];
  if (Array.isArray(plugins.allow) && plugins.allow.some((id) => id.trim())) {
    plugins.allow = [...new Set([...plugins.allow, ...gatewayExtensionIds])];
  }
}

// The live Gateway reports activation but omits source paths. Check OpenClaw's
// own discovery result once per launch, before the new Gateway runs any module.
function verifyGatewayExtensionPaths() {
  const result = pluginSpawnSync("node", ["/app/openclaw.mjs", "plugins", "list", "--enabled", "--json"], {
    env: { ...process.env, OPENCLAW_CONFIG_READONLY: "1" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
  });
  let plugins;
  if (result.status === 0 && !result.error) {
    try { plugins = JSON.parse(result.stdout)?.plugins; } catch {}
  }${systemPrompt ? "\n  verifySystemPrompt(plugins);" : ""}
  for (const id of gatewayExtensionIds) {
    const selected = Array.isArray(plugins) ? plugins.filter((entry) => entry?.id === id) : [];
    const directory = extensionDirectory(id);
    if (selected.length !== 1 || selected[0].origin !== "config" ||
        selected[0].rootDir !== directory || selected[0].source !== directory + "/index.mjs") {
      throw new Error("OpenClaw could not resolve the staged Platform extension " + id + ".");
    }
  }
}

function gatewayExtensionsActive(registry) {
  return Number.isSafeInteger(registry.generation) && ${systemPrompt ? JSON.stringify([...ids, SYSTEM_PROMPT_ID]) : "gatewayExtensionIds"}.every((id) => {
    const plugin = registry.plugins.find((entry) => entry?.id === id);
    return plugin?.origin === "config" && plugin.runtime?.state === "active" && !plugin.runtime.error;
  });
}

let gatewayExtensionsReady;${systemPrompt ? systemPromptVerification() : ""}
`;
}

// The Gateway registry reports activation but omits hook names. Ask the CLI to
// load only the image plugin after verifying discovery, before starting the Gateway.
function systemPromptVerification(): string {
  return String.raw`
function verifySystemPrompt(plugins) {
  const id = ${JSON.stringify(SYSTEM_PROMPT_ID)};
  const directory = ${JSON.stringify(SYSTEM_PROMPT_PATH)};
  const refuse = () => {
    throw new GatewayConfigurationError([{
      path: "plugins.entries." + id,
      message: "invalid config: The trusted image plugin must register before_prompt_build with conversation access and prompt modification.",
    }]);
  };
  const selected = Array.isArray(plugins) ? plugins.filter((entry) => entry?.id === id) : [];
  const entry = readOpenClawConfig().plugins?.entries?.[id];
  if (selected.length !== 1 || selected[0].origin !== "config" ||
      selected[0].rootDir !== directory || selected[0].source !== directory + "/index.mjs" ||
      entry?.enabled !== true || entry.hooks?.allowConversationAccess !== true ||
      entry.hooks?.allowPromptModification !== true) refuse();
  const { realpathSync, statSync } = require("node:fs");
  for (const path of [directory, directory + "/index.mjs", directory + "/package.json", directory + "/openclaw.plugin.json"]) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat || stat.uid !== 0 || (stat.mode & 0o222) !== 0 || realpathSync(path) !== path) refuse();
  }
  const result = pluginSpawnSync("node", ["/app/openclaw.mjs", "plugins", "inspect", id, "--runtime", "--json"], {
    env: { ...process.env, OPENCLAW_CONFIG_READONLY: "1" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
  });
  let report;
  if (result.status === 0 && !result.error) {
    try { report = JSON.parse(result.stdout); } catch {}
  }
  if (report?.plugin?.id !== id || report.plugin.status !== "loaded" ||
      report.plugin.source !== directory + "/index.mjs" ||
      !Array.isArray(report.typedHooks) ||
      report.typedHooks.filter((hook) => hook.name === "before_prompt_build").length !== 1) refuse();
}
`;
}

export function gatewayRuntimeEntrypoint(
  managedMode: boolean,
  profile?: GatewayWorkspaceNodeProfile | "embedded",
  extensionIds: readonly string[] = [],
  systemPrompt = false,
): string {
  const workspaceNodeProfile = profile === "embedded" ? undefined : profile;
  if (
    workspaceNodeProfile !== undefined &&
    (!managedMode ||
      (workspaceNodeProfile.kind !== "inspected-dedicated-codex" &&
        workspaceNodeProfile.kind !== "inspected-dedicated-openclaw") ||
      !workspaceNodeProfile.revisionId ||
      (workspaceNodeProfile.kind === "inspected-dedicated-codex" &&
        !workspaceNodeProfile.bindingPath.startsWith("/")))
  ) {
    throw new Error("Invalid inspected workspace node launch profile.");
  }
  // Stored revisions replay the exact legacy program, including its status and binding poll.
  const inspected = workspaceNodeProfile !== undefined;
  const extensions = extensionIds.length > 0;
  const checkRegistry = extensions || systemPrompt;
  const trackBinding = inspected || checkRegistry;
  return String.raw`
const { accessSync, constants: fsConstants, mkdirSync, rmSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { spawn } = require("node:child_process");

// OCE upgrades this runtime by rolling out a selected image.
process.env.OPENCLAW_NO_AUTO_UPDATE = "1";

// Kubernetes Compute fails a crash-looping Gateway on the consecutive unexplained exits of
// its container (finding 3041), which the kubelet does not keep. The wrapper counts them in
// /tmp, the Pod's runtime-temporary emptyDir, which outlives a container restart but not the
// Pod, and states the count in the termination message the kubelet records at exit. Each
// start counts its own exit in advance, so an exit the wrapper never sees (an out-of-memory
// kill) counts too; readiness counts from 1 again, and a deliberate restart (exit 75) clears
// the count and states its reason instead. Only Kubernetes creates the termination log.
const TERMINATION_LOG_PATH = "/dev/termination-log";
const UNEXPLAINED_EXITS_PATH = "/tmp/.oce-unexplained-exits";
const countsUnexplainedExits = (() => {
  try {
    return require("node:fs").existsSync(TERMINATION_LOG_PATH);
  } catch {
    return false;
  }
})();
// Set once readiness or a deliberate restart has set the count for this instance's exit.
let unexplainedExitsSettled = false;

function writeTerminationMessage(message) {
  if (!countsUnexplainedExits) return;
  try {
    require("node:fs").writeFileSync(TERMINATION_LOG_PATH, message);
  } catch {}
}

// A count that cannot be saved only lowers the next start's count. The count is replaced
// whole, so an exit during the write leaves the previous count, not a torn one.
function countUnexplainedExits(count) {
  if (!countsUnexplainedExits) return;
  const fs = require("node:fs");
  const pending = UNEXPLAINED_EXITS_PATH + ".pending";
  try {
    fs.writeFileSync(pending, String(count));
    fs.renameSync(pending, UNEXPLAINED_EXITS_PATH);
  } catch {
    try {
      fs.rmSync(pending, { force: true });
    } catch {}
  }
  writeTerminationMessage(${JSON.stringify(UNEXPLAINED_EXITS_MESSAGE)} + count);
}

if (countsUnexplainedExits) {
  let previous = 0;
  try {
    const saved = String(require("node:fs").readFileSync(UNEXPLAINED_EXITS_PATH, "utf8")).trim();
    if (/^[0-9]{1,6}$/.test(saved)) previous = Number(saved);
  } catch {}
  countUnexplainedExits(previous + 1);
}

${pluginRuntimeHelpers(true, true, trackBinding)}${checkRegistry ? gatewayExtensionRuntime(extensionIds, systemPrompt) : ""}
${managedInstallHelpers("gateway", true)}
${GATEWAY_TOOL_POLICY_RUNTIME}
${WORKSPACE_ASSET_HELPERS}
${openClawAuthProbeHelpers(profile === "embedded")}
${startupPhaseHelper("gateway")}
${openClawStateMigrationHelper("Gateway", "restart the Pod", { releaseExitedState: true })}
${OPENCLAW_CONFIG_ISSUE_HELPER}
${EXITED_OPENCLAW_STATE_RELEASE}
${OPENCLAW_STATE_LOCK_INSPECTION}

function nativeGatewayAnswers(path) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (ready) => {
      if (settled) return;
      settled = true;
      resolve(ready);
    };
    const request = pluginHttpGet(
      {
        host: "127.0.0.1",
        port: requireNonEmptyString(process.env.OPENCLAW_GATEWAY_PORT, "Gateway port"),
        path,
        timeout: 2_000,
      },
      (response) => {
        response.resume();
        settle(response.statusCode === 200);
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => settle(false));
  });
}

// Whether a native Gateway this wrapper started has answered its /readyz, which the
// kubelet's readiness probe asks every 2 s. Until one has, an exit may be OpenClaw refusing
// its configuration at startup.
let gatewayServed = false;

// OpenClaw's /readyz admits a Gateway whose agent databases are still in
// background startup inspection, and a chat turn then gets HTTP 500 until it
// finishes (19.6 s after start in finding 2185). /startupz stays 503 until
// every agent's inspection settles; /readyz adds channel, state database,
// failed agent database and plugin reload health.
async function gatewayRuntimeReady() {
  if (pluginRuntimeStatusPort() !== undefined && pluginStatusReport.phase !== "ready") {
    return false;
  }
  const answers = await Promise.all([nativeGatewayAnswers("/startupz"), nativeGatewayAnswers("/readyz")]);
  if (answers[1]) gatewayServed = true;
  const ready = answers.every((answer) => answer)${checkRegistry ? " && await gatewayExtensionsReady?.() === true" : ""};
  if (ready && !unexplainedExitsSettled) {
    // Earlier exits no longer make a crash loop; this instance's own exit would be the first.
    unexplainedExitsSettled = true;
    countUnexplainedExits(1);
  }
  return ready;
}

startPluginRuntimeStatusServer(gatewayRuntimeReady);

// A respawn for a changed Harness peer bounds its retries and falls back to a
// container restart when the peer keeps changing.
const GATEWAY_RESPAWN_ATTEMPTS = 3;
const GATEWAY_RESPAWN_LIMIT = 5;
const GATEWAY_RESPAWN_WINDOW_MS = 10 * 60_000;
const GATEWAY_RESPAWN_READY_TIMEOUT_MS = 180_000;
const GATEWAY_RESPAWN_READY_POLL_MS = 500;
const GATEWAY_RESPAWN_KILL_GRACE_MS = 10_000;
const GATEWAY_STOP_RECHECK_MS = 1_000;
let gatewayTerminating = false;

// OpenClaw ignores a stop signal that arrives while it restarts itself in place
// (after a native configuration edit that needs a Gateway restart) and then
// serves again. A stopping Gateway does not serve again after its server closes,
// so repeat the signal when the native readiness endpoint answers after it
// refused a connection. A slow or unready answer proves neither.
function stopNativeGateway(target, signal) {
  const exited = () => target.exitCode !== null || target.signalCode !== null;
  target.kill(signal);
  let closed = false;
  let checking = false;
  const recheck = setInterval(async () => {
    if (exited()) {
      clearInterval(recheck);
      return;
    }
    if (checking) return;
    checking = true;
    try {
      const response = await fetch(
        "http://127.0.0.1:" + process.env.OPENCLAW_GATEWAY_PORT + "/readyz",
        { signal: AbortSignal.timeout(2_000), redirect: "error" },
      ).catch((error) => error);
      if (response instanceof Error) {
        if (response.cause?.code === "ECONNREFUSED") closed = true;
      } else if (response.status === 200 && closed && !exited()) {
        closed = false;
        target.kill(signal);
      }
    } finally {
      checking = false;
    }
  }, GATEWAY_STOP_RECHECK_MS);
  recheck.unref?.();
}

// Forward to the current native process; between a respawn's stop and spawn
// there is none, and the wrapper exits itself.
function forwardTermination(currentChild) {
  const forward = (signal) => {
    if (gatewayTerminating) return;
    gatewayTerminating = true;
    const target = currentChild();
    if (target === undefined) {
      process.exit(0);
      return;
    }
    stopNativeGateway(target, signal);
    setTimeout(() => currentChild()?.kill("SIGKILL"), ${GATEWAY_STOP_TIMEOUT_MS}).unref();
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
}

function configureNativeWorkerProfile() {
  const deviceId = process.env.OPENCLAW_WORKSPACE_NODE_ID;
  const profileId = process.env.OPENCLAW_NATIVE_WORKER_PROFILE;
  if (profileId === undefined || deviceId === undefined) return;
  if (!/^[a-f0-9]{64}$/u.test(deviceId) || !profileId) {
    throw new Error("Dedicated OpenClaw worker placement configuration is invalid.");
  }
  const config = readOpenClawConfig();
  const cloudWorkers = isPlainObject(config.cloudWorkers) ? config.cloudWorkers : {};
  const profiles = isPlainObject(cloudWorkers.profiles) ? cloudWorkers.profiles : {};
  const profile = {
    provider: "device",
    settings: { device: deviceId, inference: "worker" },
  };
  // A container restart retains the writable configuration generated by this wrapper.
  if (profiles[profileId] !== undefined && !pluginDeepEqual(profiles[profileId], profile)) {
    throw new Error("Dedicated OpenClaw worker profile conflicts with admitted configuration.");
  }
  writeOpenClawConfig({
    ...config,
    cloudWorkers: {
      ...cloudWorkers,
      requiredProfile: profileId,
      profiles: {
        ...profiles,
        [profileId]: profile,
      },
    },
  });
}

// Admission applies the same rule (configuration-rules.ts); a parity test pins the two.
// OpenClaw matches a deny entry trimmed and lowercased, and plugins.enabled false
// turns off every plugin.
function requireWorkspaceNodePlugins(config) {
  const plugins = isPlainObject(config.plugins) ? config.plugins : {};
  const deny = plugins.deny;
  const denied = Array.isArray(deny)
    ? deny.some((id) => typeof id === "string" && id.trim().toLowerCase() === "file-transfer")
    : deny?.includes("file-transfer");
  if (denied || plugins.enabled === false || plugins.entries?.["file-transfer"]?.enabled === false) {
    throw new Error("The workspace node requires the file-transfer plugin.");
  }
}

const MANAGED_MCP_POLICY_ID = "oce-managed-mcp-policy";
const MANAGED_MCP_POLICY_PATH = "/usr/local/lib/oce/platform-plugins/" + MANAGED_MCP_POLICY_ID;

// OpenClaw can match an alias after the selected upstream name disappears.
// Public tools have no credential proxy to enforce the raw server/tool pair,
// so always register the platform policy for them, even without Ask.
function configureManagedMcpPolicy(config, installs) {
  const mcp = installs.flatMap(({ mcp }) => mcp ? [mcp] : []);
  const needsApproval = mcp.some(({ approvalToolNames }) => approvalToolNames.length > 0);
  if (!needsApproval && !mcp.some((server) => server.public === true)) {
    // The Agent's registry can still discover the extension after the last
    // rule is removed. Disable it without config so native startup does not
    // validate a missing servers map. Preserve an explicit operator entry.
    if (process.env.OPENCLAW_NATIVE_WORKER_PROFILE !== undefined) {
      const plugins = config.plugins ??= {};
      const entries = plugins.entries ??= {};
      entries[MANAGED_MCP_POLICY_ID] ??= { enabled: false };
    }
    return;
  }
  const manifest = JSON.parse(pluginReadFileSync(MANAGED_MCP_POLICY_PATH + "/openclaw.plugin.json", "utf8"));
  const pkg = JSON.parse(pluginReadFileSync(MANAGED_MCP_POLICY_PATH + "/package.json", "utf8"));
  if (manifest.id !== MANAGED_MCP_POLICY_ID || pkg.name !== MANAGED_MCP_POLICY_ID ||
      !pkg.openclaw?.extensions?.includes("./index.mjs") || !pluginExistsSync(MANAGED_MCP_POLICY_PATH + "/index.mjs")) {
    throw new Error("The managed MCP approval policy is missing from the runtime image.");
  }
  const plugins = config.plugins ??= {};
  if (plugins.enabled === false || (plugins.deny ?? []).some((id) =>
      typeof id === "string" && id.trim().toLowerCase() === MANAGED_MCP_POLICY_ID)) {
    throw new Error("The managed MCP approval policy is disabled by the Gateway configuration.");
  }
  // TODO(OpenClaw policySubject): native Slack plugin approver overrides reject
  // subject-less node-policy prompts, so Agent-wide reviewers cannot approve them.
  if (needsApproval && config.channels?.slack && config.channels.slack.enabled !== false &&
      Object.keys(config.approvals?.plugin?.slack?.plugins ?? {}).length > 0) {
    throw new Error("Managed MCP approval cannot use native Slack per-plugin approver overrides.");
  }
  const servers = {};
  for (const { localServer, toolNames, approvalToolNames } of mcp) {
    if (Object.hasOwn(servers, localServer)) throw new Error("Managed MCP server identities must be distinct.");
    servers[localServer] = Object.fromEntries(toolNames.map((tool) => [
      tool, approvalToolNames.includes(tool) ? "ask" : "allow",
    ]));
  }
  const entries = plugins.entries ??= {};
  const existing = entries[MANAGED_MCP_POLICY_ID];
  if (existing !== undefined && (existing.enabled !== true || !pluginDeepEqual(existing.config?.servers, servers))) {
    throw new Error("Gateway configuration conflicts with the managed MCP approval policy.");
  }
  entries[MANAGED_MCP_POLICY_ID] = { enabled: true, config: { servers } };
  const load = plugins.load ??= {};
  load.paths = [...new Set([...(load.paths ?? []), MANAGED_MCP_POLICY_PATH])];
  if (Array.isArray(plugins.allow)${checkRegistry ? " && plugins.allow.some((id) => id.trim())" : ""}) {
    plugins.allow = [...new Set([...plugins.allow, MANAGED_MCP_POLICY_ID])];
  }
  // TODO(OpenClaw mandatory policy): require this policy for both local and
  // Gateway MCP calls once OpenClaw supports it. The Gateway can become ready
  // without registering the policy. An Ask tool can then run without approval,
  // and a public tool filter can match an alias if the selected name disappears.
}

function installGatewayPlugins(runtime, failures, installs) {
  const selections = { ...runtime.manifest.selections };
  const pins = runtime.manifest.importedReleases ?? {};
  const selectedImports = Object.keys(pins).sort();
  const managed = Object.keys(selections).filter((id) => id.startsWith("occ-plugin:") && id.includes("@"));
  // Codex installs the native plugin in the Harness. Only its skills are projected here.
  const codexSkills = runtime.manifest.nativePlugins?.length && pluginExistsSync("/run/oce/imported-plugins/release.json");
  if (!managed.length && !installs.length && !codexSkills) return installOpenClawPlugins(runtime, failures);

  // The init container verified these release bytes and mounted the output read-only.
  let hasImportedSkills = codexSkills;
  if (selectedImports.length) {
    const material = JSON.parse(pluginReadFileSync("/run/oce/imported-plugins/release.json", "utf8"));
    const expected = selectedImports.map((id) => [id, pins[id].digest]);
    if (JSON.stringify(material.pins) !== JSON.stringify(expected)) throw new Error("The imported plugin material does not match this Agent revision.");
    if (typeof material.hasSkills !== "boolean") throw new Error("Invalid imported plugin material.");
    hasImportedSkills = material.hasSkills;
  }
  // Only native packages go through OpenClaw's installer. Managed releases are in the image.
  for (const { id, release, skill, imported, releaseSha256 } of installs) {
    if (imported && pins[id]?.digest !== releaseSha256) throw new Error("The MCP server must match its admitted release.");
    if (skill) verifiedPluginFile(skill.instructions, release.skillSha256);
    if (selections[id]?.enabled !== Boolean(release || imported)) throw new Error("The managed plugin selection differs from the runtime release.");
  }
  for (const id of managed) delete selections[id];
  const native = { ...runtime, manifest: { ...runtime.manifest, selections } };
  const result = installOpenClawPlugins(native, failures);
  const config = readOpenClawConfig();
  if (hasImportedSkills) {
    // Use native extra-directory discovery. Workspace skills keep their normal precedence.
    const load = (config.skills ??= {}).load ??= {};
    load.extraDirs = [...new Set([...(load.extraDirs ?? []), "/run/oce/imported-plugins/skills"])];
    writeOpenClawConfig(config);
  }
  result.successfulPluginIds.push(...selectedImports);
  for (const { id, release, skills: skillsDirectory, skill } of installs) {
    if (skill || (skillsDirectory && config.skills?.load?.extraDirs?.includes(skillsDirectory))) {
      const skills = config.skills ??= {};
      const load = skills.load ??= {};
      const directories = (load.extraDirs ?? []).filter((path) => path !== skillsDirectory);
      load.extraDirs = skill ? [...directories, skillsDirectory] : directories;
      writeOpenClawConfig(config);
    }
    if (release && !result.successfulPluginIds.includes(id)) result.successfulPluginIds.push(id);
  }
  return result;
}

// Every change this makes is under plugins.*, which OpenClaw hot-applies.
function configureWorkspaceNodePlugins(config, workspaceNodeId) {
  requireWorkspaceNodePlugins(config);
  const plugins = config.plugins ??= {};
  const entries = plugins.entries ??= {};
  // Provider-owned Harnesses can relocate the workspace. Deployment-backed
  // Kubernetes Harnesses retain the canonical path when no override is present.
  const nativeWorkspace = process.env.OPENCLAW_NATIVE_WORKER_PROFILE === undefined
    ? undefined : config.agents?.defaults?.workspace;
  const remoteRoot = process.env.OPENCLAW_REMOTE_WORKSPACE_ROOT || nativeWorkspace || "/home/node/workspace";
  // Codex stages reply artifacts while its client is live, even when both
  // hosts use the same workspace path. A shared path no longer means shared files.
  if (entries.codex) {
    const appServer = (entries.codex.config ??= {}).appServer ??= {};
    appServer.remoteWorkspaceRoot ??= remoteRoot;
  }
  // The path is known at startup. Pairing supplies only the node identity, so
  // loading file-transfer should not also replace the Codex plugin.${
    inspected
      ? String.raw`
  requireInspectedFileTransferPolicy(entries["file-transfer"]?.config, workspaceNodeId, remoteRoot);`
      : ""
  }
  if (workspaceNodeId === undefined) return;
  const managedMcp = entries[MANAGED_MCP_POLICY_ID];
  if (managedMcp?.enabled === true) managedMcp.config.nodeId = workspaceNodeId;
  if (Array.isArray(plugins.allow)${checkRegistry ? " && plugins.allow.some((id) => id.trim())" : ""}) {
    plugins.allow = [...new Set([...plugins.allow, "file-transfer"])];
  }
  const transfer = entries["file-transfer"] ??= {};
  transfer.enabled = true;
  const fileConfig = transfer.config ??= {};
  // OCC edits four owner documents; native previews read the Agent workspace.
  const editable = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"];
  const memoryPaths = ["MEMORY.md", "memory.md", "DREAMS.md", "dreams.md", "memory", "memory/**"]
    .map((name) => remoteRoot + "/" + name);
  const skillRoots = [
    "/home/node/.openclaw/skills", "/home/node/.openclaw/plugin-skills",
    "/home/node/.openclaw/agents/*/agent/workshop-skills",
    "/home/node/.openclaw/worktree-sources/empty/*/workspace",
    "/home/node/.agents/skills", "/home/node/openclaw-runtime-assets/bundled-skills",
    "/home/node/openclaw-runtime-assets/custodian-skills",
    "/home/node/openclaw-runtime-assets/plugin-skills", "/app/extensions/*/skills",
  ];
  const nodes = fileConfig.nodes ??= {};
  if (nodes[workspaceNodeId] === undefined && nodes["*"] === undefined) {
    // Native workspace.skills checks the source root for discovery, the skill directory for
    // resources and the instruction file for reads. This release needs exactly those paths.
    const managedSkillPaths = managedPluginInstallations().flatMap(({ skills, skill }) =>
      skill ? [skills, skill.directory, skill.instructions] : []);
    nodes[workspaceNodeId] = {
      ask: "off",
      allowReadPaths: [
        remoteRoot,
        remoteRoot + "/**",
        "/home/node/.openclaw",
        ...skillRoots.flatMap((root) => [root, root + "/**"]),
        ...managedSkillPaths,
      ],
      allowWritePaths: [
        ...editable.map((name) => remoteRoot + "/" + name),
        ...memoryPaths,
        remoteRoot + "/skills",
        remoteRoot + "/skills/**",
        remoteRoot + "/.clawhub/lock.json",
        remoteRoot + "/.clawdhub/lock.json",
        remoteRoot + "/.openclaw/skill-installs/**",
        remoteRoot + "/media/inbound/openclaw-staged-*/**",
      ],
      followSymlinks: false,
    };
  }${
    inspected
      ? String.raw`
  nodes[workspaceNodeId].boundedReplies = true;`
      : ""
  }
  fileConfig.policyVersion ??= 2;
  (fileConfig.workspaces ??= {}).main = { nodeId: workspaceNodeId, remoteRoot };
}

// A Gateway with a workspace node serves no workspace: its /home/node/workspace
// is an empty local directory, while Codex runs in the Harness Pod. OpenClaw executes
// its dynamic tools in the Gateway process, so these would list, read, write or
// run commands in the Gateway Pod instead. Codex's native tools cover them in
// the Harness, and the file-transfer tools reach its workspace through the node.
// "terminal" types into shells running in the Gateway Pod, and "portal" proxies
// ports in it. The control-plane tools act on the Gateway itself and run with
// the operator's admin scope on every operator chat: "openclaw" delegates
// configuration changes, which could drop this list, "plugins" installs,
// enables or disables plugins in the Gateway process, and "gateway" runs its
// self-update. OCC owns the Gateway's plugins, configuration and version.
function excludeGatewayLocalCodexTools(config) {
  const codex = config.plugins?.entries?.codex;
  if (!isPlainObject(codex)) {
    // APP_SERVER_URL names a remote Codex Harness: pin its providers even when
    // the Gateway config lacks the plugin entry. A dedicated OpenClaw Gateway
    // (no APP_SERVER_URL) runs its turns with these rows, so it keeps them.
    if (process.env.APP_SERVER_URL !== undefined) logOverriddenSettings(pinCodexProviderTransport(config));
    return;
  }
  const codexConfig = codex.config ??= {};
  const configured = codexConfig.codexDynamicToolsExclude ?? [];
  if (!Array.isArray(configured)) {
    throw new Error("The Codex plugin codexDynamicToolsExclude setting must be a list.");
  }
  codexConfig.codexDynamicToolsExclude = [...new Set([...configured, ...GATEWAY_LOCAL_CODEX_DYNAMIC_TOOLS])];
  // Automation triggers run model-written commands and scripts in the Gateway
  // process: stream schedules, script payloads and condition scripts. Timed
  // automations still run Codex turns in the Harness.
  const cron = config.cron ??= {};
  if (!isPlainObject(cron)) {
    throw new Error("The cron setting must be an object.");
  }
  const triggers = cron.triggers ??= {};
  if (!isPlainObject(triggers)) {
    throw new Error("The cron.triggers setting must be an object.");
  }
  const overridden = triggers.enabled === undefined || triggers.enabled === false ? [] : ["cron.triggers.enabled"];
  triggers.enabled = false;
  // The pre-compaction memory flush is a model run that gets OpenClaw's read and
  // write tools despite the exclusions above, so it would read Gateway Pod files
  // and write its memory to the Gateway's empty workspace, never the Harness.
  let flush = config;
  const flushPath = [];
  for (const key of ["agents", "defaults", "compaction", "memoryFlush"]) {
    flushPath.push(key);
    flush = flush[key] ??= {};
    if (!isPlainObject(flush)) {
      throw new Error("The " + flushPath.join(".") + " setting must be an object.");
    }
  }
  if (flush.enabled !== undefined && flush.enabled !== false) overridden.push("agents.defaults.compaction.memoryFlush.enabled");
  flush.enabled = false;
  logOverriddenSettings([...overridden, ...pinCodexProviderTransport(config)]);
}

// Say which owner settings this Gateway replaced: setting names only, never values.
function logOverriddenSettings(settings) {
  if (settings.length > 0) console.error(JSON.stringify({ event: "runtime.gateway_settings_overridden", container: "gateway", settings }));
}

// OpenClaw's built-in runtime runs in the Gateway process with Gateway-local
// tools. An operator's "/model codex/<model> --runtime openclaw" selects it for
// a session, and Codex hands a turn to it when the row of one of its providers
// (codex, openai) carries request transport overrides. The Harness reaches the
// model itself, so here those rows only name models: fields that override the
// transport, start a local service, or make Codex declare that fallback are
// dropped, and an authored transport becomes the unreachable stub. A built-in
// run then has no model to call. nativeCodexRouting is not a transport
// override but the migration marker that keeps this explicit catalog and its
// codex/<model> refs through OpenClaw's first-start config migrations, so it
// survives the pin.
const CODEX_PROVIDER_STUB_URL = "http://127.0.0.1:9";
const CODEX_PROVIDER_KEPT_KEYS = new Set(["models", "maxTokens", "agentRuntime", "nativeCodexRouting"]);
const CODEX_MODEL_KEPT_KEYS = new Set([
  "id", "name", "reasoning", "input", "cost", "contextWindow", "contextTokens",
  "maxTokens", "thinkingLevelMap", "agentRuntime", "mediaInput", "metadataSource",
]);

function keepKeys(value, kept) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => kept.has(key)));
}

// Returns the owner settings it dropped or replaced.
function pinCodexProviderTransport(config) {
  const overridden = new Set();
  const models = config.models ??= {};
  if (!isPlainObject(models)) {
    throw new Error("The models setting must be an object.");
  }
  const providers = models.providers ??= {};
  if (!isPlainObject(providers)) {
    throw new Error("The models.providers setting must be an object.");
  }
  // OpenClaw matches provider keys after trimming and lowercasing.
  const providerId = (key) => key.trim().toLowerCase();
  const keys = Object.keys(providers).filter((key) => ["codex", "openai"].includes(providerId(key)));
  if (!keys.some((key) => providerId(key) === "codex")) {
    // "codex" is a bundled provider: without a row it would keep its own transport.
    providers.codex = {};
    keys.push("codex");
  }
  for (const key of keys) {
    const id = providerId(key);
    const provider = providers[key];
    if (!isPlainObject(provider)) {
      throw new Error("The " + id + " model provider setting must be an object.");
    }
    const pinned = keepKeys(provider, CODEX_PROVIDER_KEPT_KEYS);
    const stub = { baseUrl: CODEX_PROVIDER_STUB_URL, api: "openai-responses" };
    const row = "models.providers." + id + ".";
    for (const name of Object.keys(provider)) {
      if (!CODEX_PROVIDER_KEPT_KEYS.has(name) && provider[name] !== stub[name]) overridden.add(row + name);
    }
    if (provider.models !== undefined) {
      if (!Array.isArray(provider.models) || !provider.models.every(isPlainObject)) {
        throw new Error("The " + id + " model provider models setting must be a list of objects.");
      }
      pinned.models = provider.models.map((model) => {
        const kept = keepKeys(model, CODEX_MODEL_KEPT_KEYS);
        // The pinned native adapter accepts these affirmative capabilities without
        // declaring a request-transport override. Other compat fields can trigger
        // a handoff to the Gateway-local runtime, including thinkingLevels.
        const efforts = isPlainObject(model.compat) ? model.compat.supportedReasoningEfforts : undefined;
        // Codex lists "none" beside its other efforts; a list of only "none" disables reasoning.
        const keepsEfforts = Array.isArray(efforts) && efforts.some((effort) => effort !== "none") && efforts.every(
          (effort) => typeof effort === "string" && /^(none|minimal|low|medium|high|xhigh|max|ultra)$/u.test(effort),
        );
        if (keepsEfforts) kept.compat = { supportedReasoningEfforts: efforts };
        for (const name of Object.keys(model)) {
          if (name === "compat" && keepsEfforts && Object.keys(model.compat).length === 1) continue;
          if (!CODEX_MODEL_KEPT_KEYS.has(name)) overridden.add(row + "models[]." + name);
        }
        return kept;
      });
    }
    // An openai row that names no transport keeps OpenClaw's default, which has
    // no credential in the Gateway, and Codex keeps owning its account's models.
    const authoredTransport =
      id === "codex" || provider.baseUrl !== undefined || provider.api !== undefined;
    providers[key] = authoredTransport ? { ...pinned, ...stub } : pinned;
  }
  return [...overridden];
}

const WORKSPACE_NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const workspaceNodeBindingPath = process.env.OPENCLAW_WORKSPACE_NODE_PATH;${workspaceNodeProfile ? inspectedWorkspaceNodeRuntime(workspaceNodeProfile) : ""}

// The controller writes {revisionId, deviceId} to an optional ConfigMap volume.
// A missing, partial or foreign file (another revision of this Agent) is absent.
function readWorkspaceNodeBinding() {
  if (workspaceNodeBindingPath === undefined) return undefined;
  let binding;
  try {
    binding = JSON.parse(pluginReadFileSync(workspaceNodeBindingPath, "utf8"));
  } catch {
    return undefined;
  }
  if (
    !isPlainObject(binding) ||
    ${extensions ? "!process.env.OPENCLAW_AGENT_REVISION_ID || " : ""}binding.revisionId !== process.env.OPENCLAW_AGENT_REVISION_ID ||
    typeof binding.deviceId !== "string" ||
    !WORKSPACE_NODE_ID_PATTERN.test(binding.deviceId)${
      inspected
        ? String.raw` ||
    !/^[a-f0-9]{64}$/u.test(binding.deviceId)`
        : ""
    }
  ) {
    return undefined;
  }
  return binding.deviceId;
}

// OpenClaw hot-applies plugins.* and cloudWorkers.* (gateway/config-reload-plan.ts);
// any other change, gateway.* in particular, would restart the Gateway.
const HOT_APPLIED_CONFIG_KEYS = new Set(["plugins", "cloudWorkers"]);

function assertHotApplicableChange(previous, next) {
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (!HOT_APPLIED_CONFIG_KEYS.has(key) && !pluginDeepEqual(previous[key], next[key])) {
      throw new Error("A workspace node update would change configuration OpenClaw cannot hot-apply.");
    }
  }
}

// OpenClaw watches the config file: replace it whole so it never reads a partial write.
function replaceOpenClawConfig(config) {
  const { closeSync, openSync, renameSync } = require("node:fs");
  const target = writableOpenClawConfigPath();
  const staged = target + ".workspace-node-" + process.pid;
  const contents = JSON.stringify(config);
  const fd = openSync(staged, "w", 0o600);
  let closeAttempted = false;
  try {
    pluginWriteFileSync(fd, contents);
    // A failed close cannot safely be retried.
    closeAttempted = true;
    closeSync(fd);
    renameSync(staged, target);
  } catch (error) {
    if (!closeAttempted) {
      try { closeSync(fd); } catch {}
    }
    try {
      pluginRmSync(staged, { force: true });
    } catch {
      // Preserve the first error if cleanup also fails.
    }
    throw error;
  }
  process.env.OPENCLAW_CONFIG_PATH = target;
}

// The running Gateway's own view of file-transfer: its runtime state in the
// live plugin registry ("active", "service-failed", "disabled", "unloaded")
// and that registry's generation, which every plugin reload replaces. A Gateway
// that refused its local probe's credentials answers { refused: true, reason }.
async function ${checkRegistry ? "readGatewayRegistry" : "openClawFileTransferState"}() {
  const port = process.env.OPENCLAW_GATEWAY_PORT;
  const password = process.env.OPENCLAW_GATEWAY_PASSWORD;
  // The SDK's port option targets the child Gateway and ignores URL overrides.
  // Trusted-proxy Gateway auth accepts its provisioned password on loopback.
  // Without this managed connection, keep the SDK's existing paired-client path.
  const transport = port?.trim() && password?.trim() ? {
    options: { port, password },
    client: {
      clientName: "gateway-client",
      mode: "backend",
      deviceIdentity: null,
      scopes: ["operator.read"],
    },
  } : undefined;
  const result = await callNativeGateway(
    "plugins.list",
    {},
    8000,
    undefined,
    4 * 1024 * 1024,
    transport,
  );
  if (result.authenticationRefused === true) {
    return { refused: true, reason: result.authenticationRefusalReason };
  }
  if (!result.ok || !isPlainObject(result.value) || !Array.isArray(result.value.plugins)) {
    return undefined;
  }
  const plugin = result.value.plugins.find((entry) => isPlainObject(entry) && entry.id === "file-transfer");
  const state = isPlainObject(plugin?.runtime) && typeof plugin.runtime.state === "string"
    ? plugin.runtime.state
    : "unloaded";
  return { state, generation: result.value.generation${checkRegistry ? ", extensionsActive: gatewayExtensionsActive(result.value)" : ""} };
}

class WorkspaceNodeFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function withWorkspaceNodeFailure(code, run) {
  try {
    return run();
  } catch (error) {
    throw new WorkspaceNodeFailure(code, error instanceof Error ? error.message : String(error));
  }
}

const openClawAuthenticationFailure =
  process.env.OPENCLAW_HARNESS_PROBE_CONFIG === undefined
    ? undefined
    : probeOpenClawAuthenticationFailure();
if (process.env.OPENCLAW_HARNESS_PROBE_CONFIG !== undefined) {
  logStartupPhase("model-probe", startupPhaseOrigin, openClawAuthenticationFailure === undefined ? "ok" : "failed");
}
if (openClawAuthenticationFailure !== undefined) {
  holdFailedAuthentication("model-probe", openClawAuthenticationFailure.code, openClawAuthenticationFailure.cause);
} else {
mkdirSync("/home/node/.openclaw", { recursive: true });
mkdirSync("/home/node/workspace", { recursive: true });
if (process.env.OPENCLAW_WORKSPACE_DIR !== undefined) {
  const assetsStartedAt = Date.now();
  mkdirSync(process.env.OPENCLAW_WORKSPACE_DIR, { recursive: true });
  initializeRuntimeAssets();
  logStartupPhase("runtime-assets", assetsStartedAt);
}
delete process.env.OPENCLAW_LOG_LEVEL;
const pluginRuntime = readGatewayPluginRuntime();
const followsPeerStatus =
  pluginRuntime?.manifest?.kind === "codex" && hasEnabledPluginSelections(pluginRuntime) &&
  process.env.OPENCLAW_CODEX_PLUGINS_PREPARED !== "true";
// A respawn configures from the file a container restart would start from.
const initialConfigPath = process.env.OPENCLAW_CONFIG_PATH;${
    inspected
      ? String.raw`
requireInspectedWorkspaceNodeLaunch(initialConfigPath);`
      : ""
  }
const appliesGatewayToolPolicy = Boolean(process.env.APP_SERVER_URL || process.env.OPENCLAW_NATIVE_WORKER_PROFILE);
// Native human administration can use a writable config, but it is not the
// authority for OCE-approved model tools. Keep the admitted revision snapshot.
const gatewayToolPolicyInput = appliesGatewayToolPolicy
  ? JSON.parse(pluginReadFileSync(
      initialConfigPath === writableOpenClawConfigPath()
        ? "/etc/openclaw-managed/openclaw.json" : initialConfigPath, "utf8"))
  : undefined;
const writableInitialConfig = followsPeerStatus && initialConfigPath === writableOpenClawConfigPath();
atomicOpenClawConfigWrites = writableInitialConfig;
const codexBridgePath = ["plugins", "entries", "codex", "config", "codexPlugins"];
const admittedConfigText = writableInitialConfig
  ? pluginReadFileSync(${JSON.stringify(`${MANAGED_CONFIGURATION_DIRECTORY}/openclaw.json`)}, "utf8") : undefined;
const originalCodexBridge = admittedConfigText === undefined
  ? undefined : objectAtPath(JSON.parse(admittedConfigText), codexBridgePath);
const codexBridgeStatePath = initialConfigPath + ".oce-peer-bridge.json";
const codexBridgeOwner = writableInitialConfig ? {
  version: 1,
  revisionId: process.env.OPENCLAW_AGENT_REVISION_ID,
  sourceHash: require("node:crypto").createHash("sha256").update(admittedConfigText).digest("hex"),
} : undefined;
let generatedCodexBridges = [];
// Why the Pod-local record cannot be used, if it cannot. Every container
// restart in this Pod reads the same file, so startup holds instead of exiting.
let codexBridgeRecordProblem;
if (writableInitialConfig && pluginExistsSync(codexBridgeStatePath)) {
  let saved;
  try {
    saved = JSON.parse(pluginReadFileSync(codexBridgeStatePath, "utf8"));
  } catch {
    codexBridgeRecordProblem = "is unreadable";
  }
  if (codexBridgeRecordProblem === undefined && (!isPlainObject(saved) ||
      Object.entries(codexBridgeOwner).some(([key, value]) => saved[key] !== value) ||
      !Array.isArray(saved.bridges) || saved.bridges.length > 2 ||
      !saved.bridges.every(isPlainObject))) {
    codexBridgeRecordProblem = "does not match the admitted revision";
  }
  if (codexBridgeRecordProblem === undefined) generatedCodexBridges = saved.bridges;
}

// Rebuilding generated bridges without the record could overwrite native
// edits, so the record is kept and only Pod replacement clears it.
function holdCodexBridgeRecordFailure() {
  console.error(
    "Gateway peer configuration record " + codexBridgeStatePath + " " + codexBridgeRecordProblem +
      ". OpenClaw was not started. Delete the Pod to restore the managed configuration snapshot;" +
      " native configuration edits in this Pod are lost.",
  );
  logStartupPhase("peer-bridge-record", startupPhaseOrigin, "failed", "PEER_BRIDGE_RECORD_UNUSABLE");
  publishRuntimeFailure("peer-bridge-record", "UNAVAILABLE");
  forwardTermination(() => undefined);
  setInterval(() => {}, 3600000);
}

function recordWritableCodexBridges(bridges) {
  // Pending writes record both sides for crash replay; success keeps only the
  // current bridge so a later edit back to an older result remains an edit.
  const temporary = codexBridgeStatePath + ".pending";
  try {
    pluginWriteFileSync(temporary, JSON.stringify({ ...codexBridgeOwner, bridges }), { mode: 0o600 });
    require("node:fs").renameSync(temporary, codexBridgeStatePath);
  } finally { pluginRmSync(temporary, { force: true }); }
  generatedCodexBridges = bridges;
}

function prepareWritableCodexBridge(failures) {
  if (!writableInitialConfig) return;
  const config = readOpenClawConfig();
  const codexConfig = objectAtPath(config, codexBridgePath.slice(0, -1));
  const previousBridge = codexConfig?.codexPlugins;
  const generated = generatedCodexBridges.some((bridge) => pluginDeepEqual(bridge, previousBridge));
  if (generated) {
    if (originalCodexBridge === undefined) delete codexConfig.codexPlugins;
    else codexConfig.codexPlugins = JSON.parse(JSON.stringify(originalCodexBridge));
  }
  const overlay = openClawPluginConfiguration(pluginRuntime, failures, config);
  const nextBridge = overlay === undefined ? undefined
    : objectAtPath(JSON.parse(JSON.stringify(overlay)), codexBridgePath);
  const bridges = [generated ? previousBridge : undefined, nextBridge]
    .filter((bridge, index, values) => isPlainObject(bridge) &&
      values.findIndex((candidate) => pluginDeepEqual(candidate, bridge)) === index);
  recordWritableCodexBridges(bridges);
  if (generated) writeOpenClawConfig(config);
}

// Write the configuration the native Gateway starts with. It depends only on the
// admitted configuration, the Harness peer status and the workspace node binding,
// so an in-place respawn repeats it for a changed peer. For a Codex peer this
// installs nothing: the Harness installs the plugins; the Gateway applies its result.
function configureGateway(peerStatus) {
  if (appliesGatewayToolPolicy) requireGatewayToolPolicyRuntime();
  process.env.OPENCLAW_CONFIG_PATH = initialConfigPath;${
    extensions && !inspected
      ? String.raw`
  // The only trusted workspace is the one selected below by this launch.
  // Drop any retained or authored main before an installer sees the config.
  const input = readOpenClawConfig();
  const workspaces = input.plugins?.entries?.["file-transfer"]?.config?.workspaces;
  if (isPlainObject(workspaces) && hasOwn(workspaces, "main")) {
    delete workspaces.main;
    writeOpenClawConfig(input);
  }`
      : ""
  }
  configureNativeWorkerProfile();
  const peerFailures = peerStatus?.failures ?? readPluginFailuresFromEnvironment();
  prepareWritableCodexBridge(peerFailures);
  if (peerStatus !== undefined) {
    process.env.APP_SERVER_TOKEN = derivePluginAppServerToken(peerStatus.startupId);
  }
  const pluginInstallStartedAt = Date.now();
  const installs = pluginRuntime?.manifest.kind === "openclaw"
    ? managedPluginInstallations() : [];
  const pluginResult =
    pluginRuntime === undefined
      ? { successfulPluginIds: [], failures: peerFailures }
      : installGatewayPlugins(pluginRuntime, peerFailures, installs);
  const openClawMcpToolNames = ${openClawMcpToolNames.toString()};
  const managedMcpGatewayTools = openClawMcpToolNames(installs.flatMap(({ mcp }) =>
    mcp ? [{ server: mcp.localServer, tools: mcp.toolNames }] : []));
  if (pluginRuntime !== undefined) {
    logStartupPhase("plugin-install", pluginInstallStartedAt);
  }
  if (peerStatus !== undefined) {
    pluginResult.successfulPluginIds = peerStatus.successfulPluginIds;
  }
  if (writableInitialConfig) {
    // Once application succeeds, an edit back to an older bridge is also an edit.
    recordWritableCodexBridges([objectAtPath(readOpenClawConfig(), codexBridgePath)].filter(isPlainObject));
  }
  // A native worker profile, or a Gateway whose controller cannot read its runtime
  // status, receives its node in the environment; the others read the binding file.
  const environmentWorkspaceNodeId = process.env.OPENCLAW_WORKSPACE_NODE_ID;
  let workspaceNodeId;${extensions ? "\n  const config = readOpenClawConfig();" : ""}
  if (
    environmentWorkspaceNodeId !== undefined ||
    workspaceNodeBindingPath !== undefined ||
    process.env.APP_SERVER_URL !== undefined ||
    process.env.OPENCLAW_NATIVE_WORKER_PROFILE !== undefined
  ) {${extensions ? "" : "\n    const config = readOpenClawConfig();"}${
    inspected
      ? String.raw`
    configureInspectedWorkspacePairing(config);`
      : ""
  }
    configureManagedMcpPolicy(config, installs);
    // The first pairing records its command grant before a node ID is available.
    // gateway.* changes restart OpenClaw, so this is written only before a spawn.
    const commands = ((config.gateway ??= {}).nodes ??= {}).commands ??= {};
    commands.allow = [...new Set([
      ...(commands.allow ?? []), "file.fetch", "file.stat", "file.write", "file.create",
      "dir.list", "workspace.memory", "workspace.skills",
      ...(managedMcpGatewayTools.length ? ["mcp.tools.call.v1"] : []),
    ])];
    if (isPlainObject(config.models) && isPlainObject(config.models.providers) &&
        isPlainObject(config.models.providers.codex) && Array.isArray(config.models.providers.codex.models)) {
      // A Dedicated Codex Gateway's codex catalog is always the projection OCE composed:
      // a fresh rendering sets nativeCodexRouting itself, but a retained revision's
      // immutable document was rendered before the marker existed. The pinned OpenClaw's
      // first-start migrations move an unmarked catalog to models.providers.openai and
      // leave its codex/<model> refs unresolved (openclaw/openclaw#216474), so the
      // launcher marks the catalog before any startup or Doctor pass can see it.
      config.models.providers.codex.nativeCodexRouting = true;
    }
    if (environmentWorkspaceNodeId !== undefined || workspaceNodeBindingPath !== undefined${extensions && inspected ? " || process.env.OPENCLAW_NATIVE_WORKER_PROFILE !== undefined" : ""}) {
      // Refuse a revision that cannot host its node now, not when the node arrives.
      workspaceNodeId = environmentWorkspaceNodeId ?? readWorkspaceNodeBinding();
      configureWorkspaceNodePlugins(config, workspaceNodeId);
      excludeGatewayLocalCodexTools(config);
    }
  ${
    extensions
      ? String.raw`}
  configureGatewayExtensions(config, initialConfigPath);
  writeOpenClawConfig(config);`
      : String.raw`  writeOpenClawConfig(config);
  }`
  }
  if (appliesGatewayToolPolicy) configureManagedGatewayTools(gatewayToolPolicyInput, managedMcpGatewayTools);${checkRegistry ? "\n  verifyGatewayExtensionPaths();" : ""}
  return { pluginResult, workspaceNodeId };
}

// The native Gateway process. A respawn for a changed Harness peer replaces it;
// any other exit ends the wrapper, and so restarts the container.
let child;
let childRunning = false;
let childExited;
let respawning = false;
let waitingForPeerDuringOutage = false;
let verifyingServingReplacement = false;
let stoppingContainer = false;
const DELIBERATE_RESTART_EXIT_STATUS = ${DELIBERATE_RESTART_EXIT_STATUS};
let gatewayGeneration = 0;${
    checkRegistry
      ? String.raw`
// A readiness check can overlap a workspace poll. Share only a pending
// request for this Gateway process. A settled read must never confirm a reload.
let pendingRegistry;
function openClawFileTransferState() {
  if (pendingRegistry?.generation === gatewayGeneration) return pendingRegistry.reply;
  const reply = readGatewayRegistry().finally(() => {
    if (pendingRegistry?.reply === reply) pendingRegistry = undefined;
  });
  pendingRegistry = { generation: gatewayGeneration, reply };
  return reply;
}
gatewayExtensionsReady = async () => {
  const generation = gatewayGeneration;
  const registry = await openClawFileTransferState();
  refreshRuntimeWorkspaceNodeBinding?.();
  // Ignore late replies from a previous process or the registry before a
  // binding change. The Gateway must be able to serve before enrollment.
  return childRunning && !stoppingContainer && generation === gatewayGeneration &&
    registry?.extensionsActive === true &&
    (workspaceNodeBindingPath === undefined || runtimeWorkspaceNodeId === readWorkspaceNodeBinding());
};`
      : ""
  }

// OpenClaw backs up a config file it can write. One OCC mounted read-only is
// externally managed: say so, so OpenClaw skips that backup instead of logging
// EROFS on every start.
function gatewayEnvironment() {${
    inspected
      ? String.raw`
  // Only the wrapper composes the revision-owned policy. The native Gateway
  // still persists paired devices in its normal state directory.
  return { ...process.env, OPENCLAW_CONFIG_READONLY: "1" };`
      : String.raw`
  const configPath = process.env.OPENCLAW_CONFIG_PATH;
  if (configPath === undefined) return process.env;
  try {
    accessSync(dirname(configPath), fsConstants.W_OK);
    return process.env;
  } catch {
    return { ...process.env, OPENCLAW_CONFIG_READONLY: "1" };
  }`
  }
}

// Set while the wrapper holds a startup failure of its native Gateway; the polls stop.
let gatewayStartupHeld = false;
// Set when OpenClaw kept the records of the native Gateway that last exited (finding 3310).
let exitedGatewayStateKept = false;

// OpenClaw exits at startup (status 78) when any setting fails its schema, including a plugin
// entry's config when that plugin is disabled or denied (finding 3043; the runtime image carries
// openclaw/openclaw#189392, so OpenClaw's own log names a failing plugin setting too). Each
// restart fails the same way, until the convergence deadline. So once a Gateway that never
// served exits non-zero, OpenClaw's own validator checks the same configuration. An invalid
// one is held as check gateway-config, which ends the deployment at once, and the log names
// the settings. Any other exit, or a validator that prints no report (it failed or timed
// out), restarts the container as before (or holds the Gateway state lock, below), as does a
// Gateway with no Compute status port to serve the hold on.
function holdInvalidGatewayConfiguration(code, signal) {
  if (runtimeStatusPort() === undefined) return false;
  const validation = pluginSpawnSync("node", ["/app/openclaw.mjs", "config", "validate", "--json"], {
    env: { ...gatewayEnvironment(), OPENCLAW_CONFIG_READONLY: "1" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  let report;
  try {
    report = JSON.parse(validation.stdout);
  } catch {
    return false;
  }
  if (report?.valid !== false) return false;
  gatewayStartupHeld = true;
  publishRuntimeFailure("gateway-config", "UNAVAILABLE");
  console.error(invalidOpenClawConfigurationLine(
    "The OpenClaw Gateway exited (" + (signal ?? "exit-" + code) + ") before it served", report.issues,
  ));
  setInterval(() => {}, 3600000);
  return true;
}

// OpenClaw's own start can refuse the Gateway state lock after config validate passed: the
// owner lease of a Gateway this container cannot verify stopped, such as one in a force-deleted
// Pod, is not what validate reads. OpenClaw waits up to 95 s, logs the holder and exits 1, and
// each container restart repeats that (finding 3288). So after a Gateway that never served
// exits 1, the wrapper runs OpenClaw's lock inspection (OPENCLAW_STATE_LOCK_INSPECTION), which
// changes nothing. Holders that the exit release above left are held as
// check gateway-state-lock with the tool policy step's log line. The wrapper never recovers a
// lock it cannot prove stopped; an operator does. A held wrapper inspects again every 5
// minutes: once no holder remains, it restarts its container on purpose and the next start
// takes the lock. An inspection that fails, or finds no holder, exits 1 as before.
const GATEWAY_STATE_LOCK_RECHECK_MS = 300_000;
function holdGatewayStateLock() {
  if (runtimeStatusPort() === undefined) return false;
  const holders = openClawStateLockHolders(gatewayEnvironment());
  if (holders === undefined || holders.length === 0) return false;
  return holdGatewayStartupFailure(new GatewayStateLockError(holders.join(" ")));
}

// Holds a refusal of the tool policy step. The state lock that its config validate met, as a
// container restarted after a kill does, is held and rechecked as the native start's is.
function holdGatewayStartupFailure(error) {
  if (!holdGatewayToolPolicyFailure(error)) return false;
  if (!(error instanceof GatewayStateLockError) || runtimeStatusPort() === undefined) return true;
  gatewayStartupHeld = true;
  const recheck = setInterval(() => {
    if (gatewayTerminating) return;
    // A failed exit release (it timed out, or a foreign record made OpenClaw keep every lock)
    // would otherwise hold the child's own records for ever. This namespace still lives, so the
    // release can still prove the child dead; a retry runs at most 60 s, the inspection 30 s.
    if (exitedGatewayStateKept) {
      exitedGatewayStateKept = !releaseExitedOpenClawState(gatewayEnvironment());
    }
    const current = openClawStateLockHolders(gatewayEnvironment());
    if (current !== undefined && current.length > 0) return;
    clearInterval(recheck);
    if (current === undefined) process.exit(1);
    else stopContainer("GATEWAY_STATE_LOCK_RELEASED");
  }, GATEWAY_STATE_LOCK_RECHECK_MS);
  return true;
}

function startGatewayProcess() {
  const spawned = spawn(
    "node",
    ["/app/openclaw.mjs", "gateway", "--port", process.env.OPENCLAW_GATEWAY_PORT],
    { stdio: "inherit", env: { ...gatewayEnvironment(), ...${gatewayManagedModeEnvironment(managedMode)}, ...${gatewayNodeOptionsEnvironment()} } },
  );
  child = spawned;
  childRunning = true;
  gatewayGeneration++;
  childExited = new Promise((resolve) => {
    spawned.on("exit", (code, signal) => {
      if (spawned === child) {
        childRunning = false;
        // Before the wrapper exits or starts another Gateway (finding 3257). A clean exit
        // (status 0) released them.
        exitedGatewayStateKept = code !== 0 && !releaseExitedOpenClawState(gatewayEnvironment());
      }
      resolve();
      if (stoppingContainer) {
        process.exit(DELIBERATE_RESTART_EXIT_STATUS);
        return;
      }
      if (gatewayTerminating || ((!respawning || waitingForPeerDuringOutage || verifyingServingReplacement) && spawned === child)) {
        if (!gatewayTerminating && !gatewayServed && code !== 0 && holdInvalidGatewayConfiguration(code, signal)) {
          return;
        }
        if (!gatewayTerminating && !gatewayServed && code === 1 && holdGatewayStateLock()) {
          return;
        }
        // A native exit never passes as a deliberate restart, which Compute does not count
        // toward a crash loop.
        process.exit(code === DELIBERATE_RESTART_EXIT_STATUS ? 1 : (code ?? (signal === "SIGTERM" ? 0 : 1)));
      }
    });
  });
  return Date.now();
}

// Fall back to a container restart, which the kubelet backs off. The wrapper exits
// DELIBERATE_RESTART_EXIT_STATUS, which Kubernetes Compute never counts toward a crash loop
// (finding 3041), and names the reason in its log and in the container's termination message.
function stopContainer(reason) {
  if (stoppingContainer) return;
  stoppingContainer = true;
  logStartupPhase("container-restart", startupPhaseOrigin, "failed", reason);
  unexplainedExitsSettled = true;
  if (countsUnexplainedExits) {
    try {
      require("node:fs").rmSync(UNEXPLAINED_EXITS_PATH, { force: true });
    } catch {}
  }
  writeTerminationMessage(${JSON.stringify(DELIBERATE_RESTART_MESSAGE)} + reason.toLowerCase().replaceAll("_", "-"));
  if (!childRunning) {
    process.exit(DELIBERATE_RESTART_EXIT_STATUS);
    return;
  }
  stopNativeGateway(child, "SIGTERM");
  setTimeout(() => process.exit(DELIBERATE_RESTART_EXIT_STATUS), ${GATEWAY_STOP_TIMEOUT_MS}).unref();
}

let pluginResult;
let peerStatus;
let resetWorkspaceNodeTracking = () => {};
(async () => {
if (codexBridgeRecordProblem !== undefined) {
  holdCodexBridgeRecordFailure();
  return;
}
peerStatus = followsPeerStatus
  ? await timeStartupPhase("peer-plugin-status", waitForPeerPluginRuntimeStatus)
  : undefined;
const started = configureGateway(peerStatus);
// Doctor reads the configuration the Gateway starts with. Current state adds
// no await before the spawn.
// A failure holds the Gateway unready with the step named, rather than
// restarting into the same refusal and another Doctor backup.
const gatewayStateDirectory = process.env.OPENCLAW_STATE_DIR || "/home/node/.openclaw";
const outdatedDatabases = outdatedOpenClawDatabases(gatewayStateDirectory);
if (
  (outdatedDatabases.length > 0 || openClawMaintenancePending(gatewayStateDirectory)) &&
  !(await migrateOpenClawState(gatewayStateDirectory, outdatedDatabases, process.env))
) {
  setInterval(() => {}, 3600000);
  return;
}
pluginResult = started.pluginResult;
publishPluginRuntimeStatus({ phase: "ready", ...pluginResult });
const startWorkspaceNodeId = started.workspaceNodeId;
publishRuntimeReady();
// Everything before this line delays the native Gateway process.
logStartupPhase("native-spawn", startupPhaseOrigin);
// Apply budgets start when OpenClaw does, not at wrapper start: login, the model
// probe and plugin install must not count against them.
const childSpawnedAt = startGatewayProcess();
forwardTermination(() => (childRunning ? child : undefined));
if (workspaceNodeBindingPath !== undefined) {
  // The wrapper writing the config is not the ack: OpenClaw must report the
  // file-transfer plugin active in a plugin registry loaded after the write.
  const WORKSPACE_NODE_APPLY_TIMEOUT_MS = 30_000;
  let written;
  let firstSeenAt;
  let stoppingForChangedWorkspaceNode = false;
  let pollInFlight = false;
  // A new Gateway process loads its configuration, node included, from scratch:
  // its ack is required again.
  resetWorkspaceNodeTracking = (deviceId, spawnedAt) => {
    written = deviceId === undefined
      ? undefined
      : { deviceId, at: spawnedAt, activeBefore: false };
    firstSeenAt = undefined;
    runtimeWorkspaceNodeId = undefined;
    runtimeWorkspaceNodeFailure = undefined;
  };
  resetWorkspaceNodeTracking(startWorkspaceNodeId, childSpawnedAt);
  const reportFailure = (code, reason) => {
    if (runtimeWorkspaceNodeFailure?.code === code) return;
    runtimeWorkspaceNodeFailure = { code, checkedAt: new Date().toISOString() };
    // Fixed codes, and OpenClaw's token-shaped refusal reason, only; a changed
    // cause is logged again.
    console.error(JSON.stringify({
      event: "runtime.workspace_node",
      container: "gateway",
      outcome: "failed",
      code,
      ...(reason === undefined ? {} : { reason }),
    }));
  };${
    trackBinding
      ? String.raw`
  const retireChangedWorkspaceNode = (deviceId) => {
    if (written === undefined || written.deviceId === deviceId) {
      return false;
    }
    if (!stoppingForChangedWorkspaceNode) {
      stoppingForChangedWorkspaceNode = true;
      // Drop the ack before retiring the process that holds the old File Transfer policy.
      runtimeWorkspaceNodeId = undefined;
      runtimeWorkspaceNodeFailure = undefined;
      clearInterval(workspaceNodePoll);
      logStartupPhase("workspace-node-changed", startupPhaseOrigin);
      stopContainer("WORKSPACE_NODE_CHANGED");
    }
    return true;
  };
  const pollWorkspaceNode = async () => {
    const deviceId = readWorkspaceNodeBinding();
    if (retireChangedWorkspaceNode(deviceId) || deviceId === undefined || deviceId === runtimeWorkspaceNodeId) {
      return;
    }
    firstSeenAt ??= Date.now();
    const generation = gatewayGeneration;
    const superseded = () => {
      if (respawning || stoppingForChangedWorkspaceNode || generation !== gatewayGeneration) return true;
      // A probe result only applies to the binding that launched it.
      const current = readWorkspaceNodeBinding();
      return retireChangedWorkspaceNode(current) || current !== deviceId;
    };
`
      : String.raw`
  const pollWorkspaceNode = async () => {
    const deviceId = readWorkspaceNodeBinding();
    if (deviceId === undefined || deviceId === runtimeWorkspaceNodeId) return;
    if (written !== undefined && written.deviceId !== deviceId) {
      // Another node for this revision: replace the config from a clean start.
      if (stoppingForChangedWorkspaceNode) return;
      stoppingForChangedWorkspaceNode = true;
      clearInterval(workspaceNodePoll);
      logStartupPhase("workspace-node-changed", startupPhaseOrigin);
      stopContainer("WORKSPACE_NODE_CHANGED");
      return;
    }
    firstSeenAt ??= Date.now();
    const generation = gatewayGeneration;
    // A respawn replaced the process this poll was talking to: start over.
    const superseded = () => respawning || generation !== gatewayGeneration;
`
  }    if (written === undefined) {
      const before = await openClawFileTransferState();
      if (superseded()) return;
      if (before?.refused) {
        reportFailure("GATEWAY_UNAUTHORIZED", before.reason);
        return;
      }
      if (before === undefined${checkRegistry ? " || !Number.isSafeInteger(before.generation)" : ""}) {
        if (Date.now() - firstSeenAt > WORKSPACE_NODE_APPLY_TIMEOUT_MS) reportFailure("GATEWAY_UNAVAILABLE");
        return;
      }
      const previous = withWorkspaceNodeFailure("CONFIG_UNREADABLE", readOpenClawConfig);
      const next = JSON.parse(JSON.stringify(previous));
      withWorkspaceNodeFailure("FILE_TRANSFER_DENIED", () => configureWorkspaceNodePlugins(next, deviceId));
      withWorkspaceNodeFailure("NOT_HOT_APPLICABLE", () => assertHotApplicableChange(previous, next));
      withWorkspaceNodeFailure("CONFIG_UNWRITABLE", () => replaceOpenClawConfig(next));
      written = {
        deviceId,
        at: Date.now(),
        activeBefore: ${checkRegistry ? "true" : 'before.state === "active"'},
        generationBefore: before.generation,
      };
      return;
    }
    const after = await openClawFileTransferState();
    if (superseded()) return;
    if (after?.refused) {
      // The Gateway refuses its local probe: it cannot confirm this node, now or later.
      reportFailure("GATEWAY_UNAUTHORIZED", after.reason);
      return;
    }
    if (
      after?.state === "active" &&${checkRegistry ? " after.extensionsActive &&" : ""}
      (!written.activeBefore || after.generation !== written.generationBefore)
    ) {
      runtimeWorkspaceNodeId = deviceId;
      runtimeWorkspaceNodeFailure = undefined;
      logStartupPhase("workspace-node", written.at);
      return;
    }
    if (after?.state === "service-failed") {
      reportFailure("FILE_TRANSFER_FAILED");
    } else if (Date.now() - written.at > WORKSPACE_NODE_APPLY_TIMEOUT_MS) {
      reportFailure(after === undefined ? "GATEWAY_UNAVAILABLE" : "RELOAD_NOT_CONFIRMED");
    }
  };
  const workspaceNodePoll = setInterval(async () => {
    if (pollInFlight || respawning || gatewayStartupHeld${trackBinding ? " || stoppingForChangedWorkspaceNode" : ""}) return;
    pollInFlight = true;
    try {
      await pollWorkspaceNode();
    } catch (error) {
      // The next poll retries; the status carries the current cause.
      reportFailure(error instanceof WorkspaceNodeFailure ? error.code : "UNAVAILABLE");
    } finally {
      pollInFlight = false;
    }
  }, 1_000);
  workspaceNodePoll.unref?.();${
    trackBinding
      ? String.raw`
  // A status read between polls may see a retired or replaced binding.
  refreshRuntimeWorkspaceNodeBinding = () => {
    if (written !== undefined) retireChangedWorkspaceNode(readWorkspaceNodeBinding());
  };`
      : ""
  }
}
if (followsPeerStatus) {
  let pollInFlight = false;
  const recentRespawns = [];
  const peerChanged = (current) =>
    current.startupId !== peerStatus.startupId ||
    current.podUid !== peerStatus.podUid ||
    !samePluginIds(current.successfulPluginIds, peerStatus.successfulPluginIds) ||
    !samePluginFailures(current.failures, pluginResult.failures);
  // Stop the native Gateway within its drain budget; one that outlives SIGKILL
  // leaves only the container restart.
  const stopGatewayProcess = async () => {
    if (!childRunning) return;
    stopNativeGateway(child, "SIGTERM");
    const exited = childExited;
    const escalate = setTimeout(() => child.kill("SIGKILL"), ${GATEWAY_STOP_TIMEOUT_MS});
    escalate.unref?.();
    let giveUp;
    const stuck = new Promise((resolve) => {
      giveUp = setTimeout(() => resolve(true), ${GATEWAY_STOP_TIMEOUT_MS} + GATEWAY_RESPAWN_KILL_GRACE_MS);
      giveUp.unref?.();
    });
    const timedOut = await Promise.race([exited.then(() => false), stuck]);
    clearTimeout(escalate);
    clearTimeout(giveUp);
    if (timedOut) throw new Error("The native Gateway did not stop.");
  };
  // Serving means the new process answers its own readiness endpoint; the
  // plugin status stays "starting" until the peer is rechecked.
  const waitForGatewayServing = async () => {
    const deadline = Date.now() + GATEWAY_RESPAWN_READY_TIMEOUT_MS;
    while (childRunning && Date.now() < deadline) {
      try {
        const response = await fetch(
          "http://127.0.0.1:" + process.env.OPENCLAW_GATEWAY_PORT + "/readyz",
          { signal: AbortSignal.timeout(2_000), redirect: "error" },
        );
        if (response.status === 200 && childRunning) {
          verifyingServingReplacement = true;
          return true;
        }
      } catch {}
      await pluginRuntimeDelay(GATEWAY_RESPAWN_READY_POLL_MS);
    }
    return false;
  };
  // A changed Harness peer requires a new credential for the replacement and
  // may change the configured plugin result. Respawn only the native process:
  // the container, its volumes and runtime assets stay, and there is no kubelet
  // crash-loop backoff. A respawn that fails falls back to a deliberate container
  // restart, named HARNESS_PEER_CHANGED when the peer kept changing or went away and
  // HARNESS_PEER_RESPAWN_FAILED otherwise (a replacement that never served). A fresh
  // container that cannot start then exits on its own, and that exit counts.
  const peerChangeFailure = (message) => Object.assign(new Error(message), { peerChanged: true });
  const respawnForPeerStatus = async (current) => {
    respawning = true;
    // Mark plugin status unready before replacing the native Gateway.
    publishPluginRuntimeStatus({ phase: "starting", ...pluginResult });
    const respawnStartedAt = Date.now();
    logStartupPhase("peer-status-changed", startupPhaseOrigin);
    try {
      if (current === undefined) {
        // Unreadable status need not mean a new Harness: the same Harness
        // process coming back leaves this Gateway's credential valid.
        waitingForPeerDuringOutage = true;
        const returned = await waitForPeerPluginRuntimeStatus();
        waitingForPeerDuringOutage = false;
        if (gatewayTerminating || !childRunning) return;
        if (!peerChanged(returned)) {
          publishPluginRuntimeStatus({ phase: "ready", ...pluginResult });
          logStartupPhase("peer-status-restored", respawnStartedAt);
          return;
        }
      }
      while (recentRespawns.length > 0 && respawnStartedAt - recentRespawns[0] > GATEWAY_RESPAWN_WINDOW_MS) {
        recentRespawns.shift();
      }
      if (recentRespawns.length >= GATEWAY_RESPAWN_LIMIT) {
        throw peerChangeFailure("The Harness peer changed too often to respawn the Gateway in place.");
      }
      recentRespawns.push(respawnStartedAt);
      await stopGatewayProcess();
      for (let attempt = 1; ; attempt++) {
        // Configure from the latest ready status, which may be newer than the change.
        peerStatus = await waitForPeerPluginRuntimeStatus();
        const configured = configureGateway(peerStatus);
        pluginResult = configured.pluginResult;
        if (gatewayTerminating) return;
        const spawnedAt = startGatewayProcess();
        resetWorkspaceNodeTracking(configured.workspaceNodeId, spawnedAt);
        const serving = await waitForGatewayServing();
        if (gatewayTerminating) return;
        if (serving) break;
        if (attempt >= GATEWAY_RESPAWN_ATTEMPTS) {
          throw new Error("The respawned native Gateway did not become ready.");
        }
        await stopGatewayProcess();
        await pluginRuntimeDelay(1_000 * 2 ** (attempt - 1));
      }
      // Recheck the Harness before marking the replacement ready.
      let verifiedPeer;
      try {
        verifiedPeer = await readPeerPluginRuntimeStatus();
      } catch {
        verifiedPeer = undefined;
      } finally {
        verifyingServingReplacement = false;
      }
      if (gatewayTerminating || !childRunning) return;
      if (verifiedPeer === undefined) {
        throw peerChangeFailure("The Harness peer became unavailable during Gateway startup.");
      }
      if (peerChanged(verifiedPeer)) {
        logStartupPhase("peer-verification-changed", respawnStartedAt, "failed");
        throw peerChangeFailure("The Harness peer changed during Gateway startup.");
      }
      publishPluginRuntimeStatus({ phase: "ready", ...pluginResult });
      logStartupPhase("gateway-respawn", respawnStartedAt);
    } catch (error) {
      logStartupPhase("gateway-respawn", respawnStartedAt, "failed");
      if (holdGatewayStartupFailure(error)) {
        clearInterval(peerStatusPoll);
      } else {
        stopContainer(error?.peerChanged === true ? "HARNESS_PEER_CHANGED" : "HARNESS_PEER_RESPAWN_FAILED");
      }
    } finally {
      waitingForPeerDuringOutage = false;
      verifyingServingReplacement = false;
      respawning = false;
    }
  };
  const peerStatusPoll = setInterval(async () => {
    if (pollInFlight || respawning || stoppingContainer || gatewayStartupHeld) return;
    pollInFlight = true;
    try {
      let current;
      try {
        current = await readPeerPluginRuntimeStatus();
      } catch {
        current = undefined;
      }
      if (current === undefined || peerChanged(current)) {
        await respawnForPeerStatus(current);
      }
    } finally {
      pollInFlight = false;
    }
  }, 2_000).unref();
}
})().catch((error) => {
  if (!holdGatewayStartupFailure(error) && !holdPluginApproverConfigurationFailure(error)) throw error;
});
}
`;
}

// Codex 0.158 app-server hard-codes FmtSpan::FULL on its stderr layer, so each
// instrumented call prints span "new" and "close" records, and each poll of an
// instrumented future a span "enter" and "exit" record, at the span's level:
// hundreds per turn at info (fs.read_file, fs.sandbox_*, plugins...). Unless
// RUST_LOG starts at debug or trace, the wrapper drops every span lifecycle
// record except the "new" and "close" of the codex_core::tasks "turn" span (a
// turn's start and end). Every event still passes. Two idle lines are dropped too:
// the readiness probe's loopback WebSocket connection (every 2 s), and the
// remote-control preference retry (every 1 s while Codex has no ChatGPT login),
// which is kept once per 10 minutes. On Linux, Codex warns at every session's
// network-proxy start that Unix-socket proxying is macOS-only, whatever the
// policy says; only the first such warning per app-server is kept. Codex's
// startup ERROR that no bubblewrap is on PATH is dropped: the image runs the
// bubblewrap Codex ships on purpose, because a bwrap on PATH makes Codex run a
// namespace probe that the reviewed seccomp profile denies. Codex's startup
// ERROR that project-local config is disabled until the project is trusted is
// dropped when the only folder it names is the workspace's own .codex: an empty
// one appears once any session has run, the workspace is deliberately not
// trusted, and the line is not a fault. Everything else is forwarded unchanged.
export const CODEX_STDERR_FILTER_HELPER = String.raw`
const codexVerboseLog = /^(?:debug|trace)(?:,|$)/i.test(process.env.RUST_LOG ?? "");
const CODEX_REMOTE_CONTROL_WAIT = "waiting to resolve remote control preference until authentication is available";
const CODEX_MISSING_BWRAP_WARNING = "Codex could not find bubblewrap on PATH. Install bubblewrap with your OS package manager. See the sandbox prerequisites: https://developers.openai.com/codex/concepts/sandboxing#prerequisites. Codex will use the bundled bubblewrap in the meantime.";
const CODEX_UNIX_SOCKETS_PLATFORM_WARNING = "allowUnixSockets and dangerouslyAllowAllUnixSockets are macOS-only; requests will be rejected on this platform";
const CODEX_UNTRUSTED_PROJECT_WARNING = "until the project is trusted";
const CODEX_UNTRUSTED_WORKSPACE_MESSAGE = /^Project-local config, hooks, and exec policies are disabled in the following folders until the project is trusted, but skills still load\.\n {4}1\. \/home\/node\/workspace\/\.codex\n {7}To load project-local config, hooks, and exec policies, add \/home\/node\/workspace as a trusted project in \S+\/config\.toml\.\n?$/;
const CODEX_STDERR_LINE_LIMIT = 65536;
let codexRemoteControlWaitAt = -Infinity;
let codexUnixSocketsPlatformWarned = false;
function codexStderrLineKept(line, now = Date.now()) {
  if (codexVerboseLog || !line.startsWith("{")) return true;
  if (
    !line.includes('"message":"new"') &&
    !line.includes('"message":"close"') &&
    !line.includes('"message":"enter"') &&
    !line.includes('"message":"exit"') &&
    !line.includes('"message":"websocket client connected"') &&
    !line.includes(CODEX_REMOTE_CONTROL_WAIT) &&
    !line.includes(CODEX_UNIX_SOCKETS_PLATFORM_WARNING) &&
    !line.includes(CODEX_MISSING_BWRAP_WARNING) &&
    !line.includes(CODEX_UNTRUSTED_PROJECT_WARNING)
  ) return true;
  let record;
  try { record = JSON.parse(line); } catch { return true; }
  if (record === null || typeof record !== "object" || record.fields === null || typeof record.fields !== "object") return true;
  const message = record.fields.message;
  if (
    (message === "new" || message === "close" || message === "enter" || message === "exit") &&
    record.span !== null &&
    typeof record.span === "object" &&
    !Array.isArray(record.span)
  ) {
    return (
      (message === "new" || message === "close") &&
      record.target === "codex_core::tasks" &&
      record.span.name === "turn"
    );
  }
  if (
    record.target === "codex_app_server_transport::transport::websocket" &&
    message === "websocket client connected" &&
    /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|\[::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}\]):\d{1,5}$/.test(String(record.fields.peer_addr))
  ) {
    return false;
  }
  if (
    record.target === "codex_app_server_transport::transport::remote_control::websocket" &&
    message === CODEX_REMOTE_CONTROL_WAIT
  ) {
    if (now - codexRemoteControlWaitAt < 600000) return false;
    codexRemoteControlWaitAt = now;
  }
  if (record.target === "codex_app_server" && message === CODEX_MISSING_BWRAP_WARNING) return false;
  if (record.target === "codex_app_server" && typeof message === "string" && CODEX_UNTRUSTED_WORKSPACE_MESSAGE.test(message)) return false;
  if (record.target === "codex_network_proxy::proxy" && message === CODEX_UNIX_SOCKETS_PLATFORM_WARNING) {
    if (codexUnixSocketsPlatformWarned) return false;
    codexUnixSocketsPlatformWarned = true;
  }
  return true;
}
// Resolves when the stream ends. A line longer than the limit is forwarded
// unfiltered as it arrives, so the wrapper never buffers without bound.
function forwardCodexStderr(stream) {
  let pending = "";
  let passthrough = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    pending += chunk;
    let index;
    while ((index = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, index);
      pending = pending.slice(index + 1);
      if (passthrough) {
        process.stderr.write(line + "\n");
        passthrough = false;
      } else if (codexStderrLineKept(line)) {
        process.stderr.write(line + "\n");
      }
    }
    if (pending.length > CODEX_STDERR_LINE_LIMIT) {
      process.stderr.write(pending);
      pending = "";
      passthrough = true;
    }
  });
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (pending !== "" && (passthrough || codexStderrLineKept(pending))) process.stderr.write(pending);
      pending = "";
      resolve();
    };
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });
}
`;

// A failed Codex login or startup model check logs the class of Codex's error output
// (finding 2017), so a sighting can tell a transport failure from a provider answer.
// The output can carry provider text, URLs and the credential, so only a fixed class
// from CODEX_FAILURE_OUTPUT_CLASSES leaves this helper. It reads at most the last
// CODEX_FAILURE_OUTPUT_WINDOW characters and matches them with indexOf and fixed-width
// digit reads, never a regular expression, so its work stays linear in that window.
export const CODEX_FAILURE_OUTPUT_CLASS_HELPER = String.raw`
const CODEX_FAILURE_OUTPUT_WINDOW = 8192;
const CODEX_TLS_FAILURE_MARKERS = ["certificate", "tls handshake", "handshake failure", "unknown issuer"];
const CODEX_NETWORK_FAILURE_MARKERS = [
  "error sending request", "error trying to connect", "tcp connect error", "dns error",
  "failed to lookup address", "name does not resolve", "name or service not known",
  "name has no usable address", "temporary failure in name resolution",
  "connection refused", "connection reset", "connection closed", "connection aborted",
  "broken pipe", "unexpected eof", "network is unreachable", "host is unreachable",
  "no route to host", "timed out", "timeout",
];
// The HTTP status after a "status" or "http" word: the word starts the text or follows
// a space, tab, newline, "(" or ":" (so a URL's "?status=500" names none), then up to
// two ":", "=" or space separators and exactly three digits. Anything else names no status.
const CODEX_FAILURE_STATUS_WORD_STARTS = " \t\n(:";
function codexFailureOutputStatus(text, at, start) {
  if (at > 0 && !CODEX_FAILURE_STATUS_WORD_STARTS.includes(text[at - 1])) return 0;
  let index = start;
  while (index < start + 2 && (text[index] === ":" || text[index] === "=" || text[index] === " ")) index++;
  if (index === start) return 0;
  let status = 0;
  for (const end = index + 3; index < end; index++) {
    const digit = text.charCodeAt(index) - 48;
    if (!(digit >= 0 && digit <= 9)) return 0;
    status = status * 10 + digit;
  }
  const next = text.charCodeAt(index) - 48;
  return next >= 0 && next <= 9 ? 0 : status;
}
function codexFailureOutputClass(output, error) {
  const text = typeof output === "string" ? output.slice(-CODEX_FAILURE_OUTPUT_WINDOW).toLowerCase() : "";
  let rejected = false;
  let serverError = false;
  let otherStatus = false;
  for (const marker of ["status", "http"]) {
    for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) {
      const status = codexFailureOutputStatus(text, at, at + marker.length);
      if (status === 401 || status === 403) rejected = true;
      else if (status >= 500 && status <= 599) serverError = true;
      else if (status >= 400 && status <= 499) otherStatus = true;
    }
  }
  // A status means the provider (or a proxy) answered, so it outranks transport text.
  if (rejected) return "http_401_403";
  if (serverError) return "http_5xx";
  if (otherStatus) return "http_other";
  if (CODEX_TLS_FAILURE_MARKERS.some((marker) => text.includes(marker))) return "tls";
  if (CODEX_NETWORK_FAILURE_MARKERS.some((marker) => text.includes(marker))) return "network";
  if (error?.code === "ETIMEDOUT") return "timeout";
  return text.trim() === "" ? "empty" : "unknown";
}
// codex exec --json reports a failed turn or a fatal error as a turn.failed or error
// event on stdout, often with nothing on stderr (finding 2043). The model check passes
// the events it already parsed; only their message strings are read, newest first, the
// head of each, until one window is full. Nothing else from stdout is read. Every error
// event counts, a recovered stream notice too: the class names the output, while the
// held code and cause name the failure.
function codexFailureEventText(events) {
  const parts = [];
  let length = 0;
  for (let index = events.length - 1; index >= 0 && length < CODEX_FAILURE_OUTPUT_WINDOW; index--) {
    const event = events[index];
    const message = event?.type === "error" ? event.message
      : event?.type === "turn.failed" ? event.error?.message : undefined;
    if (typeof message !== "string") continue;
    const part = message.slice(0, CODEX_FAILURE_OUTPUT_WINDOW - length);
    parts.push(part);
    length += part.length + 1;
  }
  return parts.reverse().join("\n");
}
// The most specific class across the check's stderr and its error events, in the
// classifier's own precedence: a status, then TLS, network, timeout, other text, none.
const CODEX_FAILURE_OUTPUT_PRECEDENCE = [
  "http_401_403", "http_5xx", "http_other", "tls", "network", "timeout", "unknown", "empty",
];
function codexProbeFailureClass(stderr, events, error) {
  const classes = [
    codexFailureOutputClass(stderr, error),
    codexFailureOutputClass(Array.isArray(events) ? codexFailureEventText(events) : "", error),
  ];
  // Both classes are list members, so the fallback is only defensive.
  return CODEX_FAILURE_OUTPUT_PRECEDENCE.find((failureClass) => classes.includes(failureClass)) ?? "unknown";
}
// Owner rule (finding 2017): a failed login or model check whose output names a
// reliability class (a failed or dropped connection, a timeout, a provider or proxy
// 5xx) may pass on its own, so the step tries again within its time budget. A security
// class (a 401 or 403, another 4xx such as a rate limit, TLS) never retries, and output
// that names no class (empty, unknown) keeps the step's own rule.
const CODEX_RELIABILITY_FAILURE_CLASSES = ["network", "timeout", "http_5xx"];
const CODEX_SECURITY_FAILURE_CLASSES = ["http_401_403", "http_other", "tls"];
// The class names the most specific status or transport text, so a 401 beside network
// text, or a proxy 5xx naming a TLS failure, can still class as reliability. Output that
// names a credential, a 401, 403 or 429, a rate or usage limit, any of the classifier's
// TLS markers or a host name that cannot resolve fails the same way again (the model
// check's event rules hold these too), so it vetoes a retry whatever its class. URLs are
// dropped first: Codex names the request URL in a transport error, and a configured
// endpoint's host or path must not turn its retries off. The text is capped by the
// native process's output limit and neither pattern has nested repetition: matching is
// linear.
const CODEX_NO_RETRY_MARKERS = /unauthori[sz]ed|forbidden|credential|api.?key|\b40[13]\b|\b429\b|too many requests|rate.?limit|usage.?limit|quota|name does not resolve|name has no usable address/i;
function codexNoRetryOutput(...texts) {
  return texts.some((text) => {
    if (typeof text !== "string") return false;
    const output = text.replace(/\bhttps?:\/\/[^\s)]*/gi, "");
    const lower = output.toLowerCase();
    return CODEX_NO_RETRY_MARKERS.test(output) ||
      CODEX_TLS_FAILURE_MARKERS.some((marker) => lower.includes(marker));
  });
}
// The wait before retry n: 1 s, doubling, plus up to half again at random so runtimes
// that failed together (a restarted gateway) do not all retry at the same moment.
function codexRetryDelay(retry) {
  return Math.round(1000 * 2 ** (retry - 1) * (1 + Math.random() / 2));
}
`;

// Both the resident HTTP handler and the standalone healthcheck use this RPC boundary.
const CODEX_READINESS_HELPER = String.raw`
function codexReadinessFailure(url, token) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    let timeout;
    const settle = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (socket) {
        if (reason === undefined) {
          // A complete response is authoritative; Codex may omit its close reply.
          // Bound cleanup without making transport closure another health condition.
          const cleanup = setTimeout(() => socket.terminate(), 250);
          cleanup.unref();
          socket.once("close", () => clearTimeout(cleanup));
          socket.close(1000);
        } else {
          socket.terminate();
        }
      }
      resolve(reason);
    };
    try {
      const ReadinessWebSocket = require("ws");
      socket = new ReadinessWebSocket(url, {
        headers: { Authorization: "Bearer " + token },
        perMessageDeflate: false,
        maxPayload: 65536,
      });
    } catch {
      settle("Codex app-server WebSocket unavailable");
      return;
    }
    timeout = setTimeout(() => settle("Codex app-server initialize request timed out"), 2_000);
    socket.on("open", () => {
      // Codex exempts its probe identity from changing the process-wide originator.
      socket.send(JSON.stringify({
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: "codex_app_server_daemon", version: "1.0.0" } },
      }));
    });
    socket.on("message", (data) => {
      if (settled) return;
      let response;
      try {
        response = JSON.parse(data.toString("utf8"));
      } catch {
        settle("Codex app-server initialize response is invalid");
        return;
      }
      if (response?.id !== 1) return;
      if (response.error !== undefined) {
        settle("Codex app-server initialize request failed");
      } else if (typeof response.result?.userAgent !== "string" || !response.result.userAgent.trim()) {
        settle("Codex app-server initialize response is invalid");
      } else {
        // No later RPC needs an initialized notification (which Codex logs).
        settle();
      }
    });
    socket.on("close", () => settle("Codex app-server closed before initialization completed"));
    socket.on("error", () => settle("Codex app-server WebSocket unavailable"));
  });
}
`;

function nativeHttpsProviderArguments(loginMode: "codex_pat" | "chatgptAuthTokens"): string {
  const comment =
    loginMode === "codex_pat"
      ? "// Box's HTTP egress proxy strips Upgrade. An OpenAI provider with native HTTPS\n// retains the account-selected backend URL and PAT authentication."
      : "// The account provider uses native HTTPS with the account-selected backend URL.";
  return String.raw`${comment}
const httpsProviderArguments = loginMode === ${JSON.stringify(loginMode)} && pluginRuntime?.manifest.modelEndpoint === undefined ? [
  "-c", 'model_provider="oce-openai-https"',
  "-c", 'model_providers.oce-openai-https.name="OpenAI"',
  "-c", 'model_providers.oce-openai-https.wire_api="responses"',
  "-c", 'model_providers.oce-openai-https.requires_openai_auth=true',
  "-c", 'model_providers.oce-openai-https.supports_websockets=false',
  "-c", 'model_providers.oce-openai-https.supports_standalone_web_search=true',
] : [];
`;
}

// Only newly admitted OpenShell PAT launches carry this transcript rule.
const OPENSHELL_PAT_RECOVERY = String.raw`
    function openShellPatRecovery(events) {
      if (!providerManagedPat || protectedStartup || pluginRuntime?.manifest.providerTools === "none" ||
          pluginRuntime?.manifest.modelEndpoint !== undefined) return;
      // The released supervisor emits this exact object in either key order.
      const error = "unsupported_l7_protocol";
      const detail = "HTTP upgrade is not supported for REST endpoints; use a separate protocol: websocket endpoint with explicit message rules";
      const refusals = [{ error, detail }, { detail, error }].map(
        (body) => "unexpected status 403 Forbidden: " + JSON.stringify(body) + ", url: wss://chatgpt.com/backend-api/codex/responses");
      const errors = events.filter((event) => event.type === "error");
      const upgrades = new Set(errors.filter(({ message }) => {
        const retry = typeof message === "string" &&
          /^Reconnecting\.\.\. ([1-9][0-9]?)\/([1-9][0-9]?) \(/.exec(message);
        return retry && Number(retry[1]) <= Number(retry[2]) &&
          Number(retry[2]) <= MAX_RECOVERED_STREAM_RETRIES &&
          refusals.some((cause) => message === retry[0] + cause + ")");
      }));
      const advisories = new Set(events.filter((event) => event.type === "item.completed" &&
        event.item?.type === "error" && refusals.some(
          (cause) => event.item.message === "Falling back from WebSockets to HTTPS transport. " + cause)));
      const advisoryIndex = events.findIndex((event) => advisories.has(event));
      const singleThread = events[0]?.type === "thread.started" &&
        !events.slice(1).some((event) => event.type === "thread.started");
      const answerStart = singleThread && upgrades.size === errors.length && advisories.size === 1 &&
        advisoryIndex > events.findLastIndex((event) => upgrades.has(event)) ? advisoryIndex + 1 : undefined;
      return {
        upgrades,
        answerStart,
        afterHttpsAdvisory(event) {
          const boundary = events.slice(0, events.indexOf(event)).findLast((prior) =>
            advisories.has(prior) || upgrades.has(prior) ||
            ["thread.started", "turn.started", "turn.completed"].includes(prior.type));
          return advisories.has(boundary);
        },
      };
    }
    const pat = openShellPatRecovery(events);
    let deniedUpgrade;
`;

// A Sandbox whose egress is an explicit proxy (no direct route; the proxy named in the
// Harness environment) can reach the model only through it, so the authentication probe of
// a program rendered with explicitProxy keeps the standard proxy settings when they are set
// and non-empty. Nothing else of the Harness environment reaches the probe, and the values
// are never logged. A transparent egress sets none of them.
const EXPLICIT_PROXY_PROBE_ENVIRONMENT =
  ', "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"';

export const CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT = "OPENCLAW_SHELL_DIRECT_PLACEHOLDERS";

// Sandbox adoption compares the entire launch command, including the dormant enrollment
// branch. Only current execution admissions reach this program. Never supply enrollment
// inputs or a release key when building a Harness.
// Nested Codex children use their own plugin lifecycle. Keep standalone commands
// stable while omitting the unused native installer from the bounded supervisor.
// explicitProxy also carries the standard proxy settings into the authentication probe
// (see EXPLICIT_PROXY_PROBE_ENVIRONMENT); without it the program renders its existing bytes.
function agentRuntimeEntrypoint({
  nativePlugins = false,
  computeOwned = false,
  withNode = false,
  patRecovery = false,
  boxHttps = false,
  accountHttps = false,
  explicitProxy = false,
  directCredentialShellEnv = false,
  holdProbeDirectoryFailure = false,
} = {}): string {
  const processFailed = patRecovery ? "!cleanExit" : "result.status !== 0 || result.error";
  let httpsArguments = "";
  if (boxHttps) {
    httpsArguments = nativeHttpsProviderArguments("codex_pat");
  } else if (accountHttps) {
    httpsArguments = nativeHttpsProviderArguments("chatgptAuthTokens");
  }
  // Provider-owned Sandbox commands and saved repository comparison inputs retain their bytes.
  const allocateDirectory = String.raw`mkdtempSync(temporaryDirectory.replace(/\/+$/u, "") + "/codex-auth-probe-")`;
  const removeDirectory = "rmSync(directory, { recursive: true, force: true });";
  const probeDirectoryAllocation = holdProbeDirectoryFailure
    ? `  let directory;
  try {
    directory = ${allocateDirectory};`
    : `  const directory = ${allocateDirectory};
  try {`;
  const probeDirectoryCleanup = holdProbeDirectoryFailure
    ? `    if (directory !== undefined) {
      ${removeDirectory}
    }`
    : `    ${removeDirectory}`;
  return String.raw`
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, rmSync } = require("node:fs");
const { spawn, spawnSync } = require("node:child_process");
const { performance } = require("node:perf_hooks");

${pluginRuntimeHelpers(!withNode && !nativePlugins, false, false, !computeOwned, nativePlugins)}
${AUTH_PROBE_FAILURE_HELPER}
${CODEX_FAILURE_OUTPUT_CLASS_HELPER}
${CODEX_STDERR_FILTER_HELPER}
${CODEX_PLUGIN_STDIO_HELPER}
${nativePlugins ? MANAGED_PLUGIN_CREDENTIAL_HELPER + CODEX_IMPORTED_PLUGINS_RUNTIME : ""}${HARNESS_EGRESS_ENROLLMENT_HELPER}
${startupPhaseHelper("agent")}
${computeOwned ? CODEX_READINESS_HELPER + "\n" : ""}
// codex is the npm launcher: a timeout's SIGKILL ended only it and left its native child
// running (finding 2274). Login and the model check run that native binary instead.
function codexExecutable() {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    let root;
    try { root = require("node:fs").realpathSync(directory + "/codex"); } catch { continue; }
    if (!root.endsWith("/@openai/codex/bin/codex.js")) return "codex";
    try { root = require("node:module").createRequire(root).resolve("@openai/codex-linux-" + process.arch + "/package.json"); } catch {}
    return root.slice(0, -12) + "vendor/" + (process.arch === "arm64" ? "aarch64" : "x86_64") + "-unknown-linux-musl/bin/codex";
  }
  return "codex";
}

function agentRuntimeReady() {
  if (
    process.env.OPENCLAW_PLUGIN_READY_MARKER !== undefined &&
    !pluginExistsSync(process.env.OPENCLAW_PLUGIN_READY_MARKER)
  ) {
    return false;
  }
  if (pluginRuntimeStatusPort() !== undefined && pluginStatusReport.phase !== "ready") {
    return false;
  }
${
  computeOwned
    ? ""
    : String.raw`  let ReadinessWebSocket;
  try {
    ReadinessWebSocket = require("ws");
  } catch {
    return false;
  }
`
}  let token = pluginBaseAppServerToken;
  try {
    if (pluginRuntimeStatusPort() !== undefined) {
      token = derivePluginAppServerToken(pluginStatusReport.startupId);
    }
  } catch {
    return false;
  }
${
  computeOwned
    ? "  return codexReadinessFailure(codexAppServerUrl(), token).then((reason) => reason === undefined);"
    : String.raw`  return new Promise((resolve) => {
    let settled = false;
    let timeout;
    const socket = new ReadinessWebSocket(codexAppServerUrl(), {
      headers: { Authorization: "Bearer " + token },
    });
    const settle = (ready) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try {
        if (ready) socket.close();
        else socket.terminate?.();
      } catch {}
      resolve(ready);
    };
    const onSocket = (event, listener) => {
      if (typeof socket.addEventListener === "function") socket.addEventListener(event, listener);
      else socket.on(event, listener);
    };
    timeout = setTimeout(() => settle(false), 2_000);
    onSocket("open", () => settle(true));
    onSocket("error", () => settle(false));
  });`
}
}

startPluginRuntimeStatusServer(agentRuntimeReady);
const loginMode = process.env.CODEX_LOGIN_MODE;
const apiKey = process.env.OPENAI_API_KEY;
const accessToken = process.env.CODEX_ACCESS_TOKEN;
const externalAccount = process.env.OCE_CODEX_CHATGPT_ACCOUNT;
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
if (loginMode !== "chatgptAuthTokens" && externalAccount !== undefined) {
  throw new Error("External ChatGPT metadata requires external authentication.");
}
if (loginMode === "api_key") {
  if (!nonempty(apiKey) || accessToken !== undefined) {
    throw new Error("Codex API-key authentication configuration is invalid.");
  }
} else if (loginMode === "codex_pat") {
  if (!nonempty(accessToken) || apiKey !== undefined) {
    throw new Error("Codex service account token authentication configuration is invalid.");
  }
} else if (loginMode === "chatgptAuthTokens") {
  if ((accessToken !== undefined && !nonempty(accessToken)) || !nonempty(externalAccount) || apiKey !== undefined) {
    throw new Error("Codex external authentication configuration is invalid.");
  }
} else if (loginMode !== "protected-no-inference") {
  throw new Error("Codex authentication mode is missing or unsupported.");
}

const workspaceDirectory = process.env.OPENCLAW_WORKSPACE_DIR ||
  (process.env.HOME || "/home/node") + "/workspace";
if (!workspaceDirectory.startsWith("/")) {
  throw new Error("The Codex workspace directory must be an absolute path.");
}
mkdirSync(process.env.CODEX_HOME, { recursive: true });
mkdirSync(workspaceDirectory, { recursive: true });
if (process.env.OPENCLAW_PLUGIN_READY_MARKER !== undefined) {
  rmSync(process.env.OPENCLAW_PLUGIN_READY_MARKER, { force: true });
}
const pluginRuntime = readPluginRuntime("codex");
if (pluginRuntime !== undefined) {
  assertCodexPluginRuntime(pluginRuntime);
  writeCodexConfigToml(pluginRuntime);
}
${httpsArguments}// A Credential Gateway supplies an opaque token, so native CLI prefix detection cannot
// classify it. The native PAT auth-file contract still hydrates and validates account metadata.
const providerManagedPat = loginMode === "codex_pat" && process.env.OCE_CODEX_CREDENTIAL_SOURCE === "1";
if (providerManagedPat) {
  require("node:fs").writeFileSync(process.env.CODEX_HOME + "/auth.json",
    JSON.stringify({ personal_access_token: accessToken }), { mode: 0o600 });
}
const loginFlag = loginMode === "api_key" ? "--with-api-key" : "--with-access-token";
// Native metrics have a separate upstream exporter default from logs.
const nativeTelemetryArguments = [
  "-c", "otel.exporter=\"none\"",
  "-c", "otel.metrics_exporter=\"none\"",
  "-c", "otel.log_user_prompt=false",
];
const loginArguments = [
  ...nativeTelemetryArguments,
  "-c", "cli_auth_credentials_store=file", "login", providerManagedPat ? "status" : loginFlag,
];
function codexChildEnvironment() {
  const environment = { ...process.env };
  delete environment.APP_SERVER_TOKEN;
  delete environment.APP_TOKEN_SHA;
  if (providerManagedPat) {
    delete environment.CODEX_ACCESS_TOKEN;
  }
  delete environment.OPENCLAW_SHELL_NODE_EXTRA_CA_CERTS;${
    directCredentialShellEnv
      ? `\n  delete environment.${CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT};`
      : ""
  }
  return environment;
}
// Codex gives hook commands its own environment; shell_environment_policy shapes only
// sandboxed commands, which cannot read the hook directory's Gateway CA copy.
function shellNodeCaArguments() {
  const ca = process.env.OPENCLAW_SHELL_NODE_EXTRA_CA_CERTS;
  if (ca === undefined) return [];
  return ca
    ? ["-c", "shell_environment_policy.set.NODE_EXTRA_CA_CERTS=" + JSON.stringify(ca)]
    : ["-c", 'shell_environment_policy.exclude=["NODE_EXTRA_CA_CERTS"]'];
}${
    directCredentialShellEnv
      ? String.raw`
// Codex 0.164.0 strips KEY, SECRET, and TOKEN names from shell tools only when
// shell_environment_policy.ignore_default_excludes=false is set, which this launch does not set.
// Explicitly set the admitted direct credential placeholders validated by the supervisor so
// shell tools receive them under either default.
function shellDirectPlaceholderArguments() {
  const raw = process.env.${CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT};
  if (raw === undefined) return [];
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid direct credential shell environment configuration.");
  }
  const args = [];
  for (const name of Object.keys(parsed).sort()) {
    const value = parsed[name];
    if (
      !/^[A-Z][A-Z0-9_]{0,127}$/.test(name) ||
      name === "OPENAI_API_KEY" ||
      name === "CODEX_ACCESS_TOKEN" ||
      name === "GITHUB_TOKEN" ||
      name === "PATH" ||
      name === "HTTP_PROXY" ||
      name === "HTTPS_PROXY" ||
      name === "ALL_PROXY" ||
      name === "NO_PROXY" ||
      name === "HOME" ||
      name === "SHELL" ||
      name === "ENV" ||
      name === "BASH_ENV" ||
      name === "IFS" ||
      name === "APP_TOKEN_SHA" ||
      name === "EXPERIMENTAL_LINUX_SUPPORT" ||
      /^(?:OPENCLAW_|CODEX_|OCE_|CREDSD_|GIT_|GH_|LD_|DYLD_|NODE_|OCC_|KUBERNETES_|OPENAI_|PYTHON|SSL_|TLS_|NPM_|PNPM_|OTEL_)/.test(
        name,
      ) ||
      typeof value !== "string" ||
      !/^openshell:resolve:env:(?:v[0-9]+|s[0-9a-f]{64})_[A-Z][A-Z0-9_]*$/.test(value) ||
      process.env[name] !== value
    ) {
      throw new Error("Invalid direct credential shell environment entry.");
    }
    args.push("-c", "shell_environment_policy.set." + name + "=" + JSON.stringify(value));
  }
  return args;
}`
      : ""
  }
// Codex reports provider HTTP rejections as "status 401 Unauthorized" or
// "unexpected status 403 Forbidden"; transport failures carry no status.
function codexAuthenticationRejected(message) {
  return typeof message === "string" && /\bstatus 40[13] (Unauthorized|Forbidden)\b/.test(message);
}
const enrollment = pluginRuntime?.manifest.egressEnrollment;
const noInference = loginMode === "protected-no-inference";
if ((enrollment && (enrollment.inference === false) !== noInference) ||
    (noInference && (enrollment?.inference !== false || apiKey !== undefined || accessToken !== undefined))) {
  throw new Error("Protected execution without inference requires its exact non-inference plan.");
}
// Protected startup runs no Codex process, login or model probe until Compute releases it.
const startReleasedCodex = () => {
const loginStartedAt = Date.now();
let login;
let externalAuthenticationUnavailable = false;
if (noInference) {
  login = { status: 0 };
} else if (loginMode === "chatgptAuthTokens") {
  let temporary;
  try {
    const fs = require("node:fs");
    const account = JSON.parse(externalAccount);
    if (!account || !nonempty(account.accountId) || !nonempty(account.planType) ||
        (account.email !== undefined && !nonempty(account.email)) ||
        (account.userId !== undefined && !nonempty(account.userId)) ||
        (account.accountUserId !== undefined && !nonempty(account.accountUserId)) ||
        (account.isFedramp !== undefined && typeof account.isFedramp !== "boolean")) {
      throw new Error("Invalid external account metadata.");
    }
    // External custody can withhold material after withdrawal. Keep the failure
    // observable without starting Codex or using authentication left by an earlier run.
    if (accessToken === undefined) {
      externalAuthenticationUnavailable = true;
      throw new Error("External authentication material is unavailable.");
    }
    // The trusted egress layer owns the real tokens. This JWT carries local metadata only;
    // keep its access placeholder byte-for-byte so the provider can recognize and replace it.
    const claims = {
      email: account.email,
      "https://api.openai.com/auth": {
        chatgpt_account_id: account.accountId,
        chatgpt_plan_type: account.planType,
        chatgpt_user_id: account.userId,
        chatgpt_account_is_fedramp: account.isFedramp ?? false,
      },
    };
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const auth = {
      auth_mode: "chatgptAuthTokens",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: encode({ alg: "none", typ: "JWT" }) + "." + encode(claims) + ".placeholder",
        access_token: accessToken,
        refresh_token: "",
        account_id: account.accountId,
      },
      last_refresh: new Date().toISOString(),
    };
    temporary = mkdtempSync(process.env.CODEX_HOME + "/.external-auth-");
    fs.writeFileSync(temporary + "/auth.json", JSON.stringify(auth), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporary + "/auth.json", process.env.CODEX_HOME + "/auth.json");
    login = { status: 0 };
  } catch {
    login = { status: 1 };
  } finally {
    if (temporary !== undefined) rmSync(temporary, { recursive: true, force: true });
  }
} else {
  // Access-token login validates the credential remotely before saving it, so a
  // timeout or a reliability failure may recover: up to five attempts within the 90 s
  // that three 30 s attempts always had, waiting codexRetryDelay (1, 2, 4, 8 s) after a
  // fast failure so a restarting gateway gets about 15 s (a timed-out attempt has waited
  // already). A rejected credential, a security class or marker, a process error or
  // unclassified output is held at once. API-key login only saves the key. Each failed
  // attempt logs its number and output class, never the output.
  const loginDeadline = performance.now() + 90000;
  for (let attempt = 1; ; attempt++) {
    const attemptStartedAt = performance.now();
    login = spawnSync(codexExecutable(), loginArguments, {
      input: loginMode === "api_key" ? apiKey : accessToken,
      env: codexChildEnvironment(),
      encoding: "utf8",
      stdio: ["pipe", "ignore", "pipe"],
      timeout: Math.min(30000, Math.floor(loginDeadline - attemptStartedAt)), killSignal: "SIGKILL", maxBuffer: 262144,
    });
    if (loginMode === "api_key" || (login.status === 0 && !login.error)) break;
    const timedOut = login.error?.code === "ETIMEDOUT";
    const failureClass = codexFailureOutputClass(login.stderr, login.error);
    console.error(JSON.stringify({
      event: "codex.login",
      attempt,
      elapsedMs: Math.round(performance.now() - attemptStartedAt),
      exitCode: Number.isInteger(login.status) ? login.status : null,
      failureClass,
    }));
    const delay = timedOut ? 0 : codexRetryDelay(attempt);
    if (attempt >= 5 || codexAuthenticationRejected(login.stderr) || codexNoRetryOutput(login.stderr) ||
        CODEX_SECURITY_FAILURE_CLASSES.includes(failureClass) ||
        !(timedOut || (login.error === undefined && CODEX_RELIABILITY_FAILURE_CLASSES.includes(failureClass))) ||
        loginDeadline - performance.now() - delay < 1000) break;
    if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    // A late wake must not leave the next attempt without a timeout.
    if (loginDeadline - performance.now() < 1000) break;
  }
}
// A failed native login names the class of its error output, never the output.
if (!noInference) logStartupPhase("codex-login", loginStartedAt, login.status !== 0 || login.error ? "failed" : "ok", undefined,
  loginMode !== "chatgptAuthTokens" && (login.status !== 0 || login.error)
    ? codexFailureOutputClass(login.stderr, login.error) : undefined);
if (login.status !== 0 || login.error) {
  holdFailedAuthentication(
    "login",
    externalAuthenticationUnavailable || (login.error === undefined && codexAuthenticationRejected(login.stderr))
      ? "AUTHENTICATION_FAILED" : "LOGIN_FAILED",
  );
} else {
delete process.env.CODEX_ACCESS_TOKEN;
delete process.env.OPENAI_API_KEY;
delete process.env.OCE_CODEX_CHATGPT_ACCOUNT;

// Codex reports an in-turn stream retry as a top-level error before retrying the
// same sampling request. Only that exact transient shape, within Codex's small
// retry budget, is recoverable; the turn must still complete successfully.
const MAX_RECOVERED_STREAM_RETRIES = 10;
function isRecoveredNativeStreamError(event) {
  if (event.type !== "error" || typeof event.message !== "string" || event.message.length > 512) return false;
  const match = /^Reconnecting\.\.\. ([1-9][0-9]?)\/([1-9][0-9]?)(?::| -)? (?:\()?stream disconnected (?:before completion|- retrying sampling request)(?:[:.)]|$)/.exec(event.message);
  if (match === null) return false;
  const attempt = Number(match[1]);
  const limit = Number(match[2]);
  if (attempt > limit || limit > MAX_RECOVERED_STREAM_RETRIES) return false;
  return !/auth|unauthori[sz]ed|forbidden|credential|api.?key|\b40[13]\b/i.test(event.message);
}
// Codex reports a provider 429, a rate limit or an exhausted usage quota (such as
// "You've hit your usage limit" or "exceeded retry limit, last status: 429 Too Many
// Requests") as a fatal error event or failed turn; the probe names it rate_limit.
function codexRateLimited(message) {
  return typeof message === "string" &&
    /too many requests|\bstatus:? 429\b|rate[ _-]?limit|usage[ _-]?limit|spend cap|insufficient_quota|exceeded your current quota|(?<!disk )quota exceeded/i.test(message);
}
// A provider 5xx, overload or server error, or a dropped stream or connection can
// pass on its own, so the startup probe tries such a failure once more. A rate limit,
// a credential marker or a Reconnecting notice the recovered-stream rule refused, except
// Codex's network wait, is never transient: the provider account or the event shape
// failed, not the transport. The pinned Codex reports each failed connection to an
// unreachable provider as exactly CODEX_NETWORK_WAIT and keeps waiting, so that attempt
// runs to its timeout and the notice is its transient failure. A network wait with any
// other cause is held: a later Codex that names the cause could name a permanent one.
// Nor is any provider 4xx, whatever its body says: the request itself was refused.
// Codex prints a 400 as its bare body, so an invalid_request_error body counts as one.
// Codex reports a content-filter stop, a host name its musl resolver cannot resolve
// and a rejected certificate (also one a proxy's 5xx names) as a dropped stream or
// error; they fail the same way again. Codex's HTTP client prints a failed connection
// as "error sending request" without its cause, so a DNS or TLS failure it reports
// only that way cannot be told from a dropped connection and keeps its retry.
const CODEX_NETWORK_WAIT = "Reconnecting... waiting for network (Connection failed: error sending request)";
function codexTransientFailure(message, summary) {
  if (typeof message !== "string" || codexRateLimited(message) ||
    /auth|unauthori[sz]ed|forbidden|credential|api.?key|\b40[13]\b/i.test(message) ||
    (/Reconnecting\.\.\./i.test(message) && message !== CODEX_NETWORK_WAIT)) return false;
  if (summary.providerStatus >= 400 && summary.providerStatus < 500) return false;
  if (/invalid_request_error|content_filter|certificate|Name does not resolve|Name has no usable address/i.test(message)) return false;
  return summary.providerStatus >= 500 ||
    /server_error|overloaded|at capacity|high demand|stream disconnected|error sending request|connection (?:failed|reset|refused|closed)|broken pipe/i.test(message);
}
function codexProbeStatusFailure(message, detail, modelId) {
  const summary = providerErrorSummary(message);
  // Codex 0.164 formats a provider JSON error as status + error.message and drops error.code.
  // Recognize that specific 404 for the model sent by this probe, including a reconnect notice.
  if (summary.providerStatus === 404 && summary.providerCode === undefined) {
    const match = /^(?:Reconnecting\.\.\. [1-9]\d*\/[1-9]\d* \()?unexpected status 404 Not Found: The model \x60([^\x60\r\n]+)\x60 does not exist or you do not have access to it\.?(?=$|, |\))/.exec(message);
    if (match?.[1] === modelId) summary.providerCode = "model_not_found";
  }
  if (summary.providerCode === "model_not_found") detail = "model_not_found";
  return {
    ...probeFailure("PROBE_STATUS", codexRateLimited(message) ? "rate_limit" : detail),
    ...summary,
    ...(codexTransientFailure(message, summary) ? { transient: true } : {}),
  };
}

function probeCodexAuthentication(timeout) {
  let result;
  // Set once stdout parsed into well-formed events; malformed output classifies stderr only.
  let parsedEvents;
  const finish = (failure) => ({
    ...(typeof failure === "string" ? { code: failure } : failure),
    // A failed check that ran names the class of its error output (stderr and its
    // error events), never the output.
    ...(failure !== undefined && result !== undefined
      ? { failureClass: codexProbeFailureClass(result.stderr, parsedEvents, result.error) } : {}),
    // Never logged: whether the output names something no retry can change.
    ...(failure !== undefined && result !== undefined && (codexAuthenticationRejected(result.stderr) ||
      codexNoRetryOutput(result.stderr, Array.isArray(parsedEvents) ? codexFailureEventText(parsedEvents) : undefined))
      ? { noRetry: true } : {}),
    exitCode: Number.isInteger(result?.status) ? result.status : null,
    signal: ["SIGKILL", "SIGTERM", "SIGINT"].includes(result?.signal) ? result.signal : null,
  });
  const temporaryDirectory = process.env.TMPDIR || "/tmp";
${probeDirectoryAllocation}
    const selectedModel = process.env.OPENCLAW_HARNESS_MODEL;
    if (typeof selectedModel !== "string" || !/^(openai|codex)\/.+/.test(selectedModel)) return finish("UNAVAILABLE");
    const modelId = selectedModel.slice(selectedModel.indexOf("/") + 1);
    // Pinned native features suppress executable and external tools. Metadata may
    // still advertise apply_patch: read-only + never denies its writes. Any tool
    // event makes this probe unsuccessful, including harmless request_user_input.
    const disabled = [
      "shell_tool", "unified_exec", "code_mode", "code_mode_host", "hooks",
      "apps", "plugins", "remote_plugin", "browser_use", "browser_use_external",
      "browser_use_full_cdp_access", "computer_use", "in_app_browser",
      "image_generation", "view_image", "multi_agent", "multi_agent_v2",
      "sleep_tool", "goals", "workspace_dependencies", "skill_search",
      "skill_mcp_dependency_install", "tool_suggest", "recommended_plugins", "request_permissions_tool",
    ];
    result = spawnSync(codexExecutable(), [
      ...nativeTelemetryArguments,
${boxHttps || accountHttps ? "      ...httpsProviderArguments,\n" : ""}      ...disabled.flatMap((feature) => ["--disable", feature]),
      "-a", "never", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules",
      "--skip-git-repo-check", "--json", "--sandbox", "read-only", "--cd", directory,
      "--model", modelId,
      "-c", "cli_auth_credentials_store=file",
      "-c", 'web_search="disabled"',
      "-c", "project_doc_max_bytes=0",
      "-c", "check_for_update_on_startup=false",
      // The authentication probe ignores user config, so carry the admitted
      // compatible endpoint explicitly and use its HTTPS Responses transport.
      ...(pluginRuntime?.manifest.modelEndpoint === undefined ? [] : [
        "-c", "model_provider=" + JSON.stringify(pluginRuntime.manifest.modelEndpoint.modelProvider),
        "-c", "model_providers." + pluginRuntime.manifest.modelEndpoint.modelProvider + '.name="OpenAI-compatible"',
        "-c", "model_providers." + pluginRuntime.manifest.modelEndpoint.modelProvider + ".base_url=" + JSON.stringify(pluginRuntime.manifest.modelEndpoint.baseUrl),
        "-c", "model_providers." + pluginRuntime.manifest.modelEndpoint.modelProvider + '.wire_api="responses"',
        "-c", "model_providers." + pluginRuntime.manifest.modelEndpoint.modelProvider + ".requires_openai_auth=true",
        "-c", "model_providers." + pluginRuntime.manifest.modelEndpoint.modelProvider + ".supports_websockets=false",
        ...(pluginRuntime.manifest.providerTools !== "none" ? [] : [
          "-c", "model_providers." + pluginRuntime.manifest.modelEndpoint.modelProvider + ".request_max_retries=0",
          "-c", "model_providers." + pluginRuntime.manifest.modelEndpoint.modelProvider + ".stream_max_retries=0",
        ]),
      ]),
      "Reply only READY. Do not use tools.",
    ], {
      cwd: directory,
      // Keep the runtime's TLS trust anchors so a TLS-inspecting egress proxy can serve the probe.
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        CODEX_HOME: process.env.CODEX_HOME,
        RUST_LOG: "error",
        ...Object.fromEntries(
          ["SSL_CERT_FILE", "SSL_CERT_DIR"${explicitProxy ? EXPLICIT_PROXY_PROBE_ENVIRONMENT : ""}]
            .filter((name) => typeof process.env[name] === "string" && process.env[name].length > 0)
            .map((name) => [name, process.env[name]]),
        ),
      },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      timeout, killSignal: "SIGKILL", maxBuffer: 262144,
    });
    const output = result.stdout?.trim() ?? "";
    let events;
    try {
      events = output === "" ? [] : output.split("\n").map((line) => JSON.parse(line));
    } catch {
      return finish(probeFailure("INVALID_OUTPUT", "json"));
    }
    if (events.some((event) => typeof event?.type !== "string")) return finish(probeFailure("INVALID_OUTPUT", "shape"));
    parsedEvents = events;
    // A failed turn caused by provider 401/403 is a deterministic credential
    // rejection; timeouts, 5xx, and transport errors keep their existing codes.
    if (events.some((event) => event.type === "turn.failed" && codexAuthenticationRejected(event.error?.message))) {
      return finish("AUTHENTICATION_FAILED");
    }
    const allowed = new Set(["thread.started", "turn.started", "turn.completed", "item.started", "item.updated", "item.completed"]);
    // Native item.error is advisory (for example missing catalog metadata),
    // distinct from fatal top-level error/turn.failed. Only a bounded, known
    // stream reconnect inside the single model turn may precede its completion;
    // fatal errors and tool items never satisfy this authentication check.
    let turnStarted = false;
    let turnCompleted = false;
    let recoveredStreamErrors = 0;
    // A transient failure is only a retry candidate: a later deterministic failure in
    // the same attempt (a tool event, a rate limit) still holds at once. A transient
    // message is never a recovered stream notice, so no recovered stream error lands here.
    // Codex reconnects after a network wait on its own, so a network wait inside the turn
    // of an attempt that exits 0 with an answer counts as recovered, like a stream notice.
    let transientFailure;
    let unrecoveredTransientFailure = false;
${patRecovery ? OPENSHELL_PAT_RECOVERY : ""}    for (const event of events) {
      if (event.type === "turn.started") turnStarted = true;
      const failure = event.type === "error" ? codexProbeStatusFailure(event.message, "error-event", modelId)
        : event.type === "turn.failed" ? codexProbeStatusFailure(event.error?.message, "turn-failed", modelId) : undefined;
${
  patRecovery
    ? `      const upgradeDenied = pat?.upgrades.has(event);
      if (event.type === "error" && typeof event.message === "string" &&
          !event.message.startsWith("Reconnecting...") && codexAuthenticationRejected(event.message) &&
          pat?.afterHttpsAdvisory(event)) return finish("AUTHENTICATION_FAILED");
`
    : ""
}      // A protected profile (provider tools none) retries nothing, so its transient
      // failure is held like any other error event (finding 1599).
      if (failure?.transient === true && pluginRuntime?.manifest.providerTools !== "none") {
        transientFailure ??= failure;
        if (event.type !== "error" || event.message !== CODEX_NETWORK_WAIT || !turnStarted) unrecoveredTransientFailure = true;
        continue;
      }
      if (event.type === "error") {
        if (pluginRuntime?.manifest.providerTools === "none" || !turnStarted || turnCompleted || ${patRecovery ? "(!upgradeDenied && !isRecoveredNativeStreamError(event))" : "!isRecoveredNativeStreamError(event)"} ||
          ++recoveredStreamErrors > MAX_RECOVERED_STREAM_RETRIES) return finish(failure);
${patRecovery ? "        if (upgradeDenied) deniedUpgrade = failure;\n" : ""}        continue;
      }
      if (event.type === "turn.failed") return finish(failure);
      if (!allowed.has(event.type) ||
        (event.type.startsWith("item.") && !["agent_message", "reasoning", "error"].includes(event.item?.type))) {
        return finish(probeFailure("PROBE_STATUS", event.type.startsWith("item.") ? "tool-event" : "unexpected-event"));
      }
      if (event.type === "turn.completed") turnCompleted = true;
    }
    const answered = events.filter((event) => event.type === "turn.completed").length === 1 &&
      events.filter((event) => event.type === "turn.started").length === 1 &&
      events.at(-1)?.type === "turn.completed" &&
      events${patRecovery ? ".slice(deniedUpgrade === undefined ? 0 : pat.answerStart)" : ""}.some((event) => event.type === "item.completed" && event.item?.type === "agent_message" &&
        typeof event.item.text === "string" && event.item.text.trim().length > 0);
${
  patRecovery
    ? `    const cleanExit = result.status === 0 && !result.error && (deniedUpgrade === undefined || !result.signal);
    if (deniedUpgrade !== undefined && (pat.answerStart === undefined || !answered || !cleanExit)) {
      return finish(deniedUpgrade);
    }
`
    : ""
}    if (transientFailure !== undefined &&
      (unrecoveredTransientFailure || !answered || ${processFailed})) return finish(transientFailure);
    // A timeout cannot make an observed tool call or protocol failure retryable.
    if (result.error?.code === "ETIMEDOUT") return finish("MODEL_PROBE_TIMEOUT");
    // A probe killed from outside (not by its own timeout) may pass on a second try.
    if (${processFailed}) {
      const exit = probeExitFailure(result);
      return finish(result.error === undefined && ["SIGKILL", "SIGTERM"].includes(result.signal) ? { ...exit, transient: true } : exit);
    }
    return finish(answered ? undefined : probeFailure("PROBE_STATUS", "no-reply"));
  } catch {
    return finish(probeFailure("WRAPPER_ERROR"));
  } finally {
${probeDirectoryCleanup}
  }
}

// The model check gets one retry (a held cause says "-attempt2"). A timeout, a transient
// failure the check named, or a Codex exit with no conclusive event whose output names a
// reliability class may pass on its own (owner rule, finding 2017). A credential
// rejection, a security class or a no-retry marker never retries; every other failure
// is deterministic and held at once. This is the one retry decision for the check.
function codexProbeRetryable(result) {
  if (result.code === "AUTHENTICATION_FAILED" || result.noRetry === true ||
    CODEX_SECURITY_FAILURE_CLASSES.includes(result.failureClass)) return false;
  return result.code === "MODEL_PROBE_TIMEOUT" || result.transient === true ||
    (result.cause?.kind === "PROCESS_EXIT" && result.cause.detail?.startsWith("exit-") === true &&
      CODEX_RELIABILITY_FAILURE_CLASSES.includes(result.failureClass));
}

// A single startup budget includes both process attempts and the retry delay.
// No signal handler is installed before app-server starts, so under tini
// SIGTERM ends the probe, its backoff or a held failure at once.
function startAuthenticatedCodex(attempt = 1, deadline = performance.now() + 61000) {
  const startedAt = performance.now();
  const timeout = Math.min(30000, Math.floor(deadline - startedAt));
  if (timeout <= 0) {
    logStartupPhase("model-probe", modelProbeStartedAt, "failed");
    holdFailedAuthentication("model-probe", "MODEL_PROBE_TIMEOUT");
    return;
  }
  // An execution without an inference route may serve its local app protocol, but never probes a model.
  const result = noInference ? {} : probeCodexAuthentication(timeout);
  if (!noInference) console.error(JSON.stringify({
    event: "codex.model_probe",
    attempt,
    elapsedMs: Math.round(performance.now() - startedAt),
    exitCode: result.exitCode,
    signal: result.signal,
    code: result.code ?? "READY",
    cause: result.cause,
    providerStatus: result.providerStatus,
    providerCode: result.providerCode,
    failureClass: result.failureClass,
  }));
  // The second attempt gets at least one second after the delay. A protected profile
  // retries nothing (finding 1599).
  const delay = codexRetryDelay(1);
  if (pluginRuntime?.manifest.providerTools !== "none" && attempt === 1 && codexProbeRetryable(result) &&
      deadline - performance.now() - delay >= 1000) {
    setTimeout(() => startAuthenticatedCodex(2, deadline), delay);
    return;
  }
  if (result.code !== undefined) {
    logStartupPhase("model-probe", modelProbeStartedAt, "failed");
    // The held cause is the last attempt's, and its detail says the check was retried.
    holdFailedAuthentication("model-probe", result.code, attempt > 1 && result.cause?.detail !== undefined
      ? { ...result.cause, detail: result.cause.detail + "-attempt" + attempt }
      : result.cause);
    return;
  }
  if (!noInference) logStartupPhase("model-probe", modelProbeStartedAt);

function forwardTermination(child) {
  let terminating = false;
  const forward = (signal) => {
    if (terminating) return;
    terminating = true;
    child.kill(signal);
    setTimeout(() => child.kill("SIGKILL"), 8_000).unref();
  };
  process.on("SIGTERM", () => forward("SIGTERM"));
  process.on("SIGINT", () => forward("SIGINT"));
}

const configuredTokenSha = process.env.APP_TOKEN_SHA;
if (configuredTokenSha !== undefined && !/^[a-f0-9]{64}$/.test(configuredTokenSha)) {
  throw new Error("Codex app-server token verifier is invalid.");
}
if (configuredTokenSha !== undefined && process.env.APP_SERVER_TOKEN !== undefined) {
  throw new Error("Codex app-server token inputs are mutually exclusive.");
}
if (configuredTokenSha !== undefined && loginMode === "api_key" && hasEnabledPluginSelections(pluginRuntime)) {
  throw new Error("Codex plugins require a ChatGPT login; API-key authentication cannot install them.");
}
if (pluginRuntimeStatusPort() !== undefined) {
  if (configuredTokenSha !== undefined) {
    throw new Error("Codex plugins require the app-server base token.");
  }
  process.env.APP_SERVER_TOKEN = derivePluginAppServerToken(pluginStatusReport.startupId);
}
let digest = configuredTokenSha;
if (digest === undefined) {
  if (typeof process.env.APP_SERVER_TOKEN !== "string" || process.env.APP_SERVER_TOKEN.length === 0) {
    throw new Error("Codex app-server token input is missing.");
  }
  digest = createHash("sha256").update(process.env.APP_SERVER_TOKEN).digest("hex");
}
const nativeArguments = [
    ...nativeTelemetryArguments,
${nativePlugins ? "    ...importedCodexAuthArguments(pluginRuntime.manifest, process.env.CODEX_HOME),\n" : ""}${boxHttps || accountHttps ? "    ...httpsProviderArguments,\n" : ""}    // Preserve the admitted model selection for native policy readback.
    "-c",
    "model=" + JSON.stringify(process.env.OPENCLAW_HARNESS_MODEL.slice(process.env.OPENCLAW_HARNESS_MODEL.indexOf("/") + 1)),
    // Managed container tools must retain the runtime PATH, including Skill dependencies.
    // Login profiles otherwise replace it with the image's system-only PATH.
    "-c",
    "allow_login_shell=false",
    "-c",
    "shell_environment_policy.experimental_use_profile=false",
    "-c",
    "shell_environment_policy.set.PATH=" + JSON.stringify(process.env.PATH ?? ""),
    ...shellNodeCaArguments(),${directCredentialShellEnv ? "\n    ...shellDirectPlaceholderArguments()," : ""}
    ...(loginMode === "chatgptAuthTokens" || providerManagedPat ? ["-c", "cli_auth_credentials_store=file"] : []),
    "app-server",
];
(async () => {
  ${nativePlugins ? "" : "if (configuredTokenSha !== undefined && hasEnabledPluginSelections(pluginRuntime)) "}{
    const preparationStartedAt = Date.now();
    try {
      ${
        nativePlugins
          ? `await prepareImportedCodexPlugins(pluginRuntime.manifest, codexExecutable(), nativeArguments,
        { cwd: workspaceDirectory, env: codexChildEnvironment() });`
          : `await withCodexPluginStdio(codexExecutable(), nativeArguments,
        { cwd: workspaceDirectory, env: codexChildEnvironment() }, (request) =>
          installCodexSelectionSet(pluginRuntime.manifest.selections, [], request));`
      }
      logStartupPhase("plugin-install", preparationStartedAt);
    } catch (error) {
      logStartupPhase("plugin-install", preparationStartedAt, "failed", codexPluginStartupFailureCode(error));
      console.error(JSON.stringify({ event: "codex.plugin_preparation_failed", ...error.preparation }));
      console.error("Codex plugin preparation failed before native WebSocket startup.");
      process.exit(1);
      return;
    }
  }
  publishRuntimeReady();
  // Preparation, when required, has exited before the serving process starts.
  logStartupPhase("native-spawn", startupPhaseOrigin);
  const child = spawn(
    "codex",
    [...nativeArguments, "--listen", "ws://0.0.0.0:" + process.env.APP_SERVER_PORT,
      "--ws-auth", "capability-token", "--ws-token-sha256", digest],
    { stdio: ["inherit", "inherit", "pipe"], cwd: workspaceDirectory, env: codexChildEnvironment() },
  );
  forwardTermination(child);
  const codexStderrDone = child.stderr ? forwardCodexStderr(child.stderr) : Promise.resolve();
  child.on("exit", (code, signal) => {
    const status = code ?? (signal === "SIGTERM" ? 0 : 1);
    // Forward Codex's last lines; a descendant holding the pipe cannot delay exit
    // by more than 2 s. The unref'd timer never keeps an otherwise idle wrapper alive.
    setTimeout(() => process.exit(status), 2000).unref();
    codexStderrDone.then(() => process.exit(status));
  });
  const pluginInstallStartedAt = Date.now();
  let pluginInstallLogged = false;
  try {
    ${
      nativePlugins
        ? ""
        : `if (pluginRuntime !== undefined && configuredTokenSha === undefined) {
      const result = await installCodexPlugins(pluginRuntime, [], codexAppServerRequest);
      logStartupPhase("plugin-install", pluginInstallStartedAt);
      pluginInstallLogged = true;
      publishPluginRuntimeStatus({ phase: "ready", ...result });
    } else {
      if (pluginRuntime !== undefined && !hasEnabledPluginSelections(pluginRuntime)) {
        logStartupPhase("plugin-install", pluginInstallStartedAt);
      }
      publishPluginRuntimeStatus({ phase: "ready", successfulPluginIds: [], failures: [] });
    }`
    }
    pluginRuntimeReady();
  } catch (error) {
    // The phase line (with a fixed code) reaches the log backend; the message stays local.
    // A failure after a logged install (publishing status) is not a plugin-install failure.
    if (pluginRuntime !== undefined && !pluginInstallLogged) {
      logStartupPhase("plugin-install", pluginInstallStartedAt, "failed", error?.startupCode ?? "PLUGIN_NOT_READY");
    }
    console.error("Codex plugin runtime initialization failed: " + pluginRuntimeErrorMessage(error));
    child.kill("SIGTERM");
    process.exit(1);
  }
})();
}
let modelProbeStartedAt = Date.now();
startAuthenticatedCodex();
}
};
const protectedStartup = enrollment !== undefined || noInference ||
  process.env.OPENCLAW_EGRESS_ENROLLMENT_REVISION_ID !== undefined ||
  process.env.OPENCLAW_EGRESS_COMPUTE_RELEASE_PUBLIC_KEY !== undefined;
if (!protectedStartup) {
  startReleasedCodex();
} else {
  const enrollmentStartedAt = Date.now();
  waitForHarnessEgressEnrollment(enrollment).then(() => {
    logStartupPhase("egress-enrollment", enrollmentStartedAt);
    startReleasedCodex();
  }, () => {
    logStartupPhase("egress-enrollment", enrollmentStartedAt, "failed");
    holdFailedAuthentication("egress-enrollment", "UNAVAILABLE");
  });
}
`;
}

export const AGENT_RUNTIME_ENTRYPOINT = agentRuntimeEntrypoint();
export const COMPUTE_AGENT_RUNTIME_ENTRYPOINT = agentRuntimeEntrypoint({
  computeOwned: true,
  holdProbeDirectoryFailure: true,
});
const WORKSPACE_NODE_SETUP_CODE_HELPER = String.raw`
// Match OpenShell's provider-file limit and the native connect target-file limit.
// Bound both delivered bytes and the resulting base64url code before retirement.
const WORKSPACE_NODE_SETUP_MAX_BYTES = 65_536;
function readSetupProjection(path) {
  let descriptor;
  try {
    // Secret-volume symlinks and provider-backed files are intentional inputs.
    descriptor = openSync(path, "r");
    const buffer = Buffer.alloc(WORKSPACE_NODE_SETUP_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > WORKSPACE_NODE_SETUP_MAX_BYTES) return undefined;
    const bytes = buffer.subarray(0, length);
    if (!require("node:buffer").isUtf8(bytes)) return undefined;
    return bytes.toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}
// Both the Gateway's node-only setup producer and the OpenShell provider emit
// this envelope. Native pairing still owns authentication and expiry handling.
function completeSetupCode(payload) {
  if (
    payload === null || typeof payload !== "object" || Array.isArray(payload) ||
    typeof payload.bootstrapToken !== "string" || payload.bootstrapToken.trim() === "" ||
    typeof payload.url !== "string" || payload.url.trim() === "" ||
    !Number.isSafeInteger(payload.expiresAtMs) || payload.expiresAtMs < 0 ||
    Object.keys(payload).some((key) => !["url", "bootstrapToken", "expiresAtMs", "tlsFingerprint"].includes(key))
  ) return undefined;
  try {
    const rawUrl = payload.url.trim();
    if (!/^wss?:\/\/[^/\\]/iu.test(rawUrl) || /[\u0000-\u0020\\]/u.test(rawUrl)) return undefined;
    const url = new URL(rawUrl);
    if (
      (url.protocol !== "ws:" && url.protocol !== "wss:") ||
      url.username || url.password || url.search || url.hash
    ) return undefined;
    let tlsFingerprint;
    if (payload.tlsFingerprint !== undefined) {
      if (url.protocol !== "wss:" || typeof payload.tlsFingerprint !== "string") return undefined;
      const fingerprint = payload.tlsFingerprint.trim().replace(/^sha256:/iu, "");
      if (!/^[a-f0-9]{64}$/iu.test(fingerprint) && !/^(?:[a-f0-9]{2}:){31}[a-f0-9]{2}$/iu.test(fingerprint)) return undefined;
      tlsFingerprint = fingerprint.replaceAll(":", "").toLowerCase();
    }
    // Compare decoded content, not projection formatting, JSON property order,
    // or the optional oc-pair prefix. Rewriting the same setup is not renewal.
    const encoded = Buffer.from(JSON.stringify({
      url: url.origin + (url.pathname === "/" ? "" : url.pathname),
      bootstrapToken: payload.bootstrapToken.trim(),
      expiresAtMs: payload.expiresAtMs,
      ...(tlsFingerprint === undefined ? {} : { tlsFingerprint }),
    }), "utf8").toString("base64url");
    return encoded.length <= WORKSPACE_NODE_SETUP_MAX_BYTES ? encoded : undefined;
  } catch {
    return undefined;
  }
}
`;

// Kubernetes Codex implementation: this file-only node is not an OpenClaw
// execution worker; its explicit command allowlist disables worker hosting.
// It serves files while Codex restarts. Reuse Codex login/plugin initialization
// for each Codex start; other Harnesses need their own execution composition.
// Codex starts from bounded program pieces, like the container that runs this.
//
// A Deployment-backed Harness starts before its node setup exists and reads the
// code from OPENCLAW_NODE_SETUP_PATH, an optional Secret volume. Codex starts at
// once; the node slot starts when the file holds a complete code. The controller
// removes the code after pairing, so a later start without it reconnects with
// the saved device identity. No deadline here: the controller's convergence
// deadline governs a setup that never arrives. SandboxDriver Harnesses still
// receive OPENCLAW_NODE_SETUP_CODE in the environment.

// The legacy launcher is part of the immutable requirements for existing revisions.
function nativeHookDirectorySetup(mounted: boolean): string {
  if (mounted) {
    return String.raw`function prepareHookDirectory() {
  // A provider may mount just this directory while keeping HOME read-only.
  mkdirSync(hookDirectory, { recursive: true, mode: 0o700 });
  const flags = hookStorageFs.constants;
  const fd = openSync(hookDirectory, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700) {
      throw new Error("Native hook storage must be private and owned by the Harness.");
    }
    const held = "/proc/self/fd/" + fd;
    for (const entry of hookStorageFs.readdirSync(held)) {
      rmSync(join(held, entry), { recursive: true, force: true });
    }
    if (hookCa) {
      writeFileSync(join(held, "gateway-ca.pem"), hookCa, { mode: 0o600, flag: "wx" });
    }
  } finally {
    closeSync(fd);
  }
}`;
  }
  return String.raw`function prepareHookDirectory() {
  rmSync(hookDirectory, { recursive: true, force: true });
  mkdirSync(hookDirectory, { mode: 0o700 });
  chmodSync(hookDirectory, 0o700);
  if (hookCa) {
    writeFileSync(join(hookDirectory, "gateway-ca.pem"), hookCa, { mode: 0o600, flag: "wx" });
  }
}`;
}

function agentWithNodeEntrypoint(
  childArguments: readonly string[],
  mountedHookDirectory = false,
  role: "combined" | "file-node" | "codex" = "combined",
  seedWorkspace = false,
): string {
  const hookStorageImport = mountedHookDirectory
    ? '\nconst hookStorageFs = require("node:fs");'
    : "";
  const includeNode = role !== "codex";
  const includeCodex = role !== "file-node";
  return String.raw`
const { chmodSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync, rmSync } = require("node:fs");${hookStorageImport}
const { join } = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { createServer: readinessCreateServer } = require("node:http");
${WORKSPACE_ASSET_HELPERS}
${startupPhaseHelper("agent")}
${openClawStateMigrationHelper("Harness", "deploy the Agent again", { releaseExitedState: true })}
${EXITED_OPENCLAW_STATE_RELEASE}
${OPENCLAW_STATE_LOCK_INSPECTION}
// The Codex child serves this container's runtime status, and it starts only after the
// node state is current and the workspace is initialized. A failure before then is held
// here with the named step in the log and its check served in Codex's place.
${SUPERVISOR_HELD_FAILURE_HELPER}${
    role === "file-node"
      ? String.raw`
function publishWorkspaceOutcome(check) {
  const path = "/run/oce-workspace/outcome.sock";
  const outcome = check === undefined ? { state: "ready" } : {
    state: "failed",
    runtimeFailure: { component: "agent", check, checkedAt: new Date().toISOString(), code: "UNAVAILABLE" },
  };
  rmSync(path, { force: true });
  require("node:net").createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.end(JSON.stringify(outcome));
  }).listen(path);
}
`
      : ""
  }
${
  includeNode
    ? String.raw`const state = process.env.OPENCLAW_NODE_STATE_DIR;
const setupEnvironment = process.env.OPENCLAW_NODE_SETUP_CODE;
const setupPath = process.env.OPENCLAW_NODE_SETUP_PATH;
const setupEnvelopePath = process.env.OPENCLAW_NODE_SETUP_ENVELOPE;
const workspaceDirectory = process.env.OPENCLAW_WORKSPACE_DIR ||
  (process.env.HOME || "/home/node") + "/workspace";
const providerSetup = Boolean(setupEnvelopePath);
if (
  !state ||
  !workspaceDirectory.startsWith("/") ||
  [Boolean(setupEnvironment), Boolean(setupPath), providerSetup].filter(Boolean).length !== 1
) {
  throw new Error("The workspace node is not provisioned.");
}
mkdirSync(state, { recursive: true, mode: 0o700 });
// PVC parents can propagate setgid even with mkdir's 0700 mode. Keep the
// process-owned node state private before OpenClaw creates its child directories.
chmodSync(state, 0o700);
`
    : ""
}initializeRuntimeAssets();
publishAgentPluginSkillPath();
${
  includeNode
    ? String.raw`const configPath = join(state, "openclaw.json");
writeFileSync(configPath, JSON.stringify({
  agents: { defaults: JSON.parse(process.env.OPENCLAW_WORKSPACE_BOOTSTRAP || "{}") },
  plugins: {
    allow: ["file-transfer"],
    slots: { memory: "none" },
    entries: { "file-transfer": { enabled: true } },
  },
}), { mode: 0o600 });
`
    : ""
}// Both the node file worker and Codex execute installed Skill dependencies.
const harnessPath = [
  process.env.PATH,
  runtimeHomeDirectory + "/.local/bin",
  runtimeOpenClawDirectory + "/tools/node/npm/bin",
].filter(Boolean).join(":");
${
  includeNode
    ? String.raw`const nodeEnv = {
  HOME: process.env.HOME,
  // Persistent mount ancestors can be root-owned and group-writable. Keep
  // SQLite staging beneath the container's sticky /tmp; OpenClaw owns its private children.
  XDG_CACHE_HOME: "/tmp",
  PATH: harnessPath,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF: "1",
  OPENCLAW_NO_AUTO_UPDATE: "1",
};
if (process.env.OPENCLAW_NODE_CA_PEM) {
  const caPath = join(state, "gateway-ca.pem");
  writeFileSync(caPath, process.env.OPENCLAW_NODE_CA_PEM, { mode: 0o600 });
  nodeEnv.NODE_EXTRA_CA_CERTS = caPath;
} else if (process.env.OPENCLAW_NODE_CA_PATH) {
  nodeEnv.NODE_EXTRA_CA_CERTS = process.env.OPENCLAW_NODE_CA_PATH;
}
// At most 64 KiB of a native setup output file: its start, or its end for a tail.
function workspaceBaselineOutput(path, tail = false) {
  const descriptor = openSync(path, "r");
  try {
    const size = fstatSync(descriptor).size;
    const buffer = Buffer.alloc(Math.min(size, 65536));
    const length = readSync(descriptor, buffer, 0, buffer.length, tail ? size - buffer.length : 0);
    return buffer.toString("utf8", 0, length);
  } finally {
    closeSync(descriptor);
  }
}
// OpenClaw's recovery hints name commands (doctor, config validate) that no Agent
// user can run in this container: the Harness runs Doctor itself, and its failure
// line names the remedy (finding 2699). A hint names the command itself, so a
// path such as a .doctor-importing claim under .openclaw is no hint. A sentence
// that opens with a hint is dropped; a hint in parentheses or in a later clause
// after ";" is cut, keeping the cause before it (finding 2701).
const OPENCLAW_COMMAND_HINT = /\bopenclaw(?:\s+--profile\s+\S+)?\s+(?:doctor|config\s+validate)\b/i;
function withoutOpenClawCommandHints(text) {
  return text.split(/(?<=\.)\s+/).flatMap((sentence) => {
    if (/\bdoctor commands\b/i.test(sentence)) return [];
    if (!OPENCLAW_COMMAND_HINT.test(sentence)) return [sentence];
    const clauses = sentence
      .replace(/\s*\([^()]*\)/g, (group) => OPENCLAW_COMMAND_HINT.test(group) ? "" : group)
      .split(/\s*;\s*/);
    if (OPENCLAW_COMMAND_HINT.test(clauses[0])) return [];
    const kept = clauses.filter((clause) => !OPENCLAW_COMMAND_HINT.test(clause)).join("; ").replace(/[\s.,:;]+$/, "");
    return kept === "" ? [] : [/[.!?]$/.test(sentence) ? kept + "." : kept];
  }).join(" ");
}
// What a failed native setup reported: its message on one line of at most 400
// characters, and up to five invalid setting paths (names, never values).
${OPENCLAW_CONFIG_ISSUE_HELPER}
function workspaceBaselineReport(path) {
  let reported;
  try {
    reported = JSON.parse(workspaceBaselineOutput(path));
  } catch {}
  const message = reported?.error?.message;
  const settings = openClawConfigIssues(reported?.issues).map((issue) => issue.path);
  // A message that is only a hint is still what OpenClaw reported: keep it whole.
  const collapsed = typeof message === "string"
    ? message.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim()
    : "";
  const summary = (withoutOpenClawCommandHints(collapsed) || collapsed).slice(0, 400).replace(/\.$/, "");
  return (summary === "" ? "reported no error message" : "reported: " + summary) +
    (settings.length > 0 ? " (invalid settings: " + settings.join(", ") + ")." : ".");
}
// Doctor and native setup take the node state's owner lock, which every later revision's
// Harness on the workspace claim needs. When OpenClaw refuses a holder it cannot verify
// stopped, such as a Pod killed while it held the lock, a failed step is held as check
// gateway-state-lock, the Gateway's, with OpenClaw's holders in the log (findings 3288,
// 3345). The Harness never recovers a lock it cannot prove stopped; an operator does.
function holdUnverifiableStateLock(check) {
  const holders = openClawStateLockHolders(nodeEnv);
  if (holders?.length > 0) {
    console.error(${JSON.stringify(unverifiableStateLockLine("Harness"))} + holders.join(" "));
    check = "gateway-state-lock";
  }
  ${role === "file-node" ? "publishWorkspaceOutcome(check);\n  " : ""}holdStartupFailure(check, "UNAVAILABLE");
}
// The node state on the Agent's workspace claim outlives runtime image upgrades.
// Native setup and both children open it, so Doctor migrates it first, with the
// node's environment only: no model credential reaches Doctor. A failure holds
// the Harness unready rather than restarting into another Doctor backup.
(async () => {
const outdatedDatabases = outdatedOpenClawDatabases(state);
if ((outdatedDatabases.length > 0 || openClawMaintenancePending(state)) && !(await migrateOpenClawState(state, outdatedDatabases, nodeEnv))) {
  holdUnverifiableStateLock("state-migration");
  return;
}
// The workspace belongs to the Harness. Native setup creates missing defaults
// without replacing owner edits; neither child may serve an uninitialized workspace.
// Its JSON result goes to a file: a pipe would need the whole result buffered, and
// spawnSync killed a child whose output outgrew it, failing a setup that succeeded.
// The result is a multi-line document that runtime logs withhold as a possible
// payload, so a failure names only its message and invalid setting paths, on one
// bounded line. A failure holds the Harness: a restart would run the same setup on
// the same configuration.
const baselineStartedAt = Date.now();
const baselineResultPath = join(state, "workspace-baseline.json");
const baselineResult = openSync(baselineResultPath, "w", 0o600);
// Setup's diagnostics are replayed once it ends, at most their last 64 KiB,
// without OpenClaw's recovery hints.
const baselineOutputPath = join(state, "workspace-baseline.log");
const baselineOutput = openSync(baselineOutputPath, "w", 0o600);
let baseline;
try {
  // Setup holds the node state's owner lock on the workspace claim, which every
  // later revision's Harness opens. A Pod stopped during setup lets it finish and
  // release the lock before the container ends.
  baseline = await runOpenClawStateOwner(
    ["setup", "--baseline", "--workspace", workspaceDirectory, "--json"],
    { env: nodeEnv, stdio: ["inherit", baselineResult, baselineOutput] },
    { forwardStop: false },
  );
} finally {
  closeSync(baselineResult);
  closeSync(baselineOutput);
}
// A setup that started and did not exit 0, such as one killed, may leave its records.
if (!baseline.error && baseline.status !== 0) releaseExitedOpenClawState(nodeEnv);${
        seedWorkspace
          ? String.raw`
let workspaceSetupCommand = "openclaw setup --baseline";
const workspaceBootstrap = JSON.parse(process.env.OPENCLAW_WORKSPACE_BOOTSTRAP || "{}");
if (!baseline.error && baseline.status === 0 && !baseline.terminating && workspaceBootstrap.skipBootstrap !== true) {
  workspaceSetupCommand = "openclaw setup --non-interactive";
  const scratch = require("node:fs").mkdtempSync(join(require("node:os").tmpdir(), "oce-workspace-seed-"));
  const seedConfig = join(scratch, "openclaw.json");
  try {
    writeFileSync(seedConfig, JSON.stringify({
      agents: { defaults: workspaceBootstrap, entries: { main: { workspace: workspaceDirectory } } },
      gateway: { mode: "local" },
    }), { mode: 0o600 });
    const seedResult = openSync(baselineResultPath, "w", 0o600);
    try {
      const seedOutput = openSync(baselineOutputPath, "a", 0o600);
      try {
        baseline = await runOpenClawStateOwner(
          [...${JSON.stringify(OPENCLAW_WORKSPACE_SEED_ARGUMENTS)}, workspaceDirectory],
          {
            env: { ...nodeEnv, OPENCLAW_STATE_DIR: scratch, OPENCLAW_CONFIG_PATH: seedConfig },
            stdio: ["inherit", seedResult, seedOutput],
          },
          { forwardStop: false },
        );
      } finally {
        closeSync(seedOutput);
      }
    } finally {
      closeSync(seedResult);
    }
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); }
    catch (error) { if (!baseline.error && baseline.status === 0) throw error; }
  }
}
`
          : "\n"
      }if (baseline.terminating) process.exit(0);
try {
  for (const line of workspaceBaselineOutput(baselineOutputPath, true).split("\n")) {
    const kept = withoutOpenClawCommandHints(line);
    if (kept.trim() !== "") console.error(kept);
  }
} catch {}
if (baseline.error || baseline.status !== 0) {
  logStartupPhase("workspace-baseline", baselineStartedAt, "failed");
  console.error(
    "Workspace initialization failed: ${seedWorkspace ? '" + workspaceSetupCommand + "' : "openclaw setup --baseline"} (" +
      (baseline.error
        ? "error-" + (/^E[A-Z0-9]{1,15}$/.test(baseline.error.code) ? baseline.error.code : "spawn")
        : baseline.signal ?? "exit-" + baseline.status) +
      ") " + workspaceBaselineReport(baselineResultPath) +
      " Codex was not started. Fix the cause, then deploy the Agent again.",
  );
  holdUnverifiableStateLock("workspace-baseline");
  return;
}
logStartupPhase("workspace-baseline", baselineStartedAt);
`
    : "(async () => {\n"
}${
    includeCodex
      ? String.raw`const codexEnv = { ...process.env, PATH: harnessPath };
// Per-run hook capabilities are delivered by the authenticated app-server connection.
// Keep them outside the model workspace and the file-transfer plugin's roots.
const hookDirectory = join(process.env.HOME, ${JSON.stringify(NATIVE_HOOK_CREDENTIAL_DIRECTORY)});
// Hook commands call the Gateway route; they trust the CA the node uses. A SandboxDriver
// delivers that CA as a file (OPENCLAW_NODE_CA_PATH) instead of the PEM variable.
let gatewayCa = process.env.OPENCLAW_NODE_CA_PEM || "";
if (!gatewayCa && process.env.OPENCLAW_NODE_CA_PATH) {
  try {
    gatewayCa = readFileSync(process.env.OPENCLAW_NODE_CA_PATH, "utf8").trim();
  } catch (error) {
    console.error("Codex hook commands start without the Gateway CA: " + (error.code || "unreadable"));
  }
}
let hookCa = "";
if (gatewayCa) {
  const inheritedCa = process.env.NODE_EXTRA_CA_CERTS
    ? readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8")
    : "";
  hookCa = [inheritedCa, gatewayCa].filter(Boolean).join("\n");
  // Hook commands run outside the Codex sandbox with Codex's own environment. Sandboxed
  // commands cannot read the hook directory, so they keep the Pod's own CA setting.
  codexEnv.OPENCLAW_SHELL_NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS || "";
  codexEnv.NODE_EXTRA_CA_CERTS = join(hookDirectory, "gateway-ca.pem");
}
// Harness code runs as this user and can replace the directory, for example with a
// symlink into the workspace, and on OpenShell HOME survives restarts. Each Codex start
// removes whatever is there (a link itself, never its target) and creates a fresh 0700
// directory; the CA copy is created exclusively, so it never follows a link. Credentials
// left there belong to the previous Codex process's relays; the Gateway writes a new one
// for each new or resumed run.
${nativeHookDirectorySetup(mountedHookDirectory)}
delete codexEnv.OPENCLAW_NODE_SETUP_CODE;
delete codexEnv.OPENCLAW_NODE_SETUP_PATH;
delete codexEnv.OPENCLAW_NODE_SETUP_ENVELOPE;
delete codexEnv.OPENCLAW_NODE_CA_PEM;
delete codexEnv.OPENCLAW_NODE_CA_PATH;
delete codexEnv.OPENCLAW_NODE_STATE_DIR;
delete codexEnv.OPENCLAW_WORKSPACE_BOOTSTRAP;
delete codexEnv.OPENCLAW_NODE_DISPLAY_NAME;
`
      : ""
  }${
    includeNode
      ? String.raw`// The node saves its first display name (the first Pod's host name) and reuses
// it across revisions unless told otherwise; the controller names it after the Agent.
const nodeDisplayName = process.env.OPENCLAW_NODE_DISPLAY_NAME;
const nodeCommands = [
  ...(nodeDisplayName ? ["--display-name", nodeDisplayName] : []),
  "--commands", "file.fetch,file.stat,file.write,file.create,dir.list,workspace.memory,workspace.skills",
];
// The kubelet swaps Secret volume contents atomically, but an empty, truncated
// or otherwise undecodable code is treated as absent and never started.
// Provider snapshots can change after setup renewal. Refresh the cached value
// whenever the projection is readable and retain the latest complete snapshot
// as a fallback while the projection is temporarily absent.
let cachedProviderSetupCode;
${WORKSPACE_NODE_SETUP_CODE_HELPER}
function readSetupCode({ allowCachedProviderSetup = false } = {}) {
  if (setupEnvironment) return setupEnvironment;
  if (providerSetup) {
    try {
      const content = readSetupProjection(setupEnvelopePath);
      if (content === undefined) return allowCachedProviderSetup ? cachedProviderSetupCode : undefined;
      const payload = JSON.parse(content);
      const code = completeSetupCode(payload);
      if (code === undefined) {
        return undefined;
      }
      cachedProviderSetupCode = code;
      return code;
    } catch {
      return allowCachedProviderSetup ? cachedProviderSetupCode : undefined;
    }
  }
  let code;
  try {
    code = readSetupProjection(setupPath)?.trim();
    if (code === undefined) return undefined;
  } catch {
    return undefined;
  }
  const encoded = code.toLowerCase().startsWith("oc-pair://") ? code.slice("oc-pair://".length) : code;
  if (!/^[A-Za-z0-9_-]+$/u.test(encoded)) return undefined;
  try {
    const decoded = Buffer.from(encoded, "base64url");
    if (!require("node:buffer").isUtf8(decoded)) return undefined;
    const payload = JSON.parse(decoded.toString("utf8"));
    return completeSetupCode(payload);
  } catch {
    return undefined;
  }
}
// "unknown" until checked; pairing can create the identity, so a start with a
// code resets it. Only a missing code triggers the check. A failed or timed-out
// probe (CPU contention while Codex starts) is not proof of absence, and a later
// start may need the identity after the controller removed the code, so any
// result other than "present" is re-checked with a bounded backoff.
let savedIdentity = "unknown";
let identityRetryAt = 0;
let identityBackoff = 2_000;
function checkSavedIdentity() {
  savedIdentity = "checking";
  execFile(process.execPath, ["/app/openclaw.mjs", "node", "identity", "--json"],
    { env: nodeEnv, timeout: 30_000 }, (error, stdout) => {
      let deviceId;
      try { deviceId = JSON.parse(stdout).deviceId; } catch {}
      if (!error && /^[a-f0-9]{64}$/u.test(deviceId ?? "")) {
        savedIdentity = "present";
        return;
      }
      savedIdentity = "unknown";
      identityRetryAt = Date.now() + identityBackoff;
      identityBackoff = Math.min(identityBackoff * 2, 30_000);
    });
}
let nodeSetupWait;
let runningSetupCode;
let pendingSetupCode;
function nodeArguments() {
  // A cached provider setup bridges launch-time gaps, but cannot initiate renewal.
  const code = readSetupCode({ allowCachedProviderSetup: true }) ?? pendingSetupCode;
  ${role === "file-node" ? 'const pairingMode = pendingSetupCode === undefined ? "--pair-if-needed" : "--pair-or-reconnect";\n  ' : ""}pendingSetupCode = undefined;
  runningSetupCode = code;
  if (code !== undefined) {
    savedIdentity = "unknown";
    identityRetryAt = 0;
    identityBackoff = 2_000;
    return ["/app/openclaw.mjs", "node", "run", ${role === "file-node" ? "pairingMode" : '"--pair-or-reconnect"'}, code, ...nodeCommands];
  }
  if (savedIdentity === "present") return ["/app/openclaw.mjs", "node", "run", ...nodeCommands];
  if (savedIdentity === "unknown" && Date.now() >= identityRetryAt) checkSavedIdentity();
  return undefined;
}
`
      : ""
  }const processes = [
${
  includeNode
    ? String.raw`  { name: "workspace node", args: nodeArguments, env: nodeEnv },
`
    : ""
}${
    includeCodex
      ? String.raw`  {
    name: "Codex",
    args: ${JSON.stringify(["-e", ...childArguments])},
    env: codexEnv,
    prepare: prepareHookDirectory,
  },
`
      : ""
  }];
let stopping = false;
// An OpenShell Sandbox reports EPERM for a group left with only zombies, as Darwin
// does. Signal the child itself then; a supervisor crash would end node retries.
function killGroup(child, signal) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (error) {
    if (error.code === "EPERM") child.kill(signal);
    else if (error.code !== "ESRCH") throw error;
  }
}
function start(slot) {
  if (stopping) return;
  const args = typeof slot.args === "function" ? slot.args() : slot.args;
  if (args === undefined) {
    slot.timer = setTimeout(() => start(slot), 250);
    return;
  }
  if (typeof slot.args === "function" && nodeSetupWait !== undefined) {
    logStartupPhase("node-setup", nodeSetupWait);
    nodeSetupWait = undefined;
  }
  try {
    slot.prepare?.();
    slot.prepareDelay = undefined;
  } catch (error) {
    slot.prepareDelay = Math.min((slot.prepareDelay ?? 500) * 2, 30_000);
    console.error(slot.name + " start preparation failed: " + (error.code || "error"));
    slot.timer = setTimeout(() => start(slot), slot.prepareDelay);
    return;
  }
  const child = spawn(process.execPath, args, {
    env: slot.env, stdio: "inherit", detached: true,
  });
  slot.child = child;
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(slot.retirementTimer);
    slot.retirementTimer = undefined;
    slot.child = undefined;
    if (stopping) {
      if (processes.every((entry) => !entry.child)) process.exit(0);
    } else {
      slot.timer = setTimeout(() => start(slot), 1_000);
    }
  }
  child.on("error", (error) => {
    try {
      const codes = ["ENOENT", "EACCES", "ENOMEM", "E2BIG", "EMFILE", "ENFILE"];
      console.error(JSON.stringify({ event: "runtime.process_error", component: slot.name === "Codex" ? "codex-wrapper" : "workspace-node", code: codes.includes(error?.code) ? error.code : "OTHER" }));
    } catch {
      // A diagnostic failure cannot change the existing start-error recovery.
    }
    console.error(slot.name + " failed to start.");
    finish();
  });
  child.on("exit", (code, signal) => {
    try {
      const signals = ["SIGINT", "SIGTERM", "SIGKILL", "SIGSEGV", "SIGABRT", "SIGHUP", "SIGBUS", "SIGPIPE"];
      let observedSignal = null;
      if (signal !== null) {
        observedSignal = signals.includes(signal) ? signal : "OTHER";
      }
      console.error(JSON.stringify({
        event: "runtime.process_exit",
        component: slot.name === "Codex" ? "codex-wrapper" : "workspace-node",
        exitCode: Number.isInteger(code) && code >= 0 && code <= 255 ? code : null,
        signal: observedSignal,
        stopping,
      }));
    } catch {
      // Reporting must not change the existing group retirement or restart schedule.
    }
    // The Codex wrapper may exit after plugin failure while its app-server is
    // still shutting down. Retire that group before starting another wrapper.
    killGroup(child, "SIGKILL");
    finish();
  });
}
// A refreshed Secret or provider projection must reach an already-connected node.
// Retire only its owned process group; Codex keeps running and the replacement reads
// the latest complete setup. Missing projections and code removal do not interrupt it.
${
  includeNode
    ? String.raw`const workspaceNode = processes[0];
const setupRefreshTimer = setupEnvironment ? undefined : setInterval(() => {
  if (stopping || !workspaceNode.child) return;
  const code = readSetupCode();
  if (code === undefined) return;
  if (workspaceNode.retirementTimer !== undefined) {
    pendingSetupCode = code;
    return;
  }
  if (code === runningSetupCode) return;
  pendingSetupCode = code;
  const child = workspaceNode.child;
  killGroup(child, "SIGTERM");
  workspaceNode.retirementTimer = setTimeout(() => killGroup(child, "SIGKILL"), 5_000);
}, 1_000);
setupRefreshTimer?.unref();
`
    : "const setupRefreshTimer = undefined;"
}function stop(signal) {
  if (stopping) return;
  stopping = true;
  clearInterval(setupRefreshTimer);
  for (const slot of processes) {
    clearTimeout(slot.timer);
    clearTimeout(slot.retirementTimer);
    killGroup(slot.child, signal);
  }
  if (processes.every((slot) => !slot.child)) process.exit(0);
  setTimeout(() => {
    for (const slot of processes) killGroup(slot.child, "SIGKILL");
    process.exit(1);
  }, 9_000).unref();
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
logStartupPhase("supervisor-spawn", startupPhaseOrigin);
${includeNode ? "nodeSetupWait = Date.now();" : ""}
// Codex first: it does not wait for the node setup.
for (const slot of [...processes].reverse()) start(slot);${role === "file-node" ? "\npublishWorkspaceOutcome();" : ""}
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
`;
}

const providerCodexChild = agentRuntimeEntrypoint({ withNode: true });
const providerCodexArguments = nodeProgramArguments(providerCodexChild);
// Only split the exact provider launcher Compute rendered. An unknown or customized
// command must never silently lose its initialization or gain a companion process.
export function splitBoxWorkspaceLaunch(command: readonly string[], setupVerifier: string) {
  const args = nodeProgramArguments(
    agentRuntimeEntrypoint({ withNode: true, explicitProxy: true }),
  );
  const expected = [
    ...RUNTIME_WRAPPER_COMMAND,
    ...nodeProgramArguments(setupVerifier + agentWithNodeEntrypoint(args, true)),
  ];
  if (command.length !== expected.length || expected.some((part, i) => part !== command[i])) {
    return undefined;
  }
  return {
    codex: [
      "node",
      "-e",
      ...nodeProgramArguments(
        setupVerifier +
          agentWithNodeEntrypoint(
            nodeProgramArguments(
              agentRuntimeEntrypoint({ withNode: true, boxHttps: true, explicitProxy: true }),
            ),
            true,
            "codex",
          ),
      ),
    ],
    fileNode: [
      ...RUNTIME_WRAPPER_COMMAND,
      ...nodeProgramArguments(setupVerifier + agentWithNodeEntrypoint([], false, "file-node")),
    ],
  };
}

export const AGENT_WITH_NODE_ENTRYPOINT = agentWithNodeEntrypoint(providerCodexArguments);
export const COMPUTE_AGENT_WITH_NODE_ENTRYPOINT = agentWithNodeEntrypoint(
  compactNodeChildArguments(
    agentRuntimeEntrypoint({ withNode: true, computeOwned: true, holdProbeDirectoryFailure: true }),
  ),
  false,
  "combined",
  true,
);
export const LEGACY_COMPUTE_CODEX_ENTRYPOINTS = Object.freeze({
  harnessEntrypoint: agentRuntimeEntrypoint({ computeOwned: true }),
  harnessWithNodeEntrypoint: agentWithNodeEntrypoint(
    nodeProgramArguments(agentRuntimeEntrypoint({ withNode: true, computeOwned: true })),
  ),
});

let patEntrypoint: string | undefined;
const explicitProxyLaunches = new Map<string, string>();
// The child programs vary only by fixed launch options. Reuse their compressed
// arguments across both supervisor versions without caching any Agent data.
const compactWorkspaceChildren = new Map<string, string[]>();

function compactWorkspaceNodeLaunch(child: string, seedWorkspace = false): string {
  // The staged OpenShell supervisor embeds the managed bootstrap twice. Only
  // compact new launches further, since existing Sandboxes retain the old bytes.
  const program = seedWorkspace ? withoutLineComments(child, true) : child;
  let args = compactWorkspaceChildren.get(program);
  if (!args) {
    args = compactNodeChildArguments(program);
    compactWorkspaceChildren.set(program, args);
  }
  return agentWithNodeEntrypoint(args, false, "combined", seedWorkspace);
}

export interface CodexSettings {
  /** Install only the revision's local marketplace before starting the serving app-server. */
  readonly nativePlugins?: boolean;
  readonly openShellProgram?: "pat" | "ordinary" | "account";
  readonly seedWorkspace?: boolean;
  readonly strandsBox?: boolean;
  /**
   * A provider-owned launch whose Sandbox may name an explicit egress proxy in the Harness
   * environment: its authentication probe keeps the standard proxy settings. OpenShell's
   * egress is transparent, and its admitted commands keep their bytes.
   */
  readonly explicitProxy?: boolean;
  /**
   * Forward supervisor-validated direct credential placeholders through Codex's
   * shell_environment_policy.set so KEY, SECRET, and TOKEN placeholders reach shell tools.
   */
  readonly directCredentialShellEnv?: boolean;
}

export interface CodexLaunch extends CodexSettings {
  readonly providerOwned: boolean;
  readonly withNode?: boolean;
  readonly workspaceSetup?: boolean;
}

export function codexLaunchEntrypoint(
  {
    nativePlugins,
    providerOwned,
    openShellProgram,
    seedWorkspace,
    withNode,
    workspaceSetup,
    strandsBox,
    explicitProxy,
    directCredentialShellEnv,
  }: CodexLaunch = { providerOwned: false },
): string {
  const directShell = Boolean(directCredentialShellEnv);
  // Initial files already passed the native initializer before this supervisor starts.
  const seed = Boolean(seedWorkspace && !workspaceSetup);
  if (nativePlugins) {
    const child = agentRuntimeEntrypoint({
      nativePlugins: true,
      computeOwned: !providerOwned,
      holdProbeDirectoryFailure: !providerOwned,
      withNode: Boolean(withNode),
      explicitProxy: Boolean(explicitProxy && !openShellProgram),
      patRecovery: openShellProgram === "pat",
      accountHttps: openShellProgram === "account",
      boxHttps: Boolean(strandsBox && !withNode),
      directCredentialShellEnv: directShell,
    });
    if (!withNode) {
      return child;
    }
    return compactWorkspaceNodeLaunch(child, !providerOwned || seed);
  }
  if (!providerOwned) {
    return withNode ? COMPUTE_AGENT_WITH_NODE_ENTRYPOINT : COMPUTE_AGENT_RUNTIME_ENTRYPOINT;
  }
  if (explicitProxy && openShellProgram === undefined) {
    const key = `${Boolean(withNode)}:${Boolean(strandsBox)}`;
    const cached = explicitProxyLaunches.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const child = agentRuntimeEntrypoint({
      withNode: Boolean(withNode),
      explicitProxy: true,
      boxHttps: Boolean(strandsBox && !withNode),
    });
    const program = withNode
      ? agentWithNodeEntrypoint(nodeProgramArguments(child), strandsBox)
      : child;
    explicitProxyLaunches.set(key, program);
    return program;
  }
  if (openShellProgram === "pat") {
    if (directShell || withNode) {
      const child = agentRuntimeEntrypoint({
        withNode: Boolean(withNode),
        patRecovery: true,
        directCredentialShellEnv: directShell,
      });
      return withNode ? compactWorkspaceNodeLaunch(child, seed) : child;
    }
    return (patEntrypoint ??= agentRuntimeEntrypoint({ patRecovery: true }));
  }
  if (openShellProgram === "account") {
    const child = agentRuntimeEntrypoint({
      withNode: Boolean(withNode),
      accountHttps: true,
      directCredentialShellEnv: directShell,
    });
    if (!withNode) {
      return child;
    }
    return compactWorkspaceNodeLaunch(child, seed);
  }
  if (!withNode) {
    if (strandsBox) {
      return agentRuntimeEntrypoint({ boxHttps: true });
    }
    if (directShell) {
      return agentRuntimeEntrypoint({
        directCredentialShellEnv: true,
      });
    }
    return AGENT_RUNTIME_ENTRYPOINT;
  }
  if ((workspaceSetup || seed) && openShellProgram !== undefined) {
    return compactWorkspaceNodeLaunch(
      agentRuntimeEntrypoint({
        withNode: true,
        directCredentialShellEnv: directShell,
      }),
      seed,
    );
  }
  if (strandsBox) {
    return agentWithNodeEntrypoint(providerCodexArguments, true);
  }
  if (directShell) {
    return compactWorkspaceNodeLaunch(
      agentRuntimeEntrypoint({
        withNode: true,
        directCredentialShellEnv: true,
      }),
    );
  }
  return AGENT_WITH_NODE_ENTRYPOINT;
}

export function nativeWorkerEntrypoint(inlineMcp: boolean): string {
  const authorization = 'headers: { Authorization: "Bearer " + placeholder }';
  return String.raw`
const { join } = require("node:path");
const { chmodSync, closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } = require("node:fs");
const { execFile, spawn } = require("node:child_process");
const { createServer: readinessCreateServer } = require("node:http");
${managedInstallHelpers("harness", inlineMcp)}
${MANAGED_PLUGIN_CREDENTIAL_HELPER}
${WORKSPACE_ASSET_HELPERS}
${startupPhaseHelper("agent")}
${openClawStateMigrationHelper("Native worker", "deploy the Agent again", { releaseExitedState: true })}
${EXITED_OPENCLAW_STATE_RELEASE}

// A held failure (the model check, or the node state migration) is served on the
// Compute status port beside readiness, or, for a provider-owned worker (APP_TOKEN_SHA
// and APP_SERVER_PORT, no status port), on the Harness port as the provider-owned
// Codex Harness does, so the revision fails with that code instead of waiting for a
// node that never connects.
${SUPERVISOR_HELD_FAILURE_HELPER}
${openClawAuthProbeHelpers(false)}

const inferenceConfig = process.env.OPENCLAW_NATIVE_INFERENCE_CONFIG;
const state = process.env.OPENCLAW_NODE_STATE_DIR;
const setupCode = process.env.OPENCLAW_NODE_SETUP_CODE;
const setupEnvelopePath = process.env.OPENCLAW_NODE_SETUP_ENVELOPE;
const workspace = process.env.OPENCLAW_WORKSPACE_DIR;
const temporary = process.env.TMPDIR;
const workerCapacity = Number(process.env.OPENCLAW_NATIVE_WORKER_CAPACITY);
if (
  !inferenceConfig ||
  !state ||
  [Boolean(setupCode), Boolean(setupEnvelopePath)].filter(Boolean).length !== 1 ||
  !workspace?.startsWith("/") ||
  !temporary ||
  !Number.isSafeInteger(workerCapacity) ||
  workerCapacity < 1 ||
  workerCapacity > 1024
) {
  throw new Error("Dedicated OpenClaw worker configuration is invalid.");
}
// The node state on the Agent's workspace claim outlives runtime image upgrades.
// Until Doctor has brought it current, readiness does not open it.
const outdatedNodeDatabases = outdatedOpenClawDatabases(state);
let nodeStateCurrent = outdatedNodeDatabases.length === 0 && !openClawMaintenancePending(state);

const installs = managedPluginInstallations();
// Never inherit tool credentials or placeholders from an earlier worker launch.
delete process.env.OPENCLAW_WORKER_TOOL_DATA;
const execution = JSON.parse(process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? "{}");
delete process.env.OPENCLAW_NODE_WORKER_EXECUTION;
if (execution.toolData) delete execution.toolData.cliCredentialPlaceholders;
const credentialEnvironments = new Set([
  ...${JSON.stringify(managedPluginCredentialEnvironments)},
  ...installs.flatMap(({ release, imported, mcp }) => imported
    ? [${inlineMcp ? "mcp.public ? mcp.clearEnv : " : ""}mcp.delivery.env]
    : Object.values(release?.credentials ?? {}).map((slot) => slot.delivery.env)),
]);
const mcpServers = {};
for (const install of installs) {
  const { release, skill } = install;
  if (skill) verifiedPluginFile(skill.instructions, release.skillSha256);
  // A withdrawn account leaves only its own MCP definition staged with discovery disabled.
  if (!install.mcp) continue;
  const { delivery, server, localServer, toolNames } = install.mcp;
  const endpoint = install.imported
    ? { type: "streamable-http", url: install.mcp.url }
    : JSON.parse(verifiedPluginFile(join(install.root, "mcp.json"), release.mcpServersSha256)).mcpServers[server];
  if (endpoint?.type !== "streamable-http" || new URL(endpoint.url).protocol !== "https:") {
    throw new Error("The managed MCP server declaration is invalid.");
  }
  const placeholder = ${inlineMcp ? "install.mcp.public ? undefined : " : ""}process.env[delivery.env];
  const matchingPlaceholder = ${inlineMcp ? "!install.mcp.public && " : ""}isManagedPluginPlaceholder(delivery.env, placeholder);
  const enabled = toolNames.length > 0 && ${inlineMcp ? "(install.mcp.public || matchingPlaceholder)" : "matchingPlaceholder"};
  if (matchingPlaceholder) credentialEnvironments.delete(delivery.env);
  if (Object.hasOwn(mcpServers, localServer)) throw new Error("Managed MCP server identities must be distinct.");
  mcpServers[localServer] = {
    enabled,
    transport: endpoint.type,
    url: endpoint.url,
    ...(enabled && {
      ${inlineMcp ? `...(placeholder !== undefined && { ${authorization} })` : authorization},
      toolFilter: { include: toolNames },
    }),
  };
}

// Only a selected MCP server keeps its verified placeholder in the worker environment.
for (const env of credentialEnvironments) delete process.env[env];

function nativeWorkerReady() {
  return new Promise((resolve) => {
    if (!nodeStateCurrent) {
      resolve(false);
      return;
    }
    execFile(
      process.execPath,
      ["/app/openclaw.mjs", "node", "identity", "--json"],
      {
        env: {
          ...process.env,
          OPENCLAW_STATE_DIR: state,
          OPENCLAW_CONFIG_PATH: join(state, "openclaw.json"),
        },
        encoding: "utf8",
        timeout: 2_000,
      },
      (error, stdout) => {
        if (error !== null) {
          resolve(false);
          return;
        }
        let deviceId;
        try {
          deviceId = JSON.parse(stdout).deviceId;
        } catch {
          resolve(false);
          return;
        }
        resolve(typeof deviceId === "string" && /^[a-f0-9]{64}$/u.test(deviceId));
      },
    );
  });
}

// Compute-owned Pods use this private probe; Sandbox providers own their readiness
// and intentionally receive no Compute status endpoint configuration.
if (process.env.OPENCLAW_RUNTIME_STATUS_PORT !== undefined) {
  startRuntimeReadinessServer(nativeWorkerReady);
}
mkdirSync(temporary, { recursive: true, mode: 0o700 });
chmodSync(temporary, 0o700);
initializeRuntimeAssets();
const authenticationFailure = probeOpenClawAuthenticationFailure();
if (authenticationFailure !== undefined) {
  holdFailedAuthentication("model-probe", authenticationFailure.code, authenticationFailure.cause);
} else {
mkdirSync(state, { recursive: true, mode: 0o700 });
// Match the Harness's private node-state preparation on fsGroup-backed storage.
chmodSync(state, 0o700);
const workerConfigPath = join(state, "openclaw.json");
writeFileSync(workerConfigPath, JSON.stringify({
  ...JSON.parse(inferenceConfig),
  agents: { defaults: { workspace } },
  plugins: {
    allow: ["file-transfer"],
    slots: { memory: "none" },
    entries: { "file-transfer": { enabled: true } },
  },
  nodeHost: {
    ...(Object.keys(mcpServers).length > 0 && { mcp: { servers: mcpServers } }),
    workerRuns: {
      enabled: true,
      capacity: workerCapacity,
      isolation: "none",
    },
    skills: { enabled: false },
  },
}), { mode: 0o600 });
delete process.env.OPENCLAW_NATIVE_INFERENCE_CONFIG;
delete process.env.OPENCLAW_HARNESS_PROBE_CONFIG;
const nodeEnv = {
  ...process.env,
  XDG_CACHE_HOME: "/tmp",
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: workerConfigPath,
  OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF: "1",
};
if (Object.keys(execution).length > 0) {
  nodeEnv.OPENCLAW_NODE_WORKER_EXECUTION = JSON.stringify(execution);
}
const gatewayCa = process.env.OPENCLAW_NODE_CA_PEM || (
  process.env.OPENCLAW_NODE_CA_PATH
    ? readFileSync(process.env.OPENCLAW_NODE_CA_PATH, "utf8")
    : undefined
);
if (gatewayCa) {
  const caPath = join(state, "gateway-ca.pem");
  // The node needs both Gateway trust and the Sandbox's model-egress trust.
  const inheritedCa = process.env.NODE_EXTRA_CA_CERTS
    ? readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8")
    : "";
  writeFileSync(caPath, [inheritedCa, gatewayCa].filter(Boolean).join("\n"), { mode: 0o600 });
  nodeEnv.NODE_EXTRA_CA_CERTS = caPath;
}
// Identity and connect open the node state, so Doctor migrates an older one first
// with the node's own settings: never the model credential or setup code the
// connect child receives. A failure holds the worker unready rather than
// restarting into another Doctor backup.
const doctorEnv = {
  HOME: process.env.HOME,
  XDG_CACHE_HOME: nodeEnv.XDG_CACHE_HOME,
  PATH: process.env.PATH,
  TMPDIR: temporary,
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: workerConfigPath,
  OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF: nodeEnv.OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF,
  OPENCLAW_NO_AUTO_UPDATE: "1",
  ...(nodeEnv.NODE_EXTRA_CA_CERTS === undefined ? {} : { NODE_EXTRA_CA_CERTS: nodeEnv.NODE_EXTRA_CA_CERTS }),
};
(async () => {
if (!nodeStateCurrent && !(await migrateOpenClawState(state, outdatedNodeDatabases, doctorEnv))) {
  holdStartupFailure("state-migration", "UNAVAILABLE");
  return;
}
nodeStateCurrent = true;
// Provider updates replace the virtual setup file without restarting this wrapper.
// Admit a complete envelope before retiring the current connection. Native pairing
// owns authentication; the wrapper preserves the state directory and device identity.
${WORKSPACE_NODE_SETUP_CODE_HELPER}
function readWorkerSetupCode() {
  if (setupCode !== undefined) return setupCode;
  try {
    const content = readSetupProjection(setupEnvelopePath);
    return content === undefined ? undefined : completeSetupCode(JSON.parse(content));
  } catch {
    return undefined;
  }
}
const connectTargetPath = join(state, "connect-target");
let child;
let runningSetupCode;
let pendingSetupCode;
let retirementTimer;
let stopTimer;
let terminating = false;
function killWorkerGroup(worker, signal) {
  if (!worker?.pid) return;
  try { process.kill(-worker.pid, signal); }
  catch (error) {
    // Provider sandboxes can reject signaling a group containing only zombies.
    if (error.code === "EPERM") worker.kill(signal);
    else if (error.code !== "ESRCH") throw error;
  }
}
function startWorker(target) {
  if (terminating) return;
  runningSetupCode = target;
  pendingSetupCode = undefined;
  writeFileSync(connectTargetPath, target, { mode: 0o600 });
  const worker = spawn(
    process.execPath,
    [
      "/app/openclaw.mjs",
      "connect",
      "--target-file",
      connectTargetPath,
      "--ephemeral",
      "--pair-or-reconnect",
      "--display-name",
      "OpenClaw Enterprise native worker",
    ],
    { stdio: "inherit", env: nodeEnv, detached: true },
  );
  child = worker;
  worker.on("error", () => {
    console.error("Native worker failed to start.");
    process.exit(1);
  });
  worker.on("exit", (code, signal) => {
    // A connection may leave worker descendants behind. Retire its entire group
    // before another connection is allowed to consume the same workspace state.
    killWorkerGroup(worker, "SIGKILL");
    clearTimeout(retirementTimer);
    retirementTimer = undefined;
    child = undefined;
    if (!terminating && pendingSetupCode !== undefined) {
      startWorker(readWorkerSetupCode() ?? pendingSetupCode);
      return;
    }
    clearInterval(setupRefreshTimer);
    clearTimeout(stopTimer);
    process.exit(code ?? (signal === "SIGTERM" ? 0 : 1));
  });
}
const setupRefreshTimer = setupEnvelopePath ? setInterval(() => {
  if (terminating) return;
  const target = readWorkerSetupCode();
  if (target === undefined) return;
  if (child === undefined) {
    startWorker(target);
    return;
  }
  if (retirementTimer !== undefined) {
    pendingSetupCode = target;
    return;
  }
  if (target === runningSetupCode) return;
  pendingSetupCode = target;
  const retiring = child;
  retirementTimer = setTimeout(() => killWorkerGroup(retiring, "SIGKILL"), 5_000);
  killWorkerGroup(retiring, "SIGTERM");
}, 1_000) : undefined;
const stop = (signal) => {
  if (terminating) return;
  terminating = true;
  clearInterval(setupRefreshTimer);
  clearTimeout(retirementTimer);
  pendingSetupCode = undefined;
  if (child === undefined) {
    process.exit(0);
    return;
  }
  const stopping = child;
  killWorkerGroup(stopping, signal);
  stopTimer = setTimeout(() => killWorkerGroup(stopping, "SIGKILL"), 8_000);
  stopTimer.unref();
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
const initialSetupCode = readWorkerSetupCode();
if (initialSetupCode !== undefined) startWorker(initialSetupCode);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
}
`;
}

export const NATIVE_WORKER_ENTRYPOINT = nativeWorkerEntrypoint(false);

// Docker Compute runs the remaining Codex readiness program as a healthcheck.
// It emits only a fixed-vocabulary reason when the container is unready.
const READINESS_FAILURE_HELPER = String.raw`
const { writeSync: readinessWriteSync } = require("node:fs");
const readinessHttp = require("node:http");
let readinessFailing = false;
function readinessExit(reason) {
  try {
    readinessWriteSync(1, reason + "\n");
  } catch {}
  process.exit(1);
}
function readinessToken(value) {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u.test(value)
    ? value
    : undefined;
}
function readinessErrorCode(error) {
  return readinessToken(error?.code) ?? readinessToken(error?.error?.code) ?? "request failed";
}
// A wrapper that holds a failed startup check (a rejected model credential, for
// example) publishes its fixed check name and code in runtime status: add them.
function readinessFail(reason) {
  if (readinessFailing) return;
  readinessFailing = true;
  const port = process.env.OPENCLAW_RUNTIME_STATUS_PORT;
  if (port === undefined) readinessExit(reason);
  const request = readinessHttp.get(
    { host: "127.0.0.1", port, path: "/openclaw/runtime/status", timeout: 500 },
    (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("error", () => readinessExit(reason));
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 65536) readinessExit(reason);
      });
      response.on("end", () => {
        let failure;
        try {
          failure = JSON.parse(body).runtimeFailure;
        } catch {}
        const check = readinessToken(failure?.check);
        const code = readinessToken(failure?.code);
        readinessExit(
          check === undefined || code === undefined
            ? reason
            : reason + "; startup check " + check + " failed with " + code,
        );
      });
    },
  );
  request.on("timeout", () => request.destroy());
  request.on("error", () => readinessExit(reason));
}
`;

// Reads the plugin runtime status over Pod loopback, then calls ready(status).
const READINESS_PLUGIN_STATUS_HELPER = String.raw`
function checkPluginStatus(ready) {
  const request = readinessHttp.get(
    "http://127.0.0.1:" + process.env.OPENCLAW_PLUGIN_STATUS_PORT + "/openclaw/plugin-runtime/status",
    (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("error", (error) =>
        readinessFail("plugin runtime status unavailable: " + readinessErrorCode(error)),
      );
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 65536) readinessExit("plugin runtime status response is too large");
      });
      response.on("end", () => {
        let status;
        try {
          status = JSON.parse(body);
        } catch {
          readinessFail("plugin runtime status returned HTTP " + response.statusCode + " without JSON");
          return;
        }
        if (response.statusCode !== 200) {
          readinessFail("plugin runtime status returned HTTP " + response.statusCode);
          return;
        }
        if (status?.phase !== "ready") {
          readinessFail("plugin runtime phase is " + (readinessToken(status?.phase) ?? "unknown"));
          return;
        }
        ready(status);
      });
    },
  );
  request.on("error", (error) =>
    readinessFail("plugin runtime status unavailable: " + readinessErrorCode(error)),
  );
}
`;

export const AGENT_READINESS_ENTRYPOINT = String.raw`
${READINESS_FAILURE_HELPER}
${READINESS_PLUGIN_STATUS_HELPER}
let readinessWaitingFor = "plugin runtime status";
const timeout = setTimeout(
  () => readinessExit("no answer from " + readinessWaitingFor + " within 2s"),
  2_000,
);
const { existsSync } = require("node:fs");
const { createHmac } = require("node:crypto");
${PLUGIN_APP_SERVER_TOKEN_DERIVATION_HELPER}
function derivedToken(startupId) {
  try {
    return derivePluginAppServerTokenFromBase(
      process.env.APP_SERVER_TOKEN,
      process.env.OPENCLAW_AGENT_REVISION_ID,
      startupId,
    );
  } catch {
    readinessExit("Codex app-server token inputs are invalid");
  }
}
${CODEX_READINESS_HELPER}
function checkWebSocket(token) {
  readinessWaitingFor = "the Codex app-server initialize response";
  codexReadinessFailure("ws://127.0.0.1:" + process.env.APP_SERVER_PORT, token).then((reason) => {
    if (reason !== undefined) {
      readinessFail(reason);
      return;
    }
    clearTimeout(timeout);
    process.exit(0);
  });
}

if (
  process.env.OPENCLAW_PLUGIN_READY_MARKER !== undefined &&
  !existsSync(process.env.OPENCLAW_PLUGIN_READY_MARKER)
) {
  readinessFail("plugin ready marker is missing");
} else if (process.env.OPENCLAW_PLUGIN_STATUS_PORT === undefined) {
  checkWebSocket(process.env.APP_SERVER_TOKEN);
} else {
  checkPluginStatus((status) => checkWebSocket(derivedToken(status.startupId)));
}
`;
