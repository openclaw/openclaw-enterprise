import { selectedImageMigrationEntry } from "../../scripts/lib/selected-image-migration.ts";
import candidateContract from "../../packages/contracts/openapi/occ-api.openapi.json" with { type: "json" };
import type { AgentRuntimePodStatus } from "../../packages/contracts/src/index.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once as onceEvent } from "node:events";
import { mkdir, open, readdir, readFile, rmdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { harnessTlsFixture } from "../helpers/harness-tls.ts";
import { listen } from "../helpers/listen.ts";
import { createProductionTuiRequest } from "../helpers/production-tui-request.ts";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { aborted, inspect } from "node:util";
import type { CleanupRegistrar } from "../helpers/cleanup-registrar.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitUntil, within } from "../helpers/wait-for.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import {
  assertProtectedEqual,
  bindLocalRehearsalCluster,
  createRehearsalCustody,
  FixtureCommandError,
  localRehearsalEnvironment,
  runFixtureCommand,
  writeFixtureObject,
  type FixtureRun,
} from "../helpers/production-rehearsal-custody.ts";
import {
  assertDistinctControllers,
  assertReturnedAgents,
  assertRunningController,
  createReturnTemplate,
  measureUpgradeAvailability,
  readGatewayContinuity,
  readReturnTemplate,
  rehearsalMigrationProbeArgs,
  rehearsalPlane,
  returnedDatabaseConnections,
  returnedAgentSnapshot,
  selectIndependentUpgradeImages,
  selectRehearsalControllers,
  verifyCompletedMigrationHistory,
} from "../helpers/staging-upgrade-return.ts";
import { upgradeRehearsalDiagnostic } from "../helpers/upgrade-rehearsal-diagnostic.ts";

const controller = (digest: string, config: string, commit: string) => ({
  reference: `localhost/oce-rehearsal/controller@sha256:${digest.repeat(64)}`,
  configDigest: `sha256:${config.repeat(64)}`,
  revision: commit.repeat(40),
});

test("direct TUI upgrades require a changed digest for each selected image", () => {
  const image = (name: string, digit: string) => `localhost/${name}@sha256:${digit.repeat(64)}`;
  const current = { controller: image("controller", "1"), runtime: image("runtime", "2") };
  const controller = image("controller", "3");
  const runtime = image("runtime", "4");
  const next = {
    OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE: controller,
    OCC_TEST_PRODUCTION_UPGRADE_RUNTIME_IMAGE: runtime,
  };
  assert.equal(selectIndependentUpgradeImages(current, {}), undefined);
  assert.deepEqual(selectIndependentUpgradeImages(current, next), { controller, runtime });
  assert.throws(
    () =>
      selectIndependentUpgradeImages(current, {
        OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE: controller,
      }),
    /OCC_TEST_PRODUCTION_UPGRADE_RUNTIME_IMAGE/,
  );
  assert.throws(
    () =>
      selectIndependentUpgradeImages(current, {
        ...next,
        OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE: image("mirror/controller:renamed", "1"),
      }),
    { message: "controller upgrade image must change the digest" },
  );
  assert.throws(
    () =>
      selectIndependentUpgradeImages(current, {
        ...next,
        OCC_TEST_PRODUCTION_UPGRADE_RUNTIME_IMAGE: image("mirror/runtime:renamed", "2"),
      }),
    { message: "runtime upgrade image must change the digest" },
  );
});

test("return rehearsal rejects different manifest references that contain the same controller", () => {
  const previous = controller("1", "2", "3");
  assert.doesNotThrow(() => assertDistinctControllers(previous, controller("4", "5", "6")));
  assert.throws(
    () => assertDistinctControllers(previous, controller("4", "2", "6")),
    /platform configs must differ/u,
  );
  // Renaming an imported image cannot make its root a different release.
  assert.throws(
    () =>
      assertDistinctControllers(previous, {
        ...controller("4", "5", "6"),
        reference: `localhost/oce-rehearsal/candidate@sha256:${"1".repeat(64)}`,
      }),
    /manifest digests must differ/u,
  );
  // Local transport must retain the same immutable image contract as deployment.
  for (const reference of [
    "localhost/oce-rehearsal/controller:candidate",
    `localhost/OCE/controller@sha256:${"4".repeat(64)}`,
  ]) {
    assert.throws(
      () => assertDistinctControllers(previous, { ...controller("4", "5", "6"), reference }),
      /canonical immutable controller image/u,
    );
  }
});

test("return rehearsal refuses image selection in the credentialed TUI lane", async () => {
  const noImageInspection = () => Promise.reject(new Error("unexpected image inspection"));
  await assert.rejects(
    selectRehearsalControllers(noImageInspection, { CI: "true" }),
    /run the controller rehearsal locally/u,
  );
  await assert.rejects(
    selectRehearsalControllers(noImageInspection, { OPENAI_API_KEY: "invented-fixture-value" }),
    /without model credentials/u,
  );
});

test("return rehearsal requires explicit in-place selection and a complete recovery pair", async () => {
  const noCommand = () => Promise.reject(new Error("unexpected command"));
  const recovery = {
    OCC_TEST_REHEARSAL_RECOVERY_IMAGE: controller("7", "8", "9").reference,
    OCC_TEST_REHEARSAL_RECOVERY_SOURCE: "/absolute/fixture",
  };
  for (const mode of ["1", "ordinary"]) {
    await assert.rejects(
      selectRehearsalControllers(noCommand, {
        ...recovery,
        OCC_TEST_PRODUCTION_TUI_REHEARSAL: mode,
      }),
      /recovery image and source require/u,
    );
  }
  const mode = { OCC_TEST_PRODUCTION_TUI_REHEARSAL: "in-place" };
  await assert.rejects(selectRehearsalControllers(noCommand, mode), /immutable controller image/u);
  await assert.rejects(
    selectRehearsalControllers(noCommand, {
      ...mode,
      ...recovery,
      OCC_TEST_REHEARSAL_RECOVERY_SOURCE: "relative",
    }),
    /absolute recovery source checkout/u,
  );
});

test("return readback rejects a stale restore and a recreated Agent with the same name", () => {
  const baseline = returnedAgentSnapshot({
    executionMode: "embedded",
    gatewayManagedMode: true,
    backendId: null,
    harnessAuth: null,
    id: "agt_before",
    namespaceId: "ns_original",
    name: "before-upgrade",
    configurationId: "cfg_original",
  });
  const accepted = { ...baseline, id: "agt_accepted", name: "acknowledged-after-upgrade" };
  // A real Agent read can preserve its identity while reporting unreadable settings.
  const { harnessAuth: _harnessAuth, ...metadata } = accepted;
  assert.throws(
    () =>
      returnedAgentSnapshot({
        ...metadata,
        configurationReadError: { code: "SAVED_CONFIGURATION_UNREADABLE", field: "plugins" },
      }),
    /cannot read the saved Agent settings/u,
  );
  assert.equal(accepted.executionMode, "embedded");
  assert.throws(
    () =>
      assertReturnedAgents(baseline, accepted, [
        baseline,
        returnedAgentSnapshot({ ...accepted, executionMode: "dedicated" }),
      ]),
    /missing or changed acknowledged Agent/u,
  );
  assert.throws(
    () =>
      assertReturnedAgents(baseline, accepted, [
        baseline,
        returnedAgentSnapshot({ ...accepted, plugins: { "occ-plugin:diffs": { enabled: true } } }),
      ]),
    /missing or changed acknowledged Agent/u,
  );
  assert.doesNotThrow(() => assertReturnedAgents(baseline, accepted, [baseline, accepted]));
  assert.throws(
    () => assertReturnedAgents(baseline, accepted, [baseline]),
    /missing or changed acknowledged Agent agt_accepted/u,
  );
  assert.throws(
    () =>
      assertReturnedAgents(baseline, accepted, [baseline, { ...accepted, id: "agt_recreated" }]),
    /missing or changed acknowledged Agent agt_accepted/u,
  );
  assert.throws(
    () =>
      assertReturnedAgents(baseline, accepted, [
        { ...baseline, configurationId: "cfg_other" },
        accepted,
      ]),
    /missing or changed preexisting Agent agt_before/u,
  );
});

const templateId = "ctp_00000000-0000-4000-8000-000000000001";
const templateNamespace = "ns_00000000-0000-4000-8000-000000000002";
const templateDestination = {
  host: "api.rehearsal.test",
  port: 443,
  path: "/profile",
  methods: ["GET"],
};
const templateRow = {
  id: templateId,
  namespaceId: templateNamespace,
  current: {
    templateId,
    version: 1,
    mode: "manual",
    destinations: [templateDestination],
  },
};

test("in-place template probe uses the candidate manual POST and verifies both reads", async () => {
  const requests: string[] = [];
  const result = await createReturnTemplate(
    async (method, path, body, status) => {
      requests.push(`${method} ${path} ${status}`);
      if (method === "POST") {
        assert.ok(body && "destinations" in body && "namespaceId" in body);
        assert.equal(body.namespaceId, templateNamespace);
        assert.deepEqual(body.destinations, [templateDestination]);
      }
      return method === "GET" && path === "/connection-templates" ? [templateRow] : templateRow;
    },
    templateNamespace,
    candidateContract,
  );
  assert.equal(result.status, "acknowledged");
  assert.deepEqual(requests, [
    "POST /connection-templates 201",
    `GET /connection-templates/${templateId} 200`,
    "GET /connection-templates 200",
  ]);
});

test("only the older closed manual destination contract permits omitting the template probe", async () => {
  const contract = structuredClone(candidateContract);
  const branches =
    contract.paths["/connection-templates"].post.requestBody.content["application/json"].schema
      .anyOf;
  const manual = branches.find((branch) => branch.properties.mode.const === "manual");
  assert.ok(manual?.properties.destinations);
  const item = manual.properties.destinations.items;
  const methods = item.properties.methods;
  // The current response schema still mentions methods. Only the manual create
  // branch determines whether the candidate can accept this write.
  Reflect.deleteProperty(item.properties, "methods");
  let requests = 0;
  const noRequest = async () => {
    requests++;
    throw new Error("unexpected template request");
  };
  const probe = (input: unknown) => createReturnTemplate(noRequest, templateNamespace, input);
  assert.equal((await probe(contract)).status, "not-exercised");
  const invalid = /unrecognized candidate/u;
  item.additionalProperties = true;
  await assert.rejects(probe(contract), invalid);
  item.additionalProperties = false;
  Object.assign(item.properties, {
    methods: { ...methods, items: { anyOf: [{ type: "string", const: "POST" }] } },
  });
  await assert.rejects(probe(contract), invalid);
  Object.assign(item.properties, { methods });
  branches.push(manual);
  await assert.rejects(probe(contract), invalid);
  await assert.rejects(probe({}), invalid);
  assert.equal(requests, 0);
});

test("template readback rejects changed scope, identity, destination or methods on either endpoint", async () => {
  const current = templateRow.current;
  const read = (individual: unknown, list: unknown) =>
    readReturnTemplate(
      async (_method, path) => (path === "/connection-templates" ? list : individual),
      templateId,
      templateNamespace,
    );
  for (const changed of [
    { ...templateRow, namespaceId: undefined },
    { ...templateRow, id: "ctp_00000000-0000-4000-8000-000000000003" },
    { ...templateRow, current: { ...current, mode: "mcp_discovery" } },
    ...[
      { ...templateDestination, host: "private-response.test" },
      { host: templateDestination.host, port: 443, path: "/profile" },
      { ...templateDestination, methods: ["GET", "POST"] },
    ].map((destination) => ({
      ...templateRow,
      current: { ...current, destinations: [destination] },
    })),
  ]) {
    const checkFailure = (error: unknown) => {
      assert.ok(
        error instanceof Error &&
          /missing or changed|changed GET-only|expected the acknowledged/u.test(error.message),
      );
      assert.doesNotMatch(inspect(error), /private-response/u);
      return true;
    };
    await assert.rejects(read(changed, [templateRow]), checkFailure);
    await assert.rejects(read(templateRow, [changed]), checkFailure);
  }
  for (const list of [[], [templateRow, templateRow]]) {
    await assert.rejects(read(templateRow, list), /exactly once/u);
  }
  await assert.rejects(read(templateRow, [null, templateRow]), /invalid connection template list/u);
});

test("template HTTP failures are terminal and do not expose response bodies", async () => {
  const requests: string[] = [];
  await assert.rejects(
    createReturnTemplate(
      async (method) => {
        requests.push(method);
        assert.equal(400, 201, "private-response");
      },
      templateNamespace,
      candidateContract,
    ),
    { message: "POST /connection-templates failed (HTTP 400)" },
  );
  assert.deepEqual(requests, ["POST"]);
  await assert.rejects(
    createReturnTemplate(
      async () => ({
        ...templateRow,
        current: { ...templateRow.current, destinations: [] },
      }),
      templateNamespace,
      candidateContract,
    ),
    /changed GET-only/u,
  );
  for (const failingPath of [`/connection-templates/${templateId}`, "/connection-templates"]) {
    await assert.rejects(
      readReturnTemplate(
        async (_method, path) => {
          if (path === failingPath) {
            assert.equal(500, 200, "private-response");
          }
          return templateRow;
        },
        templateId,
        templateNamespace,
      ),
      { message: `GET ${failingPath} failed (HTTP 500)` },
    );
  }
});

test("return readback requires both serving Pods to use the restored database", () => {
  const podIPs = ["192.0.2.1", "192.0.2.2"];
  const restored = ["occ_return:192.0.2.1", "occ_return:192.0.2.2"];
  assert.equal(returnedDatabaseConnections(restored, podIPs), true);
  assert.equal(returnedDatabaseConnections(restored.slice(0, 1), podIPs), false);
  assert.throws(
    () => returnedDatabaseConnections([...restored, "openclaw_enterprise:192.0.2.2"], podIPs),
    /retained candidate database still has an application connection/u,
  );
});

function scratch(t: TestContext) {
  return temporaryDirectory(t, "oce-rehearsal-control-");
}

const continuityIdentity = {
  namespaceId: "ns_00000000-0000-4000-8000-000000000001",
  agentId: "agt_00000000-0000-4000-8000-000000000002",
  revisionId: "rev_00000000-0000-4000-8000-000000000003",
};

function workloadStatus(
  role: AgentRuntimePodStatus["role"],
  uid: string,
  restartCount: number,
): AgentRuntimePodStatus {
  return {
    uid,
    name: `${role}-${uid}`,
    role,
    cluster: "control",
    phase: "Running",
    ready: true,
    createdAt: null,
    containers: [
      {
        name: role,
        state: "running",
        ready: true,
        restartCount,
        reason: null,
        startedAt: null,
        lastTermination: null,
      },
    ],
    events: [],
  };
}

function continuityReceipt(...pods: AgentRuntimePodStatus[]) {
  return {
    ...continuityIdentity,
    runtime: { revisionId: continuityIdentity.revisionId, pods },
  };
}

async function continuityEvidence(t: TestContext, ...otherPods: AgentRuntimePodStatus[]) {
  const directory = await scratch(t);
  const write = (filename: string, receipt: unknown) =>
    writeFile(join(directory, filename), JSON.stringify(receipt), { mode: 0o600 });
  const before = (receipt: unknown) => write("agent-continuity.json", receipt);
  await before(continuityReceipt(...otherPods, workloadStatus("gateway", "original", 2)));
  return {
    read: () => readGatewayContinuity(directory, continuityIdentity),
    before,
    after: (receipt: unknown) => write("agent-continuity-after.json", receipt),
  };
}

test("controller upgrade continuity reports gateway counts per Pod and permits replacement", async (t) => {
  const agent = workloadStatus("agent", "harness", 9);
  const evidence = await continuityEvidence(t, agent);
  const original = workloadStatus("gateway", "original", 3);
  await evidence.after(continuityReceipt(agent, original));
  assert.deepEqual(await evidence.read(), {
    podReplaced: false,
    gatewayRestartCountBefore: 2,
    gatewayRestartCountAfter: 3,
  });

  // A retired Gateway and a separate Harness workload cannot supply the live Gateway count.
  const retired = { ...original, phase: "Failed", ready: false };
  const replacement = workloadStatus("gateway", "replacement", 0);
  await evidence.after(continuityReceipt(agent, retired, replacement));
  assert.deepEqual(await evidence.read(), {
    podReplaced: true,
    gatewayRestartCountBefore: 2,
    gatewayRestartCountAfter: 0,
  });

  const container = replacement.containers[0];
  assert.ok(container);
  await evidence.after(
    continuityReceipt(agent, {
      ...replacement,
      containers: [{ ...container, state: "unknown", ready: false }],
    }),
  );
  assert.deepEqual(await evidence.read(), {
    podReplaced: true,
    gatewayRestartCountBefore: 2,
    gatewayRestartCountAfter: null,
  });
});

test("controller upgrade continuity rejects stale Agent identity at either observation", async (t) => {
  const evidence = await continuityEvidence(t);
  const receipt = continuityReceipt(workloadStatus("gateway", "original", 2));
  const staleRevision = "rev_00000000-0000-4000-8000-000000000004";
  for (const stale of [
    { ...receipt, namespaceId: "ns_00000000-0000-4000-8000-000000000005" },
    { ...receipt, agentId: "agt_00000000-0000-4000-8000-000000000006" },
    { ...receipt, revisionId: staleRevision },
    { ...receipt, runtime: { ...receipt.runtime, revisionId: staleRevision } },
  ]) {
    await evidence.after(stale);
    await assert.rejects(evidence.read(), {
      message:
        "Agent continuity after the controller upgrade: receipt identity does not match the selected Agent revision",
    });
  }
  await evidence.after(receipt);
  await evidence.before({ ...receipt, revisionId: staleRevision });
  await assert.rejects(evidence.read(), {
    message:
      "Agent continuity before the controller upgrade: receipt identity does not match the selected Agent revision",
  });
});

test("controller upgrade continuity requires an unambiguous live Gateway Pod", async (t) => {
  const evidence = await continuityEvidence(t);
  const first = workloadStatus("gateway", "first", 0);
  for (const pods of [
    [{ ...first, phase: "Succeeded", ready: false }],
    [first, workloadStatus("gateway", "second", 0)],
  ]) {
    await evidence.after(continuityReceipt(...pods));
    await assert.rejects(evidence.read(), /expected exactly one live Gateway Pod/u);
  }
});

test("return migration probe replaces the exact historical loader with the guarded current loader", async (t) => {
  // Unmodified loader from the c0b09b2e and 4835e8bf charts.
  const legacyProgram = String.raw`const command = require("./package.json").scripts?.["db:migrate:production"];
const entry = /^(?:NODE_ENV=production )?node (scripts\/migrate-production\.(?:mjs|ts))$/.exec(
  command ?? "",
)?.[1];
if (!entry) {
  throw new Error("The image does not declare a supported production migration command.");
}
process.argv.splice(1, 0, entry);
import("./" + entry);
`;
  const legacyArgs = ["-e", legacyProgram, "--"];
  const args = rehearsalMigrationProbeArgs(legacyArgs);
  assert.deepEqual(args, [...selectedImageMigrationEntry, "--check"]);
  assert.deepEqual(rehearsalMigrationProbeArgs([...legacyArgs, "--expect-empty"]), args);
  assert.deepEqual(rehearsalMigrationProbeArgs([...legacyArgs, "--require-current"]), args);
  const requireCurrent = rehearsalMigrationProbeArgs(legacyArgs, "--require-current");
  assert.deepEqual(requireCurrent, [...selectedImageMigrationEntry, "--require-current"]);
  assert.deepEqual(rehearsalMigrationProbeArgs(["scripts/migrate-production.mjs"]), args);
  assert.equal(rehearsalMigrationProbeArgs(["-e", legacyProgram + "\n", "--"]), undefined);
  assert.equal(
    rehearsalMigrationProbeArgs([...legacyArgs, "--expect-empty", "--check"]),
    undefined,
  );
  assert.equal(rehearsalMigrationProbeArgs([...legacyArgs, "--check"]), undefined);
  assert.equal(rehearsalMigrationProbeArgs(["-e", legacyProgram]), undefined);
  assert.equal(rehearsalMigrationProbeArgs(), undefined);

  const directory = await scratch(t);
  await mkdir(join(directory, "scripts"));
  const packageFile = join(directory, "package.json");
  const entryReceipt = join(directory, "migration-entered.json");
  const command = "node scripts/migrate-production.ts";
  await writeFile(
    join(directory, "scripts", "migrate-production.ts"),
    'import { writeFileSync } from "node:fs"; writeFileSync("migration-entered.json", JSON.stringify(process.argv.slice(2)));',
  );
  const declareMigration = (script: string) =>
    writeFile(packageFile, JSON.stringify({ scripts: { "db:migrate:production": script } }));
  await declareMigration(command);
  await assert.rejects(
    runFixtureCommand(process.execPath, args, { cwd: directory, timeout: 10_000 }),
    /does not declare support for production migration mode arguments/u,
  );
  await assert.rejects(readFile(entryReceipt), { code: "ENOENT" });
  await declareMigration(`NODE_ENV=production ${command}`);
  await runFixtureCommand(process.execPath, args, { cwd: directory, timeout: 10_000 });
  assert.deepEqual(JSON.parse(await readFile(entryReceipt, "utf8")), ["--check"]);
  assert.ok(requireCurrent);
  await runFixtureCommand(process.execPath, requireCurrent, { cwd: directory, timeout: 10_000 });
  assert.deepEqual(JSON.parse(await readFile(entryReceipt, "utf8")), ["--require-current"]);
});

test("the rehearsal records only the selected release's Helm submission", async (t) => {
  if (process.platform !== "linux") {
    return t.skip("the rehearsal reads Linux process identities");
  }
  const directory = await scratch(t);
  const shim = join(directory, "helm");
  await writeFile(
    shim,
    await readFile(new URL("../helpers/rehearsal-helm-client.py", import.meta.url)),
  );
  for (const legacy of [false, true]) {
    const prefix = legacy ? ["upgrade", "--install"] : ["upgrade"];
    const receipt = join(directory, legacy ? "legacy.json" : "current.json");
    const env = {
      OCE_REHEARSAL_HELM: "/bin/echo",
      OCE_REHEARSAL_HELM_CLIENT: receipt,
      OCE_REHEARSAL_RELEASE: "candidate",
    };
    for (const args of [
      ["other", "chart"],
      ["candidate", "chart", "--dry-run=server"],
    ]) {
      await runFixtureCommand("python3", [shim, ...prefix, ...args], { env });
      await assert.rejects(readFile(receipt), { code: "ENOENT" });
    }
    const args = [...prefix, "candidate", "chart", "--wait"];
    const output = await runFixtureCommand("python3", [shim, ...args], { env });
    assert.equal(output.trim(), args.join(" "));
    assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")).arguments, args);
  }
});

test("release checkout admission rejects hidden edits and ignored execution inputs before Docker", async (t) => {
  const directory = await scratch(t);
  const candidate = join(directory, "candidate");
  const previous = join(directory, "previous");
  await mkdir(candidate);
  const git = (args: string[]) => runFixtureCommand("git", args, { cwd: candidate });
  await git(["init", "--quiet"]);
  await writeFile(join(candidate, ".gitignore"), "dist/\n");
  await mkdir(join(candidate, "templates"));
  await writeFile(join(candidate, "templates", "base.yaml"), "apiVersion: v1\nkind: ConfigMap\n");
  await writeFile(join(candidate, "upgrade-script"), "reviewed source\n");
  await git(["add", "."]);
  const commit = () =>
    git([
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "fixture",
    ]);
  await commit();
  await git(["clone", "--quiet", "--local", candidate, previous]);
  await writeFile(join(candidate, "upgrade-script"), "reviewed candidate\n");
  await git(["add", "."]);
  await commit();
  let dockerCalls = 0;
  const run: FixtureRun = (command, args, options) => {
    if (command === "docker") {
      dockerCalls++;
      return Promise.reject(new Error("reached image inspection"));
    }
    return runFixtureCommand(command, args, options);
  };
  const env = {
    OCC_TEST_REHEARSAL_PREVIOUS_SOURCE: previous,
    OCC_TEST_REHEARSAL_CANDIDATE_SOURCE: candidate,
    OCC_TEST_PRODUCTION_CONTROLLER_IMAGE: controller("1", "2", "3").reference,
    OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE: controller("4", "5", "6").reference,
  };
  await assert.rejects(selectRehearsalControllers(run, env), /reached image inspection/u);
  assert.equal(dockerCalls, 1);
  dockerCalls = 0;
  // Reject aliases of one root before inspecting either local image.
  await assert.rejects(
    selectRehearsalControllers(run, {
      ...env,
      OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE: `localhost/oce-rehearsal/candidate@sha256:${"1".repeat(64)}`,
    }),
    /manifest digests must differ/u,
  );
  assert.equal(dockerCalls, 0);
  const inPlace = {
    ...env,
    OCC_TEST_PRODUCTION_TUI_REHEARSAL: "in-place",
    OCC_TEST_REHEARSAL_RECOVERY_SOURCE: candidate,
    OCC_TEST_REHEARSAL_RECOVERY_IMAGE: env.OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE,
  };
  await assert.rejects(
    selectRehearsalControllers(run, inPlace),
    /recovery and candidate controller manifest digests must differ/u,
  );
  await assert.rejects(
    selectRehearsalControllers(run, {
      ...inPlace,
      OCC_TEST_REHEARSAL_RECOVERY_IMAGE: controller("7", "8", "9").reference,
    }),
    /recovery and candidate controller source commits must differ/u,
  );
  assert.equal(dockerCalls, 0);
  // These real Git index flags hide worktree edits from porcelain status.
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    await git(["update-index", `--${flag}`, "upgrade-script"]);
    await writeFile(join(candidate, "upgrade-script"), "unreviewed execution input\n");
    assert.equal((await git(["status", "--porcelain"])).trim(), "");
    await assert.rejects(selectRehearsalControllers(run, env), /only unmodified committed files/u);
    assert.equal(dockerCalls, 0);
    await git(["update-index", `--no-${flag}`, "upgrade-script"]);
    await git(["restore", "upgrade-script"]);
  }
  await mkdir(join(candidate, "templates", "dist"));
  // Helm can render ignored templates, so clean porcelain status is insufficient.
  await writeFile(
    join(candidate, "templates", "dist", "injected.yaml"),
    "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: unreviewed\n",
  );
  assert.equal((await git(["status", "--porcelain"])).trim(), "");
  await assert.rejects(selectRehearsalControllers(run, env), /only unmodified committed files/u);
  assert.equal(dockerCalls, 0);
});

