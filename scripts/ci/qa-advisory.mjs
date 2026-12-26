// Eligibility runs before tool setup. Use only the Node built-ins on the runner.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

import catalog from "./qa-scenarios.json" with { type: "json" };

// These are the existing installation boundaries and the order of their callers.
// "focused" selects a credential policy. Filtering scenarios must not change it.
const fullQa = [
  {
    installation: "compose",
    preset: "Codex",
    scenarios: "console-secrets,agent-audit,http-chat",
    focused: false,
  },
  {
    installation: "kubernetes",
    preset: "Codex",
    scenarios: "console-secrets,http-chat,gateway-startup-credentials,teams",
    focused: false,
  },
  {
    installation: "kubernetes",
    preset: "Codex",
    scenarios: "vault-gateway-startup-credentials",
    focused: true,
  },
  { installation: "kubernetes", preset: "OpenClaw", scenarios: "http-chat", focused: true },
  { installation: "compose", preset: "OpenClaw", scenarios: "http-chat", focused: true },
];

const podmanModel = { installation: "compose", preset: "OpenClaw", scenarios: "model-ui" };
const qaScenarios = new Set(catalog.qa);

function matrixConfiguration(row, podman) {
  const configuration = [row.installation, row.preset];
  if (podman) {
    configuration.push("Podman", "OpenShell");
  } else if (row.scenarios === "vault-gateway-startup-credentials") {
    configuration.push("Vault");
  }
  return configuration;
}

function advisorySetup({ file, lane, matrix, podman }) {
  if (matrix) {
    // The Podman job already names its container engine.
    return matrixConfiguration(matrix, podman)
      .filter((part) => part !== "Podman")
      .join(" / ");
  }
  if (podman || lane === "gateway-routing") {
    return "";
  }
  // File jobs can cover the same path on different installations.
  return basename(file)
    .replace(/^dev-up-/, "")
    .replace(/(?:-real)?\.test\.(?:mjs|ts)$/, "");
}

export function advisoryJobTitle(job) {
  const setup = advisorySetup(job);
  const direct = [];
  const support = [];
  for (const item of job.cases) {
    const group = item.kind === "support" ? support : direct;
    group.push(...item.paths);
  }
  // Keep direct results ahead of supporting checks in the Actions sidebar.
  const paths = [...new Set([...direct.sort(), ...support.sort()])];
  function title(count) {
    const more = count < paths.length ? ` +${paths.length - count}` : "";
    return `${paths.slice(0, count).join(", ")}${more}${setup ? " · " + setup : ""}`;
  }
  // Leave room for the job label. Always show at least one whole path.
  let count = paths.length;
  while (count > 1 && title(count).length > 80) {
    count -= 1;
  }
  return title(count);
}

function files(lane) {
  const { files } = JSON.parse(
    readFileSync(new URL(`./test-suites/${lane}.json`, import.meta.url), "utf8"),
  );
  assert.ok(files.length > 0, `Missing files for ${lane}`);
  return files;
}

function owners(value) {
  const paths = typeof value === "string" ? [value] : Object.values(value);
  assert.ok(
    paths.length && paths.every((path) => qaScenarios.has(path)),
    "Invalid or missing Advisory owner. Use a QA path from scripts/ci/qa-scenarios.json",
  );
  assert.equal(new Set(paths).size, paths.length, "Repeated Advisory owner");
  return paths;
}

// Match whole segments. An overlapping topic and scenario select one case with
// one set of requested outcomes, even when its caller also checks other features.
function request(input, merge) {
  assert.ok(typeof input === "string" && input, "Expected a topic or scenario");
  const requested = input.split(",").map((item) => {
    const value = item.trim();
    assert.ok(value, "Empty Advisory path");
    if (!merge) {
      return { part: value };
    }
    const [part, configuration, ...extra] = value.split("@");
    assert.ok(part && part !== "all" && configuration && !extra.length, "Invalid Merge QA pair");
    return { part, configuration };
  });
  const matches = ({ part, configuration }, placement, path) =>
    (!merge || configuration === placement) &&
    (input === "all" || path === part || path.startsWith(part + "/"));
  const select = (placement) => (path) => requested.some((pair) => matches(pair, placement, path));
  function resolved(jobs) {
    // Validate each pair against the final jobs. A path in a different
    // configuration cannot satisfy a missing or unauthorized selection.
    const outcomes = jobs.flatMap(({ lane, file, matrix, podman, cases }) => {
      const placement = matrix
        ? matrixConfiguration(matrix, podman).join("/")
        : fileConfiguration(lane, file);
      return cases.flatMap((item) => item.paths.map((path) => ({ placement, path })));
    });
    assert.ok(
      requested.every((pair) =>
        outcomes.some(({ placement, path }) => matches(pair, placement, path)),
      ),
      "Unknown or unavailable Advisory path",
    );
    return [...new Set(outcomes.map(({ path }) => path))].sort();
  }
  return { select, resolved };
}

