import type { ResolvedCredential } from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

export const minimumGitHubAppRenewalLeadMs = 45_000;
export const maximumGitHubAppRenewalLeadMs = 120_000;

interface GitHubAppSourceReceipt extends Required<
  Pick<ResolvedCredential, "credential" | "version" | "expiresAt">
> {
  readonly providerExpiresAt: string;
  readonly providerRevoked?: true;
  readonly deliveryPending?: true;
  readonly mintBeforeRedelivery?: true;
  readonly renewalLeadMs?: number;
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(value));
  } catch {
    // This may contain an installation token.
    return undefined;
  }
}

export function decodeGitHubAppSourceCredential(value: string): GitHubAppSourceReceipt {
  const record = parseJsonRecord(value);
  if (
    !isNonEmptyString(record?.credential) ||
    !isNonEmptyString(record.version) ||
    typeof record.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(record.expiresAt)) ||
    typeof record.providerExpiresAt !== "string" ||
    !Number.isFinite(Date.parse(record.providerExpiresAt)) ||
    (record.providerRevoked !== undefined && record.providerRevoked !== true) ||
    (record.renewalLeadMs !== undefined &&
      (typeof record.renewalLeadMs !== "number" ||
        !Number.isSafeInteger(record.renewalLeadMs) ||
        record.renewalLeadMs < minimumGitHubAppRenewalLeadMs ||
        record.renewalLeadMs > maximumGitHubAppRenewalLeadMs)) ||
    (record.mintBeforeRedelivery !== undefined &&
      (record.mintBeforeRedelivery !== true || record.deliveryPending !== true)) ||
    (record.deliveryPending !== undefined && record.deliveryPending !== true)
  ) {
    throw new ResourceStateConflictError("The stored GitHub App Source credential is invalid.");
  }
  const { credential, version, expiresAt, providerExpiresAt } = record;
  return {
    credential,
    version,
    expiresAt,
    providerExpiresAt,
    ...(record.providerRevoked === true && { providerRevoked: true }),
    ...(record.renewalLeadMs !== undefined && { renewalLeadMs: record.renewalLeadMs }),
    ...(record.mintBeforeRedelivery === true && { mintBeforeRedelivery: true }),
    ...(record.deliveryPending === true && { deliveryPending: true }),
  };
}

export function resolveGitHubAppSourceCredential(value: string, now: number) {
  const { credential, version, expiresAt } = decodeGitHubAppSourceCredential(value);
  if (Date.parse(expiresAt) <= now) {
    throw new ResourceStateConflictError("The GitHub App Source credential has expired.");
  }
  return { credential, version, expiresAt };
}
