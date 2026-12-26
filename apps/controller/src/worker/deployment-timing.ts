import type { ChannelDurations } from "../drivers/compute/channel-preparation-timing.ts";

interface DeployTiming {
  channel: ChannelDurations;
  passes: number;
  passStartedAt: number;
  prepareMs: number;
  firstUnreadyAt: number | undefined;
  readinessWaitMs: number | undefined;
  readyAt: number | undefined;
  predecessorStoppingAtMs: number | undefined;
}

const MAX_DEPLOY_TIMINGS = 256;

function readinessWait(timing: DeployTiming, now: number): number | undefined {
  return (
    timing.readinessWaitMs ??
    (timing.firstUnreadyAt === undefined ? undefined : now - timing.firstUnreadyAt)
  );
}

/** Phase timings for deployment passes this worker has observed. Restart or eviction resets them. */
export class DeploymentTimings {
  private readonly timings = new Map<string, DeployTiming>();

  beginPass(key: string): void {
    let timing = this.timings.get(key);
    if (timing === undefined) {
      if (this.timings.size >= MAX_DEPLOY_TIMINGS) {
        this.timings.delete(this.timings.keys().next().value!);
      }
      timing = {
        channel: {},
        passes: 0,
        passStartedAt: 0,
        prepareMs: 0,
        firstUnreadyAt: undefined,
        readinessWaitMs: undefined,
        readyAt: undefined,
        predecessorStoppingAtMs: undefined,
      };
      this.timings.set(key, timing);
    } else {
      timing.channel = {};
    }
    timing.passes += 1;
    timing.passStartedAt = performance.now();
    timing.readyAt = undefined;
  }

  beginPreparation(key: string) {
    // Keep the same record across async preparation, even if newer work evicts it.
    const timing = this.timings.get(key);
    const started = performance.now();
    if (timing === undefined) {
      return undefined;
    }
    return {
      channel: timing.channel,
      observeReadiness(observation: { readonly ready: boolean }): void {
        const now = performance.now();
        if (!observation.ready) {
          timing.firstUnreadyAt ??= now;
        } else {
          timing.readyAt = now;
          timing.readinessWaitMs = readinessWait(timing, now);
        }
      },
      finish(): void {
        timing.prepareMs += performance.now() - started;
      },
    };
  }

  recordPredecessorStopping(key: string, stoppingAt: string | undefined): void {
    const timing = this.timings.get(key);
    if (timing === undefined || typeof stoppingAt !== "string") {
      return;
    }
    // The database retains the original time even when a later pass repeats the stop.
    const timestamp = Date.parse(stoppingAt);
    if (Number.isFinite(timestamp) && timestamp > 0) {
      timing.predecessorStoppingAtMs = timestamp;
    }
  }

  completionFields(
    key: string,
    terminal: boolean,
    workAgeMs: () => number,
  ): Readonly<Record<string, number>> {
    const timing = this.timings.get(key);
    if (timing === undefined) {
      return {};
    }
    const now = performance.now();
    if (terminal) {
      this.timings.delete(key);
    }
    // Keep fractional intervals across passes. The log fields use whole milliseconds.
    return {
      durationMs: Math.round(now - timing.passStartedAt),
      deployPasses: timing.passes,
      prepareMs: Math.round(timing.prepareMs),
      ...timing.channel,
      readinessWaitMs: Math.round(readinessWait(timing, now) ?? 0),
      ...(timing.readyAt === undefined ? {} : { activationMs: Math.round(now - timing.readyAt) }),
      ...(timing.predecessorStoppingAtMs === undefined
        ? {}
        : { predecessorStoppingAtMs: timing.predecessorStoppingAtMs }),
      elapsedMs: workAgeMs(),
    };
  }
}
