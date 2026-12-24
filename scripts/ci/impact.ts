#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import {
  constants,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, TextDecoder } from "node:util";

// A BOM in a Git path is filename data, not an encoding marker.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type Classification =
  | { mode: "full" | "docs"; reason: string; category: string }
  | { mode: "tests"; reason: string; category: string; lanes: string[] };

type LaneFile = Record<string, unknown> & { path: string };
type LaneManifest = Record<string, unknown> & { files: LaneFile[] };

class InspectionError extends Error {
  readonly category: string;

  constructor(message: string, category = "unavailable") {
    super(message);
    this.category = category;
  }
}

function gitStatus(...args: string[]) {
  const result = spawnSync("git", args, { encoding: null, stdio: "ignore" });
  return result.error ? null : result.status;
}

// The output limit of one Git command.
const outputLimit = 64 * 1024 * 1024;

// `input`, when given, is the command's standard input (for --batch modes).
function gitWith(input: string | undefined, args: string[], maxBuffer = outputLimit) {
  const result = spawnSync("git", args, {
    encoding: null,
    maxBuffer,
    ...(input === undefined ? {} : { input }),
  });
  if (result.error || result.status !== 0) {
    throw new InspectionError("Git inspection failed", "git_inspection_failed");
  }
  return result.stdout;
}

function git(...args: string[]) {
  return gitWith(undefined, args);
}

// Whether each name resolves to a commit, from one `git cat-file --batch-check`:
// the answers `git cat-file -e <name>^{commit}` gives one process per name.
function commitsPresent(names: string[]) {
  const output = gitWith(names.map((name) => `${name}^{commit}\n`).join(""), [
    "cat-file",
    "--batch-check=%(objecttype)",
  ])
    .toString("binary")
    .split("\n");
  if (output.length !== names.length + 1 || output[names.length] !== "") {
    throw new InspectionError("Git inspection failed", "git_inspection_failed");
  }
  return output.slice(0, -1).map((line) => line === "commit");
}

function documentationPath(path: string) {
  if (
    /^(?:docs|specs)\/(?:[\s\S]*\/)?AGENTS\.md$/.test(path) ||
    ["docs/reference/api.md", "docs/reference/cheatsheets/api.md"].includes(path)
  ) {
    return false;
  }
  return (
    ["README.md", "CONTRIBUTING.md", "SECURITY.md", "docs/docs.json"].includes(path) ||
    /^(?:docs|specs)\/[\s\S]+\.md$/.test(path) ||
    /^specs\/rfcs\/[\s\S]+\.png$/.test(path)
  );
}

// Test-only mode: flat test files under the runner's test roots and the lane
// manifests the suite index names. Helpers, fixtures and the index are not here.
const testPath =
  /^tests\/(?:conformance|integration|browser|docs)\/[A-Za-z0-9._-]+\.test\.(?:mjs|ts)$/;
const manifestPath = /^scripts\/ci\/test-suites\/[a-z0-9-]+\.json$/;
const suiteIndexPath = "scripts/ci/test-suites.json";
const laneName = /^[a-z0-9-]+$/;
// Static Checks lints, format-checks and builds documentation in every mode.
// Test-only changes run the owning lanes. TypeScript tests also need part 2's
// typecheck. Part 1 supplies the matrix lane when only the image fixture would run.
const fallbackLane = "checks-baseline-1";
const typecheckLane = "checks-baseline-2";
const fixtureLane = "runtime-image-fixture";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function property(value: unknown, key: string): unknown {
  return isObject(value) ? value[key] : undefined;
}

function parseJsonBlob(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new InspectionError("suite manifest is not valid JSON", "manifest_unavailable");
  }
}

// The largest blob taken from a batch. The output limit counts standard error as
// well as the content, so a blob near it is read alone, where it meets the limit
// exactly as it did before.
const batchedBlobLimit = outputLimit / 2;

