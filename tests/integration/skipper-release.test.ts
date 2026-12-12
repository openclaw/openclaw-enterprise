import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { promisify } from "node:util";
import {
  readSkipperJourney,
  recordSkipperInstallerExit,
  recordSkipperCheckpoint,
  recordSkipperTestFailure,
} from "../../scripts/ci/skipper-failure-receipt.ts";
import { record } from "../../scripts/ci/records.ts";
import {
  coldModelCustody,
  recordColdInstallIntent,
} from "../../scripts/ci/skipper-cold-install-custody.ts";
import reporter from "../../scripts/ci/reporter.ts";
import { createSkipperPreparedComputeEvents } from "../fixtures/skipper-prepared-compute-model.mjs";
import { readFiniteDeadline } from "../helpers/skipper-cold-recovery.ts";
import { assertConnectedResponse } from "../helpers/egress-connected-inputs.mjs";
import {
  configureSkipperTransport,
  inGateway,
  sendSkipperChat,
} from "../helpers/skipper-prepared-compute.mjs";

test("Skipper cold recovery accepts clipped duration and joins only bounded absolute deadlines", () => {
  const admitted = 1_800_000_900_000;
  const now = admitted - 900_000;
  const broker = admitted - 950;
  const row = {
    duration_seconds: "897",
    deadline_wall_ms: String(admitted),
    broker_deadline_wall_ms: String(broker),
    before_deadline: true,
  };
  assert.deepEqual(readFiniteDeadline(row, 900, admitted, now), { admitted, broker });
  assert.deepEqual(
    readFiniteDeadline(
      {
        ...row,
        duration_seconds: "899",
        broker_deadline_wall_ms: String(admitted),
      },
      900,
      admitted,
      now,
    ),
    { admitted, broker: admitted },
  );
  for (const invalid of [
    { duration_seconds: "0" },
    { duration_seconds: "002" },
    { duration_seconds: "2.5" },
    { duration_seconds: "901" },
    { deadline_wall_ms: String(admitted + 1) },
    { deadline_wall_ms: String(admitted - 1) },
    { broker_deadline_wall_ms: String(admitted + 1) },
    { broker_deadline_wall_ms: String(now) },
    { broker_deadline_wall_ms: "9007199254740993" },
    { before_deadline: false },
  ]) {
    assert.throws(() => readFiniteDeadline({ ...row, ...invalid }, 900, admitted, now), {
      code: "ERR_ASSERTION",
    });
  }
});

test("cold model resources reach the ownership receipt before the next Docker operation", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "cold-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socket = join(directory, "d");
  const listener = createServer();
  const listening = once(listener, "listening");
  listener.listen(socket);
  await listening;
  const cluster = "occ-dev-skipper-0123456789ab";
  const intentPath = join(directory, "cold-install-intent.json");
  let label: string;
  try {
    label = await recordColdInstallIntent(intentPath, {
      checkout: process.cwd(),
      sourceSha: "1".repeat(40),
      stateDirectory: join(directory, "absent-setup"),
      cluster,
      database: "test-database",
      dockerHost: "unix://" + socket,
      dockerContext: undefined,
      dockerId: "test-daemon",
      registryId: "2".repeat(64),
      modelDirectory: directory,
    });
  } finally {
    const closed = once(listener, "close");
    listener.close();
    await closed;
  }
  assert.equal(label, "dev.openclaw.cold-recovery-attempt=" + cluster);
  assert.equal(JSON.parse(await readFile(intentPath, "utf8")).modelResourceLabel, label);

  const networkId = "a".repeat(64);
  const containerId = "b".repeat(64);
  await writeFile(
    join(directory, "docker"),
    `#!/bin/sh
set -eu
cd "$CUSTODY_PROBE"
case "$1:$2" in
  network:create)
    printf '%s\\n' "$@" > network-args
    printf '%s\\n' '${networkId}'
    ;;
  network:connect)
    if [ -f cold-model-owned.json ]; then cp cold-model-owned.json at-attach.json; fi
    if [ "$CUSTODY_FAILURE" = "attachment" ]; then
      echo "test node attachment failure" >&2
      exit 31
    fi
    ;;
  run:--detach)
    printf '%s\\n' "$@" > container-args
    printf '%s\\n' '${containerId}'
    ;;
  logs:*)
    if [ -f cold-model-owned.json ]; then cp cold-model-owned.json at-readiness.json; fi
    printf '%s\\n' "$@" > logs-args
    echo "test model readiness failure" >&2
    exit 43
    ;;
  *) echo "unexpected Docker command $*" >&2; exit 97 ;;
esac
`,
    { mode: 0o700 },
  );

  const identity = {
    modelResourceLabel: label,
    modelContainer: "test-model",
    clusterUID: "test-cluster-uid",
    installedNodeImage: "test-node-image",
  };
  const program = `
import assert from "node:assert/strict";
import { join } from "node:path";
import { routeModelProvider } from "./scripts/ci/first-agent-smoke/setup.ts";
import { coldModelCustody, settleSkipperInstall } from "./scripts/ci/skipper-cold-install-custody.ts";
const directory = process.env.CUSTODY_PROBE;
const modelCustody = coldModelCustody(join(directory, "cold-model-owned.json"), ${JSON.stringify(identity)});
const cleanup = [];
await assert.rejects(
  routeModelProvider({ state: { cluster: ${JSON.stringify(cluster)} } }, directory, "test-image", { cleanup, modelCustody }),
  new RegExp("test .*" + process.env.CUSTODY_FAILURE + " failure"),
);
assert.equal(await settleSkipperInstall(cleanup, {
  bound: true,
  installInvoked: true,
  completed: false,
  stopForward: async () => {},
}), "held");
`;
  for (const failure of ["attachment", "readiness"] as const) {
    await t.test(failure, async () => {
      const probe = join(directory, failure);
      await mkdir(probe);
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", program], {
        encoding: "utf8",
        timeout: 10_000,
        env: {
          PATH: directory + ":" + process.env.PATH,
          CUSTODY_PROBE: probe,
          CUSTODY_FAILURE: failure,
        },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      const read = (file: string) => readFile(join(probe, file), "utf8");
      assert.ok((await read("network-args")).split("\n").includes(label));
      const partial = { ...identity, networkId };
      assert.deepEqual(JSON.parse(await read("at-attach.json")), partial);
      const receipt = JSON.parse(await read("cold-model-owned.json"));
      if (failure === "attachment") {
        assert.deepEqual(receipt, partial);
        await assert.rejects(read("container-args"), { code: "ENOENT" });
      } else {
        assert.ok((await read("container-args")).split("\n").includes(label));
        assert.deepEqual(JSON.parse(await read("at-readiness.json")), { ...partial, containerId });
        assert.deepEqual(receipt, { ...partial, containerId });
        assert.equal((await read("logs-args")).trim(), "logs\n" + containerId);
      }
    });
  }
  await t.test("failed update keeps the original network record", async () => {
    const path = join(directory, "cold-model-owned.json");
    const custody = coldModelCustody(path, identity);
    await custody.recordCreated("networkId", networkId);
    await writeFile(path + ".new", "interrupted draft", { flag: "wx" });
    await assert.rejects(custody.recordCreated("containerId", containerId), { code: "EEXIST" });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { ...identity, networkId });
  });
});

const lane = "skipper-prepared-git-installed";

async function skipperWorkflowEnvironment(outputs: NodeJS.ProcessEnv) {
  type Workflow = {
    jobs: Record<string, { steps: { id?: string; env?: Record<string, string> }[] }>;
  };
  const { loadYaml } = createRequire(
    new URL("../../apps/controller/package.json", import.meta.url),
  )("@kubernetes/client-node");
  const workflow: Workflow = loadYaml(
    await readFile(".github/workflows/full-integration-execution.yml", "utf8"),
  );
  const bindings = workflow.jobs[lane]?.steps.find(
    (step) => step.id === "installed-skipper-failure",
  )?.env;
  assert.ok(bindings);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, binding] of Object.entries(bindings)) {
    const name = binding.match(
      /^\$\{\{\s*steps\.installed-skipper-proof\.outputs\.(\w+)\s*\}\}$/,
    )?.[1];
    if (name && Object.hasOwn(outputs, name)) {
      env[key] = outputs[name];
    }
  }
  return env;
}

const sourceSha = spawnSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).stdout.trim();
const counts = { passed: 1, failed: 0, skipped: 0, todo: 0, total: 1 };
const selection = {
  sourceSha,
  images: {
    controller: "sha256:" + "1".repeat(64),
    runtime: "sha256:" + "2".repeat(64),
    repository: "sha256:" + "3".repeat(64),
  },
};
function receipt() {
  // Built manifests independently match the control. Imported manifests and config IDs differ.
  const image = (digit: string) => ({
    built: "sha256:" + digit.repeat(64),
    installed: "sha256:" + "4".repeat(64),
    config: "sha256:" + "5".repeat(64),
  });
  return {
    version: 1,
    command: "run",
    lane,
    sourceSha,
    status: "passed",
    exitCode: 0,
    scope: "full",
    counts,
    issues: [],
    imageScope: "checkout-images-with-synthetic-model-trust-layer",
    imageDigests: { controller: image("1"), runtime: image("2"), repository: image("3") },
    files: [
      {
        path: "tests/integration/skipper-prepared-git-installed.test.mjs",
        status: "passed",
        exercised: true,
        signal: null,
        nodeExitCode: 0,
        counts,
        issues: [],
        cleanup: { status: "passed" },
        tests: [
          {
            name: "same Compute-owned Skipper chats, authors private Git, loses Git during an authenticated fetch, and still chats",
            status: "passed",
            durationMs: 1,
          },
        ],
      },
    ],
    proof: [
      "deployed-revision-gateway-and-harness-ready",
      "chat-before-private-git-verified",
      "prepared-before-native-git",
      "native-commit-confirmed-by-independent-fetch",
      "wrong-repository-hook-refusal-and-broker-denied-mixed-push",
      "native-authenticated-post-after-withdrawal-refused",
      "fresh-authenticated-fetch-after-effective-withdrawal-refused",
      "same-compute-owned-skipper-chat-after-git-withdrawal-verified",
      "same-compute-owned-skipper-chat-git-and-live-withdrawal-observed",
      "owned-agent-retired-cluster-cleanup-still-required",
      "owned-cluster-and-synthetic-model-removed",
    ],
  };
}

