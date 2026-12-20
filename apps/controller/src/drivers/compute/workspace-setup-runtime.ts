import { WORKSPACE_DEFAULTS_ID, WORKSPACE_DEFAULTS_VERSION } from "@openclaw-enterprise/contracts";
import { keyedSettingPath } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import type { OpenClawConfigurationDocument, WorkspaceSetup } from "@openclaw-enterprise/contracts";
import { OPENCLAW_WORKSPACE_SEED_ARGUMENTS } from "./runtime-startup.ts";

/**
 * The roster entry that consumes the four setup documents: the sole `agents.entries` key, which
 * must be main in any letter case (OpenClaw normalizes Agent ids case-insensitively), or main
 * itself when the roster is omitted. `setting` names that entry. Undefined means unsupported.
 */
export function workspaceSetupMainEntry(
  configuration: OpenClawConfigurationDocument,
):
  | { readonly setting: string; readonly agent: Readonly<Record<string, unknown>> | undefined }
  | undefined {
  const omitted = { setting: "agents.entries.main", agent: {} };
  if (configuration.agents === undefined) {
    return omitted;
  }
  const agents = asRecord(configuration.agents);
  if (agents === undefined || Object.hasOwn(agents, "list")) {
    return undefined;
  }
  if (!Object.hasOwn(agents, "entries")) {
    return omitted;
  }
  const entries = asRecord(agents.entries);
  const keys = Object.keys(entries ?? {});
  if (entries === undefined || keys.length !== 1 || keys[0]!.trim().toLowerCase() !== "main") {
    return undefined;
  }
  return {
    setting: keyedSettingPath("agents.entries", keys[0]!),
    agent: asRecord(entries[keys[0]!]),
  };
}

/** The managed durable workspace native OpenClaw reads its setup documents from. */
export const MANAGED_WORKSPACE = "/home/node/.openclaw/workspace";
/** The Harness working directory, which a Compute Driver may mount on the same storage. */
export const HARNESS_WORKSPACE = "/home/node/workspace";

type SettingError = (setting: string, requirement: string) => Error;

/**
 * The roster rule for initial workspace files: only the native main Agent reads them, so the
 * roster must be main alone (or omitted). Docker, Kubernetes and SSH Compute apply it at Agent
 * save, so each refusal names the same setting with the same text. Returns that entry.
 */
export function requireWorkspaceSetupMainEntry(
  configuration: Readonly<OpenClawConfigurationDocument>,
  createError: SettingError,
): { readonly setting: string; readonly agent: Readonly<Record<string, unknown>> } {
  const entry = workspaceSetupMainEntry(configuration);
  if (entry?.agent === undefined) {
    throw createError(
      "agents.entries",
      "must hold only main, or be omitted, for initial workspace files: only the main Agent reads them",
    );
  }
  return { setting: entry.setting, agent: entry.agent };
}

/**
 * Initial workspace files reach only the native main Agent's managed durable workspace, so the
 * roster must be main alone (or omitted) and its workspace one of `workspaces`: the paths the
 * Compute Driver mounts on that storage for this Agent, managed path first. Docker and
 * Kubernetes Compute apply this rule at Agent save and in preparation, so each refusal names
 * the same setting with the same text. Returns the workspace path.
 */
export function requireWorkspaceSetupConfiguration(
  configuration: Readonly<OpenClawConfigurationDocument>,
  workspaces: readonly string[],
  createError: SettingError,
): string {
  const entry = requireWorkspaceSetupMainEntry(configuration, createError);
  const main = entry.agent;
  const defaults = asRecord(asRecord(configuration.agents)?.defaults);
  const setting =
    main.workspace !== undefined ? `${entry.setting}.workspace` : "agents.defaults.workspace";
  const workspace = main.workspace ?? defaults?.workspace ?? MANAGED_WORKSPACE;
  if (typeof workspace !== "string" || !workspaces.includes(workspace)) {
    throw createError(
      setting,
      `must be ${workspaces.join(" or ")}, or unset, for initial workspace files`,
    );
  }
  return workspace;
}

/**
 * A refusal no retry can change. Other statuses remain retryable diagnostics.
 * Kubernetes Compute reports it as WORKSPACE_SETUP_REFUSED (finding 1677).
 */
export const WORKSPACE_SETUP_REFUSED_EXIT_STATUS = 2;
export const WORKSPACE_SETUP_NATIVE_FAILED_EXIT_STATUS = 3;
export const WORKSPACE_SETUP_NATIVE_TIMEOUT_EXIT_STATUS = 4;