test("protected rehearsal comparisons retain equality without exposing mismatched operands", () => {
  const sentinel = `private-${randomUUID()}`;
  for (const actual of [sentinel, { data: { nested: [sentinel] } }]) {
    assert.doesNotThrow(() =>
      assertProtectedEqual(actual, structuredClone(actual), "receipt changed"),
    );
    assert.throws(
      () => assertProtectedEqual(actual, null, "receipt changed"),
      (error: Error) => {
        assert.ok(!inspect(error).includes(sentinel), "assertion exposed a protected operand");
        assert.equal(error.message, "receipt changed");
        return true;
      },
    );
  }
});

test("migration check reports protected log failures without printing fixture credentials", async (t) => {
  const directory = await scratch(t);
  await writeFile(
    join(directory, "kubectl"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$FIXTURE_STDOUT"',
      'printf "%s\\n" "$FIXTURE_STDERR" >&2',
      'exit "$FIXTURE_EXIT"',
    ].join("\n") + "\n",
    { mode: 0o700 },
  );
  const marker = `key${randomUUID().slice(0, 6)}`;
  const url = syntheticCredentialUrl({
    protocol: "postgresql",
    username: "migrator",
    password: marker,
    host: "fixture",
    port: undefined,
    pathname: "/occ_return",
  });
  const check = (stdout: string, stderr = "", exit = "0") => {
    const run: FixtureRun = (command, args, options) =>
      runFixtureCommand(command, args, {
        ...options,
        env: {
          PATH: [directory, process.env.PATH].join(delimiter),
          FIXTURE_STDOUT: stdout,
          FIXTURE_STDERR: stderr,
          FIXTURE_EXIT: exit,
        },
      });
    return verifyCompletedMigrationHistory(run, [], "return-compatibility");
  };
  const receipt = JSON.stringify({ event: "migration.checked", history: "completed", url });
  const rejectWithoutMarker = (diagnostic: RegExp) => (error: Error) => {
    const rendered = inspect(error);
    assert.ok(!rendered.includes(marker), "the failure printed a protected fixture marker");
    assert.match(rendered, diagnostic);
    return true;
  };
  const missingOrConflicting = /migration check requires exactly one completed history receipt/u;

  await check(`{"event":"migration.checked"}\n${receipt}`, marker);
  await assert.rejects(
    check(url, marker, "17"),
    rejectWithoutMarker(/kubectl failed \(17\) during a protected fixture operation/u),
  );
  await assert.rejects(
    check(`${marker}!`),
    rejectWithoutMarker(/migration check returned invalid protected log records/u),
  );
  await assert.rejects(check(""), rejectWithoutMarker(missingOrConflicting));
  await assert.rejects(check(`${receipt}\n${receipt}`), rejectWithoutMarker(missingOrConflicting));
  await assert.rejects(
    check(`${receipt}\n${JSON.stringify({ event: "migration.checked", history: marker })}`),
    rejectWithoutMarker(missingOrConflicting),
  );
});

