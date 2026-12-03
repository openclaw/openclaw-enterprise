import { CredentialDeliveryFailedError } from "@openclaw-enterprise/occ";

// Renew before the next ordinary maintenance sweep; every new token has at least one minute of life.
export const githubAppRenewalLeadMs = 45_000;

// OpenShell requires five minutes of remaining lifetime for ordinary credential reads.
export const openShellGitHubRenewalLeadMs = 5 * 60_000 + githubAppRenewalLeadMs;

export function sourceMaintenanceResult(
  sources: ReadonlyArray<{ readonly id: string }>,
  limit: number,
  outcomes: readonly PromiseSettledResult<unknown>[],
) {
  return {
    cursor: sources.length === limit ? sources.at(-1)?.id : undefined,
    failed: outcomes.some(
      (outcome) =>
        outcome.status === "rejected" && !(outcome.reason instanceof CredentialDeliveryFailedError),
    ),
    deliveryFailed: outcomes.some(
      (outcome) =>
        outcome.status === "rejected" && outcome.reason instanceof CredentialDeliveryFailedError,
    ),
  };
}
