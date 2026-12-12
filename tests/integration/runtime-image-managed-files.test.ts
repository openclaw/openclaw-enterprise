// Runtime image cases split from runtime-image-startup.test.ts so CI can run
// them beside it: the Harness entrypoint initializes its workspace without
// replacing owner edits, and the Gateway treats a read-only Kubernetes
// configuration as externally managed and starts with OCE's Node options.
import assert from "node:assert/strict";
import test from "node:test";
import { asRecord } from "../../packages/utils/src/index.ts";
import { sanitizeRuntimeLogChunk } from "../../packages/occ/src/runtime-logs/sanitize.ts";
import {
  OPTIONAL_BOOTSTRAP_FILES,
  RETIRED_OPENCLAW_SETTINGS,
  UTILITY_MODEL_KEYS,
} from "../../packages/occ/src/configuration-settings.ts";
import { imageSmokeTimeoutMultiplier } from "../helpers/image-smoke-timeout.ts";
import {
  COMPUTE_AGENT_WITH_NODE_ENTRYPOINT,
  gatewayRuntimeEntrypoint,
} from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { runDocker, waitForDockerLog } from "../helpers/runtime-image-docker.ts";
import {
  image,
  imageTestOptions,
  temporaryGatewayConfiguration,
  runGatewaySmoke,
} from "../helpers/runtime-image-startup.ts";
import { registerGatewayConfigurationRefusalCases } from "./runtime-image-gateway-configuration-refusal-cases.ts";

function requiredRecord(value: unknown): Record<string, unknown> {
  const record = asRecord(value);
  assert.ok(record, "expected an object");
  return record;
}

function runtimeFailure(status: unknown): Record<string, unknown> {
  return requiredRecord(requiredRecord(status).runtimeFailure);
}

// The native Gateway process's environment, as OpenClaw itself sees it.
async function gatewayProcessEnvironment(containerName: string) {
  const { stdout } = await runDocker([
    "exec",
    containerName,
    "node",
    "-e",
    'const fs = require("node:fs"); for (const pid of fs.readdirSync("/proc")) { try { const argv = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split(String.fromCharCode(0)); if (argv[0]?.trim() === "openclaw-gateway" || (argv[1] === "/app/openclaw.mjs" && argv[2] === "gateway")) { process.stdout.write(fs.readFileSync("/proc/" + pid + "/environ", "utf8")); break; } } catch {} }',
  ]);
  assert.notEqual(stdout, "", "the native Gateway process must be running");
  return stdout.split("\0");
}

