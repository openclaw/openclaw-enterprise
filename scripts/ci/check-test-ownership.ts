import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path/posix";

import { qaSelectors, selectQaMatrix } from "../../tests/helpers/qa-selection.mjs";
import { runtimeImageSmokeTests } from "./direct-tests.ts";
import smokeScenarios from "./first-agent-smoke/scenarios.json" with { type: "json" };
import { fullEnd2EndLane, fullIntegrationJobs } from "./full-integration-plan.ts";
import { planAdvisory } from "./qa-advisory.mjs";
import { matrixStages } from "./qa-matrix-stages.ts";
import catalog from "./qa-scenarios.json" with { type: "json" };
import { isRecord, record } from "./records.ts";
import { aliasCase } from "./selector-configurations.ts";
import { isTestSource, reachable, testModule } from "./test-declarations.ts";
import { baselineLanes, installedLanes, loadTestSuites } from "./test-suites.ts";

const manifest = "scripts/ci/test-suites.json";
const qa = new Set(catalog.qa);
const end2end = new Set(catalog.end2end);

function checkCatalog() {
  const paths = [...catalog.qa, ...catalog.end2end];
  const all = new Set(paths);
  assert.equal(all.size, paths.length, "Duplicate scenario in qa-scenarios.json");
  for (const path of all) {
    const parts = path.split("/");
    assert.ok(
      parts.length > 1 &&
        parts[0] !== "all" &&
        parts.every((part) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(part)),
      `Invalid scenario: ${path}`,
    );
    while (parts.length > 1) {
      parts.pop();
      assert.ok(!all.has(parts.join("/")), `A scenario cannot also be a topic: ${path}`);
    }
  }
}

type Entry = {
  path: string;
  expectedTests?: string[];
  ownership?: {
    scenario?: string;
    targetWorkflow?: string;
    cases?: Record<string, unknown>;
    outcomeChecks?: Record<string, unknown>;
    supportingChecks?: Record<string, unknown>;
    conditionalChecks?: Record<string, { scenario: string; stages?: string[]; requires: string[] }>;
    selectors?: Record<string, Record<string, unknown>>;
    sharesCasesAndChecksWith?: string;
    isolationReason?: string;
  };
};
type Lane = { files: Entry[]; prepare?: { selfProvisionedFiles?: string[] } };
type Registration = { lane: string; file: Entry; selfProvisioned: boolean };
type Index = Map<string, Registration>;

function index(lanes: Record<string, Lane>) {
  const files: Index = new Map();
  for (const [lane, suite] of Object.entries(lanes)) {
    for (const file of suite.files) {
      assert.ok(!files.has(file.path), `Multiple lanes for ${file.path}`);
      files.set(file.path, {
        lane,
        file,
        selfProvisioned: suite.prepare?.selfProvisionedFiles?.includes(file.path) ?? false,
      });
    }
  }
  return files;
}

function checkOwner(value: unknown, target: unknown, label: string) {
  const owners = isRecord(value) ? Object.values(value) : [value];
  assert.ok(target === undefined || target === "end2end", `Unknown workflow for ${label}`);
  const allowed = target === "end2end" ? end2end : qa;
  assert.ok(
    owners.length > 0 && new Set(owners).size === owners.length,
    `Missing or repeated owner for ${label}`,
  );
  for (const owner of owners) {
    assert.ok(
      typeof owner === "string" && allowed.has(owner),
      `${label}: unknown ${target ?? "QA"} scenario ${String(owner)}. See scripts/ci/qa-scenarios.json`,
    );
  }
}

