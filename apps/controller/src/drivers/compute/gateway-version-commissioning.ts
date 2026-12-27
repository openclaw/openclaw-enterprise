import { GatewayVersionEvidenceFailure } from "./ownership-failure.ts";

/** Worker execution eligibility, not IAM, read access or cleanup custody. */
export function gatewayVersionCommissioningRefusal(): GatewayVersionEvidenceFailure | undefined {
  // TODO: verify current, independent security-administrator evidence for the
  // real Job-controller Pod denial on the pinned server and physical tenant.
  // No such source ships. Configuration, image/Namespace identity and a
  // worker's own probe cannot establish it. Do not offer an opt-in substitute.
  return new GatewayVersionEvidenceFailure("GATEWAY_VERSION_COMMISSIONING_REQUIRED");
}

export function requireGatewayVersionCommissioning(): void {
  const refusal = gatewayVersionCommissioningRefusal();
  if (refusal) {
    throw refusal;
  }
}
