/**
 * The longest delay a Node.js timer honours. A longer delay (up to 2^53 passes the safe-integer
 * check) fires after 1 ms instead, so a poll waits not at all and a deadline lapses at once
 * (findings 2303, 2309). Callers keep their own setting names and error messages.
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Race an asynchronous operation against an AbortSignal without leaking listeners
 * or leaving unhandled rejections when the signal fires before `work` settles.
 */
export async function raceAbortSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  abortPromise.catch(() => undefined);
  try {
    const task = work();
    task.catch(() => undefined);
    return await Promise.race([task, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