function checkSelectors(
  selectors: Record<string, Record<string, unknown>>,
  files: Index,
  prior: Entry["ownership"],
  changedSource: boolean,
) {
  const { features } = matrixStages(false);
  assert.deepEqual(
    Object.keys(selectors).sort(),
    [...qaSelectors].sort(),
    "QA selectors must match qa-selection.mjs",
  );
  // Full Integration uses the default profiles. A shared selector can
  // have different configurations on an Advisory request.
  const { cells } = selectQaMatrix({
    OCC_TEST_QA_INSTALLATION: "all",
    OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES: "0",
  });
  for (const [name, selector] of Object.entries(selectors)) {
    const full = cells.filter((cell) => cell.scenarios.includes(name)).map((cell) => cell.cell);
    assert.deepEqual(
      selector.fullIntegration,
      full,
      `${name}: wrong Full Integration configurations`,
    );
    assert.ok(!selector.targetWorkflow || !full.length, `Unexpected End2End matrix case: ${name}`);
    const {
      scenario,
      outcomes,
      aliasOf,
      targetWorkflow,
      advisory,
      advisoryLabels,
      otherConfigurations,
    } = selector;
    assert.ok(
      (Array.isArray(advisory) && advisory.length) ||
        (Array.isArray(otherConfigurations) && otherConfigurations.length),
      `Missing configurations for ${name}`,
    );
    assert.equal(
      [scenario, outcomes, aliasOf].filter((value) => value !== undefined).length,
      1,
      `Specify one scenario, outcomes map or alias for ${name}`,
    );
    const before = prior?.selectors?.[name];
    if (before && !changedSource) {
      assert.deepEqual(selector.calls, before.calls, `${name}: keep the existing calls`);
      assert.equal(selector.aliasCase, before.aliasCase, `${name}: keep the existing alias case`);
      assert.equal(aliasOf, before.aliasOf, `${name}: keep the existing alias`);
    }
    if (selector.calls !== undefined) {
      const { calls } = selector;
      assert.ok(
        Array.isArray(calls) &&
          calls.length &&
          new Set(calls).size === calls.length &&
          typeof scenario === "string",
        `${name}: invalid QA calls`,
      );
      for (const path of calls) {
        const called = files.get(path)?.file.ownership;
        assert.ok(
          called?.scenario === scenario && called.targetWorkflow === targetWorkflow,
          `${name}: owner differs from ${path}`,
        );
      }
    }
    if (aliasOf !== undefined) {
      assert.ok(
        typeof aliasOf === "string" &&
          !selector.calls &&
          !targetWorkflow &&
          !advisory &&
          !advisoryLabels,
        `Invalid QA alias for ${name}`,
      );
      aliasCase(aliasOf, files.get(aliasOf)?.file.ownership?.cases ?? {}, selector.aliasCase);
      continue;
    }
    assert.ok(
      typeof scenario === "string" || isRecord(outcomes),
      `Invalid selector owner for ${name}`,
    );
    assert.ok(
      !targetWorkflow || (!advisory && !advisoryLabels),
      `End2End selector in Advisory: ${name}`,
    );
    checkOwner(scenario ?? outcomes, targetWorkflow, name);
    if (advisory || advisoryLabels) {
      const stages = features.get(name);
      assert.deepEqual(
        new Set(stages?.map(({ path }) => path)),
        new Set(isRecord(outcomes) ? Object.values(outcomes) : [scenario]),
        `Every hosted outcome of ${name} must have a verification stage`,
      );
    }
  }
}

function ownedCases({ file, lane }: Registration, files: Index, validate = true) {
  let owner = file.ownership;
  if (owner?.sharesCasesAndChecksWith !== undefined) {
    const shared = files.get(owner.sharesCasesAndChecksWith);
    assert.ok(
      shared?.lane === lane && shared.file.ownership?.cases && !owner.cases,
      `Invalid shared cases for ${file.path}`,
    );
    owner = shared.file.ownership;
  }
  const names = new Map<string, boolean>();
  function add(name: string, required = true) {
    assert.ok(name && !names.has(name), `Duplicate case in ${file.path}: ${name}`);
    names.set(name, required);
  }
  for (const group of [owner?.cases, owner?.outcomeChecks, owner?.supportingChecks]) {
    for (const [name, value] of Object.entries(group ?? {})) {
      add(name);
      if (validate) {
        checkOwner(value, owner?.targetWorkflow, `${file.path} / ${name}`);
      }
    }
  }
  for (const [name, check] of Object.entries(file.ownership?.conditionalChecks ?? {})) {
    for (const stage of check.stages ?? [""]) {
      add(
        name.replace("${stage}", stage),
        !check.requires.includes("OCC_TEST_VAULT_CONFIGURATION_FILE"),
      );
    }
    if (validate) {
      checkOwner(check.scenario, undefined, name);
    }
  }
  return names;
}

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