function fileConfiguration(lane, file) {
  return lane === "openshell" || lane === "dev-up-k3d" ? file : lane;
}

const firstAgentSource = "tests/integration/local-first-agent-real.test.mjs";

// The Compose entry owns the common checks for both installation wrappers
// and their direct k3d caller. The conditional audit checks need a live Agent.
/** @returns {{checks: Record<string, string>, callers: string[]}} */
export function firstAgentSupport() {
  const entries = files("openshell");
  const owner = entries.find((entry) => entry.ownership.caseSource === firstAgentSource);
  assert.ok(owner, "Missing First Agent support owner");
  const sibling = entries.find((entry) => entry.ownership.sharesCasesAndChecksWith === owner.path);
  assert.ok(sibling, "Missing First Agent Kubernetes wrapper");
  const checks = owner.ownership.supportingChecks;
  assert.ok(checks && Object.keys(checks).length, "Missing First Agent support checks");
  return { checks, callers: [firstAgentSource, owner.path, sibling.path] };
}

function fileCases(entry, entries, select, scheduled = false) {
  const { ownership, path, expectedTests } = entry;
  const shared = ownership.sharesCasesAndChecksWith;
  const source = shared ? entries.find((other) => other.path === shared)?.ownership : ownership;
  assert.ok(
    source?.cases &&
      !(shared && (ownership.cases || ownership.outcomeChecks || ownership.supportingChecks)),
    "Invalid shared Advisory cases",
  );
  assert.deepEqual(
    Object.keys(source.cases).sort(),
    [...expectedTests].sort(),
    `Missing or extra ownership in ${path}`,
  );
  const seen = new Set();
  const cases = [];
  function add(name, kind, owner) {
    assert.ok(name && !seen.has(name), `Repeated Advisory case in ${path}`);
    seen.add(name);
    const paths = owners(owner).filter(select);
    if (paths.length) {
      cases.push({ file: path, name, kind, paths });
    }
  }
  for (const [name, owner] of Object.entries(source.cases)) {
    add(name, "case", owner);
  }
  // These children depend on their parent fixture. They cannot be started
  // directly with the runner's top-level --test-name filter.
  for (const [name, owner] of Object.entries(source.outcomeChecks ?? {})) {
    assert.equal(typeof owner, "string", "Each outcome needs one Advisory owner");
    add(name, "case", owner);
  }
  if (!scheduled || source.caseSource !== firstAgentSource) {
    for (const [name, owner] of Object.entries(source.supportingChecks ?? {})) {
      add(name, "support", owner);
    }
  }
  for (const [name, check] of Object.entries(ownership.conditionalChecks ?? {})) {
    // Advisory does not supply the optional Vault or Slack inputs. Its fresh
    // Kubernetes first-Agent installation always provisions an audit reader.
    if (check.requires.includes("OCC_TEST_VAULT_CONFIGURATION_FILE")) {
      continue;
    }
    assert.ok(
      check.requires.includes("fresh-kubernetes-installation") &&
        check.requires.includes("audit-reader"),
      "Unrecognized Advisory prerequisites",
    );
    for (const stage of check.stages ?? [""]) {
      add(name.replace("${stage}", stage), "support", check.scenario);
    }
  }
  return cases;
}

// A path limits which results get credit. The runner still executes each
// selected file in full, including the other outcomes that share its fixture.
export function requiredAdvisoryChecks(lane) {
  const entries = files(lane);
  return entries.flatMap((entry) => fileCases(entry, entries, () => true));
}

