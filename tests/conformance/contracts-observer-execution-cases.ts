import assert from "node:assert/strict";
import test from "node:test";

import {
  ObserverExecutorFailure,
  type ObserverExecutorFailureKind,
  type ObserverExecutorFailurePhase,
} from "../../packages/contracts/src/index.ts";

const phases: readonly ObserverExecutorFailurePhase[] = [
  "target_resolution",
  "observer_creation",
  "observer_creation_reconciliation",
  "readiness",
  "observation",
  "cleanup",
];

const kinds: readonly ObserverExecutorFailureKind[] = ["unavailable", "refused"];

export function registerObserverExecutionContractCases(): void {
  test("observer executor failures expose only stable phase-aware classifications", () => {
    for (const phase of phases) {
      for (const kind of kinds) {
        const failure = new ObserverExecutorFailure({
          phase,
          kind,
          code: "OBSERVER_BACKEND_EFFECT_FAILED",
        });
        assert.equal(failure.name, "ObserverExecutorFailure");
        assert.equal(failure.message, "Observer executor effect failed.");
        assert.equal(failure.phase, phase);
        assert.equal(failure.kind, kind);
        assert.equal(failure.code, "OBSERVER_BACKEND_EFFECT_FAILED");
        assert.deepEqual(Object.keys(failure).sort(), ["code", "kind", "name", "phase"]);
      }
    }
  });

  test("observer executor failure codes are closed safe identifiers", () => {
    for (const code of ["", "contains space", "lowercase", "A".repeat(201)]) {
      assert.throws(
        () =>
          new ObserverExecutorFailure({
            phase: "observation",
            kind: "unavailable",
            code,
          }),
        /code/i,
        code,
      );
    }
  });
}
