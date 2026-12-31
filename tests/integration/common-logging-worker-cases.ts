import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createWorkerLogEmitter } from "../../apps/controller/src/logging.ts";
import { DeploymentTimings } from "../../apps/controller/src/worker/deployment-timing.ts";
import { occLogLine } from "../helpers/occ-log-line.ts";
import { captureLogs, logAt } from "./common-logging-output.ts";

export function registerWorkerCases(): void {
  test("deployment logs keep phase durations across wall clock corrections", (t) => {
    const output = captureLogs("occ-worker");
    const emit = createWorkerLogEmitter(output.logger);
    const workId = "agent_revision:rev_test:reconcile";
    const timings = new DeploymentTimings();
    let wall = Date.now();
    let elapsed = 0.25;
    t.mock.method(Date, "now", () => wall);
    t.mock.method(performance, "now", () => elapsed);

    // Both preparations round down separately, but their 30.75 ms total rounds up.
    timings.beginPass(workId);
    const first = timings.beginPreparation(workId);
    assert.ok(first);
    elapsed += 10.375;
    first.observeReadiness({ ready: false });
    first.finish();
    timings.completionFields(workId, false, () => elapsed);

    elapsed += 100.5;
    timings.beginPass(workId);
    const next = timings.beginPreparation(workId);
    assert.ok(next);
    wall -= 60_000;
    elapsed += 20.375;
    next.observeReadiness({ ready: true });
    next.finish();
    wall += 60_000;
    elapsed += 5.75;
    emit({
      event: "worker.completed",
      workId,
      operation: "agent_revision.reconcile",
      outcome: "success",
      ...timings.completionFields(workId, true, () => elapsed),
    });

    const line = logAt(output.lines, 0);
    assert.equal(line.durationMs, 26);
    assert.equal(line.prepareMs, 31);
    assert.equal(line.readinessWaitMs, 121);
    assert.equal(line.activationMs, 6);
    assert.equal(line.elapsedMs, elapsed);
  });

  test("worker emitter reports health at debug and failures at error", () => {
    const output = captureLogs("occ-worker", "debug");
    const emit = createWorkerLogEmitter(output.logger);

    emit({ event: "worker.health", pending: 0 });
    emit({
      event: "worker.completed",
      workId: "namespace:ns_test:reconcile:ready",
      attempt: 1,
      operation: "namespace.ensure",
      namespaceId: "ns_test",
      outcome: "success",
    });
    const deploymentCompletion = {
      event: "worker.completed",
      workId: "agent_revision:rev_test:reconcile",
      attempt: 1,
      operation: "agent_revision.reconcile",
      namespaceId: "ns_test",
      agentId: "agt_test",
      revisionId: "rev_test",
      result: "success",
      outcome: "success",
      code: "REVISION_ACTIVATED",
      durationMs: 125.25,
      deployPasses: 3,
      prepareMs: 450,
      channelPrepareMs: 320,
      channelWaitInstalledMs: 290,
      readinessWaitMs: 2100,
      activationMs: 80,
      elapsedMs: 2900.123456,
    };
    emit(deploymentCompletion);
    emit({
      event: "worker.error",
      code: "DEPENDENCY_UNAVAILABLE",
      method: "CreateSandbox",
      grpcStatus: 9,
      validationCategory: "PVC_ADMISSION_LABELS",
    });
    // A graceful shutdown that aborts a pass is no failure (finding 1040).
    emit({
      event: "worker.pass-interrupted",
      workId: "agent_revision:rev_test:reconcile",
      attempt: 1,
      operation: "agent_revision.reconcile",
      cause: "WorkerStopping",
    });

    assert.deepEqual(
      output.lines.map(({ event, severity }) => ({ event, severity })),
      [
        { event: "worker.health", severity: "DEBUG" },
        { event: "worker.completed", severity: "INFO" },
        { event: "worker.completed", severity: "INFO" },
        { event: "worker.error", severity: "ERROR" },
        { event: "worker.pass-interrupted", severity: "INFO" },
      ],
    );
    assert.equal(logAt(output.lines, -1).cause, "WorkerStopping");
    const failure = output.lines.find((line) => line.event === "worker.error");
    assert.ok(failure);
    assert.equal(failure.method, "CreateSandbox");
    assert.equal(failure.grpcStatus, 9);
    assert.equal(failure.validationCategory, "PVC_ADMISSION_LABELS");
    const completed = output.lines.find((line) => line.event === "worker.completed");
    assert.ok(completed);
    assert.equal(completed.workId, "namespace:ns_test:reconcile:ready");
    assert.equal(completed.attempt, 1);
    assert.equal(completed.operation, "namespace.ensure");
    // Deployment phase timing survives sanitization for operators and log queries.
    const deployed = output.lines.find(
      (line) => line.workId === "agent_revision:rev_test:reconcile",
    );
    assert.ok(deployed);
    assert.deepEqual(
      {
        durationMs: deployed.durationMs,
        deployPasses: deployed.deployPasses,
        prepareMs: deployed.prepareMs,
        channelPrepareMs: deployed.channelPrepareMs,
        channelWaitInstalledMs: deployed.channelWaitInstalledMs,
        readinessWaitMs: deployed.readinessWaitMs,
        activationMs: deployed.activationMs,
        elapsedMs: deployed.elapsedMs,
      },
      {
        durationMs: 125.25,
        deployPasses: 3,
        prepareMs: 450,
        channelPrepareMs: 320,
        channelWaitInstalledMs: 290,
        readinessWaitMs: 2100,
        activationMs: 80,
        elapsedMs: 2900.123456,
      },
    );

    for (const field of ["channelPrepareMs", "channelWaitInstalledMs"]) {
      emit({ ...deploymentCompletion, [field]: 0 });
      assert.equal(logAt(output.lines, -1)[field], 0);
      for (const invalid of [-1, "3", true, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        emit({ ...deploymentCompletion, [field]: invalid });
        assert.equal(Object.hasOwn(logAt(output.lines, -1), field), false);
      }
      emit({ event: "worker.compute-prepare-failed", [field]: 7 });
      assert.equal(Object.hasOwn(logAt(output.lines, -1), field), false);
    }

    // Work age advances on the monotonic clock and can retain sub-millisecond precision.
    for (const elapsedMs of [2900, 0, Number.MAX_SAFE_INTEGER]) {
      emit({ ...deploymentCompletion, elapsedMs });
      assert.equal(logAt(output.lines, -1).elapsedMs, elapsedMs);
      assert.equal(typeof logAt(output.lines, -1).elapsedMs, "number");
    }
    for (const elapsedMs of [-1, -0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      emit({ ...deploymentCompletion, elapsedMs });
      assert.equal(
        Object.hasOwn(logAt(output.lines, -1), "elapsedMs"),
        false,
        `elapsedMs: ${String(elapsedMs)}`,
      );
    }

    // Allowing fractional work ages must not allow fractional attempt or deployment counts.
    emit({ ...deploymentCompletion, attempt: 1.5, deployPasses: 3.5, stopYields: 1.5 });
    const fractionalCounts = logAt(output.lines, -1);
    assert.equal(Object.hasOwn(fractionalCounts, "attempt"), false);
    assert.equal(Object.hasOwn(fractionalCounts, "deployPasses"), false);
    assert.equal(Object.hasOwn(fractionalCounts, "stopYields"), false);
    assert.equal(fractionalCounts.elapsedMs, 2900.123456);
    assert.equal(fractionalCounts.durationMs, 125.25);
  });

  test("worker stop-yield counts survive local JSON logging on pending and completed passes", () => {
    const output = captureLogs("occ-worker");
    const emit = createWorkerLogEmitter(output.logger);

    // These are the completion shapes emitted when a predecessor drain yields,
    // then finishes. Keep the count visible after the production sanitizer runs.
    for (const [code, outcome, stopYields] of [
      ["PREDECESSOR_STOP_YIELDED", "pending", 1],
      ["REVISION_ACTIVATED", "success", 3],
    ] as const) {
      emit({
        event: "worker.completed",
        workId: "agent_revision:rev_test:reconcile",
        attempt: 1,
        operation: "agent_revision.reconcile",
        code,
        outcome,
        stopYields,
      });
    }
    assert.deepEqual(
      output.lines.map(({ code, outcome, stopYields }) => ({ code, outcome, stopYields })),
      [
        { code: "PREDECESSOR_STOP_YIELDED", outcome: "pending", stopYields: 1 },
        { code: "REVISION_ACTIVATED", outcome: "success", stopYields: 3 },
      ],
    );

    for (const stopYields of [0, 1, 3, Number.MAX_SAFE_INTEGER]) {
      emit({ event: "worker.completed", stopYields });
      assert.equal(logAt(output.lines, -1).stopYields, stopYields);
      assert.equal(typeof logAt(output.lines, -1).stopYields, "number");
    }
    for (const stopYields of [-1, "3", true, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      emit({ event: "worker.completed", stopYields });
      assert.equal(Object.hasOwn(logAt(output.lines, -1), "stopYields"), false);
    }
  });

  test("worker logs the committed predecessor stop time as a numeric timestamp", () => {
    const output = captureLogs("occ-worker");
    const emit = createWorkerLogEmitter(output.logger);
    const predecessorStoppingAtMs = 1_790_000_000_123;
    const completion = {
      event: "worker.completed",
      operation: "agent_revision.reconcile",
      code: "PREDECESSOR_STOP_YIELDED",
      outcome: "pending",
    };
    emit({ ...completion, predecessorStoppingAtMs });
    assert.equal(logAt(output.lines, -1).predecessorStoppingAtMs, predecessorStoppingAtMs);

    for (const invalid of [
      undefined,
      null,
      String(predecessorStoppingAtMs),
      true,
      { timestamp: predecessorStoppingAtMs },
      0,
      -1,
      predecessorStoppingAtMs + 0.5,
      NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      emit({ ...completion, predecessorStoppingAtMs: invalid });
      assert.equal(Object.hasOwn(logAt(output.lines, -1), "predecessorStoppingAtMs"), false);
    }
  });

  test("worker log preserves structured prepared Git issuance diagnostics and drops unsafe fields", () => {
    const output = captureLogs("occ-worker");
    const emit = createWorkerLogEmitter(output.logger);

    const kept = [
      {
        event: "worker.error",
        code: "PREPARED_GITHUB_ISSUANCE_DIAGNOSTIC",
        attemptId: randomUUID(),
        stage: "publication",
        firstFailureStage: "validation",
        errorClass: "validation-failed",
        httpStatus: 401,
        responseComplete: true,
        candidateIdentified: false,
        requestEndCalled: true,
        admissionCurrent: true,
        inBounds: true,
        stale: false,
        clockTolerance: true,
        validationKind: "reauthorization-required",
        validationCode: "authority-unavailable",
        publication: "unknown",
      },
    ];
    for (const event of kept) {
      emit(event);
      const line = logAt(output.lines, -1);
      for (const [key, value] of Object.entries(event)) {
        assert.equal(line[key], value, `${event.event} keeps ${key}`);
      }
    }

    // Free text, credential shapes, and invalid types never pass as diagnostic fields.
    const rejected: ReadonlyArray<readonly [field: string, value: unknown]> = [
      ["httpStatus", "401"],
      ["httpStatus", 99],
      ["httpStatus", 600],
      ["responseComplete", "true"],
      ["candidateIdentified", "sentinel-secret"],
      ["requestEndCalled", 1],
      ["firstFailureStage", "sentinel private message"],
      ["validationCode", "sentinel private message"],
      ["validationCode", "sk-proj-abcdefghijklmnopqrstuvwx"],
      ["validationCode", `r${"x".repeat(64)}`],
    ];
    for (const [key, value] of rejected) {
      emit({ event: "worker.error", code: "PREPARED_GITHUB_ISSUANCE_DIAGNOSTIC", [key]: value });
      assert.equal(Object.hasOwn(logAt(output.lines, -1), key), false, `${key}: ${String(value)}`);
    }
  });
}

export function registerBootstrapAttemptCase(): void {
  test("a bootstrap attempt keeps OCC-assigned IDs only in their own format", () => {
    // The IDs a failed bootstrap names (finding 2246): the Installation and the administrator
    // Principal and service Principal OCC assigns for it.
    const ids = {
      installationId: `ins_${randomUUID()}`,
      principalId: `prn_${randomUUID()}`,
      servicePrincipalId: `spn_${randomUUID()}`,
    };
    const failed = (attempt: Readonly<Record<string, unknown>>) =>
      occLogLine({ event: "installation.bootstrap-failed", code: "X", attempt }).attempt;
    const attempt = { ...ids, authAccountId: "abc123", serviceKeyId: "key123" };
    assert.deepEqual(failed(attempt), attempt);

    const rejected: ReadonlyArray<readonly [field: keyof typeof ids, value: unknown]> = [
      ["installationId", "ins_production"],
      ["installationId", ids.principalId],
      ["installationId", ids.installationId.toUpperCase()],
      ["installationId", `${ids.installationId}\n`],
      ["installationId", 7],
      ["principalId", "prn_admin"],
      ["principalId", ids.servicePrincipalId],
      ["principalId", `${ids.principalId}-extra`],
      ["servicePrincipalId", "spn_bootstrap"],
      ["servicePrincipalId", ids.installationId],
    ];
    for (const [key, value] of rejected) {
      const { [key]: _dropped, ...kept } = attempt;
      assert.deepEqual(
        failed({ ...attempt, [key]: value }),
        kept,
        `${key}: ${JSON.stringify(value)}`,
      );
    }
  });
}