// The contents of `ids` (blob ids) from one `git cat-file --batch`, by id. An id
// whose content is missing from the result (absent, larger than batchedBlobLimit,
// or the batch failed or exceeded the output limit) is left out; its reader then
// runs `git cat-file blob` alone, so it fails exactly as that command does.
function batchContents(ids: string[]): Map<string, Buffer> {
  const contents = new Map<string, Buffer>();
  let output: Buffer;
  try {
    output = gitWith(ids.map((id) => `${id}\n`).join(""), ["cat-file", "--batch"]);
  } catch {
    return contents;
  }
  // Each object is "<oid> blob <size>\n<content>\n", or "<oid> missing\n".
  let offset = 0;
  for (const id of ids) {
    const end = output.indexOf(0x0a, offset);
    if (end < 0) {
      return new Map();
    }
    const header = output.subarray(offset, end).toString("binary");
    if (header === `${id} missing`) {
      offset = end + 1;
      continue;
    }
    const match = /^([0-9a-f]+) blob (\d+)$/.exec(header);
    const stop = match ? end + 1 + Number(match[2]) : -1;
    if (!match || match[1] !== id || stop >= output.length || output[stop] !== 0x0a) {
      return new Map();
    }
    if (stop - end - 1 <= batchedBlobLimit) {
      contents.set(id, output.subarray(end + 1, stop));
    }
    offset = stop + 1;
  }
  return offset === output.length ? contents : new Map();
}

// Reads JSON files at `commit` with one `git ls-tree` and one `git cat-file --batch`
// instead of two processes per file. Returns a reader per path that returns its
// parsed JSON or throws what reading that file alone with ls-tree and cat-file
// would: a path that is not exactly one regular non-executable file entry, or not
// valid UTF-8 JSON, is unavailable; a failed Git command is an inspection failure.
// A reader throws only when called, so callers see errors in the order they read.
function readJsonBlobs(commit: string, paths: string[]): Map<string, () => unknown> {
  if (paths.length === 0) {
    return new Map();
  }
  const fail = (error: unknown) => () => {
    throw error;
  };
  let listing: string;
  try {
    listing = git("ls-tree", "-z", commit, "--", ...paths).toString("binary");
  } catch (error) {
    return new Map(paths.map((path) => [path, fail(error)]));
  }
  // A directory lists its children, so only an entry named exactly by a path counts.
  const entries = new Map<string, string | null>();
  for (const entry of listing.split("\0").slice(0, -1)) {
    const name = entry.slice(entry.indexOf("\t") + 1);
    entries.set(name, entries.has(name) ? null : entry);
  }
  const blobs = new Map<string, string>();
  for (const path of paths) {
    const match = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(entries.get(path) ?? "");
    if (match?.[1] !== undefined) {
      blobs.set(path, match[1]);
    }
  }
  const contents: Map<string, Buffer> =
    blobs.size > 0 ? batchContents([...new Set(blobs.values())]) : new Map();
  const unavailable = fail(
    new InspectionError("suite manifest is unavailable", "manifest_unavailable"),
  );
  return new Map(
    paths.map((path) => {
      const id = blobs.get(path);
      if (id === undefined) {
        return [path, unavailable];
      }
      const bytes = contents.get(id);
      return [path, () => parseJsonBlob(bytes ?? git("cat-file", "blob", id))];
    }),
  );
}

function readJsonFrom(readers: Map<string, () => unknown>, path: string): unknown {
  const read = readers.get(path);
  if (!read) {
    throw new InspectionError("suite manifest is unavailable", "manifest_unavailable");
  }
  return read();
}

function readJsonBlob(commit: string, path: string): unknown {
  return readJsonFrom(readJsonBlobs(commit, [path]), path);
}

function suiteIndex(commit: string) {
  const index = readJsonBlob(commit, suiteIndexPath);
  if (!isObject(index) || index.version !== 1 || !isObject(index.lanes)) {
    throw new InspectionError("suite index has an unexpected shape", "manifest_unavailable");
  }
  const lanes = new Map<string, string>();
  for (const [name, target] of Object.entries(index.lanes)) {
    const match =
      typeof target === "string" && /^\.\/test-suites\/([a-z0-9-]+\.json)$/.exec(target);
    if (!laneName.test(name) || !match) {
      throw new InspectionError("suite index has an unexpected shape", "manifest_unavailable");
    }
    lanes.set(name, `scripts/ci/test-suites/${match[1]}`);
  }
  // CI runs this policy alone from the trusted base. Read only its tag data
  // and fall back to full CI if a partial or malformed index could hide a lane.
  const tags = index.runTags;
  if (index.groups !== undefined || !isObject(tags) || Object.keys(tags).length !== lanes.size) {
    throw new InspectionError("suite index has an unexpected shape", "manifest_unavailable");
  }
  // A narrow run skips the workflow's full matrix check. Keep the OpenShell
  // caller and its private models together even for an unrelated test edit.
  if (
    lanes.has("openshell-private-model") &&
    (!isDeepStrictEqual(tags.openshell, ["full-integ"]) ||
      !isDeepStrictEqual(tags["openshell-private-model"], ["full-integ"]))
  ) {
    throw new InspectionError("invalid OpenShell lane tags", "manifest_unavailable");
  }
  const ci = new Set<string>();
  for (const [lane, values] of Object.entries(tags)) {
    if (!lanes.has(lane) || !Array.isArray(values)) {
      throw new InspectionError("invalid lane tags", "manifest_unavailable");
    }
    if (values.length === 0 || (values.length === 1 && values[0] === "full-integ")) {
      continue;
    }
    if (
      values.length !== 2 ||
      values[0] !== "require-on-every-merge" ||
      values[1] !== "full-integ"
    ) {
      throw new InspectionError("invalid lane tags", "manifest_unavailable");
    }
    ci.add(lane);
  }
  if (!ci.has(fallbackLane)) {
    throw new InspectionError("missing CI fallback lane", "manifest_unavailable");
  }
  return { lanes, ci };
}