// An ordinary CI caller either owns the whole file or assigns each distinct
// registration to one feature. Neither form changes the runner's file list.
function checkFileOwners(
  path: string,
  owner: unknown,
  names: (string | null)[],
  prior: unknown,
  installed = false,
) {
  assert.ok(isRecord(owner), `${path}: missing scenario ownership`);
  assert.ok(
    Object.keys(owner).every((key) => ["scenario", "cases", "isolationReason"].includes(key)),
    `${path}: invalid file ownership`,
  );
  // A file can return to one owner after the other flows move or retire.
  // Neither form of ownership may combine distinct flows that still run.
  if (isRecord(prior) && isRecord(prior.cases)) {
    const previousByOwner = new Map<string, unknown>();
    for (const name of names) {
      if (!name || !Object.hasOwn(prior.cases, name)) {
        continue;
      }
      const scenario: unknown = isRecord(owner.cases) ? owner.cases[name] : owner.scenario;
      if (typeof scenario === "string") {
        assert.ok(
          !previousByOwner.has(scenario) || previousByOwner.get(scenario) === prior.cases[name],
          `${path}: keep case owners for distinct scenarios`,
        );
        previousByOwner.set(scenario, prior.cases[name]);
      }
    }
  }
  if (owner.scenario !== undefined) {
    assert.ok(
      typeof owner.scenario === "string" && owner.cases === undefined,
      `${path}: choose file or case ownership`,
    );
    checkOwner(owner.scenario, undefined, path);
    return;
  }
  const cases = owner.cases;
  assert.ok(isRecord(cases) && Object.keys(cases).length, `${path}: missing case owners`);
  const expected = new Set(names);
  for (const name of expected) {
    assert.ok(name && Object.hasOwn(cases, name), `${path}: missing owner for ${name}`);
  }
  for (const [name, scenario] of Object.entries(cases)) {
    assert.ok(name && typeof scenario === "string", `${path}: missing owner for ${name}`);
    if (installed) {
      assert.ok(!name.startsWith("generated: "), `${path}: assign the emitted test title`);
    } else {
      assert.ok(expected.has(name), `${path}: no registration for ${name}`);
    }
    checkOwner(scenario, undefined, `${path} / ${name}`);
  }
}

// Go and interface sketches run outside the Node suite manifests. Read the
// sources without building packages, starting fixtures or changing build tags.
function checkDirectTests(base: string) {
  const pathToOwners = "scripts/ci/baseline-direct.json";
  const owners = record(JSON.parse(readFileSync(pathToOwners, "utf8")));
  const previous = git("ls-tree", "--name-only", base, "--", pathToOwners)
    ? record(JSON.parse(git("show", `${base}:${pathToOwners}`)))
    : {};
  const sketches = "scripts/interface-sketches/";
  const cache = new Map<string, ReturnType<typeof testModule>>();
  function readSketch(path: string) {
    let item = cache.get(path);
    if (!item) {
      item = testModule(path, existsSync(path) ? readFileSync(path, "utf8") : "", sketches);
      cache.set(path, item);
    }
    return item;
  }
  const paths = git(
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--",
    "*_test.go",
    `:(glob)${sketches}*.test.ts`,
  ).split("\0");
  const remaining = new Set(Object.keys(owners));
  for (const path of paths) {
    if (!path || !existsSync(path)) {
      continue;
    }
    let names;
    if (path.endsWith(".go")) {
      const source = readFileSync(path, "utf8");
      // Exclude setup hooks, helpers, comments and sample Go code in raw strings.
      const code = source.replace(
        /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`[^`]*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
        " ",
      );
      names = [...code.matchAll(/^\s*func\s+((?:Test|Fuzz|Example)(?![a-z])[\w]*)\s*\(/gm)]
        .map((match) => match[1]!)
        .filter((name) => name !== "TestMain");
      if (!names.length) {
        continue;
      }
    } else {
      names = [...reachable(path, readSketch).values()].flatMap((item) => item.read().names);
    }
    checkFileOwners(path, owners[path], names, previous[path]);
    remaining.delete(path);
  }
  assert.equal(remaining.size, 0, `No test source for ${[...remaining].join(", ")}`);
}