test("rehearsal admission binds the direct local Docker port and Kubernetes identity before writes", async (t) => {
  const directory = await scratch(t);
  const uid = randomUUID();
  const nodeUID = randomUUID();
  const cluster = "fixture-control";
  const context = `k3d-${cluster}`;
  const node = `${context}-server-0`;
  const server = {
    id: "a".repeat(64),
    pid: 1024,
    running: true,
    app: "k3d",
    role: "server",
    cluster,
    loadBalancer: "",
    ports: [{ HostIp: "127.0.0.1", HostPort: "31421" }],
  };
  const connection: Record<string, string> = {
    server: "https://127.0.0.1:31421",
    "certificate-authority-data": "invented-ca",
  };
  const containerID = "b".repeat(64);
  const configDigest = `sha256:${"c".repeat(64)}`;
  let podUID = randomUUID();
  let internalUID = uid;
  let sameHost = true;
  let externalUIDReads = 0;
  const run: FixtureRun = async (command, args, options) => {
    if (command === "python3") {
      assert.equal(args.at(-1), "/var/run/docker.sock");
      return "";
    }
    if (command === "docker") {
      assert.equal(args[0], "--host=unix:///var/run/docker.sock");
      if (args[1] === "exec") {
        assert.equal(args[2], server.id);
        if (args.includes("crictl")) {
          assert.equal(args.at(-1), containerID);
          assert.ok(args.includes("--output=go-template"));
          assert.equal(options?.protectedInput, true);
          return `${containerID} ${podUID} ${configDigest}`;
        }
        return internalUID;
      }
      assert.equal(args.at(-1), node);
      return JSON.stringify(server);
    }
    if (command === "cat") {
      return sameHost ? `0::/system.slice/docker-${server.id}.scope\n` : "0::/system.slice/other";
    }
    if (command === "k3d") {
      assert.deepEqual(args, ["kubeconfig", "get", cluster]);
      assert.equal(options?.protectedInput, true);
      return "invented dedicated kubeconfig";
    }
    assert.equal(command, "kubectl");
    assert.ok(args.includes("get") || args.includes("config"), "admission must not issue writes");
    if (args.includes("config")) {
      assert.equal(options?.protectedInput, true);
      return JSON.stringify({
        contexts: [{ name: context, context: { cluster: context, user: "admin" } }],
        clusters: [{ name: context, cluster: connection }],
        users: [
          {
            name: "admin",
            user: { "client-certificate-data": "invented-cert", "client-key-data": "invented-key" },
          },
        ],
      });
    }
    if (args.includes("nodes")) {
      return JSON.stringify({ items: [{ metadata: { name: node, uid: nodeUID } }] });
    }
    assert.ok(args.includes("kube-system"));
    externalUIDReads++;
    return uid;
  };
  const accepted = await bindLocalRehearsalCluster(run, cluster, join(directory, "accepted"));
  assert.equal(accepted.selection.kubernetesContext, context);
  assert.equal(accepted.nodeUID, nodeUID);
  const kubeconfig = await open(accepted.selection.kubeconfigPath, "r");
  try {
    assert.equal((await kubeconfig.stat()).mode & 0o777, 0o600);
    assert.equal(await kubeconfig.readFile("utf8"), "invented dedicated kubeconfig");
  } finally {
    await kubeconfig.close();
  }
  await accepted.assertCluster();
  const expectedPodUID = podUID;
  assert.equal(
    await accepted.runningConfigDigest(`containerd://${containerID}`, expectedPodUID),
    configDigest,
  );
  podUID = randomUUID();
  await assert.rejects(
    accepted.runningConfigDigest(`containerd://${containerID}`, expectedPodUID),
    /did not inspect the scheduled Pod/u,
  );

  const readsBeforeFailure = externalUIDReads;
  connection["proxy-url"] = "http://127.0.0.1:8080";
  await assert.rejects(
    bindLocalRehearsalCluster(run, cluster, join(directory, "proxy")),
    /no proxy/u,
  );
  assert.equal(externalUIDReads, readsBeforeFailure);
  delete connection["proxy-url"];

  connection.server = "https://127.0.0.1:31422";
  await assert.rejects(
    bindLocalRehearsalCluster(run, cluster, join(directory, "tunnel")),
    /direct Docker API port/u,
  );
  assert.equal(externalUIDReads, readsBeforeFailure);
  connection.server = "https://127.0.0.1:31421";

  sameHost = false;
  await assert.rejects(
    bindLocalRehearsalCluster(run, cluster, join(directory, "remote")),
    /not in the local Docker host cgroup/u,
  );
  assert.equal(externalUIDReads, readsBeforeFailure);
  sameHost = true;
  internalUID = randomUUID();
  await assert.rejects(
    bindLocalRehearsalCluster(run, cluster, join(directory, "foreign")),
    /different cluster identities/u,
  );
  await assert.rejects(accepted.assertCluster(), /cluster was replaced/u);

  const env = localRehearsalEnvironment({
    DOCKER_HOST: "ssh://example.invalid",
    KUBECONFIG: "/invented/ambient",
    HELM_KUBEAPISERVER: "https://example.invalid",
    HELM_DRIVER: "sql",
    HTTPS_PROXY: "http://example.invalid",
    all_proxy: "http://example.invalid",
  });
  assert.equal(env.DOCKER_HOST, "unix:///var/run/docker.sock");
  assert.equal(env.HELM_DRIVER, "secret");
  for (const name of ["KUBECONFIG", "HELM_KUBEAPISERVER", "HTTPS_PROXY", "all_proxy"]) {
    assert.equal(env[name], undefined);
  }
});

const namespace = "oce-tui-fixture";
const tenant = "fixture-tenant";
const release = "fixture-release";
const suffix = "fixture";
const node = "k3d-fixture-server-0";
const once = async <T>(_description: string, check: () => Promise<T | false>) => {
  const result = await check();
  assert.notEqual(result, false, "synthetic fixture should settle in one observation");
  return result as T;
};

test("a lost namespace create response cannot be replayed or used for SQL or teardown", async () => {
  let creates = 0;
  const run: FixtureRun = async (_command, args) => {
    assert.ok(args.includes("create"), "an unacknowledged target must never be used");
    creates++;
    throw new Error("invented lost create response");
  };
  const custody = createRehearsalCustody({
    run,
    kubeArgs: [],
    namespace,
    release,
    suffix,
    cluster: { node, assertCluster: async () => {} },
    waitFor: once,
  });
  const object = {
    kind: "Namespace",
    metadata: { name: namespace, labels: { "oce-test": suffix } },
  };
  await assert.rejects(custody.create(object), /lost create response/u);
  await assert.rejects(custody.create(object), /refusing to replay creation/u);
  await assert.rejects(custody.postgres("psql"), /no acknowledged creation of namespace/u);
  await assert.rejects(
    custody.teardown(async () => assert.fail("an unknown create must not uninstall Helm")),
    /no acknowledged creation of namespace/u,
  );
  assert.equal(creates, 1);
});

