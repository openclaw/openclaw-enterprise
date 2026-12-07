import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { decideAdmission } from "../../scripts/ci/full-integration-admission.ts";
import { readScheduleHistory } from "../../scripts/ci/full-integration-schedule-history.ts";
import {
  validateFullIntegrationPreflight,
  type GithubReader,
} from "../../scripts/ci/full-integration-preflight.ts";

import { approvalApi, mainRun } from "./full-integration-approval-fixture.ts";

test("scheduled preflight admits the exact main SHA and fails closed on uncertain history", async (t) => {
  const sha = "a".repeat(40);
  const env = {
    ...mainRun,
    GITHUB_EVENT_NAME: "schedule",
    GITHUB_SHA: sha,
    INPUT_LANE: "docker-model",
  };
  const main = (head = sha) => ({ ref: "refs/heads/main", object: { type: "commit", sha: head } });
  const sentinel = "synthetic-history-response";
  const fixtures = (
    mainReads: string[],
    artifactResponse?: () => { artifacts: string; total_count: number },
  ) => {
    const calls: string[] = [];
    const authorized = approvalApi();
    const github: GithubReader = async (request) => {
      calls.push(request.path);
      if (request.path === "/git/ref/heads/main") {
        return main(mainReads.shift());
      }
      if (request.path.startsWith("/actions/artifacts?")) {
        return artifactResponse ? artifactResponse() : { artifacts: [], total_count: 0 };
      }
      if (request.path.startsWith("/actions/workflows/351990468/runs?")) {
        return { workflow_runs: [], total_count: 0 };
      }
      return authorized(request);
    };
    return { calls, github };
  };
  const clean = fixtures([sha, sha, sha]);
  assert.deepEqual(await validateFullIntegrationPreflight({ env, github: clean.github }), {
    selectedLane: "all",
    runAll: true,
  });
  assert.deepEqual(
    clean.calls.filter((path) => path.startsWith("/environments")),
    ["/environments/integration-main", "/environments/integration-main/deployment-branch-policies"],
  );

  const completedJobs = "/jobs?per_page=15&page=1";
  const liveJobs = "/jobs?per_page=100";
  type PreviousRunFixture = {
    startedAgo: number;
    finishedAgo: number;
    active?: boolean;
    suiteRunning?: boolean;
    finishedLane?: { startedAgo: number; step: Record<string, unknown> };
    headSha?: string;
    covered?: boolean;
    split?: boolean;
    id?: number;
    event?: string;
  };
  const previousRun = ({
    startedAgo,
    finishedAgo,
    active = false,
    suiteRunning = false,
    finishedLane,
    headSha = sha,
    covered = false,
    split = false,
    id = 99,
    event = "schedule",
  }: PreviousRunFixture) => {
    const now = Date.now();
    const earlier = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
    const repository = { id: 1350208775 };
    const run = {
      id,
      run_attempt: 1,
      workflow_id: 351990468,
      head_sha: headSha,
      repository,
      head_repository: repository,
      head_branch: "main",
      event,
      status: active ? "in_progress" : "completed",
      conclusion: active ? null : "failure",
      updated_at: earlier(finishedAgo),
    };
    let nextJobId = 1;
    const job = (name: string, step: string | null, finished: number) => ({
      id: nextJobId++,
      name,
      run_id: run.id,
      run_attempt: 1,
      head_sha: headSha,
      status: "completed",
      conclusion: "success",
      started_at: earlier(startedAgo),
      completed_at: earlier(finished),
      steps: step
        ? [
            {
              name: step,
              status: "completed",
              conclusion: "success",
              completed_at: earlier(finished),
            },
          ]
        : [],
    });
    const prefix = split ? "Execute / " : "";
    const suite = job(prefix + "OpenShell (openshell-policy)", null, finishedAgo);
    if (finishedLane) {
      suite.started_at = earlier(finishedLane.startedAgo);
      const step = {
        name: "Run ./.github/actions/run-ci-lane",
        status: "completed",
        conclusion: "success",
        started_at: suite.started_at,
        completed_at: suite.completed_at,
        ...finishedLane.step,
      };
      suite.steps = [step];
    }
    const jobs = [
      ...(split
        ? [
            {
              ...job("Dispatch Preflight", null, startedAgo + 1),
              started_at: earlier(startedAgo + 2),
            },
          ]
        : []),
      job(prefix + "Dispatch Preflight", "Confirm full admission marker", startedAgo),
      suiteRunning
        ? {
            ...suite,
            steps: [
              {
                name: "Run ./.github/actions/run-ci-lane",
                status: "in_progress",
                started_at: earlier(startedAgo - 1),
                completed_at: null,
                conclusion: null,
              },
            ],
            status: "in_progress",
            conclusion: null,
            started_at: earlier(startedAgo - 1),
            completed_at: null,
          }
        : suite,
      ...(!suiteRunning
        ? [job(prefix + "Full Integration Aggregate", "Confirm full coverage marker", finishedAgo)]
        : []),
    ];
    return async ({ path }: Parameters<GithubReader>[0]) => {
      if (path === "/git/ref/heads/main") {
        return main();
      }
      if (path.startsWith("/actions/artifacts?")) {
        const name = new URLSearchParams(path.split("?")[1]).get("name");
        if (name !== "full-integration-admitted-v1" && !covered) {
          return { artifacts: [], total_count: 0 };
        }
        return {
          total_count: 1,
          artifacts: [
            {
              id: 100 + id,
              name,
              expired: false,
              created_at: earlier(startedAgo),
              workflow_run: {
                id: run.id,
                repository_id: repository.id,
                head_repository_id: repository.id,
                head_branch: "main",
                head_sha: headSha,
              },
            },
          ],
        };
      }
      if (path.startsWith("/actions/workflows/351990468/runs?")) {
        return event === "workflow_dispatch" && path.includes("event=workflow_dispatch")
          ? { workflow_runs: [run], total_count: 1 }
          : { workflow_runs: [], total_count: 0 };
      }
      if (path === `/actions/runs/${id}/attempts/1`) {
        return run;
      }
      if (path === `/actions/runs/${id}/attempts/1` + (active ? liveJobs : completedJobs)) {
        return { jobs, total_count: jobs.length };
      }
      assert.fail(`Unexpected metadata read for skipped schedule: ${path}`);
    };
  };
  for (const [history, reason] of [
    [{ startedAgo: 40, finishedAgo: 30 }, "cooldown"],
    [{ startedAgo: 100, finishedAgo: 5 }, "cooldown"],
    [{ startedAgo: 100, finishedAgo: 5, split: true, event: "workflow_dispatch" }, "cooldown"],
    [{ startedAgo: 100, finishedAgo: 0, active: true }, "active-full"],
    [{ startedAgo: 100, finishedAgo: 80, covered: true }, "unchanged-main"],
    [{ startedAgo: 100, finishedAgo: 80, covered: true, split: true }, "unchanged-main"],
  ] as const) {
    assert.deepEqual(
      await validateFullIntegrationPreflight({ env, github: previousRun(history) }),
      {
        selectedLane: "skip",
        runAll: false,
        reason,
      },
    );
  }

  await t.test("a coverage outage cannot change cooldown into a failed tick", async (t) => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    // A long run is eligible exactly 15 minutes after finishing.
    for (const finishedAgo of [14, 15]) {
      const previous = previousRun({ startedAgo: 120, finishedAgo });
      let coverageReads = 0;
      const github: GithubReader = async (request) => {
        if (request.path.startsWith("/actions/artifacts?name=full-integration-exercised-v1-")) {
          coverageReads++;
          throw new Error(sentinel);
        }
        return previous(request);
      };
      const result = validateFullIntegrationPreflight({ env, github });
      if (finishedAgo === 14) {
        assert.deepEqual(await result, { selectedLane: "skip", runAll: false, reason: "cooldown" });
        assert.equal(coverageReads, 0);
      } else {
        await assert.rejects(result, {
          message:
            "Full Integration schedule could not verify admission metadata (coverage-markers: request-failed).",
        });
        assert.equal(coverageReads, 1);
      }
    }
  });

  // A superseded split push can retain a started-at timestamp on its queued
  // reusable preflight even though no execution runner acquired the lock.
  const cancelledPush = {
    id: 97,
    run_attempt: 1,
    workflow_id: 351990468,
    head_sha: sha,
    repository: { id: 1350208775 },
    head_repository: { id: 1350208775 },
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "cancelled",
    updated_at: new Date().toISOString(),
  };
  const cancelledJobs = ["Dispatch Preflight", "Execute / Dispatch Preflight"].map(
    (name, index) => ({
      id: index + 1,
      name,
      run_id: cancelledPush.id,
      run_attempt: 1,
      head_sha: sha,
      status: "completed",
      conclusion: index === 0 ? "success" : "cancelled",
      started_at: cancelledPush.updated_at,
      completed_at: cancelledPush.updated_at,
      steps: [],
    }),
  );
  const withoutExecution = fixtures([sha, sha, sha]);
  assert.deepEqual(
    await validateFullIntegrationPreflight({
      env,
      github: async (request) => {
        const { path } = request;
        if (path.startsWith("/actions/workflows/351990468/runs?") && path.includes("event=push")) {
          return { workflow_runs: [cancelledPush], total_count: 1 };
        }
        if (path === "/actions/runs/97/attempts/1") {
          return cancelledPush;
        }
        if (path === "/actions/runs/97/attempts/1" + completedJobs) {
          return { jobs: cancelledJobs, total_count: cancelledJobs.length };
        }
        return withoutExecution.github(request);
      },
    }),
    { selectedLane: "all", runAll: true },
  );

  const olderAutomatic = previousRun({ id: 98, startedAgo: 160, finishedAgo: 2 });
  const newerManual = previousRun({
    id: 99,
    event: "workflow_dispatch",
    startedAgo: 110,
    finishedAgo: 80,
  });
  const overlapping: GithubReader = async (request) => {
    if (request.path.startsWith("/actions/artifacts?")) {
      const earlier = await olderAutomatic(request);
      const later = await newerManual(request);
      assert.ok("artifacts" in earlier && "artifacts" in later);
      return {
        total_count: earlier.total_count + later.total_count,
        artifacts: [...earlier.artifacts, ...later.artifacts],
      };
    }
    if (request.path.startsWith("/actions/runs/98/")) {
      return olderAutomatic(request);
    }
    if (request.path.startsWith("/environments/")) {
      return approvalApi()(request);
    }
    return newerManual(request);
  };
  assert.deepEqual(await validateFullIntegrationPreflight({ env, github: overlapping }), {
    selectedLane: "skip",
    runAll: false,
    reason: "cooldown",
  });

  const earlier = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  type ManualRun = {
    active?: boolean;
    finishedAgo?: number;
    result?: { conclusion?: string | null };
  };
  const manualHistory = (
    jobs: readonly (ReturnType<typeof job> & { id?: number; steps?: readonly object[] | null })[],
    {
      active = true,
      finishedAgo = 0,
      result = { conclusion: active ? null : "success" },
    }: ManualRun = {},
  ): GithubReader => {
    const repository = { id: 1350208775 };
    const run = {
      id: 97,
      run_attempt: 1,
      workflow_id: 351990468,
      head_sha: sha,
      repository,
      head_repository: repository,
      head_branch: "main",
      event: "workflow_dispatch",
      status: active ? "in_progress" : "completed",
      ...result,
      updated_at: earlier(finishedAgo),
    };
    const { github } = fixtures([sha, sha, sha]);
    return async (request) => {
      const { path } = request;
      if (
        path.startsWith("/actions/workflows/351990468/runs?") &&
        path.includes("event=workflow_dispatch")
      ) {
        return { total_count: 1, workflow_runs: [run] };
      }
      if (path === "/actions/runs/97/attempts/1") {
        return run;
      }
      if (path === "/actions/runs/97/attempts/1" + (active ? liveJobs : completedJobs)) {
        return {
          total_count: jobs.length,
          jobs: jobs.map((job, index) => ({
            id: index + 1,
            run_id: run.id,
            run_attempt: 1,
            head_sha: sha,
            ...job,
          })),
        };
      }
      return github(request);
    };
  };
  const job = (
    name: string,
    start: number | null,
    finish: number | null,
    conclusion: string | null = "success",
  ) => ({
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    started_at: start === null ? null : earlier(start),
    completed_at: finish === null ? null : earlier(finish),
  });
  const reuseName = "Execute / Reuse successful same-SHA CI";
  const imageName = "Execute / Shared Runtime Image / Build ordinary CI runtime";
  const approved = job("Approve manual integration", 125, 124);
  const preflight = job("Execute / Dispatch Preflight", 123, 122);
  const skippedReuse = job(reuseName, 121, 121, "skipped");
  const admitted = { selectedLane: "all", runAll: true };
  const skipped = (reason: string) => ({ selectedLane: "skip", runAll: false, reason });

  for (const lane of ["Gateway Routing", "Production TUI"]) {
    for (const active of [true, false]) {
      await t.test(
        `targeted ${lane} with shared image: ${active ? "live" : "completed"}`,
        async () => {
          // Both targeted lanes can build the image while the full-only job is skipped.
          const jobs = [
            approved,
            {
              ...preflight,
              steps: [
                { name: "Prepare fresh lane fallback", status: "completed", conclusion: "skipped" },
                {
                  name: "Prepare full admission marker",
                  status: "completed",
                  conclusion: "skipped",
                },
              ],
            },
            skippedReuse,
            job(imageName, 40, 35),
            job("Execute / " + lane, 34, active ? null : 10, active ? null : "success"),
          ];
          assert.deepEqual(
            await validateFullIntegrationPreflight({
              env,
              github: manualHistory(jobs, { active, finishedAgo: active ? 0 : 9 }),
            }),
            admitted,
          );
        },
      );
    }
  }

  await t.test("completed skipped reuse still requires a run conclusion", async () => {
    const github = manualHistory([preflight, skippedReuse, job(imageName, 8, 4)], {
      active: false,
      finishedAgo: 3,
      result: {},
    });
    await assert.rejects(
      validateFullIntegrationPreflight({ env, github }),
      /could not verify admission metadata/,
    );
  });

  for (const [startedAgo, finishedAgo, expected] of [
    [40, 20, skipped("cooldown")],
    [100, 5, skipped("cooldown")],
    [100, 20, admitted],
  ] as const) {
    await t.test(`unmarked full clock: start ${startedAgo}m, finish ${finishedAgo}m`, async () => {
      // Start is measured from suite work, excluding early preflight and CI reuse.
      const jobs = [
        approved,
        preflight,
        job(reuseName, 121, 110, startedAgo === 40 ? "failure" : "success"),
        job(imageName, startedAgo, startedAgo - 5),
        job("Execute / Gateway Routing", startedAgo - 4, finishedAgo + 1),
      ];
      assert.deepEqual(
        await validateFullIntegrationPreflight({
          env,
          github: manualHistory(jobs, { active: false, finishedAgo }),
        }),
        expected,
      );
    });
  }

  await t.test("completed full without reuse metadata keeps its cooldown", async () => {
    const jobs = [preflight, job(imageName, 30, 25), job("Execute / Runtime Image Fixture", 28, 2)];
    const github = manualHistory(jobs, { active: false, finishedAgo: 1 });
    assert.deepEqual(await validateFullIntegrationPreflight({ env, github }), skipped("cooldown"));
  });

  await t.test(
    "completed shared work without reuse metadata holds during the possible cooldown",
    async () => {
      const gateway = job("Execute / Gateway Routing", 39, 30);
      const recent = manualHistory([preflight, job(imageName, 45, 40), gateway], {
        active: false,
        finishedAgo: 29,
      });
      await assert.rejects(
        validateFullIntegrationPreflight({ env, github: recent }),
        /could not verify admission metadata/,
      );
      // A long attempt with the same finish is outside both cadence bounds.
      const expired = manualHistory([preflight, job(imageName, 70, 40), gateway], {
        active: false,
        finishedAgo: 29,
      });
      assert.deepEqual(await validateFullIntegrationPreflight({ env, github: expired }), admitted);
    },
  );

  // Marker upload is best effort. A skipped reuse job cannot undo earlier full selection.
  const preparation = job("Execute / Dispatch Preflight", 11, 10);
  const steps = [
    ["Prepare fresh lane fallback", "success"],
    ["Prepare full admission marker", "success"],
    ["Upload full admission marker", "failure"],
  ].map(([name, conclusion]) => ({
    name,
    status: "completed",
    conclusion,
    completed_at: preparation.completed_at,
  }));
  const preparedFullJobs = [
    { ...preparation, steps },
    job(imageName, 8, 4),
    job(reuseName, 3, 3, "skipped"),
  ];

  for (const [name, metadata] of [
    ["absent", {}],
    ["nonarray", { steps: null }],
    ["incomplete", { steps: [{ ...steps[0], conclusion: "skipped" }] }],
  ] as const) {
    await t.test(`live shared work with ${name} preparation metadata stays active`, async () => {
      // Cancellation can skip reuse before the run reaches its final conclusion.
      // Missing full-only steps do not establish that the caller selected a targeted lane.
      const jobs = [{ ...preparation, ...metadata }, ...preparedFullJobs.slice(1)];
      assert.deepEqual(
        await validateFullIntegrationPreflight({ env, github: manualHistory(jobs) }),
        skipped("active-full"),
      );
    });
  }

  for (const [name, active, result] of [
    ["cancelled", false, { conclusion: "cancelled" }],
    ["missing conclusion", false, {}],
    ["null conclusion", false, { conclusion: null }],
    ["still active", true, { conclusion: null }],
  ] as const) {
    await t.test(`skipped reuse after full preparation and shared work: ${name}`, async () => {
      const github = manualHistory(preparedFullJobs, { active, finishedAgo: 3, result });
      const admission = validateFullIntegrationPreflight({ env, github });
      if (active) {
        assert.deepEqual(await admission, skipped("active-full"));
      } else {
        await assert.rejects(admission, /could not verify admission metadata/);
      }
    });
  }

  await t.test("preflight without suite work admits only with distinct job IDs", async () => {
    for (const conclusion of ["failure", "cancelled"]) {
      const jobs = [approved, job("Dispatch Preflight", 10, 9, conclusion)];
      const run = { active: false, finishedAgo: 8, result: { conclusion } };
      const github = manualHistory(jobs, run);
      assert.deepEqual(await validateFullIntegrationPreflight({ env, github }), admitted);

      const duplicate = manualHistory(
        jobs.map((row) => ({ ...row, id: 1 })),
        run,
      );
      await assert.rejects(
        validateFullIntegrationPreflight({ env, github: duplicate }),
        /manual-history: invalid-metadata/,
      );
    }
  });

  for (const [name, jobs, expected] of [
    ["unapproved manual run", [], admitted],
    [
      "live true full",
      [approved, preflight, job(reuseName, 110, null, null)],
      skipped("active-full"),
    ],
    [
      "manual preflight still resolving selection",
      [approved, job("Execute / Dispatch Preflight", 123, null, null)],
      skipped("active-full"),
    ],
    [
      "shared build without a reuse record leaves selection uncertain",
      [approved, preflight, job(imageName, 40, 35)],
      skipped("active-full"),
    ],
    ["approved manual run with no visible selection", [approved], null],
    ["duplicate same-SHA CI reuse metadata", [preflight, skippedReuse, { ...skippedReuse }], null],
  ] as const) {
    await t.test(name, async () => {
      const result = validateFullIntegrationPreflight({ env, github: manualHistory(jobs) });
      if (expected === null) {
        await assert.rejects(result, /could not verify admission metadata/);
      } else {
        assert.deepEqual(await result, expected);
      }
    });
  }

  const moved = fixtures([sha, sha, "b".repeat(40)]);
  assert.deepEqual(await validateFullIntegrationPreflight({ env, github: moved.github }), {
    selectedLane: "skip",
    runAll: false,
    reason: "stale-event",
  });

  // Simulate two equally short marker pages and a completed reusable lane.
  const shortFinished = (
    startedAgo: number,
    finishedAgo: number,
    step: Record<string, unknown> = {},
    laneStartedAgo = startedAgo,
  ): GithubReader => {
    const history = previousRun({
      startedAgo,
      finishedAgo,
      split: true,
      headSha: "b".repeat(40),
      finishedLane: { startedAgo: laneStartedAgo, step },
    });
    return async (request) => {
      const response = await history(request);
      return "artifacts" in response ? { ...response, total_count: 2 } : response;
    };
  };

  await t.test(
    "stable short pages prove only a bounded cooldown after completed suite work",
    async (t) => {
      const now = Date.parse("2026-06-15T12:00:00Z");
      t.mock.method(Date, "now", () => now);
      for (const [startedAgo, finishedAgo] of [
        [60 - 1 / 60000, 30],
        [100, 15 - 1 / 60000],
      ] as const) {
        assert.deepEqual(
          await validateFullIntegrationPreflight({
            env,
            github: shortFinished(startedAgo, finishedAgo),
          }),
          skipped("cooldown"),
        );
      }
      const attempt = "/actions/runs/99/attempts/1";
      const mainRef = "/git/ref/heads/main";
      // A saved partial result may still prevent a start, but expiry cannot admit
      // the event or prove coverage. The API reads end with the second main ref.
      const source = shortFinished(100, 5);
      const calls: string[] = [];
      const history = await readScheduleHistory(
        async (path) => {
          calls.push(path);
          return source({ path, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN });
        },
        sha,
        Number(env.GITHUB_RUN_ID),
        now,
      );
      const markers = "/actions/artifacts?name=full-integration-admitted-v1&per_page=100";
      assert.deepEqual(calls, [
        mainRef,
        markers,
        markers,
        attempt,
        attempt + completedJobs,
        attempt,
        mainRef,
      ]);
      assert.equal(history.lastExercisedSha, null);
      assert.deepEqual(decideAdmission({ ...history, eventSha: sha, now }), {
        result: "skip",
        reason: "cooldown",
      });
      assert.deepEqual(decideAdmission({ ...history, eventSha: sha, now: now + 10 * 60000 }), {
        result: "hold",
        reason: "uncertain-metadata",
      });

      const mutateRead = (
        path: string,
        nth: number,
        fields: Record<string, unknown>,
      ): GithubReader => {
        const history = shortFinished(100, 5);
        let seen = 0;
        return async (request) => {
          const response = await history(request);
          if (request.path !== path || ++seen !== nth) {
            return response;
          }
          assert.ok(response && typeof response === "object");
          return { ...response, ...fields };
        };
      };
      for (const [name, github] of [
        ["at the start boundary", shortFinished(60, 30)],
        ["at the finish boundary", shortFinished(100, 15)],
        ["after both boundaries", shortFinished(101, 16)],
        ["manual attempt", mutateRead(attempt, 1, { event: "workflow_dispatch" })],
        ["future finish", shortFinished(100, -1)],
        ["malformed finish", mutateRead(attempt, 1, { updated_at: "invalid" })],
        [
          "finish changed on recheck",
          mutateRead(attempt, 2, { updated_at: new Date(now - 1).toISOString() }),
        ],
        [
          "final main is invalid",
          mutateRead(mainRef, 2, { object: { type: "commit", sha: "invalid" } }),
        ],
        ["a late lane cannot extend the start clock", shortFinished(100, 30, {}, 35)],
        ["skipped lane", shortFinished(100, 5, { conclusion: "skipped" })],
        [
          "zero-duration lane",
          shortFinished(100, 5, { started_at: new Date(now - 5 * 60000).toISOString() }),
        ],
        [
          "reversed lane",
          shortFinished(100, 5, { started_at: new Date(now - 4 * 60000).toISOString() }),
        ],
        [
          "unfinished lane",
          shortFinished(100, 5, { status: "in_progress", conclusion: null, completed_at: null }),
        ],
      ] as const) {
        await t.test("holds " + name, async () => {
          await assert.rejects(
            validateFullIntegrationPreflight({ env, github }),
            /could not verify admission metadata/,
          );
        });
      }
    },
  );

  await t.test("CLI reports deliberately skipped ticks in the Actions summary", async (t) => {
    const now = Date.parse("2026-06-15T12:00:00Z");
    t.mock.method(Date, "now", () => now);
    const dir = mkdtempSync(join(tmpdir(), "schedule-summary-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cli = fileURLToPath(
      new URL("../../scripts/ci/full-integration-preflight.ts", import.meta.url),
    );
    const output = join(dir, "output");
    const summary = join(dir, "summary");
    const otherSha = "b".repeat(40);
    for (const [name, github, reason, explanation, summaryPath] of [
      [
        "main moved during preflight",
        fixtures([sha, sha, otherSha]).github,
        "stale-event",
        /scheduled commit is no longer the tip of main/,
        summary,
      ],
      [
        "active full attempt",
        previousRun({ startedAgo: 100, finishedAgo: 0, active: true }),
        "active-full",
        /Another run is still active/,
        summary,
      ],
      [
        "cooldown after a failed attempt",
        previousRun({ startedAgo: 100, finishedAgo: 5 }),
        "cooldown",
        /scheduler is waiting/,
        summary,
      ],
      [
        "bounded cooldown from short pages",
        shortFinished(100, 5),
        "cooldown",
        /scheduler is waiting/,
        summary,
      ],
      [
        "same SHA exercised by a failed attempt",
        previousRun({ startedAgo: 100, finishedAgo: 80, covered: true }),
        "unchanged-main",
        /earlier run exercised this commit/,
        summary,
      ],
      ["missing summary path", fixtures([otherSha]).github, "stale-event", null, undefined],
      ["unwritable summary path", fixtures([otherSha]).github, "stale-event", null, dir],
      ["admitted tick", fixtures([sha, sha, sha]).github, null, null, summary],
    ] as const) {
      await t.test(name, async () => {
        // Replay the existing metadata fixtures at the command's HTTP boundary.
        // Unexpected requests fail, and the CLI still parses and decides admission.
        const responses: [string, unknown][] = [];
        await validateFullIntegrationPreflight({
          env,
          github: async (request) => {
            const body = await github(request);
            responses.push([request.path, body]);
            return body;
          },
        });
        const stub = `
          Date.now = () => ${now};
          const responses = ${JSON.stringify(responses)};
          globalThis.fetch = async (url) => {
            const path = url.slice(${JSON.stringify(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}`)}.length);
            const response = responses.shift();
            if (response?.[0] !== path) throw new Error("Unexpected metadata request.");
            return Response.json(response[1]);
          };
        `;
        const previousSummary = "Existing summary text.\n\n";
        writeFileSync(summary, previousSummary);
        writeFileSync(output, "");
        const child = spawnSync(
          process.execPath,
          ["--import", "data:text/javascript," + encodeURIComponent(stub), cli],
          {
            env: {
              ...env,
              GITHUB_ACTIONS: "true",
              GITHUB_OUTPUT: output,
              GITHUB_STEP_SUMMARY: summaryPath,
            },
            encoding: "utf8",
            timeout: 10_000,
          },
        );
        assert.equal(child.stderr, "");
        assert.equal(child.status, 0);
        assert.equal(
          child.stdout,
          reason
            ? `::notice title=Full Integration schedule::Full Integration schedule skipped: ${reason}.\n`
            : "Full Integration authorized by scheduled admission.\n",
        );
        assert.equal(
          readFileSync(output, "utf8"),
          reason ? "selected_lane=skip\nrun_all=false\n" : "selected_lane=all\nrun_all=true\n",
        );
        const markdown = readFileSync(summary, "utf8");
        if (explanation) {
          assert.ok(markdown.startsWith(previousSummary));
          assert.match(markdown, /No integration tests ran/);
          assert.match(markdown, explanation);
          assert.ok(markdown.includes(sha));
          assert.ok(!markdown.includes(otherSha));
          assert.match(markdown, /Execute \/ Full Integration Aggregate/);
          assert.match(markdown, /actions\/workflows\/full-integration\.yml/);
          assert.doesNotMatch(markdown, /success|passed/i);
          if (name === "cooldown after a failed attempt") {
            assert.match(
              markdown,
              /The next scheduled full run can start no earlier than 2026-06-15T12:10:00\.000Z/,
            );
          } else {
            assert.doesNotMatch(markdown, /can start no earlier/);
          }
        } else {
          assert.equal(markdown, previousSummary);
        }
      });
    }
  });

  // The same marker lookup can reject or return unusable metadata. Neither
  // outcome may select a lane, read policy, or put supplied text in the error.
  for (const [kind, response] of [
    [
      "request-failed",
      () => {
        throw new Error(sentinel);
      },
    ],
    ["invalid-metadata", () => ({ artifacts: sentinel, total_count: 1 })],
  ] as const) {
    const unavailable = fixtures([sha], response);
    await assert.rejects(validateFullIntegrationPreflight({ env, github: unavailable.github }), {
      message: `Full Integration schedule could not verify admission metadata (admission-markers: ${kind}).`,
    });
    assert.deepEqual(unavailable.calls, [
      "/git/ref/heads/main",
      "/actions/artifacts?name=full-integration-admitted-v1&per_page=100",
    ]);
  }
  const markers = "/actions/artifacts?name=full-integration-admitted-v1&per_page=100";
  const coverage = `/actions/artifacts?name=full-integration-exercised-v1-${sha}&per_page=100`;
  const markerHistory = previousRun({ startedAgo: 100, finishedAgo: 80, covered: true });
  const activeHistory = previousRun({ id: 98, startedAgo: 10, finishedAgo: 0, active: true });
  const markerArtifact = async (history: ReturnType<typeof previousRun>, path: string) => {
    const page = await history({
      path,
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
    });
    assert.ok("artifacts" in page);
    const [marker] = page.artifacts;
    assert.ok(marker);
    return marker;
  };
  const originalMarker = await markerArtifact(markerHistory, markers);
  const activeMarker = await markerArtifact(activeHistory, markers);
  const coverageMarker = await markerArtifact(markerHistory, coverage);
  const shortAdmission = { artifacts: [originalMarker], total_count: 2 };
  const shortCoverage = { artifacts: [coverageMarker], total_count: 2 };
  const expiredMarker = { ...activeMarker, expired: true };
  const replacementWith = (marker: typeof originalMarker) => ({
    artifacts: [expiredMarker, marker],
    total_count: 2,
  });
  const recoveredAdmission = replacementWith(originalMarker);
  const simulateMarkerPages = (pages: Record<string, unknown[]>, predecessor = activeHistory) => {
    const fixture = fixtures([sha, sha, sha]);
    const calls: string[] = [];
    const github: GithubReader = async (request) => {
      const { path } = request;
      calls.push(path);
      const responses = pages[path];
      if (responses) {
        assert.ok(responses.length, `Unexpected additional marker read: ${path}`);
        const response = responses.shift();
        if (response instanceof Error) {
          throw response;
        }
        return response;
      }
      if (path.startsWith("/actions/runs/98/")) {
        return predecessor(request);
      }
      if (path.startsWith("/actions/runs/99/")) {
        return markerHistory(request);
      }
      return fixture.github(request);
    };
    return { calls, github };
  };
  await t.test("admission and coverage require a complete, consistent job list", async (t) => {
    const attempt = "/actions/runs/99/attempts/1";
    const first = attempt + completedJobs;
    const second = attempt + "/jobs?per_page=15&page=2";
    const read = (path: string, history = markerHistory) =>
      history({ path, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN });
    const original = await read(first);
    assert.ok("jobs" in original);
    const [confirmation, suite, aggregate] = original.jobs;
    assert.ok(confirmation && suite && aggregate);
    const lanes = Array.from({ length: 14 }, (_, index) => ({
      ...suite,
      id: 100 + index,
      name: `Lane ${index}`,
      conclusion: "skipped",
    }));
    const start = { total_count: 16, jobs: [confirmation, ...lanes] };
    const end = { total_count: 16, jobs: [aggregate] };
    const marked = { total_count: 1, artifacts: [originalMarker] };
    const { github, calls } = simulateMarkerPages({
      [markers]: [marked],
      [coverage]: [{ total_count: 1, artifacts: [coverageMarker] }],
      [first]: [start],
      [second]: [end],
    });
    assert.deepEqual(
      await validateFullIntegrationPreflight({ env, github }),
      skipped("unchanged-main"),
    );
    // Admission and coverage share both reads, including the final confirmation.
    assert.deepEqual(
      calls.filter((path) => path.includes("/jobs?")),
      [first, second],
    );

    // Recovering the first page spends the only retry available to the second.
    checkFailedRead(
      t,
      [main(), marked, await read(attempt), 502, start, 503],
      "admission-markers-request-failed-jobs-http-503",
    );
    const tail = (fields: Record<string, unknown>) => ({
      ...end,
      jobs: [{ ...aggregate, ...fields }],
    });
    // The only executed lane is on the last page. Its start still sets the cooldown.
    const recent = previousRun({ startedAgo: 50, finishedAgo: 20 });
    const recentPage = await read(first, recent);
    assert.ok("jobs" in recentPage && recentPage.jobs[1]);
    const cooling = simulateMarkerPages({
      [markers]: [marked],
      [attempt]: [await read(attempt, recent)],
      [first]: [start],
      [second]: [tail(recentPage.jobs[1])],
    });
    assert.deepEqual(
      await validateFullIntegrationPreflight({ env, github: cooling.github }),
      skipped("cooldown"),
    );

    for (const [name, head, last] of [
      [
        "queued lane in a completed attempt",
        start,
        tail({
          ...suite,
          status: "queued",
          conclusion: null,
          started_at: null,
          completed_at: null,
        }),
      ],
      ["empty conclusion", start, tail({ conclusion: "" })],
      ["missing lane start", start, tail({ ...suite, started_at: null })],
      ["missing lane finish", start, tail({ ...suite, completed_at: null })],
      ["over 100 jobs", { ...start, total_count: 101 }],
      ["short first page", { ...start, jobs: lanes }],
      ["changed total", start, { total_count: 15, jobs: [] }],
      ["short last page", start, { ...end, jobs: [] }],
      ["duplicate across pages", start, tail({ id: confirmation.id })],
      ["wrong run", start, tail({ run_id: 98 })],
      ["wrong attempt", start, tail({ run_attempt: 2 })],
      ["wrong commit", start, tail({ head_sha: "b".repeat(40) })],
    ] as const) {
      await t.test(name, async () => {
        const invalid = simulateMarkerPages({
          [markers]: [marked],
          [first]: [head],
          [second]: [last],
        });
        await assert.rejects(
          validateFullIntegrationPreflight({ env, github: invalid.github }),
          /admission-markers: invalid-metadata/,
        );
        assert.equal(invalid.calls.at(-1), last ? second : first);
      });
    }
  });
  for (const [operation, markerPath] of [
    ["admission-markers", markers],
    ["coverage-markers", coverage],
  ] as const) {
    await t.test(`incomplete artifact list stops at ${operation}`, async () => {
      // The visible marker is valid, but an unseen marker could affect admission.
      const shortPage = markerPath === markers ? shortAdmission : shortCoverage;
      const { calls, github } = simulateMarkerPages({ [markerPath]: [shortPage, shortPage] });
      await assert.rejects(validateFullIntegrationPreflight({ env, github }), {
        message: `Full Integration schedule could not verify admission metadata (${operation}: incomplete-artifact-list).`,
      });
      assert.deepEqual(calls, [
        ...clean.calls.slice(0, clean.calls.indexOf(markerPath) + 1),
        markerPath,
        ...(markerPath === markers ? ["/actions/runs/99/attempts/1"] : []),
      ]);
    });
  }
  await t.test(
    "stable short admission pages skip only with independently verified active work",
    async (t) => {
      const previous = previousRun({
        id: 98,
        headSha: "b".repeat(40),
        startedAgo: 10,
        finishedAgo: 0,
        active: true,
        suiteRunning: true,
        split: true,
      });
      const marker = await markerArtifact(previous, markers);
      const page = { artifacts: [originalMarker, marker], total_count: 3 };
      const mainRef = "/git/ref/heads/main";
      const attempt = "/actions/runs/98/attempts/1";
      const jobList = attempt + liveJobs;
      const pageReads = [mainRef, markers, markers];
      const withPredecessor = (responses: Record<string, unknown[]> = {}) =>
        simulateMarkerPages({ [markers]: [page, page], ...responses }, previous);

      // The competing attempt is on an older SHA. Only its live suite and fresh
      // attempt status can justify a skip, and it cannot establish coverage.
      const { calls, github } = withPredecessor();
      assert.deepEqual(
        await validateFullIntegrationPreflight({ env, github }),
        skipped("active-full"),
      );
      assert.deepEqual(calls, [...pageReads, attempt, jobList, attempt, mainRef]);

      const readPredecessor = (path: string) =>
        previous({ path, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN });
      const run = await readPredecessor(attempt);
      const jobs = await readPredecessor(jobList);
      assert.ok("jobs" in jobs);
      const jobRows = jobs.jobs;
      assert.ok("event" in run && jobRows);
      const changeJob = (name: string, fields: Record<string, unknown>) => ({
        ...jobs,
        jobs: jobRows.map((job) => (job.name === name ? { ...job, ...fields } : job)),
      });
      const suite = "Execute / OpenShell (openshell-policy)";
      const confirmation = "Execute / Dispatch Preflight";
      const runningJob = jobRows.find((job) => job.name === suite);
      assert.ok(runningJob);
      const conflictingJobs = [
        ...jobRows,
        { ...runningJob, status: "completed", conclusion: "failure", completed_at: run.updated_at },
      ];
      const empty = { ...page, artifacts: [] };
      const changed = { ...page, artifacts: [originalMarker, { ...marker, id: 200 }] };
      const cases: [string, Record<string, unknown[]>, string?][] = [
        ["a short page changes a marker", { [markers]: [page, changed] }],
        ["the declared total changes", { [markers]: [page, { ...page, total_count: 4 }] }],
        ["no marker is visible", { [markers]: [empty, empty] }],
        [
          "two rows disagree about the same job",
          { [jobList]: [{ jobs: conflictingJobs, total_count: conflictingJobs.length }] },
          "invalid-metadata",
        ],
        ["the run is manual", { [attempt]: [{ ...run, event: "workflow_dispatch" }] }],
        [
          "jobs are missing",
          { [jobList]: [{ ...jobs, total_count: jobRows.length + 1 }] },
          "invalid-metadata",
        ],
        [
          "confirmation is absent",
          { [jobList]: [changeJob(confirmation, { steps: [] })] },
          "invalid-metadata",
        ],
        [
          "preflight failed",
          { [jobList]: [changeJob(confirmation, { conclusion: "failure" })] },
          "invalid-metadata",
        ],
        [
          "only a control job runs",
          { [jobList]: [changeJob(suite, { name: "Execute / Full Integration Aggregate" })] },
        ],
        ["the lane step has not started", { [jobList]: [changeJob(suite, { steps: [] })] }],
        [
          "the job starts in the future",
          {
            [jobList]: [
              changeJob(suite, { started_at: new Date(Date.now() + 60000).toISOString() }),
            ],
          },
        ],
        [
          "the run finishes during the probe",
          { [attempt]: [run, { ...run, status: "completed", conclusion: "failure" }] },
        ],
        ["the fresh read fails", { [attempt]: [run, new Error(sentinel)] }, "request-failed"],
      ];
      for (const [scenario, responses, kind = "incomplete-artifact-list"] of cases) {
        await t.test(`holds when ${scenario}`, async () => {
          await assert.rejects(
            validateFullIntegrationPreflight({ env, github: withPredecessor(responses).github }),
            {
              message: `Full Integration schedule could not verify admission metadata (admission-markers: ${kind}).`,
            },
          );
        });
      }
      await t.test("holds when the final main ref is invalid", async () => {
        const { calls, github } = withPredecessor({ [mainRef]: [main(), main("invalid")] });
        await assert.rejects(validateFullIntegrationPreflight({ env, github }), {
          message:
            "Full Integration schedule could not verify admission metadata (main-ref: invalid-metadata).",
        });
        assert.deepEqual(calls, [...pageReads, attempt, jobList, attempt, mainRef]);
      });
    },
  );
  await t.test("a complete superset restores normal scheduled selection", async () => {
    const { calls, github } = simulateMarkerPages({
      [markers]: [
        shortAdmission,
        {
          artifacts: [
            expiredMarker,
            {
              ...activeMarker,
              id: 197,
              workflow_run: {
                ...activeMarker.workflow_run,
                id: 97,
                head_branch: "topic\u00a0branch",
              },
            },
            originalMarker,
          ],
          total_count: 3,
        },
      ],
    });
    assert.deepEqual(await validateFullIntegrationPreflight({ env, github }), {
      selectedLane: "all",
      runAll: true,
    });
    assert.deepEqual(calls.slice(0, 4), [
      "/git/ref/heads/main",
      markers,
      markers,
      "/actions/runs/99/attempts/1",
    ]);
  });
  await t.test("only a valid foreign workflow ID can exclude an active marker", async () => {
    const path = "/actions/runs/98/attempts/1";
    const run = await activeHistory({
      path,
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
    });
    const check = (workflowId: number | null) => {
      const { github } = simulateMarkerPages({
        [markers]: [{ artifacts: [activeMarker], total_count: 1 }],
        [path]: [{ ...run, workflow_id: workflowId }],
      });
      return validateFullIntegrationPreflight({ env, github });
    };
    await assert.rejects(check(null), /admission-markers: invalid-metadata/);
    assert.deepEqual(await check(42), admitted);
  });

  await t.test("a newly visible active run still blocks admission", async () => {
    const { calls, github } = simulateMarkerPages({
      [markers]: [shortAdmission, { artifacts: [originalMarker, activeMarker], total_count: 2 }],
    });
    assert.deepEqual(
      await validateFullIntegrationPreflight({ env, github }),
      skipped("active-full"),
    );
    assert.deepEqual(calls, [
      "/git/ref/heads/main",
      markers,
      markers,
      "/actions/runs/98/attempts/1",
      "/git/ref/heads/main",
    ]);
  });
  const foreignMarker = {
    ...originalMarker,
    workflow_run: { ...originalMarker.workflow_run, head_repository_id: 10 },
  };
  for (const [scenario, visible, artifacts] of [
    ["duplicate expired artifact IDs", expiredMarker, [expiredMarker, expiredMarker]],
    ["duplicate foreign artifact IDs", foreignMarker, [foreignMarker, foreignMarker]],
    [
      "ambiguous live marker provenance",
      originalMarker,
      [
        originalMarker,
        {
          ...activeMarker,
          workflow_run: { ...activeMarker.workflow_run, head_repository_id: undefined },
        },
      ],
    ],
  ] as const) {
    await t.test(`the recheck rejects ${scenario}`, async () => {
      const { calls, github } = simulateMarkerPages({
        [markers]: [
          { artifacts: [visible], total_count: 2 },
          { artifacts, total_count: 2 },
        ],
      });
      await assert.rejects(validateFullIntegrationPreflight({ env, github }), {
        message:
          "Full Integration schedule could not verify admission metadata (admission-markers: invalid-metadata).",
      });
      assert.deepEqual(calls, ["/git/ref/heads/main", markers, markers]);
    });
  }
  await t.test("a recovered coverage page still verifies the receipt", async () => {
    const { calls, github } = simulateMarkerPages({
      [coverage]: [
        shortCoverage,
        {
          artifacts: [{ ...coverageMarker, id: 198, expired: true }, coverageMarker],
          total_count: 2,
        },
      ],
    });
    assert.deepEqual(
      await validateFullIntegrationPreflight({ env, github }),
      skipped("unchanged-main"),
    );
    assert.deepEqual(calls.slice(clean.calls.indexOf(coverage)), [
      coverage,
      coverage,
      "/actions/runs/99/attempts/1",
      "/actions/runs/99/attempts/1" + completedJobs,
      "/git/ref/heads/main",
    ]);
  });
  for (const [scenario, replacement, kind] of [
    ["a smaller declared total", { ...shortAdmission, total_count: 1 }, "incomplete-artifact-list"],
    [
      "a missing active marker",
      replacementWith({ ...originalMarker, expired: true }),
      "incomplete-artifact-list",
    ],
    [
      "a changed artifact ID",
      replacementWith({ ...originalMarker, id: 200 }),
      "incomplete-artifact-list",
    ],
    [
      "a changed run ID",
      replacementWith({
        ...originalMarker,
        workflow_run: { ...originalMarker.workflow_run, id: 100 },
      }),
      "incomplete-artifact-list",
    ],
    [
      "a changed SHA",
      replacementWith({
        ...originalMarker,
        workflow_run: { ...originalMarker.workflow_run, head_sha: "b".repeat(40) },
      }),
      "incomplete-artifact-list",
    ],
    [
      "a changed timestamp",
      replacementWith({ ...originalMarker, created_at: "2000-01-01T00:00:00Z" }),
      "incomplete-artifact-list",
    ],
    ["a malformed identity", replacementWith({ ...originalMarker, id: 0 }), "invalid-metadata"],
    ["a request failure", new Error(sentinel), "request-failed"],
  ] as const) {
    await t.test(`the recheck blocks execution on ${scenario}`, async () => {
      const { calls, github } = simulateMarkerPages({ [markers]: [shortAdmission, replacement] });
      await assert.rejects(validateFullIntegrationPreflight({ env, github }), {
        message: `Full Integration schedule could not verify admission metadata (admission-markers: ${kind}).`,
      });
      assert.deepEqual(calls, ["/git/ref/heads/main", markers, markers]);
    });
  }
  for (const [scenario, firstPage, kind] of [
    ["oversized", { ...shortAdmission, total_count: 101 }, "incomplete-artifact-list"],
    [
      "malformed",
      { ...shortAdmission, artifacts: [{ ...originalMarker, id: 0 }] },
      "invalid-metadata",
    ],
  ] as const) {
    await t.test(`an ${scenario} first artifact page blocks without a recheck`, async () => {
      const { calls, github } = simulateMarkerPages({ [markers]: [firstPage, recoveredAdmission] });
      await assert.rejects(validateFullIntegrationPreflight({ env, github }), {
        message: `Full Integration schedule could not verify admission metadata (admission-markers: ${kind}).`,
      });
      assert.deepEqual(calls, ["/git/ref/heads/main", markers]);
    });
  }
  await t.test("admission and coverage share one short artifact page recheck", async () => {
    const { calls, github } = simulateMarkerPages({
      [markers]: [shortAdmission, recoveredAdmission],
      [coverage]: [shortCoverage],
    });
    await assert.rejects(validateFullIntegrationPreflight({ env, github }), {
      message:
        "Full Integration schedule could not verify admission metadata (coverage-markers: incomplete-artifact-list).",
    });
    assert.deepEqual(
      calls.filter((path) => path.startsWith("/actions/artifacts?")),
      [markers, markers, coverage],
    );
    assert.equal(calls.at(-1), coverage);
  });
  for (const [scenario, status] of [
    ["healthy", undefined],
    ["admit", 503],
    ["moved main", 502],
    ["second outage", 504],
  ] as const) {
    await t.test(`scheduled metadata recovers once: ${scenario}`, async (t) => {
      const lastSha = scenario === "moved main" ? "b".repeat(40) : sha;
      const fixture = fixtures([sha, sha, lastSha]);
      const calls: string[] = [];
      t.mock.method(globalThis, "fetch", async (url: string) => {
        const path = url.slice(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}`.length);
        calls.push(path);
        if (
          status !== undefined &&
          path === markers &&
          calls.filter((item) => item === markers).length === 1
        ) {
          // A gateway can send its status before the connection breaks mid-body.
          const body = new ReadableStream({
            start(controller) {
              controller.error(new Error(sentinel));
            },
          });
          return new Response(body, { status });
        }
        if (scenario === "second outage" && path === "/environments/integration-main") {
          return new Response(sentinel, { status: 503 });
        }
        return Response.json(
          await fixture.github({
            path,
            repository: env.GITHUB_REPOSITORY,
            token: env.GITHUB_TOKEN,
          }),
        );
      });
      const result = validateFullIntegrationPreflight({ env });
      if (scenario === "second outage") {
        await assert.rejects(result, {
          message: "GitHub API /environments/integration-main returned 503.",
        });
        assert.equal(calls.filter((path) => path === "/environments/integration-main").length, 1);
      } else {
        assert.deepEqual(
          await result,
          scenario === "moved main"
            ? skipped("stale-event")
            : { selectedLane: "all", runAll: true },
        );
        assert.equal(fixture.calls.at(-1), "/git/ref/heads/main");
      }
      if (scenario === "healthy") {
        assert.deepEqual(calls, clean.calls);
      } else {
        assert.deepEqual(calls.slice(0, 3), ["/git/ref/heads/main", markers, markers]);
      }
    });
  }
  await t.test("manual approval does not retry an unavailable GitHub read", async (t) => {
    const fetch = t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status: 503 }),
    );
    await assert.rejects(
      validateFullIntegrationPreflight({
        env: { ...mainRun, GITHUB_EVENT_NAME: "workflow_dispatch" },
      }),
      { message: "GitHub API /environments/integration-main-approval returned 503." },
    );
    assert.equal(fetch.mock.callCount(), 1);
  });
  for (const [name, kind, response, attempts] of [
    ["malformed JSON", "invalid-metadata", () => new Response(sentinel)],
    ["persistent outage", "request-failed", () => new Response(sentinel, { status: 503 }), 2],
    ["unauthorized", "request-failed", () => new Response(sentinel, { status: 401 })],
    ["forbidden", "request-failed", () => new Response(sentinel, { status: 403 })],
    ["rate limit", "request-failed", () => new Response(sentinel, { status: 429 })],
    [
      "retry later",
      "request-failed",
      () => new Response(sentinel, { status: 503, headers: { "Retry-After": "60" } }),
    ],
    [
      "quota exhausted",
      "request-failed",
      () => new Response(sentinel, { status: 503, headers: { "X-RateLimit-Remaining": "0" } }),
    ],
    [
      "transport SyntaxError",
      "request-failed",
      () => {
        throw new SyntaxError(sentinel);
      },
    ],
    [
      "body-read SyntaxError",
      "request-failed",
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new SyntaxError(sentinel));
            },
          }),
        ),
    ],
  ] as const) {
    await t.test(`default GitHub reader classifies ${name}`, async (t) => {
      const calls: string[] = [];
      // Supply HTTP responses at the transport boundary so the production
      // reader must consume and decode the body before history classifies it.
      t.mock.method(globalThis, "fetch", async (url: string) => {
        const { pathname, search } = new URL(url);
        const path = pathname.slice("/repos/openclaw/openclaw-enterprise".length) + search;
        calls.push(path);
        return path === "/git/ref/heads/main" ? Response.json(main()) : response();
      });
      await assert.rejects(validateFullIntegrationPreflight({ env }), {
        message: `Full Integration schedule could not verify admission metadata (admission-markers: ${kind}).`,
      });
      assert.deepEqual(calls, [
        "/git/ref/heads/main",
        ...Array<string>(attempts ?? 1).fill(markers),
      ]);
    });
  }
  await assert.rejects(
    validateFullIntegrationPreflight({
      env: { ...env, GITHUB_RUN_ATTEMPT: "2" },
      github: clean.github,
    }),
    /Scheduled integration reruns are refused/,
  );

  // Reach each read through the scheduled CLI. Its public failure step must distinguish
  // the final failed request without exposing a response or authorizing execution.
  const page = { total_count: 1, artifacts: [originalMarker] };
  const run = await markerHistory({
    path: "/actions/runs/99/attempts/1",
    repository: env.GITHUB_REPOSITORY,
    token: env.GITHUB_TOKEN,
  });
  for (const [responses, failure] of [
    [[main(), 404], "artifacts-http-404"],
    [[main(), "broken-body"], "artifacts-body"],
    [[main(), page, 503, "offline"], "attempt-retry-transport-after-503-signal-pending"],
    [[main(), page, run, 503, 403], "jobs-retry-http-403-after-503"],
    [[main(), page, run, 502, "deadline"], "jobs-retry-transport-after-502-deadline"],
    [[main(), page, run, 504, "deadline-body"], "jobs-retry-body-after-504-deadline"],
    [[main(), page, run, 503, "unmatched"], "jobs-retry-transport-after-503-abort-unmatched"],
  ] as const) {
    await t.test(failure, (t) => {
      checkFailedRead(t, responses, `admission-markers-request-failed-${failure}`);
    });
  }
});