function previousFiles(base: string, changed: Set<string>, current: Record<string, Lane>) {
  const before = (path: string) => record(JSON.parse(git("show", `${base}:${path}`)));
  const lanes = record(before(manifest).lanes);
  const previous: Record<string, Lane> = {};
  for (const [name, reference] of Object.entries(lanes)) {
    if (typeof reference === "string") {
      const path = join("scripts/ci", reference);
      previous[name] = (
        changed.has(path) || changed.has(manifest) ? before(path) : current[name]
      ) as Lane;
    } else {
      previous[name] = record(reference) as Lane;
    }
  }
  return index(previous);
}

// Compare registrations with the base, including changes to imported tests.
type Change = { added: (string | null)[]; removed: Set<string | null>; setup: boolean };

function changes(base: string, changed: Set<string>, files: Index, previous: Index) {
  const changes = new Map<string, Change>();
  const sources = [...changed].filter((path) => isTestSource(path));
  const prior = new Set(git("ls-tree", "-r", "--name-only", "-z", base, "--", "tests").split("\0"));
  const cache = new Map<string, ReturnType<typeof testModule>>();
  function read(path: string, before = false) {
    const fromGit = before && changed.has(path);
    const key = fromGit ? `${base}:${path}` : path;
    let item = cache.get(key);
    if (!item) {
      if (fromGit) {
        item = testModule(path, prior.has(path) ? git("show", key) : "");
      } else {
        item = testModule(path, existsSync(path) ? readFileSync(path, "utf8") : "");
      }
      cache.set(key, item);
    }
    return item;
  }
  const reached = new Set<string>();
  for (const [path, { file, lane }] of files) {
    const after = reachable(path, read);
    const installed = installedLanes.has(lane);
    if (baselineLanes.has(lane) || installed) {
      const prior = previous.get(path)?.file.ownership;
      const names: (string | null)[] = [...(file.expectedTests ?? [])];
      if (file.ownership?.scenario === undefined || prior?.cases) {
        if (installed) {
          // Installed suites import helpers with unused registrations. Require
          // literal entry titles here. The reporter checks the actual imported
          // and generated titles, including rows outside expectedTests.
          for (const name of read(path).read().names) {
            if (name && !name.startsWith("generated: ")) {
              names.push(name);
            }
          }
          // An edit alone cannot prove an imported or generated flow retired.
          // Remove retired titles from the case map before switching to a file owner.
          if (
            file.ownership?.scenario !== undefined ||
            !sources.some((source) => after.has(source))
          ) {
            names.push(...Object.keys(prior?.cases ?? {}));
          }
        } else {
          names.push(...[...after.values()].flatMap((item) => item.read().names));
        }
      }
      checkFileOwners(path, file.ownership, names, prior, installed);
    }
    if (!sources.length) {
      continue;
    }
    for (const key of after.keys()) {
      reached.add(key);
    }
    const before = previous.has(path)
      ? reachable(path, (key) => read(key, true))
      : new Map<string, ReturnType<typeof testModule>>();
    if (previous.has(path) && !sources.some((key) => after.has(key) || before.has(key))) {
      continue;
    }
    const current = [...after.values()].map((item) => item.read());
    const old = [...before.values()].map((item) => item.read());
    const names = old.flatMap((item) => item.names);
    const removed = new Set(old.flatMap((item) => [...item.names, ...item.checks]));
    for (const item of current) {
      for (const name of [...item.names, ...item.checks]) {
        removed.delete(name);
      }
    }
    const added = current
      .flatMap((item) => item.names)
      .filter((name) => {
        const index = names.indexOf(name);
        if (index === -1) {
          return true;
        }
        names.splice(index, 1);
        return false;
      });
    const setup = [...after].some(
      ([key, item]) =>
        item.read().installationCalls > (before.get(key)?.read().installationCalls ?? 0),
    );
    changes.set(path, { added, removed, setup });
  }
  for (const helper of sources) {
    if (reached.has(helper) || !existsSync(helper)) {
      continue;
    }
    const current = read(helper).read();
    const old = read(helper, true).read();
    assert.ok(
      current.names.every((name) => old.names.includes(name)) &&
        current.installationCalls <= old.installationCalls,
      `No registered test imports ${helper}`,
    );
  }
  return changes;
}