test("aggregate qualifies only the independently selected Skipper image set with complete installed proof", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "skipper-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const control = join(directory, "release.json");
  const imageEnvironment = {
    OCC_DEVELOPMENT_CONTROLLER_IMAGE: `127.0.0.1:5000/oce-smoke/controller@${selection.images.controller}`,
    OCC_KUBERNETES_RUNTIME_IMAGE: `127.0.0.1:5000/oce-smoke/runtime@${selection.images.runtime}`,
    OCC_DEVELOPMENT_REPOSITORY_IMAGE: `127.0.0.1:5000/oce-smoke/repository@${selection.images.repository}`,
  };
  const summary = join(directory, "summary.md");
  const exported = join(directory, "environment");
  function produce(file: string, overrides: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(
      process.execPath,
      ["scripts/ci/first-agent-smoke.ts", "release-selection", file],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: process.env.PATH,
          GITHUB_SHA: "f".repeat(40), // The producer must use checked-out HEAD.
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_ENV: exported,
          ...imageEnvironment,
          ...overrides,
        },
      },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, "");
    return result;
  }
  for (const [name, value] of [
    ["OCC_DEVELOPMENT_CONTROLLER_IMAGE", undefined],
    ["OCC_KUBERNETES_RUNTIME_IMAGE", "127.0.0.1:5000/oce-smoke/runtime@sha256:short"],
    ["OCC_DEVELOPMENT_REPOSITORY_IMAGE", imageEnvironment.OCC_DEVELOPMENT_CONTROLLER_IMAGE],
  ] as const) {
    const invalid = join(directory, "invalid.json");
    const result = produce(invalid, { [name]: value });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`${name} must be a SHA-256 image digest reference`));
    assert.ok(!result.stderr.includes("127.0.0.1"));
    await assert.rejects(readFile(invalid), { code: "ENOENT" });
  }
  const produced = produce(control);
  assert.equal(produced.status, 0, produced.stderr);
  assert.equal(produced.stderr, "");
  assert.deepEqual(JSON.parse(await readFile(control, "utf8")), selection);
  await assert.rejects(readFile(summary), { code: "ENOENT" });
  await assert.rejects(readFile(exported), { code: "ENOENT" });
  const args = ["scripts/ci/run-tests.ts", "aggregate", lane, "--results-dir", directory];
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, GITHUB_SHA: sourceSha };
  if (!process.env.NODE_DISABLE_COMPILE_CACHE && !process.env.NODE_V8_COVERAGE) {
    env.NODE_COMPILE_CACHE = join(directory, "node-compile-cache");
  }
  async function aggregate(evidence: unknown, expected: unknown = selection, mode = "qualify") {
    await writeFile(join(directory, lane + ".json"), JSON.stringify(evidence));
    if (mode !== "produced") {
      await writeFile(control, JSON.stringify(expected));
    }
    const result = spawnSync(
      process.execPath,
      [
        ...args,
        ...(mode === "smoke"
          ? []
          : ["--release-selection", mode === "missing" ? control + ".missing" : control]),
      ],
      {
        encoding: "utf8",
        timeout: 30_000,
        env,
      },
    );
    assert.equal(result.error, undefined);
    const output = JSON.parse(result.stdout);
    assert.equal(result.status, output.status === "passed" ? 0 : 1, result.stderr);
    return output;
  }
  const passed = await aggregate(receipt(), selection, "produced");
  assert.equal(passed.status, "passed");
  assert.deepEqual(passed.releaseQualification, {
    ...selection,
    imageScope: "checkout-images-with-synthetic-model-trust-layer",
  });
  const smoke = await aggregate(receipt(), selection, "smoke");
  assert.equal(smoke.status, "passed");
  assert.equal(
    smoke.releaseQualification,
    undefined,
    "ordinary smoke does not qualify a selected release",
  );
  const denied = async (evidence: unknown, expected: unknown = selection, mode = "qualify") => {
    const output = await aggregate(evidence, expected, mode);
    assert.equal(output.status, "failed");
    assert.equal(output.releaseQualification, undefined);
    assert.ok(
      output.issues.some((issue: { code: string }) => issue.code === "skipper-release-mismatch"),
    );
  };
  // Keep every other receipt field valid so each missing runner fact is decisive.
  for (const scope of [undefined, "focused"]) {
    await denied({ ...receipt(), scope });
  }
  for (const issues of [undefined, [{ code: "runner-issue" }]]) {
    await denied({ ...receipt(), issues });
  }
  for (const [field, value] of [
    ["exercised", false],
    ["exercised", undefined],
    ["signal", "SIGTERM"],
    ["signal", undefined],
    ["nodeExitCode", 1],
    ["nodeExitCode", undefined],
    ["fileFailure", { error: { code: "ERR_TEST_FAILURE" } }],
    ["issues", [{ code: "file-issue" }]],
    ["issues", undefined],
  ] as const) {
    const evidence = receipt();
    await denied({ ...evidence, files: [{ ...evidence.files[0], [field]: value }] });
  }
  await denied(receipt(), selection, "missing");
  await denied(receipt(), {});
  await denied(receipt(), { ...selection, sourceSha: "a".repeat(40) });
  // Reject another commit's receipt before attempting release qualification.
  const stale = await aggregate({ ...receipt(), sourceSha: "b".repeat(40) });
  assert.equal(stale.status, "failed");
  assert.equal(stale.releaseQualification, undefined);
  assert.deepEqual(stale.lanes, []);
  assert.deepEqual(
    stale.issues.map((issue: { code: string }) => issue.code),
    ["source-sha-mismatch"],
  );
  await denied({ ...receipt(), imageScope: undefined });
  await denied({ ...receipt(), imageScope: "published-images" });
  for (const role of ["controller", "runtime", "repository"] as const) {
    await denied(receipt(), { ...selection, images: { ...selection.images, [role]: undefined } });
    await denied(receipt(), {
      ...selection,
      images: { ...selection.images, [role]: "sha256:" + "9".repeat(64) },
    });
    await denied({ ...receipt(), imageDigests: { ...receipt().imageDigests, [role]: undefined } });
    for (const field of ["built", "installed", "config"] as const) {
      const missing = receipt();
      Reflect.deleteProperty(missing.imageDigests[role], field);
      await denied(missing);
      const malformed = receipt();
      malformed.imageDigests[role][field] = "latest";
      await denied(malformed);
    }
  }
  for (let index = 0; index < receipt().proof.length; index++) {
    const missing = receipt();
    missing.proof.splice(index, 1);
    await denied(missing);
  }
  const duplicate = receipt();
  duplicate.proof.push(duplicate.proof[0]!);
  await denied(duplicate);
  const failedCleanup = receipt();
  failedCleanup.files[0]!.cleanup.status = "failed";
  await denied(failedCleanup);
  const skipped = receipt();
  skipped.files[0]!.tests[0]!.status = "skipped";
  await denied(skipped);
  const raw = receipt();
  for (const field of ["proof", "imageDigests", "imageScope"]) {
    Reflect.deleteProperty(raw, field);
  }
  await denied(raw);
  // The hosted producer uses the team-review variant of the same complete journey.
  const team = receipt();
  team.proof.splice(
    3,
    1,
    "controlled-draft-and-tested-commit-observed",
    "review-feedback-advanced-same-draft",
    "later-turn-reauthorized-and-advanced-same-draft",
  );
  assert.equal((await aggregate(team)).status, "passed");
});

test("prepared Skipper writes runtime credentials only for explicit false", async (t) => {
  const namespacePath = "/namespaces/ns_11111111-1111-4111-8111-111111111111";
  const agentPath = namespacePath + "/agents/agt_22222222-2222-4222-8222-222222222222";
  for (const [name, data, expected] of [
    ["null data", null, "reject"],
    ["missing flag", {}, "reject"],
    ["non-boolean flag", { transportConfigured: "false" }, "reject"],
    ["unconfigured", { transportConfigured: false }, "write"],
    ["configured", { transportConfigured: true }, "skip"],
  ] as const) {
    await t.test(name, async () => {
      const methods: string[] = [];
      const result = configureSkipperTransport(async (method, path, body) => {
        methods.push(method);
        assert.equal(path, agentPath + "/runtime-credentials");
        if (method === "GET") {
          return assertConnectedResponse(
            { status: 200, body: { data, meta: { requestId: "status" } } },
            200,
          );
        }
        assert.equal(method, "POST");
        assert.deepEqual(body, {});
        return {};
      }, agentPath);
      if (expected === "reject") {
        await assert.rejects(result, /expected boolean transportConfigured/);
      } else {
        await result;
      }
      assert.deepEqual(methods, expected === "write" ? ["GET", "POST"] : ["GET"]);
    });
  }
});

type GatewayReply = (res: ServerResponse, req: IncomingMessage, server: Server) => void;
const responseCanary = "private-response-content";

type ReceiverResult = {
  status: number;
  category?: string;
  content?: string;
  gatewayTransportCause?: string;
  gatewayListener?: string;
  probes?: number;
  timed?: boolean;
};

function receiverCases(): [
  name: string,
  post: GatewayReply,
  expected: ReceiverResult,
  options?: { stallProbe?: boolean; clock?: string },
][] {
  function shortenGatewayDeadline() {
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => timeout(ms === 170_000 ? 1_000 : ms);
  }
  const transport = { status: 0, category: "transport" };
  const closed = { ...transport, gatewayTransportCause: "socket-closed", timed: true };
  const drop: GatewayReply = (_res, req) => req.socket.destroy();
  const stop: GatewayReply = (_res, req, server) => {
    server.close();
    req.socket.destroy();
  };
  const interruptBody: GatewayReply = (res) => {
    res.writeHead(200, { "content-length": 1000 });
    res.write(responseCanary);
    setTimeout(() => res.destroy(), 50);
  };
  const redirect: GatewayReply = (res) =>
    res.writeHead(302, { location: "/redirect-target" }).end();
  const httpTimeout: GatewayReply = (res) => res.writeHead(504).end("timed out " + responseCanary);
  const deny: GatewayReply = (res) => res.writeHead(403).end("permission denied " + responseCanary);
  const success: GatewayReply = (res) =>
    res.end(JSON.stringify({ choices: [{ message: { content: "reply" } }] }));

  // Leave headers unsent until the shortened client deadline aborts the POST.
  const waitForAbort = () => {};
  const deadline = { status: 0, category: "client-deadline", timed: true };
  const clock = `(${shortenGatewayDeadline.toString()})();`;
  return [
    ["transport", drop, { ...closed, gatewayListener: "responding", probes: 1 }],
    ["stopped", stop, { ...closed, gatewayListener: "unreachable" }],
    [
      "stalled",
      drop,
      { ...closed, gatewayListener: "unavailable", probes: 1 },
      { stallProbe: true },
    ],
    ["client-deadline", waitForAbort, deadline, { clock }],
    ["redirect", redirect, { ...transport, gatewayTransportCause: "other" }],
    ["http-timeout", httpTimeout, { status: 504, category: "timeout" }],
    ["body", interruptBody, { status: 200, category: "response-body" }],
    ["json", (res) => res.end(responseCanary), { status: 200, category: "response-json" }],
    ["http", deny, { status: 403, category: "permission" }],
    ["success", success, { status: 200, content: "reply" }],
  ];
}

