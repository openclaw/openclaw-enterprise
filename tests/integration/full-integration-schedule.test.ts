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
  const retiredIndex = "/actions/workflows/351990468/runs?";
  const requestsIndex = "/actions/workflows/380151323/runs?";
  const runIndex = (path: string) =>
    path.startsWith(retiredIndex) ||
    (path.startsWith(requestsIndex) && path.includes("event=workflow_dispatch"));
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
      if (runIndex(request.path)) {
        return { workflow_runs: [], total_count: 0 };
      }
      return authorized(request);
    };
    return { calls, github };
  };
  type PreviousRunFixture = {
    startedAgo: number;
    finishedAgo: number;
    active?: boolean;
    suiteRunning?: boolean;
    finishedLane?: { startedAgo: number; step: Record<string, unknown> };
    headSha?: string;
    conclusion?: "success" | "failure" | "cancelled";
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
    conclusion = "failure",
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
      workflow_id: split ? 380151323 : 351990468,
      head_sha: headSha,
      repository,
      head_repository: repository,
      head_branch: "main",
      event,
      status: active ? "in_progress" : "completed",
      conclusion: active ? null : conclusion,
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
            // GitHub can record a skipped job's completion before its start.
            {
              ...job("Approve manual integration", null, startedAgo + 3),
              started_at: earlier(startedAgo + 2.9),
              conclusion: "skipped",
            },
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
        assert.ok(
          name === "full-integration-admitted-v1" ||
            name === `full-integration-exercised-v1-${headSha}`,
        );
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
      if (runIndex(path)) {
        return event === "workflow_dispatch" &&
          path.includes("event=workflow_dispatch") &&
          path.startsWith(`/actions/workflows/${run.workflow_id}/`)
          ? { workflow_runs: [run], total_count: 1 }
          : { workflow_runs: [], total_count: 0 };
      }
      if (path === `/actions/runs/${id}/attempts/1`) {
        return run;
      }
      if (path === `/actions/runs/${id}/attempts/1/jobs?per_page=100`) {
        return { jobs, total_count: jobs.length };
      }
      assert.fail(`Unexpected metadata read for scheduled run: ${path}`);
    };
  };
  const admitted = { selectedLane: "all", runAll: true };
  const skipped = (reason: string) => ({ selectedLane: "skip", runAll: false, reason });
  const clean = fixtures([sha, sha, sha]);
  await t.test("two scheduled runs can test the same main commit after cooldown", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    assert.deepEqual(
      await validateFullIntegrationPreflight({ env, github: clean.github }),
      admitted,
    );
    const policies = [
      "/environments/integration-main",
      "/environments/integration-main/deployment-branch-policies",
    ];
    assert.deepEqual(
      clean.calls.filter((path) => path.startsWith("/environments")),
      policies,
    );

    // The previous run completed on this SHA. The next tick must validate the
    // environment again even if the earlier run recorded complete coverage.
    now += 12 * 60 * 60_000;
    const previous = previousRun({
      id: Number(env.GITHUB_RUN_ID),
      startedAgo: 12 * 60,
      finishedAgo: 11 * 60,
      conclusion: "success",
      split: true,
    });
    const checked: string[] = [];
    const authorized = approvalApi({}, checked);
    const github: GithubReader = (request) =>
      request.path.startsWith("/environments/") ? authorized(request) : previous(request);
    const next = { ...env, GITHUB_RUN_ID: "124" };
    assert.deepEqual(await validateFullIntegrationPreflight({ env: next, github }), admitted);
    assert.deepEqual(checked, policies);
  });
  for (const [history, reason] of [
    [{ startedAgo: 40, finishedAgo: 30 }, "cooldown"],
    [{ startedAgo: 100, finishedAgo: 5 }, "cooldown"],
    [{ startedAgo: 100, finishedAgo: 5, split: true, event: "workflow_dispatch" }, "cooldown"],
    [{ startedAgo: 100, finishedAgo: 0, active: true }, "active-full"],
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

  await t.test("prior coverage cannot delay a new tick after a failed run", async (t) => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    // A long run is eligible exactly 15 minutes after finishing.
    for (const finishedAgo of [14, 15]) {
      const previous = previousRun({ startedAgo: 120, finishedAgo });
      const authorized = approvalApi();
      const github: GithubReader = async (request) => {
        assert.ok(
          !request.path.startsWith("/actions/artifacts?name=full-integration-exercised-v1-"),
        );
        return request.path.startsWith("/environments/") ? authorized(request) : previous(request);
      };
      assert.deepEqual(
        await validateFullIntegrationPreflight({ env, github }),
        finishedAgo === 14 ? skipped("cooldown") : admitted,
      );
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
        if (path.startsWith(retiredIndex) && path.includes("event=push")) {
          return { workflow_runs: [cancelledPush], total_count: 1 };
        }
        if (path === "/actions/runs/97/attempts/1") {
          return cancelledPush;
        }
        if (path === "/actions/runs/97/attempts/1/jobs?per_page=100") {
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
    split: true,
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
    workflowId?: number;
    attempt?: number;
    result?: { conclusion?: string | null };
  };
  const manualHistory = (
    jobs: readonly (ReturnType<typeof job> & { id?: number; steps?: readonly object[] | null })[],
    {
      active = true,
      finishedAgo = 0,
      workflowId = 380151323,
      attempt = 1,
      result = { conclusion: active ? null : "success" },
    }: ManualRun = {},
  ): GithubReader => {
    const repository = { id: 1350208775 };
    const run = {
      id: 97,
      run_attempt: 1,
      workflow_id: workflowId,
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
        path.startsWith(`/actions/workflows/${workflowId}/runs?`) &&
        path.includes("event=workflow_dispatch")
      ) {
        return { total_count: 1, workflow_runs: [{ ...run, run_attempt: attempt }] };
      }
      if (path === "/actions/runs/97/attempts/1") {
        return run;
      }
      if (path === "/actions/runs/97/attempts/1/jobs?per_page=100") {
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
  const matrixName = "Execute / Same-SHA Checks and Conformance 1";
  const imageName = "Execute / Shared Runtime Image / Build ordinary CI runtime";
  const approved = job("Approve manual integration", 125, 124);
  const preflight = job("Execute / Dispatch Preflight", 123, 122);
  await t.test("Quality dispatches do not occupy the Full schedule", async () => {
    // The same workflow ID served Advisory before it also served Full. A
    // skipped Full approval does not turn a live Quality run into Full work.
    for (const prefix of ["", "Quality / "]) {
      const select = job(prefix + "Select advisory QA", 8, 7);
      const lane = prefix + "QA matrix (agent/chat)";
      const jobs = [
        select,
        job(prefix + "runtime-artifact / Build ordinary CI runtime", 7, 5),
        ...(prefix ? [job("Approve manual integration", 8, 8, "skipped")] : []),
      ];
      for (const active of [true, false]) {
        const github = manualHistory(
          [...jobs, job(lane, 4, active ? null : 1, active ? null : "success")],
          { active, attempt: active ? 1 : 2 },
        );
        assert.deepEqual(await validateFullIntegrationPreflight({ env, github }), admitted);
      }
      for (const conflict of [approved, job(prefix + "Runtime Image Fixture", 3, null, null)]) {
        await assert.rejects(
          validateFullIntegrationPreflight({ env, github: manualHistory([select, conflict]) }),
          /manual-history: invalid-metadata/,
        );
      }
    }
    const skippedQuality = job("Quality / Select advisory QA", 9, 9, "skipped");
    const full = [skippedQuality, approved, preflight, job(matrixName, 7, null, null)];
    assert.deepEqual(
      await validateFullIntegrationPreflight({ env, github: manualHistory(full) }),
      skipped("active-full"),
    );
    await assert.rejects(
      validateFullIntegrationPreflight({ env, github: manualHistory(full, { attempt: 2 }) }),
      /manual-history: invalid-metadata/,
    );
  });

  await t.test(
    "a retired workflow index can disappear while its manual run still counts",
    async (t) => {
      const now = Date.parse("2026-12-22T12:00:00Z");
      t.mock.method(Date, "now", () => now);
      const legacy = manualHistory([approved, preflight, job(matrixName, 90, 3)], {
        workflowId: 351990468,
        active: false,
        finishedAgo: 2,
      });
      const indexed = await legacy({
        path: retiredIndex + "event=workflow_dispatch",
        repository: env.GITHUB_REPOSITORY,
        token: env.GITHUB_TOKEN,
      });
      assert.ok(indexed && typeof indexed === "object" && "workflow_runs" in indexed);
      const legacyRuns = indexed.workflow_runs;
      assert.ok(Array.isArray(legacyRuns));
      let status = 404;
      let missing = retiredIndex;
      // Exercise the HTTP error classification, including a real 404 response.
      // Unrelated dispatches in repository history carry no Full authority.
      t.mock.method(globalThis, "fetch", async (url: string) => {
        const { pathname, search, searchParams } = new URL(url);
        const path = pathname.slice(`/repos/${env.GITHUB_REPOSITORY}`.length) + search;
        if (path.startsWith(missing)) {
          return new Response(null, { status });
        }
        if (path.startsWith("/actions/runs?")) {
          assert.equal(searchParams.get("branch"), "main");
          assert.equal(searchParams.get("event"), "workflow_dispatch");
          assert.equal(searchParams.get("created"), ">=2026-11-17");
          return Response.json({
            total_count: 2,
            workflow_runs: [{ id: 72, workflow_id: 42 }, ...legacyRuns],
          });
        }
        return Response.json(
          await legacy({ path, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN }),
        );
      });
      assert.deepEqual(await validateFullIntegrationPreflight({ env }), skipped("cooldown"));
      status = 403;
      await assert.rejects(
        validateFullIntegrationPreflight({ env }),
        /push-history: request-failed/,
      );
      missing = requestsIndex;
      status = 404;
      await assert.rejects(
        validateFullIntegrationPreflight({ env }),
        /manual-history: request-failed/,
      );
    },
  );

  await t.test(
    "history from one dispatcher cannot authorize a different workflow's attempt",
    async () => {
      const current = manualHistory([approved, preflight, job(matrixName, 6, null, null)]);
      const other = manualHistory([], { workflowId: 351990468 });
      const github: GithubReader = (request) =>
        request.path.startsWith("/actions/runs/97/") ? other(request) : current(request);
      await assert.rejects(
        validateFullIntegrationPreflight({ env, github }),
        /manual-history: invalid-metadata/,
      );
    },
  );
  for (const lane of ["Gateway Routing", "Production TUI"]) {
    for (const active of [true, false]) {
      await t.test(
        `targeted ${lane} with shared image: ${active ? "live" : "completed"}`,
        async () => {
          // Both targeted lanes can build the shared image. Only preflight distinguishes this work.
          const jobs = [
            approved,
            {
              ...preflight,
              steps: [
                {
                  name: "Inspect selected full-suite manifest",
                  status: "completed",
                  conclusion: "skipped",
                },
                {
                  name: "Prepare full admission marker",
                  status: "completed",
                  conclusion: "skipped",
                },
              ],
            },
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

  await t.test("completed manual work still requires a run conclusion", async () => {
    const github = manualHistory([preflight, job(imageName, 8, 4)], {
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
      // Start is measured from suite work. Older runs can include an earlier CI lookup.
      const jobs = [
        approved,
        preflight,
        job("Execute / Reuse successful same-SHA CI", 121, 110),
        job(matrixName, startedAgo, startedAgo - 5),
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

  await t.test("the runtime fixture starts the full suite cooldown", async () => {
    const jobs = [preflight, job(imageName, 30, 25), job("Execute / Runtime Image Fixture", 28, 2)];
    const github = manualHistory(jobs, { active: false, finishedAgo: 1 });
    assert.deepEqual(await validateFullIntegrationPreflight({ env, github }), skipped("cooldown"));
  });

  await t.test(
    "shared work without selection evidence holds during the possible cooldown",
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

  // A failed marker upload cannot undo earlier full selection.
  const preparation = job("Execute / Dispatch Preflight", 11, 10);
  const steps = [
    ["Inspect selected full-suite manifest", "success"],
    ["Prepare full admission marker", "success"],
    ["Upload full admission marker", "failure"],
  ].map(([name, conclusion]) => ({
    name,
    status: "completed",
    conclusion,
    completed_at: preparation.completed_at,
  }));
  const preparedFullJobs = [{ ...preparation, steps }, job(imageName, 8, 4)];

  for (const [name, metadata] of [
    ["absent", {}],
    ["nonarray", { steps: null }],
    ["incomplete", { steps: [{ ...steps[0], conclusion: "skipped" }] }],
  ] as const) {
    await t.test(`live shared work with ${name} preparation metadata stays active`, async () => {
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
    await t.test(`shared work after full preparation: ${name}`, async () => {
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
      [approved, preflight, job(matrixName, 110, null, null)],
      skipped("active-full"),
    ],
    [
      "manual preflight still resolving selection",
      [approved, job("Execute / Dispatch Preflight", 123, null, null)],
      skipped("active-full"),
    ],
    [
      "shared build without preparation steps leaves selection uncertain",
      [approved, preflight, job(imageName, 40, 35)],
      skipped("active-full"),
    ],
    ["approved manual run with no visible selection", [approved], null],
    ["duplicate execution preflight metadata", [preflight, { ...preflight }], null],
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
  ) => {
    const history = previousRun({
      startedAgo,
      finishedAgo,
      split: true,
      headSha: "b".repeat(40),
      finishedLane: { startedAgo: laneStartedAgo, step },
    });
    return async (request: Parameters<GithubReader>[0]) => {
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
      // the event. The API reads end with the second main ref.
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
        attempt + "/jobs?per_page=100",
        attempt,
        mainRef,
      ]);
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
      // Keep a valid executed lane alongside a second job with an invalid clock.
      const changeApproval = (fields: Record<string, unknown>): GithubReader => {
        const history = shortFinished(100, 5);
        return async (request) => {
          const response = await history(request);
          if ("jobs" in response) {
            const approval = response.jobs.find((job) => job.name === "Approve manual integration");
            assert.ok(approval);
            Object.assign(approval, fields);
          }
          return response;
        };
      };
      for (const [name, github] of [
        ["reversed executed job", changeApproval({ conclusion: "success" })],
        ["skipped job starts after run completion", changeApproval({ started_at: earlier(4) })],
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
        ["workflow changed on recheck", mutateRead(attempt, 2, { workflow_id: 351990468 })],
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
          assert.match(markdown, /actions\/workflows\/qa-advisory\.yml/);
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
  const markerHistory = previousRun({ startedAgo: 100, finishedAgo: 80 });
  const activeHistory = previousRun({ id: 98, startedAgo: 10, finishedAgo: 0, active: true });
  const markerArtifact = async (history: ReturnType<typeof previousRun>) => {
    const page = await history({
      path: markers,
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
    });
    assert.ok("artifacts" in page);
    const [marker] = page.artifacts;
    assert.ok(marker);
    return marker;
  };
  const originalMarker = await markerArtifact(markerHistory);
  const activeMarker = await markerArtifact(activeHistory);
  const shortAdmission = { artifacts: [originalMarker], total_count: 2 };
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
  await t.test("short admission pages require independent schedule history", async (t) => {
    const now = Date.now();
    t.mock.method(Date, "now", () => now);
    const previous = await markerHistory({
      path: "/actions/runs/99/attempts/1",
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
    });
    assert.ok("event" in previous);
    const old = { ...previous, created_at: earlier(102) };
    const current = {
      ...old,
      id: Number(env.GITHUB_RUN_ID),
      workflow_id: 380151323,
      created_at: earlier(1),
      updated_at: earlier(0),
      status: "in_progress",
      conclusion: null,
    };
    // Serve only the requested workflow and UTC creation dates. A run created
    // weeks ago can still occupy a runner or finish during this hour.
    const withSchedules = (
      runs: (typeof current | typeof old)[],
      page = shortAdmission,
      fallback?: GithubReader,
    ): GithubReader => {
      const { github } = simulateMarkerPages({ [markers]: [page, page] });
      return async (request) => {
        const { path } = request;
        if (path.startsWith("/actions/artifacts?")) {
          return github(request);
        }
        if (!path.includes("event=schedule")) {
          return (fallback ?? github)(request);
        }
        const query = new URLSearchParams(path.split("?")[1]);
        assert.equal(query.get("branch"), "main");
        const [first, last] = (query.get("created") ?? "").replace(/^>=/, "").split("..");
        assert.ok(first);
        const selected = runs.filter((run) => {
          const date = run.created_at.slice(0, 10);
          return (
            path.startsWith(`/actions/workflows/${run.workflow_id}/runs?`) &&
            first <= date &&
            (!last || date <= last)
          );
        });
        const size = Number(query.get("per_page"));
        const offset = (Number(query.get("page")) - 1) * size;
        return {
          total_count: selected.length,
          workflow_runs: selected.slice(offset, offset + size),
        };
      };
    };
    const empty = { artifacts: [], total_count: 1 };
    const check = (github: GithubReader) => validateFullIntegrationPreflight({ env, github });
    await t.test("old or missing receipts allow a verified idle schedule", async () => {
      assert.deepEqual(await check(withSchedules([current, old])), admitted);
      assert.deepEqual(await check(withSchedules([current, old], empty)), admitted);
      const cancelled = previousRun({ startedAgo: 100, finishedAgo: 80, conclusion: "cancelled" });
      const expired = withSchedules([current, { ...old, conclusion: "cancelled" }]);
      assert.deepEqual(
        await check((request) =>
          request.path.startsWith("/actions/runs/99/") ? cancelled(request) : expired(request),
        ),
        admitted,
      );
    });
    await t.test(
      "an active run on a later page of the old schedule still blocks setup",
      async (t) => {
        t.mock.method(Date, "now", () => Date.parse("2026-12-22T03:30:00Z"));
        const tick = { ...current, created_at: earlier(1), updated_at: earlier(0) };
        // Twelve days at the old cadence exceed the single-search limit.
        const history = Array.from({ length: 12 * 96 }, (_, i) => ({
          ...old,
          id: 1000 + i,
          created_at: earlier(23 * 24 * 60 + i * 15),
          updated_at: earlier(23 * 24 * 60 + i * 15 - 5),
        }));
        assert.deepEqual(await check(withSchedules([tick, ...history], empty)), admitted);
        const oldest = history.pop();
        assert.ok(oldest);
        const active = { ...oldest, status: "in_progress", conclusion: null };
        await assert.rejects(
          check(withSchedules([tick, ...history, active], empty)),
          /schedule-history: invalid-metadata/,
        );
      },
    );
    await t.test("a missing or inconsistent run cannot authorize a start", async () => {
      await assert.rejects(check(withSchedules([], empty)), /schedule-history: invalid-metadata/);
      for (const runs of [
        [old],
        [current],
        [current, old, old],
        [{ ...current, head_sha: "b".repeat(40) }, old],
        [{ ...current, run_attempt: 2 }, old],
        [{ ...current, head_repository: { id: 42 } }, old],
      ]) {
        await assert.rejects(check(withSchedules(runs)), /schedule-history: invalid-metadata/);
      }
    });
    await t.test("a partial run index cannot replace a partial receipt list", async () => {
      const complete = withSchedules([current, old]);
      const truncated: GithubReader = (request) =>
        request.path.startsWith(requestsIndex) && request.path.includes("event=schedule")
          ? Promise.resolve({ total_count: 2, workflow_runs: [current] })
          : complete(request);
      await assert.rejects(check(truncated), /schedule-history: invalid-metadata/);
    });
    await t.test("an unseen active or recently finished run blocks admission", async () => {
      const hidden = { ...old, id: 88, created_at: earlier(34 * 24 * 60), updated_at: earlier(5) };
      for (const run of [
        hidden,
        { ...hidden, status: "in_progress", conclusion: null },
        { ...hidden, workflow_id: current.workflow_id },
      ]) {
        await assert.rejects(
          check(withSchedules([current, old, run])),
          /schedule-history: invalid-metadata/,
        );
      }
    });
    await t.test("the first hour of a UTC day includes runs created after midnight", async (t) => {
      t.mock.method(Date, "now", () => Date.parse("2026-12-22T00:30:00Z"));
      const tick = { ...current, created_at: earlier(1), updated_at: earlier(0) };
      const recent = { ...old, created_at: earlier(20), updated_at: earlier(5) };
      await assert.rejects(
        check(withSchedules([tick, recent], empty)),
        /schedule-history: invalid-metadata/,
      );
    });
    await t.test("manual work and a changed main still prevent setup", async () => {
      const active = manualHistory([approved, preflight, job(matrixName, 6, null, null)]);
      assert.deepEqual(
        await check(withSchedules([current], empty, active)),
        skipped("active-full"),
      );
      const moved = fixtures([sha, sha, "b".repeat(40)]);
      assert.deepEqual(
        await check(withSchedules([current], empty, moved.github)),
        skipped("stale-event"),
      );
      assert.ok(moved.calls.includes("/environments/integration-main/deployment-branch-policies"));
    });
    await t.test(
      "a cancelled manual run keeps its confirmed admission before any lane starts",
      async () => {
        const confirmation = job("Confirm full admission marker", 8, 8);
        const cancelled = (steps: object[]) =>
          manualHistory([approved, { ...job("Execute / Dispatch Preflight", 9, 8), steps }], {
            active: false,
            finishedAgo: 7,
            result: { conclusion: "cancelled" },
          });
        const manual = cancelled([confirmation]);
        const visible = {
          ...originalMarker,
          created_at: earlier(8),
          workflow_run: { ...originalMarker.workflow_run, id: 97 },
        };
        const page = { total_count: 1, artifacts: [visible] };
        assert.deepEqual(await check(withSchedules([current], page, manual)), skipped("cooldown"));
        assert.deepEqual(await check(withSchedules([current], empty, manual)), skipped("cooldown"));
        const skippedStep = { ...confirmation, conclusion: "skipped" };
        assert.deepEqual(
          await check(withSchedules([current], empty, cancelled([skippedStep]))),
          admitted,
        );
      },
    );
  });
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
      const marker = await markerArtifact(previous);
      const page = { artifacts: [originalMarker, marker], total_count: 3 };
      const mainRef = "/git/ref/heads/main";
      const attempt = "/actions/runs/98/attempts/1";
      const jobList = attempt + "/jobs?per_page=100";
      const pageReads = [mainRef, markers, markers];
      const withPredecessor = (responses: Record<string, unknown[]> = {}) =>
        simulateMarkerPages({ [markers]: [page, page], ...responses }, previous);

      // The competing attempt is on an older SHA. Only its live suite and fresh
      // attempt status can justify a skip.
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
      const changed = { ...page, artifacts: [originalMarker, { ...marker, id: 200 }] };
      const cases: [string, Record<string, unknown[]>, string?][] = [
        ["a short page changes a marker", { [markers]: [page, changed] }],
        ["the declared total changes", { [markers]: [page, { ...page, total_count: 4 }] }],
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

  await t.test("a recovered retired index 404 cannot mask invalid manual history", (t) =>
    checkFailedRead(
      t,
      [
        main(),
        { total_count: 0, artifacts: [] },
        { total_count: 0, workflow_runs: [] },
        404,
        "malformed",
      ],
      "manual-history-invalid-metadata",
    ),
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
    [[main(), page, 503, "offline"], "attempt-retry-transport"],
    [[main(), page, run, { code: "ECONNRESET" }], "jobs-transport-connection-reset"],
    [[main(), page, run, { code: "UND_ERR_CONNECT_TIMEOUT" }], "jobs-transport-connect-timeout"],
    [[main(), page, run, { code: "CERT_HAS_EXPIRED" }], "jobs-transport-certificate-expired"],
    [[main(), page, run, { code: "synthetic-private-response" }], "jobs-transport"],
    [[main(), page, run, 503, { code: "ECONNRESET" }], "jobs-retry-transport-connection-reset"],
    [[main(), page, run, 503, 403], "jobs-retry-http-403"],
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
    [[503, 504], "request-failed-retry-http-504"],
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
    globalThis.fetch = async () => {
      const next = responses.shift();
      if (next === "offline") throw new Error(privateText);
      if (next?.code) throw new TypeError(privateText, { cause: { code: next.code } });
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