// Check workflow ownership before and after splitting the hosted OpenShell jobs.
function checkRunTags(suites: Record<string, unknown>, lanes: Record<string, Lane>) {
  const tags = record(suites.runTags);
  const { ci, full } = record(suites.groups);
  assert.ok(Array.isArray(ci) && Array.isArray(full), "Missing CI or Full Integration group");
  assert.deepEqual(
    Object.keys(tags).sort(),
    Object.keys(lanes).sort(),
    "Label every lane exactly once",
  );
  for (const group of [ci, full]) {
    assert.equal(new Set(group).size, group.length, "Repeated lane in selection");
    for (const lane of group) {
      assert.ok(Object.hasOwn(lanes, lane), `Unknown lane ${lane}`);
    }
  }
  for (const [lane, { files }] of Object.entries(lanes)) {
    const expected = [];
    if (ci.includes(lane)) {
      assert.ok(
        files.every((file) => !file.ownership?.targetWorkflow),
        `End2End on merge: ${lane}`,
      );
      expected.push("require-on-every-merge");
    }
    // The OpenShell caller also runs the private model files on their own runners.
    if (full.includes(lane) || (lane === "openshell-private-model" && full.includes("openshell"))) {
      assert.ok(
        files.every(
          (file) => (file.ownership?.targetWorkflow === "end2end") === (lane === fullEnd2EndLane),
        ),
        `Wrong Full Integration workflow for ${lane}`,
      );
      expected.push("full-integ");
    }
    assert.deepEqual(tags[lane], expected, `${lane}: run tags must match the selected groups`);
  }
  return full;
}