function isLaneFile(file: unknown): file is LaneFile {
  return isObject(file) && typeof file.path === "string";
}

function isLaneManifest(manifest: unknown): manifest is LaneManifest {
  if (!isObject(manifest) || !Array.isArray(manifest.files)) {
    return false;
  }
  const files: unknown[] = manifest.files;
  return files.every(isLaneFile);
}

function laneManifest(manifest: unknown): LaneManifest {
  if (!isLaneManifest(manifest)) {
    throw new InspectionError("lane manifest has an unexpected shape", "manifest_unavailable");
  }
  return manifest;
}

function laneFiles(manifest: unknown): LaneFile[] {
  return laneManifest(manifest).files;
}

function withoutFiles(manifest: unknown, paths: Set<string>) {
  const validated = laneManifest(manifest);
  return JSON.stringify({
    ...validated,
    files: validated.files.filter((file) => !paths.has(file.path)),
  });
}

function selectTestLanes(mergeBase: string, tested: string, tests: string[], manifests: string[]) {
  // The index is outside the allowlist, so it is identical in both trees.
  const index = suiteIndex(mergeBase);
  const lanePaths = new Set(index.lanes.values());
  const changedTests = new Set(tests);
  const changedManifests = new Set(manifests);
  // Every lane manifest at the base and the changed ones at the tested commit.
  const baseManifests = readJsonBlobs(mergeBase, [...lanePaths]);
  const testedManifests = readJsonBlobs(
    tested,
    [...changedManifests].filter((path) => lanePaths.has(path)),
  );
  const manifestAt = (commit: string, path: string) =>
    readJsonFrom(commit === mergeBase ? baseManifests : testedManifests, path);
  for (const path of changedManifests) {
    if (!lanePaths.has(path)) {
      throw new InspectionError("a changed manifest is not an indexed lane", "manifest_change");
    }
    // A manifest may only add, remove or edit entries for the changed tests.
    if (
      withoutFiles(manifestAt(mergeBase, path), changedTests) !==
      withoutFiles(manifestAt(tested, path), changedTests)
    ) {
      throw new InspectionError(
        "a suite manifest changed beyond the changed test files",
        "manifest_change",
      );
    }
  }
  const owners = new Map(tests.map((path) => [path, new Set<string>()]));
  for (const [name, path] of index.lanes) {
    const commits = changedManifests.has(path) ? [mergeBase, tested] : [mergeBase];
    for (const commit of commits) {
      for (const file of laneFiles(manifestAt(commit, path))) {
        owners.get(file.path)?.add(name);
      }
    }
  }
  // Git grep does not read symbolic link targets, so a link could name a test unseen.
  const tree = git("ls-tree", "-r", "-z", "--full-tree", tested).toString("binary");
  if (tree.split("\0").some((entry) => entry.startsWith("120000 "))) {
    throw new InspectionError("the tested tree contains a symbolic link", "referenced_test");
  }
  const selected = new Set<string>();
  for (const [path, lanes] of owners) {
    if (lanes.size === 0 || [...lanes].some((name) => !index.ci.has(name))) {
      throw new InspectionError("a changed test is not mapped only to CI lanes", "unmapped_test");
    }
    for (const name of lanes) {
      selected.add(name);
    }
    if (path.endsWith(".ts")) {
      if (!index.ci.has(typecheckLane)) {
        throw new InspectionError("typecheck lane is unavailable", "manifest_unavailable");
      }
      selected.add(typecheckLane);
    }
    // Other files may read, copy or run a test file; then its lanes are not enough.
    const name = path.slice(path.lastIndexOf("/") + 1);
    const grep = spawnSync(
      "git",
      [
        "grep",
        "--no-color",
        "--full-name",
        "-l",
        "-z",
        "-F",
        "-e",
        name,
        tested,
        "--",
        ":/",
        ":(top,exclude)scripts/ci/test-suites",
        ":(top,exclude)*.md",
        // Lint suppressions name test files; Static Checks lints in every mode.
        ":(top,exclude)eslint-suppressions.json",
      ],
      { encoding: null, maxBuffer: outputLimit },
    );
    if (grep.error || (grep.status !== 0 && grep.status !== 1)) {
      throw new InspectionError("Git inspection failed", "git_inspection_failed");
    }
    const prefix = `${tested}:`;
    for (const hit of grep.stdout.toString("binary").split("\0")) {
      if (hit && hit !== `${prefix}${path}`) {
        throw new InspectionError("another file refers to a changed test", "referenced_test");
      }
    }
  }
  if ([...selected].every((name) => name === fixtureLane)) {
    selected.add(fallbackLane);
  }
  return [...selected].sort();
}