function matrixInvocations(entry, select, labels, testFile) {
  const {
    path,
    ownership: { selectors },
  } = entry;
  if (labels) {
    if (!labels.has("qa-openclaw-model-ui")) {
      return [];
    }
    const name = "model-ui";
    const owner = selectors[name];
    assert.equal(owner.advisoryLabels["qa-openclaw-model-ui"], "kubernetes/OpenClaw");
    return [
      {
        lane: "qa-matrix",
        file: path,
        podman: false,
        matrix: { installation: "kubernetes", preset: "OpenClaw", scenarios: name, focused: true },
        cases: [{ file: path, name, kind: "selector", paths: owners(owner.outcomes) }],
      },
    ];
  }
  const scheduled = new Set();
  const installations = new Set();
  const invocations = [];
  for (const row of [...fullQa, podmanModel]) {
    const podman = row === podmanModel;
    const placement = matrixConfiguration(row, podman).join("/");
    // Split selectors in separate rows would each start and tear down a
    // complete installation, even when no selector appears twice.
    assert.ok(!installations.has(placement), `Reuse the existing QA installation for ${placement}`);
    installations.add(placement);
    const cases = [];
    for (const name of row.scenarios.split(",")) {
      const selector = selectors[name];
      const key = `${name}:${placement}`;
      assert.ok(
        !scheduled.has(key) && selector?.advisory?.includes(placement),
        `Invalid Advisory configuration for ${name}`,
      );
      scheduled.add(key);
      assert.ok(
        !selector.aliasOf &&
          !selector.targetWorkflow &&
          Boolean(selector.scenario) !== Boolean(selector.outcomes),
        `Invalid Advisory owner for ${name}`,
      );
      const paths = owners(selector.scenario ?? selector.outcomes).filter(select(placement));
      if (paths.length) {
        cases.push({ file: path, name, kind: "selector", paths });
      }
    }
    if (cases.length) {
      const matrix = { ...row, scenarios: cases.map(({ name }) => name).join(",") };
      invocations.push({ lane: "qa-matrix", file: podman ? "" : path, podman, matrix, cases });
    }
  }
  const declared = Object.values(selectors).flatMap((s) => s.advisory ?? []);
  assert.equal(scheduled.size, declared.length, "Missing Advisory configuration");
  return invocations.filter((job) => !testFile || job.file === testFile);
}

const labelFiles = new Map([
  ["qa-openshell-compose", "tests/integration/local-first-agent-openshell-real.test.mjs"],
  ["qa-openshell-k3d", "tests/integration/local-first-agent-openshell-k3d-real.test.mjs"],
  ["qa-keycloak-installation", "tests/integration/dev-up-k3d-keycloak-real.test.ts"],
]);

export function planAdvisory({
  paths,
  merge = false,
  testFile = "",
  labels = undefined,
  eventName = "workflow_dispatch",
}) {
  assert.ok(
    ["pull_request", "schedule", "workflow_dispatch"].includes(eventName),
    "Unsupported Advisory event",
  );
  const { select, resolved } = request(paths, merge);
  const invocations = [];
  const seen = new Set();
  const matrix = files("qa-matrix");
  assert.equal(matrix.length, 1, "Expected one Advisory matrix caller");
  const lanes = new Map(
    ["openshell", "dev-up-k3d", "gateway-routing", "dev-up-podman"].map((lane) => [
      lane,
      files(lane),
    ]),
  );
  if (testFile) {
    const candidates = [
      matrix,
      lanes.get("openshell"),
      lanes.get("dev-up-k3d"),
      lanes.get("gateway-routing"),
    ].flat();
    assert.equal(
      candidates.filter(({ path }) => testFile === path).length,
      1,
      "test_file must match exactly one file in the planned advisory jobs.",
    );
  }
  const focusedFiles = new Set();
  if (labels) {
    for (const [label, path] of labelFiles) {
      if (labels.has(label)) {
        focusedFiles.add(path);
      }
    }
  }
  for (const [lane, entries] of lanes) {
    if (lane === "openshell" && eventName === "schedule") {
      // Preserve the first largest shard's early slot and every other relative slot.
      const first = entries.reduce((a, b) =>
        b.expectedTests.length > a.expectedTests.length ? b : a,
      );
      const index = entries.indexOf(first);
      [entries[0], entries[index]] = [first, entries[0]];
    }
    const selected = [];
    for (const entry of entries) {
      assert.ok(!seen.has(entry.path), "Repeated Advisory file");
      seen.add(entry.path);
      if ((labels && !focusedFiles.delete(entry.path)) || (testFile && testFile !== entry.path)) {
        continue;
      }
      const cases = fileCases(
        entry,
        entries,
        select(fileConfiguration(lane, entry.path)),
        eventName === "schedule",
      );
      if (cases.length) {
        selected.push({ file: entry.path, cases });
      }
    }
    if (lane === "openshell" || lane === "dev-up-k3d") {
      for (const selection of selected) {
        invocations.push({ lane, ...selection, podman: false });
      }
    } else if (selected.length) {
      // Routing has one cluster. The runner can focus one file or run the whole
      // lane. Multiple matching files must never prepare the cluster twice.
      const file = lane === "gateway-routing" && selected.length === 1 ? selected[0].file : "";
      invocations.push({
        lane,
        file,
        podman: lane === "dev-up-podman",
        cases: selected.flatMap((item) => item.cases),
      });
    }
  }
  assert.equal(focusedFiles.size, 0, "Missing file for a focused Advisory label");
  invocations.push(...matrixInvocations(matrix[0], select, labels, testFile));
  return { paths: resolved(invocations), invocations };
}