test("fixture database effects and Helm teardown refuse replaced resources and delete namespaces by UID", async () => {
  const uids = new Map<string, string>();
  const deleted: { name: string; uid: string }[] = [];
  const releaseUID = randomUUID();
  const pgIP = "192.0.2.12";
  let replacement: string | undefined;
  let execUID: string | undefined;
  let releaseReplaced = false;
  let pendingRevision = false;
  let databaseVersion = "2";
  let execSends = 0;
  let uninstallSends = 0;
  const run: FixtureRun = async (command, args, options) => {
    assert.equal(command, "kubectl");
    const kind = args.find((arg) => ["create", "get", "exec", "delete"].includes(arg));
    assert.ok(kind);
    if (kind === "create") {
      const object = JSON.parse(options?.input ?? "") as {
        kind: string;
        metadata: { name: string };
        spec?: { selector?: object; containers?: { env?: object[] }[] };
      };
      const resource = `${object.kind.toLowerCase()}/${object.metadata.name}`;
      assert.ok(!uids.has(resource));
      const uid = randomUUID();
      uids.set(resource, uid);
      if (resource === "pod/postgres") {
        assert.deepEqual(object.spec?.containers?.[0]?.env, [
          { name: "OCE_TEST_POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
        ]);
      }
      if (resource === "service/postgres") {
        assert.deepEqual(object.spec?.selector, { app: "postgres", "oce-test": suffix });
      }
      return resource === "secret/occ-database" ? `${uid} 2` : uid;
    }
    if (kind === "exec") {
      execSends++;
      const [shell, ...argv] = args.slice(args.indexOf("--") + 1);
      assert.equal(shell, "sh");
      return runFixtureCommand(shell, argv, {
        protectedInput: true,
        env: { OCE_TEST_POD_UID: execUID ?? uids.get("pod/postgres") },
      });
    }
    if (kind === "delete") {
      const name = args
        .find((arg) => arg.startsWith("--raw=/api/v1/namespaces/"))
        ?.split("/")
        .at(-1);
      assert.ok(name);
      const uid = uids.get(`namespace/${name}`);
      assert.ok(uid);
      assert.deepEqual(JSON.parse(options?.input ?? ""), {
        apiVersion: "v1",
        kind: "DeleteOptions",
        preconditions: { uid },
      });
      uids.delete(`namespace/${name}`);
      deleted.push({ name, uid });
      return "";
    }
    const resource = args[args.indexOf("get") + 1];
    assert.ok(resource);
    const uid = replacement === resource ? randomUUID() : uids.get(resource);
    if (resource.startsWith("namespace/")) {
      return uid && !args.includes("--ignore-not-found") ? `${uid} Active` : (uid ?? "");
    }
    if (resource === "secrets") {
      const deployed = `sh.helm.release.v1.${release}.v1 ${releaseReplaced ? randomUUID() : releaseUID} deployed`;
      return pendingRevision
        ? `${deployed}\nsh.helm.release.v1.${release}.v2 ${randomUUID()} pending-upgrade`
        : deployed;
    }
    if (resource === "pod/postgres") {
      return JSON.stringify({
        metadata: { uid },
        spec: {
          nodeName: node,
          volumes: [{ name: "data", persistentVolumeClaim: { claimName: "postgres-data" } }],
        },
        status: { phase: "Running", podIP: pgIP },
      });
    }
    if (resource === "pvc/postgres-data") {
      return JSON.stringify({
        metadata: {
          uid:
            replacement === resource
              ? randomUUID()
              : uids.get("persistentvolumeclaim/postgres-data"),
        },
        spec: { volumeName: "fixture-volume" },
        status: { phase: "Bound" },
      });
    }
    if (resource === "service/postgres") {
      return JSON.stringify({
        metadata: { uid },
        spec: {
          type: "ClusterIP",
          selector: { app: "postgres", "oce-test": suffix },
          ports: [{ port: 5432, targetPort: 5432 }],
        },
      });
    }
    if (resource === "endpointslices") {
      return JSON.stringify({
        items: [
          {
            metadata: { ownerReferences: [{ kind: "Service", uid: uids.get("service/postgres") }] },
            endpoints: [
              {
                conditions: { ready: true },
                addresses: [pgIP],
                targetRef: { uid: uids.get("pod/postgres") },
              },
            ],
          },
        ],
      });
    }
    assert.equal(resource, "secret/occ-database");
    assert.equal(options?.protectedInput, true);
    return JSON.stringify({
      kind: "Secret",
      metadata: { name: "occ-database", namespace, uid, resourceVersion: databaseVersion },
      data: Object.fromEntries(
        [
          ["application-url", "occ_app"],
          ["migration-url", "occ_migrator"],
        ].map(([key, user]) => [
          key,
          Buffer.from(
            syntheticCredentialUrl({
              protocol: "postgresql",
              username: user,
              password: "invented",
              host: `postgres.${namespace}.svc.cluster.local`,
              port: 5432,
              pathname: "/openclaw_enterprise",
            }),
          ).toString("base64"),
        ]),
      ),
    });
  };
  const custody = createRehearsalCustody({
    run,
    kubeArgs: [],
    namespace,
    release,
    suffix,
    cluster: { node, assertCluster: async () => {} },
    waitFor: once,
  });
  const labels = { "oce-test": suffix };
  const systemUID = await custody.create({
    kind: "Namespace",
    metadata: { name: namespace, labels },
  });
  const tenantUID = randomUUID();
  uids.set(`namespace/${tenant}`, tenantUID);
  await custody.bindTenant(tenant, tenantUID);
  for (const [kind, name] of [
    ["Pod", "postgres"],
    ["PersistentVolumeClaim", "postgres-data"],
    ["Service", "postgres"],
    ["Secret", "occ-database"],
  ] as const) {
    const object = {
      kind,
      metadata: { name, namespace, labels },
      spec: { containers: [{ name: "postgres", env: [] }] },
    };
    await custody.create(object);
  }
  await custody.bindRelease(1);
  const uninstall = async () => {
    uninstallSends++;
    return "";
  };
  for (const resource of [
    `namespace/${namespace}`,
    `namespace/${tenant}`,
    "pod/postgres",
    "pvc/postgres-data",
    "service/postgres",
    "secret/occ-database",
  ]) {
    replacement = resource;
    await assert.rejects(custody.postgres("echo", "invented database effect"), /replaced/u);
    await assert.rejects(custody.teardown(uninstall), /replaced/u);
  }
  replacement = undefined;
  databaseVersion = "3";
  await assert.rejects(custody.postgres("echo"), /database Secret was replaced or modified/u);
  databaseVersion = "2";
  assert.equal(execSends, 0);
  assert.equal(uninstallSends, 0);
  assert.deepEqual(deleted, []);

  // Race after the read: run the real exec shell with a different Downward API UID.
  execUID = randomUUID();
  await assert.rejects(custody.postgres("echo", "invented database effect"), /failed \(42\)/u);
  execUID = undefined;
  assert.match(
    await custody.postgres("echo", "invented database effect"),
    /invented database effect/u,
  );
  releaseReplaced = true;
  await assert.rejects(custody.teardown(uninstall), /release revision was replaced/u);
  assert.equal(uninstallSends, 0);
  releaseReplaced = false;
  pendingRevision = true;
  await assert.rejects(custody.teardown(uninstall), /release history was replaced/u);
  assert.equal(uninstallSends, 0);
  pendingRevision = false;
  await custody.teardown(uninstall);
  assert.equal(uninstallSends, 1);
  assert.deepEqual(deleted, [
    { name: tenant, uid: tenantUID },
    { name: namespace, uid: systemUID },
  ]);
});

test("Secret writes suppress the actual child failure output, including encoded and multiline values", async (t) => {
  const directory = await scratch(t);
  await writeFile(
    join(directory, "kubectl"),
    "#!/bin/sh\npayload=$(cat)\nprintf '%s\\n' \"$payload\"\nprintf '%s\\n' \"$payload\" >&2\nexit 17\n",
    { mode: 0o700 },
  );
  const marker = `invented-${randomUUID()}`;
  const encoded = Buffer.from(marker).toString("base64");
  const pem = `-----BEGIN PRIVATE KEY-----\n${marker}\n-----END PRIVATE KEY-----\n`;
  const run: FixtureRun = (command, args, options) =>
    runFixtureCommand(
      command,
      args,
      {
        ...options,
        env: { PATH: [directory, process.env.PATH].join(delimiter) },
      },
      String,
      true,
    );
  const object = {
    kind: "Secret",
    metadata: { name: "invented" },
    data: { encoded },
    stringData: { marker, pem },
  };
  await assert.rejects(
    writeFixtureObject(run, [], "apply", { ...object, kind: "ConfigMap" }),
    (error: Error) => error.message.includes(marker) && error.message.includes(encoded),
  );
  for (const verb of ["apply", "create", "replace"] as const) {
    await assert.rejects(writeFixtureObject(run, [], verb, object), (error: Error) => {
      assert.match(error.message, /kubectl failed \(17\) during a protected fixture operation/u);
      assert.ok(!error.message.includes(marker));
      assert.ok(!error.message.includes(encoded));
      assert.ok(!error.message.includes("BEGIN PRIVATE KEY"));
      return true;
    });
  }
});

test("a running controller must match the scheduled platform and the verified child", async () => {
  const image = {
    ...controller("a", "b", "c"),
    platform: "linux/amd64",
    manifestDigest: `sha256:${"d".repeat(64)}`,
  };
  const noChild = async () => undefined;
  assert.equal(
    await assertRunningController(image, "linux/amd64", image.manifestDigest, noChild),
    image.manifestDigest,
  );
  assert.equal(
    await assertRunningController(
      image,
      "linux/amd64",
      image.reference,
      async () => image.configDigest,
    ),
    image.configDigest,
  );
  await assert.rejects(
    assertRunningController(image, "linux/arm64", image.manifestDigest, noChild),
    /different OS or architecture/u,
  );
  await assert.rejects(
    assertRunningController(image, "linux/amd64", image.reference, noChild),
    /selected platform image/u,
  );
  await assert.rejects(
    assertRunningController(
      image,
      "linux/amd64",
      image.reference,
      async () => `sha256:${"e".repeat(64)}`,
    ),
    /selected platform image/u,
  );
});

test("initializer timings require one successful Pod controlled by the observed Job", async () => {
  const uid = randomUUID();
  const podUID: string = randomUUID();
  const createdAt = "2026-03-01T01:00:00Z";
  const startedAt = "2026-03-01T01:00:01Z";
  const completedAt = "2026-03-01T01:00:09Z";
  const complete = { type: "Complete", status: "True" };
  const job = {
    metadata: { uid, creationTimestamp: createdAt },
    status: { startTime: startedAt, completionTime: completedAt, conditions: [complete] },
  };
  const observation = { uid, createdAt, startedAt, completedAt };
  const owner = { apiVersion: "batch/v1", kind: "Job", uid, controller: true };
  const times = {
    "installation-check": {
      startedAt: "2026-03-01T01:00:02Z",
      finishedAt: "2026-03-01T01:00:03.123456789Z",
    },
    migration: {
      startedAt: "2026-03-01T01:00:03.123456789Z",
      finishedAt: "2026-03-01T01:00:03.123456789Z",
    },
    bootstrap: { startedAt: "2026-03-01T01:00:06Z", finishedAt: "2026-03-01T01:00:08Z" },
  };
  const terminated = (
    name: keyof typeof times,
    change: { exitCode?: number; finishedAt?: string } = {},
  ) => ({
    name,
    restartCount: 0,
    state: { terminated: { exitCode: 0, ...times[name], message: "private", ...change } },
  });
  const check = terminated("installation-check");
  const migration = terminated("migration");
  const bootstrap = terminated("bootstrap");
  const metadata = { uid: podUID, ownerReferences: [owner], labels: { private: "private" } };
  const status = {
    phase: "Succeeded",
    initContainerStatuses: [migration, check],
    containerStatuses: [bootstrap],
  };
  const pod = { metadata, status };
  let response: string | Error = JSON.stringify({ items: [pod] });
  let reads = 0;
  const inputs: Parameters<typeof rehearsalPlane>[0] = {
    release,
    namespace,
    kubeconfig: "fixture",
    context: "fixture",
    localCluster: { node, nodeUID: "node-uid", runningConfigDigest: async () => undefined },
    get: async () => assert.fail("unexpected resource read"),
    kube: async (...args) => {
      assert.deepEqual(args, ["get", `job/${release}-initialization`, "-o", "json"]);
      return JSON.stringify(job);
    },
    run: async (command, args, options) => {
      reads++;
      assert.equal(command, "kubectl");
      assert.deepEqual(args, [
        "--kubeconfig=fixture",
        "--context=fixture",
        `--namespace=${namespace}`,
        "get",
        "pods",
        "-l",
        `batch.kubernetes.io/controller-uid=${uid}`,
        "-o",
        "json",
      ]);
      assert.deepEqual(options, {
        protectedInput: true,
        timeout: 5_000,
        maxStdoutBytes: 1_048_576,
      });
      if (response instanceof Error) {
        throw response;
      }
      return response;
    },
  };
  const { getInitializer } = rehearsalPlane({ ...inputs, recordRehearsalDetails: true });
  // Sign-in and an unfinished Job need only the required Job read.
  assert.deepEqual(await rehearsalPlane(inputs).getInitializer(), { job, observation });
  job.status.conditions = [];
  assert.deepEqual(await getInitializer(), { job, observation });
  job.status.conditions = [complete];
  assert.equal(reads, 0);
  assert.deepEqual(await getInitializer(), {
    job,
    observation: { ...observation, containerTimings: { podUID, ...times } },
  });
  assert.equal(reads, 1);

  // Bad or unavailable timing evidence leaves the original Job and observation intact.
  const failed = {
    exitCode: 1,
    signal: null,
    timedOut: false,
    interrupted: false,
    spawned: true,
    terminationFailed: false,
  };
  const withMetadata = (change: Partial<typeof metadata>) => [
    { metadata: { ...metadata, ...change }, status },
  ];
  const withStatus = (change: Partial<typeof status>) => [
    { metadata, status: { ...status, ...change } },
  ];
  for (const invalid of [
    [],
    [pod, pod],
    withMetadata({ ownerReferences: [{ ...owner, uid: randomUUID() }] }),
    withMetadata({ ownerReferences: [{ ...owner, controller: false }] }),
    withMetadata({ ownerReferences: [owner, { ...owner, uid: randomUUID() }] }),
    withMetadata({ uid: "private" }),
    [{ metadata: { ...metadata, deletionTimestamp: completedAt }, status }],
    withStatus({ phase: "Failed" }),
    withStatus({ initContainerStatuses: [check, check] }),
    withStatus({ containerStatuses: [] }),
    withStatus({ containerStatuses: [{ ...bootstrap, restartCount: 1 }] }),
    withStatus({ containerStatuses: [terminated("bootstrap", { exitCode: 1 })] }),
    // A clock reversal within one container or between two sequential containers
    // makes the interval unusable. Preserve equal bounds and sub-millisecond precision.
    withStatus({
      initContainerStatuses: [
        check,
        terminated("migration", { finishedAt: "2026-03-01T01:00:03.123456788Z" }),
      ],
    }),
    withStatus({
      initContainerStatuses: [
        terminated("installation-check", { finishedAt: "2026-03-01T01:00:03.123456790Z" }),
        migration,
      ],
    }),
    withStatus({
      initContainerStatuses: [
        check,
        terminated("migration", { finishedAt: "2026-02-30T01:00:00Z" }),
      ],
    }),
    "{",
    new FixtureCommandError("unavailable", failed),
    new FixtureCommandError("timeout", {
      ...failed,
      timedOut: true,
      timeoutCleanupConfirmed: true,
    }),
  ]) {
    response = Array.isArray(invalid) ? JSON.stringify({ items: invalid }) : invalid;
    assert.deepEqual(await getInitializer(), { job, observation });
  }
  response = new FixtureCommandError("interrupted", { ...failed, interrupted: true });
  await assert.rejects(getInitializer(), (error) => error === response);
});

test("populated return observations bind Kubernetes times to the initializer and serving Pods", async () => {
  const image = {
    ...controller("a", "b", "c"),
    platform: "linux/amd64",
    manifestDigest: `sha256:${"d".repeat(64)}`,
  };
  const createdAt = "2026-03-01T01:00:00Z";
  const startedAt = "2026-03-01T01:00:02.123456789Z";
  const completedAt = "2026-03-01T01:00:08Z";
  const readyAt = "2026-03-01T01:00:12Z";
  const jobUID: string = randomUUID();
  const marker = "private-diagnostic";
  const job = {
    metadata: { uid: jobUID, creationTimestamp: createdAt },
    status: { startTime: startedAt, completionTime: completedAt, message: marker },
  };
  const secretName = "startup";
  const spec = (component: string) => ({
    nodeName: node,
    serviceAccountName: `openclaw-enterprise-${component}`,
    containers: [
      { name: "sidecar", image: "other" },
      { name: component, image: image.reference },
    ],
    volumes: [
      {
        name: "installation-startup",
        secret: { secretName, items: [{ key: "installation.yaml", path: "installation.yaml" }] },
      },
    ],
  });
  const items = ["worker", "api"].map((component) => ({
    metadata: {
      name: `${component}-pod`,
      uid: randomUUID(),
      labels: { "app.kubernetes.io/component": component },
      creationTimestamp: component === "api" ? completedAt : "2026-02-30T01:00:00Z",
    },
    spec: spec(component),
    status: {
      phase: "Running",
      podIP: component === "api" ? "10.0.0.1" : "10.0.0.2",
      containerStatuses: [
        { name: "sidecar", imageID: "other", ready: true, state: { running: { startedAt } } },
        {
          name: component,
          imageID: image.manifestDigest,
          containerID: `containerd://${component}`,
          ready: true,
          state: { running: { startedAt: component === "api" ? "2026-03-01T01:00:10Z" : marker } },
        },
      ],
      conditions: [
        { type: "ContainersReady", status: "True", lastTransitionTime: startedAt },
        {
          type: "Ready",
          status: component === "api" ? "True" : "False",
          lastTransitionTime: readyAt,
        },
      ],
    },
  }));
  const phasesMs = {
    modules: 100,
    configuration: 20,
    database: 10,
    identity: 4,
    computePreflight: 1,
    authentication: 2,
    controller: 3,
    routes: 30,
    ready: 18,
    listen: 0,
  };
  const listening = {
    severity: "INFO",
    service: "occ-api",
    time: readyAt,
    event: "listening",
    host: marker,
    port: 8080,
    startupMs: 189,
    phasesMs: { ...phasesMs, [marker]: 6 },
  };
  const line = JSON.stringify(listening);
  const apiPod = items[1];
  assert.ok(apiPod);
  let logs: string | Error = `{"event":"other","message":"${marker}"}\n${line}\n`;
  let after: unknown = apiPod;
  const diagnostics: string[] = [];
  let limitedResponse: string | undefined;
  const inputs: Parameters<typeof rehearsalPlane>[0] = {
    release,
    namespace,
    kubeconfig: "fixture",
    context: "fixture",
    localCluster: { node, nodeUID: "node-uid", runningConfigDigest: async () => undefined },
    kube: async (_get, resource) => {
      if (resource === `job/${release}-initialization`) {
        return JSON.stringify(job);
      }
      assert.equal(resource, "pods");
      return JSON.stringify({ items });
    },
    get: async (resource) => {
      if (resource === `node/${node}`) {
        return {
          metadata: { uid: "node-uid" },
          status: { nodeInfo: { operatingSystem: "linux", architecture: "amd64" } },
        };
      }
      const metadata = { uid: resource, labels: { "app.kubernetes.io/instance": release } };
      if (resource.startsWith("deployment/")) {
        const component = resource.slice("deployment/openclaw-enterprise-".length);
        return { metadata, spec: { replicas: 1, template: { spec: spec(component) } } };
      }
      assert.ok(resource.startsWith("serviceaccount/"));
      return { metadata };
    },
    run: async (command, args, options) => {
      if (args.includes("exec")) {
        return "fixture-db";
      }
      assert.equal(command, "kubectl");
      assert.deepEqual(args.slice(0, 3), [
        "--kubeconfig=fixture",
        "--context=fixture",
        `--namespace=${namespace}`,
      ]);
      assert.ok(options?.protectedInput);
      assert.ok(options.timeout && options.timeout > 0 && options.timeout < 120_000);
      assert.equal(options.maxStdoutBytes, 1_048_576);
      const operation = args[3];
      assert.ok(operation);
      diagnostics.push(operation);
      assert.equal(args[4], "pod/api-pod");
      if (operation === "logs") {
        assert.equal(args[args.indexOf("-c") + 1], "api");
        if (logs instanceof Error) {
          throw logs;
        }
        if (limitedResponse !== undefined) {
          const limited = args.some((arg) => arg.startsWith("--limit-bytes"));
          return runFixtureCommand(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
            ...options,
            input: limited ? limitedResponse : logs,
          });
        }
        return logs;
      }
      assert.equal(operation, "get");
      if (after instanceof Error) {
        throw after;
      }
      return JSON.stringify(after);
    },
  };
  const plane = rehearsalPlane({ ...inputs, recordRehearsalDetails: true });
  assert.deepEqual((await plane.getInitializer()).observation, {
    uid: jobUID,
    createdAt,
    startedAt,
    completedAt,
  });
  // A same-name successor owns its own times. Omit malformed or unbound evidence.
  job.metadata.uid = randomUUID();
  job.status.completionTime = marker;
  const successor = (await plane.getInitializer()).observation;
  assert.equal(successor?.uid, job.metadata.uid);
  assert.equal(successor?.completedAt, undefined);
  job.metadata.uid = marker;
  assert.equal((await plane.getInitializer()).observation, undefined);

  const [api, worker] = await plane.controlPlane(image, "fixture-db", secretName);
  assert.equal(api?.uid, items[1]?.metadata.uid);
  assert.equal(api?.createdAt, completedAt);
  assert.equal(api?.containerStartedAt, "2026-03-01T01:00:10Z");
  assert.equal(api?.readyTransitionAt, readyAt);
  assert.equal(worker?.uid, items[0]?.metadata.uid);
  assert.equal(worker?.createdAt, undefined);
  assert.equal(worker?.containerStartedAt, undefined);
  assert.equal(worker?.readyTransitionAt, undefined);
  assert.deepEqual(api?.apiStartup, { startupMs: 189, phasesMs });
  assert.ok(worker && !("apiStartup" in worker));
  assert.deepEqual(diagnostics, ["logs", "get"]);
  assert.ok(!JSON.stringify([successor, api, worker]).includes(marker));

  // A Pod or API container replacement during the log read invalidates the attribution.
  const observe = () => plane.controlPlane(image, "fixture-db", secretName);
  const unmeasured = async () => {
    const [observed] = await observe();
    assert.equal(observed?.readyTransitionAt, readyAt);
    assert.equal(observed?.apiStartup, undefined);
  };
  after = { ...apiPod, metadata: { ...apiPod.metadata, uid: randomUUID() } };
  await unmeasured();
  for (const change of [
    { containerID: "containerd://replacement" },
    { state: { terminated: { exitCode: 0 } } },
  ]) {
    after = {
      ...apiPod,
      status: {
        ...apiPod.status,
        containerStatuses: apiPod.status.containerStatuses.map((status) =>
          status.name === "api" ? { ...status, ...change } : status,
        ),
      },
    };
    await unmeasured();
  }
  after = null;
  await unmeasured();
  after = apiPod;

  // A server byte limit can stop one byte short, at a complete line before a second event.
  // Pass the selected response through the real command capture.
  limitedResponse = `${line}\n`.padEnd(1_048_575, "\n");
  logs = `${limitedResponse}${line}\n`;
  await unmeasured();
  // Even a unique event is unavailable if the full response exceeds local capture.
  logs = `${limitedResponse}\n\n`;
  await unmeasured();
  logs = `${limitedResponse}\n`;
  assert.deepEqual((await observe())[0]?.apiStartup, { startupMs: 189, phasesMs });
  limitedResponse = undefined;

  for (const invalid of [
    "",
    `{"service":"occ-api","event":"listening"}\n`,
    `${line}\n${line}\n`,
    `{"service":"occ-api","service":"other","event":"listening"}\n${line}\n`,
    `${line}\n{"service":"occ-api","event":"listening","event":"other"}\n`,
    line.replace('"startupMs":189', '"startupMs":200,"startupMs":189'),
    `${line}\n{"event":`,
    JSON.stringify({ ...listening, service: "other" }),
    JSON.stringify({ ...listening, event: "other" }),
    JSON.stringify({ ...listening, startupMs: marker }),
    JSON.stringify({ ...listening, startupMs: 1.5 }),
    JSON.stringify({ ...listening, phasesMs: { ...phasesMs, ready: -1 } }),
    JSON.stringify({ ...listening, phasesMs: { [marker]: 1 } }),
  ]) {
    logs = invalid;
    await unmeasured();
  }

  // Only a settled read failure can be treated as missing data. Cleanup still owns an
  // interrupted command or an uncertain timeout, including during the identity recheck.
  const failed = {
    exitCode: 1,
    signal: null,
    timedOut: false,
    interrupted: false,
    spawned: true,
    terminationFailed: false,
  };
  logs = new FixtureCommandError("protected read failed", failed);
  await unmeasured();
  logs = new FixtureCommandError("timeout", {
    ...failed,
    timedOut: true,
    timeoutCleanupConfirmed: true,
  });
  await unmeasured();
  logs = new FixtureCommandError("interrupted", { ...failed, interrupted: true });
  await assert.rejects(observe(), (error) => error === logs);
  logs = `${line}\n`;
  after = new FixtureCommandError("protected read failed", failed);
  await unmeasured();
  after = new FixtureCommandError("timeout", { ...failed, exitCode: null, timedOut: true });
  await assert.rejects(observe(), (error) => error === after);

  // The sign-in fixture compares its existing control-plane snapshots.
  diagnostics.length = 0;
  const [signin] = await rehearsalPlane(inputs).controlPlane(image, "fixture-db", secretName);
  assert.ok(signin && !("readyTransitionAt" in signin) && !("apiStartup" in signin));
  assert.deepEqual(diagnostics, []);
});

