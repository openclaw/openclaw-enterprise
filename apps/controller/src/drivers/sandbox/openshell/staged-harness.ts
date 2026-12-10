import { CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT } from "../../compute/kubernetes/runtime-entrypoints.ts";
import { managedCredentialAliasesEnvironment } from "./plugin-runtime.ts";

// The dedicated worker filters GIT_SSL_CAINFO. Its image config selects the
// Supervisor CA for GitHub. Only an admitted projection supplies Git tool data.
export const publicWorkerGitTrust = {
  gitConfigFile: "/usr/local/lib/oce/openshell-public-git.gitconfig",
} as const;

/** The canonical Sandbox process stays idle until Compute activates its prepared launch. */
export function stagedHarnessSupervisor(
  command: readonly string[],
  workerRepositories?: readonly string[],
  forwardDirectPlaceholders: boolean | "codex" = false,
  publicWorkerGit = false,
): string {
  // Preserve the exact supervisor command for revisions without the public rule.
  const resetWorker = publicWorkerGit
    ? `environment.OPENCLAW_NODE_WORKER_EXECUTION = JSON.stringify(${JSON.stringify(publicWorkerGitTrust)});`
    : "delete environment.OPENCLAW_NODE_WORKER_EXECUTION;";
  // Direct placeholders also carry tool data. Only a Git projection overrides the public config.
  const publicGitDefaults = publicWorkerGit ? `...${JSON.stringify(publicWorkerGitTrust)}, ` : "";
  const managedGitConfig = 'gitConfigFile: "/usr/local/lib/oce/openshell-worker.gitconfig"';
  if (!forwardDirectPlaceholders) {
    return String.raw`
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
process.umask(0o077);
const socketPath = path.join(process.env.HOME, ".oce-staged-harness.sock");
const planPath = path.join(process.env.HOME, ".oce-staged-harness.json");
const command = ${JSON.stringify(command)};
const workerRepositories = ${JSON.stringify(workerRepositories ?? null)};
fs.mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
fs.writeFileSync(planPath, JSON.stringify({ state: "idle", command }), { mode: 0o600 });
let child;
let activated = false;
let stopping = false;
fs.rmSync(socketPath, { force: true });
const server = net.createServer((peer) => {
  let input = "";
  peer.on("data", (chunk) => {
    input += chunk.toString("utf8");
    if (input.length > 400000) return peer.destroy();
    const newline = input.indexOf("\n");
    if (newline < 0) return;
    if (activated) return peer.end("refused");
    try {
      const supplied = JSON.parse(input.slice(0, newline));
      const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
      if (plan.state !== "prepared") throw new Error();
      const environment = { ...process.env };
      ${resetWorker}
      delete environment.OCE_CODEX_CHATGPT_ACCOUNT;
      delete environment[${JSON.stringify(managedCredentialAliasesEnvironment)}];
      const pluginAliases = {};
      for (const projection of plan.projections) {
        if (projection.runtimeEnvironment !== undefined) {
          delete environment[projection.runtimeEnvironment];
          if (projection.plugin === true) {
            pluginAliases[projection.environment] = projection.runtimeEnvironment;
          }
        }
      }
      for (const projection of plan.projections) {
        delete environment[projection.environment];
        const value = projection.placeholder.kind === "runtime"
          ? supplied[projection.environment]
          : projection.placeholder.value;
        if (typeof value !== "string" || value.length === 0) throw new Error();
        environment[projection.environment] = value;
        if (workerRepositories && projection.environment === "GITHUB_TOKEN") {
          if (projection.placeholder.kind !== "runtime" || projection.runtimeEnvironment !== undefined || !/^openshell:resolve:env:s[0-9a-f]{64}_GITHUB_TOKEN$/.test(value)) throw new Error();
          environment.OPENCLAW_NODE_WORKER_EXECUTION = JSON.stringify({
            ${managedGitConfig},
            toolData: { gitRepositories: workerRepositories.join(" "), gitPlaceholder: value },
          });
        }
        if (projection.account !== undefined) {
          if (projection.environment !== "CODEX_ACCESS_TOKEN") throw new Error();
          // Codex reads CODEX_ACCESS_TOKEN. A native Provider stores the placeholder
          // under the Source-specific key, which the bootstrap must verify before use.
          environment.OCE_CODEX_CHATGPT_ACCOUNT = JSON.stringify({
            ...projection.account, runtimeEnvironment: projection.runtimeEnvironment,
          });
        }
      }
      if (Object.keys(pluginAliases).length > 0) {
        environment[${JSON.stringify(managedCredentialAliasesEnvironment)}] = JSON.stringify(pluginAliases);
      }
      activated = true;
      child = spawn(plan.command[0], plan.command.slice(1), {
        env: environment,
        stdio: ["ignore", "inherit", "inherit"],
      });
      child.once("spawn", () => {
        fs.writeFileSync(planPath, JSON.stringify({ state: "active" }), { mode: 0o600 });
        server.close();
        fs.rmSync(socketPath, { force: true });
        peer.end("ok");
      });
      child.once("error", () => { peer.end("failed"); process.exitCode = 1; server.close(); });
      child.once("exit", (code, signal) => process.exit(stopping ? 0 : (code ?? (signal ? 1 : 0))));
    } catch {
      peer.end("refused");
    }
  });
});
server.listen(socketPath);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
  stopping = true;
  if (child) child.kill(signal);
  else process.exit(0);
});
`;
  }
  return String.raw`
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
process.umask(0o077);
const socketPath = path.join(process.env.HOME, ".oce-staged-harness.sock");
const planPath = path.join(process.env.HOME, ".oce-staged-harness.json");
const command = ${JSON.stringify(command)};
const workerRepositories = ${JSON.stringify(workerRepositories ?? null)};
fs.mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
fs.writeFileSync(planPath, JSON.stringify({ state: "idle", command }), { mode: 0o600 });
let child;
let activated = false;
let stopping = false;
fs.rmSync(socketPath, { force: true });
const server = net.createServer((peer) => {
  let input = "";
  peer.on("data", (chunk) => {
    input += chunk.toString("utf8");
    if (input.length > 400000) return peer.destroy();
    const newline = input.indexOf("\n");
    if (newline < 0) return;
    if (activated) return peer.end("refused");
    try {
      const supplied = JSON.parse(input.slice(0, newline));
      const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
      if (plan.state !== "prepared") throw new Error();
      const environment = { ...process.env };
      ${resetWorker}
      delete environment.OCE_CODEX_CHATGPT_ACCOUNT;
      delete environment[${JSON.stringify(CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT)}];
      delete environment[${JSON.stringify(managedCredentialAliasesEnvironment)}];
      const pluginAliases = {};
      const toolData = {};
      const directCredentialPlaceholders = new Map();
      for (const projection of plan.projections) {
        if (projection.runtimeEnvironment !== undefined) {
          delete environment[projection.runtimeEnvironment];
          if (projection.plugin === true) {
            pluginAliases[projection.environment] = projection.runtimeEnvironment;
          }
        }
      }
      for (const projection of plan.projections) {
        delete environment[projection.environment];
        const value = projection.placeholder.kind === "runtime"
          ? supplied[projection.environment]
          : projection.placeholder.value;
        if (typeof value !== "string" || value.length === 0) throw new Error();
        environment[projection.environment] = value;
        if (workerRepositories && projection.environment === "GITHUB_TOKEN") {
          if (projection.placeholder.kind !== "runtime" || projection.runtimeEnvironment !== undefined || !/^openshell:resolve:env:s[0-9a-f]{64}_GITHUB_TOKEN$/.test(value)) throw new Error();
          toolData.gitRepositories = workerRepositories.join(" ");
          toolData.gitPlaceholder = value;
        }
        if (projection.direct === true) {
          const expectedPlaceholderEnv = projection.runtimeEnvironment ?? projection.environment;
          const placeholderMatch = /^openshell:resolve:env:(?:v[0-9]+|s[0-9a-f]{64})_([A-Z][A-Z0-9_]*)$/.exec(value);
          if (
            projection.plugin === true ||
            typeof projection.environment !== "string" ||
            !/^[A-Z][A-Z0-9_]{0,127}$/.test(projection.environment) ||
            (projection.runtimeEnvironment !== undefined &&
              (typeof projection.runtimeEnvironment !== "string" ||
                !/^[A-Z][A-Z0-9_]{0,127}$/.test(projection.runtimeEnvironment))) ||
            projection.environment === "OPENAI_API_KEY" ||
            projection.environment === "CODEX_ACCESS_TOKEN" ||
            projection.environment === "GITHUB_TOKEN" ||
            projection.environment === "PATH" ||
            projection.environment === "HTTP_PROXY" ||
            projection.environment === "HTTPS_PROXY" ||
            projection.environment === "ALL_PROXY" ||
            projection.environment === "NO_PROXY" ||
            projection.environment === "HOME" ||
            projection.environment === "SHELL" ||
            projection.environment === "ENV" ||
            projection.environment === "BASH_ENV" ||
            projection.environment === "IFS" ||
            projection.environment === "APP_TOKEN_SHA" ||
            projection.environment === "EXPERIMENTAL_LINUX_SUPPORT" ||
            /^(?:OPENCLAW_|CODEX_|OCE_|CREDSD_|GIT_|GH_|LD_|DYLD_|NODE_|OCC_|KUBERNETES_|OPENAI_|PYTHON|SSL_|TLS_|NPM_|PNPM_|OTEL_)/.test(
              projection.environment,
            ) ||
            projection.placeholder.kind !== "runtime" ||
            !placeholderMatch ||
            placeholderMatch[1] !== expectedPlaceholderEnv ||
            directCredentialPlaceholders.has(projection.environment)
          ) {
            throw new Error();
          }
          directCredentialPlaceholders.set(projection.environment, value);
        }
        if (projection.account !== undefined) {
          if (projection.environment !== "CODEX_ACCESS_TOKEN") throw new Error();
          // Codex reads CODEX_ACCESS_TOKEN. A native Provider stores the placeholder
          // under the Source-specific key, which the bootstrap must verify before use.
          environment.OCE_CODEX_CHATGPT_ACCOUNT = JSON.stringify({
            ...projection.account, runtimeEnvironment: projection.runtimeEnvironment,
          });
        }
      }
      if (directCredentialPlaceholders.size > 0) {
        const orderedPlaceholders = {};
        for (const key of [...directCredentialPlaceholders.keys()].sort()) {
          orderedPlaceholders[key] = directCredentialPlaceholders.get(key);
        }
        ${
          forwardDirectPlaceholders === "codex"
            ? `environment[${JSON.stringify(CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT)}] = JSON.stringify(orderedPlaceholders);`
            : `toolData.directCredentialPlaceholders = JSON.stringify(orderedPlaceholders);`
        }
      }
      if (Object.keys(toolData).length > 0) {
        environment.OPENCLAW_NODE_WORKER_EXECUTION = JSON.stringify({
          ${publicGitDefaults}...(toolData.gitPlaceholder !== undefined && { ${managedGitConfig} }),
          toolData,
        });
      }
      if (Object.keys(pluginAliases).length > 0) {
        environment[${JSON.stringify(managedCredentialAliasesEnvironment)}] = JSON.stringify(pluginAliases);
      }
      activated = true;
      child = spawn(plan.command[0], plan.command.slice(1), {
        env: environment,
        stdio: ["ignore", "inherit", "inherit"],
      });
      child.once("spawn", () => {
        fs.writeFileSync(planPath, JSON.stringify({ state: "active" }), { mode: 0o600 });
        server.close();
        fs.rmSync(socketPath, { force: true });
        peer.end("ok");
      });
      child.once("error", () => { peer.end("failed"); process.exitCode = 1; server.close(); });
      child.once("exit", (code, signal) => process.exit(stopping ? 0 : (code ?? (signal ? 1 : 0))));
    } catch {
      peer.end("refused");
    }
  });
});
server.listen(socketPath);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
  stopping = true;
  if (child) child.kill(signal);
  else process.exit(0);
});
`;
}

