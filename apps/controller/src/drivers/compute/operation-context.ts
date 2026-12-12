import { AsyncLocalStorage } from "node:async_hooks";

import type {
  CredentialReadLifetime,
  NamespaceDeleteResult,
  NamespaceEnsureResult,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError } from "@openclaw-enterprise/occ";
import { MAX_TIMER_DELAY_MS, numericErrorStatus } from "@openclaw-enterprise/utils";

/**
 * Which optional wait asks whether other Work is waiting: an ordinary stop's Gateway drain, or any
 * other wait (a refused candidate's stop, the workspace node binding ack or pairing, D221).
 */
export type ComputeWorkWait = "gateway-drain" | "optional";

interface ComputeOperationLifetime {
  readonly signal: AbortSignal;
  readonly deadline?: number;
}

const operationLifetimes = new AsyncLocalStorage<ComputeOperationLifetime>();
const workWaitingChecks = new AsyncLocalStorage<(wait: ComputeWorkWait) => Promise<boolean>>();

/**
 * How a stop's termination waits may yield: every wait of a refused candidate's stop, or only the
 * Gateway drain of an ordinary stop.
 */
type YieldingStop = "refused-candidate" | "gateway-drain";
const yieldingStops = new AsyncLocalStorage<YieldingStop>();

export type NamespaceHintCode = "KUBERNETES_TENANT_ACCESS_DENIED";

const namespaceHints = new AsyncLocalStorage<{ hintCode?: NamespaceHintCode }>();

/** Keep log fields alongside the observation so audit and queue evidence see only the Driver result. */
export async function captureNamespaceHint<
  Result extends NamespaceEnsureResult | NamespaceDeleteResult,
>(
  operation: () => Promise<Result>,
): Promise<{ observation: Result; hintCode?: NamespaceHintCode }> {
  const evidence: { hintCode?: NamespaceHintCode } = {};
  const observation = await namespaceHints.run(evidence, operation);
  return { observation, ...evidence };
}

function recordNamespaceHint(hintCode: NamespaceHintCode): void {
  const evidence = namespaceHints.getStore();
  if (evidence !== undefined) {
    evidence.hintCode = hintCode;
  }
}

/** Run tenant-resource work and log a hint if Kubernetes answers HTTP 403, a missing tenant grant. */
export async function withTenantAccessHint<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (
      numericErrorStatus(error) === 403 &&
      error instanceof (await import("@kubernetes/client-node")).ApiException
    ) {
      recordNamespaceHint("KUBERNETES_TENANT_ACCESS_DENIED");
    }
    throw error;
  }
}

export function currentComputeAbortSignal(): AbortSignal | undefined {
  return currentComputeOperationLifetime()?.signal;
}

export function currentComputeOperationLifetime(): ComputeOperationLifetime | undefined {
  return operationLifetimes.getStore();
}

/** Bound credential I/O by its caller, enclosing cancellation and earliest absolute deadline. */
export async function withComputeOperationDeadline<Result>(
  lifetime: CredentialReadLifetime,
  operation: (effective: Required<ComputeOperationLifetime>) => Promise<Result>,
): Promise<Result> {
  const requestedDeadline = Date.parse(lifetime.deadlineAt);
  if (!Number.isFinite(requestedDeadline)) {
    throw new DOMException("The operation deadline is invalid.", "TimeoutError");
  }
  const parent = currentComputeOperationLifetime();
  const deadline = Math.min(requestedDeadline, parent?.deadline ?? Infinity);
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new DOMException("The operation deadline elapsed.", "TimeoutError");
  }
  const signal = AbortSignal.any([
    lifetime.signal,
    ...(parent ? [parent.signal] : []),
    AbortSignal.timeout(Math.min(Math.ceil(remaining), MAX_TIMER_DELAY_MS)),
  ]);
  signal.throwIfAborted();
  const effective = { signal, deadline };
  return operationLifetimes.run(effective, () => operation(effective));
}