function rehearsalRequest(port: number, ca: string, key: string, ...otherSecrets: string[]) {
  return createProductionTuiRequest({
    baseURL: `https://localhost:${port}`,
    ca,
    serviceKey: () => key,
    secrets: [key, ...otherSecrets],
  });
}

test(
  "rehearsal TLS requests reject malformed and interrupted responses without exposing bytes",
  { timeout: 10_000 },
  async (t) => {
    const tls = await harnessTlsFixture(t);
    const secret = `fixture-service-key-${randomUUID()}`;
    const privateBytes = `private-response-${randomUUID()}`;
    const receivedKeys: (string | string[] | undefined)[] = [];
    const server = createServer(tls, (incoming, response) => {
      receivedKeys.push(incoming.headers["x-api-key"]);
      switch (incoming.url) {
        case "/ok":
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: { id: "installation-fixture" } }));
          return;
        case "/denied":
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "unauthorized" }));
          return;
        case "/malformed":
          response.writeHead(502, { "content-type": "text/plain" });
          response.end(`upstream failed: ${privateBytes}`);
          return;
        case "/leaked":
          response.end(JSON.stringify({ leaked: secret }));
          return;
        case "/interrupted":
          response.writeHead(200, { "content-length": 10_000 });
          response.write(privateBytes);
          setImmediate(() => response.destroy());
          return;
        default:
          incoming.socket.destroy();
      }
    });
    const port = await listen(t, server);
    const request = rehearsalRequest(port, tls.caBundle, secret);
    // These responses prove transport and parsing only; real OCC proves authentication.
    const accepted = await request("GET", "/ok");
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.body, { data: { id: "installation-fixture" } });
    const denied = await request("GET", "/denied", undefined, { authenticated: false });
    assert.equal(denied.status, 401);
    assert.deepEqual(denied.body, { error: "unauthorized" });
    assert.deepEqual(receivedKeys, [secret, undefined]);
    // A proxy failure must settle the request rather than escape its Promise or hang it.
    for (const [path, message] of [
      ["/malformed", "API response was not valid JSON"],
      ["/leaked", "API response leaked a protected credential"],
      ["/interrupted", "API response was interrupted"],
      ["/disconnected", "API request failed"],
    ] as const) {
      await assert.rejects(request("GET", path), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, message);
        assert.ok(!inspect(error).includes(secret));
        assert.ok(!inspect(error).includes(privateBytes));
        return true;
      });
    }
  },
);

// Fields these tests read from live observations and saved checkpoints.
// A killed runner can leave a partial snapshot with no final result.
type AvailabilitySnapshot = {
  schemaVersion: number;
  upgradeSucceeded: boolean | null;
  complete: boolean;
  nominalIntervalMs: number;
  intervalAfterResponseMs: number | null;
  throughOffsetMs: number;
  maxStartGapMs: number;
  tailGapMs: number;
  guardedResume?: { startOffsetMs: number; endOffsetMs?: number };
  cadence: {
    scheduledSlots: number;
    probedSlots: number;
    unprobedSlots: number;
    complete: boolean;
    endOffsetMs: number;
  } | null;
  responseSummary: { successful: number; unsuccessful: number };
  samples: {
    phase: string;
    outcome: string;
    status?: number;
    startedAt: string;
    finishedAt: string;
    requestId?: string;
    upstreamSocketReused?: boolean;
    elapsedMs: number;
    gapMs: number | null;
    startGapMs: number | null;
    scheduledSlot: number | null;
    scheduleDelayMs: number | null;
  }[];
};

function sampleResults({ samples }: AvailabilitySnapshot) {
  return samples.map(({ phase, outcome, status }) => [phase, outcome, status]);
}

async function readAvailability(path: string): Promise<AvailabilitySnapshot> {
  return JSON.parse(await readFile(path, "utf8"));
}

