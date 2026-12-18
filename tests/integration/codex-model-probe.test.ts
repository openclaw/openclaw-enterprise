import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type {
  ExternalChatgptAuth,
  RUNTIME_DIAGNOSTIC_CODES,
  RuntimeFailureCause,
} from "@openclaw-enterprise/contracts";
import {
  AGENT_RUNTIME_ENTRYPOINT,
  codexLaunchEntrypoint,
} from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { requireLogRecord } from "../helpers/json-lines.ts";
import { readJsonLines } from "../helpers/json-lines-file.ts";
import { waitUntil } from "../helpers/wait-for.ts";

type RecoveryInput =
  "recover" | "timeout" | "rejected" | "killed-once" | "killed" | "malformed" | "tool";
type LauncherInput = RecoveryInput | "pat" | "external";
type AccountMetadata = Omit<ExternalChatgptAuth, "accessTokenPlaceholder">;
type LauncherAuth =
  | { CODEX_LOGIN_MODE: "api_key"; OPENAI_API_KEY: string }
  | { CODEX_LOGIN_MODE: "codex_pat"; CODEX_ACCESS_TOKEN: string }
  | {
      CODEX_LOGIN_MODE: "chatgptAuthTokens";
      OCE_CODEX_CHATGPT_ACCOUNT: string;
      CODEX_ACCESS_TOKEN?: string;
    };
type ComputeProbeFixture = { temporaryDirectory?: string };
type RecoveryScenario = {
  name: string;
  input: RecoveryInput;
  attempts: 1 | 2;
  npmLauncher?: true;
  computeProbe?: ComputeProbeFixture;
  cause?: RuntimeFailureCause;
} & (
  { ready: true; code?: never } | { ready?: never; code: (typeof RUNTIME_DIAGNOSTIC_CODES)[number] }
);

const execute = promisify(execFile);
const image = process.env.OCC_TEST_CODEX_PROBE_IMAGE;
const canary = "probe-output-must-remain-private";

// Only the external Codex CLI is substituted. The emitted launcher, native
// process timeout, retry timer, signals, readiness file and HTTP status are real.
const codexFixture = String.raw`#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const args = process.argv.slice(2);
const configOverrides = args.filter((_, index) => args[index - 1] === "-c");
assert.ok(configOverrides.includes('otel.metrics_exporter="none"'));
const scenario = fs.readFileSync("/fixture/scenario", "utf8");
fs.appendFileSync("/home/node/calls", JSON.stringify(args) + "\n");
assert.equal(process.env.CODEX_CHATGPT_WORKSPACE_ID, undefined);
assert.equal(args.some((argument) => argument.includes("forced_chatgpt_workspace_id")), false);
if (scenario === "external") {
  // Inspect the actual launcher's output at both native process boundaries.
  assert.equal(args.includes("login"), false);
  assert.equal(process.env.CODEX_ACCESS_TOKEN, undefined);
  assert.equal(process.env.OCE_CODEX_CHATGPT_ACCOUNT, undefined);
  assert.ok(args.includes("cli_auth_credentials_store=file"));
  const path = process.env.CODEX_HOME + "/auth.json";
  const auth = JSON.parse(fs.readFileSync(path, "utf8"));
  assert.equal(auth.auth_mode, "chatgptAuthTokens");
  assert.equal(auth.tokens.access_token, "opaque-gateway-placeholder");
  assert.equal(auth.tokens.refresh_token, "");
  assert.equal(auth.tokens.account_id, "account-workspace");
  assert.ok(Number.isFinite(Date.parse(auth.last_refresh)));
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  const claims = JSON.parse(Buffer.from(auth.tokens.id_token.split(".")[1], "base64url"));
  assert.equal(claims.email, "fixture@example.invalid");
  assert.deepEqual(claims["https://api.openai.com/auth"], {
    chatgpt_account_id: "account-workspace",
    chatgpt_plan_type: "business",
    chatgpt_user_id: "fixture-user",
    chatgpt_account_is_fedramp: false,
  });
}
if (args.includes("login")) {
  assert.equal(Object.hasOwn(process.env, "APP_SERVER_TOKEN"), false);
  const pat = scenario === "pat";
  assert.ok(configOverrides.includes("cli_auth_credentials_store=file"));
  assert.deepEqual(args.slice(args.indexOf("login")), ["login", pat ? "--with-access-token" : "--with-api-key"]);
  assert.equal(fs.readFileSync(0, "utf8"), pat ? "at-service-account-fixture" : "credential-canary");
} else if (args.includes("exec")) {
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.equal(process.env.CODEX_ACCESS_TOKEN, undefined);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args[args.indexOf("-a") + 1], "never");
  assert.ok(args.includes("--ignore-user-config") && args.includes("--ignore-rules"));
  assert.ok(args.includes("--ephemeral"));
  const prior = fs.readFileSync("/home/node/calls", "utf8").trim().split("\n")
    .map(JSON.parse).filter((call) => call.includes("exec")).length;
  process.stderr.write("probe-output-must-remain-private\n");
  if (scenario === "timeout" || (scenario === "recover" && prior === 1)) {
    setInterval(() => {}, 1000);
  } else if (scenario === "killed" || (scenario === "killed-once" && prior === 1)) {
    process.kill(process.pid, "SIGKILL");
  } else if (scenario === "rejected") {
    process.stdout.write(JSON.stringify({ type: "error", message: "probe-output-must-remain-private" }) + "\n");
    process.exitCode = 1;
  } else if (scenario === "malformed") {
    process.stdout.write("probe-output-must-remain-private\n");
  } else {
    const events = [ { type: "turn.started" } ];
    if (scenario === "tool") events.push({ type: "item.completed", item: { type: "command_execution" } });
    events.push({ type: "item.completed", item: { type: "agent_message", text: "READY" } }, { type: "turn.completed" });
    process.stdout.write(events.map(JSON.stringify).join("\n") + "\n");
  }
} else if (args.includes("app-server")) {
  assert.equal(Object.hasOwn(process.env, "APP_SERVER_TOKEN"), false);
  assert.equal(
    args[args.indexOf("--ws-token-sha256") + 1],
    require("node:crypto").createHash("sha256").update("transport-canary").digest("hex"),
  );
  console.log("APP_SERVER_STARTED");
  setInterval(() => {}, 1000);
} else {
  throw new Error("Unexpected fixture invocation");
}
`;

