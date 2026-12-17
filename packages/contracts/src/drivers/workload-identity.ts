import type { AgentRevision } from "../index.ts";

/** Verified by the driver from authenticated provider records for the admitted revision. */
export interface AgentWorkloadEvidence {
  /** Provider-issued UUIDv4. Never reuse it, even if the same proxy takes over again. */
  readonly assignmentId: string;
  readonly instanceId: string;
  readonly workloadSpiffeId: string;
  /** The provider that may retire this assignment over mTLS. Required for handoff. */
  readonly providerSpiffeId?: string;
  /** The assigned API caller. Without a proxy the workload calls OCC directly. */
  readonly proxySpiffeId?: string;
  /** Optional token requester on behalf of the proxy. */
  readonly brokerSpiffeId?: string;
}

export interface AgentWorkloadIdentity {
  /**
   * Verify the running instance and its delegates using the admitted execution reference.
   * Return undefined for missing or ambiguous evidence. Never infer identity from guest input.
   * Before transferring ownership, the provider must obtain OCC's retirement confirmation.
   */
  verifyExecution(input: {
    readonly installationId: string;
    readonly revision: Readonly<AgentRevision>;
    readonly trustDomain: string;
    readonly signal: AbortSignal;
  }): Promise<AgentWorkloadEvidence | undefined>;
}