test(
  "upgrade availability observations retain failures and gaps without overlapping TLS requests",
  { timeout: 20_000 },
  async (t) => {
    const tls = await harnessTlsFixture(t);
    const key = `fixture-service-key-${randomUUID()}`;
    const privateBytes = `private-response-${randomUUID()}`;
    const requestId = `req_${randomUUID()}`;
    const protectedMarker = "facefeed";
    const protectedId = "req_facefeed-0000-4000-8000-000000000000";
    const otherRequestId = `req_${randomUUID()}`;
    const observedRequests: {
      method: string | undefined;
      path: string | undefined;
      key: unknown;
    }[] = [];
    let active = 0;
    let peakActive = 0;
    const timedOut = Promise.withResolvers<void>();
    const server = createServer(tls, (incoming, response) => {
      observedRequests.push({
        method: incoming.method,
        path: incoming.url,
        key: incoming.headers["x-api-key"],
      });
      active++;
      peakActive = Math.max(peakActive, active);
      response.once("close", () => {
        active--;
      });
      response.setHeader("x-request-id", requestId);
      response.setHeader("x-private-fixture", privateBytes);
      response.setHeader("x-oce-rehearsal-upstream-reused", "1");
      switch (observedRequests.length) {
        case 1:
          response.end(
            JSON.stringify({ data: { id: "original-installation" }, meta: { requestId } }),
          );
          return;
        case 2:
          response.end(JSON.stringify({ data: { id: "other-installation" }, meta: { requestId } }));
          return;
        case 3:
          response.end(JSON.stringify({ data: { name: privateBytes } }));
          return;
        case 4:
          response.writeHead(503);
          response.end(JSON.stringify({ error: privateBytes }));
          return;
        case 5:
          // Match the rehearsal proxy's response when its upstream connection fails.
          response.writeHead(502);
          response.end("Bad Gateway\n");
          return;
        case 6:
          incoming.socket.destroy();
          return;
        case 7:
          // JSON escaping hides a protected substring until the request ID is decoded.
          response.setHeader("x-request-id", protectedId);
          response.end(
            JSON.stringify({
              data: { id: "original-installation" },
              meta: { requestId: protectedId },
            }).replace(protectedMarker, "\\u0066acefeed"),
          );
          return;
        case 8: {
          // A response that keeps arriving must still hit the total request deadline.
          response.writeHead(200);
          response.write(" ");
          const timer = setInterval(() => response.write(" "), 50);
          response.once("close", () => {
            clearInterval(timer);
            timedOut.resolve();
          });
          return;
        }
        default:
          response.end(
            JSON.stringify({
              data: { id: "original-installation" },
              meta: { requestId: otherRequestId },
            }),
          );
      }
    });
    const port = await listen(t, server);
    const rawRequest = rehearsalRequest(port, tls.caBundle, key, protectedMarker);
    let actionStarted = false;
    const actionStartedAtRequest: boolean[] = [];
    // The action ends with the deadline request (case 8). That request returns to the
    // helper only once the server has seen it close too, and the action settles right
    // then, so the helper stops observing before it could start another request.
    const deadlineEnded = Promise.withResolvers<void>();
    const request = async (...args: Parameters<typeof rawRequest>) => {
      actionStartedAtRequest.push(actionStarted);
      if (actionStartedAtRequest.length !== 8) {
        return await rawRequest(...args);
      }
      try {
        return await rawRequest(...args);
      } finally {
        await timedOut.promise;
        deadlineEnded.resolve();
      }
    };
    let evidence: AvailabilitySnapshot | undefined;
    let diagnostic: string | undefined;
    // Exercise the real HTTPS helper while the action succeeds despite failed
    // observations. Measurement must not introduce a new availability gate.
    const directory = await temporaryDirectory(t, "oce-availability-");
    const result = await measureUpgradeAvailability(
      request,
      "original-installation",
      directory,
      async () => {
        actionStarted = true;
        await deadlineEnded.promise;
        return "upgrade completed";
      },
      async (details) => {
        evidence = details as AvailabilitySnapshot;
        diagnostic = upgradeRehearsalDiagnostic(
          "Forward upgrade API availability observations",
          details,
        );
      },
    );
    assert.equal(result, "upgrade completed");
    assert.ok(evidence);
    assert.equal(evidence.upgradeSucceeded, true);
    const snapshot = await readFile(join(directory, "forward-api-availability.json"), "utf8");
    assert.ok(!snapshot.includes(protectedMarker));
    assert.ok(!JSON.stringify(evidence).includes(protectedMarker));
    assert.deepEqual(JSON.parse(snapshot), JSON.parse(JSON.stringify(evidence)));
    assert.deepEqual(sampleResults(evidence), [
      ["before", "ok", 200],
      ["during", "wrong-installation", 200],
      ["during", "invalid-response", 200],
      ["during", "http-error", 503],
      ["during", "http-error", 502],
      ["during", "request-error", undefined],
      ["during", "ok", 200],
      ["during", "timeout", 200],
      ["after", "ok", 200],
    ]);
    assert.deepEqual(actionStartedAtRequest, [
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    assert.equal(evidence.responseSummary.successful, 3);
    assert.equal(evidence.responseSummary.unsuccessful, 6);
    assert.equal(evidence.samples[0]?.requestId, requestId);
    // The diagnostic publishes only aggregate measurements, even when the
    // private receipt contains a validated request ID.
    assert.ok(diagnostic);
    assert.match(
      diagnostic,
      /^OBSERVED Forward upgrade API availability observations \(action \d+ ms, requests 3 successful \/ 6 unsuccessful, unsuccessful before first success 0, after last success 0, longest gap between successful samples \d+ ms, unprobed slots \d+\)$/u,
    );
    assert.ok(evidence.samples.slice(1).every((sample) => !("requestId" in sample)));
    assert.equal(evidence.samples[0]?.upstreamSocketReused, true);
    assert.ok(evidence.samples.slice(1).every((sample) => !("upstreamSocketReused" in sample)));
    assert.equal(evidence.samples[0]?.gapMs, null);
    for (const sample of evidence.samples) {
      assert.ok(Number.isFinite(Date.parse(sample.startedAt)));
      assert.ok(Date.parse(sample.finishedAt) >= Date.parse(sample.startedAt));
      assert.ok(sample.elapsedMs >= 0);
    }
    assert.ok((evidence.samples[7]?.elapsedMs ?? 0) >= 4_900);
    assert.equal(evidence.schemaVersion, 2, "receipt must identify the nominal-cadence contract");
    assert.equal(evidence.intervalAfterResponseMs, null);
    assert.equal(evidence.nominalIntervalMs, 1_000);
    assert.equal(evidence.complete, true);
    assert.ok(evidence.cadence);
    assert.equal(evidence.cadence.complete, true);
    assert.equal(evidence.cadence.probedSlots, 7);
    assert.ok(
      evidence.cadence.unprobedSlots >= 4,
      "the five-second request leaves nominal slots unprobed",
    );
    assert.equal(
      evidence.cadence.scheduledSlots,
      evidence.cadence.probedSlots + evidence.cadence.unprobedSlots,
    );
    assert.equal(evidence.samples[0]?.scheduledSlot, null);
    assert.equal(evidence.samples[8]?.scheduledSlot, null);
    const during = evidence.samples.slice(1, 8);
    assert.ok(
      during.every(
        ({ scheduledSlot, scheduleDelayMs }) =>
          scheduledSlot !== null &&
          scheduleDelayMs !== null &&
          scheduleDelayMs >= 0 &&
          scheduleDelayMs < 1_000,
      ),
    );
    assert.ok(
      during.slice(1).every(({ startGapMs }) => startGapMs !== null && startGapMs >= 1_000),
    );
    assert.ok(
      (evidence.samples[8]?.startGapMs ?? 0) >= 4_900,
      "the final in-flight request must remain visible in the start-to-start gap",
    );
    assert.ok(evidence.maxStartGapMs >= 4_900);
    assert.ok(evidence.tailGapMs >= 0);
    assert.equal(peakActive, 1);
    assert.equal(active, 0);
    assert.ok(
      observedRequests.every(
        (item) => item.method === "GET" && item.path === "/installation" && item.key === key,
      ),
    );
    assert.ok(!JSON.stringify(evidence).includes(key));
    assert.ok(!JSON.stringify(evidence).includes(privateBytes));
  },
);

test("upgrade rehearsal diagnostics include elapsed time and preserve phase dispositions", () => {
  assert.equal(
    upgradeRehearsalDiagnostic("Pending", {
      cadence: null,
      responseSummary: { successful: 1, unsuccessful: 0, maxSuccessfulResponseIntervalMs: null },
    }),
    "OBSERVED Pending (action unknown, requests 1 successful / 0 unsuccessful, unsuccessful before first success unknown, after last success unknown, longest gap between successful samples unknown, unprobed slots unknown)",
  );
  assert.equal(upgradeRehearsalDiagnostic("Untimed phase", {}), "PASS Untimed phase");
  assert.equal(
    upgradeRehearsalDiagnostic("Timed phase", { elapsedMs: 0 }),
    "PASS Timed phase (0 ms)",
  );
  assert.equal(
    upgradeRehearsalDiagnostic("Timed phase", { disposition: "FAIL", elapsedMs: 25 }),
    "FAIL Timed phase (25 ms)",
  );
});

test("upgrade diagnostics distinguish a failed final read with the same totals and longest gap", async (t) => {
  const directory = await temporaryDirectory(t, "oce-availability-final-");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  // Moving one failure to the final read leaves the other reported measurements unchanged.
  for (const { statuses, after } of [
    { statuses: [200, 503, 200, 503, 200], after: 0 },
    { statuses: [200, 503, 200, 200, 503], after: 1 },
  ]) {
    let index = 0;
    const settled = Promise.withResolvers<string>();
    let diagnostic: string | undefined;
    const result = await measureUpgradeAvailability(
      async () => {
        const status = statuses[index++];
        assert.ok(status !== undefined);
        now += 1_000;
        if (index === statuses.length - 1) {
          settled.resolve("complete");
        }
        return { status, body: { data: { id: "original-installation" } } };
      },
      "original-installation",
      directory,
      () => settled.promise,
      async (details) => {
        diagnostic = upgradeRehearsalDiagnostic(
          "Forward upgrade API availability observations",
          details,
        );
      },
    );
    assert.equal(result, "complete");
    const saved = await readAvailability(join(directory, "forward-api-availability.json"));
    assert.deepEqual(
      saved.samples.map(({ status }) => status),
      statuses,
    );
    assert.equal(
      diagnostic,
      "OBSERVED Forward upgrade API availability observations (action 3000 ms, requests 3 successful / 2 unsuccessful, " +
        `unsuccessful before first success 0, after last success ${after}, ` +
        "longest gap between successful samples 2000 ms, unprobed slots 1)",
    );
  }
});

test("upgrade availability accounts for stalled slots and final tails on a monotonic clock", async (t) => {
  const directory = await temporaryDirectory(t, "oce-availability-clock-");
  let now = 100;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["Date"], now: 30_000 });
  const resumed = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<string>();
  let diagnostic: string | undefined;
  let requests = 0;
  // Synthetic time is limited to scheduler arithmetic. The adjacent TLS test
  // owns transport deadlines and serialization. No fake replaces that proof.
  const result = await measureUpgradeAvailability(
    async () => {
      requests++;
      switch (requests) {
        case 1:
          now = 110;
          break;
        case 2:
          // Slots 2 and 3 pass while the first during request is in flight.
          now = 4_610;
          t.mock.timers.setTime(1_000);
          resumed.resolve();
          return { status: 503, body: { error: "Service unavailable" } };
        case 3:
          now = 5_610;
          settled.resolve("complete");
          break;
        case 4:
          now = 6_010;
          break;
        default:
          assert.fail("missed slots must not trigger catch-up requests");
      }
      return { status: 200, body: { data: { id: "original-installation" } } };
    },
    "original-installation",
    directory,
    async (measureGuardedResume) => {
      // Synchronous action work delays admission past slot 0.
      now = 1_360;
      await measureGuardedResume(() => resumed.promise);
      return settled.promise;
    },
    async () => {},
  );
  assert.equal(result, "complete");
  const controllerPath = join(directory, "forward-api-availability.json");
  const controllerBytes = await readFile(controllerPath);
  const evidence: AvailabilitySnapshot = JSON.parse(controllerBytes.toString("utf8"));
  assert.deepEqual(evidence.cadence, {
    startOffsetMs: 10,
    endOffsetMs: 5_510,
    complete: true,
    scheduledSlots: 6,
    probedSlots: 2,
    unprobedSlots: 4,
  });
  assert.deepEqual(evidence.guardedResume, { startOffsetMs: 1_260, endOffsetMs: 4_510 });
  assert.deepEqual(
    evidence.samples.map(({ scheduledSlot, scheduleDelayMs, startGapMs, gapMs }) => [
      scheduledSlot,
      scheduleDelayMs,
      startGapMs,
      gapMs,
    ]),
    [
      [null, null, null, null],
      [1, 250, 1_260, 1_250],
      [4, 500, 3_250, 0],
      [null, null, 1_000, 0],
    ],
  );
  assert.equal(evidence.maxStartGapMs, 3_250);
  assert.equal(evidence.tailGapMs, 400);
  assert.equal(evidence.throughOffsetMs, 5_910);
  assert.equal(evidence.complete, true);
  const stalled = evidence.samples[1];
  assert.ok(stalled && stalled.finishedAt < stalled.startedAt);
  assert.equal(stalled.elapsedMs, 3_250);
  // The longest interval spans the 503 and a backward jump in wall-clock time.
  assert.deepEqual(evidence.responseSummary, {
    successful: 3,
    unsuccessful: 1,
    unsuccessfulBeforeFirstSuccess: 0,
    unsuccessfulAfterLastSuccess: 0,
    maxSuccessfulResponseIntervalMs: 5_500,
  });

  // Even zero elapsed time has the initial opportunity. The closed endpoint
  // includes a slot exactly at settlement; neither may create a fake sample.
  const failure = new Error("synchronous failure");
  const runtimeReceiptName = "runtime-api-availability.json";
  const runtimePath = join(directory, runtimeReceiptName);
  for (const duration of [0, 1_000]) {
    const statuses = duration === 0 ? [503, 503] : [503, 200];
    await assert.rejects(
      measureUpgradeAvailability(
        async () => {
          const status = statuses.shift();
          assert.ok(status !== undefined);
          return { status, body: { data: { id: "original-installation" } } };
        },
        "original-installation",
        directory,
        () => {
          now += duration;
          throw failure;
        },
        async (details) => {
          diagnostic = upgradeRehearsalDiagnostic(
            "Runtime interruption and resume API availability observations",
            details,
          );
        },
        runtimeReceiptName,
      ),
      (error: unknown) => error === failure,
    );
    assert.deepEqual(await readFile(controllerPath), controllerBytes);
    const failed = await readAvailability(runtimePath);
    assert.ok(!("guardedResume" in failed));
    assert.ok(failed.cadence);
    assert.equal(failed.cadence.scheduledSlots, duration === 0 ? 1 : 2);
    assert.equal(failed.cadence.unprobedSlots, failed.cadence.scheduledSlots);
    assert.equal(failed.cadence.probedSlots, 0);
    assert.deepEqual(
      failed.samples.map(({ phase }) => phase),
      ["before", "after"],
    );
    assert.deepEqual(failed.responseSummary, {
      successful: duration === 0 ? 0 : 1,
      unsuccessful: duration === 0 ? 2 : 1,
      unsuccessfulBeforeFirstSuccess: duration === 0 ? null : 1,
      unsuccessfulAfterLastSuccess: duration === 0 ? null : 0,
      maxSuccessfulResponseIntervalMs: null,
    });
    assert.equal(
      diagnostic,
      "OBSERVED Runtime interruption and resume API availability observations " +
        (duration === 0
          ? "(action 0 ms, requests 0 successful / 2 unsuccessful, " +
            "unsuccessful before first success n/a, after last success n/a, " +
            "longest gap between successful samples unknown, unprobed slots 1)"
          : "(action 1000 ms, requests 1 successful / 1 unsuccessful, " +
            "unsuccessful before first success 1, after last success 0, " +
            "longest gap between successful samples unknown, unprobed slots 2)"),
    );
  }

  // A failed return retains its outage observation and leaves both earlier
  // receipts intact, even when the final authenticated read succeeds.
  const runtimeBytes = await readFile(runtimePath);
  const restoreFailure = new Error("archive restore failed");
  const responses = [
    { status: 200, durationMs: 100 },
    { status: 503, durationMs: 199.75 },
    { status: 200, durationMs: 300.5 },
  ];
  let returnPhaseRecord: object | undefined;
  await assert.rejects(
    measureUpgradeAvailability(
      async () => {
        const response = responses.shift();
        assert.ok(response);
        const { status, durationMs } = response;
        now += durationMs;
        return { status, body: { data: { id: "original-installation" } } };
      },
      "original-installation",
      directory,
      async () => {
        throw restoreFailure;
      },
      async (details) => {
        returnPhaseRecord = details;
      },
      "return-api-availability.json",
    ),
    (error: unknown) => error === restoreFailure,
  );
  const returnEvidence = await readAvailability(join(directory, "return-api-availability.json"));
  assert.deepEqual(returnPhaseRecord, returnEvidence);
  assert.equal(returnEvidence.complete, true);
  assert.equal(returnEvidence.upgradeSucceeded, false);
  assert.ok(!("guardedResume" in returnEvidence));
  assert.deepEqual(sampleResults(returnEvidence), [
    ["before", "ok", 200],
    ["during", "http-error", 503],
    ["after", "ok", 200],
  ]);
  assert.deepEqual(returnEvidence.responseSummary, {
    successful: 2,
    unsuccessful: 1,
    unsuccessfulBeforeFirstSuccess: 0,
    unsuccessfulAfterLastSuccess: 0,
    maxSuccessfulResponseIntervalMs: 501,
  });

  assert.deepEqual(await readFile(controllerPath), controllerBytes);
  assert.deepEqual(await readFile(runtimePath), runtimeBytes);

  const resumeFailure = new Error("guarded resume failed");
  await assert.rejects(
    measureUpgradeAvailability(
      async () => ({ status: 200, body: { data: { id: "original-installation" } } }),
      "original-installation",
      directory,
      async (measureGuardedResume) => {
        now += 20;
        try {
          await measureGuardedResume(async () => {
            now += 50;
            throw resumeFailure;
          });
        } finally {
          now += 10;
        }
      },
      async () => {},
    ),
    (error: unknown) => error === resumeFailure,
  );
  const failedResumeEvidence = await readAvailability(controllerPath);
  assert.equal(failedResumeEvidence.upgradeSucceeded, false);
  assert.deepEqual(failedResumeEvidence.guardedResume, { startOffsetMs: 20, endOffsetMs: 70 });
  assert.equal(failedResumeEvidence.cadence?.endOffsetMs, 80);
});