// Full Integration uses the same dispatcher. A legacy dispatch can omit lane,
// and a local plan has no cron field. Never reinterpret a different request.
export function checkAdvisoryRequest(event, eventName) {
  if (eventName === "schedule" && event.schedule !== undefined) {
    assert.equal(event.schedule, "17 */6 * * *", "Unexpected Advisory schedule");
  }
  if (eventName === "workflow_dispatch") {
    const inputs = event.inputs;
    assert.ok(
      inputs === undefined || (inputs && typeof inputs === "object" && !Array.isArray(inputs)),
      "Invalid Advisory inputs",
    );
    assert.ok(inputs?.lane === undefined || inputs.lane === "advisory", "Unexpected Advisory lane");
    const { test_file: file = "", paths = "" } = inputs ?? {};
    assert.ok(typeof file === "string" && typeof paths === "string", "Invalid Advisory filters");
    assert.ok(!file || !paths, "Choose one of paths and test_file.");
  }
  if (eventName === "pull_request" && (event.action === "labeled" || event.label !== undefined)) {
    const label = event.label?.name?.toLowerCase();
    assert.ok(
      label === "full-qa" || label === "qa-openclaw-model-ui" || labelFiles.has(label),
      "Unexpected Advisory label",
    );
  }
}

const mergeWorkflow = "openclaw/openclaw-enterprise/.github/workflows/qa-merge.yml@refs/heads/main";

function planMerge(event, env) {
  assert.ok(
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_WORKFLOW === "Merge QA" &&
      env.GITHUB_WORKFLOW_REF === mergeWorkflow &&
      env.GITHUB_REPOSITORY === "openclaw/openclaw-enterprise" &&
      env.GITHUB_REF === "refs/heads/main" &&
      env.GITHUB_REF_PROTECTED === "true" &&
      env.GITHUB_RUN_ATTEMPT === "1",
    "Invalid Merge QA caller",
  );
  const actor = env.GITHUB_ACTOR;
  assert.ok(
    actor?.trim() &&
      actor.toLowerCase() !== "dependabot[bot]" &&
      actor === env.GITHUB_TRIGGERING_ACTOR &&
      actor === event.sender?.login &&
      event.sender.type === "User",
    "Invalid Merge QA actor",
  );
  const { merge_sha: sha, paths } = event.inputs ?? {};
  assert.ok(
    typeof sha === "string" &&
      /^[a-f0-9]{40}$/.test(sha) &&
      sha === env.GITHUB_SHA &&
      sha === env.GITHUB_WORKFLOW_SHA,
    "Invalid Merge QA source",
  );
  assert.ok(
    typeof paths === "string" && paths.trim() && Object.keys(event.inputs).length === 2,
    "Invalid Merge QA inputs",
  );
  return { ...planAdvisory({ paths, merge: true }), focused: false, testFile: "" };
}

// Only main dispatch can supply filters. A PR label selects its fixed callers
// and never grants a new configuration to a path or to another event.
export function planEvent(event, env) {
  // A missing event must not take the default for a local preview.
  const eventName = env.GITHUB_EVENT_NAME ?? "";
  // Never let a malformed merge request fall through to the manual "all" default.
  if (
    env.GITHUB_WORKFLOW === "Merge QA" ||
    env.GITHUB_WORKFLOW_REF === mergeWorkflow ||
    Object.hasOwn(event.inputs ?? {}, "merge_sha")
  ) {
    return planMerge(event, env);
  }
  checkAdvisoryRequest(event, eventName);
  const labels = new Set((event.pull_request?.labels ?? []).map(({ name }) => name.toLowerCase()));
  const focused = eventName === "pull_request" && !labels.has("full-qa");
  const inputs = eventName === "workflow_dispatch" ? event.inputs : undefined;
  const file = inputs?.test_file ?? "";
  const requested = inputs?.paths ?? "";
  if (eventName === "workflow_dispatch") {
    assert.equal(env.GITHUB_REF, "refs/heads/main", "Manual selection requires refs/heads/main.");
  }
  const testFile = file === "all" ? "" : file;
  const plan = planAdvisory({
    paths: requested || "all",
    testFile,
    labels: focused ? labels : undefined,
    eventName,
  });
  return { ...plan, focused, testFile };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [flag, paths, ...extra] = process.argv.slice(2);
  assert.ok(
    flag === "--paths" && paths && !extra.length,
    "Usage: node scripts/ci/qa-advisory.mjs --paths <topic-or-scenario,...|all>",
  );
  console.log(JSON.stringify(planAdvisory({ paths }), null, 2));
}