export function classify(mainTestAdvisory = false): Classification {
  const push = process.env.GITHUB_EVENT_NAME === "push";
  const canonicalPush =
    push &&
    process.env.GITHUB_REPOSITORY === "openclaw/openclaw-enterprise" &&
    process.env.GITHUB_REF === "refs/heads/main";
  if (process.env.GITHUB_EVENT_NAME !== "pull_request" && !canonicalPush) {
    return {
      mode: "full",
      reason: "event is not an eligible comparison",
      category: "non_pr_event",
    };
  }
  try {
    let eventText: string;
    try {
      const eventPath = process.env.GITHUB_EVENT_PATH;
      if (eventPath === undefined) {
        throw new InspectionError("event unavailable", "event_unavailable");
      }
      eventText = readFileSync(eventPath, "utf8");
    } catch {
      throw new InspectionError("event unavailable", "event_unavailable");
    }
    let event: unknown;
    try {
      event = JSON.parse(eventText);
    } catch {
      throw new InspectionError("invalid event", "invalid_event");
    }
    if (
      push &&
      (property(event, "ref") !== "refs/heads/main" ||
        property(property(event, "repository"), "full_name") !== "openclaw/openclaw-enterprise" ||
        property(event, "forced") !== false ||
        property(event, "deleted") !== false ||
        property(event, "created") !== false)
    ) {
      throw new InspectionError("push is not an ordinary canonical main update", "invalid_event");
    }
    const pullRequest = property(event, "pull_request");
    const base = push ? property(event, "before") : property(property(pullRequest, "base"), "sha");
    const head = push ? property(event, "after") : property(property(pullRequest, "head"), "sha");
    const tested = process.env.GITHUB_SHA;
    if (
      typeof base !== "string" ||
      !oid.test(base) ||
      typeof head !== "string" ||
      !oid.test(head) ||
      typeof tested !== "string" ||
      !oid.test(tested)
    ) {
      throw new InspectionError("missing or invalid commit identifiers", "invalid_identity");
    }
    // The checkout's commit and its parents, from one process. If that fails, HEAD's
    // commit alone tells a mismatched checkout from a failed inspection, as it did
    // when the commit and its parents each had their own process.
    let shown: Buffer;
    try {
      shown = git("show", "-s", "--format=%H %P", "HEAD^{commit}", "--");
    } catch (error) {
      const actual = git("rev-parse", "--verify", "HEAD^{commit}").toString("ascii").trim();
      if (actual !== tested) {
        throw new InspectionError("checkout does not match tested commit", "checkout_mismatch");
      }
      throw error;
    }
    const [actual, ...parents] = shown.toString("ascii").trim().split(" ");
    if (actual !== tested) {
      throw new InspectionError("checkout does not match tested commit", "checkout_mismatch");
    }
    let mergeBase: string;
    if (push) {
      if (head !== tested || /^0+$/.test(base) || /^0+$/.test(head)) {
        throw new InspectionError("push endpoints do not match checkout", "checkout_mismatch");
      }
      if (!commitsPresent([base, head]).every(Boolean)) {
        throw new InspectionError(
          "push comparison history is unavailable",
          "git_inspection_failed",
        );
      }
      if (gitStatus("merge-base", "--is-ancestor", base, head) !== 0) {
        throw new InspectionError("push is not a forward comparison", "checkout_mismatch");
      }
      mergeBase = base;
    } else {
      const firstParent = parents[0];
      if (
        parents.length !== 2 ||
        firstParent === undefined ||
        !oid.test(firstParent) ||
        parents[1] !== head
      ) {
        throw new InspectionError(
          "event commits do not match the tested merge parents",
          "checkout_mismatch",
        );
      }
      // GitHub merges onto the base branch tip at merge time, which is newer than
      // the event's base.sha when the base moved after the push. The tested
      // merge's first parent is the base of the tested tree. A depth-two
      // checkout lacks an older base.sha; when it is present it must be behind.
      mergeBase = firstParent;
      let present: boolean[];
      try {
        present = commitsPresent(base === mergeBase ? [mergeBase, head] : [mergeBase, head, base]);
      } catch (error) {
        if (base === mergeBase) {
          throw error;
        }
        // A failed check of the event base alone reads as absent, as it did when
        // each name had its own process.
        present = [...commitsPresent([mergeBase, head]), false];
      }
      const [mergeBasePresent, headPresent, basePresent] = present;
      if (!mergeBasePresent || !headPresent) {
        throw new InspectionError("Git inspection failed", "git_inspection_failed");
      }
      if (basePresent) {
        const status = gitStatus("merge-base", "--is-ancestor", base, mergeBase);
        if (status === 1) {
          throw new InspectionError(
            "event base is not an ancestor of the tested merge base",
            "checkout_mismatch",
          );
        }
        if (status !== 0) {
          throw new InspectionError("Git inspection failed", "git_inspection_failed");
        }
      }
    }
    const diff = git(
      "diff",
      "--raw",
      "--no-abbrev",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--ignore-submodules=none",
      mergeBase,
      tested,
      "--",
    );
    if (diff.length === 0) {
      throw new InspectionError("diff is empty", "empty_diff");
    }
    if (diff[diff.length - 1] !== 0) {
      throw new InspectionError("diff is incomplete", "malformed_diff");
    }
    const fields = diff.subarray(0, -1).toString("binary").split("\0");
    if (fields.length % 2 !== 0) {
      throw new InspectionError("diff has an unexpected shape", "malformed_diff");
    }
    const tests = [];
    const testBlobs = new Set<string>();
    const manifests = [];
    let documents = 0;
    for (let i = 0; i < fields.length; i += 2) {
      const rawHeader = fields[i];
      const rawPath = fields[i + 1];
      const header =
        rawHeader === undefined
          ? null
          : /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])$/.exec(rawHeader);
      if (!header || rawPath === undefined) {
        throw new InspectionError("diff has an unexpected shape", "malformed_diff");
      }
      let path: string;
      try {
        path = decoder.decode(Buffer.from(rawPath, "binary"));
      } catch {
        throw new InspectionError("filename is not UTF-8", "filename_not_utf8");
      }
      const [, oldMode, newMode, oldId, newId, status] = header;
      if (status === "T") {
        throw new InspectionError("diff contains a type change", "unsupported_change");
      }
      const kind = documentationPath(path)
        ? "docs"
        : testPath.test(path)
          ? "test"
          : manifestPath.test(path)
            ? "manifest"
            : null;
      // The separate reporting command may inspect one modified test on a push.
      // Selection and verification retain the documentation-only push policy.
      const advisoryTest =
        mainTestAdvisory &&
        canonicalPush &&
        fields.length === 2 &&
        kind === "test" &&
        status === "M";
      if (!kind || (push && kind !== "docs" && !advisoryTest)) {
        throw new InspectionError(
          "diff contains a path or change outside the documentation allowlist",
          "ineligible_change",
        );
      }
      if (
        (status === "A" && (oldMode !== "000000" || newMode !== "100644")) ||
        (status === "D" && (oldMode !== "100644" || newMode !== "000000")) ||
        (status === "M" && (oldMode !== "100644" || newMode !== "100644"))
      ) {
        throw new InspectionError(
          "diff contains a non-regular or executable file",
          "ineligible_change",
        );
      }
      if (kind === "docs") {
        documents += 1;
      } else if (kind === "test") {
        for (const [mode, id] of [
          [oldMode, oldId],
          [newMode, newId],
        ]) {
          if (!id || !oid.test(id) || (mode === "000000") !== /^0+$/.test(id)) {
            throw new InspectionError("diff has an invalid test blob", "malformed_diff");
          }
          if (mode === "100644") {
            testBlobs.add(id);
          }
        }
        tests.push(path);
      } else {
        if (status !== "M") {
          throw new InspectionError("a suite manifest was added or removed", "manifest_change");
        }
        manifests.push(path);
      }
    }
    if (tests.length === 0) {
      if (manifests.length) {
        throw new InspectionError("suite manifests changed without test files", "manifest_change");
      }
      return {
        mode: "docs",
        reason: `verified ${documents} documentation changes`,
        category: "docs_only",
      };
    }
    // A consumer may compute its import path. Check both versions, including removed exports.
    const sources = batchContents([...testBlobs]);
    for (const id of testBlobs) {
      const source = sources.get(id);
      if (!source || source.includes(0)) {
        throw new InspectionError("changed test source is unavailable", "git_inspection_failed");
      }
      // An export declaration cannot start with export followed by an opening parenthesis.
      if (/\bexport\b(?!\s*\()/.test(decoder.decode(source))) {
        throw new InspectionError(
          "a changed test may expose exports to other lanes",
          "referenced_test",
        );
      }
    }
    const lanes = selectTestLanes(mergeBase, tested, tests, manifests);
    return {
      mode: "tests",
      reason: `verified ${tests.length} test file changes for ${lanes.length} lanes`,
      category: "tests_only",
      lanes,
    };
  } catch (error) {
    return {
      mode: "full",
      reason: error instanceof InspectionError ? error.message : "inspection failed",
      category: error instanceof InspectionError ? error.category : "unavailable",
    };
  }
}