// The process shape of the image's npm launcher (@openai/codex bin/codex.js): it resolves the
// platform package, starts its native binary with inherited stdio, forwards termination signals
// and mirrors the child's exit. The native binary keeps the pipes when only the launcher dies.
const nativeTriple = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-unknown-linux-musl`;
const npmLauncherFixture = String.raw`#!/usr/bin/env node
const { spawn } = require("node:child_process");
const root = require.resolve("@openai/codex-linux-" + process.arch + "/package.json").slice(0, -12);
const child = spawn(root + "vendor/${nativeTriple}/bin/codex", process.argv.slice(2), { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 1)));
`;

// Lay out the npm packages the image installs and put the launcher on PATH, as the image does.
async function writeNpmLauncher(directory: string) {
  const modules = join(directory, "node_modules", "@openai");
  const native = join(modules, `codex-linux-${process.arch}`);
  await mkdir(join(modules, "codex", "bin"), { recursive: true });
  await mkdir(join(native, "vendor", nativeTriple, "bin"), { recursive: true });
  await Promise.all([
    writeFile(join(modules, "codex", "package.json"), '{"name":"@openai/codex"}'),
    writeFile(join(modules, "codex", "bin", "codex.js"), npmLauncherFixture, { mode: 0o755 }),
    writeFile(join(native, "package.json"), '{"name":"@openai/codex"}'),
    writeFile(join(native, "vendor", nativeTriple, "bin", "codex"), codexFixture, { mode: 0o755 }),
    symlink("node_modules/@openai/codex/bin/codex.js", join(directory, "codex")),
  ]);
}

function readStrings(value: unknown, description: string): string[] {
  assert.ok(Array.isArray(value), description);
  const items: unknown[] = value;
  assert.ok(
    items.every((item) => typeof item === "string"),
    description,
  );
  return items;
}

function readCalls(value: unknown): string[][] {
  assert.ok(Array.isArray(value), "Expected recorded Codex argv lists.");
  const calls: unknown[] = value;
  return calls.map((args) => readStrings(args, "Expected a Codex argv list of strings."));
}

function readRuntimeFailure(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  const failure = asRecord(value);
  assert.ok(failure, "Expected a runtime failure object.");
  const { code, check, cause } = failure;
  assert.ok(
    typeof code === "string" && typeof check === "string",
    "Expected a runtime failure with a code and check.",
  );
  // Compare the complete cause in the retry assertion, including any unexpected fields.
  return { code, check, cause };
}

function readSnapshot(stdout: string) {
  const value: unknown = JSON.parse(stdout);
  const snapshot = asRecord(value);
  const status = asRecord(snapshot?.status);
  assert.ok(snapshot && status, "Expected a Docker snapshot with a runtime status object.");
  const ready = snapshot.ready;
  assert.ok(typeof ready === "boolean", "Expected the readiness marker state.");

  return {
    ready,
    status,
    runtimeFailure: readRuntimeFailure(status.runtimeFailure),
    calls: readCalls(snapshot.calls),
    probeDirectories: readStrings(snapshot.probeDirectories, "Expected probe directory names."),
    codexProcesses: readStrings(snapshot.codexProcesses, "Expected Codex process commands."),
  };
}

function readProbeDiagnostics(stderr: string) {
  return stderr
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => {
      const record: unknown = JSON.parse(line);
      return requireLogRecord(record);
    })
    .filter(({ event }) => event === "codex.model_probe")
    .map(({ attempt, code, elapsedMs }) => {
      assert.ok(
        typeof attempt === "number" && typeof code === "string" && typeof elapsedMs === "number",
        "Expected a model probe diagnostic with an attempt, code and elapsed time.",
      );
      return { attempt, code, elapsedMs };
    });
}

async function startLauncher(
  t: TestContext,
  scenario: LauncherInput,
  stopAfterTimeout = false,
  auth: LauncherAuth = { CODEX_LOGIN_MODE: "api_key", OPENAI_API_KEY: "credential-canary" },
  npmLauncher = false,
  computeProbe?: ComputeProbeFixture,
) {
  assert.ok(image);
  assert.ok(
    process.getuid && process.getgid,
    "The Docker fixture requires Unix user and group IDs.",
  );
  const uid = process.getuid();
  const gid = process.getgid();
  const directory = await mkdtemp(join(tmpdir(), "oce-codex-probe-"));
  const name = `oce-codex-probe-${randomUUID()}`;
  let output = "";
  let errors = "";
  let stop: ReturnType<typeof execute> | undefined;
  t.after(async () => {
    await execute("docker", ["rm", "--force", name], { timeout: 10000 });
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([
    writeFile(
      join(directory, "entrypoint.cjs"),
      computeProbe === undefined ? AGENT_RUNTIME_ENTRYPOINT : codexLaunchEntrypoint(),
    ),
    npmLauncher
      ? writeNpmLauncher(directory)
      : writeFile(join(directory, "codex"), codexFixture, { mode: 0o755 }),
    writeFile(join(directory, "scenario"), scenario),
    writeFile(join(directory, "calls"), ""),
  ]);
  const temporaryDirectory = computeProbe?.temporaryDirectory;
  const child = spawn(
    "docker",
    [
      "run",
      "--name",
      name,
      "--pull=never",
      "--init",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      // Match the private bind mount owner on Linux without DAC override.
      "--user",
      `${uid}:${gid}`,
      "--tmpfs",
      "/tmp",
      "--tmpfs",
      `/home/node:uid=${uid},gid=${gid},mode=0700`,
      "--mount",
      `type=bind,src=${directory},dst=/fixture,readonly`,
      "--mount",
      `type=bind,src=${join(directory, "calls")},dst=/home/node/calls`,
      "-e",
      "PATH=/fixture:/usr/local/bin:/usr/bin:/bin",
      ...(temporaryDirectory === undefined ? [] : ["-e", `TMPDIR=${temporaryDirectory}`]),
      "-e",
      "CODEX_HOME=/home/node/codex",
      "-e",
      "OPENCLAW_WORKSPACE_DIR=/home/node/workspace",
      ...Object.entries(auth).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      "-e",
      "OPENCLAW_HARNESS_MODEL=codex/fixture-model",
      "-e",
      "APP_SERVER_TOKEN=transport-canary",
      "-e",
      "APP_SERVER_PORT=4500",
      "-e",
      "OPENCLAW_PLUGIN_READY_MARKER=/home/node/ready",
      "-e",
      "OPENCLAW_RUNTIME_STATUS_PORT=18791",
      "-e",
      "OPENCLAW_RUNTIME_STATUS_CONTAINER=agent",
      "-e",
      "OPENCLAW_AGENT_REVISION_ID=revision-probe",
      "-e",
      "OPENCLAW_POD_UID=pod-probe",
      "--entrypoint",
      "node",
      image,
      "/fixture/entrypoint.cjs",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject: (error: unknown) => void) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    },
  );
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
    if (stopAfterTimeout && stop === undefined && errors.includes('"code":"MODEL_PROBE_TIMEOUT"')) {
      stop = execute("docker", ["kill", "--signal=TERM", name], { timeout: 5000 });
    }
  });
  return {
    name,
    exited,
    calls: async () => readCalls(await readJsonLines(join(directory, "calls"))),
    output: () => output,
    errors: () => errors,
    stop: () => stop,
    async snapshot() {
      const { stdout } = await execute(
        "docker",
        [
          "exec",
          name,
          "node",
          "-e",
          `
        const fs = require('node:fs');
        fetch('http://127.0.0.1:18791/openclaw/runtime/status').then(async response => {
          // Every other process in the container, by command line.
          const processes = fs.readdirSync('/proc').filter(pid => /^[0-9]+$/.test(pid) && Number(pid) !== process.pid)
            .map(pid => { try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').join(' ').trim(); } catch { return ''; } })
            .filter(Boolean);
          console.log(JSON.stringify({ status: await response.json(), ready: fs.existsSync('/home/node/ready'),
            calls: fs.readFileSync('/home/node/calls', 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse),
            probeDirectories: fs.readdirSync('/tmp').filter(name => name.startsWith('codex-auth-probe-')),
            codexProcesses: processes.filter(command => command.includes('codex')) }));
        });
      `,
        ],
        { timeout: 5000 },
      );
      return readSnapshot(stdout);
    },
  };
}

function waitFor(check: () => boolean, diagnostics: () => string): Promise<void> {
  return waitUntil(() => `the launcher to settle: ${diagnostics()}`, check, {
    timeoutMs: 70_000,
    intervalMs: 50,
  });
}

test(
  "generated Codex launcher hands model credentials to native processes",
  {
    skip: image ? false : "Set OCC_TEST_CODEX_PROBE_IMAGE to an immutable Node 24+ image.",
    timeout: 90000,
  },
  async (t) => {
    assert.ok(image);
    assert.match(image, /^(?:sha256:[a-f0-9]{64}|.+@sha256:[a-f0-9]{64})$/);
    // Both imported and managed PATs reach this receiver; Compute tests verify
    // their distinct source ownership before selecting the same native login.
    await t.test("service-account token", async (t) => {
      const launcher = await startLauncher(t, "pat", false, {
        CODEX_LOGIN_MODE: "codex_pat",
        CODEX_ACCESS_TOKEN: "at-service-account-fixture",
      });
      await waitFor(() => launcher.output().includes("APP_SERVER_STARTED"), launcher.errors);
      const snapshot = await launcher.snapshot();
      assert.equal(snapshot.ready, true);
      assert.equal(snapshot.calls.length, 3);
      assert.ok(snapshot.calls[0]?.includes("login"));
      assert.ok(snapshot.calls[1]?.includes("exec"));
      assert.ok(snapshot.calls[2]?.includes("app-server"));
      assert.equal(snapshot.runtimeFailure, undefined);
      assert.deepEqual(snapshot.probeDirectories, []);
      assert.doesNotMatch(
        launcher.output() + launcher.errors(),
        /at-service-account-fixture|transport-canary/,
      );
    });

    const auth = {
      CODEX_LOGIN_MODE: "chatgptAuthTokens",
      CODEX_ACCESS_TOKEN: "opaque-gateway-placeholder",
      OCE_CODEX_CHATGPT_ACCOUNT: JSON.stringify({
        accountId: "account-workspace",
        planType: "business",
        userId: "fixture-user",
        email: "fixture@example.invalid",
      } satisfies AccountMetadata),
    } satisfies LauncherAuth;
    const launcher = await startLauncher(t, "external", false, auth);
    await waitFor(() => launcher.output().includes("APP_SERVER_STARTED"), launcher.errors);
    const snapshot = await launcher.snapshot();
    assert.equal(snapshot.ready, true);
    assert.equal(snapshot.calls.length, 2);
    assert.ok(snapshot.calls[0]?.includes("exec"));
    assert.ok(snapshot.calls[1]?.includes("app-server"));
    assert.doesNotMatch(launcher.output() + launcher.errors(), /opaque-gateway-placeholder/);

    // Incomplete metadata must stop before any native process or readiness.
    const invalid = await startLauncher(t, "external", false, {
      ...auth,
      OCE_CODEX_CHATGPT_ACCOUNT: JSON.stringify({ accountId: "account-workspace" }),
    });
    await waitFor(
      () => invalid.errors().includes("Harness model authentication probe failed."),
      invalid.errors,
    );
    const failed = await invalid.snapshot();
    assert.equal(failed.ready, false);
    assert.equal(failed.runtimeFailure?.code, "LOGIN_FAILED");
    assert.deepEqual(failed.calls, []);

    // A restart after withdrawal has account metadata but no provider material.
    // Hold the launcher without writing authentication or calling native Codex.
    const { CODEX_ACCESS_TOKEN: _accessToken, ...withdrawnAuth } = auth;
    const withdrawn = await startLauncher(t, "external", false, withdrawnAuth);
    await waitFor(
      () => withdrawn.errors().includes("Harness model authentication probe failed."),
      withdrawn.errors,
    );
    const unavailable = await withdrawn.snapshot();
    assert.equal(unavailable.ready, false);
    assert.equal(unavailable.runtimeFailure?.check, "login");
    assert.equal(unavailable.runtimeFailure?.code, "AUTHENTICATION_FAILED");
    assert.deepEqual(unavailable.calls, []);
    const { stdout } = await execute("docker", [
      "exec",
      withdrawn.name,
      "node",
      "-e",
      "console.log(require('node:fs').existsSync(process.env.CODEX_HOME + '/auth.json'))",
    ]);
    assert.equal(stdout.trim(), "false");
  },
);

test(
  "generated Codex launcher bounds model-probe recovery",
  {
    skip: image
      ? false
      : "Set OCC_TEST_CODEX_PROBE_IMAGE to an existing immutable Node 24+ image; requires Docker.",
    timeout: 130000,
    concurrency: true,
  },
  async (t) => {
    assert.ok(image);
    assert.match(image, /^(?:sha256:[a-f0-9]{64}|.+@sha256:[a-f0-9]{64})$/);
    // A missing local image is setup failure, not a model-probe timeout.
    await execute("docker", ["image", "inspect", image], { timeout: 10000 });
    const scenarios: RecoveryScenario[] = [
      {
        name: "timeout then success",
        input: "recover",
        attempts: 2,
        ready: true,
        computeProbe: {},
      },
      { name: "two timeouts", input: "timeout", attempts: 2, code: "MODEL_PROBE_TIMEOUT" },
      // Finding 2274: behind the image's npm launcher, the timeout must still end the native
      // process; its open pipes held the first attempt past the timeout, and it kept running.
      {
        name: "timeout then success behind the npm launcher",
        input: "recover",
        npmLauncher: true,
        attempts: 2,
        ready: true,
      },
      { name: "credential rejection", input: "rejected", attempts: 1, code: "MODEL_PROBE_FAILED" },
      // An outside kill is transient: it gets the one retry and, when that fails too,
      // holds the second attempt's cause marked as retried (finding 1576).
      { name: "external SIGKILL then success", input: "killed-once", attempts: 2, ready: true },
      {
        name: "external SIGKILL",
        input: "killed",
        attempts: 2,
        code: "MODEL_PROBE_FAILED",
        cause: { kind: "PROCESS_EXIT", detail: "signal-SIGKILL-attempt2" },
      },
      { name: "malformed output", input: "malformed", attempts: 1, code: "MODEL_PROBE_FAILED" },
      { name: "tool event", input: "tool", attempts: 1, code: "MODEL_PROBE_FAILED" },
      // A missing parent or a file in place of the temp directory must keep the
      // launcher available for failure readback without starting a model request.
      {
        name: "missing probe temporary directory",
        input: "rejected",
        attempts: 1,
        computeProbe: { temporaryDirectory: "/fixture/missing-probe-parent" },
        code: "MODEL_PROBE_FAILED",
        cause: { kind: "WRAPPER_ERROR" },
      },
      {
        name: "probe temporary directory is a file",
        input: "rejected",
        attempts: 1,
        computeProbe: { temporaryDirectory: "/fixture/scenario" },
        code: "MODEL_PROBE_FAILED",
        cause: { kind: "WRAPPER_ERROR" },
      },
    ];
    // Every scenario has its own container, so the backoff termination case
    // runs beside them: its first 30 s probe timeout overlaps theirs.
    await Promise.all([
      ...scenarios.map((scenario) =>
        t.test(scenario.name, { concurrency: true }, async (t) => {
          const launcher = await startLauncher(
            t,
            scenario.input,
            false,
            undefined,
            scenario.npmLauncher,
            scenario.computeProbe,
          );
          const temporaryDirectory = scenario.computeProbe?.temporaryDirectory;
          await waitFor(
            () =>
              launcher.output().includes("APP_SERVER_STARTED") ||
              launcher.errors().includes("Harness model authentication probe failed."),
            launcher.errors,
          );
          const snapshot = await launcher.snapshot();
          assert.equal(snapshot.ready, scenario.ready ?? false);
          assert.equal(snapshot.calls.filter((args) => args.includes("login")).length, 1);
          assert.equal(
            snapshot.calls.filter((args) => args.includes("exec")).length,
            temporaryDirectory === undefined ? scenario.attempts : 0,
          );
          assert.equal(
            snapshot.calls.filter((args) => args.includes("app-server")).length,
            scenario.ready ? 1 : 0,
          );
          assert.equal(snapshot.runtimeFailure?.code, scenario.code);
          if (scenario.cause !== undefined) {
            assert.deepEqual(snapshot.runtimeFailure?.cause, scenario.cause);
          }
          if (temporaryDirectory !== undefined) {
            assert.equal(snapshot.runtimeFailure?.check, "model-probe");
            const published =
              launcher.output() + launcher.errors() + JSON.stringify(snapshot.status);
            assert.ok(!published.includes(temporaryDirectory), "Probe path reached diagnostics.");
          }
          assert.deepEqual(snapshot.probeDirectories, []);
          // A timed-out or failed check leaves no Codex process behind: only a ready launcher
          // runs one, app-server (behind the npm launcher, the launcher and its native child).
          assert.deepEqual(
            snapshot.codexProcesses.filter((command) => !command.includes("app-server")),
            [],
          );
          assert.equal(snapshot.codexProcesses.length > 0, scenario.ready === true);
          assert.doesNotMatch(
            launcher.output() + launcher.errors() + JSON.stringify(snapshot.status),
            new RegExp(`${canary}|credential-canary|transport-canary`),
          );
          const diagnostics = readProbeDiagnostics(launcher.errors());
          assert.equal(diagnostics.length, scenario.attempts);
          assert.equal(diagnostics.at(-1)?.code, scenario.code ?? "READY");
          assert.deepEqual(
            diagnostics.map((entry) => entry.attempt),
            scenario.attempts === 2 ? [1, 2] : [1],
          );
          if (scenario.input === "timeout") {
            assert.ok(
              diagnostics.every((entry) => entry.elapsedMs >= 29000 && entry.elapsedMs < 32000),
            );
          }
          // Status/readiness observation after settlement cannot trigger another call.
          const again = await launcher.snapshot();
          assert.deepEqual(again.calls, snapshot.calls);
        }),
      ),
      t.test("termination during backoff exits without another probe", async (t) => {
        const launcher = await startLauncher(t, "timeout", true);
        await waitFor(() => launcher.stop() !== undefined, launcher.errors);
        await launcher.stop();
        const result = await Promise.race([
          launcher.exited,
          delay(3000).then(() => "still running"),
        ]);
        assert.notEqual(result, "still running");
        assert.equal(launcher.output(), "");
        const calls = await launcher.calls();
        assert.equal(calls.filter((args) => args.includes("exec")).length, 1);
        assert.equal(calls.filter((args) => args.includes("app-server")).length, 0);
        assert.equal(readProbeDiagnostics(launcher.errors()).length, 1);
        assert.doesNotMatch(launcher.errors(), /Harness model authentication probe failed/);
      }),
    ]);
  },
);