type WorkspaceSetupProgram = "admitted" | "setup" | "openshell";

function workspaceSetupRuntime(program: WorkspaceSetupProgram): string {
  // Only undefined permits creation. Malformed profile bytes must compare unequal to
  // every submitted string, including a literal U+FFFD. Leave marker decoding alone.
  const readContent =
    program === "admitted"
      ? 'return fs.readFileSync(fd, "utf8");'
      : `const bytes = fs.readFileSync(fd);
    if (names.includes(path.basename(file)) && !require("node:buffer").isUtf8(bytes)) return null;
    return bytes.toString("utf8");`;
  const verifyExistingGuard =
    program === "openshell"
      ? '\n    if (process.argv[1] === "verify-existing") throw new Error("WORKSPACE_SETUP_RETRY");'
      : "";
  // The admitted variant is frozen: Kubernetes embeds these bytes in the revision's
  // repository-scoped runtime comparison, so saved v2/v3 records must keep matching them
  // byte for byte (#8571, ba2f87417). Only the initialization variants that deliver a
  // workspace accept the live-write verification fields.
  const liveWriteDelivery = program !== "admitted";
  const liveWritesKey = liveWriteDelivery ? ', "liveWrites"' : "";
  const liveWritesValidation = liveWriteDelivery
    ? `  const liveWrites = setup.liveWrites ?? [];
  if (!Array.isArray(liveWrites) || liveWrites.length === 0 && setup.liveWrites !== undefined ||
      liveWrites.some((name) => !names.includes(name)) ||
      new Set(liveWrites).size !== liveWrites.length ||
      (liveWrites.length > 0 && (setup.completed || setup.files !== undefined))) fail();
`
    : "";
  const liveWritesFilesGuard = liveWriteDelivery ? " && liveWrites.length === 0" : "";
  // Verification writes no submitted files, so it validates none: reading every native file
  // here would impose this loop's initial-submission size limit on unrelated files the
  // runtime itself permits to grow far larger (up to 2 MiB). The frozen admitted variant
  // keeps the unconditional loop.
  const liveWritesStockGuard = liveWriteDelivery ? "if (Object.keys(files).length > 0)\n    " : "";
  const liveWritesMarkerCheck = liveWriteDelivery
    ? `
    // A recorded live write proves this workspace held an API-written file. Without the
    // completion marker, an absent recorded file means the storage was replaced: refuse
    // instead of reseeding defaults over the loss. A file the Agent deleted in place keeps
    // the marker, so this refusal means storage replacement, not an ordinary edit.
    for (const name of liveWrites) {
      if (inspect(path.join(workspace, name)) === undefined) fail();
    }`
    : "";
  return String.raw`
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");

const names = ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"];
const markerName = ".oce-workspace-setup.json";
// A refusal: the delivery, the image's defaults or the workspace's own state disagree, so no
// retry can change the outcome. Any other error (native setup, I/O) may pass on a retry.
class Refusal extends Error {}
let failureExitStatus = 1;
function fail() { throw new Refusal("WORKSPACE_SETUP_FAILED"); }
function inspect(file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}
function directoryChain(directory) {
  let current = path.parse(directory).root;
  for (const part of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const info = inspect(current);
    if (info !== undefined && (!info.isDirectory() || info.isSymbolicLink())) fail();
  }
}
function readRegular(file, limit = 32768) {
  const info = inspect(file);
  if (info === undefined) return undefined;
  if (!info.isFile() || info.nlink !== 1 || info.size > limit) fail();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > limit) fail();
    ${readContent}
  } finally { fs.closeSync(fd); }
}
function atomicWrite(file, content) {
  // Exclusive startup owns this reserved temporary path, including recovery after a crash.
  const temporary = path.join(path.dirname(file), ".oce-workspace-setup.tmp");
  readRegular(temporary);
  fs.rmSync(temporary, { force: true });
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    const parent = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  } finally { fs.rmSync(temporary, { force: true }); }
}
function renderTemplate(content) {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const opening = /^---[^\S\n]*\n/.exec(normalized);
  if (opening === null) return content;
  const tail = normalized.slice(opening[0].length);
  const closing = /(?:^|\n)---[^\S\n]*(?:\n|(?![\s\S]))/.exec(tail);
  return closing === null ? content : tail.slice(closing.index + closing[0].length).replace(/^\s+/, "");
}
function main() {
  const delivery = process.env.OPENCLAW_WORKSPACE_SETUP_PATH;
  const raw = fs.readFileSync(delivery ?? 0, "utf8");
  if (Buffer.byteLength(raw) > 400000) fail();
  const setup = JSON.parse(raw);
  if (!setup || Array.isArray(setup) || typeof setup !== "object" ||
      Object.keys(setup).some((key) => !["id", "namespaceId", "agentId", "defaultsId", "files", "completed"${liveWritesKey}].includes(key)) ||
      [setup.id, setup.namespaceId, setup.agentId].some((value) => typeof value !== "string" || value.length === 0 || value.length > 256 || !value.isWellFormed()) ||
      typeof setup.completed !== "boolean" ||
      (setup.defaultsId !== undefined && (typeof setup.defaultsId !== "string" || !/^[a-f0-9]{64}$/.test(setup.defaultsId)))) fail();
${liveWritesValidation}  const files = setup.files ?? {};
  if (!files || typeof files !== "object" || Array.isArray(files) ||
      (setup.completed && setup.files !== undefined) ||
      (!setup.completed && Object.keys(files).length === 0${liveWritesFilesGuard}) ||
      Object.entries(files).some(([name, value]) => !names.includes(name) || typeof value !== "string" ||
        !value.isWellFormed() || value.includes("\0") || Buffer.byteLength(value) > 16384)) fail();
  const workspace = process.env.OPENCLAW_WORKSPACE_DIR;
  if (!workspace || !path.isAbsolute(workspace) || path.resolve(workspace) !== workspace) fail();
  directoryChain(workspace);
  const markerPath = path.join(workspace, markerName);
  const identity = { id: setup.id, namespaceId: setup.namespaceId, agentId: setup.agentId,
    ...(setup.defaultsId === undefined ? {} : { defaultsId: setup.defaultsId }) };
  const marker = readRegular(markerPath, 4096);
  if (marker !== undefined) {
    let saved;
    try { saved = JSON.parse(marker); } catch { fail(); }
    if (JSON.stringify(saved) !== JSON.stringify(identity)) fail();
  } else {
    if (setup.completed) fail();${verifyExistingGuard}${liveWritesMarkerCheck}
    const executable = fs.realpathSync(process.env.OPENCLAW_EXECUTABLE ?? "/app/openclaw.mjs");
    let packageRoot = path.dirname(executable);
    let manifest;
    for (let depth = 0; depth < 4; depth++) {
      const manifestPath = path.join(packageRoot, "package.json");
      if (inspect(manifestPath) !== undefined) {
        const candidate = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        if (candidate.name === "openclaw") { manifest = candidate; break; }
      }
      packageRoot = path.dirname(packageRoot);
    }
    if (manifest?.version !== "${WORKSPACE_DEFAULTS_VERSION}") fail();
    const templates = names.map((name) => [name, renderTemplate(fs.readFileSync(
      path.join(packageRoot, "docs", "reference", "templates", name), "utf8"))]);
    const defaultsId = createHash("sha256").update(JSON.stringify(templates)).digest("hex");
    if (defaultsId !== "${WORKSPACE_DEFAULTS_ID}") fail();
    if (setup.defaultsId !== undefined && setup.defaultsId !== defaultsId) fail();
    const stock = Object.fromEntries(templates);
    // Validate every native file before setup can create defaults or modify lifecycle state.
    ${liveWritesStockGuard}for (const name of names) {
      const content = readRegular(path.join(workspace, name));
      if (Object.hasOwn(files, name) && content !== undefined && content !== stock[name] && content !== files[name]) fail();
    }
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "oce-workspace-setup-"));
    let completed = false;
    try {
      const nativeSetup = () => {
        const state = fs.mkdtempSync(path.join(temporary, "workspace-seed-"));
        const config = path.join(state, "openclaw.json");
        fs.writeFileSync(config, JSON.stringify({
          agents: { defaults: { workspace }, entries: { main: { workspace } } },
          gateway: { mode: "local" },
        }), { mode: 0o600 });
        const result = spawnSync(process.execPath, [executable, ...${JSON.stringify(OPENCLAW_WORKSPACE_SEED_ARGUMENTS)}, workspace], {
          env: { ...process.env, OPENCLAW_STATE_DIR: state, OPENCLAW_CONFIG_PATH: config },
          stdio: ["ignore", "pipe", "pipe"], timeout: 120000, maxBuffer: 1048576,
        });
        if (result.error || result.status !== 0) {
          failureExitStatus = result.error?.code === "ETIMEDOUT"
            ? ${WORKSPACE_SETUP_NATIVE_TIMEOUT_EXIT_STATUS}
            : ${WORKSPACE_SETUP_NATIVE_FAILED_EXIT_STATUS};
          throw result.error ?? new Error("WORKSPACE_SETUP_FAILED");
        }
      };
      nativeSetup();
      for (const [name, value] of Object.entries(files)) {
        const file = path.join(workspace, name);
        const content = readRegular(file);
        if (content === value) continue;
        if (content !== undefined && content !== stock[name]) fail();
        atomicWrite(file, value);
      }
      // Native BOOTSTRAP lifecycle sees the submitted profile before any gateway starts.
      nativeSetup();
      for (const [name, value] of Object.entries(files)) {
        if (readRegular(path.join(workspace, name)) !== value) fail();
      }
      atomicWrite(markerPath, JSON.stringify(identity));
      completed = true;
    } finally {
      try { fs.rmSync(temporary, { recursive: true, force: true }); }
      // Cleanup must not replace the original setup failure.
      catch (error) { if (completed) throw error; }
    }
  }
  // A completed metadata file may be the permanent restart guard; retain it.
  if (delivery !== undefined && !setup.completed) {
    try { fs.unlinkSync(delivery); }
    catch (error) { if (!["ENOENT", "EROFS", "EACCES", "EPERM"].includes(error.code)) throw error; }
  }
  process.stdout.write(JSON.stringify({ completed: true, id: setup.id }) + "\n");
}
try { main(); }
catch (error) {
  // Native messages, paths and output can contain private setup data. Keep only known codes.
  const code = ["EACCES", "EPERM", "EROFS", "ENOENT", "ENOTDIR", "ENOSPC", "EDQUOT",
    "EMFILE", "ENFILE", "EIO", "ERR_ACCESS_DENIED", "ETIMEDOUT"].includes(error?.code)
    ? " (" + error.code + ")" : "";
  process.stderr.write("WORKSPACE_SETUP_FAILED" + code + "\n");
  process.exitCode = error instanceof Refusal ? ${WORKSPACE_SETUP_REFUSED_EXIT_STATUS} : failureExitStatus;
}
`;
}

