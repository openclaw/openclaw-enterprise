/** Private backend acknowledgments, committed with the credential owner. */
export interface PrivateSecretReceipt {
  readonly createdAt: string;
  readonly version: number;
}

export interface PrivateSecretReceiptRepository {
  find(store: string, owner: string): Promise<PrivateSecretReceipt | undefined>;
  save(store: string, owner: string, receipt: PrivateSecretReceipt): Promise<void>;
}
