import type { PlatformReadView } from "./platform-read-view.ts";
import type { PlatformUnitOfWork } from "./platform-unit-of-work.ts";
import type { PrivateSecretReceiptRepository } from "./private-secret-receipts.ts";

export interface PlatformTransactionOptions {
  /** Read current committed state after lock waits, independent of session defaults. */
  readonly readCommitted?: boolean;
}

export interface PlatformStateStore {
  /** Join the current owner transaction; otherwise open a short receipt transaction. */
  withPrivateSecretReceipts?<T>(
    write: boolean,
    work: (receipts: PrivateSecretReceiptRepository) => Promise<T>,
  ): Promise<T>;
  read<T>(work: (state: PlatformReadView) => Promise<T>): Promise<T>;
  transact<T>(
    work: (state: PlatformUnitOfWork) => Promise<T>,
    options?: PlatformTransactionOptions,
  ): Promise<T>;
}