/** Run an independently owned operation without inheriting a departing caller's lifetime. */
export function withIndependentComputeAbortSignal<Result>(
  signal: AbortSignal,
  operation: () => Promise<Result>,
): Promise<Result> {
  signal.throwIfAborted();
  return operationLifetimes.run({ signal }, operation);
}

export async function withComputeAbortSignal<Result>(
  signal: AbortSignal,
  operation: () => Promise<Result>,
): Promise<Result> {
  const parent = currentComputeOperationLifetime();
  const effective = {
    signal: parent ? AbortSignal.any([signal, parent.signal]) : signal,
    ...(parent?.deadline !== undefined ? { deadline: parent.deadline } : {}),
  };
  effective.signal.throwIfAborted();
  return operationLifetimes.run(effective, operation);
}

/**
 * Runs a worker operation that can tell Compute whether other Work is waiting
 * for the worker that runs it. `check` learns which kind of wait asks.
 */
export async function withComputeWorkWaiting<Result>(
  check: (wait: ComputeWorkWait) => Promise<boolean>,
  operation: () => Promise<Result>,
): Promise<Result> {
  return workWaitingChecks.run(check, operation);
}

/**
 * Whether other Work is waiting for the worker running this operation. The
 * worker is serial, so a Compute wait that is only an optimization (it saves a
 * later pass) ends early when this is true: the pass ends pending and is
 * requeued, and the waiting Work runs now instead of after the wait (D221).
 * Outside a worker operation, or when the check fails, nothing is waiting, so
 * the caller keeps its normal bounded wait.
 */
export async function computeWorkWaiting(wait: ComputeWorkWait = "optional"): Promise<boolean> {
  const check = workWaitingChecks.getStore();
  if (check === undefined) {
    return false;
  }
  try {
    return (await check(wait)) === true;
  } catch {
    return false;
  }
}

/**
 * Runs a stop whose workload termination waits may end early when other Work is
 * waiting: the caller retries the whole stop later (a refused candidate's stop).
 * Such a stop deletes the runtime before it waits for the Gateway to drain, so a
 * wait that ends leaves only later steps, such as artifact cleanup, to that retry.
 */
export async function withYieldingComputeStop<Result>(
  operation: () => Promise<Result>,
): Promise<Result> {
  return yieldingStops.run("refused-candidate", operation);
}

/**
 * Runs an ordinary stop whose Gateway drain wait may end early when other Work is waiting: the
 * caller retries the whole stop later, repeating the idempotent deletes and the bounded wait
 * (finding 1088). The stop keeps its order: the Gateway drains into the running Harness, which
 * is deleted only once the Gateway's Pods are gone, and the Harness's own waits never yield.
 */
export async function withYieldingGatewayDrain<Result>(
  operation: () => Promise<Result>,
): Promise<Result> {
  return yieldingStops.run("gateway-drain", operation);
}

/** Whether this operation is a refused candidate's stop, which deletes the Harness first. */
export function isYieldingComputeStop(): boolean {
  return yieldingStops.getStore() === "refused-candidate";
}

/** Whether this operation is an ordinary stop, whose waits before the Harness is deleted yield. */
export function isGatewayDrainStop(): boolean {
  return yieldingStops.getStore() === "gateway-drain";
}

/**
 * Whether a stop's wait should end now because other Work is waiting: the termination wait for
 * `role`'s Pods, or the wait for a starting Harness (`harness-startup`). An ordinary stop yields
 * only in the waits before it deletes the Harness. Other stops keep their full bounded waits.
 */
export async function computeStopShouldYield(
  role?: "agent" | "gateway" | "harness-startup",
): Promise<boolean> {
  const mode = yieldingStops.getStore();
  if (mode === "gateway-drain") {
    return (
      (role === "gateway" || role === "harness-startup") &&
      (await computeWorkWaiting("gateway-drain"))
    );
  }
  return mode === "refused-candidate" && (await computeWorkWaiting("optional"));
}

/**
 * A yielding stop ended its termination wait because other Work is waiting. The caller retries
 * the stop; unlike a failed stop, a yield does not lengthen the next one's backoff.
 */
export class ComputeStopYieldedError extends DependencyUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = "ComputeStopYieldedError";
  }
}
