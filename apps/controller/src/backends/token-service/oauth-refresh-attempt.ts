type ClaimResult = "unclaimed" | "lost" | "claimed";

/** Coordinate one private grant claim with one HTTP request across the transport timeout. */
export function createRefreshAttempt(
  signal: AbortSignal,
  deadline: number,
  swap: (expected: string, replacement: string) => Promise<boolean>,
  previous: string,
  intent: string,
) {
  let pending: Promise<ClaimResult> | undefined;
  let owned = false;
  let sent = false;
  let closed = false;

  async function claim(): Promise<ClaimResult> {
    try {
      return (await swap(previous, intent)) ? "claimed" : "lost";
    } catch {
      // The store may have committed the claim before losing its reply. No request
      // can start without that reply. Only release this attempt's unique intent.
      await swap(intent, previous);
      return "unclaimed";
    }
  }

  function checkOpen() {
    signal.throwIfAborted();
    if (closed || Date.now() >= deadline) {
      throw new Error("The OAuth refresh attempt has ended.");
    }
  }

  return {
    async claim() {
      checkOpen();
      if (pending) {
        throw new Error("The OAuth refresh attempt already requested custody.");
      }
      pending = claim();
      owned = (await pending) === "claimed";
      checkOpen();
      if (!owned) {
        throw new Error("The OAuth grant changed before renewal.");
      }
    },
    sending() {
      checkOpen();
      if (!owned || sent) {
        throw new Error("The OAuth refresh request cannot be sent.");
      }
      sent = true;
    },
    async finish(): Promise<ClaimResult | "sent"> {
      // Close first. A late claim must settle before its owner can restore the grant,
      // but a transport still waiting for that claim must never start sending.
      closed = true;
      const result = await pending;
      return sent ? "sent" : (result ?? "unclaimed");
    },
  };
}