test(
  "runtime image initializes the Harness workspace without replacing owner edits",
  imageTestOptions,
  async () => {
    // Run the real Harness entrypoint and native setup. Replace only the long-lived
    // node/Codex bodies: this proves initialization order, not pairing or a model turn.
    const launch = String.raw`
const assert = require("node:assert/strict");
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const entrypoint = process.argv[1];
const sentinel = "Owner edit that must survive a Harness restart.\n";
const substitute = [
  'const cp = require("node:child_process");',
  'const realSpawn = cp.spawn;',
  'cp.spawn = (command, args, options) => {',
  'if (args[1] === "setup") return realSpawn(command, args, options);',
  'if (!JSON.parse(process.env.OPENCLAW_WORKSPACE_BOOTSTRAP).skipBootstrap) require("node:assert/strict").ok(require("node:fs").readFileSync("/home/node/workspace/AGENTS.md", "utf8").length > 0);',
  'console.log("WORKSPACE_CHILD_STARTED");',
  'return new (require("node:events").EventEmitter)();',
  '};',
  entrypoint,
].join("\n");
const harnessEnv = (bootstrap) => ({ PATH: process.env.PATH, HOME: "/home/node", OPENCLAW_NODE_STATE_DIR: "/tmp/node-state", OPENCLAW_NODE_SETUP_CODE: "synthetic-setup", OPENCLAW_WORKSPACE_DIR: "/home/node/workspace", OPENCLAW_WORKSPACE_BOOTSTRAP: JSON.stringify(bootstrap) });
for (let attempt = 0; attempt < 3; attempt++) {
  const bootstrap = attempt === 0 ? { skipBootstrap: true } : {};
  const result = spawnSync(process.execPath, ["-e", substitute], {
    env: harnessEnv(bootstrap),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.ok(require("node:fs").readdirSync("/home/node/openclaw-runtime-assets/bundled-skills").length > 0);
  assert.ok(require("node:fs").statSync("/home/node/openclaw-runtime-assets/plugin-skills").isDirectory());
  assert.ok(require("node:fs").lstatSync("/home/node/.openclaw/plugin-skills").isSymbolicLink());
  assert.equal(
    require("node:fs").realpathSync("/home/node/.openclaw/plugin-skills"),
    require("node:fs").realpathSync("/home/node/openclaw-runtime-assets/plugin-skills"),
  );
  assert.match(
    require("node:fs").readFileSync("/home/node/.openclaw/plugin-skills/slack/SKILL.md", "utf8"),
    /name:\s*slack/,
  );
  assert.match(
    require("node:fs").readFileSync(
      "/home/node/.openclaw/plugin-skills/block-kit/references/official-block-kit.md",
      "utf8",
    ),
    /# Block Kit/,
  );
  assert.equal(result.stdout.split("WORKSPACE_CHILD_STARTED").length - 1, 2);
  if (attempt === 0) {
    assert.equal(existsSync("/home/node/workspace/AGENTS.md"), false);
    continue;
  }
  for (const name of ["AGENTS.md", "SOUL.md", "USER.md"]) {
    assert.ok(readFileSync("/home/node/workspace/" + name, "utf8").length > 0);
  }
  if (attempt === 1) {
    assert.ok(readFileSync("/home/node/workspace/IDENTITY.md", "utf8").length > 0);
    assert.ok(readFileSync("/home/node/workspace/BOOTSTRAP.md", "utf8").length > 0);
  } else {
    assert.equal(readFileSync("/home/node/workspace/AGENTS.md", "utf8"), sentinel);
    assert.equal(readFileSync("/home/node/workspace/IDENTITY.md", "utf8"), "");
    // Native setup treats the explicit identity as an already configured profile.
    assert.equal(existsSync("/home/node/workspace/BOOTSTRAP.md"), false);
  }
  writeFileSync("/home/node/workspace/AGENTS.md", sentinel);
  writeFileSync("/home/node/workspace/IDENTITY.md", "");
}
// An invalid bootstrap setting fails native setup. The Harness holds instead of
// exiting and serves the held check on its Compute status port (finding 2686).
(async () => {
  const http = require("node:http");
  const child = require("node:child_process").spawn(process.execPath, ["-e", substitute], {
    env: { ...harnessEnv({ skipBootstrap: "invalid" }), OPENCLAW_RUNTIME_STATUS_PORT: "18791", OPENCLAW_AGENT_REVISION_ID: "rev_fixture", OPENCLAW_RUNTIME_STATUS_CONTAINER: "agent", OPENCLAW_POD_UID: "pod-fixture" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const read = (path) => new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port: 18791, path, timeout: 1000 }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode, body }));
    });
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(undefined));
  });
  let status;
  for (let poll = 0; poll < 900 && child.exitCode === null && status?.status !== 200; poll++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    status = await read("/openclaw/runtime/status");
  }
  const ready = await read("/readyz");
  const held = child.exitCode === null;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  console.log("SETUP_FAILURE " + JSON.stringify({ stdout, stderr, status, ready: ready?.status, held }));
  console.log("WORKSPACE_INITIALIZATION_PASSED");
})();
`;
    const { stdout } = await runDocker(
      [
        "run",
        "--rm",
        "--user",
        "1000:1000",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--network",
        "none",
        "--tmpfs",
        "/tmp:size=64m,mode=1777",
        "--tmpfs",
        "/home/node:size=64m,uid=1000,gid=1000",
        "--tmpfs",
        "/home/node/workspace:size=16m,uid=1000,gid=1000",
        "--entrypoint",
        "/usr/bin/tini",
        image,
        "-s",
        "--",
        "node",
        "-e",
        launch,
        COMPUTE_AGENT_WITH_NODE_ENTRYPOINT,
      ],
      { timeout: 120_000 * imageSmokeTimeoutMultiplier },
    );
    assert.match(stdout, /WORKSPACE_INITIALIZATION_PASSED/);
    // Native setup reports the invalid configuration as a multi-line JSON document,
    // which runtime logs withhold line by line (finding 2686). The Harness logs its
    // message on one line that `occ agent logs` shows, and keeps the document out.
    const failureLine = /^SETUP_FAILURE (.*)$/m.exec(stdout)?.[1];
    assert.ok(failureLine, "expected setup failure output");
    const failure = requiredRecord(JSON.parse(failureLine));
    assert.ok(typeof failure.stdout === "string");
    assert.ok(typeof failure.stderr === "string");
    assert.equal(failure.held, true, failure.stderr);
    assert.doesNotMatch(failure.stdout, /cli_error|WORKSPACE_CHILD_STARTED/);
    const summary =
      /^Workspace initialization failed: openclaw setup --baseline \(exit-1\) reported: OpenClaw config is invalid: \S+ \(invalid settings: agents\.defaults\.skipBootstrap\)\. Codex was not started\. Fix the cause, then deploy the Agent again\.$/m;
    assert.match(failure.stderr, summary, failure.stderr);
    // OpenClaw's own diagnostics still reach the log, without its recovery hints:
    // no Agent user can run doctor or config validate in the container (finding 2699).
    assert.match(failure.stderr, /^Config invalid at \S+\.$/m, failure.stderr);
    assert.doesNotMatch(failure.stderr, /openclaw\b.*\b(?:doctor|config validate)\b/i);
    // Compute reads the held check, never the setup's text, on the status port.
    const status = asRecord(failure.status);
    assert.equal(status?.status, 200, failure.stderr);
    assert.ok(typeof status?.body === "string");
    const { checkedAt, ...held } = runtimeFailure(JSON.parse(status.body));
    assert.ok(typeof checkedAt === "string");
    assert.ok(!Number.isNaN(Date.parse(checkedAt)));
    assert.deepEqual(held, {
      component: "agent",
      check: "workspace-baseline",
      code: "UNAVAILABLE",
    });
    assert.equal(failure.ready, 503);
    const { records } = sanitizeRuntimeLogChunk({
      stream: { source: "agent", pod: "agent-0", container: "agent" },
      truncated: false,
      lines: failure.stderr.split("\n").map((raw) => ({ time: null, raw })),
    });
    assert.ok(
      records.some((record) => record.type === "line" && summary.test(record.message)),
      JSON.stringify(records),
    );
  },
);

