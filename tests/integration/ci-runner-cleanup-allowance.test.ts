import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { describe } from "node:test";
import {
  createRunnerFixture,
  heldClock,
  laneArgs,
  runnerArtifactPaths,
  runRunnerAsync,
  writeRunnerLaneFiles,
  writeRunnerManifest,
} from "../helpers/ci-runner-fixture.ts";
import { createCleanupProcessTree } from "./ci-runner-cleanup-process-tree.ts";

interface RunnerIssue {
  code: string;
  file?: string;
  message: string;
  step?: string;
  timeoutMs?: number;
}

interface RunnerSummary {
  issues: RunnerIssue[];
  files: {
    path: string;
    status: string;
    counts: { passed: number; total: number };
    issues: RunnerIssue[];
    nodeExitCode: number | null;
    startOffsetMs: number;
    wallDurationMs: number;
    cleanup: { status: string } | null;
  }[];
}

// Cleanup runs inside the runner. An interval keeps the fixture alive unless the runner
// stops waiting when the cleanup allowance expires.
const hangForever = "new Promise(() => setInterval(() => {}, 1_000))";

const passingLaneFixture = 'import test from "node:test";\ntest("runs", () => {});\n';

async function writeQueuedCleanupLane(root: string, hang: boolean) {
  const files: string[] = [];

  // The first test waits for its peer. Its cleanup then lets the peer finish.
  for (const [name, gate] of [
    ["first", "second"],
    ["second", "first-cleanup"],
    ["queued", "second-cleanup"],
  ] as const) {
    const path = `tests/integration/${name}.test.mjs`;
    files.push(path);
    await writeFile(
      join(root, path),
      `
import { existsSync, writeFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

writeFileSync("state/${name}", "");
test("runs", async () => {
  while (!existsSync("state/${gate}")) { await delay(10); }
});
`,
    );
  }
  await writeRunnerManifest(root, {
    lanes: {
      queue: { fileConcurrency: 2, parallelFiles: files, files: files.map((path) => ({ path })) },
    },
  });

  // Wait for both real children to close, not a guessed shutdown delay. The second
  // cleanup then gets the queue before the first slot can prepare the next file.
  await writeFile(
    join(root, "scripts/ci/prepare.ts"),
    `
import { subscribe } from "node:diagnostics_channel";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { basename } from "node:path";

const closed = [];
subscribe("child_process", ({ process }) => closed.push(once(process, "close")));
const mark = (name) => writeFileSync(new URL("../../state/" + name, import.meta.url), "");

export function prepareFile({ file }) {
  const name = basename(file.path, ".test.mjs");
  if (name === "queued") {
    mark("queued-prepare");
    return;
  }
  return {
    cleanup() {
      mark(name + "-cleanup");
      return name === "first" ? Promise.all(closed) : ${hang ? hangForever : "undefined"};
    },
  };
}
`,
  );
  return files;
}