test("failed scheduled preflight reports the final read outcome without authorizing execution", async (t) => {
  for (const [responses, failure] of [
    [["offline"], "request-failed-transport"],
    [[503, "malformed"], "invalid-metadata"],
    [[503, 504], "request-failed-retry-http-504-after-503"],
  ] as const) {
    await t.test(failure, (t) => checkFailedRead(t, responses, `main-ref-${failure}`));
  }
});

function checkFailedRead(t: TestContext, responses: readonly unknown[], failure: string) {
  const dir = mkdtempSync(join(tmpdir(), "preflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(
    new URL("../../scripts/ci/full-integration-preflight.ts", import.meta.url),
  );
  const output = join(dir, "output");
  const privateText = "synthetic-private-response";
  const stub = `
    const privateText = ${JSON.stringify(privateText)};
    const responses = ${JSON.stringify(responses)};
    // Drive signal identity deterministically without waiting for a real timeout.
    const timeout = new AbortController();
    AbortSignal.timeout = () => timeout.signal;
    globalThis.fetch = async (_url, { signal }) => {
      const next = responses.shift();
      if (["deadline", "deadline-body", "unmatched"].includes(next)) {
        timeout.abort(new DOMException(privateText, "TimeoutError"));
        if (next === "unmatched") throw new DOMException(privateText, "TimeoutError");
        if (next === "deadline") throw signal.reason;
        return new Response(new ReadableStream({ start(c) { c.error(signal.reason); } }));
      }
      if (next === "offline") throw new Error(privateText);
      if (next === "broken-body") {
        return new Response(new ReadableStream({ start(c) { c.error(new Error(privateText)); } }));
      }
      if (next === "malformed") return new Response(privateText);
      if (typeof next === "number") return new Response(privateText, { status: next });
      return Response.json(next);
    };
  `;
  const child = spawnSync(
    process.execPath,
    ["--import", "data:text/javascript," + encodeURIComponent(stub), cli],
    {
      env: {
        ...mainRun,
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_SHA: "a".repeat(40),
        GITHUB_OUTPUT: output,
      },
      timeout: 10_000,
      encoding: "utf8",
    },
  );
  assert.equal(child.status, 1);
  assert.doesNotMatch(child.stdout + child.stderr, new RegExp(privateText));
  assert.match(child.stderr, /Full Integration schedule could not verify admission metadata/);
  assert.equal(readFileSync(output, "utf8"), `failure_stage=history-${failure}\n`);
}