// Throws unless `args` is a command line the CLI accepts.
export function checkArguments(args: string[]): asserts args is [string, string, ...string[]] {
  const [option, value] = args;
  const verifyLanes = option === "--verify-mode" && value === "tests";
  if (
    args.length !== (verifyLanes ? 4 : 2) ||
    !value ||
    !option ||
    !["--github-output", "--verify-mode"].includes(option) ||
    (option === "--verify-mode" && !["docs", "full", "tests"].includes(value)) ||
    (verifyLanes && (args[2] !== "--lanes" || !args[3]))
  ) {
    throw new Error(
      "usage: impact.ts --github-output PATH | --verify-mode docs|full | --verify-mode tests --lanes JSON",
    );
  }
}

// The CLI's answer to an accepted command line for a classification: its log
// line, and the GitHub output to append or whether the requested mode verified.
// Exported with classify() so tests can check many command lines against one
// classification; main() is the only production caller.
export function respond(args: string[], result: Classification) {
  const [option, value] = args;
  const lanes = result.mode === "tests" ? JSON.stringify(result.lanes) : null;
  const line = `CI impact: ${result.mode} (${result.reason})${lanes ? ` ${lanes}` : ""}`;
  if (option === "--verify-mode") {
    return {
      line,
      verified: result.mode === value && (value !== "tests" || lanes === args[3]),
    };
  }
  return {
    line,
    output: `mode=${result.mode}\nreason=${result.category ?? "unavailable"}\n${lanes ? `lanes=${lanes}\n` : ""}`,
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--main-test-advisory") {
    const result = process.env.GITHUB_EVENT_NAME === "push" ? classify(true) : undefined;
    const lanes = new Set(result?.mode === "tests" ? result.lanes : []);
    if (
      ["postgres", "postgres-application", "postgres-auth", "postgres-platform"].some((lane) =>
        lanes.has(lane),
      )
    ) {
      lanes.add("postgres-application");
    }
    console.log(JSON.stringify([...lanes].sort()));
    return;
  }
  checkArguments(args);
  const { line, verified, output } = respond(args, classify());
  console.log(line);
  if (output === undefined) {
    if (!verified) {
      throw new Error("requested mode does not match current evidence");
    }
    return;
  }
  const fd = openSync(args[1], constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) {
      throw new Error("output is not a regular file");
    }
    const bytes = Buffer.from(output);
    if (writeSync(fd, bytes) !== bytes.length) {
      throw new Error("output write was incomplete");
    }
  } finally {
    closeSync(fd);
  }
}

// CI runs this file as a script; tests also import it. Node before 24.2 has no
// import.meta.main: there the CLI runs when the script node started is this file,
// or when that cannot be told (as it always ran before).
function startedAsScript() {
  try {
    const entry = process.argv[1];
    return (
      entry === undefined || realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return true;
  }
}
if (import.meta.main ?? startedAsScript()) {
  try {
    main();
  } catch {
    console.error("CI impact: unable to select or verify mode");
    process.exitCode = 1;
  }
}
