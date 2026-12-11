import type { ComputeDriver, ObserverExecutor } from "@openclaw-enterprise/contracts";
import { setTimeout as delay } from "node:timers/promises";

import { timerDelayMs } from "./timer-settings.ts";
import {
  OpenClawController,
  PostgresPlatformState,
  PostgresWorkQueue,
  WorkClaimLostError,
  type ClaimedWork,
  type ObserverWorkerOutcome,
  type PostgresPool,
  type PostgresQueryClient,
} from "@openclaw-enterprise/occ";

const DEFAULT_OBSERVER_LEASE_DURATION_MS = 60_000;
const DEFAULT_OBSERVER_POLL_INTERVAL_MS = 250;

type ObserverWorkerQueue = Pick<
  PostgresWorkQueue,
  "claim" | "heartbeat" | "complete" | "defer" | "retry" | "fail"
>;

export interface ObserverWorkerOptions {
  readonly compute: ComputeDriver;
  readonly controller?: Pick<OpenClawController, "processObserverInvocation">;
  readonly pool?: PostgresQueryClient;
  readonly queue?: ObserverWorkerQueue;
  readonly signal?: AbortSignal;
  readonly leaseDurationMs?: number;
  readonly pollIntervalMs?: number;
}

export class ObserverWorker {
  private readonly executor: ObserverExecutor;
  private readonly controller: Pick<OpenClawController, "processObserverInvocation"> | undefined;
  private readonly queue: ObserverWorkerQueue | undefined;
  private readonly signal: AbortSignal;
  private readonly leaseDurationMs: number;
  private readonly pollIntervalMs: number;
  private readonly stopController = new AbortController();
  private loop: Promise<void> | undefined;
  private stopping = false;

  constructor(options: Readonly<ObserverWorkerOptions>) {
    if (typeof options.compute.createObserverExecutor !== "function") {
      throw new Error("The selected Compute Driver cannot execute observers.");
    }
    this.executor = options.compute.createObserverExecutor();
    this.controller = options.controller;
    this.signal = options.signal ?? new AbortController().signal;
    this.leaseDurationMs = timerDelayMs(
      options.leaseDurationMs ?? DEFAULT_OBSERVER_LEASE_DURATION_MS,
      "Observer worker claim lease",
    );
    this.pollIntervalMs = timerDelayMs(
      options.pollIntervalMs ?? DEFAULT_OBSERVER_POLL_INTERVAL_MS,
      "Observer worker poll interval",
    );
    this.queue =
      options.queue ??
      (options.pool === undefined
        ? undefined
        : new PostgresWorkQueue(options.pool, {
            workKind: "observer",
            leaseDurationMs: this.leaseDurationMs,
          }));
  }

  async start(): Promise<void> {
    if (this.loop !== undefined) {
      throw new Error("The observer worker is already running.");
    }
    this.loop = this.run();
  }

  async stopLoop(): Promise<void> {
    if (!this.stopping) {
      this.stopping = true;
      this.stopController.abort();
    }
    await this.loop;
  }

  async stop(): Promise<void> {
    await this.stopLoop();
  }

  private async run(): Promise<void> {
    while (!this.stopping) {
      try {
        const claim = await this.claim();
        if (claim !== undefined) {
          await this.process(claim);
          continue;
        }
        await delay(this.pollIntervalMs, undefined, { signal: this.stopController.signal });
      } catch (error) {
        if (!this.stopping) {
          throw error;
        }
      }
    }
  }

  async claim(): Promise<ClaimedWork | undefined> {
    if (this.queue === undefined) {
      throw new Error("The observer worker queue is unavailable.");
    }
    return this.queue.claim();
  }

  async process(claim: ClaimedWork): Promise<Readonly<ObserverWorkerOutcome>> {
    if (this.controller === undefined) {
      throw new Error("The observer worker controller is unavailable.");
    }
    if (this.queue !== undefined && (await this.queue.heartbeat(claim)) === undefined) {
      throw new WorkClaimLostError();
    }
    const outcome = await this.controller.processObserverInvocation(claim, {
      executor: this.executor,
      runEffect: async (operation) => {
        AbortSignal.any([this.signal, this.stopController.signal]).throwIfAborted();
        if (this.queue !== undefined && (await this.queue.heartbeat(claim)) === undefined) {
          throw new WorkClaimLostError();
        }
        AbortSignal.any([this.signal, this.stopController.signal]).throwIfAborted();
        const claimLoss = new AbortController();
        const signal = AbortSignal.any([this.signal, this.stopController.signal, claimLoss.signal]);
        let pending = Promise.resolve();
        const heartbeat = setInterval(
          () => {
            pending = pending.then(async () => {
              try {
                if (this.queue !== undefined && (await this.queue.heartbeat(claim)) === undefined) {
                  claimLoss.abort(new WorkClaimLostError());
                }
              } catch {
                claimLoss.abort(new WorkClaimLostError());
              }
            });
          },
          Math.max(1, Math.floor(this.leaseDurationMs / 3)),
        );
        heartbeat.unref();
        try {
          return await operation(signal);
        } finally {
          clearInterval(heartbeat);
          await pending.catch(() => {});
          if (claimLoss.signal.aborted) {
            throw new WorkClaimLostError();
          }
        }
      },
    });
    if (this.queue !== undefined) {
      if (outcome.outcome === "settled") {
        return outcome;
      }
      if (outcome.outcome === "succeeded") {
        await this.queue.complete(claim);
      } else if (outcome.outcome === "pending") {
        await this.queue.defer(claim, { code: outcome.code });
      } else if (outcome.outcome === "retry") {
        await this.queue.retry(claim, { code: outcome.code }, { observerSettlement: true });
      } else {
        await this.queue.fail(claim, { code: outcome.code }, { observerSettlement: true });
      }
    }
    return outcome;
  }
}

export interface CreateObserverWorkerOptions {
  readonly pool: PostgresPool & PostgresQueryClient;
  readonly compute: ComputeDriver;
  readonly leaseDurationMs?: number;
}

export async function createObserverWorker(
  options: Readonly<CreateObserverWorkerOptions>,
): Promise<ObserverWorker> {
  const leaseDurationMs = timerDelayMs(
    options.leaseDurationMs ?? DEFAULT_OBSERVER_LEASE_DURATION_MS,
    "Observer worker claim lease",
  );
  const state = new PostgresPlatformState(options.pool, {
    workQueue: { workKind: "observer", leaseDurationMs },
  });
  const installation = await state.loadInstallation();
  if (installation === undefined) {
    throw new Error("The platform Installation must be bootstrapped before starting the worker.");
  }
  const controller = new OpenClawController(installation, { state, recordOperations: true });
  return new ObserverWorker({
    compute: options.compute,
    controller,
    pool: options.pool,
    leaseDurationMs,
  });
}