// A native image or staging caller can reuse a file's owners while
// selecting different tests, credentials and build targets.
function checkDirectCallers(base: string, files: Index, runTags: Record<string, unknown>) {
  const path = "scripts/ci/direct-test-callers.json";
  const callers = record(JSON.parse(readFileSync(path, "utf8")));
  const previous = git("ls-tree", "--name-only", base, "--", path)
    ? record(JSON.parse(git("show", `${base}:${path}`)))
    : {};
  const retained = new Set<string>();
  const sources = new Set(
    git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0"),
  );
  const owners = new Set([
    "scripts/ci/baseline-direct.json",
    "scripts/ci/first-agent-smoke/scenarios.json",
  ]);
  const seen = new Set<string>();
  for (const [name, caller] of Object.entries(callers)) {
    const {
      source,
      entry,
      selection,
      executor,
      tags,
      scenario,
      owners: reference,
      files: selected,
    } = record(caller);
    assert.ok(
      typeof source === "string" && sources.has(source) && existsSync(source),
      `${name}: missing caller source`,
    );
    assert.ok(
      typeof entry === "string" && entry.trim() && readFileSync(source, "utf8").includes(entry),
      `${name}: missing caller entry`,
    );
    assert.ok(typeof selection === "string" && selection.trim(), `${name}: missing configuration`);
    const local = !source.startsWith("scripts/ci/") && !source.startsWith(".github/");
    const bridge =
      source === ".github/workflows/container-check.yml" && entry === "openclaw-bridge-tests";
    const journey = typeof scenario === "string" && end2end.has(scenario);
    assert.equal(
      executor,
      local ? "local" : bridge ? "build" : journey ? "end2end" : "qa-matrix",
      `${name}: wrong executor for this caller`,
    );
    const key = JSON.stringify([source, selection]);
    assert.ok(!seen.has(key), `${name}: repeated direct configuration`);
    seen.add(key);
    if (Object.hasOwn(previous, name)) {
      const prior = record(previous[name]);
      if (prior.source === source && prior.entry === entry && prior.selection === selection) {
        retained.add(JSON.stringify([source, entry]));
      }
    }
    assert.equal(
      [selected, reference, scenario].filter((x) => x !== undefined).length,
      1,
      `${name}: choose one owner source`,
    );
    if (selected !== undefined) {
      // One native runtime invocation spans several lane manifests. Resolve
      // its actual ordered list against the unique file index.
      const paths = selected === "runtimeImageSmokeTests" ? runtimeImageSmokeTests : selected;
      assert.ok(
        Array.isArray(paths) && paths.length && new Set(paths).size === paths.length,
        `${name}: invalid file selection`,
      );
      for (const file of paths) {
        assert.ok(files.has(file), `${name}: unregistered direct test ${file}`);
      }
    } else if (reference !== undefined) {
      assert.ok(
        typeof reference === "string" && owners.has(reference) && existsSync(reference),
        `${name}: invalid owner reference`,
      );
    } else {
      assert.ok(
        typeof scenario === "string" && (qa.has(scenario) || end2end.has(scenario)),
        `${name}: unknown scenario`,
      );
    }
    // The Go command runs inside the first baseline lane. A standalone
    // invocation of those Go tests has its own build constraints.
    const expected = name === "go-baseline-linux" ? runTags["checks-baseline-1"] : [];
    assert.deepEqual(tags, expected, `${name}: invalid direct run tags`);
  }
  for (const [name, caller] of Object.entries(previous)) {
    if (Object.hasOwn(callers, name)) {
      continue;
    }
    const { source, entry } = record(caller);
    assert.ok(typeof source === "string" && typeof entry === "string");
    // Both native architectures use one command. An unchanged sibling
    // explains why the command remains after one configuration retires.
    if (retained.has(JSON.stringify([source, entry]))) {
      console.warn(
        `${name}: shared caller in ${source}. Verify that ${entry} no longer runs this configuration.`,
      );
      continue;
    }
    assert.ok(
      !sources.has(source) || !existsSync(source) || !readFileSync(source, "utf8").includes(entry),
      `${name}: caller still exists`,
    );
  }
}

