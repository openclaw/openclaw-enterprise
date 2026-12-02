import { setTimeout as delay } from "node:timers/promises";

import { checkCodexWorkspaceFile, readCodexWorkspaceFile } from "./agents.ts";
import { log, type SmokeStep } from "./process.ts";
import type { SmokeAgent, SmokeStack } from "./setup.ts";

const initialDeploy = "channel-proxy-initial-deploy";
const moveDeploy = "channel-proxy-move-deploy";
type ObservedDeployment = typeof initialDeploy | typeof moveDeploy;
type WorkspaceTarget = { agent: Pick<SmokeAgent, "id">; savedEdit: string };
const postReadAttempts = 3;
const maxReportedNumber = 2_147_483_647;

type ReadCounts = { confirmed: number; unconfirmed: number; mismatch: number };
type PhaseSamples = {
  during: ReadCounts;
  after: ReadCounts;
  lastMatchMs: number;
  firstUnconfirmedMs: number;
  nextMatchMs: number;
};
type PeerCheck = {
  outcome: keyof ReadCounts | "failed";
  withinAction: boolean;
  completedMs: number;
};
export type WorkspaceReadSummary = Partial<Record<ObservedDeployment, PhaseSamples | string>> & {
  peer?: string | { read: PeerCheck | undefined; save: PeerCheck | undefined; after: string };
};

function reported(value: number) {
  return value === maxReportedNumber ? `≥${value}` : String(value);
}

function recoverySample({ lastMatchMs, firstUnconfirmedMs, nextMatchMs }: PhaseSamples) {
  if (firstUnconfirmedMs < 0) {
    return "No unconfirmed read observed.";
  }
  const last =
    lastMatchMs < 0 ? "the baseline before timing began" : `at ${reported(lastMatchMs)} ms`;
  const first = `The previous match was ${last}. The first unconfirmed read finished at ${reported(firstUnconfirmedMs)} ms.`;
  if (nextMatchMs < 0) {
    return `${first} No later match observed.`;
  }
  const interval =
    firstUnconfirmedMs === maxReportedNumber || nextMatchMs === maxReportedNumber
      ? "unavailable (offset capped)"
      : `${nextMatchMs - firstUnconfirmedMs} ms`;
  return `${first} The next match finished at ${reported(nextMatchMs)} ms (interval ${interval}).`;
}

function peerCheck(check?: PeerCheck) {
  if (!check) {
    return "not attempted";
  }
  const when = check.withinAction ? "during move" : "after move (late)";
  return `${check.outcome} ${when} at ${reported(check.completedMs)} ms`;
}

export function workspaceReadSummaryLines(summary: WorkspaceReadSummary) {
  const rows: string[] = [];
  const details: string[] = [];
  for (const [phase, label] of [
    [initialDeploy, "Joint deployment"],
    [moveDeploy, "Solo move"],
  ] as const) {
    const samples = summary[phase];
    if (!samples || typeof samples === "string") {
      details.push(`- A (${label}) — ${samples ?? "not observed"}`);
      continue;
    }
    for (const [when, counts] of [
      ["During", samples.during],
      ["After", samples.after],
    ] as const) {
      rows.push(
        `| ${label} | ${when} | ${reported(counts.confirmed)} | ${reported(counts.unconfirmed)} | ${reported(counts.mismatch)} |`,
      );
    }
    details.push(`- A (${label}) — baseline confirmed. ${recoverySample(samples)}`);
  }
  const peer = summary.peer;
  const peerDetail =
    peer && typeof peer !== "string"
      ? `baseline confirmed. Read ${peerCheck(peer.read)}. Save and readback ${peerCheck(peer.save)}. Post-move read ${peer.after}.`
      : (peer ?? "not observed");
  const lines = ["#### Workspace read samples", ""];
  if (rows.length) {
    lines.push(
      "| Agent A | Read started | Confirmed | Unconfirmed | Mismatched |",
      "| --- | --- | ---: | ---: | ---: |",
      ...rows,
      "",
      "Times show when each check finished, measured from the start of sampling for that deployment. The gap between samples cannot establish continuous downtime.",
      "",
    );
  }
  return [...lines, ...details, `- B (A's move) — ${peerDetail}`];
}

