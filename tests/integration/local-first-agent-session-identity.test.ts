import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { nativeFirstAgentProofDiagnostic } from "../../scripts/ci/reporter.ts";
import {
  nativePlacementReadRetryable,
  nativeWorkerSessionPlacement,
} from "../helpers/local-first-agent-native-placement.ts";
import {
  collectNativeWorkerFailure,
  nativeWorkerTurnObservation,
} from "../helpers/local-first-agent-native.mjs";

// Exercise the same self-contained function after serialization into a controller.
const placementFromDescription = runInNewContext(
  `(${nativeWorkerSessionPlacement.toString()})`,
) as typeof nativeWorkerSessionPlacement;
const session = { key: "agent:main:identity-proof", sessionId: "owned-session" };
const ownedPlacement = { state: "active", environmentId: "owned-environment" };

test("only a verified startup session can tolerate a short gap in Gateway reads", () => {
  const retry = runInNewContext(
    `(${nativePlacementReadRetryable.toString()})`,
  ) as typeof nativePlacementReadRetryable;
  const canReadAgain = (
    error: unknown,
    correlated: boolean,
    placementState: unknown,
    consecutiveFailures: number,
  ) =>
    retry(error, correlated, {
      placementState,
      consecutiveFailures,
      proofError: nativeWorkerTurnObservation({
        error,
        historyLookup: undefined,
        messages: undefined,
        outcome: undefined,
        runId: undefined,
      }).proofError,
    });
  const unavailable = { code: "UNAVAILABLE", message: "worker unavailable" };
  for (const state of ["syncing", "provisioning", "requested", "starting"]) {
    for (const failures of [1, 2, 3]) {
      assert.equal(canReadAgain(unavailable, true, state, failures), true, state);
    }
    assert.equal(canReadAgain(unavailable, true, state, 4), false);
    assert.equal(canReadAgain(unavailable, false, state, 1), false);
  }
  for (const state of [
    undefined,
    "active",
    "failed",
    "reclaimed",
    "local",
    "draining",
    "reconciling",
  ]) {
    assert.equal(canReadAgain(unavailable, true, state, 1), false);
  }
  for (const error of [
    { code: "FORBIDDEN" },
    { code: "UNAUTHORIZED" },
    { code: "CLIENT_TIMEOUT" },
    { ...unavailable, details: { code: "OPERATOR_ACCESS_UNAVAILABLE" } },
    {
      ...unavailable,
      message: "Error: Session model catalog is unavailable; refresh and try again.",
    },
    { ...unavailable, message: "Native runtime credential is unavailable" },
    { ...unavailable, message: "HTTP 403" },
    { ...unavailable, message: "permission denied" },
    { ...unavailable, message: "Forbidden" },
    { ...unavailable, message: "Session identity mismatch" },
    { ...unavailable, message: "Missing credentials" },
    { ...unavailable, message: "Invalid API key" },
    {
      ...unavailable,
      message: "Error: Session repository binding changed while preparing its description",
    },
  ]) {
    assert.equal(canReadAgain(error, true, "provisioning", 1), false);
  }
});

test("native model failure reports only the bounded Credential Proxy refusal", () => {
  const project = (stage: string, audit: object) => {
    const diagnostic = nativeFirstAgentProofDiagnostic(stage, {
      credentialProxyAudit: "unsupported-operation",
      credentialProxyRule: 6,
      requestId: "private-fixture-request",
      ...audit,
    });
    assert.ok(diagnostic && "worker" in diagnostic);
    return diagnostic.worker;
  };
  assert.deepEqual(project("model-outcome", {}), {
    credentialProxyAudit: "unsupported-operation",
    credentialProxyRule: 6,
  });
  assert.deepEqual(project("model-outcome", { credentialProxyRule: "private-fixture" }), {
    credentialProxyAudit: "unsupported-operation",
  });
  assert.deepEqual(project("model-outcome", { credentialProxyRule: 256 }), {
    credentialProxyAudit: "unsupported-operation",
  });
  assert.deepEqual(project("model-outcome", { credentialProxyAudit: "ambiguous" }), {
    credentialProxyAudit: "ambiguous",
  });
  assert.deepEqual(project("model-history", {}), {});
});

