/** The sender's current version. Neither identifier is a token or a grant of access. */
export interface CurrentTokenVersion {
  readonly preparationAttemptId: string;
  readonly materialVersion: string;
  /** Absolute wall-clock milliseconds; the caller may only tighten this bound. */
  readonly usableUntil: number;
}

/**
 * Private access inside the caller's existing authorization transaction. The caller locks live
 * execution and source authority first, then keeps both locks through its possible-use
 * record (and any grant debit). No method prepares, issues, or schedules work.
 */
export interface TokenMaterialReader<Transaction, Source> {
  /** Trusted sender only. Open under the lock; clear bytes on refusal, lost commit, or transfer. */
  readWarm(
    tx: Transaction,
    source: Source,
  ): Promise<(CurrentTokenVersion & { open(): Buffer }) | undefined>;
}