export function observeChannelProxyWorkspaceReads(
  smokeStep: SmokeStep,
  stack: Pick<SmokeStack, "api" | "namespaceId">,
  target: WorkspaceTarget,
  peer: WorkspaceTarget & { replacementEdit: string },
  { intervalMs = 2_000, report = log } = {},
) {
  const completed = new Set<ObservedDeployment>();
  const summary: WorkspaceReadSummary = {};
  const read = async ({ agent, savedEdit }: WorkspaceTarget) => {
    const outcome = await readCodexWorkspaceFile(stack, agent, savedEdit);
    return outcome === "malformed" ? "mismatch" : outcome;
  };
  async function observe<T>(phase: ObservedDeployment, operation: () => T | PromiseLike<T>) {
    const baseline = await read(target);
    if (baseline !== "confirmed") {
      summary[phase] = `baseline ${baseline}, deployment not started`;
      throw new Error(`${phase}: workspace read baseline ${baseline}`);
    }
    if (phase === moveDeploy) {
      // This edit was written before the paired deployment.
      const peerBaseline = await read(peer);
      if (peerBaseline !== "confirmed") {
        summary[phase] = "baseline confirmed, deployment not started";
        summary.peer = `baseline ${peerBaseline}, deployment not started`;
        throw new Error(`${phase}: peer workspace read baseline ${peerBaseline}`);
      }
    }
    const started = performance.now();
    const elapsed = () => Math.min(Math.round(performance.now() - started), maxReportedNumber);
    const during = { confirmed: 0, unconfirmed: 0, mismatch: 0 };
    const after = { confirmed: 0, unconfirmed: 0, mismatch: 0 };
    // A missing observation has no completion offset.
    let lastMatchMs = -1;
    let firstUnconfirmedReadCompletedMs = -1;
    let firstConfirmedAfterUnconfirmedReadCompletedMs = -1;
    async function sample(counts: typeof during) {
      const outcome = await read(target);
      const completedMs = elapsed();
      counts[outcome] = Math.min(counts[outcome] + 1, maxReportedNumber);
      if (outcome === "confirmed" && firstUnconfirmedReadCompletedMs < 0) {
        lastMatchMs = completedMs;
      }
      if (outcome === "unconfirmed" && firstUnconfirmedReadCompletedMs < 0) {
        firstUnconfirmedReadCompletedMs = completedMs;
      }
      if (
        outcome === "confirmed" &&
        firstUnconfirmedReadCompletedMs >= 0 &&
        firstConfirmedAfterUnconfirmedReadCompletedMs < 0
      ) {
        firstConfirmedAfterUnconfirmedReadCompletedMs = completedMs;
      }
      return outcome;
    }

    const stop = new AbortController();
    let peerSave:
      | {
          outcome: "confirmed-inside-action" | "confirmed-late" | "failed";
          withinAction: boolean;
          completedMs: number;
        }
      | undefined;
    async function samplePeer() {
      const outcome = await read(peer).catch(() => "unconfirmed" as const);
      const sample = { outcome, withinAction: !stop.signal.aborted, completedMs: elapsed() };
      if (sample.outcome === "confirmed" && sample.withinAction) {
        const saved = await checkCodexWorkspaceFile(stack, peer.agent, peer.replacementEdit, {
          write: true,
        }).then(
          () => true,
          () => false,
        );
        const withinAction = !stop.signal.aborted;
        const completion = withinAction ? "confirmed-inside-action" : "confirmed-late";
        peerSave = { outcome: saved ? completion : "failed", withinAction, completedMs: elapsed() };
      }
      return sample;
    }
    let peerSampling: ReturnType<typeof samplePeer> | undefined;
    let peerDuring: Awaited<ReturnType<typeof samplePeer>> | undefined;
    let peerAfter: Awaited<ReturnType<typeof read>> | "not-attempted" = "not-attempted";
    async function sampleDuringAction() {
      while (!stop.signal.aborted) {
        // Count a read by when it starts, even if the response arrives after the action.
        const outcome = await sample(during);
        if (
          phase === moveDeploy &&
          outcome === "unconfirmed" &&
          !stop.signal.aborted &&
          peerSampling === undefined
        ) {
          // Keep sampling A while B is checked and, when eligible, saved once.
          peerSampling = samplePeer();
        }
        // Stop the cadence timer promptly. The API client bounds each in-flight read.
        await delay(intervalMs, undefined, { signal: stop.signal }).catch(() => {});
      }
    }
    let sampling: Promise<void | { error: unknown }> | undefined;
    try {
      // Keep reads before and after the action outside its existing timing row.
      const result = await smokeStep(phase, async () => {
        try {
          const action = operation();
          sampling = sampleDuringAction().catch((error: unknown) => ({ error }));
          return await action;
        } finally {
          stop.abort();
        }
      }).finally(async () => {
        await sampling;
        peerDuring = await peerSampling;
      });
      const samplingFailure = await sampling;
      if (samplingFailure) {
        throw samplingFailure.error;
      }

      for (let attempt = 1; attempt <= postReadAttempts; attempt += 1) {
        if ((await sample(after)) !== "unconfirmed") {
          break;
        }
        if (attempt < postReadAttempts) {
          await delay(intervalMs);
        }
      }
      if (phase === moveDeploy) {
        peerAfter = await read({
          agent: peer.agent,
          savedEdit: peerSave ? peer.replacementEdit : peer.savedEdit,
        });
      }
      if (during.mismatch > 0 || after.mismatch > 0) {
        throw new Error(`${phase}: workspace read did not match the saved edit`);
      }
      if (after.confirmed === 0) {
        throw new Error(`${phase}: workspace read after deployment could not be confirmed`);
      }
      if (peerDuring && peerDuring.outcome !== "confirmed") {
        throw new Error(`${phase}: peer workspace read during sample ${peerDuring.outcome}`);
      }
      if (peerSave?.outcome === "failed") {
        throw new Error(`${phase}: peer workspace save and readback could not be confirmed`);
      }
      if (phase === moveDeploy && peerAfter !== "confirmed") {
        throw new Error(`${phase}: peer workspace read after deployment ${peerAfter}`);
      }
      completed.add(phase);
      return result;
    } finally {
      try {
        summary[phase] = {
          during,
          after,
          lastMatchMs,
          firstUnconfirmedMs: firstUnconfirmedReadCompletedMs,
          nextMatchMs: firstConfirmedAfterUnconfirmedReadCompletedMs,
        };
        if (phase === moveDeploy) {
          summary.peer = {
            read: peerDuring,
            save: peerSave && {
              ...peerSave,
              outcome: peerSave.outcome === "failed" ? "failed" : "confirmed",
            },
            after: peerAfter === "not-attempted" ? "not attempted" : peerAfter,
          };
        }
        report(
          `${phase} workspace reads baselineConfirmed=1 duringConfirmed=${during.confirmed} ` +
            `duringUnconfirmed=${during.unconfirmed} duringMismatch=${during.mismatch} ` +
            `afterConfirmed=${after.confirmed} afterUnconfirmed=${after.unconfirmed} ` +
            `afterMismatch=${after.mismatch} firstUnconfirmedReadCompletedMs=${firstUnconfirmedReadCompletedMs} ` +
            `firstConfirmedAfterUnconfirmedReadCompletedMs=${firstConfirmedAfterUnconfirmedReadCompletedMs}`,
        );
        if (phase === moveDeploy) {
          const duringOutcome = peerDuring
            ? `${peerDuring.outcome}-${peerDuring.withinAction ? "inside-action" : "late"}`
            : "not-attempted";
          report(
            `${phase} peer file check baselineConfirmed=1 during=${duringOutcome} after=${peerAfter} ` +
              `peerReadCompletedMs=${peerDuring?.completedMs ?? -1}`,
          );
          report(
            `${phase} peer save check save=${peerSave?.outcome ?? "not-attempted"} ` +
              `peerSaveCompletedMs=${peerSave?.completedMs ?? -1}`,
          );
        }
      } catch {
        // Keep any deployment failure as the primary outcome.
      }
    }
  }
  const step: SmokeStep = (phase, operation) => {
    if (phase === initialDeploy || phase === moveDeploy) {
      return observe(phase, operation);
    }
    return smokeStep(phase, operation);
  };
  return {
    step,
    summary,
    assertComplete() {
      if (!completed.has(initialDeploy) || !completed.has(moveDeploy)) {
        throw new Error("Channel proxy deployment workspace reads did not exercise both phases");
      }
    },
  };
}