test(
  "runtime image schema matches Configuration save's optional bootstrap files, retired settings, and utilityModel",
  imageTestOptions,
  async () => {
    // Configuration save refuses skipOptionalBootstrapFiles names outside OCE's list, which
    // copies the pinned OpenClaw schema (finding 2699), and the settings that pin retired
    // (finding 2709). Read the image's own schema, so a pin that changes either fails here
    // instead of at save or in native setup.
    const { stdout } = await runDocker(
      [
        "run",
        "--rm",
        "--user",
        "1000:1000",
        "--read-only",
        "--network",
        "none",
        "--tmpfs",
        "/tmp:size=64m,mode=1777",
        "--tmpfs",
        "/home/node:size=64m,uid=1000,gid=1000",
        "--entrypoint",
        "node",
        image,
        "/app/openclaw.mjs",
        "config",
        "schema",
        "--json",
      ],
      { timeout: 120_000 * imageSmokeTimeoutMultiplier, maxBuffer: 16 * 1024 * 1024 },
    );
    const schema = requiredRecord(JSON.parse(stdout));
    const schemaProperty = (node: unknown, key: string): unknown =>
      asRecord(asRecord(node)?.properties)?.[key];
    const optionalBootstrapFiles = [
      "agents",
      "defaults",
      "skipOptionalBootstrapFiles",
    ].reduce<unknown>(schemaProperty, schema);
    const files = asRecord(asRecord(optionalBootstrapFiles)?.items)?.enum;
    assert.ok(Array.isArray(files), "the image schema lists the optional bootstrap files");
    assert.deepEqual([...files].sort(), [...OPTIONAL_BOOTSTRAP_FILES].sort());
    // Plugin settings have their own schemas, separate from the core config schema.
    for (const [setting] of RETIRED_OPENCLAW_SETTINGS.filter(
      ([path]) => !path.startsWith("plugins.entries."),
    )) {
      const keys = setting.split(".");
      const parent = keys.slice(0, -1).reduce<unknown>(schemaProperty, schema);
      const properties = asRecord(asRecord(parent)?.properties);
      assert.ok(properties, `the image schema has ${keys.slice(0, -1).join(".")}`);
      const lastKey = keys.at(-1);
      assert.ok(lastKey);
      assert.equal(properties[lastKey], undefined, `the image schema has no ${setting}`);
    }
    const checkUtilityModelSchema = (node: unknown, label: string) => {
      const variants = asRecord(node)?.anyOf;
      assert.ok(Array.isArray(variants), `${label} uses anyOf`);
      assert.equal(variants.length, 2, `${label} has string and object variants only`);
      const stringVariant = asRecord(
        variants.find((variant) => asRecord(variant)?.type === "string"),
      );
      const objectVariant = asRecord(
        variants.find((variant) => asRecord(variant)?.type === "object"),
      );
      assert.ok(stringVariant, `${label} accepts a string`);
      assert.equal(stringVariant.minLength, undefined, `${label} accepts empty string ""`);
      assert.ok(objectVariant, `${label} accepts an object`);
      assert.equal(objectVariant.required, undefined, `${label} accepts empty object {}`);
      assert.equal(objectVariant.additionalProperties, false, `${label} rejects unknown keys`);
      const objectProperties = requiredRecord(objectVariant.properties);
      assert.deepEqual(
        Object.keys(objectProperties).sort(),
        [...UTILITY_MODEL_KEYS].sort(),
        `${label} object keys match UTILITY_MODEL_KEYS`,
      );
      assert.equal(asRecord(objectProperties.primary)?.type, "string");
      assert.equal(asRecord(objectProperties.primary)?.minLength, undefined);
      assert.equal(asRecord(objectProperties.fallbacks)?.type, "array");
      assert.equal(asRecord(asRecord(objectProperties.fallbacks)?.items)?.type, "string");
    };
    checkUtilityModelSchema(
      ["agents", "defaults", "utilityModel"].reduce<unknown>(schemaProperty, schema),
      "agents.defaults.utilityModel",
    );
    const entrySchema = asRecord(
      ["agents", "entries"].reduce<unknown>(schemaProperty, schema),
    )?.additionalProperties;
    checkUtilityModelSchema(
      schemaProperty(entrySchema, "utilityModel"),
      "agents.entries.*.utilityModel",
    );
  },
);

