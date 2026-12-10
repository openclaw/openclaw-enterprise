import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { isCodexModelProbeExit } from "./qa-agent-deployment.ts";
import { redactQaError } from "./qa-secrets.ts";

export function createQaReport(path, metadata) {
  const outcomes = [];
  let writing = Promise.resolve();
  function save() {
    const snapshot = JSON.stringify({ ...metadata, outcomes }, null, 2) + "\n";
    // Workers finish independently. Serialize immutable snapshots and publish
    // each complete file atomically so observers never see partial JSON. A
    // failed write is reported only to its own caller; later snapshots still run.
    writing = writing
      .catch(() => {})
      .then(async () => {
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
          await writeFile(temporary, snapshot, { mode: 0o600, flag: "wx" });
          await rename(temporary, path);
        } finally {
          await rm(temporary, { force: true });
        }
      });
    return writing;
  }
  async function stage(parent, cell, name, work, scenario, trace) {
    let value;
    await parent.test(name, { timeout: 1_800_000 }, async () => {
      const start = performance.now();
      const outcome = {
        cell,
        ...(scenario ? { scenario } : {}),
        ...(trace ? { path: trace.path } : {}),
        stage: name,
        startedAt: new Date().toISOString(),
      };
      try {
        value = await work();
        if (trace) {
          // Store only the Agent IDs. The work result can include credentials.
          outcome.agentIds = trace.agentIds(value);
        }
        outcome.outcome = "passed";
      } catch (thrown) {
        // A replacement error when the original's text can't be redacted in place.
        const error = redactQaError(thrown);
        // A thrown non-Error (a string, undefined) still gets a reason.
        const reason = String(error?.message ?? error);
        outcome.outcome = /blocked by/.test(reason) ? "blocked" : "failed";
        if (
          name === "preset deployment and supported authentication" &&
          outcome.outcome === "failed" &&
          isCodexModelProbeExit(thrown)
        ) {
          outcome.codexModelProbeExitedNonzero = true;
        }
        outcome.reason = reason;
        throw error;
      } finally {
        outcome.durationMs = Math.round(performance.now() - start);
        outcomes.push(outcome);
        await save();
      }
    });
    return value;
  }
  return { stage, save };
}