// Only frozen repository comparisons and completed-only verifier commands use these bytes.
export const ADMITTED_WORKSPACE_SETUP_RUNTIME = workspaceSetupRuntime("admitted");
export const WORKSPACE_SETUP_RUNTIME = workspaceSetupRuntime("setup");
// Only the private OpenShell exec needs to defer fresh setup after a long lock wait.
export const WORKSPACE_SETUP_RUNTIME_WITH_VERIFY_EXISTING = workspaceSetupRuntime("openshell");

/** Metadata-only guard for Harness processes that share the initialized workspace. */
export function workspaceSetupVerifier(
  setup: Pick<WorkspaceSetup, "id" | "namespaceId" | "agentId" | "defaultsId">,
  workspace: string | { readonly environment: "OPENCLAW_WORKSPACE_DIR" },
): string {
  const workspaceExpression =
    typeof workspace === "string"
      ? JSON.stringify(workspace)
      : "process.env.OPENCLAW_WORKSPACE_DIR";
  const identity = {
    id: setup.id,
    namespaceId: setup.namespaceId,
    agentId: setup.agentId,
    ...(setup.defaultsId === undefined ? {} : { defaultsId: setup.defaultsId }),
    completed: true,
  };
  return `{
    const verification = require("node:child_process").spawnSync(process.execPath,
      ["-e", ${JSON.stringify(ADMITTED_WORKSPACE_SETUP_RUNTIME)}], {
        input: ${JSON.stringify(JSON.stringify(identity))},
        env: { ...process.env, OPENCLAW_WORKSPACE_SETUP_PATH: undefined,
          OPENCLAW_WORKSPACE_DIR: ${workspaceExpression} },
        stdio: ["pipe", "pipe", "pipe"], timeout: 10000, maxBuffer: 4096,
      });
    if (verification.error || verification.status !== 0) {
      process.stderr.write("WORKSPACE_SETUP_FAILED\\n");
      process.exit(1);
    }
  }`;
}