type RehearsalFixture = CleanupRegistrar & Pick<TestContext, "signal" | "diagnostic">;

function rehearsalFixture(t: RehearsalFixture, cleanup: AsyncDisposableStack): RehearsalFixture {
  return {
    signal: t.signal,
    diagnostic: (message) => t.diagnostic(message),
    after: (release) => cleanup.defer(release),
  };
}

function fixtureFailures(error: unknown): unknown[] {
  return error instanceof SuppressedError
    ? [...fixtureFailures(error.suppressed), ...fixtureFailures(error.error)]
    : [error];
}

// A timeout can start after hooks while setup is still acquiring resources. Let
// the body unwind its own acquisitions, and join that same work on cancellation.
function withRehearsalFixture(run: (t: RehearsalFixture) => Promise<void>) {
  return (t: TestContext) => {
    const scenario = (async () => {
      await using cleanup = new AsyncDisposableStack();
      await run(rehearsalFixture(t, cleanup));
    })().catch((error: unknown) => {
      if (!(error instanceof SuppressedError)) {
        throw error;
      }
      const errors = fixtureFailures(error);
      throw new AggregateError(errors, errors.map(String).join("\n"), { cause: errors[0] });
    });
    t.after(async () => {
      if (t.signal.aborted) {
        // The runner ignores hook failures after a timeout. Keep cleanup failures visible.
        await within(scenario, "waiting for rehearsal fixture cleanup").catch((error) => {
          t.diagnostic(String(error));
          throw error;
        });
      }
    });
    return scenario;
  };
}

type SignalScope = "process" | "group";

// Empty PID text converts to zero, which would signal the whole current group.
function signalTarget(value: number | string | undefined, scope: SignalScope) {
  const pid = Number(value);
  assert.ok(
    String(pid) === String(value) && Number.isInteger(pid) && pid > 1 && pid <= 0x7fff_ffff,
    "invalid rehearsal fixture PID",
  );
  assert.notEqual(pid, process.pid, "refusing to signal the test runner");
  return scope === "group" ? -pid : pid;
}