test(
  "runtime image starts the Kubernetes Gateway with its externally managed marker and Node options",
  imageTestOptions,
  async (t) => {
    // An embedded OpenClaw Gateway starts from the Configuration OCC mounts read-only.
    const configurationPath = await temporaryGatewayConfiguration(t, "openclaw");
    const startGateway = (managedMode: boolean) =>
      runGatewaySmoke(t, "openclaw", {
        configurationPath: "/etc/openclaw/openclaw.json",
        entrypoint: gatewayRuntimeEntrypoint(managedMode),
        volumes: [`${configurationPath}:/etc/openclaw/openclaw.json:ro`],
        withAppServer: false,
        extraEnvironment: [
          "NODE_OPTIONS=--max-old-space-size=3072",
          "OPENCLAW_CONFIG_READONLY_NOTICE=Inherited from the image",
        ],
      });
    const { containerName } = await startGateway(false);
    const environment = await gatewayProcessEnvironment(containerName);
    assert.ok(environment.includes("OPENCLAW_CONFIG_READONLY=1"));
    // With managed mode off, the independently read-only mount keeps the operator's guidance.
    assert.ok(environment.includes("OPENCLAW_CONFIG_READONLY_NOTICE=Inherited from the image"));
    // The wrapper caps V8's semi-space for the Gateway (finding 2700) and keeps the
    // operator's options after it, so an operator's own flag still wins.
    assert.ok(
      environment.includes("NODE_OPTIONS=--max-semi-space-size=8 --max-old-space-size=3072"),
      environment.find((entry) => entry.startsWith("NODE_OPTIONS=")) ?? "NODE_OPTIONS is absent",
    );
    // OpenClaw promotes its last-known-good backup just after it reports ready,
    // and only then releases its post-ready work. That work includes the remote
    // model catalog refresh, which fails at once without a network. Its log line
    // therefore comes after any promotion failure would have been logged. This
    // ordering is OpenClaw's (checked at the pinned source): re-check it when the
    // pin moves, since a promotion moved after post-ready work would pass here.
    const logs = await waitForDockerLog(containerName, /remote model catalog refresh failed/);
    assert.doesNotMatch(logs, /last-known-good|EROFS/);

    const managed = await startGateway(true);
    assert.ok(
      (await gatewayProcessEnvironment(managed.containerName)).includes(
        "OPENCLAW_CONFIG_READONLY_NOTICE=OpenClaw Enterprise manages this Gateway’s configuration. In the OCE Console, edit and save the Agent’s draft Configuration, then select Deploy new version. https://docs-enterprise.openclaw.org/reference/agents/gateway-managed-mode/",
      ),
    );
  },
);

registerGatewayConfigurationRefusalCases();
