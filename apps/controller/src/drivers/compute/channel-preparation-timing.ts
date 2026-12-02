import { AsyncLocalStorage } from "node:async_hooks";

export interface ChannelDurations {
  channelPrepareMs?: number;
  channelWaitInstalledMs?: number;
}

// Like the namespace access hint, these diagnostics stay out of the Compute result.
interface ChannelPreparation {
  readonly revisionId: string;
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
  const pass: ChannelPreparation = { revisionId, durations };
  try {
    return await channelPreparation.run(pass, prepare);
  } finally {
    pass.durations = undefined;
  }
}

export function startChannelTimer(revisionId: string, field: keyof ChannelDurations) {
  const pass = channelPreparation.getStore();
  if (!pass?.durations || pass.revisionId !== revisionId) {
    return undefined;
  }
  const start = performance.now();
  return () => {
    if (pass.durations) {
      pass.durations[field] = (pass.durations[field] ?? 0) + Math.round(performance.now() - start);
    }
  };
}