function killIfPresent(target: number) {
  try {
    process.kill(target, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

async function waitWhileActive<T>(signal: AbortSignal, result: Promise<T>) {
  await Promise.race([result, aborted(signal, result)]);
  signal.throwIfAborted();
  return result;
}

async function startRunner(
  t: RehearsalFixture,
  fixture: string,
  source: string,
  scope: SignalScope,
  flags: string[] = [],
) {
  t.signal.throwIfAborted();
  await writeFile(fixture, source);
  t.signal.throwIfAborted();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const detached = scope === "group";
  const child = spawn(process.execPath, [...flags, fixture], { detached, stdio: "ignore", env });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const running = () => child.exitCode === null && child.signalCode === null;
  t.after(async () => {
    try {
      // A detached runner's group can outlive its leader.
      if (child.pid !== undefined && (detached || running())) {
        killIfPresent(signalTarget(child.pid, scope));
      }
    } catch (error) {
      t.diagnostic(`Failed to stop runner ${child.pid}, still waiting for close. ${String(error)}`);
      throw error;
    } finally {
      await closed;
    }
  });
  // An unsuccessful spawn emits error before close. Report it immediately, but
  // leave the real close event as the cleanup barrier.
  await onceEvent(child, "spawn");
  const target = signalTarget(child.pid, scope);
  return {
    signal(name: NodeJS.Signals) {
      t.signal.throwIfAborted();
      assert.ok(running(), "rehearsal runner exited before interruption");
      process.kill(target, name);
    },
    wait: () => waitWhileActive(t.signal, closed),
  };
}

function fixtureModule(name: string) {
  return JSON.stringify(new URL(`../helpers/${name}.ts`, import.meta.url).href);
}

test(
  "upgrade availability retains incomplete observations when its process is killed",
  { timeout: 20_000 },
  withRehearsalFixture(async (t) => {
    const directory = await temporaryDirectory(t, "oce-availability-interrupted-");
    t.signal.throwIfAborted();
    const tls = await harnessTlsFixture(t);
    t.signal.throwIfAborted();
    const key = `fixture-service-key-${randomUUID()}`;
    const privateBytes = `private-response-${randomUUID()}`;
    const inFlight = Promise.withResolvers<void>();
    const requests: [string | undefined, string | undefined, boolean][] = [];
    const server = createServer(tls, (incoming, response) => {
      requests.push([incoming.method, incoming.url, incoming.headers["x-api-key"] === key]);
      if (requests.length === 3) {
        // Kill with a real TLS request in flight. The saved boundary must not
        // imply that this request completed or that its later slots were observed.
        response.writeHead(200);
        response.write(" ");
        inFlight.resolve();
        return;
      }
      const first = requests.length === 1;
      response.writeHead(first ? 200 : 503);
      const body = first ? { data: { id: "original-installation" } } : { error: privateBytes };
      response.end(JSON.stringify(body));
    });
    const port = await listen(t, server);
    const snapshot = join(directory, "forward-api-availability.json");
    const completed = join(directory, "completed");
    const source = `
    import { writeFile } from "node:fs/promises";
    import { createProductionTuiRequest } from ${fixtureModule("production-tui-request")};
    import { measureUpgradeAvailability } from ${fixtureModule("staging-upgrade-return")};
    const request = createProductionTuiRequest({
      baseURL: ${JSON.stringify(`https://localhost:${port}`)},
      ca: ${JSON.stringify(tls.caBundle)},
      serviceKey: () => ${JSON.stringify(key)},
      secrets: [${JSON.stringify(key)}],
    });
    await measureUpgradeAvailability(request, "original-installation", ${JSON.stringify(directory)},
      (measureGuardedResume) => measureGuardedResume(() => new Promise(() => {})),
      () => writeFile(${JSON.stringify(completed)}, "finished"));
  `;
    const runner = await startRunner(t, join(directory, "runner.mjs"), source, "process");
    const earlyClose = runner.wait().then(({ code, signal }) => {
      assert.fail(`runner closed before request three (code ${code}, signal ${signal})`);
    });
    await within(Promise.race([inFlight.promise, earlyClose]), "waiting for request three", 10_000);
    // Each sample attempts its checkpoint before starting another request. A
    // failed write does not stop sampling, so verify the actual file before killing.
    const checkpoint = await readAvailability(snapshot);
    assert.equal(checkpoint.samples.at(-1)?.phase, "during");
    runner.signal("SIGKILL");
    assert.deepEqual(await runner.wait(), { code: null, signal: "SIGKILL" });
    assert.deepEqual(requests, Array(3).fill(["GET", "/installation", true]));
    const retained = await readFile(snapshot, "utf8");
    const persisted: AvailabilitySnapshot = JSON.parse(retained);
    assert.ok(persisted);
    assert.equal(persisted.upgradeSucceeded, null);
    assert.equal(persisted.complete, false);
    assert.ok(persisted.cadence);
    assert.equal(persisted.cadence.complete, false);
    assert.equal(persisted.cadence.probedSlots, 1);
    assert.equal(persisted.throughOffsetMs, checkpoint.throughOffsetMs);
    assert.ok(persisted.guardedResume);
    assert.ok(persisted.guardedResume.startOffsetMs >= 0);
    assert.ok(persisted.guardedResume.startOffsetMs <= checkpoint.throughOffsetMs);
    assert.ok(!("endOffsetMs" in persisted.guardedResume));
    assert.deepEqual(persisted.responseSummary, {
      successful: 1,
      unsuccessful: 1,
      unsuccessfulBeforeFirstSuccess: 0,
      unsuccessfulAfterLastSuccess: 1,
      maxSuccessfulResponseIntervalMs: null,
    });
    assert.deepEqual(persisted.samples, checkpoint.samples);
    assert.deepEqual(sampleResults(persisted), [
      ["before", "ok", 200],
      ["during", "http-error", 503],
    ]);
    assert.ok(persisted.samples[0] && !("requestId" in persisted.samples[0]));
    assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
    await assert.rejects(stat(completed), { code: "ENOENT" });
    assert.ok(!retained.includes(key));
    assert.ok(!retained.includes(privateBytes));
  }),
);

test("upgrade availability preserves action and evidence-write failures", async (t) => {
  const tls = await harnessTlsFixture(t);
  const key = `fixture-service-key-${randomUUID()}`;
  const installationId = "original-installation";
  // Even matching IDs must have the controller-generated UUIDv4 shape.
  const malformedId = "req_00000000-0000-1000-8000-000000000000";
  const validId = `req_${randomUUID()}`;
  let requestId = malformedId;
  let reuseHeader = "1";
  const server = createServer(tls, (_incoming, response) => {
    response.setHeader("x-request-id", requestId);
    response.setHeader("x-oce-rehearsal-upstream-reused", reuseHeader);
    response.end(JSON.stringify({ data: { id: installationId }, meta: { requestId } }));
  });
  const port = await listen(t, server);
  const request = rehearsalRequest(port, tls.caBundle, key);
  const directory = await temporaryDirectory(t, "oce-availability-errors-");
  const measure = measureUpgradeAvailability.bind(null, request, installationId, directory);
  const upgradeFailure = new Error("upgrade fixture failed");
  const recordFailure = new Error("evidence write failed");
  const failRecord = () => Promise.reject(recordFailure);
  let recorded = false;
  // A synchronous action failure must still get a final observation. If the
  // recorder also fails, preserve the original failure as the primary cause.
  await assert.rejects(
    measure(
      () => {
        throw upgradeFailure;
      },
      async (details) => {
        recorded = true;
        const evidence = details as AvailabilitySnapshot;
        assert.equal(evidence.upgradeSucceeded, false);
        assert.equal(evidence.samples.at(-1)?.phase, "after");
        assert.equal(evidence.samples.at(-1)?.outcome, "ok");
        throw recordFailure;
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, upgradeFailure);
      assert.deepEqual(error.errors, [upgradeFailure, recordFailure]);
      return true;
    },
  );
  assert.equal(recorded, true);
  const snapshotPath = join(directory, "forward-api-availability.json");
  const failedSnapshot = await readAvailability(snapshotPath);
  assert.ok(!("guardedResume" in failedSnapshot));
  assert.ok(!JSON.stringify(failedSnapshot).includes(malformedId));
  assert.ok(failedSnapshot.samples.every((sample) => !("upstreamSocketReused" in sample)));
  assert.equal(failedSnapshot.upgradeSucceeded, false);
  assert.equal(failedSnapshot.complete, true);
  assert.ok(failedSnapshot.cadence);
  assert.equal(failedSnapshot.cadence.complete, true);
  assert.equal(failedSnapshot.cadence.probedSlots, 0);
  assert.equal(failedSnapshot.cadence.unprobedSlots, failedSnapshot.cadence.scheduledSlots);
  assert.deepEqual(
    failedSnapshot.samples.map(({ scheduledSlot }) => scheduledSlot),
    [null, null],
  );
  assert.equal(failedSnapshot.samples.at(-1)?.outcome, "ok");

  // An unusable destination fails each checkpoint while the real asynchronous
  // action is still pending. Preserve its failure and avoid an unhandled observer rejection.
  const unavailableDirectory = join(directory, "not-a-directory");
  await writeFile(unavailableDirectory, "occupied");
  for (const succeeded of [false, true]) {
    await assert.rejects(
      measureUpgradeAvailability(
        request,
        installationId,
        unavailableDirectory,
        async () => {
          await delay(100);
          if (!succeeded) {
            throw upgradeFailure;
          }
        },
        failRecord,
      ),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError);
        const evidenceErrors = succeeded ? error.errors : error.errors.slice(1);
        if (!succeeded) {
          assert.equal(error.cause, upgradeFailure);
          assert.equal(error.errors[0], upgradeFailure);
        }
        // Retain one checkpoint failure and the distinct final proof failure.
        assert.equal(evidenceErrors.length, 2);
        assert.equal(evidenceErrors[0].code, "ENOTDIR");
        assert.equal(evidenceErrors[1], recordFailure);
        return true;
      },
    );
  }
  requestId = validId;
  reuseHeader = "0";
  await assert.rejects(
    measure(
      () => Promise.reject(upgradeFailure),
      async () => {},
    ),
    (error: unknown) => error === upgradeFailure,
  );
  const [fresh] = (await readAvailability(snapshotPath)).samples;
  assert.equal(fresh?.requestId, validId);
  assert.equal(fresh?.upstreamSocketReused, false);

  reuseHeader = "true";
  await assert.rejects(
    measure(async () => "complete", failRecord),
    (error) => error === recordFailure,
  );
  const [malformed] = (await readAvailability(snapshotPath)).samples;
  assert.ok(malformed);
  assert.equal(malformed.requestId, validId);
  assert.ok(!("upstreamSocketReused" in malformed));
});

// A group leader must publish its PID before starting work. Creating the entry
// and removing its empty parent compete atomically. Either cleanup sees the PID
// or the late child fails to publish and exits before it can start work.
function publishPid(path: string) {
  return `fs.mkdirSync(${JSON.stringify(path + "/")} + process.pid);`;
}

async function ownCommandGroups(t: CleanupRegistrar, paths: string[]) {
  for (const path of paths.toReversed()) {
    await mkdir(path);
    t.after(async () => {
      try {
        await rmdir(path);
        return;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ENOTEMPTY" && code !== "EEXIST") {
          throw error;
        }
      }
      const entries = await readdir(path);
      assert.equal(entries.length, 1, "expected one rehearsal fixture PID");
      killIfPresent(signalTarget(entries[0], "group"));
    });
  }
}

async function waitForStart(
  t: RehearsalFixture,
  description: string,
  ready: () => Promise<boolean>,
) {
  await waitUntil(
    description,
    () => {
      t.signal.throwIfAborted();
      return ready();
    },
    { timeoutMs: 5_000, intervalMs: 25 },
  );
}

test(
  "timed-out fixture commands reject success and terminate their subprocesses without exposing output",
  { timeout: 15_000 },
  withRehearsalFixture(async (t) => {
    const directory = await temporaryDirectory(t, "oce-timeout-control-");
    const marker = `protected-${randomUUID()}`;
    const parentPID = join(directory, "parent-pid");
    await using commands = new AsyncDisposableStack();
    // runFixtureCommand starts a process group. The descendant inherits it,
    // even if it stalls before executing its first line.
    await ownCommandGroups(rehearsalFixture(t, commands), [parentPID]);
    const ready = join(directory, "ready");
    const terminated = join(directory, "terminated");
    const heartbeat = join(directory, "heartbeat");
    const script = join(directory, "command.cjs");
    const descendant = `
    const fs = require("node:fs");
    let beats = 0;
    fs.writeFileSync(${JSON.stringify(heartbeat)}, String(beats));
    process.on("SIGTERM", () => {});
    process.send("ready");
    setInterval(() => fs.writeFileSync(${JSON.stringify(heartbeat)}, String(++beats)), 100);
  `;
    t.signal.throwIfAborted();
    await writeFile(
      script,
      `
    const fs = require("node:fs");
    const { spawn } = require("node:child_process");
    ${publishPid(parentPID)}
    const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendant)}], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child.on("message", () => fs.writeFileSync(${JSON.stringify(ready)}, "ready"));
    process.stdout.write(${JSON.stringify(marker)});
    process.stderr.write(${JSON.stringify(marker)});
    process.on("SIGTERM", () => {
      fs.writeFileSync(${JSON.stringify(terminated)}, "handled termination");
      process.exit(0);
    });
  `,
    );
    t.signal.throwIfAborted();
    const checkTimeout = assert.rejects(
      runFixtureCommand(process.execPath, [script], { timeout: 2_000, protectedInput: true }),
      (error: Error) => {
        assert.match(error.message, /timed out during a protected fixture operation/u);
        assert.ok(!inspect(error).includes(marker), "timeout diagnostics exposed protected output");
        return true;
      },
    );
    // Cancellation must reach the PID cleanup even if the command timer breaks.
    // The inner scope stops the processes before the outer scope joins the command.
    t.after(async () => {
      if (t.signal.aborted) {
        await checkTimeout;
      }
    });
    await waitWhileActive(t.signal, checkTimeout);
    assert.equal(await readFile(ready, "utf8"), "ready");
    assert.equal(await readFile(terminated, "utf8"), "handled termination");
    // The parent exits zero on SIGTERM, but its descendant ignores termination and
    // would mutate fixture state unless the helper kills the entire owned group.
    const finalHeartbeat = await readFile(heartbeat, "utf8");
    await delay(1_200, undefined, { signal: t.signal });
    assert.equal(await readFile(heartbeat, "utf8"), finalHeartbeat);
  }),
);

test(
  "interrupted rehearsal runners stop concurrent command groups before exiting",
  { timeout: 45_000 },
  withRehearsalFixture(async (t) => {
    const directory = await temporaryDirectory(t, "oce-interruption-control-");
    for (const mode of ["test", "process", "once", "mixed"] as const) {
      const signals = mode === "mixed" ? (["SIGINT"] as const) : (["SIGINT", "SIGTERM"] as const);
      for (const signal of signals) {
        // Release each case after its late-write checks instead of retaining old
        // process group IDs for the rest of the signal matrix.
        await using cleanup = new AsyncDisposableStack();
        const group = rehearsalFixture(t, cleanup);
        const fixture = join(directory, `${mode}-${signal}.test.mjs`);
        const commands = [0, 1].map((index) => {
          const path = join(directory, `${mode}-${signal}-${index}`);
          return { pid: `${path}-pid`, late: `${path}-late`, continued: `${path}-continued` };
        });
        const ready = commands.map(({ pid }) => pid);
        await ownCommandGroups(group, ready);
        const scripts = commands.map(
          ({ pid, late }, index) => `
      const fs = require("node:fs");
      process.on("SIGINT", () => { ${index === 0 ? "process.exit(0);" : ""} });
      process.on("SIGTERM", () => { ${index === 0 ? "process.exit(0);" : ""} });
      ${publishPid(pid)}
      setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, "orphaned command"), 1800);
      setInterval(() => {}, 1000);
    `,
        );
        const execution = {
          test: 'test("concurrent real rehearsal commands", run);',
          process: "await run();",
          once: `process.once(${JSON.stringify(signal)}, () => { process.exitCode = 23; });
            await run().catch(() => {});`,
          mixed: 'process.on("SIGINT", () => {}); await run().catch(() => {});',
        }[mode];
        const source = `
      import test from "node:test";
      import { writeFileSync } from "node:fs";
      import { runFixtureCommand } from ${fixtureModule("production-rehearsal-custody")};
      const continued = ${JSON.stringify(commands.map(({ continued }) => continued))};
      const run = () => Promise.all(${JSON.stringify(scripts)}.map((script, index) =>
        runFixtureCommand(process.execPath, ["-e", script], { timeout: 10000 })
          .then(() => writeFileSync(continued[index], "advanced after interruption"))));
      ${execution}
    `;
        const flags = mode === "test" ? ["--test"] : [];
        const runner = await startRunner(group, fixture, source, "group", flags);
        await waitForStart(group, "both real command processes to start", async () => {
          const markers = await Promise.all(ready.map((path) => readdir(path)));
          return markers.every((entries) => entries.length === 1);
        });
        // Deliver the same process-group signal as a terminal interrupt. One command
        // exits zero and the other ignores it; neither may advance the rehearsal.
        runner.signal(signal);
        if (mode === "mixed") {
          // A second terminating signal must retain its default disposition even
          // while the handled first signal's command cleanup is still running.
          await delay(100, undefined, { signal: t.signal });
          runner.signal("SIGTERM");
        }
        const result = await runner.wait();
        const expectedExit = {
          test: { code: 1, signal: null },
          process: { code: null, signal },
          once: { code: 23, signal: null },
          mixed: { code: null, signal: "SIGTERM" },
        }[mode];
        assert.deepEqual(result, expectedExit);
        await delay(2_200, undefined, { signal: t.signal });
        for (const { late, continued } of commands) {
          await assert.rejects(stat(late), { code: "ENOENT" });
          await assert.rejects(stat(continued), { code: "ENOENT" });
        }
      }
    }
  }),
);

test(
  "interrupted commands close local pipes without killing a separate-session holder",
  { timeout: 15_000 },
  withRehearsalFixture(async (t) => {
    const directory = await temporaryDirectory(t, "oce-held-pipe-control-");
    const commandPID = join(directory, "command-pid");
    const holderPID = join(directory, "holder-pid");
    const heartbeat = join(directory, "heartbeat");
    const receipt = join(directory, "receipt");
    await ownCommandGroups(t, [commandPID, holderPID]);
    const holder = `
    const fs = require("node:fs");
    let beats = 0;
    ${publishPid(holderPID)}
    fs.writeFileSync(${JSON.stringify(heartbeat)}, String(beats));
    setInterval(() => fs.writeFileSync(${JSON.stringify(heartbeat)}, String(++beats)), 100);
    setTimeout(() => process.exit(0), 6000);
  `;
    const command = `
    const fs = require("node:fs");
    ${publishPid(commandPID)}
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    }).unref();
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
  `;
    const source = `
    import { writeFileSync } from "node:fs";
    import { runFixtureCommand } from ${fixtureModule("production-rehearsal-custody")};
    process.on("SIGTERM", () => {});
    try {
      await runFixtureCommand(process.execPath, ["-e", ${JSON.stringify(command)}], { timeout: 60000 });
      writeFileSync(${JSON.stringify(receipt)}, "unexpected success");
    } catch (error) {
      writeFileSync(${JSON.stringify(receipt)}, error.message);
    }
  `;
    const runner = await startRunner(t, join(directory, "runner.mjs"), source, "group");
    await waitForStart(t, "the separate-session holder to start", async () =>
      (await readdir(directory)).includes("heartbeat"),
    );
    const interruptedAt = Date.now();
    runner.signal("SIGTERM");
    assert.deepEqual(await runner.wait(), { code: 0, signal: null });
    assert.ok(
      Date.now() - interruptedAt < 4000,
      "interruption waited for an unrelated session's output pipe",
    );
    assert.match(await readFile(receipt, "utf8"), /interrupted/u);
    // The helper may close its own pipe ends, but only this test owns the detached
    // holder. A continuing heartbeat proves it was not killed or merely left a zombie.
    const before = Number(await readFile(heartbeat, "utf8"));
    await delay(250, undefined, { signal: t.signal });
    assert.ok(Number(await readFile(heartbeat, "utf8")) > before);
  }),
);

test("bounded fixture stdout counts bytes across writes and never returns an oversized prefix", async () => {
  const value = "private-output-€";
  const script = `
    const bytes = Buffer.from(${JSON.stringify(value)});
    process.stdout.write(bytes.subarray(0, -1));
    setTimeout(() => process.stdout.end(bytes.subarray(-1)), 50);
  `;
  const read = (maxStdoutBytes: number) =>
    runFixtureCommand(process.execPath, ["-e", script], { protectedInput: true, maxStdoutBytes });
  assert.equal(await read(Buffer.byteLength(value)), value);
  await assert.rejects(read(Buffer.byteLength(value) - 1), (error) => {
    assert.ok(error instanceof FixtureCommandError);
    assert.ok(error.settled);
    assert.equal(error.outcome.exitCode, 0);
    assert.doesNotMatch(error.message, /private-output/u);
    return true;
  });
});

test("fixture command reports independently signalled child as unsettled", async () => {
  await assert.rejects(
    runFixtureCommand(process.execPath, ["-e", 'process.kill(process.pid, "SIGTERM")']),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const failure = error as Error & { settled?: boolean; outcome?: unknown };
      assert.equal(failure.settled, false);
      assert.deepEqual(failure.outcome, {
        exitCode: null,
        signal: "SIGTERM",
        timedOut: false,
        interrupted: false,
        spawned: true,
        terminationFailed: false,
      });
      return true;
    },
  );
});