/** Preparation carries launch inputs privately on ExecSandbox stdin. */
export const STAGED_HARNESS_PREPARE = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const input = fs.readFileSync(0);
if (input.length > 400000) process.exit(1);
const planPath = path.join(process.env.HOME, ".oce-staged-harness.json");
const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
if (plan.state === "active") process.exit(0);
const projections = JSON.parse(input.toString("utf8"));
if ((plan.state !== "idle" && plan.state !== "prepared") || !Array.isArray(plan.command) || plan.command.length === 0 || !Array.isArray(projections)) process.exit(1);
fs.writeFileSync(planPath, JSON.stringify({ state: "prepared", command: plan.command, projections }), { mode: 0o600 });
`;

/** ExecSandbox receives the supervisor's current provider environment on each fresh launch. */
export const STAGED_HARNESS_ACTIVATE = String.raw`
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const plan = JSON.parse(fs.readFileSync(path.join(process.env.HOME, ".oce-staged-harness.json"), "utf8"));
if (plan.state === "active") process.exit(0);
if (plan.state !== "prepared") process.exit(1);
const environment = {};
for (const projection of plan.projections) {
  if (projection.placeholder.kind !== "runtime") continue;
  const runtimeEnvironment = projection.runtimeEnvironment ?? projection.environment;
  const value = process.env[runtimeEnvironment];
  const match = typeof value === "string" && /^openshell:resolve:env:(?:v[0-9]+|s[0-9a-f]{64})_([A-Z][A-Z0-9_]*)$/.exec(value);
  if (!match || match[1] !== runtimeEnvironment) process.exit(1);
  environment[projection.environment] = value;
}
const peer = net.connect(path.join(process.env.HOME, ".oce-staged-harness.sock"));
let result = "";
peer.setTimeout(10000, () => peer.destroy(new Error()));
peer.on("connect", () => peer.write(JSON.stringify(environment) + "\n"));
peer.on("data", (chunk) => { result += chunk.toString("utf8"); });
peer.on("error", () => process.exitCode = 1);
peer.on("end", () => { if (result !== "ok") process.exitCode = 1; });
`;
