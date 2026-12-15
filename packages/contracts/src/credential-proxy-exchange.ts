import type { EgressExecution, EgressRef } from "./drivers/credential-proxy/index.ts";

/** Metadata from trusted acceptance, never from workload headers or a bearer. */
export interface AcceptedEgressAssociation {
  readonly execution: EgressExecution;
  readonly installation: {
    readonly sandboxId: string;
    readonly instanceId: string;
    readonly configurationId: string;
    readonly peerKeyId?: string;
    // Absent in historical receipts. Reading one never upgrades its authority.
    readonly policyHash?: string;
    readonly authorityScope?: "execution";
    readonly plan: EgressRef;
  };
  readonly exchangeId: string;
  readonly responseId: string;
  readonly custodyId: string;
}

export interface AuthorizedSend {
  readonly association: AcceptedEgressAssociation;
  readonly requestDigest: string;
  readonly injectionDigest: string;
  readonly authorizedAt: string;
  readonly sendStartBy: string;
}