describe("runner cleanup allowances", { concurrency: true }, () => {
  test("run gives up on a hung cleanup after its allowance, ends its commands and starts no later file", async (t) => {
    const root = await createRunnerFixture(t);
    const { statePath, resultsPath } = runnerArtifactPaths(root, "hung-cleanup");
    const cleaned = join(root, "state/later-cleaned");
    // The command forks a second descendant after the runner lists /proc but before it kills.
    const processTree = await createCleanupProcessTree(t, root);
    await writeFile(
      join(root, "scripts/ci/prepare.ts"),
      [
        'import { spawn } from "node:child_process";',
        'import { readFile, writeFile } from "node:fs/promises";',
        'import { setTimeout as delay } from "node:timers/promises";',
        "export async function prepareFile({ file }) {",
        "  if (file.path.endsWith('hung.test.mjs')) {",
        "    return {",
        "      cleanup: async () => {",
        `        spawn(process.execPath, [${JSON.stringify(processTree.commandPath)}], { stdio: "ignore" });`,
        // Hang only once both pids are on record.
        `        while (!(await readFile(${JSON.stringify(processTree.pidsPath)}, "utf8").catch(() => ""))) {`,
        "          await delay(20);",
        "        }",
        `        return ${hangForever};`,
        "      },",
        "    };",
        "  }",
        '  return { cleanup: () => writeFile(process.env.CI_RUNNER_CLEANUP_MARKER, "") };',
        "}",
        "",
      ].join("\n"),
    );
    await writeRunnerLaneFiles(root, "cleanup", ["hung", "later"], passingLaneFixture);

    // The runner's clock stands still from the start until the command and its descendant are on
    // record, so the cleanup's allowance ends two seconds after that however long the host takes
    // to get there.
    const started = Date.now();
    const result = await runRunnerAsync(
      laneArgs(root, "cleanup", statePath, resultsPath),
      { CI_RUNNER_CLEANUP_TIMEOUT_MS: "2000", CI_RUNNER_CLEANUP_MARKER: cleaned },
      {
        timeout: 60_000,
        execArgv: [...heldClock(started, [processTree.pidsPath]), ...processTree.execArgv],
      },
    );

    assert.equal(result.error, undefined, `the runner gave up on the cleanup: ${result.stderr}`);
    assert.equal(result.status, 1, result.stderr);
    const summary: RunnerSummary = JSON.parse(await readFile(resultsPath, "utf8"));
    const [hung, later] = summary.files;
    assert.ok(hung && later);
    // Its tests passed; only the cleanup failed it.
    assert.equal(hung.counts.passed, 1);
    assert.equal(hung.status, "failed");
    assert.deepEqual(hung.cleanup, { status: "timeout", timeoutMs: 2000 });
    assert.deepEqual(
      hung.issues.map(({ code, step, message }) => ({ code, step, message })),
      [
        {
          code: "cleanup-timeout",
          step: "cleanup",
          message: "cleanup did not finish within 2000 ms: tests/integration/hung.test.mjs",
        },
      ],
    );
    // The abandoned cleanup may still hold the CI state lock, so the next file never starts.
    assert.deepEqual(
      later.issues.map(({ code, file }) => ({ code, file })),
      [{ code: "setup-abandoned", file: "tests/integration/later.test.mjs" }],
    );
    assert.equal(later.counts.total, 0);
    await assert.rejects(readFile(cleaned), { code: "ENOENT" });
    // The runner ended the abandoned cleanup's command and its descendants before it exited, so
    // none is left running as an orphan (finding 1225), not even the one the command started
    // after the runner had listed its processes (finding 2182).
    await processTree.assertExited();
  });

  // The short lane has only 600 ms left at timeout, below the one-second start margin.
  for (const [cleanup, laneMs, expected] of [
    ["timely", 30_000, "passed"],
    ["hung", 30_000, "setup-abandoned"],
    ["hung", 2_000, "lane-deadline"],
  ] as const) {
    test(`run reports ${expected} for a file queued behind a ${cleanup} cleanup`, async (t) => {
      const root = await createRunnerFixture(t);
      const { statePath, resultsPath } = runnerArtifactPaths(root, "queue");
      const hang = cleanup === "hung";
      const files = await writeQueuedCleanupLane(root, hang);

      // Start both budgets at the second cleanup, regardless of child startup time.
      const started = Date.now();
      const result = await runRunnerAsync(
        laneArgs(root, "queue", statePath, resultsPath),
        {
          CI_RUNNER_FILE_CONCURRENCY: "2",
          CI_RUNNER_CLEANUP_TIMEOUT_MS: "1400",
          CI_RUNNER_DEADLINE_MS: String(started + laneMs),
        },
        { timeout: 60_000, execArgv: heldClock(started, [join(root, "state/second-cleanup")]) },
      );
      assert.equal(result.error, undefined, result.stderr);
      assert.equal(result.status, hang ? 1 : 0, result.stderr);
      const summary: RunnerSummary = JSON.parse(await readFile(resultsPath, "utf8"));
      const [first, second, queued] = summary.files;
      assert.ok(first && second && queued);
      assert.deepEqual(
        summary.files.map((file) => file.path),
        files,
      );
      assert.equal(first.status, "passed");
      assert.equal(second.counts.passed, 1);
      const markers = (await readdir(join(root, "state"))).filter((name) =>
        name.startsWith("queued"),
      );
      assert.deepEqual(markers.sort(), hang ? [] : ["queued", "queued-prepare"]);
      if (!hang) {
        assert.equal(queued.status, "passed");
        assert.equal(queued.counts.passed, 1);
        return;
      }

      // The queued file took the free slot while the second file still owned cleanup.
      assert.ok(queued.startOffsetMs < second.startOffsetMs + second.wallDurationMs);
      assert.deepEqual(second.cleanup, { status: "timeout", timeoutMs: 1400 });
      assert.deepEqual(
        summary.issues.map(({ code, file }) => [code, file]),
        [
          ["cleanup-timeout", second.path],
          [expected, queued.path],
        ],
      );
      assert.equal(queued.status, "failed");
      assert.equal(queued.nodeExitCode, null);
      assert.equal(queued.counts.total, 0);
      assert.equal(queued.cleanup, null);
    });
  }

  test("run ends the cleanups of files the deadline stopped together one allowance past it", async (t) => {
    const root = await createRunnerFixture(t);
    const { statePath, resultsPath } = runnerArtifactPaths(root, "hung-cleanups");
    const files = ["one", "two", "three", "four"].map(
      (name) => `tests/integration/${name}.test.mjs`,
    );
    await writeFile(
      join(root, "scripts/ci/prepare.ts"),
      `export async function prepareFile() {\n  return { cleanup: () => ${hangForever} };\n}\n`,
    );
    const hung = files.map((file) => join(root, `state/${file.split("/").at(-1)}-hung`));
    for (const [index, file] of files.entries()) {
      await writeFile(
        join(root, file),
        [
          'import { writeFileSync } from "node:fs";',
          'import test from "node:test";',
          'test("hangs", () => {',
          `  writeFileSync(${JSON.stringify(hung[index])}, "");`,
          `  return ${hangForever};`,
          "});",
          "",
        ].join("\n"),
      );
    }
    await writeRunnerManifest(root, {
      lanes: {
        together: {
          fileConcurrency: 4,
          parallelFiles: files,
          files: files.map((path) => ({ path })),
        },
      },
    });

    // The runner's clock stops a second in until all four files hang, so the deadline stops
    // them together however long the host takes to start them.
    const allowanceMs = 5_000;
    const started = Date.now();
    const result = await runRunnerAsync(
      laneArgs(root, "together", statePath, resultsPath),
      {
        CI_RUNNER_DEADLINE_MS: String(started + 3_000),
        CI_RUNNER_CLEANUP_TIMEOUT_MS: String(allowanceMs),
        CI_RUNNER_FILE_CONCURRENCY: "4",
      },
      { timeout: 60_000, execArgv: heldClock(started + 1_000, hung) },
    );

    assert.equal(result.error, undefined, `the runner gave up on the cleanups: ${result.stderr}`);
    assert.equal(result.status, 1, result.stderr);
    const summary: RunnerSummary = JSON.parse(await readFile(resultsPath, "utf8"));
    assert.deepEqual(
      summary.files.map((file) => [file.path, file.cleanup?.status]),
      files.map((file) => [file, "timeout"]),
    );
    // Cleanups run one at a time. One allowance each would end 20 s past the deadline; the window
    // they share closes one allowance past it. The first to start gets what is left of the window
    // and is still running when it closes, so the queued ones never start. (On a busy host the
    // window can close before the first one starts too.)
    const timeouts = summary.issues.filter((entry) => entry.code === "cleanup-timeout");
    assert.equal(timeouts.length, files.length);
    const ran = timeouts.filter(
      (entry) => !/window after the lane deadline closed/.test(entry.message),
    );
    assert(ran.length <= 1, JSON.stringify(timeouts));
    // It starts after its file stops, past the deadline, so it gets less than a full allowance.
    for (const entry of ran) {
      assert(
        typeof entry.timeoutMs === "number" && entry.timeoutMs < allowanceMs,
        JSON.stringify(entry),
      );
    }
  });
});
