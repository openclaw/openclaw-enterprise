import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { asRecord } from "../../packages/utils/src/index.ts";
import { planEvent } from "../../scripts/ci/qa-advisory.mjs";
import { advisoryJobs } from "../../scripts/ci/qa-matrix-jobs.mjs";
import { fixture } from "../helpers/ci-prepare-fixture.ts";
import {
  createRunnerFixture,
  laneArgs,
  writeSingleFileRunnerLane,
} from "../helpers/ci-runner-fixture.ts";
import { getJob, getSteps, parseActionSteps, parseWorkflow } from "./ci-prepare-inputs.ts";

const matrixJobs = ["local-installation", "qa", "openshell", "openshell-shared"] as const;
type EventName = "pull_request" | "push" | "schedule" | "workflow_dispatch";

// Only the Actions expression syntax and functions used by this workflow.
function evaluate(expression: unknown, context: object): unknown {
  assert.ok(typeof expression === "string" && expression, "Missing workflow expression");
  return runInNewContext(
    expression
      .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
      .replaceAll("labels.*.name", "labels.map(({ name }) => name)")
      .replace(/\.([a-zA-Z][\w]*-[\w-]+)/g, '["$1"]'),
    {
      // Actions label comparisons ignore case.
      contains: (list: string[], value: string) =>
        list.some((entry) => entry.toLowerCase() === value.toLowerCase()),
      always: () => true,
      cancelled: () => false,
      format: (text: string, value: string) => text.replace("{0}", value),
      fromJSON: JSON.parse,
      toJSON: JSON.stringify,
      ...context,
    },
  );
}

function displayName(job: ReturnType<typeof getJob>, context: object) {
  assert.ok(typeof job.name === "string" && job.name);
  return job.name.replace(/\$\{\{[^}]+\}\}/g, (expression) => {
    const title = evaluate(expression, context);
    assert.ok(typeof title === "string" && title);
    return title;
  });
}

// Compare execution inputs separately. A narrower request can change only the
// displayed paths while it still needs the same installation and cleanup.
function namedMatrix(job: ReturnType<typeof getJob>, context: object) {
  const rows = asRecord(evaluate(asRecord(job.strategy)?.matrix, context))?.include;
  assert.ok(Array.isArray(rows));
  const names: string[] = [];
  const inputs = rows.map((row: unknown) => {
    const matrix = asRecord(row);
    assert.ok(matrix);
    names.push(displayName(job, { ...context, matrix }));
    const { title, ...input } = matrix;
    assert.ok(typeof title === "string" && title);
    return input;
  });
  assert.equal(new Set(names).size, rows.length, "Each job must have a distinct name");
  return { inputs, names };
}

function bash(script: string, cwd: string, overrides: NodeJS.ProcessEnv) {
  const args = ["--noprofile", "--norc", "-e", "-c", script];
  const env = { ...process.env, ...overrides };
  return spawnSync("bash", args, { cwd, encoding: "utf8", env });
}

function parseOutputs(output: string) {
  const stepOutputs: Record<string, string> = {};
  for (const entry of output.trimEnd().split("\n")) {
    const at = entry.indexOf("=");
    assert.ok(at > 0, "Expected name=value in GITHUB_OUTPUT");
    stepOutputs[entry.slice(0, at)] = entry.slice(at + 1);
  }
  return stepOutputs;
}

function qaRow(
  installation: "compose" | "kubernetes",
  preset: "Codex" | "OpenClaw",
  scenarios: string,
  focused: boolean,
) {
  return { installation, preset, scenarios, focused };
}
const fullQa = [
  qaRow("compose", "Codex", "console-secrets,agent-audit,http-chat", false),
  qaRow(
    "kubernetes",
    "Codex",
    "console-secrets,http-chat,gateway-startup-credentials,teams",
    false,
  ),
  qaRow("kubernetes", "Codex", "vault-gateway-startup-credentials", true),
  qaRow("kubernetes", "OpenClaw", "http-chat", true),
  qaRow("compose", "OpenClaw", "http-chat", true),
];

const manifestDirectory = "scripts/ci/test-suites";

function parseManifest(text: string): { files: { path: string; expectedTests?: unknown }[] } {
  const value: unknown = JSON.parse(text);
  const manifest = asRecord(value);
  const files = manifest?.files;
  assert.ok(manifest && Array.isArray(files));
  return {
    ...manifest,
    files: files.map((file: unknown) => {
      const entry = asRecord(file);
      const path = entry?.path;
      assert.ok(entry && typeof path === "string");
      return { ...entry, path };
    }),
  };
}

async function advisorySource(repo: string, root: string) {
  const source = join(root, "source");
  await mkdir(source);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Fixture");
  git(source, "config", "user.email", "fixture@example.invalid");

  await mkdir(join(source, manifestDirectory), { recursive: true });
  async function copyManifest(lane: string) {
    const path = join(manifestDirectory, lane + ".json");
    const text = await readFile(join(repo, path), "utf8");
    await writeFile(join(source, path), text);
    return parseManifest(text).files;
  }
  const openshellFiles = await copyManifest("openshell");
  const full = {
    "local-installation": (await copyManifest("dev-up-k3d")).map(({ path }) => path),
    qa: fullQa,
    openshell: openshellFiles.map(({ path }) => path),
  };
  await copyManifest("gateway-routing");
  await copyManifest("qa-matrix");
  await copyManifest("dev-up-podman");
  for (const planner of [
    "scripts/ci/qa-advisory.mjs",
    "scripts/ci/qa-runtime-image.mjs",
    "scripts/ci/qa-matrix-jobs.mjs",
    "scripts/ci/qa-scenarios.json",
  ]) {
    await copyFile(join(repo, planner), join(source, planner));
  }
  await writeFile(
    join(source, "scripts/ci/direct-test-callers.json"),
    JSON.stringify({
      focused: {
        executor: "qa-matrix",
        source: "scripts/ci/qa-advisory.mjs",
        entry: "planAdvisory",
        selection: "agent/chat",
        tags: [],
        scenario: "agent/chat",
      },
    }),
  );
  return { source, git, full, openshellFiles };
}

async function createPrMerge(repo: string, root: string) {
  const { source, git, full, openshellFiles } = await advisorySource(repo, root);
  git(source, "add", ".");
  git(source, "commit", "-m", "base");
  git(source, "checkout", "-b", "feature");
  git(source, "commit", "--allow-empty", "-m", "head");
  const head = git(source, "rev-parse", "HEAD");
  git(source, "checkout", "main");
  git(source, "commit", "--allow-empty", "-m", "base advance");
  const base = git(source, "rev-parse", "HEAD");
  git(source, "merge", "--no-ff", "feature", "-m", "merge");
  const sha = git(source, "rev-parse", "HEAD");
  // Checkout uses shallow history: parent identity must come from the commit headers.
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  git(checkout, "init", "-b", "main");
  const copyObject = (type: string, object: string) => {
    const bytes = execFileSync("git", ["cat-file", type, object], { cwd: source });
    const written = execFileSync("git", ["hash-object", "-t", type, "-w", "--stdin"], {
      cwd: checkout,
      input: bytes,
      encoding: "utf8",
    }).trim();
    assert.equal(written, object);
  };
  copyObject("commit", sha);
  copyObject("tree", git(source, "rev-parse", `${sha}^{tree}`));
  for (const row of git(source, "ls-tree", "-r", "-t", sha).split("\n")) {
    const [, type, object] = row.split(/\s+/, 3);
    assert.ok(type && object);
    copyObject(type, object);
  }
  await writeFile(join(checkout, ".git", "shallow"), sha + "\n");
  git(checkout, "checkout", "--detach", sha);
  assert.equal(git(checkout, "rev-parse", "--is-shallow-repository"), "true");
  for (const parent of [base, head]) {
    assert.notEqual(spawnSync("git", ["cat-file", "-e", parent], { cwd: checkout }).status, 0);
  }
  return { checkout, base, head, sha, full, openshellFiles };
}

function checkOwnership(repo: string, source: string, failure?: RegExp) {
  const result = spawnSync(
    process.execPath,
    [join(repo, "scripts/ci/check-test-ownership.ts"), "HEAD"],
    { cwd: source, encoding: "utf8" },
  );
  assert.equal(result.status, failure ? 1 : 0, result.stderr);
  if (failure) {
    assert.match(result.stderr, failure);
  }
  return result.stderr;
}

