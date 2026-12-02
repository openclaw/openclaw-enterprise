import { AsyncLocalStorage } from "node:async_hooks";

export interface ChannelDurations {
  channelPrepareMs?: number;
  channelWaitInstalledMs?: number;
  predecessorGatewayRemovalMs?: number;
  predecessorHarnessStopMs?: number;
  predecessorChannelRetireMs?: number;
}

// Like the namespace access hint, these diagnostics stay out of the Compute result.
interface ChannelPreparation {
  readonly revisionId: string;
  readonly predecessorRevisionId?: string;
  durations: ChannelDurations | undefined;
}

const channelPreparation = new AsyncLocalStorage<ChannelPreparation>();

export async function captureChannelDurations<Result>(
  revisionId: string,
  durations: ChannelDurations | undefined,
  prepare: () => Promise<Result>,
): Promise<Result> {
  if (!durations) {
    return prepare();
  }
  return capture({ revisionId, durations }, prepare);
}

export function capturePredecessorStop(
  candidateRevisionId: string | undefined,
  predecessorRevisionId: string,
  stop: () => Promise<void>,
): Promise<void> {
  const pass = channelPreparation.getStore();
  if (!pass?.durations || pass.revisionId !== candidateRevisionId) {
    return stop();
  }
  return capture({ ...pass, predecessorRevisionId }, stop);
}

async function capture<Result>(pass: ChannelPreparation, operation: () => Promise<Result>) {
  try {
    return await channelPreparation.run(pass, operation);
  } finally {
    pass.durations = undefined;
  }
}

export function startChannelTimer(revisionId: string, field: keyof ChannelDurations) {
  const pass = channelPreparation.getStore();
  const target = field.startsWith("predecessor") ? pass?.predecessorRevisionId : pass?.revisionId;
  if (!pass?.durations || target !== revisionId) {
    return undefined;
  }
  const start = performance.now();
  return () => {
    if (pass.durations) {
      pass.durations[field] = (pass.durations[field] ?? 0) + Math.round(performance.now() - start);
    }
  };
}
