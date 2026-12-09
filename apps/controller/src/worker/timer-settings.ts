// The worker process's numeric environment settings, and the bound for those that feed
// Node.js timers.

import { isPositiveSafeInteger, MAX_TIMER_DELAY_MS } from "@openclaw-enterprise/utils";

/**
 * A positive integer number of milliseconds that a Node.js timer can wait for. A longer delay
 * fires after 1 ms: a claim-lapse timer would abort every claim and the poll loop would spin
 * (finding 2303). The chart's worker timing validator uses the same bound.
 */
export function timerDelayMs(value: number, name: string): number {
  if (!isPositiveSafeInteger(value)) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  if (value > MAX_TIMER_DELAY_MS) {
    throw new Error(`${name} must be at most ${MAX_TIMER_DELAY_MS} milliseconds.`);
  }
  return value;
}

/**
 * The most passes one worker runs at once. Each pass above the first adds three connections to
 * the worker's database pool limit and its own Compute requests; Helm `worker.concurrency`
 * validation will use the same bound once added in step 3.
 */
export const MAX_WORKER_CONCURRENCY = 8;

/** How many claimed passes a worker may run at once: an integer from 1 to the bound above. */
export function workerConcurrency(value: number, name: string): number {
  if (!isPositiveSafeInteger(value) || value > MAX_WORKER_CONCURRENCY) {
    throw new Error(`${name} must be an integer from 1 to ${MAX_WORKER_CONCURRENCY}.`);
  }
  return value;
}

/**
 * Single policy check for mode-gated multi-slot execution. Startup calls it before opening
 * PostgreSQL so invalid production configuration fails fast; the worker constructor calls the
 * same check for direct callers.
 * TODO(RFC-20261208-worker-claim-slots): Remove this production refusal in step 3 once the
 * bundled-Driver audit, live production qualification (AC-8/AC-9), and Helm `worker.concurrency`
 * validation complete.
 */
export function assertSupportedWorkerConcurrency(
  mode: "development" | "production",
  concurrency: number,
): void {
  if (mode === "production" && concurrency > 1) {
    throw new Error("OCC_WORKER_CONCURRENCY above 1 is unsupported in production mode.");
  }
}

/** A positive safe integer from the environment, or `fallback` when the variable is unset. */
function positiveEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !isPositiveSafeInteger(value)) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return value;
}

/** Like `positiveEnvironment`, for a variable whose value a Node.js timer waits for. */
function timerEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
): number {
  return timerDelayMs(positiveEnvironment(env, name, fallback), name);
}

/**
 * The worker process's timing and concurrency settings. The poll interval, claim lease and
 * database timeout feed timers; the convergence timeout is only compared with work age, so it
 * keeps the safe-integer bound.
 */
export function workerEnvironmentSettings(env: Readonly<Record<string, string | undefined>>) {
  return {
    concurrency: workerConcurrency(
      positiveEnvironment(env, "OCC_WORKER_CONCURRENCY", 1),
      "OCC_WORKER_CONCURRENCY",
    ),
    pollIntervalMs: timerEnvironment(env, "OCC_WORKER_POLL_INTERVAL_MS", 250),
    leaseDurationMs: timerEnvironment(env, "OCC_WORKER_LEASE_DURATION_MS", 5_000),
    maxAttempts: positiveEnvironment(env, "OCC_WORKER_MAX_ATTEMPTS", 5),
    convergenceTimeoutMs: positiveEnvironment(env, "OCC_WORKER_CONVERGENCE_TIMEOUT_MS", 900_000),
    sweepHoldTimeoutMs: timerEnvironment(env, "OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS", 1_800_000),
    databaseTimeoutMs: timerEnvironment(env, "OCC_WORKER_DATABASE_TIMEOUT_MS", 60_000),
  };
}
