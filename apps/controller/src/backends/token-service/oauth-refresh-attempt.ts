type ClaimResult = "unclaimed" | "lost" | "claimed" | "unconfirmed";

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
      // The store can still commit a write after its caller loses the reply.
      return "unconfirmed";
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
    async finish() {
      // Close first. A late claim must settle before its owner can restore the grant,
      // but a transport still waiting for that claim must never start sending.
      closed = true;
      const claim = (await pending) ?? "unclaimed";
      if (sent) {
        return { state: "sent" as const };
      }
      if (claim === "lost") {
        return { state: "lost" as const };
      }
      return {
        state: "unsent" as const,
        claim,
        async save(replacement: string) {
          if (claim === "claimed") {
            return swap(intent, replacement);
          }
          // Replace the original first to prevent a delayed claim from committing.
          // If it already committed, only this owner's unique intent may be replaced.
          if (await swap(previous, replacement)) {
            return true;
          }
          return claim === "unconfirmed" && swap(intent, replacement);
        },
      };
    },
  };
}