function checkRegistrations(base: string) {
  checkDirectTests(base);
  const changed = new Set([
    ...git(
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      base,
      "--",
      "tests",
      manifest,
      "scripts/ci/test-suites",
    ).split("\0"),
    ...git("ls-files", "-z", "--others", "--exclude-standard", "--", "tests").split("\0"),
  ]);
  const suites = record(loadTestSuites(manifest));
  const lanes = suites.lanes as Record<string, Lane>;
  checkRunTags(suites, lanes);
  if (lanes.openshell) {
    const full = record(loadTestSuites(manifest, "full-integration"));
    const expected = checkRunTags(full, full.lanes as Record<string, Lane>);
    // Check the tagged source against the actual job table, independently
    // of the runner's expansion of the OpenShell files.
    const source = record(JSON.parse(readFileSync(manifest, "utf8")));
    if (source.groups === undefined) {
      const matrix: unknown = JSON.parse(
        readFileSync("scripts/ci/full-integration-lanes.json", "utf8"),
      );
      const jobs = fullIntegrationJobs(source, matrix, "all");
      const results = Object.values(jobs).flat();
      assert.deepEqual(results.sort(), [...expected].sort(), "Full Integration job mismatch");
    }
  }
  const files = index(lanes);
  checkDirectCallers(base, files, record(suites.runTags));
  const previous = previousFiles(base, changed, lanes);
  const knownLanes = new Set([...previous.values()].map(({ lane }) => lane));
  const edits = changes(base, changed, files, previous);

  for (const [path, registration] of files) {
    const { file, lane, selfProvisioned } = registration;
    const owner = file.ownership;
    const old = previous.get(path);
    // The matrix registers one wrapper title. Its selectors own the outcomes.
    const required = (file.expectedTests ?? []).filter(
      (name) => lane !== "qa-matrix" || !old?.file.expectedTests?.includes(name),
    );
    const change = edits.get(path);
    const moved = old?.lane !== lane;
    // New installations require a reviewable incompatibility. Ordinary files
    // reuse the owning lane's preparation and teardown without an extra job.
    if (
      (moved && (!knownLanes.has(lane) || lane === "openshell" || lane === "dev-up-k3d")) ||
      (selfProvisioned && !old?.selfProvisioned) ||
      change?.setup
    ) {
      assert.ok(
        typeof owner?.isolationReason === "string" && owner.isolationReason.trim(),
        `${path}: reuse an existing fixture or explain isolation in ownership.isolationReason`,
      );
    }
    if (baselineLanes.has(lane) || installedLanes.has(lane)) {
      continue;
    }
    const names = new Set([...(change?.added ?? []), ...required]);
    // Compare effective cases, including inherited and conditional evidence.
    // A retired owner can disappear from today's catalog.
    const cases = ownedCases(registration, files);
    for (const [title, required] of old ? ownedCases(old, previous, false) : []) {
      if (!change?.removed.has(title)) {
        names.add(title);
        assert.ok(
          !required || cases.get(title) !== false,
          `${path}: required check became optional: ${title}`,
        );
      }
    }
    assert.ok(owner, `${path}: missing scenario ownership in ${lane}`);
    if (lane === "qa-matrix") {
      assert.ok(
        owner.selectors && !owner.scenario && !owner.cases,
        `${path}: expected QA selectors`,
      );
      checkSelectors(owner.selectors, files, old?.file.ownership, changed.has(path));
      assert.equal(
        names.size,
        0,
        "Add checks to an existing QA selector or register a new selector",
      );
      continue;
    }
    if (owner.scenario !== undefined) {
      assert.ok(
        typeof owner.scenario === "string" && !cases.size,
        `${path}: choose file or case ownership`,
      );
      checkOwner(owner.scenario, owner.targetWorkflow, path);
      const remaining = Object.entries(old?.file.ownership?.cases ?? {})
        .filter(([title]) => !change?.removed.has(title))
        .map(([, scenario]) => scenario);
      assert.ok(new Set(remaining).size <= 1, `${path}: keep case owners for distinct scenarios`);
      continue;
    }
    assert.ok(cases.size, `${path}: missing case owners`);
    for (const name of names) {
      assert.ok(
        name && cases.has(name),
        `${path}: missing owner for ${name ?? "generated test family"}`,
      );
    }
  }
}

const [base, ...extra] = process.argv.slice(2);
assert.ok(base && !extra.length, "Usage: node scripts/ci/check-test-ownership.ts <base>");
checkCatalog();
checkOwner(smokeScenarios, undefined, "First Agent Smoke");
checkRegistrations(git("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`).trim());
const plan = planAdvisory({ paths: "all" });
for (const job of plan.invocations) {
  if (!("matrix" in job)) {
    continue;
  }
  const { matrix } = job;
  // The same selection code drives the worker and hosted credential setup.
  // A row must run together on one compatible installation.
  const { cells } = selectQaMatrix({
    OCC_TEST_QA_INSTALLATION: matrix.installation,
    OCC_TEST_QA_PRESET: matrix.preset,
    OCC_TEST_QA_SCENARIOS: matrix.scenarios,
  });
  assert.equal(cells.length, 1);
  assert.deepEqual(cells[0]?.scenarios, matrix.scenarios.split(","));
}
console.log(
  `Checked ${qa.size} QA and ${end2end.size} End2End scenarios. Advisory selects ${plan.invocations.length} jobs.`,
);