export function registerAdvisoryCases(repo: string) {
  test("interface sketch CI fails if a required subtest did not run", async (t) => {
    const root = await fixture(t);
    const entry = join(root, "diagram.test.ts");
    const reporter = join(repo, "scripts/interface-sketches/required-tests.ts");
    // Node normally exits successfully even when a nested check was skipped.
    await writeFile(
      entry,
      `import { test } from "node:test";
      test("diagram", async (t) => {
        await t.test("preview", { skip: "unavailable" }, () => {});
      });`,
    );
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=" + reporter, entry], {
      encoding: "utf8",
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, CI: "true" },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Required interface sketches: .*1 skipped/);
  });

  test("CI keeps owners for installed tests without loading unused registration helpers", async (t) => {
    const { source, git } = await advisorySource(repo, await fixture(t));
    await writeFile(join(source, "scripts/ci/baseline-direct.json"), "{}");
    const manifest = join(source, "scripts/ci/test-suites.json");
    const path = "tests/integration/installed.test.ts";
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(
      join(source, path),
      `import {title, otherTitle} from "./helper.ts";
      import test from "node:test"; test(title,()=>{}); test(otherTitle,()=>{});`,
    );
    await writeFile(
      join(source, "tests/integration/helper.ts"),
      `import test from "node:test";
      export const title="create";
      export const otherTitle="remove";
      export function other() {test("unrelated",()=>{});}`,
    );
    const register = async (ownership?: object) => {
      const files = [{ path, expectedTests: ["create"], ownership }];
      await writeFile(
        manifest,
        JSON.stringify({
          groups: { ci: ["postgres"], full: ["postgres"] },
          runTags: { postgres: ["require-on-every-merge", "full-integ"] },
          lanes: { postgres: { files } },
        }),
      );
    };
    // A pre-existing file with no owner must fail even without a source edit.
    await register();
    git(source, "add", ".");
    git(source, "commit", "-m", "unassigned");
    checkOwnership(repo, source, /missing scenario ownership/);
    await register({ cases: { remove: "installation/remove-namespace" } });
    checkOwnership(repo, source, /missing owner for create/);
    await register({
      cases: { create: "installation/create-namespace", remove: "installation/remove-namespace" },
    });
    checkOwnership(repo, source);
    git(source, "add", ".");
    git(source, "commit", "-m", "assigned");
    await register({ scenario: "installation/create-namespace" });
    checkOwnership(repo, source, /keep case owners/);
    // Editing a helper must not let an imported second flow lose its owner.
    const helper = join(source, "tests/integration/helper.ts");
    await writeFile(helper, (await readFile(helper, "utf8")) + "\n// Still exports both titles.\n");
    checkOwnership(repo, source, /keep case owners/);
  });

  test("CI requires baseline owners even when only the map changes", async (t) => {
    const { source, git } = await advisorySource(repo, await fixture(t));
    const check = (failure?: RegExp) => checkOwnership(repo, source, failure);
    const manifest = join(source, "scripts/ci/test-suites.json");
    const direct = join(source, "scripts/ci/baseline-direct.json");
    const path = "tests/browser/chat.test.ts";
    const imported = "tests/browser/history.mts";
    const go = "chat_test.go";
    const sketch = "scripts/interface-sketches/chat.test.ts";
    await mkdir(dirname(join(source, path)), { recursive: true });
    await mkdir(dirname(join(source, sketch)), { recursive: true });
    // Loading the module would execute code from the PR during static checks.
    await writeFile(join(source, path), 'import "./history.mts";\nthrow new Error("do not run");');
    await writeFile(
      join(source, imported),
      'import {test} from "node:test"; test("resume", () => {}); for (const row of rows) test(row.name, row.run);',
    );
    await writeFile(
      join(source, sketch),
      'import {test} from "node:test"; test("preview", () => {});',
    );
    await writeFile(
      join(source, go),
      'package chat\nimport "testing"\nfunc TestMain(m *testing.M) { m.Run() }\nfunc TestChat(t *testing.T) {}\n/*\nfunc TestComment(t *testing.T) {}\n*/\n',
    );
    const lane = "./test-suites/checks-browser.json";
    const register = async (ownership: object, separate = false) => {
      const files = [{ path, ownership }];
      if (separate) {
        await mkdir(join(source, manifestDirectory), { recursive: true });
        await writeFile(join(dirname(manifest), lane), JSON.stringify({ files }));
      }
      await writeFile(
        manifest,
        JSON.stringify({
          groups: { ci: ["checks-browser"], full: ["checks-browser"] },
          runTags: { "checks-browser": ["require-on-every-merge", "full-integ"] },
          lanes: { "checks-browser": separate ? lane : { files } },
        }),
      );
    };
    const generated = `generated: ${imported} :: row.name`;
    const owners = { resume: "agent/chat", [generated]: "agent/diagnose" };
    const goOwner = { [go]: { cases: { TestChat: "agent/chat" } } };
    const directOwners = { ...goOwner, [sketch]: { scenario: "tooling/publish-docs" } };
    await writeFile(direct, JSON.stringify(directOwners));
    await register({ cases: owners });
    git(source, "add", ".");
    git(source, "commit", "-m", "baseline");
    check();
    await register({ cases: { resume: "agent/chat" } });
    check(/missing owner for generated: tests\/browser\/history.mts :: row.name/);
    await register({ cases: { ...owners, orphan: "agent/chat" } });
    check(/no registration for orphan/);
    // Both flows must stay distinct, even if the map still lists both titles.
    await register({ cases: { ...owners, [generated]: "agent/chat" } });
    check(/keep case owners/);
    await register({ scenario: "agent/chat" });
    check(/keep case owners/);
    // Editing only a separate lane must still compare owners with the Git baseline.
    await register({ cases: owners }, true);
    git(source, "add", ".");
    git(source, "commit", "-m", "split lane");
    await register({ scenario: "agent/chat" }, true);
    check(/keep case owners/);
    await writeFile(
      join(source, imported),
      'import {test} from "node:test"; test("resume", () => {});',
    );
    check();
    await writeFile(direct, JSON.stringify(goOwner));
    check(/chat.test.ts: missing scenario ownership/);
    await writeFile(direct, JSON.stringify(directOwners));
    // A new Go test in a mixed file must have one owner. Its subtests inherit it.
    await writeFile(
      join(source, go),
      (await readFile(join(source, go), "utf8")) +
        'func TestReconnect(t *testing.T) { t.Run("retry", func(t *testing.T) {}) }\n',
    );
    check(/missing owner for TestReconnect/);
  });

  test("CI follows interface sketch registrations through local imports", async (t) => {
    const { source, git } = await advisorySource(repo, await fixture(t));
    const entry = "scripts/interface-sketches/render.test.ts";
    const root = dirname(join(source, entry));
    const direct = join(source, "scripts/ci/baseline-direct.json");
    const preview = "tooling/publish-docs";
    await mkdir(join(root, "helpers"), { recursive: true });
    await writeFile(
      join(source, "scripts/ci/test-suites.json"),
      JSON.stringify({ lanes: {}, groups: { ci: [], full: [] }, runTags: {} }),
    );
    await writeFile(
      join(source, entry),
      'import "./helpers/register.mts"; import {test} from "node:test"; test("preview", () => {});',
    );
    await writeFile(join(root, "helpers/register.mts"), 'import "../assets.ts";');
    await writeFile(
      join(root, "assets.ts"),
      'import {test} from "node:test"; test("asset boundary", () => {});',
    );
    const owners = { preview, "asset boundary": "tooling/check-boundaries" };
    await writeFile(direct, JSON.stringify({ [entry]: { cases: owners } }));
    git(source, "add", ".");
    git(source, "commit", "-m", "sketch imports");

    // Both checks run from the same entry. The helper needs no separate job.
    checkOwnership(repo, source);
    await writeFile(direct, JSON.stringify({ [entry]: { cases: { preview } } }));
    checkOwnership(repo, source, /missing owner for asset boundary/);
    await writeFile(direct, JSON.stringify({ [entry]: { scenario: preview } }));
    checkOwnership(repo, source, /keep case owners/);
  });

  test("CI requires registered scenarios and reuse of existing test fixtures", async (t) => {
    const { source, git } = await advisorySource(repo, await fixture(t));
    await writeFile(join(source, "scripts/ci/baseline-direct.json"), "{}");
    const manifest = join(source, "scripts/ci/test-suites.json");
    const original = "tests/integration/chat.test.ts";
    const extra = "tests/integration/follow-up.test.ts";
    // Keep the matrix's delegated tests registered with their real owners.
    const delegates = [
      "channel-egress-upgrade",
      "openshell-token-service-agent",
      "sandbox-github-actions",
    ];
    for (const lane of delegates) {
      const path = join(manifestDirectory, lane + ".json");
      await copyFile(join(repo, path), join(source, path));
    }
    const register = async (files: object[], prepare = {}) => {
      await writeFile(
        manifest,
        JSON.stringify({
          groups: { ci: [], full: ["qa-matrix", "openshell", "gateway-routing"] },
          runTags: {
            "qa-matrix": ["full-integ"],
            openshell: ["full-integ"],
            "gateway-routing": ["full-integ"],
            ordinary: [],
            ...Object.fromEntries(delegates.map((lane) => [lane, []])),
          },
          lanes: {
            "qa-matrix": "./test-suites/qa-matrix.json",
            openshell: "./test-suites/openshell.json",
            "gateway-routing": "./test-suites/gateway-routing.json",
            ordinary: { files, prepare },
            ...Object.fromEntries(delegates.map((lane) => [lane, `./test-suites/${lane}.json`])),
          },
        }),
      );
    };
    const check = (failure?: RegExp) => checkOwnership(repo, source, failure);

    // An existing file still needs an owner, even without a source edit.
    await mkdir(join(source, "tests/integration"), { recursive: true });
    const first = 'import {test as check} from "node:test";\ncheck("existing", () => {});\n';
    const useHelper = 'import { register } from "./history.ts";\nregister();\n';
    await writeFile(
      join(source, "tests/integration/history.ts"),
      `import { test } from "node:test";
       export function register() {
         const title = "retain history";
         test(title, async (t) => {
           await t.test("show the previous message", () => {});
         });
       }`,
    );
    await writeFile(join(source, original), first);
    await register([{ path: original }]);
    git(source, "add", ".");
    git(source, "commit", "-m", "base");
    check(/missing scenario ownership/);
    // Importing an unchanged helper adds its cases to the caller. A local
    // constant names the same case as a literal in the manifest.
    await writeFile(join(source, original), first + useHelper);
    check(/missing scenario ownership/);
    const caller = (scenario: string) => ({
      path: original,
      ownership: { cases: { "retain history": scenario } },
    });
    await register([caller("agent/caht")]);
    check(/unknown QA scenario agent\/caht/);
    await register([caller("first-agent/api")]);
    check(/unknown QA scenario first-agent\/api/);
    const shared = caller("agent/chat");
    await register([shared]);
    check();
    // Table-driven tests still need an owner for every new result.
    await writeFile(
      join(source, original),
      first +
        'for (const [action] of [["retain"], ["erase"]]) { check(`${action} history`, () => {}); }\n',
    );
    check(/missing owner for erase history/);
    await writeFile(join(source, original), first + 'check("retain history", () => {});\n');

    // Placement in the existing lane shares its setup. A separate installation
    // needs an explicit reason, even when both files have valid owners.
    await writeFile(join(source, extra), first);
    await register([shared, { path: extra }]);
    check(/missing scenario ownership/);
    const followup = { path: extra, ownership: { scenario: "agent/chat" } };
    await register([shared, followup]);
    check();
    await writeFile(
      join(source, extra),
      first +
        'import {createQaInstallation as provision} from "../helpers/qa-installation.mjs";\n' +
        'check("follow-up", async (t) => { await provision(t, "compose", "artifacts"); });\n',
    );
    check(/reuse an existing fixture/);
    await writeFile(join(source, extra), first);
    const separate = { selfProvisionedFiles: [extra] };
    await register([shared, followup], separate);
    check(/reuse an existing fixture/);
    await register(
      [
        shared,
        {
          path: extra,
          ownership: { ...followup.ownership, isolationReason: "Requires an empty database" },
        },
      ],
      separate,
    );
    check();

    // Dropping a supporting result from the manifest must fail while the
    // caller still runs it. Removing that caller retires both registrations.
    await writeFile(join(source, original), first + useHelper);
    await register([
      {
        path: original,
        ownership: {
          ...shared.ownership,
          supportingChecks: { "show the previous message": "agent/chat" },
        },
      },
      followup,
    ]);
    git(source, "add", ".");
    git(source, "commit", "-m", "register the history checks");
    await register([shared, followup]);
    check(/missing owner for show the previous message/);
    await writeFile(join(source, original), first);
    await register([{ path: original, ownership: { scenario: "agent/chat" } }, followup]);
    check();

    // An opt-in caller cannot acquire a merge tag by changing metadata.
    const current = JSON.parse(await readFile(manifest, "utf8"));
    current.runTags.ordinary = ["require-on-every-merge"];
    await writeFile(manifest, JSON.stringify(current));
    check(/ordinary: run tags must match/);
    delete current.runTags.ordinary;
    await writeFile(manifest, JSON.stringify(current));
    check(/Label every lane/);
    current.runTags.ordinary = [];
    await writeFile(manifest, JSON.stringify(current));

    // Removing the record does not retire a separate caller of these tests.
    const direct = join(source, "scripts/ci/direct-test-callers.json");
    const registration = await readFile(direct, "utf8");
    const planner = join(source, "scripts/ci/qa-advisory.mjs");
    await writeFile(planner, (await readFile(planner, "utf8")) + "\n// unrelated edit\n");
    await writeFile(direct, "{}");
    check(/focused: caller still exists/);

    // Two configurations can share one command. Either can retire while
    // the other still runs, but a new name cannot hide a missing owner.
    const { focused } = JSON.parse(registration);
    await writeFile(direct, JSON.stringify({ focused: { ...focused, scenario: "bootstrap/k3d" } }));
    check(/focused: wrong executor for this caller/);
    const compose = { ...focused, selection: "compose/Codex" };
    const kubernetes = { ...focused, selection: "kubernetes/Codex" };
    await writeFile(direct, JSON.stringify({ compose, kubernetes }));
    git(source, "add", ".");
    git(source, "commit", "-m", "register both deployments");
    await writeFile(direct, JSON.stringify({ compose }));
    assert.match(check(), /kubernetes: shared caller/);
    await writeFile(direct, JSON.stringify({ kubernetes }));
    assert.match(check(), /compose: shared caller/);
    await writeFile(direct, registration);
    check(/compose: caller still exists/);
    await writeFile(direct, JSON.stringify({ compose, kubernetes }));

    const qa = join(source, manifestDirectory, "qa-matrix.json");
    const suite = JSON.parse(await readFile(qa, "utf8"));
    const platform = suite.files[0].ownership.selectors["platform-driver-openshell"];
    const selected = platform.aliasCase;
    delete platform.aliasCase;
    await writeFile(qa, JSON.stringify(suite));
    check(/keep the existing alias case|select one registered alias case/);
    platform.aliasCase = selected;
    // Vault has a separate Advisory configuration. It must not inherit
    // Full Integration from the standard credential case in the same file.
    const vault = suite.files[0].ownership.selectors["vault-gateway-startup-credentials"];
    vault.fullIntegration = ["kubernetes/Codex/Vault"];
    await writeFile(qa, JSON.stringify(suite));
    check(/vault-gateway-startup-credentials: wrong Full Integration configurations/);
    vault.fullIntegration = [];
    // A direct call to a protected journey cannot acquire a QA owner.
    const delegated = suite.files[0].ownership.selectors["sandbox-github-actions"];
    const originalOwner = { ...delegated };
    delegated.scenario = "agent/chat";
    delete delegated.targetWorkflow;
    await writeFile(qa, JSON.stringify(suite));
    check(/sandbox-github-actions: owner differs/);
    Object.assign(delegated, originalOwner);
    // A valid path alone cannot earn credit without an observable result.
    suite.files[0].ownership.selectors["console-secrets"].outcomes.unverified = "agent/diagnose";
    await writeFile(qa, JSON.stringify(suite));
    check(/must have a verification stage/);
  });

  test("adjacent Advisory jobs cannot run or remove each other's prepared state", async (t) => {
    const directory = await fixture(t);
    const lane = "qa-matrix";
    function job(owner: string) {
      const temp = join(directory, owner);
      const state = join(temp, "state", `${lane}.json`);
      const results = join(temp, "results", `${lane}.json`);
      // Prepare genuine journals, but use no hosted engine, model or GitHub credentials.
      const cli = (command: string, args: string[], caller = owner) =>
        promisify(execFile)(process.execPath, [`scripts/ci/${command}.ts`, ...args], {
          cwd: repo,
          env: {
            PATH: process.env.PATH,
            RUNNER_TEMP: temp,
            OCC_CI_ADVISORY_OWNER: caller,
            OCC_TEST_QA_SCENARIOS: "absent",
          },
        });
      return { owner, state, results, cli };
    }

    const first = job("101-1-qa-0");
    const next = job("102-1-qa-0");
    await Promise.all(
      [first, next].map(({ cli, state }) => cli("prepare", ["--lane", lane, "--state", state])),
    );
    const args = ["--state", next.state, "--results", next.results];
    await assert.rejects(first.cli("cleanup", args), /Advisory state path mismatch/);
    const run = ["run", lane, ...args];
    // A retry can encounter the previous job's journal even at the correct local path.
    await assert.rejects(next.cli("run-tests", run, "102-2-qa-0"), /CI cleanup owner mismatch/);
    // An invalid selection leaves a genuine failed result without starting infrastructure.
    await assert.rejects(next.cli("run-tests", run), { code: 1 });
    const before = await readFile(next.state, "utf8");
    const failed = await readFile(next.results, "utf8");
    assert.match(failed, /invalid QA scenario selection/);
    await assert.rejects(next.cli("cleanup", args, first.owner), /CI cleanup owner mismatch/);
    // Tests such as the Keycloak diagnostics case start a nested runner. Its
    // independent result directory must not inherit the outer journal owner.
    const root = await createRunnerFixture(t);
    await writeSingleFileRunnerLane(
      root,
      lane,
      "tests/integration/child.test.mjs",
      `import assert from "node:assert/strict";
import test from "node:test";
test("child starts without the parent journal owner", () => {
  assert.equal(process.env.OCC_CI_ADVISORY_OWNER, undefined);
});
`,
    );
    await first.cli("run-tests", laneArgs(root, lane, first.state, first.results));
    await first.cli("cleanup", ["--state", first.state, "--results", first.results]);
    assert.equal(JSON.parse(await readFile(first.results, "utf8")).cleanup.status, "passed");
    await assert.rejects(stat(first.state), { code: "ENOENT" });
    assert.equal(await readFile(next.state, "utf8"), before);
    assert.equal(await readFile(next.results, "utf8"), failed);
    await next.cli("cleanup", args);
    assert.equal(JSON.parse(await readFile(next.results, "utf8")).cleanup.status, "passed");
    await assert.rejects(stat(next.state), { code: "ENOENT" });
  });

  const readWorkflow = async (name: string) =>
    parseWorkflow(await readFile(join(repo, `.github/workflows/${name}.yml`), "utf8"));

  async function loadAdvisoryWorkflow() {
    const dispatcher = await readWorkflow("qa-advisory");
    const quality = getJob(dispatcher, "quality");
    assert.equal(quality.uses, "./.github/workflows/ci.yml");
    assert.deepEqual(quality.with, { request: "advisory" });
    const workflow = await readWorkflow("ci");
    const qa = getJob(workflow, "qa");
    const steps = getSteps(qa);
    const selected = steps.find(({ name }) => name === "Materialize focused OpenClaw credentials");
    const ordinary = steps.find(({ name }) => name === "Materialize selected QA credentials");
    const codex = steps.find(({ name }) => name === "Materialize focused Codex credentials");
    assert.ok(selected && ordinary && codex);
    return { dispatcher, quality, workflow, selected, ordinary, codex };
  }
  test("advisory image preparation uses Buildx cache only for Docker QA", async (t) => {
    const { workflow } = await loadAdvisoryWorkflow();
    const action = parseActionSteps(
      await readFile(join(repo, ".github/actions/run-ci-lane/action.yml"), "utf8"),
    );
    const mode = action.find(({ id }) => id === "image-mode");
    const builder = action.find(({ id }) => id === "builder");
    const cache = action.find(({ id }) => id === "image-cache");
    const prepare = asRecord(action.find(({ id }) => id === "prepare-lane")?.env);
    assert.ok(mode && typeof mode.run === "string" && builder && cache && prepare);
    const output = join(await fixture(t), "outputs");
    for (const [job, lane, useCache] of [
      ["podman", "dev-up-podman", false],
      ["podman", "qa-matrix", false],
      ["qa", "qa-matrix", true],
    ] as const) {
      const caller = getSteps(getJob(workflow, job)).find(
        ({ uses }) => uses === "./.github/actions/run-ci-lane",
      );
      const args = asRecord(caller?.with);
      assert.ok(args && typeof args.profile === "string");
      const selectedLane = job === "podman" ? evaluate(args.lane, { matrix: { lane } }) : args.lane;
      assert.equal(selectedLane, lane);
      const inputs = {
        lane,
        profile: args.profile,
        "test-file": args["test-file"] ?? "",
        "suite-view": "default",
        "runtime-artifact-id": "",
      };
      const modeEnv = asRecord(mode.env);
      assert.ok(modeEnv);
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(modeEnv)) {
        const resolved = evaluate(value, { inputs });
        assert.ok(typeof resolved === "string");
        env[key] = resolved;
      }
      await writeFile(output, "");
      const selected = bash(mode.run, repo, { ...env, GITHUB_OUTPUT: output });
      assert.equal(selected.status, 0, selected.stderr);
      const outputs = parseOutputs(await readFile(output, "utf8"));
      assert.equal(outputs["source-build"], String(lane === "qa-matrix"));
      const context = {
        inputs,
        steps: { "image-mode": { outputs } },
        startsWith: (value: string, prefix: string) => value.startsWith(prefix),
      };
      const builds = evaluate(builder.if, context);
      const exposes = evaluate(cache.if, context);
      const label = job + "/" + lane;
      assert.equal(builds, useCache, label + " Buildx");
      assert.equal(exposes, useCache, label + " cache credentials");
      const steps = {
        ...context.steps,
        builder: { outputs: { name: builds ? "qa-builder" : "" } },
        "image-cache": { outcome: exposes ? "success" : "skipped" },
      };
      assert.equal(evaluate(prepare.OCC_CI_IMAGE_CACHE, { steps }), useCache ? "1" : "", label);
      assert.equal(
        evaluate(prepare.BUILDX_BUILDER, { steps }),
        useCache ? "qa-builder" : "",
        label,
      );
    }
  });

  test("advisory labels select only requested jobs and bind focused proof to the PR merge", async (t) => {
    const { dispatcher, quality, workflow, selected, ordinary, codex } =
      await loadAdvisoryWorkflow();
    const eligibility = getJob(workflow, "eligibility");
    const qa = getJob(workflow, "qa");
    const selector = getSteps(eligibility).find(({ id }) => id === "selection")?.run;
    assert.ok(typeof selector === "string" && selector);
    const prEnv = "integration-qa-pr";
    const gateway = getJob(workflow, "oidc-agent-chat");
    const producer = getJob(workflow, "advisory-runtime-artifact");
    const shared = getJob(workflow, "openshell-shared");
    const gatewaySteps = getSteps(gateway);
    const gatewayAction = gatewaySteps.find(({ id }) => id === "native-browser-lane");
    const media = gatewaySteps.find(({ name }) => name === "Retain native browser review media");
    const mediaMissing = asRecord(media?.with)?.["if-no-files-found"];
    const gatewayFile = asRecord(gatewayAction?.with)?.["test-file"];
    assert.deepEqual(dispatcher.permissions, {});
    assert.deepEqual(workflow.permissions, { contents: "read" });
    assert.equal(eligibility.environment, undefined);
    assert.equal(gateway.environment, prEnv);
    assert.equal(gatewayAction?.uses, "./.github/actions/run-ci-lane");
    assert.partialDeepStrictEqual(gatewayAction?.with, {
      lane: "gateway-routing",
      profile: "full",
    });
    const podman = getJob(workflow, "podman");
    assert.equal(podman.needs, "eligibility");
    const local = getJob(workflow, "local-installation");
    // GitHub can skip selection before it evaluates a single matrix expression.
    const labelsWhenSkipped = [...matrixJobs, "podman", "oidc-agent-chat"].map((id) =>
      String(getJob(workflow, id).name).split("${{")[0]?.trim(),
    );
    assert.ok(labelsWhenSkipped.every(Boolean));
    assert.equal(new Set(labelsWhenSkipped).size, labelsWhenSkipped.length);
    const shard = "${{ matrix.shard }}";
    const file = "${{ matrix.file }}";
    // Matrix selection must reach the same narrow leaf invocation and isolated evidence.
    for (const [job, runner, env, lane, testFile, artifact] of [
      [getJob(workflow, "openshell"), "ubuntu-24.04", prEnv, "openshell", file, shard],
      [shared, "ubuntu-24.04", prEnv, "openshell", file, shard],
      [local, "ubuntu-22.04", undefined, "dev-up-k3d", file, "local-installation-" + shard],
      [
        qa,
        "blacksmith-8vcpu-ubuntu-2404",
        prEnv,
        "qa-matrix",
        "tests/integration/qa-matrix-real.test.mjs",
        "${{ matrix.installation }}-${{ matrix.preset }}-${{ matrix.scenarios }}",
      ],
    ] as const) {
      assert.equal(job["runs-on"], runner);
      assert.equal(job.environment, env);
      assert.equal(asRecord(job.strategy)?.["fail-fast"], false);
      const action = getSteps(job).find((step) => step.uses === "./.github/actions/run-ci-lane");
      const prefix = "qa-advisory-" + artifact;
      assert.partialDeepStrictEqual(action?.with, {
        lane,
        "test-file": testFile,
        "artifact-prefix": prefix,
      });
      if (job === qa) {
        // The regular and Vault profiles share an installation and preset.
        const outcome = getSteps(job).find((step) => step.name === "Retain QA outcomes");
        assert.equal(
          asRecord(outcome?.with)?.name,
          prefix + "-${{ github.run_id }}-${{ github.run_attempt }}",
        );
      }
    }
    const root = await fixture(t);
    const { base, head, sha, checkout, full, openshellFiles } = await createPrMerge(repo, root);
    const { prepare } = JSON.parse(
      await readFile(join(checkout, manifestDirectory, "openshell.json"), "utf8"),
    );
    const nativeBuilds = new Set<string>([
      ...prepare.sourceBuildFiles,
      ...prepare.selfProvisionedFiles,
    ]);
    const event = (
      labels: readonly string[],
      {
        author = "contributor",
        repo = "openclaw/openclaw-enterprise",
        baseSha = base,
        testFile = undefined,
        paths = undefined,
      }: {
        author?: string;
        repo?: string;
        baseSha?: string;
        testFile?: string | undefined;
        paths?: string;
      } = {},
    ) => ({
      action: "synchronize",
      number: 7,
      inputs: { lane: "advisory", test_file: testFile ?? "", paths: paths ?? "" },
      schedule: "17 */6 * * *",
      pull_request: {
        user: { login: author },
        labels: labels.map((name) => ({ name })),
        base: { sha: baseSha },
        head: { sha: head, repo: { full_name: repo } },
      },
    });
    const context = (
      payload: ReturnType<typeof event>,
      name: EventName = "pull_request",
      actor = "contributor",
    ) => {
      const ref = name === "pull_request" ? "refs/pull/7/merge" : "refs/heads/main";
      const repository = "openclaw/openclaw-enterprise";
      return {
        inputs: { lane: "", source_sha: "", ...asRecord(quality.with) },
        github: {
          event: payload,
          event_name: name,
          ref,
          repository,
          workflow: dispatcher.name,
          workflow_ref: `${repository}/.github/workflows/qa-advisory.yml@${ref}`,
          workflow_sha: sha,
          actor,
          sha,
          run_id: "123",
        },
      };
    };
    function checkAdmission(ctx: ReturnType<typeof context>, allowed: boolean) {
      assert.equal(evaluate(quality.if, { ...ctx, inputs: ctx.github.event.inputs }), allowed);
      assert.equal(evaluate(eligibility.if, ctx), allowed);
    }
    const keycloak = "qa-keycloak-installation";
    const model = "qa-openclaw-model-ui";
    const compose = "qa-openshell-compose";
    const input = join(root, "event.json");
    const output = join(root, "output");
    const summary = join(root, "summary");
    const run = async (
      payload: ReturnType<typeof event>,
      name: EventName = "pull_request",
      overrides: NodeJS.ProcessEnv = {},
    ) => {
      await writeFile(input, JSON.stringify(payload));
      await writeFile(output, "");
      await writeFile(summary, "");
      const { github } = context(payload, name);
      const result = bash(selector, checkout, {
        GITHUB_EVENT_PATH: input,
        GITHUB_EVENT_NAME: name,
        GITHUB_REF: github.ref,
        GITHUB_SHA: github.sha,
        GITHUB_RUN_ID: github.run_id,
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        ...overrides,
      });
      return {
        ...result,
        output: await readFile(output, "utf8"),
        summary: await readFile(summary, "utf8"),
      };
    };
    const keycloakFile = "tests/integration/dev-up-k3d-keycloak-real.test.ts";
    const keycloakOnly = { "local-installation": [keycloakFile] };
    const openshellFile = "tests/integration/local-first-agent-openshell-real.test.mjs";
    const openshell = [openshellFile];
    const modelOnly = { qa: [qaRow("kubernetes", "OpenClaw", "model-ui", true)] };
    const keycloakModel = { ...keycloakOnly, ...modelOnly };
    const routingFile = "tests/integration/harness-topology-k3d-routing-real.test.mjs";
    const browserFile = "tests/integration/oidc-agent-chat-k3d-real.test.ts";
    const qaFile = "tests/integration/qa-matrix-real.test.mjs";
    const ranked = openshellFiles
      .map(({ path, expectedTests }) => ({
        path,
        count: Array.isArray(expectedTests) ? expectedTests.length : 0,
      }))
      .sort((a, b) => b.count - a.count);
    const largest = ranked[0]?.path;
    const first = full.openshell[0];
    assert.ok(first && largest);
    const scheduled = { ...full, openshell: [...full.openshell] };
    scheduled.openshell[0] = largest;
    scheduled.openshell[full.openshell.indexOf(largest)] = first;
    type Selection = [
      labels: string[],
      expected: Partial<typeof full>,
      name?: EventName,
      input?: string,
      gatewaySelection?: { file: string; media: boolean },
    ];
    const cases: Selection[] = [
      [["Full-QA", model], full],
      [["QA-Keycloak-Installation", "qa-OpenClaw-model-ui"], keycloakModel],
      [[keycloak, "QA-KEYCLOAK-INSTALLATION"], keycloakOnly],
      [[keycloak], keycloakOnly],
      [[model], modelOnly],
      [[compose], { openshell }],
      [[keycloak, model], keycloakModel],
      [[compose, model], { openshell, ...modelOnly }],
      [[compose, keycloak], { openshell, ...keycloakOnly }],
      [[compose, keycloak, model], { openshell, ...keycloakModel }],
      [["full-qa"], full],
      [["full-qa", compose, keycloak, model], full],
      [[], scheduled, "schedule"],
      [[], full, "workflow_dispatch"],
      [[], full, "workflow_dispatch", ""],
      [[], full, "workflow_dispatch", "all"],
      [[], {}, "workflow_dispatch", routingFile, { file: routingFile, media: false }],
      [[], {}, "workflow_dispatch", browserFile, { file: browserFile, media: true }],
      [[], { openshell }, "workflow_dispatch", openshellFile],
      [[], keycloakOnly, "workflow_dispatch", keycloakFile],
      [[], { qa: fullQa }, "workflow_dispatch", qaFile],
      [[], scheduled, "schedule", routingFile],
      [[keycloak], keycloakOnly, "pull_request", routingFile],
    ];
    for (const [labels, expected, name = "pull_request", testFile, gatewaySelection] of cases) {
      const isFull = name !== "pull_request" || labels.some((s) => s.toLowerCase() === "full-qa");
      const payload = event(labels, { testFile });
      const ctx = context(payload, name);
      checkAdmission(ctx, true);
      const result = await run(payload, name);
      assert.equal(result.status, 0, result.stderr);
      const stepOutputs = parseOutputs(result.output);
      assert.ok(stepOutputs.paths, "Every admitted job needs a case owner");
      if (name === "schedule" && !testFile) {
        // A second tick at the same commit must plan every job again.
        const next = await run(payload, name, { GITHUB_RUN_ID: "124" });
        assert.equal(next.status, 0, next.stderr);
        assert.deepEqual(parseOutputs(next.output), stepOutputs);
      }
      const selection = { ...ctx, steps: { selection: { outputs: stepOutputs } } };
      const declaredOutputs = asRecord(eligibility.outputs);
      assert.ok(declaredOutputs);
      const outputs = Object.fromEntries(
        Object.entries(declaredOutputs).map(([key, expr]) => [
          key,
          evaluate(expr, selection) ?? "",
        ]),
      );
      const selectedManual = name === "workflow_dispatch" && testFile && testFile !== "all";
      const gatewayEnabled = selectedManual ? gatewaySelection !== undefined : isFull;
      const expectsImage = Boolean(isFull && !selectedManual);
      const jobContext = {
        ...ctx,
        needs: {
          eligibility: { outputs, result: "success" },
          "advisory-runtime-artifact": { result: expectsImage ? "success" : "skipped" },
        },
      };
      assert.equal(evaluate(producer.if, jobContext), expectsImage);
      const expectedGroups = {
        ...expected,
        openshell: expected.openshell?.filter((path) => !expectsImage || nativeBuilds.has(path)),
        "openshell-shared": expected.openshell?.filter(
          (path) => expectsImage && !nativeBuilds.has(path),
        ),
      };
      if (expectsImage) {
        const failed = {
          ...jobContext,
          needs: { ...jobContext.needs, "advisory-runtime-artifact": { result: "failure" } },
        };
        assert.equal(evaluate(gateway.if, failed), false);
        assert.equal(evaluate(shared.if, failed), false);
        assert.equal(evaluate(getJob(workflow, "openshell").if, failed), true);
        const slots = [getJob(workflow, "openshell"), shared].map((job) =>
          Number(evaluate(asRecord(job.strategy)?.["max-parallel"], jobContext)),
        );
        assert.equal(
          slots.reduce((a, b) => a + b, 0),
          10,
        );
      }
      assert.equal(evaluate(gateway.if, jobContext), gatewayEnabled);
      assert.equal(
        evaluate(podman.if, jobContext),
        isFull && !selectedManual,
        [name, ...labels, testFile, "podman"].filter(Boolean).join("/"),
      );
      if (isFull && !selectedManual) {
        assert.deepEqual(namedMatrix(podman, jobContext).inputs, [
          { lane: "dev-up-podman" },
          { lane: "qa-matrix" },
        ]);
      }
      if (gatewayEnabled) {
        if (!selectedManual) {
          const title = displayName(gateway, jobContext);
          assert.match(title, /^QA gateway routing \(agent\/chat, .* \+\d+\)$/);
        }
        assert.equal(
          gatewayFile === undefined ? "" : evaluate(gatewayFile, jobContext),
          gatewaySelection?.file ?? "",
          "The selected gateway file must reach the existing lane action",
        );
        for (const outcome of ["success", "failure"]) {
          const mediaContext = {
            ...jobContext,
            steps: { "native-browser-lane": { outcome } },
          };
          assert.equal(evaluate(media?.if, mediaContext), true);
          assert.equal(
            evaluate(mediaMissing, mediaContext),
            outcome === "success" && gatewaySelection?.media !== false ? "error" : "warn",
          );
        }
      }
      for (const group of matrixJobs) {
        const job = getJob(workflow, group);
        const label = [name, ...labels, group].join("/");
        const enabled = Boolean(expectedGroups[group]?.length);
        assert.equal(evaluate(job.if, jobContext), enabled, label);
        if (!enabled) {
          continue;
        }
        const { inputs: rows, names } = namedMatrix(job, jobContext);
        if (group !== "qa") {
          const files = rows.map(asRecord);
          const paths = files.map((row) => row?.file);
          assert.deepEqual(paths, expectedGroups[group], label);
          assert.equal(new Set(files.map((row) => row?.shard)).size, rows.length, label);
          // The two supporting paths sort before the withdrawal they help prove.
          const withdrawal = paths.indexOf(
            "tests/integration/openshell-optional-plugin-withdrawal-real.test.ts",
          );
          if (withdrawal >= 0) {
            assert.equal(
              names[withdrawal],
              "QA OpenShell (drivers/sandbox/openshell/withdraw-plugin +2 · openshell-optional-plugin-withdrawal)",
            );
          }
          continue;
        }
        assert.deepEqual(rows, expected.qa, label);
        assert.ok(expected.qa, label);
        if (!isFull && labels.includes(model)) {
          assert.deepEqual(names, [
            "QA matrix (agent/chat, agent/switch-model · kubernetes / OpenClaw)",
          ]);
        }
        for (const matrix of expected.qa) {
          const rowContext = { ...jobContext, matrix };
          for (const [variable, value] of [
            ["OCC_TEST_QA_INSTALLATION", matrix.installation],
            ["OCC_TEST_QA_PRESET", matrix.preset],
            ["OCC_TEST_QA_SCENARIOS", matrix.scenarios],
            ["OCC_TEST_QA_SOURCE_SHA", matrix.focused ? sha : "working-tree"],
            ["OCC_TEST_BROWSER_EXECUTABLE", matrix.focused ? "/usr/bin/google-chrome" : ""],
          ] as const) {
            assert.equal(
              evaluate(asRecord(qa.env)?.[variable], rowContext),
              value,
              label + ": " + variable,
            );
          }
          assert.equal(
            evaluate(selected.if, rowContext),
            matrix.focused && matrix.preset === "OpenClaw",
            label,
          );
          assert.equal(
            evaluate(codex.if, rowContext),
            matrix.focused && matrix.preset === "Codex",
            label,
          );
          assert.equal(evaluate(ordinary.if, rowContext), !matrix.focused, label);
        }
      }
      assert.match(result.summary, new RegExp(sha));
      if (!isFull) {
        assert.match(result.summary, new RegExp(base));
        assert.match(result.summary, new RegExp(head));
      }
    }
    const pathSelection = async (paths: string) => {
      const request = event([], { paths });
      const result = await run(request, "workflow_dispatch");
      assert.equal(result.status, 0, result.stderr);
      const outputs = parseOutputs(result.output);
      const job = { ...context(request, "workflow_dispatch"), needs: { eligibility: { outputs } } };
      const cells = namedMatrix(qa, job);
      const native = namedMatrix(podman, job);
      return {
        outputs,
        qa: cells.inputs,
        podman: native.inputs,
        names: [...cells.names, ...native.names],
        installations: namedMatrix(local, job).names,
      };
    };
    // The two outcomes share a browser and one Agent per installation. A topic,
    // its child and either outcome must never duplicate that setup.
    for (const paths of [
      "credentials/manage-source",
      "installation/remove-namespace",
      "credentials/manage-source,installation/remove-namespace",
    ]) {
      const selected = await pathSelection(paths);
      assert.deepEqual(selected.qa, [
        qaRow("compose", "Codex", "console-secrets", false),
        qaRow("kubernetes", "Codex", "console-secrets", false),
      ]);
      assert.equal(selected.outputs.paths, paths);
      assert.deepEqual(selected.names, [
        `QA matrix (${paths.replace(",", ", ")} · compose / Codex)`,
        `QA matrix (${paths.replace(",", ", ")} · kubernetes / Codex)`,
      ]);
      assert.equal(selected.outputs.podman, "false");
    }
    const chat = await pathSelection("agent/chat");
    const agent = await pathSelection("agent");
    assert.deepEqual(await pathSelection("agent,agent/chat"), agent);
    // Both requests run HTTP chat once per cell. Only the wider topic can
    // claim the provider change that shares a browser with the chat reply.
    assert.equal(chat.outputs.paths, "agent/chat");
    assert.ok(agent.outputs.paths?.split(",").includes("agent/switch-model"));
    assert.deepEqual(chat.podman, agent.podman);
    assert.deepEqual(chat.qa, agent.qa);
    assert.deepEqual(agent.podman, [{ lane: "qa-matrix" }]);
    assert.ok(chat.names.every((name) => name.includes("(agent/chat · ")));
    assert.equal(chat.outputs["oidc-title"], "agent/chat");
    assert.ok(
      agent.names.includes(
        "QA Podman (agent/chat, agent/switch-model · compose / OpenClaw / OpenShell)",
      ),
    );
    assert.deepEqual(agent.qa, [
      qaRow("compose", "Codex", "http-chat", false),
      qaRow("kubernetes", "Codex", "http-chat", false),
      qaRow("kubernetes", "OpenClaw", "http-chat", true),
      qaRow("compose", "OpenClaw", "http-chat", true),
    ]);
    // Several routing files need one native job. Only a single file can use --file.
    assert.equal(agent.outputs.oidc, "true");
    assert.equal(agent.outputs["oidc-file"], undefined);
    assert.equal(
      (await pathSelection("automation/manage-schedule")).outputs["oidc-file"],
      browserFile,
    );
    const install = await pathSelection("installation/initialize");
    assert.deepEqual(install.podman, [{ lane: "dev-up-podman" }]);
    assert.ok(
      install.installations.includes("QA installation (installation/initialize · k3d-keycloak)"),
    );
    // Vault and the standard Secret Driver must never share a cluster.
    const startup = await pathSelection("credentials/start-gateway");
    assert.deepEqual(startup.names, [
      "QA matrix (credentials/start-gateway · kubernetes / Codex)",
      "QA matrix (credentials/start-gateway · kubernetes / Codex / Vault)",
    ]);
    assert.deepEqual(startup.qa, [
      qaRow("kubernetes", "Codex", "gateway-startup-credentials", false),
      qaRow("kubernetes", "Codex", "vault-gateway-startup-credentials", true),
    ]);
    const focusedWithPaths = await run(event([keycloak], { paths: "agent" }));
    assert.equal(focusedWithPaths.status, 0);
    assert.equal(parseOutputs(focusedWithPaths.output).qa, "false");
    assert.equal(
      parseOutputs(focusedWithPaths.output).paths,
      "identity/sign-in,installation/initialize,network/enforce-egress,tooling/select-tests",
    );
    const triggers = asRecord(dispatcher.on);
    assert.ok(triggers);
    assert.deepEqual(Object.keys(triggers).sort(), [
      "pull_request",
      "schedule",
      "workflow_dispatch",
    ]);
    assert.deepEqual(triggers.schedule, [{ cron: "17 */6 * * *" }, { cron: "7 3,15 * * *" }]);

    // Independent ticks must not replace one another when main is unchanged.
    const concurrencyGroup = asRecord(dispatcher.concurrency)?.group;
    assert.ok(typeof concurrencyGroup === "string", "Missing advisory concurrency group");
    const groupFor = (ctx: ReturnType<typeof context>) =>
      concurrencyGroup.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression) =>
        String(evaluate(expression, ctx)),
      );
    const tick = context(event([]), "schedule");
    const nextTick = { ...tick, github: { ...tick.github, run_id: "124" } };
    assert.notEqual(groupFor(tick), groupFor(nextTick));
    assert.equal(
      evaluate(asRecord(dispatcher.concurrency)?.["cancel-in-progress"], nextTick),
      false,
    );

    // Admission and cancellation use the added label, while selection uses all current labels.
    for (const label of [keycloak, model, compose, "full-qa", "full-integ", "unrelated"]) {
      const payload = { ...event([keycloak, label]), action: "labeled", label: { name: label } };
      const ctx = context(payload);
      const allowed = label !== "unrelated" && label !== "full-integ";
      checkAdmission(ctx, allowed);
      assert.match(groupFor(ctx), allowed ? /pr-7/ : /run-123/);
      if (label === "full-integ") {
        assert.equal(
          evaluate(asRecord(dispatcher.concurrency)?.["cancel-in-progress"], ctx),
          false,
        );
      }
    }
    const bot = "dependabot[bot]";
    const manual = context(event([], { testFile: routingFile }), "workflow_dispatch");
    for (const ctx of [
      context(event([])),
      context(event([keycloak], { repo: "fork/oce" })),
      context(event(["full-qa"], { repo: "fork/oce" })),
      context(event([keycloak]), "pull_request", bot),
      context(event([keycloak], { author: bot })),
      context(event([]), "push"),
      context(event([], { testFile: routingFile }), "workflow_dispatch", bot),
      { ...manual, github: { ...manual.github, ref: "refs/heads/feature" } },
    ]) {
      checkAdmission(ctx, false);
    }
    async function assertRefused(
      selection: ReturnType<typeof run>,
      reason: string,
      diagnostic?: RegExp,
    ) {
      const result = await selection;
      assert.notEqual(result.status, 0, reason);
      assert.equal(result.output, "", reason);
      assert.equal(result.summary, "", reason);
      if (diagnostic) {
        assert.match(result.stderr, diagnostic, reason);
      }
      return result;
    }
    // A Full request must never select Quality, even with a prior QA label.
    const dispatch = event([]);
    const fullLabel = {
      ...event(["full-qa", "full-integ"]),
      action: "labeled",
      label: { name: "full-integ" },
    };
    for (const [payload, name, reason] of [
      [fullLabel, "pull_request", /Unexpected Advisory label/],
      [{ ...dispatch, schedule: "7 3,15 * * *" }, "schedule", /Unexpected Advisory schedule/],
      [
        { ...dispatch, inputs: { ...dispatch.inputs, lane: "all" } },
        "workflow_dispatch",
        /Unexpected Advisory lane/,
      ],
      [
        { ...dispatch, inputs: { ...dispatch.inputs, lane: "openshell", paths: "agent/chat" } },
        "workflow_dispatch",
        /Unexpected Advisory lane/,
      ],
      [event([], { testFile: qaFile, paths: "agent" }), "workflow_dispatch", /Choose one/],
    ] as const) {
      checkAdmission(context(payload, name), false);
      await assertRefused(run(payload, name), "Wrong QA request", reason);
    }
    for (const ctx of [
      { ...manual, github: { ...manual.github, workflow_ref: "other.yml@refs/heads/main" } },
      { ...manual, inputs: { ...manual.inputs, request: "full-integ" } },
      { ...manual, inputs: { ...manual.inputs, lane: "all" } },
      { ...manual, inputs: { ...manual.inputs, source_sha: sha } },
    ]) {
      assert.equal(evaluate(eligibility.if, ctx), false);
    }
    // A push reaching selection must fail before emitting any matrix or credentials.
    await assertRefused(run(event([]), "push"), "Unexpected push", /Unsupported Advisory event/);
    for (const path of [
      "tests/integration/unregistered.test.ts",
      routingFile + " ",
      routingFile + "\nqa=true",
    ]) {
      await assertRefused(
        run(event([], { testFile: path }), "workflow_dispatch"),
        "Invalid test_file",
        /test_file|selected file|manifest/i,
      );
    }
    await assertRefused(
      run(event([], { testFile: routingFile }), "workflow_dispatch", {
        GITHUB_REF: "refs/heads/feature",
      }),
      "Selected manual run from a branch",
    );
    for (const paths of [
      "agent/cha",
      "agent/",
      "agent/chat,",
      "agent,unknown",
      "identity/provision-staging",
      "repository/compare-downloads",
      " ",
    ]) {
      await assertRefused(run(event([], { paths }), "workflow_dispatch"), paths);
    }
    await assertRefused(
      run(event([], { paths: "agent" }), "workflow_dispatch", { GITHUB_REF: "refs/heads/feature" }),
      "Path outside main",
    );
    const openshellManifest = join(checkout, manifestDirectory, "openshell.json");
    const registeredOpenshell = await readFile(openshellManifest, "utf8");
    try {
      const manifest = parseManifest(registeredOpenshell);
      // The first tied maximum trades slots with the first row; neither other row moves.
      const [firstFile, middle, firstMax, secondMax] = full.openshell;
      assert.ok(firstFile && middle && firstMax && secondMax);
      const shard = (path: string, ...expectedTests: string[]) => ({
        path,
        expectedTests,
        ownership: { cases: Object.fromEntries(expectedTests.map((name) => [name, "agent/chat"])) },
      });
      await writeFile(
        openshellManifest,
        JSON.stringify({
          ...manifest,
          files: [
            shard(firstFile, "original case"),
            shard(middle, "single case"),
            shard(firstMax, "first case", "second case"),
            shard(secondMax, "third case", "fourth case"),
          ],
        }),
      );
      const tied = await run(event([]), "schedule");
      assert.equal(tied.status, 0, tied.stderr);
      const outputs = parseOutputs(tied.output);
      for (const group of ["openshell", "openshell-shared"]) {
        const rows = asRecord(JSON.parse(outputs[`${group}-matrix`]!))?.include;
        assert.ok(Array.isArray(rows));
        assert.deepEqual(
          rows.map((row: unknown) => asRecord(row)?.file),
          [firstMax, middle, firstFile, secondMax].filter(
            (entry) => nativeBuilds.has(entry) === (group === "openshell"),
          ),
        );
      }

      manifest.files.push({ path: routingFile });
      await writeFile(openshellManifest, JSON.stringify(manifest));
      await assertRefused(
        run(event([], { testFile: routingFile }), "workflow_dispatch"),
        "Ambiguous file across advisory jobs",
        /must match exactly one file/,
      );
    } finally {
      await writeFile(openshellManifest, registeredOpenshell);
    }
    await assertRefused(
      run(event([keycloak]), "pull_request", { GITHUB_SHA: head }),
      "Wrong checkout SHA",
    );
    const mismatch = await assertRefused(
      run(event([model], { baseSha: head })),
      "Wrong event base",
    );
    assert.ok(
      mismatch.stdout.includes(
        `::error title=PR merge parent mismatch::checkout=${sha} event_base=${head} event_head=${head} parent_count=2 first_parent=${base} second_parent=${head}`,
      ),
    );
    const malformed = await assertRefused(
      run(event([model], { baseSha: "invalid\n::notice::untrusted" })),
      "Malformed event base",
    );
    assert.match(malformed.stdout, /event_base=invalid /);
    assert.doesNotMatch(malformed.stdout, /::notice::untrusted/);
    // Full selection must reject an empty manifest; focused selection requires its fixed file.
    const notKeycloak = (path: string) => !path.includes("keycloak");
    for (const [lane, labels, keep, reason] of [
      ["openshell", ["full-qa"], () => false, "Empty OpenShell manifest"],
      ["dev-up-k3d", ["full-qa"], () => false, "Empty local installation manifest"],
      ["dev-up-k3d", [keycloak], notKeycloak, "Missing fixed file"],
    ] as const) {
      const path = join(checkout, manifestDirectory, lane + ".json");
      const original = await readFile(path, "utf8");
      try {
        const manifest = parseManifest(original);
        manifest.files = manifest.files.filter(({ path }) => keep(path));
        await writeFile(path, JSON.stringify(manifest));
        await assertRefused(run(event(labels)), reason);
      } finally {
        await writeFile(path, original);
      }
    }
  });

  test("Merge QA verifies the protected merge and cannot replace CI or a label request", async () => {
    const caller = await readWorkflow("qa-merge");
    const { workflow, quality } = await loadAdvisoryWorkflow();
    const extra = getJob(caller, "extra");
    const [verify] = getSteps(getJob(caller, "verify"));
    assert.ok(verify && typeof verify.run === "string");
    assert.deepEqual(Object.keys(asRecord(caller.on) ?? {}), ["workflow_dispatch"]);
    assert.equal(extra.needs, "verify");
    assert.equal(extra.uses, quality.uses);
    assert.deepEqual(extra.secrets, quality.secrets);
    const repoName = "openclaw/openclaw-enterprise";
    const sha = "a".repeat(40);
    const ref = "refs/heads/main";
    const github = {
      event_name: "workflow_dispatch",
      event: { inputs: { merge_sha: sha, paths: "agent/chat@compose/Codex" } },
      workflow: caller.name,
      workflow_ref: `${repoName}/.github/workflows/qa-merge.yml@${ref}`,
      ref,
      ref_protected: true,
      sha,
      workflow_sha: sha,
      run_attempt: "1",
      run_id: "11",
    };
    const source = {
      state: "closed",
      merged_at: "2026-12-15T01:00:00Z",
      merge_commit_sha: sha,
      base: { repo: { full_name: repoName }, ref: "main" },
    };
    // Feed real workflow code GitHub's response shape without reading live PRs.
    const verifySource = (pulls: unknown[], requested = sha) =>
      bash(`gh() { printf '%s' "$PULLS"; }\n${verify.run}`, repo, {
        PULLS: JSON.stringify(pulls),
        GITHUB_WORKFLOW_REF: github.workflow_ref,
        GITHUB_REF_PROTECTED: "true",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_SHA: sha,
        GITHUB_WORKFLOW_SHA: sha,
        GITHUB_REPOSITORY: repoName,
        MERGE_SHA: requested,
      }).status;
    assert.equal(verifySource([source]), 0);
    const other = "b".repeat(40);
    assert.notEqual(verifySource([source], other), 0);
    for (const pulls of [
      [],
      [{ ...source, merged_at: null }],
      [{ ...source, merge_commit_sha: other }],
      [{ ...source, base: { ...source.base, ref: "feature" } }],
      [{ ...source, base: { ...source.base, repo: { full_name: "other/repo" } } }],
    ]) {
      assert.notEqual(verifySource(pulls), 0);
    }

    const inputs = { lane: "", source_sha: "", patch_base: "", ...asRecord(extra.with) };
    const ctx = { github, inputs };
    const eligibility = getJob(workflow, "eligibility");
    assert.equal(evaluate(eligibility.if, ctx), true);
    for (const change of [
      { ref_protected: false },
      { workflow_sha: other },
      { run_attempt: "2" },
      { workflow_ref: github.workflow_ref.replace("qa-merge", "qa-advisory") },
    ]) {
      assert.equal(evaluate(eligibility.if, { inputs, github: { ...github, ...change } }), false);
    }
    for (const id of ["impact", "ci-required", "preflight"]) {
      assert.equal(evaluate(getJob(workflow, id).if, ctx), false);
    }
    const queue = asRecord(workflow.concurrency);
    assert.ok(queue);
    const group = (event_name: string, run_id: string, request: object) =>
      evaluate(queue.group, { github: { ...github, event_name, run_id }, inputs: request });
    const groups = [
      group("workflow_dispatch", "11", inputs),
      group("workflow_dispatch", "12", inputs),
      group("pull_request", "13", asRecord(quality.with)!),
      group("push", "14", {}),
    ];
    assert.equal(new Set(groups).size, groups.length);
    assert.equal(evaluate(queue["cancel-in-progress"], ctx), false);
  });

  test("Merge QA admits only requested scenario and configuration pairs before setup", () => {
    const sha = "a".repeat(40);
    const repository = "openclaw/openclaw-enterprise";
    const sender = { login: "maintainer", type: "User" };
    const env = {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_WORKFLOW: "Merge QA",
      GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/qa-merge.yml@refs/heads/main`,
      GITHUB_REPOSITORY: repository,
      GITHUB_REF: "refs/heads/main",
      GITHUB_REF_TYPE: "branch",
      GITHUB_REF_PROTECTED: "true",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SHA: sha,
      GITHUB_WORKFLOW_SHA: sha,
      GITHUB_ACTOR: sender.login,
      GITHUB_TRIGGERING_ACTOR: sender.login,
    };
    const plan = (paths: string, inputs: Record<string, string> = {}, context = env) =>
      planEvent({ sender, inputs: { merge_sha: sha, paths, ...inputs } }, context);

    // Each cell keeps its own selectors and credentials. Two owners of
    // console-secrets must share one Kubernetes installation and cleanup.
    const chat = "agent/chat@compose/Codex";
    const podman = "agent/switch-model@compose/OpenClaw/Podman/OpenShell";
    const openclaw = "agent/chat@kubernetes/OpenClaw";
    const cells = plan(
      [
        chat,
        chat,
        "observability/trace-audit@compose/Codex",
        "credentials@kubernetes/Codex",
        "credentials/manage-source@kubernetes/Codex",
        "installation/remove-namespace@kubernetes/Codex",
        "credentials/start-gateway@kubernetes/Codex/Vault",
        openclaw,
        podman,
      ].join(","),
    );
    assert.deepEqual(
      cells.invocations.map((job) => ("matrix" in job ? job.matrix : job.lane)),
      [
        qaRow("compose", "Codex", "agent-audit,http-chat", false),
        qaRow("kubernetes", "Codex", "console-secrets,gateway-startup-credentials", false),
        qaRow("kubernetes", "Codex", "vault-gateway-startup-credentials", true),
        qaRow("kubernetes", "OpenClaw", "http-chat", true),
        { installation: "compose", preset: "OpenClaw", scenarios: "model-ui" },
      ],
    );
    // The Podman selector proves two outcomes. Only the requested one gets credit.
    assert.deepEqual(
      cells.invocations.at(-1)?.cases.map((item) => item.paths),
      [["agent/switch-model"]],
    );

    const proxy = "network/enforce-egress@gateway-routing";
    const single = plan(proxy);
    assert.deepEqual(
      single.invocations.map((job) => job.file),
      ["tests/integration/agent-network-proxy-kubernetes-real.test.ts"],
    );
    assert.equal(advisoryJobs(single.invocations).consumers.size, 0);

    // A second routing file uses the same cluster. OpenShell shares the
    // runtime build with that cluster, while installation jobs stay separate.
    const upstream = "tests/integration/openshell-upstream-real.test.ts";
    const keycloak = "tests/integration/dev-up-k3d-keycloak-real.test.ts";
    const shared = plan(
      [
        proxy,
        "agent/chat@gateway-routing",
        `drivers/sandbox/openshell@${upstream}`,
        `identity/sign-in@${keycloak}`,
        "installation/initialize@dev-up-podman",
      ].join(","),
    );
    assert.deepEqual(
      shared.invocations.map(({ lane, file }) => [lane, file]),
      [
        ["openshell", upstream],
        ["dev-up-k3d", keycloak],
        ["gateway-routing", ""],
        ["dev-up-podman", ""],
      ],
    );
    const { consumers } = advisoryJobs(shared.invocations);
    assert.deepEqual(
      [...consumers].map((job) => job.lane),
      ["openshell", "gateway-routing"],
    );

    // A valid sibling must not hide a bad pair or grant a PR-only configuration.
    for (const paths of [
      "",
      " ",
      "all",
      "all@compose/Codex",
      "agent/chat",
      chat + ",",
      chat + "@other",
      chat + ",unknown@compose/Codex",
      chat + ",agent/chat@unknown",
      `${openclaw},${podman},agent/switch-model@kubernetes/OpenClaw`,
      chat + ",agent/chat@" + keycloak,
      "drivers/sandbox/openshell@openshell",
      "agent/chat@qa-matrix",
    ]) {
      assert.throws(() => plan(paths), assert.AssertionError, paths);
    }
    // A missing payload must never fall through to the ordinary all-jobs default.
    assert.throws(() => planEvent({ sender }, env), assert.AssertionError);
    for (const inputs of [
      { lane: "all" },
      { test_file: keycloak },
      { merge_sha: "b".repeat(40) },
    ]) {
      assert.throws(() => plan(chat, inputs), assert.AssertionError);
    }
    for (const change of [
      { GITHUB_WORKFLOW: "QA Matrix Requests" },
      { GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/qa-advisory.yml@refs/heads/main` },
      { GITHUB_WORKFLOW_SHA: "b".repeat(40) },
      { GITHUB_REF_PROTECTED: "false" },
      { GITHUB_TRIGGERING_ACTOR: "someone-else" },
    ]) {
      assert.throws(() => plan(chat, {}, { ...env, ...change }), assert.AssertionError);
    }
  });

  test("focused advisory QA validates its inputs and materializes only the selected provider", async (t) => {
    const { workflow, selected, ordinary, codex } = await loadAdvisoryWorkflow();
    const openai = { OPENAI_API_KEY: "${{ secrets.OPENAI_API_KEY }}" };
    assert.deepEqual(selected.env, openai);
    assert.deepEqual(ordinary.env, {
      CODEX_ACCESS_TOKEN: "${{ secrets.CODEX_ACCESS_TOKEN }}",
      ...openai,
    });
    assert.equal(selected.if, "matrix.focused && matrix.preset == 'OpenClaw'");
    assert.equal(codex.if, "matrix.focused && matrix.preset == 'Codex'");
    assert.deepEqual(codex.env, { CODEX_ACCESS_TOKEN: "${{ secrets.CODEX_ACCESS_TOKEN }}" });
    assert.equal(ordinary.if, "${{ !matrix.focused }}");
    assert.partialDeepStrictEqual(getJob(workflow, "qa").env, {
      OCC_TEST_QA_OPENAI_MODEL: "${{ matrix.focused && vars.OCC_TEST_OPENAI_MODEL || '' }}",
      OCC_TEST_QA_SOURCE_SHA: "${{ matrix.focused && github.sha || 'working-tree' }}",
    });
    const podman = getJob(workflow, "podman");
    const podmanStep = getSteps(podman).find(
      ({ name }) => name === "Materialize selected QA credentials",
    );
    assert.ok(podmanStep);
    assert.equal(podman.environment, "integration-qa-pr");
    assert.equal(podmanStep.if, "matrix.lane == 'qa-matrix'");
    assert.deepEqual(podmanStep.env, openai);
    const podmanEnv = asRecord(podman.env);
    assert.ok(podmanEnv);
    assert.partialDeepStrictEqual(podmanEnv, {
      OCC_TEST_QA_CONTAINER_ENGINE: "podman",
      OCC_TEST_QA_SANDBOX_DRIVER: "openshell",
      OCC_TEST_QA_INSTALLATION: "compose",
      OCC_TEST_QA_PRESET: "OpenClaw",
      OCC_TEST_QA_SCENARIOS: "model-ui",
      OCC_TEST_QA_OPENAI_MODEL: "${{ vars.OCC_TEST_OPENAI_MODEL }}",
    });
    const root = await fixture(t);
    const cases = [
      ["", "model", 1],
      ["key", " ", 1],
      ["synthetic-key", "synthetic-model", 0],
    ] as const;
    // Run both real credential steps. The materializer selects the matrix and validates its
    // required inputs before it can write the key-file path to GITHUB_ENV.
    for (const [name, step, jobEnv] of [
      [
        "focused",
        selected,
        {
          OCC_TEST_QA_INSTALLATION: "kubernetes",
          OCC_TEST_QA_PRESET: "OpenClaw",
          OCC_TEST_QA_SCENARIOS: "model-ui",
        },
      ],
      [
        "podman",
        podmanStep,
        Object.fromEntries(
          Object.entries(podmanEnv).map(([key, value]) => {
            assert.ok(typeof value === "string");
            return [key, value];
          }),
        ),
      ],
    ] as const) {
      assert.ok(typeof step.run === "string" && step.run);
      for (const [index, [key, model, expected]] of cases.entries()) {
        const runRoot = join(root, name + index);
        await mkdir(runRoot);
        const environment = join(runRoot, "environment");
        const result = bash(step.run, repo, {
          ...jobEnv,
          RUNNER_TEMP: runRoot,
          GITHUB_ENV: environment,
          OPENAI_API_KEY: key,
          CODEX_ACCESS_TOKEN: "",
          OCC_TEST_QA_OPENAI_MODEL: model,
        });
        assert.equal(result.status, expected, result.stderr);
        if (expected === 0) {
          const entries = (await readFile(environment, "utf8")).trim();
          const path = /^OCC_TEST_QA_OPENAI_KEY_FILE=(.+)\nOCC_TEST_QA_ARTIFACTS=.*$/.exec(
            entries,
          )?.[1];
          assert.ok(path, "Expected exactly the key-file entry followed by the artifact entry");
          assert.equal(await readFile(path, "utf8"), key);
          assert.equal((await stat(path)).mode & 0o777, 0o600);
          assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);
          assert.ok(!result.stdout.includes(key));
        } else {
          await assert.rejects(stat(join(runRoot, "qa-matrix-credentials")), { code: "ENOENT" });
        }
      }
    }
    // A focused Codex scenario must receive only its selected provider token.
    const runRoot = join(root, "codex");
    await mkdir(runRoot);
    const environment = join(runRoot, "environment");
    assert.ok(typeof codex.run === "string" && codex.run);
    const result = bash(codex.run, repo, {
      RUNNER_TEMP: runRoot,
      GITHUB_ENV: environment,
      CODEX_ACCESS_TOKEN: "synthetic-codex-token",
      OPENAI_API_KEY: "",
      OCC_TEST_QA_INSTALLATION: "kubernetes",
      OCC_TEST_QA_PRESET: "Codex",
      OCC_TEST_QA_SCENARIOS: "vault-gateway-startup-credentials",
    });
    assert.equal(result.status, 0, result.stderr);
    const entries = (await readFile(environment, "utf8")).trim();
    const path = /^OCC_TEST_QA_CODEX_TOKEN_FILE=(.+)\nOCC_TEST_QA_ARTIFACTS=.*$/.exec(entries)?.[1];
    assert.ok(path, "Expected only the Codex token-file entry and artifact entry");
    assert.equal(await readFile(path, "utf8"), "synthetic-codex-token");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.ok(!result.stdout.includes("synthetic-codex-token"));
  });

  test("Advisory budget counts all jobs across overlapping pushes and never qualifies a PR", async (t) => {
    const root = await fixture(t);
    const { dispatcher, workflow, quality } = await loadAdvisoryWorkflow();
    const json = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));
    // Build API fixtures from the workflow's actual full matrices and display names.
    const selector = getSteps(getJob(workflow, "eligibility")).find((s) => s.id === "selection");
    const event = join(root, "event");
    const output = join(root, "output");
    await json(event, {});
    const selected = bash(String(selector?.run), repo, {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_PATH: event,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: join(root, "summary"),
    });
    assert.equal(selected.status, 0, selected.stderr);
    const outputs = parseOutputs(await readFile(output, "utf8"));
    const context = { needs: { eligibility: { outputs } } };
    const build = parseWorkflow(
      await readFile(join(repo, ".github/workflows/ci-runtime-artifact.yml"), "utf8"),
    );
    const planned = Object.keys(workflow.jobs).flatMap((job) => {
      const spec = getJob(workflow, job);
      if (job !== "eligibility" && ![spec.needs].flat().includes("eligibility")) {
        return [];
      }
      const strategy = asRecord(spec.strategy);
      const matrix = strategy && asRecord(evaluate(strategy.matrix, context));
      const rows = matrix?.include ?? [{}];
      assert.ok(Array.isArray(rows));
      const action =
        spec.steps && getSteps(spec).find((s) => s.uses === "./.github/actions/run-ci-lane");
      return rows.map((row: Record<string, string>, jobIndex: number) => {
        const name = displayName(spec, { ...context, matrix: row });
        return {
          job,
          jobIndex,
          lane: row.lane ?? asRecord(asRecord(action)?.with)?.lane,
          name: spec.uses ? name + " / " + getJob(build, "build").name : name,
        };
      });
    });
    const budget = (mode: string, ...dirs: string[]) =>
      spawnSync(process.execPath, ["scripts/ci/qa-advisory-budget.mjs", mode, ...dirs], {
        cwd: repo,
        encoding: "utf8",
      });
    const stamp = (second: number) =>
      new Date(Date.UTC(2026, 11, 10, 0, 0, second)).toISOString().replace(".000Z", "Z");
    async function trial(id: number, pr = false) {
      const dir = join(root, String(id));
      await mkdir(dir);
      const sha = String(id).repeat(40);
      const identity = { runId: String(id), attempt: "2", sha };
      const status = {
        head_sha: pr ? "a".repeat(40) : sha,
        run_attempt: 2,
        status: "completed",
        conclusion: "success",
      };
      const repository = { full_name: "openclaw/openclaw-enterprise" };
      const run = {
        ...status,
        id,
        repository,
        head_repository: repository,
        path: ".github/workflows/qa-advisory.yml",
        name: "QA Matrix Advisory",
        event: pr ? "pull_request" : "push",
        head_branch: pr ? "feature" : "main",
        created_at: stamp(id),
        updated_at: stamp(id + 300),
      };
      await json(join(dir, "run.json"), run);
      if (pr) {
        await writeFile(join(dir, "merge-sha.txt"), sha);
      }
      const jobs = [];
      for (const { name, lane, job, jobIndex } of planned) {
        const start = id + (lane ? 150 : job === "eligibility" ? 5 : 70);
        jobs.push({
          ...status,
          name,
          run_id: id,
          id: id * 100 + jobs.length,
          labels: [lane ? "pool1" : "pool2"],
          created_at: stamp(start - 5),
          started_at: stamp(start),
          completed_at: stamp(start + 60),
        });
        if (lane) {
          const artifact = join(dir, `qa-timing-${job}-${jobIndex}-attempt-2`);
          await mkdir(artifact);
          const phase = { outcome: "success", elapsedMs: 1000 };
          await json(join(artifact, "qa-phase-timing.json"), {
            ...identity,
            lane,
            job,
            jobIndex,
            selection: "advisory",
            complete: true,
            result: "success",
            verification: "success",
            actionOutcome: "success",
            elapsedMs: 4000,
            residualMs: 0,
            phases: {
              setup: phase,
              run: phase,
              cleanup: phase,
              retention: { ...phase, outcome: "measured" },
            },
          });
        }
      }
      await json(join(dir, "jobs.json"), { total_count: jobs.length, jobs });
      return { dir, identity, run, jobs };
    }

    const first = await trial(1);
    const dirs = [first.dir];
    for (let id = 2; id <= 7; id++) {
      dirs.push((await trial(id)).dir);
    }
    const burst = budget("burst", ...dirs);
    assert.equal(burst.status, 0, burst.stderr);
    const report = JSON.parse(burst.stdout);
    const lanes = planned.filter((row) => row.lane).length;
    assert.equal(report.qualified, true);
    assert.equal(report.peakSlots.pool1, lanes * 7);
    assert.equal(report.runs[0].runnerMinutes, planned.length);
    assert.equal(report.runs[0].cleanupMs, lanes * 1000);
    assert.equal(report.runs[0].maxPickupMs, 5000);
    assert.match(budget("burst", ...dirs.slice(0, 6), first.dir).stderr, /Duplicate run/);

    const pr = await trial(8, true);
    assert.equal(JSON.parse(budget("observe", pr.dir).stdout).qualified, false);
    assert.notEqual(budget("burst", ...dirs.slice(0, 6), pr.dir).status, 0);
    assert.notEqual(budget("cold", first.dir).status, 0);
    await json(join(first.dir, "cold.json"), { ...first.identity, cold: true, evidence: "audit" });
    // A manual path filter can keep the same display names and omit cases.
    await json(join(first.dir, "run.json"), { ...first.run, event: "workflow_dispatch" });
    const selection = { run: "1", attempt: "2", sha: first.identity.sha };
    await json(join(first.dir, "selection.json"), { ...selection, paths: [] });
    assert.match(budget("cold", first.dir).stderr, /Partial dispatch/);
    await json(join(first.dir, "selection.json"), {
      ...selection,
      paths: outputs.paths?.split(","),
    });
    assert.equal(budget("cold", first.dir).status, 0);
    // The caller now shares its run and job list with Full and ordinary CI.
    // Only the complete Quality plan can contribute runner time.
    const current = { ...first.run, name: dispatcher.name, event: "workflow_dispatch" };
    const jobs = first.jobs.map((job) => ({ ...job, name: `${quality.name} / ${job.name}` }));
    const skipped = {
      id: 199,
      run_id: first.run.id,
      head_sha: first.run.head_sha,
      run_attempt: 2,
      status: "completed",
      conclusion: "skipped",
      name: "Quality / CI Impact",
    };
    const save = (rows: unknown[]) =>
      json(join(first.dir, "jobs.json"), { total_count: rows.length, jobs: rows });
    await json(join(first.dir, "run.json"), current);
    await save([...jobs, skipped, { ...skipped, id: 198, name: "Reject invalid manual request" }]);
    const nested = budget("cold", first.dir);
    assert.equal(nested.status, 0, nested.stderr);
    assert.equal(JSON.parse(nested.stdout).runs[0].runnerMinutes, planned.length);
    for (const [details, reason] of [
      [{ event: "schedule", schedule: "7 3,15 * * *" }, /Unexpected Advisory schedule/],
      [{ inputs: { lane: "all" } }, /Unexpected Advisory lane/],
      [
        { event: "pull_request", action: "labeled", label: { name: "full-integ" } },
        /Unexpected Advisory label/,
      ],
    ] as const) {
      await json(join(first.dir, "run.json"), { ...current, ...details });
      assert.match(budget("observe", first.dir).stderr, reason);
    }
    await json(join(first.dir, "run.json"), current);
    await save([...jobs, { ...skipped, conclusion: "success" }]);
    assert.match(budget("cold", first.dir).stderr, /Incomplete full job list/);
    await save([...jobs, { ...skipped, name: "Quality / QA matrix (unplanned)" }]);
    assert.match(budget("cold", first.dir).stderr, /Incomplete full job list/);
    await save([...jobs, { ...skipped, run_attempt: 1 }]);
    assert.match(budget("cold", first.dir).stderr, /mismatch for run_attempt/);
    await save([{ ...jobs[0], conclusion: "skipped" }, ...jobs.slice(1)]);
    assert.match(budget("cold", first.dir).stderr, /mismatch for conclusion/);
    await save([first.jobs[0], ...jobs.slice(1)]);
    assert.match(budget("cold", first.dir).stderr, /Unexpected or duplicate job/);
    await save(first.jobs);
    // The second attempt still counts from the original creation time.
    await json(join(first.dir, "run.json"), { ...first.run, updated_at: stamp(1201) });
    const late = budget("cold", first.dir);
    assert.equal(late.status, 1);
    assert.equal(JSON.parse(late.stdout).runs[0].elapsedMs, 1_200_000);
    const receipt = join(first.dir, "qa-timing-qa-0-attempt-2", "qa-phase-timing.json");
    const failedCleanup = JSON.parse(await readFile(receipt, "utf8"));
    failedCleanup.phases.cleanup.outcome = "failure";
    await json(receipt, failedCleanup);
    assert.match(budget("observe", first.dir).stderr, /Incomplete cleanup/);
    await json(receipt, { ...failedCleanup, attempt: "1" });
    assert.match(budget("observe", first.dir).stderr, /mismatch for attempt/);
    await json(join(first.dir, "jobs.json"), {
      total_count: first.jobs.length - 1,
      jobs: first.jobs.slice(1),
    });
    assert.match(budget("observe", first.dir).stderr, /Incomplete full job list/);
  });
}