test("installed Skipper receiver reports failures without exposing response content", async (t) => {
  for (const [name, post, expected, options] of receiverCases()) {
    const { probes: expectedProbes = 0, timed, ...expectedResponse } = expected;
    const { stallProbe, clock = "" } = options ?? {};
    await t.test(name, async (t) => {
      // Real sockets exercise fetch rejection, interrupted body reads and JSON parsing.
      let requests = 0;
      let probes = 0;
      let redirectTargets = 0;
      const server = createServer((req, res) => {
        if (req.url === "/readyz") {
          probes++;
          assert.equal(req.method, "GET");
          assert.equal(req.headers.authorization, undefined);
          assert.equal(req.headers["x-openclaw-session-key"], undefined);
          if (stallProbe) {
            return;
          }
          res.writeHead(302, { location: "/redirect-target" });
          res.end(responseCanary);
          return;
        }
        if (req.url === "/redirect-target") {
          redirectTargets++;
          res.end();
          return;
        }
        requests++;
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/v1/chat/completions");
        assert.equal(req.headers.authorization, "Bearer synthetic-receiver-key");
        req.resume();
        post(res, req, server);
      });
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      // Serialize the same receiver that kubectl executes, without a fake fetch implementation.
      const result = await promisify(execFile)(
        process.execPath,
        ["-e", `${clock}\n(${inGateway.toString()})("prompt", "session", undefined, true)`],
        {
          timeout: 10_000,
          env: {
            PATH: process.env.PATH,
            OPENCLAW_GATEWAY_PASSWORD: "synthetic-receiver-key",
            OPENCLAW_GATEWAY_PORT: String(address.port),
          },
        },
      );
      assert.equal(requests, 1);
      assert.equal(probes, expectedProbes);
      assert.equal(redirectTargets, 0);
      assert.equal(result.stderr, "");
      const { gatewayFetchElapsedMs, ...response } = JSON.parse(result.stdout);
      if (timed) {
        assert.ok(Number.isInteger(gatewayFetchElapsedMs));
        assert.ok(gatewayFetchElapsedMs >= 0 && gatewayFetchElapsedMs <= 240_000);
      } else {
        assert.equal(gatewayFetchElapsedMs, undefined);
      }
      assert.deepEqual(response, expectedResponse);
      assert.ok(!result.stdout.includes(responseCanary));
    });
  }
});

test("private Git installer retains its process exit through wrapper cleanup", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "skipper-install-exit-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkout = join(directory, "checkout");
  const bin = join(checkout, "bin");
  const work = join(directory, "work");
  const model = join(directory, "model");
  const exec = promisify(execFile);

  // Give the owner a clean source identity and an isolated CLI without touching the developer's bin/occ.
  await mkdir(join(checkout, "scripts"), { recursive: true });
  await cp("scripts/ci", join(checkout, "scripts/ci"), { recursive: true });
  for (const path of [
    "scripts/lib",
    "scripts/first-agent-model.ts",
    "apps",
    "packages",
    "tests",
    "go.mod",
    "compose.yaml",
    "package.json",
  ]) {
    await symlink(resolve(path), join(checkout, path));
  }
  await mkdir(bin);
  await mkdir(work);
  await mkdir(model);
  await exec("go", ["build", "-trimpath", "-o", join(directory, "occ"), "./cmd/occ"]);
  // Child output can resemble a stack frame or describe a healthy sandbox check.
  const locationMarker = "skipper-prepared-git-installed.mjs:7314:8652";
  await writeFile(
    join(bin, "occ"),
    `#!/bin/bash
echo "bwrap check passed"
echo "${locationMarker}" >&2
exec "$TEST_OCC" "$@" 2> >(tee "$TEST_INSTALL_STDERR" >&2)
`,
    { mode: 0o700 },
  );
  // Isolate the owner's Docker inventory and cleanup. Any installer call to Docker fails the oracle.
  const registry = "0".repeat(64);
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
case "$*" in
  'ps -a --format {{.Names}}'|'network ls --format {{.Name}}'|'rm --force --volumes ${registry}') ;;
  *) echo unexpected >> "$TEST_DOCKER_CALLS"; exit 97 ;;