test("native placement capture rejects foreign or missing identity before reading placement", () => {
  for (const sessionId of ["foreign-session", undefined]) {
    for (const initial of [undefined, ownedPlacement]) {
      let captured = initial;
      let placementReads = 0;
      const description = {
        session: {
          sessionId,
          get placement() {
            placementReads++;
            return { state: "failed", environmentId: "foreign-environment" };
          },
        },
      };

      // Assignment must not replace an earlier verified owner when identity fails.
      assert.throws(() => {
        captured = placementFromDescription(description, session.sessionId);
      }, /session identity mismatch/);
      assert.equal(placementReads, 0);
      assert.equal(captured, initial);
    }
  }
});

test("native placement capture preserves owned failure and later fresh diagnostics", async () => {
  const failedPlacement = {
    state: "failed",
    environmentId: "failed-environment",
    terminalReason: "Device worker bundle installation failed: gateway returned 403",
  };
  for (const refresh of ["foreign", "owned"] as const) {
    const environmentReads: string[] = [];
    const captured = placementFromDescription(
      { session: { sessionId: session.sessionId, placement: failedPlacement } },
      session.sessionId,
    );
    assert.equal(captured, failedPlacement);
    const worker = await collectNativeWorkerFailure({
      session,
      lastPlacement: captured,
      expectedNodeId: "owned-node",
      elapsedMs: 1,
      runId: undefined,
      outcome: undefined,
      error: undefined,
      request: async (method: string, params: { environmentId?: string }) => {
        if (method === "sessions.describe") {
          return {
            session: {
              sessionId: refresh === "owned" ? session.sessionId : "foreign-session",
              placement: ownedPlacement,
            },
          };
        }
        if (method === "environments.status") {
          environmentReads.push(params.environmentId!);
          return { id: params.environmentId };
        }
        assert.equal(method, "node.list");
        return { nodes: [] };
      },
    });

    // A foreign refresh retains the verified failure; an owned refresh supersedes it.
    assert.deepEqual(environmentReads, [
      refresh === "owned" ? "owned-environment" : "failed-environment",
    ]);
    assert.equal(worker.placementLookup, refresh === "owned" ? "fresh" : "fallback");
    assert.equal(worker.placementState, refresh === "owned" ? "active" : "failed");
    if (refresh === "foreign") {
      assert.equal(worker.terminalReason, "bundle-http-403");
    }
  }
});

test("the native placement failure receipt distinguishes Gateway queue and catalog errors", async () => {
  const stage = "required-placement-describe-rejected";
  const catalog = "Error: Session model catalog is unavailable; refresh and try again.";
  const timeout = {
    code: "UNAVAILABLE",
    retryable: true,
    details: { reason: "request-start-timeout", private: "private-fixture" },
    message: "private-fixture",
  };
  const reportedReason = (worker: object): unknown => {
    const diagnostic = nativeFirstAgentProofDiagnostic(stage, worker);
    assert.ok(diagnostic && "worker" in diagnostic);
    assert.doesNotMatch(JSON.stringify(diagnostic), /private-fixture/);
    return "placementReadFailure" in diagnostic.worker
      ? diagnostic.worker.placementReadFailure
      : undefined;
  };
  for (const [error, correlated, expected] of [
    [timeout, true, "request-start-timeout"],
    [{ code: "UNAVAILABLE", message: catalog }, true, "session-model-catalog-unavailable"],
    [{ ...timeout, retryable: false }, true, "other"],
    [{ ...timeout, details: { reason: "private-fixture" } }, true, "other"],
    [{ code: "UNAVAILABLE", message: catalog + " private-fixture" }, true, "other"],
    [{ ...timeout, code: "FORBIDDEN" }, true, undefined],
    [timeout, false, undefined],
  ] as const) {
    assert.equal(nativePlacementReadRetryable(error, correlated), false);
    const worker = await collectNativeWorkerFailure({
      session: undefined,
      lastPlacement: undefined,
      expectedNodeId: undefined,
      elapsedMs: 1,
      runId: undefined,
      outcome: undefined,
      error,
      placementReadResponse: correlated,
      request: async () => ({ nodes: [] }),
    });
    assert.equal(reportedReason(worker), expected);
  }
  assert.equal(reportedReason({ placementReadFailure: "private-fixture" }), "other");
});
