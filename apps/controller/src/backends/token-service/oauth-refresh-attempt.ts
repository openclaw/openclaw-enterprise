type RefreshAttemptState = "open" | "claimed" | "sending" | "closed";
type RefreshAttemptOutcome = "sent" | "lost" | "unclaimed" | "claimed" | "unconfirmed";

/** The transport claims the grant after connecting and checks it again just before writing. */
export function createRefreshAttempt(
  signal: AbortSignal,
  deadline: number,
  claimGrant: () => Promise<boolean>,
) {
  let state: RefreshAttemptState = "open";
  let claim: Promise<boolean> | undefined;

  function checkOpen() {
    signal.throwIfAborted();
    if (state === "closed" || Date.now() >= deadline) {
      throw new Error("The OAuth refresh attempt has ended.");
    }
  }

  return {
    async claim() {
      checkOpen();
      if (claim) {
        throw new Error("The OAuth refresh attempt already requested custody.");
      }
      claim = claimGrant();
      if (!(await claim)) {
        throw new Error("The OAuth grant changed before renewal.");
      }
      checkOpen();
      state = "claimed";
    },
    sending() {
      checkOpen();
      if (state !== "claimed") {
        throw new Error("The OAuth refresh request cannot be sent.");
      }
      state = "sending";
    },
    async finish(): Promise<RefreshAttemptOutcome> {
      // A timeout can end the transport while the store is still writing the claim.
      // Prevent a late send before waiting to learn which value we can safely replace.
      const sent = state === "sending";
      state = "closed";
      if (sent) {
        return "sent";
      }
      if (!claim) {
        return "unclaimed";
      }
      try {
        return (await claim) ? "claimed" : "lost";
      } catch {
        return "unconfirmed";
      }
    },
  };
}