esac
echo "$1" >> "$TEST_DOCKER_CALLS"
`,
    { mode: 0o700 },
  );
  const git = (...args: string[]) => exec("git", args, { cwd: checkout });
  await git("init", "--quiet");
  await git("add", ".");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "Install fixture",
  );
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const stepOutput = join(directory, "step-output");
  const calls = join(directory, "docker-calls");
  const env = {
    PATH: bin + ":" + process.env.PATH,
    GITHUB_ACTIONS: "true",
    GITHUB_SHA: head,
    GITHUB_RUN_ID: "15",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_OUTPUT: stepOutput,
    OCC_FIRST_AGENT_SMOKE_DIRECTORY: work,
    OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY: model,
    OCC_TEST_SKIPPER_PRIVATE_GIT_WITNESS: "unused",
    OCC_DEVELOPMENT_REPOSITORY_IMAGE: "unused",
    OCC_SKIPPER_IMAGE_REGISTRY_CONTAINER: registry,
    TEST_OCC: join(directory, "occ"),
    TEST_INSTALL_STDERR: join(directory, "installer-stderr"),
    TEST_DOCKER_CALLS: calls,
    // CheckDevelopmentProfile rejects this retired selector before dispatch to Kubernetes.
    OCC_DEVELOPMENT_OPENSHELL_HOST_GATEWAY_IP: "retired",
    DOCKER_HOST: "unix://" + join(directory, "absent.sock"),
  };
  const owner = spawnSync(process.execPath, ["scripts/ci/skipper-prepared-git-installed.mjs"], {
    cwd: checkout,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(owner.error, undefined);
  assert.equal(owner.status, 1);
  assert.ok(
    (await readFile(env.TEST_INSTALL_STDERR, "utf8")).includes(
      "OCC_DEVELOPMENT_OPENSHELL_HOST_GATEWAY_IP is retired",
    ),
  );
  const diagnostic = owner.stderr + owner.stdout;
  assert.ok(owner.stderr.includes("occ dev up exited 1"));
  assert.ok(!diagnostic.includes(locationMarker));
  assert.ok(!/bwrap|OPENSHELL_HOST_GATEWAY_IP/.test(diagnostic));
  assert.deepEqual((await readFile(calls, "utf8")).trim().split("\n"), ["ps", "network", "rm"]);
  await assert.rejects(stat(model), { code: "ENOENT" });
  const clusters = await readdir(work);
  assert.equal(clusters.length, 1);
  const [cluster] = clusters;
  assert.ok(cluster);
  assert.deepEqual(await readdir(join(work, cluster)), []);
  const outputs = Object.fromEntries(
    (await readFile(stepOutput, "utf8"))
      .trim()
      .split("\n")
      .map((row) => row.split("=")),
  );
  const receipt = join(directory, "failure.json");
  await exec(process.execPath, ["scripts/ci/skipper-failure-receipt.ts", receipt], {
    cwd: checkout,
    env: {
      ...env,
      SKIPPER_STAGE: outputs.skipper_stage,
      SKIPPER_INSTALLED_CLEANUP: outputs.skipper_installed_cleanup,
      SKIPPER_PROOF_OUTCOME: "failure",
    },
  });
  assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), {
    version: 1,
    runId: "15",
    attempt: "1",
    sourceSha: head,
    outcome: "failed",
    lastStage: "install",
    installer: { component: "occ-dev-up", exitCode: 1 },
    installedCleanup: "unknown",
  });
});

test("installed Skipper failure retention preserves known checkpoints and withholds unknown data", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "skipper-failure-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const files = retentionFiles(directory);
  await checkProcessCheckpoints(files);

  const saved = process.env;
  t.after(() => {
    process.env = saved;
  });
  process.env = { ...saved, GITHUB_ACTIONS: "true", GITHUB_OUTPUT: files.stageOutput };

  const marker =
    "[occ-dev-startup] primary_stage=routing cleanup_failed=true parent_context_done=false\n";
  const installer = { component: "occ-dev-up", exitCode: 1 };
  for (const [stdout, expected] of [
    ["private-canary\n" + marker, { ...installer, observedStartupStage: "routing" }],
    [marker + marker, installer],
  ] as const) {
    await writeFile(files.stageOutput, "");
    const result = { code: 1, signal: null, stdout };
    assert.equal(await recordSkipperInstallerExit(result), "occ dev up exited 1");
    checkPublicText(await readFile(files.stageOutput, "utf8"));
    const receipt = await files.failureReceipt(undefined, undefined, await files.transport());
    assert.deepEqual(receipt.installer, expected);
    assert.equal(receipt.installedCleanup, "unknown");
  }
  const invalid = await files.failureReceipt("install/occ-dev-up/1", "passed", {
    SKIPPER_STARTUP_STAGE: "routing\nprivate-canary",
  });
  assert.deepEqual(invalid.installer, installer);
  await writeFile(files.stageOutput, "");

  await checkChatObservations(t, files);
  const runSelectedFailure = await selectedFailureRunner(files);
  await checkExecFailures(t, files, runSelectedFailure);
  await checkJourneyFailures(t, files, runSelectedFailure);
  await checkMissingResults(files);
  await checkInvalidWorkflowFields(files);
});

const refused = "gateway-chat-refused";
const released = "repository-binding-withdrawn-discovery-released";
const journeyRow = (phase: string, chatPhase?: string) =>
  JSON.stringify({ phase, chatPhase, private: "private-canary" }) + "\n";

const selectedFailure = {
  version: 1,
  runId: "42942462012",
  attempt: "1",
  sourceSha,
  outcome: "failed",
  lastStage: "selected-test",
};

function checkPublicText(text: string) {
  const privateText =
    /private-canary|synthetic-canary|skipper-earlier|thread\/start|skipper-gateway-entry:|chat\/completions/;
  assert.ok(!privateText.test(text), "Private fixture text reached public output");
}

const checkpoint = [
  'import { recordSkipperCheckpoint } from "./scripts/ci/skipper-failure-receipt.ts";',
  'await recordSkipperCheckpoint("skipper_stage", "selected-test");',
].join("\n");

function retentionFiles(directory: string) {
  const stageOutput = join(directory, "step-output");
  const scope = {
    PATH: process.env.PATH,
    GITHUB_ACTIONS: "true",
    GITHUB_RUN_ID: "42942462012",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SHA: sourceSha,
    GITHUB_OUTPUT: stageOutput,
  };
  const child = (body: string, timeout = 10_000, output = stageOutput) =>
    spawnSync(process.execPath, ["--input-type=module", "--eval", checkpoint + "\n" + body], {
      encoding: "utf8",
      env: { ...scope, GITHUB_OUTPUT: output },
      timeout,
    });
  const outcome = (
    path: string,
    outcome: string,
    lastStage?: string,
    installedCleanup?: string,
    extra: NodeJS.ProcessEnv = {},
  ) =>
    spawnSync(process.execPath, ["scripts/ci/skipper-failure-receipt.ts", path], {
      encoding: "utf8",
      env: {
        ...scope,
        SKIPPER_PROOF_OUTCOME: outcome,
        SKIPPER_STAGE: lastStage,
        SKIPPER_INSTALLED_CLEANUP: installedCleanup,
        ...extra,
      },
    });
  // The CLI creates each receipt exclusively. Keep destinations independent of display names.
  let nextReceipt = 0;
  const failureReceipt = async (stage?: string, cleanup?: string, env?: NodeJS.ProcessEnv) => {
    const path = join(directory, `receipt-${++nextReceipt}.json`);
    assert.equal(outcome(path, "failure", stage, cleanup, env).status, 0);
    const text = await readFile(path, "utf8");
    checkPublicText(text);
    const receipt = record(JSON.parse(text));
    checkPublicText(JSON.stringify(receipt));
    return receipt;
  };
  const selectedReceipt = (env: NodeJS.ProcessEnv) =>
    failureReceipt("selected-test", "passed", env);
  const readOutputs = async () =>
    Object.fromEntries(
      (await readFile(stageOutput, "utf8"))
        .trim()
        .split("\n")
        .map((row) => row.split("=")),
    );
  const ledgerPath = join(directory, "compute-journey.jsonl");
  const transport = async () => skipperWorkflowEnvironment(await readOutputs());
  return {
    directory,
    stageOutput,
    ledgerPath,
    scope,
    child,
    outcome,
    failureReceipt,
    selectedReceipt,
    readOutputs,
    transport,
  };
}

type RetentionFiles = ReturnType<typeof retentionFiles>;

async function checkProcessCheckpoints(files: RetentionFiles) {
  const { directory, stageOutput, scope, child, outcome, failureReceipt, readOutputs } = files;
  const checkpointReceipt = (outputs: NodeJS.ProcessEnv) =>
    failureReceipt(outputs.skipper_stage, outputs.skipper_installed_cleanup);
  // The real owner rejects this source before creating its work directory or invoking Docker.
  const ownerWork = join(directory, "owner-work");
  const owner = spawnSync(process.execPath, ["scripts/ci/skipper-prepared-git-installed.mjs"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...scope, GITHUB_SHA: "0".repeat(40), OCC_FIRST_AGENT_SMOKE_DIRECTORY: ownerWork },
  });
  assert.equal(owner.error, undefined);
  assert.equal(owner.status, 1);
  assert.match(owner.stderr, /AssertionError/);
  const ownerOutputs = await readOutputs();
  await assert.rejects(readFile(ownerWork), { code: "ENOENT" });
  const ownerReceipt = await checkpointReceipt(ownerOutputs);
  assert.deepEqual(ownerOutputs, { skipper_stage: "preflight" });
  assert.equal(ownerReceipt.lastStage, "preflight");
  assert.equal(ownerReceipt.installedCleanup, "unknown");
  await rm(stageOutput);

  const failed = child(
    'await recordSkipperCheckpoint("skipper_installed_cleanup", "failed"); process.exitCode = 37;',
  );
  assert.equal(failed.status, 37);
  const observed = await readOutputs();
  const failure = join(directory, "failed.json");
  assert.equal(
    outcome(failure, "failure", observed.skipper_stage, observed.skipper_installed_cleanup).status,
    0,
  );
  assert.deepEqual(JSON.parse(await readFile(failure, "utf8")), {
    ...selectedFailure,
    installedCleanup: "failed",
    testOperation: "unknown",
    lastTestCheckpoint: "unknown",
  });
  assert.equal(outcome(failure, "failure", "install", "passed").status, 1);
  assert.equal(JSON.parse(await readFile(failure, "utf8")).lastStage, "selected-test");

  await rm(stageOutput);
  const interrupted = spawn(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      checkpoint + '\nprocess.stdout.write("ready\\n"); setInterval(() => {}, 1_000);',
    ],
    { env: scope },
  );
  try {
    // Interrupt only after the awaited checkpoint, independently of process startup time.
    const [ready] = await once(interrupted.stdout, "data", { signal: AbortSignal.timeout(10_000) });
    assert.equal(ready.toString(), "ready\n");
    const exited = once(interrupted, "exit", { signal: AbortSignal.timeout(10_000) });
    interrupted.kill("SIGTERM");
    assert.deepEqual(await exited, [null, "SIGTERM"]);
  } finally {
    if (interrupted.exitCode === null && interrupted.signalCode === null) {
      const exited = once(interrupted, "exit", { signal: AbortSignal.timeout(10_000) });
      interrupted.kill("SIGKILL");
      await exited;
    }
  }
  const partial = await readOutputs();
  const timed = await checkpointReceipt(partial);
  assert.equal(timed.lastStage, "selected-test");
  assert.equal(timed.installedCleanup, "unknown");

  const missing = child("process.exitCode = 31;", 10_000, join(directory, "absent", "output"));
  assert.equal(missing.status, 31);
  const published = await failureReceipt("stage\nsynthetic-canary", "synthetic-canary");
  assert.equal(published.lastStage, "unknown");
  assert.equal(published.installedCleanup, "unknown");

  // The receipt accepts only genuine status values in the install checkpoint.
  for (const status of ["SIGTERM", "0", "256", "SIGTERM\nsynthetic-canary"]) {
    const saved = await failureReceipt("install/occ-dev-up/" + status, "failed");
    assert.deepEqual(
      saved.installer,
      status === "SIGTERM" ? { component: "occ-dev-up", signal: "SIGTERM" } : undefined,
    );
    assert.equal(saved.installedCleanup, "failed");
  }

  const success = child('await recordSkipperCheckpoint("skipper_installed_cleanup", "passed");');
  assert.equal(success.status, 0);
  const withheld = join(directory, "success.json");
  assert.equal(outcome(withheld, "success", "finish-fixture", "passed").status, 0);
  await assert.rejects(readFile(withheld), { code: "ENOENT" });
}
function runnerResult(error: unknown) {
  const path = "tests/integration/skipper-prepared-git-installed.test.mjs";
  return JSON.stringify({ files: [{ path, tests: [{ status: "failed", error }] }] });
}

function failedOperation(operation: string, gatewayChatPhase?: string) {
  return runnerResult({
    message: "private-canary",
    diagnostic: { kind: "skipper-operation", operation, gatewayChatPhase },
  });
}

async function reportedError(name: string, cause: Error) {
  const { value } = await reporter([
    { type: "test:fail", data: { name, details: { error: { cause } } } },
  ]).next();
  assert.ok(typeof value === "string");
  const data = record(record(JSON.parse(value)).data);
  return record(data.error);
}

async function listenForGateway(t: TestContext, server: ReturnType<typeof createServer>) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    OPENCLAW_GATEWAY_PORT: String(address.port),
    OPENCLAW_GATEWAY_PASSWORD: "private-canary",
  };
}

async function checkChatObservations(t: TestContext, files: RetentionFiles) {
  const { directory, stageOutput, ledgerPath, failureReceipt, transport } = files;
  await t.test(
    "failed chat carries only its own receiver observations through the workflow",
    async (t) => {
      const canary = "private-canary";
      const requestMarker = "skipper-" + canary;
      let marker = requestMarker;
      const prior = "skipper-earlier";
      const commandFile = join(directory, "skipper-command.json");
      const model = createSkipperPreparedComputeEvents(commandFile);
      const events: Record<string, unknown>[] = [];
      const emit = (event: Record<string, unknown>) => events.push(event);
      const answerEvents = () => [];
      let mode = "success";
      let requests = 0;
      // The loopback adapter sends the received user message to the installed
      // synthetic model's command fixture. Its tool call is never executed here.
      const server = createServer(async (req, res) => {
        if (req.url === "/readyz") {
          return req.socket.destroy();
        }
        let body = "";
        for await (const chunk of req) {
          body += chunk;
        }
        const { messages } = JSON.parse(body);
        assert.equal(req.method, "POST");
        assert.equal(req.url, "/v1/chat/completions");
        requests++;
        if (["success", "observed", "other-request", "terminal"].includes(mode)) {
          const input = mode === "other-request" ? [{ role: "user", content: prior }] : messages;
          assert.ok(
            model({ model: "synthetic", request: JSON.stringify({ input }), emit, answerEvents }),
          );
        }
        if (mode === "terminal") {
          const answer = "SKIPPER_COMPUTE_DONE_" + marker;
          const input = [
            {
              type: "function_call_output",
              call_id: marker,
              output: "Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n" + answer,
            },
          ];
          // Supply inert tool output and check the answer the fixture actually selected.
          let selected: string | undefined;
          model({
            model: "synthetic",
            request: JSON.stringify({ input }),
            emit,
            answerEvents: (_model: string, text: string) => {
              selected = text;
              return [];
            },
          });
          assert.equal(selected, answer);
        }
        if (mode === "prewarm-only") {
          emit({ event: "prewarm", transport: "websocket" });
        }
        if (mode === "success") {
          res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
        } else {
          req.socket.destroy(); // The same transport failure occurs in every receiver case.
        }
      });
      const env = await listenForGateway(t, server);
      emit({ event: "listening" });
      const exec = promisify(execFile);
      const options = {
        gatewayChatPhase: "native-git",
        sessionKey: "session-" + canary,
        enter: async (_node: string, ...args: string[]) =>
          (await exec(process.execPath, args, { env })).stdout,
        modelEvents: async () => {
          if (mode === "missing" || (mode === "missing-end" && completedBeforeFailure < requests)) {
            throw new Error(canary);
          }
          if (mode === "truncated" && completedBeforeFailure < requests) {
            return events.slice(1);
          }
          return events.slice();
        },
        runtimeLogs: async () => ["thread/start " + canary],
        checkpoint: async (phase: string, data: Record<string, unknown>) =>
          appendFile(ledgerPath, JSON.stringify({ phase, ...data }) + "\n"),
      };
      const prepare = (id: string) =>
        writeFile(
          commandFile,
          JSON.stringify({ cmd: "true", id, expiresAt: Date.now() + 170_000 }),
        );
      let completedBeforeFailure = 0;
      await prepare(prior);
      assert.equal(await sendSkipperChat({ ...options, marker: prior }), "ok");
      assert.deepEqual(events.at(-1), { event: "skipper-native-request", id: prior });

      const unavailable = { modelRequestObservation: "unavailable" };
      const none = { modelRequestObservation: "none-in-window" };
      for (const { name, setup, expected } of [
        { name: "none", setup: "none", expected: none },
        { name: "prewarm-only", setup: "prewarm-only", expected: none },
        { name: "other-request", setup: "other-request", expected: unavailable },
        { name: "missing", setup: "missing", expected: unavailable },
        { name: "missing-end", setup: "missing-end", expected: unavailable },
        { name: "truncated", setup: "truncated", expected: unavailable },
        { name: "observed", setup: "observed", expected: { modelRequestObservation: "observed" } },
        { name: "stale-marker", setup: "stale-marker", expected: unavailable },
        {
          name: "terminal",
          setup: "terminal",
          expected: {
            modelRequestObservation: "observed",
            modelFixtureSelectedTerminalSuccess: true,
          },
        },
      ]) {
        await t.test(name, async () => {
          mode = setup;
          marker = mode === "terminal" ? requestMarker + "-terminal" : requestMarker;
          await prepare(mode === "other-request" ? prior : marker);
          completedBeforeFailure = requests;
          await writeFile(stageOutput, "");
          // A stale refusal can match the phase, category, and status. Only the
          // selected Error can supply the new fields, even if a later row disagrees.
          const stale = {
            phase: refused,
            httpStatus: 0,
            category: "transport",
            runtimeSignal: "model-transport",
            modelRequestObservation: "observed",
          };
          await writeFile(ledgerPath, JSON.stringify(stale) + "\n");
          let failure: Error | undefined;
          await assert.rejects(sendSkipperChat({ ...options, marker }), (error: Error) => {
            failure = error;
            return error.message === "Gateway chat failed";
          });
          assert.equal(requests, completedBeforeFailure + 1);
          assert.ok(failure);
          const resultText = runnerResult(await reportedError(name, failure));
          assert.doesNotMatch(resultText, /private-canary/);
          await appendFile(ledgerPath, JSON.stringify(stale) + "\n");
          await recordSkipperCheckpoint("skipper_stage", "selected-test");
          await recordSkipperTestFailure(resultText, ledgerPath, false);
          await recordSkipperCheckpoint("skipper_installed_cleanup", "passed");
          const { gatewayFetchElapsedMs, ...receipt } = await failureReceipt(
            undefined,
            undefined,
            await transport(),
          );
          assert.ok(typeof gatewayFetchElapsedMs === "number");
          assert.ok(Number.isInteger(gatewayFetchElapsedMs));
          assert.ok(gatewayFetchElapsedMs >= 0 && gatewayFetchElapsedMs <= 240_000);
          assert.deepEqual(receipt, {
            ...selectedFailure,
            testOperation: "gateway-chat",
            gatewayChatPhase: "native-git",
            httpStatus: 0,
            gatewayCategory: "transport",
            gatewayTransportCause: "socket-closed",
            gatewayListener: "unavailable",
            runtimeSignal: "thread-start",
            ...expected,
            lastTestCheckpoint: refused,
            installedCleanup: "passed",
          });
          checkPublicText(await readFile(stageOutput, "utf8"));
        });
      }
    },
  );
}
type RunSelectedFailure = (resultText: string) => string;
async function selectedFailureRunner({
  directory,
  child,
}: RetentionFiles): Promise<RunSelectedFailure> {
  // Execute the owner's actual selected-result block, without installing a cluster or simulating cleanup.
  const ownerSource = await readFile("scripts/ci/skipper-prepared-git-installed.mjs", "utf8");
  const selectedBlock = ownerSource.slice(
    ownerSource.indexOf("  const ledgerPath ="),
    ownerSource.indexOf("  const summary = await read(privateResult);"),
  );
  assert.ok(selectedBlock.includes('assert.fail("selected test runner failed")'));
  return (resultText: string) => {
    const selected = child(`
          import assert from "node:assert/strict";
          import { join, resolve } from "node:path";
          import { readSkipperJourney, recordSkipperTestFailure } from "./scripts/ci/skipper-failure-receipt.ts";
          import { skipperColdRecoveryProof } from "./tests/helpers/skipper-cold-recovery.ts";
          const directory = ${JSON.stringify(directory)};
          const env = {};
          const coldRecovery = false;
          const proof = [];
          const progress = () => {};
          const testFailed = true;
          const resultText = ${JSON.stringify(resultText)};
          ${selectedBlock}
        `);
    assert.equal(selected.status, 1);
    assert.match(selected.stderr, /AssertionError.*selected test runner failed/);
    return selected.stderr;
  };
}
function gatewayExecCases(priorStderr: string) {
  const echoAndFail = (text: string) => [
    `process.exitCode = 1;process.stderr.write(${JSON.stringify(text)});`,
  ];
  return [
    {
      name: "entered",
      // Run the generated receiver and keep its reply, but make the child exit 1.
      command: (program: string, args: string[]) => [
        'process.stderr.write("private-canary\\n"); process.exitCode = 1;\n' + program,
        ...args,
      ],
      expectReply: true,
      expected: { exitCode: 1, helperEntered: true },
    },
    {
      name: "before-entry",
      // Echoing the invocation argument cannot supply the helper's frame.
      command: (_program: string, args: string[]) => echoAndFail("\n" + args.at(-1) + "\n"),
      expected: { exitCode: 1 },
    },
    {
      name: "foreign-entry",
      checkSetup: () =>
        assert.ok(
          /^\nskipper-gateway-entry:[\da-f-]{36}\n$/.test(priorStderr),
          "Expected a single gateway entry frame from the warm-up",
        ),
      command: () => echoAndFail(priorStderr),
      expected: { exitCode: 1 },
    },
    {
      name: "exit",
      command: () => ['process.stderr.write("private-canary"); process.exit(23)'],
      expectPrivateText: true,
      expected: { exitCode: 23 },
    },
    {
      name: "signal",
      command: () => ['process.kill(process.pid, "SIGTERM")'],
      expected: { signal: "SIGTERM" },
    },
    {
      name: "code",
      command: () => ['process.stdout.write("private-canary")'],
      maxBuffer: 1,
      expected: { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
    },
  ];
}

async function checkExecFailures(
  t: TestContext,
  files: RetentionFiles,
  runSelectedFailure: RunSelectedFailure,
) {
  const { directory, stageOutput, ledgerPath, outcome, selectedReceipt, readOutputs, transport } =
    files;
  const native = journeyRow(released);
  await t.test("gateway exec diagnostics survive the selected failure receipt", async (t) => {
    const exec = promisify(execFile);
    let requests = 0;
    const gateway = createServer((req, res) => {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      req.resume();
      requests++;
      res.end(JSON.stringify({ choices: [{ message: { content: "reply" } }] }));
    });
    const env = await listenForGateway(t, gateway);
    const options = {
      gatewayChatPhase: "native-git",
      marker: "private-canary",
      sessionKey: "private-canary",
      modelEvents: async () => [],
      runtimeLogs: async () => [],
      checkpoint: async () => {},
    };
    // Keep the successful call's stderr only to replay it as foreign evidence.
    let priorStderr = "";
    assert.equal(
      await sendSkipperChat({
        ...options,
        enter: async (_node: string, ...args: string[]) => {
          const result = await exec(process.execPath, args, { env, timeout: 10_000 });
          priorStderr = result.stderr;
          assert.deepEqual(JSON.parse(result.stdout), { status: 200, content: "reply" });
          return result.stdout;
        },
      }),
      "reply",
    );
    assert.equal(requests, 1);
    for (const scenario of gatewayExecCases(priorStderr)) {
      const { name, expected, expectReply = false } = scenario;
      await t.test(name, async (t) => {
        scenario.checkSetup?.();
        const before = requests;
        let original: unknown;
        let failure: Error | undefined;
        await assert.rejects(
          sendSkipperChat({
            ...options,
            enter: async (_node: string, flag: string, program: string, ...args: string[]) => {
              // The local execFile replaces kubectl.
              const localArgs = [flag, ...scenario.command(program, args)];
              try {
                return (
                  await exec(process.execPath, localArgs, {
                    env,
                    timeout: 10_000,
                    maxBuffer: scenario.maxBuffer ?? 1024,
                  })
                ).stdout;
              } catch (error) {
                original = error;
                throw error;
              }
            },
          }),
          (error: Error) => {
            failure = error;
            return error === original;
          },
        );
        assert.equal(requests, before + Number(expectReply));
        assert.ok(failure);
        if (expectReply) {
          assert.ok("stdout" in failure && typeof failure.stdout === "string");
          assert.deepEqual(JSON.parse(failure.stdout), { status: 200, content: "reply" });
        }
        const reported = await reportedError(name, failure);
        assert.deepEqual(reported.diagnostic, {
          kind: "skipper-operation",
          operation: "gateway-exec",
          ...expected,
        });
        t.diagnostic("Reporter already captured " + JSON.stringify(reported.diagnostic));
        const resultText = runnerResult(reported);
        if (scenario.expectPrivateText) {
          // Prove the private runner result has text the public receipt must omit.
          assert.match(resultText, /private-canary/);
        }
        await writeFile(stageOutput, "");
        await writeFile(ledgerPath, native);
        runSelectedFailure(resultText);
        const published = await selectedReceipt(await transport());
        assert.deepEqual(
          published.gatewayExec,
          expected,
          "sanitized failure artifact must retain the already-captured exec diagnostic",
        );
        assert.equal(published.lastTestCheckpoint, released);
        assert.equal(published.gatewayChatPhase, undefined);
        checkPublicText(await readFile(stageOutput, "utf8"));
      });
    }

    // Invalid recorder input must emit no exec fields, even on a known foreign operation.
    const malformed = {
      exitCode: "23",
      signal: "SIGTERM\nprivate-canary",
      code: "private-canary",
      helperEntered: "true",
    };
    const foreign = { exitCode: 23, signal: "SIGTERM", code: "ENOENT", helperEntered: true };
    for (const operation of ["gateway-exec", "gateway-chat", "native-observation"]) {
      await writeFile(stageOutput, "");
      const fields = operation === "gateway-exec" ? malformed : foreign;
      const diagnostic = { kind: "skipper-operation", operation, ...fields };
      await recordSkipperTestFailure(runnerResult({ diagnostic }), ledgerPath, false);
      assert.deepEqual(await readOutputs(), {
        skipper_test_operation: operation,
        skipper_last_test_checkpoint: released,
      });
    }

    // The writer must independently reject noncanonical numbers and foreign attribution.
    const cases = [
      ...[undefined, "", "023", "2.3e1", " 23", "23\n", "-0", "-1", "256", "1.5", "NaN"].map(
        (exitCode) => ({
          exitCode,
          signal: "private-canary",
          code: "private-canary",
          expected: undefined,
        }),
      ),
      { exitCode: "0", signal: undefined, code: undefined, expected: { exitCode: 0 } },
      {
        exitCode: "255",
        signal: "SIGKILL",
        code: "ENOENT",
        expected: { exitCode: 255, signal: "SIGKILL", code: "ENOENT" },
      },
      { exitCode: undefined, signal: undefined, code: "EACCES", expected: { code: "EACCES" } },
    ];
    for (const entry of cases) {
      const published = await selectedReceipt({
        SKIPPER_TEST_OPERATION: "gateway-exec",
        SKIPPER_GATEWAY_EXEC_EXIT_CODE: entry.exitCode,
        SKIPPER_GATEWAY_EXEC_SIGNAL: entry.signal,
        SKIPPER_GATEWAY_EXEC_CODE: entry.code,
        SKIPPER_GATEWAY_EXEC_HELPER_ENTERED: "true\nprivate-canary",
      });
      assert.deepEqual(published.gatewayExec, entry.expected);
    }
    for (const [index, [stage, operation, proofOutcome]] of (
      [
        ["install", "gateway-exec", "failure"],
        ["verify-proof", "gateway-exec", "failure"],
        ["selected-test", "gateway-chat", "failure"],
        ["selected-test", "native-observation", "failure"],
        ["selected-test", "gateway-exec\nprivate-canary", "failure"],
        ["selected-test", "gateway-exec", "success"],
      ] as const
    ).entries()) {
      const destination = join(directory, `exec-foreign-${index}.json`);
      assert.equal(
        outcome(destination, proofOutcome, stage, "passed", {
          SKIPPER_TEST_OPERATION: operation,
          SKIPPER_GATEWAY_EXEC_EXIT_CODE: "23",
          SKIPPER_GATEWAY_EXEC_SIGNAL: "SIGTERM",
          SKIPPER_GATEWAY_EXEC_CODE: "ENOENT",
          SKIPPER_GATEWAY_EXEC_HELPER_ENTERED: "true",
        }).status,
        0,
      );
      if (proofOutcome === "success") {
        await assert.rejects(readFile(destination), { code: "ENOENT" });
      } else {
        assert.equal(JSON.parse(await readFile(destination, "utf8")).gatewayExec, undefined);
      }
    }
  });
}
type GatewayFields = {
  httpStatus?: number;
  gatewayCategory?: string;
  gatewayTransportCause?: string;
};
type DiagnosticInput = Partial<Record<keyof GatewayFields | "gatewayFetchElapsedMs", unknown>>;

type RetentionCase = {
  name: string;
  ledger?: string;
  readDirectory?: boolean;
  teamReview?: boolean;
  operation?: "native-observation" | "gateway-chat" | "gateway-exec";
  phase?: string;
  diagnostic?: { input: DiagnosticInput; expected: GatewayFields };
  expectedLast: string;
  expectedPhase?: string;
  strictError?: typeof SyntaxError | typeof TypeError;
  // Omit to stop after the recorder. Otherwise overlay these values on the real workflow output.
  writerOverrides?: NodeJS.ProcessEnv;
  partial?: { ledger: string; stderr?: RegExp };
};

function retentionCases(): RetentionCase[] {
  const gateway = journeyRow(refused);
  const native = journeyRow(released);
  const earlierRefusal = journeyRow(refused, "before-private-git");
  const team = journeyRow("review-feedback-advanced-same-draft");
  const retired = journeyRow("owned-agent-retired-cluster-cleanup-still-required");
  const truncated = (
    phase: string,
    { httpStatus = 403, category = "private-canary", tail = "" } = {},
  ) =>
    JSON.stringify({
      phase,
      httpStatus,
      category,
      runtimeSignal: "no-known-signal",
      modelTurns: null,
      modelAnswers: null,
      expectedNonceAnswered: null,
      tlsErrors: null,
    }) +
    "\n" +
    tail +
    "{\n";
  const chat = {
    operation: "gateway-chat",
    teamReview: true,
    ledger: gateway,
    expectedLast: refused,
    writerOverrides: {},
  } as const;
  const afterRefusal = { ...chat, ledger: earlierRefusal + native, expectedLast: released };
  const nativeChat = { ...afterRefusal, phase: "native-git", expectedPhase: "native-git" };
  const permission = { httpStatus: 403, gatewayCategory: "permission" };
  const timing = {
    gatewayCategory: "transport",
    gatewayTransportCause: "socket-closed",
    gatewayFetchElapsedMs: 12,
  };
  const socketFailure = { httpStatus: 0, ...timing };
  const invalidPhase = "native-git\nprivate-canary";
  const exec = {
    ...chat,
    operation: "gateway-exec",
    phase: "native-git",
    writerOverrides: { SKIPPER_GATEWAY_CHAT_PHASE: "native-git" },
  } as const;
  const diagnostic = (
    name: string,
    input: DiagnosticInput,
    expected: GatewayFields,
  ): RetentionCase => ({ ...nativeChat, name, diagnostic: { input, expected } });
  const rejectedLedger = (
    name: string,
    ledger: string,
    expectedLast: string,
    strictError: typeof SyntaxError | typeof TypeError,
  ): RetentionCase => ({ name, ledger, expectedLast, strictError });
  const transport = { httpStatus: 0, gatewayCategory: "transport" };
  const deadline = { httpStatus: 0, gatewayCategory: "client-deadline" };
  const response = { httpStatus: 200, gatewayCategory: "response-json" };
  return [
    {
      ...chat,
      name: "gateway",
      teamReview: false,
      ledger: gateway + retired,
      partial: { ledger: truncated(refused) },
    },
    {
      name: "native",
      ledger: native + retired,
      expectedLast: released,
      writerOverrides: {},
      partial: { ledger: truncated(released) },
    },
    {
      ...chat,
      name: "before-private-git",
      phase: "before-private-git",
      expectedPhase: "before-private-git",
    },
    {
      ...nativeChat,
      name: "native-git",
      ledger: earlierRefusal + journeyRow(refused, "native-git") + native,
      diagnostic: { input: permission, expected: permission },
      partial: { ledger: truncated(released) },
    },
    {
      ...chat,
      name: "after-withdrawal",
      phase: "after-withdrawal",
      expectedPhase: "after-withdrawal",
    },
    diagnostic("response-json", { ...response, gatewayFetchElapsedMs: 12 }, response),
    diagnostic("transport", transport, transport),
    {
      ...diagnostic("client-deadline", deadline, deadline),
      partial: {
        ledger: truncated(refused, { httpStatus: 0, category: "client-deadline", tail: native }),
        stderr: /Gateway HTTP 0, client-deadline, unknown/,
      },
    },
    diagnostic("status only", { httpStatus: 503 }, { httpStatus: 503 }),
    diagnostic("category only", { gatewayCategory: "timeout" }, { gatewayCategory: "timeout" }),
    diagnostic(
      "invalid status",
      { ...permission, httpStatus: "403" },
      { gatewayCategory: "permission" },
    ),
    diagnostic(
      "invalid category",
      { httpStatus: 403, gatewayCategory: "private-canary" },
      { httpStatus: 403 },
    ),
    diagnostic(
      "invalid diagnostics",
      { httpStatus: 99, gatewayCategory: { private: "private-canary" } },
      {},
    ),
    {
      ...diagnostic(
        "unclassified transport timing",
        { ...socketFailure, gatewayTransportCause: "other" },
        { ...transport, gatewayTransportCause: "other" },
      ),
      writerOverrides: {
        SKIPPER_GATEWAY_FETCH_ELAPSED_MS: "12",
        SKIPPER_GATEWAY_TRANSPORT_CAUSE: "other",
      },
    },
    diagnostic("elapsed with missing status", timing, { gatewayCategory: "transport" }),
    ...[undefined, "12", NaN, Infinity, 12.5, -1, 240_001].map((gatewayFetchElapsedMs, index) =>
      diagnostic(
        "invalid elapsed " + index,
        { ...socketFailure, gatewayFetchElapsedMs },
        { ...transport, gatewayTransportCause: "socket-closed" },
      ),
    ),

    { ...afterRefusal, name: "legacy error after earlier refusal" },
    {
      ...chat,
      name: "invalid phase",
      phase: invalidPhase,
      diagnostic: { input: socketFailure, expected: transport },
      // Exercise the receipt writer's independent boundary even when the recorder rejected a field.
      writerOverrides: {
        SKIPPER_GATEWAY_CHAT_PHASE: invalidPhase,
        SKIPPER_GATEWAY_FETCH_ELAPSED_MS: "12",
        SKIPPER_GATEWAY_TRANSPORT_CAUSE: "socket-closed",
      },
    },
    {
      ...exec,
      name: "phase on another operation",
      diagnostic: { input: permission, expected: {} },
    },
    {
      ...exec,
      name: "elapsed on another operation",
      diagnostic: { input: socketFailure, expected: {} },
    },
    rejectedLedger("truncated", gateway + '  \n{"phase":\n' + native, refused, SyntaxError),
    rejectedLedger("array", gateway + "[]\n" + native, refused, TypeError),
    rejectedLedger("first malformed", "{\n" + gateway, "unknown", SyntaxError),
    {
      name: "opposite mode",
      ledger: team + journeyRow("private-canary") + retired,
      expectedLast: "unknown",
    },
    {
      name: "team",
      ledger: team + journeyRow("native-commit-confirmed-by-independent-fetch") + retired,
      teamReview: true,
      expectedLast: "review-feedback-advanced-same-draft",
    },
    { name: "missing", expectedLast: "unknown" },
    { name: "unreadable", readDirectory: true, expectedLast: "unknown" },
  ];
}

async function checkJourneyFailures(
  t: TestContext,
  files: RetentionFiles,
  runSelectedFailure: RunSelectedFailure,
) {
  const { directory, stageOutput, ledgerPath, readOutputs, transport, selectedReceipt } = files;
  for (const scenario of retentionCases()) {
    await t.test(scenario.name, async () => {
      const { name, ledger, operation = "native-observation", phase, diagnostic } = scenario;
      const { expectedLast, expectedPhase, partial } = scenario;
      const expected = diagnostic?.expected ?? {};
      await rm(ledgerPath, { force: true });
      if (ledger !== undefined) {
        await writeFile(ledgerPath, ledger);
      }
      await writeFile(stageOutput, "");
      const path = scenario.readDirectory ? directory : ledgerPath;
      // Exercise typed diagnostics through the reporter, real workflow bindings and CLI.
      let resultText: string;
      if (diagnostic) {
        const cause = Object.assign(new Error("private-canary"), {
          openclawCiDiagnostic: {
            kind: "skipper-operation",
            operation,
            gatewayChatPhase: phase,
            ...diagnostic.input,
          },
        });
        resultText = runnerResult(await reportedError(name, cause));
      } else {
        resultText = failedOperation(operation, phase);
      }
      const result = await recordSkipperTestFailure(resultText, path, scenario.teamReview ?? false);
      assert.equal(result.last, expectedLast);
      if (scenario.strictError) {
        await assert.rejects(readSkipperJourney(path, false), scenario.strictError);
      }
      const outputs = await readOutputs();
      const expectedOutputs: NodeJS.ProcessEnv = {
        skipper_test_operation: operation,
        skipper_last_test_checkpoint: expectedLast,
      };
      if (expectedPhase) {
        expectedOutputs.skipper_gateway_chat_phase = expectedPhase;
      }
      if (expected.httpStatus !== undefined) {
        expectedOutputs.skipper_http_status = String(expected.httpStatus);
      }
      if (expected.gatewayCategory !== undefined) {
        expectedOutputs.skipper_gateway_category = expected.gatewayCategory;
      }
      if (expected.gatewayTransportCause !== undefined) {
        expectedOutputs.skipper_gateway_transport_cause = expected.gatewayTransportCause;
      }
      assert.deepEqual(outputs, expectedOutputs);
      if (scenario.writerOverrides) {
        const published = await selectedReceipt({
          ...(await transport()),
          ...scenario.writerOverrides,
        });
        assert.deepEqual(published, {
          ...selectedFailure,
          installedCleanup: "passed",
          testOperation: operation,
          lastTestCheckpoint: expectedLast,
          ...(expectedPhase ? { gatewayChatPhase: expectedPhase } : {}),
          ...expected,
        });
      }
      if (partial) {
        // A truncated ledger must preserve both valid diagnostics and the primary failure.
        await writeFile(ledgerPath, partial.ledger);
        await writeFile(stageOutput, "");
        const stderr = runSelectedFailure(resultText);
        if (partial.stderr) {
          assert.match(stderr, partial.stderr);
        }
        checkPublicText(stderr);
        assert.deepEqual(await readOutputs(), {
          ...expectedOutputs,
          skipper_stage: "selected-test",
        });
      }
    });
  }
}
async function checkMissingResults({
  ledgerPath,
  stageOutput,
  readOutputs,
  selectedReceipt,
}: RetentionFiles) {
  // Stale valid ledger diagnostics cannot establish attribution for a missing selected result.
  await writeFile(
    ledgerPath,
    journeyRow("native-command-started") +
      JSON.stringify({
        phase: refused,
        httpStatus: 403,
        category: "permission",
        label: "synthetic-canary",
      }) +
      "\n",
  );
  for (const resultText of [
    "",
    "{}",
    "{malformed",
    failedOperation("gateway-chat\nprivate-canary"),
  ]) {
    await writeFile(stageOutput, "");
    await recordSkipperTestFailure(resultText, ledgerPath, false);
    const outputs = await readOutputs();
    assert.deepEqual(outputs, {
      skipper_test_operation: "unknown",
      skipper_last_test_checkpoint: "gateway-chat-refused",
    });
    const published = await selectedReceipt({
      SKIPPER_TEST_OPERATION: outputs.skipper_test_operation,
      SKIPPER_LAST_TEST_CHECKPOINT: outputs.skipper_last_test_checkpoint,
    });
    assert.equal(published.testOperation, "unknown");
    assert.equal(published.httpStatus, undefined);
    assert.equal(published.gatewayCategory, undefined);
    assert.equal(published.lastTestCheckpoint, refused);
    assert.doesNotMatch(JSON.stringify(published), /label/);
  }
}
async function checkInvalidWorkflowFields({ failureReceipt, selectedReceipt }: RetentionFiles) {
  for (const stage of ["selected-test", "install", "verify-proof"]) {
    const published = await failureReceipt(stage, undefined, {
      SKIPPER_TEST_OPERATION:
        stage !== "selected-test" ? "gateway-chat" : "gateway-chat\nprivate-canary",
      SKIPPER_LAST_TEST_CHECKPOINT: "gateway-chat-refused\nprivate-canary",
      SKIPPER_RUNTIME_SIGNAL: "thread-start",
      SKIPPER_MODEL_REQUEST_OBSERVATION: "observed",
      SKIPPER_GATEWAY_CHAT_PHASE: "native-git",
      SKIPPER_HTTP_STATUS: "0",
      SKIPPER_GATEWAY_CATEGORY: "transport",
      SKIPPER_GATEWAY_FETCH_ELAPSED_MS: "12",
    });
    assert.equal(published.gatewayFetchElapsedMs, undefined);
    assert.equal(published.testOperation, stage === "selected-test" ? "unknown" : undefined);
    assert.equal(published.lastTestCheckpoint, stage === "selected-test" ? "unknown" : undefined);
    assert.equal(published.runtimeSignal, undefined);
    assert.equal(published.modelRequestObservation, undefined);
    assert.equal(published.gatewayChatPhase, undefined);
    assert.equal(published.httpStatus, undefined);
    assert.equal(published.gatewayCategory, undefined);
  }
  const chatTransport = {
    SKIPPER_TEST_OPERATION: "gateway-chat",
    SKIPPER_GATEWAY_CHAT_PHASE: "native-git",
    SKIPPER_HTTP_STATUS: "0",
    SKIPPER_GATEWAY_CATEGORY: "transport",
  };
  const filtered = await failureReceipt("selected-test", "failed", {
    ...chatTransport,
    SKIPPER_RUNTIME_SIGNAL: "thread-start\nprivate-canary",
    SKIPPER_MODEL_REQUEST_OBSERVATION: "32",
    SKIPPER_GATEWAY_TRANSPORT_CAUSE: "unknown-private-canary",
  });
  assert.equal(filtered.runtimeSignal, undefined);
  assert.equal(filtered.modelRequestObservation, undefined);
  assert.equal(filtered.gatewayCategory, "transport");
  assert.equal(filtered.gatewayTransportCause, undefined);
  assert.equal(filtered.installedCleanup, "failed");

  // Exercise one changed input at a time against an otherwise eligible workflow receipt.
  for (const [key, value] of [
    ["SKIPPER_STAGE", "finish-fixture"],
    ["SKIPPER_TEST_OPERATION", "command-cleanup"],
    ["SKIPPER_GATEWAY_CHAT_PHASE", "before-private-git"],
    ["SKIPPER_GATEWAY_CATEGORY", "client-deadline"],
    ["SKIPPER_HTTP_STATUS", "503"],
    ["SKIPPER_MODEL_REQUEST_OBSERVATION", "unavailable"],
    ["SKIPPER_MODEL_FIXTURE_SELECTED_TERMINAL_SUCCESS", "1"],
  ] as const) {
    const published = await selectedReceipt({
      ...chatTransport,
      SKIPPER_MODEL_REQUEST_OBSERVATION: "observed",
      SKIPPER_MODEL_FIXTURE_SELECTED_TERMINAL_SUCCESS: "true",
      [key]: value,
    });
    assert.equal(published.modelFixtureSelectedTerminalSuccess, undefined);
  }

  // The writer independently validates the values received through the workflow environment.
  const injected = [
    ...[undefined, "", "0200", "2e2", " 200", "200.5", "-0", "99", "600", "200\n"].map(
      (status) => ({
        operation: "gateway-chat",
        status,
        category: "permission",
        expected: { gatewayCategory: "permission" },
      }),
    ),
    ...[undefined, "", "permission\nsynthetic-canary"].map((category) => ({
      operation: "gateway-chat",
      status: "200",
      category,
      expected: { httpStatus: 200 },
    })),
    { operation: "gateway-exec", status: "403", category: "permission", expected: {} },
  ];
  const timedTransport = {
    ...chatTransport,
    SKIPPER_GATEWAY_TRANSPORT_CAUSE: "socket-closed",
    SKIPPER_GATEWAY_FETCH_ELAPSED_MS: "12",
  };
  for (const phase of ["before-private-git", "after-withdrawal"]) {
    const published = await selectedReceipt({
      ...timedTransport,
      SKIPPER_GATEWAY_CHAT_PHASE: phase,
    });
    assert.equal(published.gatewayChatPhase, phase);
    assert.equal(published.gatewayTransportCause, "socket-closed");
    assert.equal(published.gatewayFetchElapsedMs, undefined);
  }
  for (const elapsed of [undefined, "", "012", "1.2e1", "12 ", "-0", "-1", "12.5", "240001"]) {
    const published = await selectedReceipt({
      ...timedTransport,
      SKIPPER_GATEWAY_FETCH_ELAPSED_MS: elapsed,
    });
    assert.equal(published.gatewayFetchElapsedMs, undefined);
  }
  for (const { operation, status, category, expected } of injected) {
    const { testOperation, httpStatus, gatewayCategory } = await selectedReceipt({
      SKIPPER_TEST_OPERATION: operation,
      SKIPPER_HTTP_STATUS: status,
      SKIPPER_GATEWAY_CATEGORY: category,
    });
    assert.equal(testOperation, operation);
    assert.deepEqual(
      { httpStatus, gatewayCategory },
      {
        httpStatus: undefined,
        gatewayCategory: undefined,
        ...expected,
      },
    );
  }
}

async function prepareGatewayFailureCheck(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "skipper-rejected-request-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "steps");
  const ledger = join(directory, "ledger");
  const receiptPath = join(directory, "receipt.json");
  const original = process.env;
  process.env = { ...original, GITHUB_ACTIONS: "true", GITHUB_OUTPUT: output };
  t.after(() => {
    process.env = original;
  });
  await writeFile(ledger, '{"phase":"native-command-started"}\n');
  return async (failure: Error, expected: Record<string, unknown>) => {
    const error = await reportedError("gateway", failure);
    const expectedElapsed = expected.gatewayFetchElapsedMs;
    assert.equal(record(error.diagnostic).gatewayFetchElapsedMs, expectedElapsed);
    await writeFile(output, "");
    await recordSkipperCheckpoint("skipper_stage", "selected-test");
    await recordSkipperTestFailure(runnerResult(error), ledger, true);
    await recordSkipperCheckpoint("skipper_installed_cleanup", "failed");
    const steps = await readFile(output, "utf8");
    const rows = steps.trim().split("\n");
    const outputs = Object.fromEntries(rows.map((line) => line.split("=")));
    assert.ok(!Object.hasOwn(outputs, ""), "step output must have a key");
    const env = await skipperWorkflowEnvironment(outputs);
    const expectedElapsedText = expectedElapsed === undefined ? undefined : String(expectedElapsed);
    assert.equal(outputs.skipper_gateway_fetch_elapsed_ms, expectedElapsedText);
    assert.equal(env.SKIPPER_GATEWAY_FETCH_ELAPSED_MS, expectedElapsedText);
    await rm(receiptPath, { force: true });
    const args = ["scripts/ci/skipper-failure-receipt.ts", receiptPath];
    const writer = spawnSync(process.execPath, args, {
      encoding: "utf8",
      env: {
        ...env,
        GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_SHA: sourceSha,
        SKIPPER_PROOF_OUTCOME: "failure",
      },
    });
    assert.equal(writer.status, 0, writer.stderr);
    const saved = await readFile(receiptPath, "utf8");
    assert.doesNotMatch(steps + saved, /private-canary/);
    assert.deepEqual(JSON.parse(saved), {
      version: 1,
      runId: "1",
      attempt: "1",
      sourceSha,
      outcome: "failed",
      lastStage: "selected-test",
      lastTestCheckpoint: "native-command-started",
      installedCleanup: "failed",
      ...expected,
    });
  };
}

type TimingInput = {
  error: Record<string, unknown> | "signal.reason";
  setupMs?: number;
  fetchMs: number;
  phase?: "native-git" | "before-private-git" | "after-withdrawal";
};

function rejectedFetchCases(marker: string) {
  const socket = { code: "UND_ERR_SOCKET" };
  const reset = { code: "ECONNRESET" };
  const headers = { cause: { code: "UND_ERR_HEADERS_TIMEOUT" } };
  const transport = (gatewayTransportCause: string, gatewayFetchElapsedMs?: number) => ({
    category: "transport",
    gatewayTransportCause,
    ...(gatewayFetchElapsedMs === undefined ? {} : { gatewayFetchElapsedMs }),
  });
  const socketClosed = (elapsedMs?: number) => transport("socket-closed", elapsedMs);
  const other = transport("other");
  const untimed = socketClosed();
  const deadline = { category: "client-deadline", gatewayFetchElapsedMs: 170_004 };
  return [
    ["early socket close", { error: { cause: socket }, fetchMs: 12.75 }, socketClosed(12)],
    ["near-deadline socket close", { error: socket, fetchMs: 169_995 }, socketClosed(169_995)],
    ["reset", { error: reset, fetchMs: 0.25 }, transport("connection-reset", 0)],
    ["headers", { error: headers, fetchMs: 240_000 }, transport("headers-timeout", 240_000)],
    ["overbound socket timing", { error: socket, fetchMs: 240_001 }, untimed],
    ["nonfinite socket timing", { error: socket, fetchMs: Infinity }, untimed],
    ["malformed socket timing", { error: socket, fetchMs: NaN }, untimed],
    ["negative socket timing", { error: socket, fetchMs: -1 }, untimed],
    ["unknown", { error: { code: marker }, fetchMs: 24 }, other],
    ["nested", { error: { cause: { cause: reset } }, fetchMs: 42 }, other],
    ["deadline", { error: "signal.reason", fetchMs: 170_004 }, deadline],
    ["includes deadline setup", { error: socket, setupMs: 9, fetchMs: 11 }, socketClosed(20)],
    ["before private Git", { error: socket, fetchMs: 12, phase: "before-private-git" }, untimed],
    ["after withdrawal", { error: socket, fetchMs: 12, phase: "after-withdrawal" }, untimed],
  ] as const;
}

function rejectedFetchProgram(receiver: string, { error, setupMs = 0, fetchMs }: TimingInput) {
  // The clock must preserve non-finite test inputs that JSON would turn into null.
  const reason = error === "signal.reason" ? "options.signal.reason" : JSON.stringify(error);
  return `
    let now = 7_600;
    Object.defineProperty(performance, "now", { value: () => now });
    const signal = AbortSignal.abort();
    AbortSignal.timeout = (ms) => {
      if (ms !== 170_000) throw new Error("changed Fetch deadline");
      now += ${setupMs};
      return signal;
    };
    globalThis.fetch = async (_, options) => { now += ${fetchMs}; throw ${reason}; };
    ${receiver}
  `;
}

test("installed Skipper retains only attributed evidence on rejected gateway requests", async (t) => {
  const verify = await prepareGatewayFailureCheck(t);
  const marker = "private-canary";
  const listening = { event: "listening" };
  const matched = { event: "skipper-native-request", id: marker };
  const before = [listening];
  const after = [listening, matched];
  const options = {
    marker,
    gatewayChatPhase: "native-git",
    sessionKey: marker,
    checkpoint: async () => {},
    runtimeLogs: async () => [],
  };
  for (const [name, first, second, observed] of [
    ["matched", before, after, true],
    ["stale", after, after, false],
    ["foreign", before, [listening, { ...matched, id: marker + "-other" }], false],
    ["restarted", before, [listening, listening, matched], false],
    ["different prefix", before, [matched], false],
    ["empty window", before, before, false],
    ["malformed", before, [listening, {}, matched], false],
    ["before unavailable", undefined, after, false],
    ["after unavailable", before, undefined, false],
  ] as const) {
    await t.test(name, async () => {
      const snapshots = [first, second];
      const failure = Object.assign(new Error(marker), {
        code: 23,
        signal: "SIGTERM",
        killed: true,
      });
      await assert.rejects(
        sendSkipperChat({
          ...options,
          enter: async () => {
            throw failure;
          },
          modelEvents: async () => {
            const events = snapshots.shift();
            if (!events) {
              throw new Error(marker);
            }
            return events;
          },
        }),
        (error: unknown) => error === failure,
      );
      assert.equal(failure.killed, true);
      await verify(failure, {
        testOperation: "gateway-exec",
        gatewayExec: {
          exitCode: 23,
          signal: "SIGTERM",
          ...(observed ? { modelRequestObservation: "observed" } : {}),
        },
      });
    });
  }
  const result = {
    event: "skipper-native-result",
    id: marker,
    modelFixtureSelectedTerminalSuccess: true,
  };
  for (const [name, first, second, observation] of [
    ["prior result", [listening, result], [listening, result, matched, result], "observed"],
    ["ambiguous request", before, [...after, matched, result], "observed"],
    ["foreign result", before, [...after, { ...result, id: marker + "-other" }], "observed"],
    ["replaced prefix", before, [matched, result], "unavailable"],
    ["restart with result", before, [listening, listening, matched, result], "unavailable"],
    ["result before request", before, [listening, result, matched], "observed"],
    [
      "wrong decision type",
      before,
      [...after, { ...result, modelFixtureSelectedTerminalSuccess: "true" }],
      "observed",
    ],
  ] as const) {
    await t.test(name, async () => {
      const snapshots = [first, second];
      await assert.rejects(
        sendSkipperChat({
          ...options,
          enter: async () => JSON.stringify({ status: 0, category: "transport" }),
          modelEvents: async () => snapshots.shift(),
        }),
        (error: Error & { openclawCiDiagnostic: Record<string, unknown> }) => {
          assert.equal(error.openclawCiDiagnostic.modelRequestObservation, observation);
          assert.equal(error.openclawCiDiagnostic.modelFixtureSelectedTerminalSuccess, undefined);
          return error.message === "Gateway chat failed";
        },
      );
      assert.equal(snapshots.length, 0);
    });
  }

  for (const [name, input, expected] of rejectedFetchCases(marker)) {
    const { phase = "native-git" }: TimingInput = input;
    await t.test(name, async () => {
      const selectedEvents =
        phase === "native-git"
          ? after
          : [listening, { event: "turn-answered", status: 200, text: marker }];
      const snapshots = [before, selectedEvents];
      let stdout: string | undefined;
      const failure = await sendSkipperChat({
        ...options,
        gatewayChatPhase: phase,
        modelEvents: async () => snapshots.shift(),
        enter: async (command: string, flag: string, receiver: string, ...args: string[]) => {
          assert.equal(command, "node");
          assert.equal(flag, "-e");
          const program = rejectedFetchProgram(receiver, input);
          const result = await promisify(execFile)(process.execPath, [flag, program, ...args], {
            env: { OPENCLAW_GATEWAY_PASSWORD: marker },
          });
          stdout = result.stdout;
          return stdout;
        },
      }).then(
        () => assert.fail("Expected Gateway chat to reject"),
        (error: unknown) => error,
      );
      assert.ok(failure instanceof Error);
      assert.ok(stdout);
      assert.deepEqual(JSON.parse(stdout), { status: 0, ...expected });
      const { category, ...evidence } = expected;
      await verify(failure, {
        testOperation: "gateway-chat",
        gatewayChatPhase: phase,
        gatewayCategory: category,
        httpStatus: 0,
        runtimeSignal: "no-known-signal",
        modelRequestObservation: "observed",
        ...evidence,
      });
    });
  }
});
