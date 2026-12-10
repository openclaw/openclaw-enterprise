import { appendFileSync, writeFileSync } from "node:fs";

type Stamp = bigint | null;
type StepOutcome = "success" | "failure" | "skipped" | "cancelled" | "missing";
type Phase<Outcome> = { elapsedMs: number | null; outcome: Outcome };

function elapsed(start: Stamp, stop: Stamp): number | null {
  return start === null || stop === null ? null : Number((stop - start) / 1_000_000n);
}

function measuredPhase(start: Stamp, stop: Stamp): Phase<"measured" | "missing"> {
  const elapsedMs = elapsed(start, stop);
  return { elapsedMs, outcome: elapsedMs === null ? "missing" : "measured" };
}

function stepOutcome(value: string | undefined): StepOutcome {
  switch (value) {
    case "success":
    case "failure":
    case "cancelled":
    case "skipped":
      return value;
    default:
      return "missing";
  }
}

function stepPhase(start: Stamp, stop: Stamp, value: string | undefined): Phase<StepOutcome> {
  const outcome = stepOutcome(value);
  const ran = outcome !== "skipped" && outcome !== "missing";
  return { elapsedMs: ran ? elapsed(start, stop) : null, outcome };
}

function identity(value: string | undefined, pattern: RegExp): string | null {
  return value !== undefined && pattern.test(value) ? value : null;
}

function summarize(env: NodeJS.ProcessEnv, end: bigint): void {
  let previous: Stamp = null;
  function checkpoint(value: string | undefined): Stamp {
    if (value === undefined || !/^[1-9][0-9]{0,19}$/.test(value)) {
      return null;
    }
    const stamp = BigInt(value);
    if (stamp > end || (previous !== null && stamp < previous)) {
      return null;
    }
    previous = stamp;
    return stamp;
  }

  const entry = checkpoint(env.QA_ENTRY_NS);
  const run = checkpoint(env.QA_RUN_NS);
  const cleanup = checkpoint(env.QA_CLEANUP_NS);
  const cleanupEnd = checkpoint(env.QA_CLEANUP_END_NS);
  const phases = {
    setup: stepPhase(entry, run, env.QA_SETUP_OUTCOME),
    run: stepPhase(run, cleanup, env.QA_RUN_OUTCOME),
    cleanup: stepPhase(cleanup, cleanupEnd, env.QA_CLEANUP_OUTCOME),
    retention: measuredPhase(cleanupEnd, end),
  };
  const elapsedMs = elapsed(entry, end);
  const measuredMs = Object.values(phases).reduce((sum, phase) => sum + (phase.elapsedMs ?? 0), 0);
  const lane = identity(
    env.QA_LANE,
    /^(qa-matrix|dev-up-k3d|dev-up-podman|gateway-routing|openshell)$/,
  );
  // The browser job has no strategy. Every matrix replica needs its own index.
  const index = identity(
    env.QA_JOB_INDEX || (lane === "gateway-routing" ? "0" : undefined),
    /^(0|[1-9][0-9]{0,2})$/,
  );
  const source = {
    runId: identity(env.GITHUB_RUN_ID, /^[1-9][0-9]{0,19}$/),
    attempt: identity(env.GITHUB_RUN_ATTEMPT, /^[1-9][0-9]{0,9}$/),
    sha: identity(env.GITHUB_SHA, /^[0-9a-f]{40}$/),
    job: identity(env.GITHUB_JOB, /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/),
    jobIndex: index === null ? null : Number(index),
    lane,
    selection: identity(env.QA_SELECTION, /^(advisory|full|focused)$/),
  };
  const verification = stepOutcome(env.QA_VERIFY_OUTCOME);
  const actionOutcome = stepOutcome(env.QA_ACTION_OUTCOME);
  const outcomes = [
    phases.setup.outcome,
    phases.run.outcome,
    phases.cleanup.outcome,
    actionOutcome,
  ];
  if (source.selection === "advisory") {
    outcomes.push(verification);
  }
  const complete =
    Object.values(source).every((value) => value !== null) &&
    Object.values(phases).every((phase) => phase.elapsedMs !== null) &&
    !outcomes.includes("missing") &&
    !outcomes.includes("skipped");
  // Missing measurements must never erase an observed failure.
  const result = outcomes.includes("failure")
    ? "failure"
    : outcomes.includes("cancelled")
      ? "cancelled"
      : complete
        ? "success"
        : "incomplete";
  const receipt = {
    ...source,
    complete,
    result,
    actionOutcome,
    verification,
    elapsedMs,
    residualMs: elapsedMs === null ? null : elapsedMs - measuredMs,
    phases,
  };

  const summary = env.GITHUB_STEP_SUMMARY;
  if (!summary) {
    process.exitCode = 1;
    return;
  }
  const json = JSON.stringify(receipt, null, 2);
  appendFileSync(summary, "### QA phase timing\n\n```json\n" + json + "\n```\n");
  if (process.argv[3]) {
    writeFileSync(process.argv[3], json + "\n", { flag: "wx" });
  }
  // Publish incomplete evidence for diagnosis, but never turn it into a passing job.
  if (source.selection === "advisory" && result !== "success") {
    process.exitCode = 1;
  }
}

const command = process.argv[2];
const now = process.hrtime.bigint();
if (command === "summarize") {
  summarize(process.env, now);
} else if (command === "run-start") {
  process.stdout.write(`ns=${now}\nsetup=${stepOutcome(process.env.QA_SETUP_OUTCOME)}\n`);
} else if (command === "mark") {
  process.stdout.write(`ns=${now}\n`);
} else {
  process.exitCode = 1;
}
