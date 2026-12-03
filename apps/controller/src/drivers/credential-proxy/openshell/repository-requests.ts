import { isDeepStrictEqual } from "node:util";

import {
  injectionRequestMatch,
  type CredentialInjectionRule,
  type DeploymentRequestMatch,
} from "@openclaw-enterprise/contracts";

/**
 * Repository requests without the executable that may send them, deduplicated. A revision
 * admitted before every process could use the Git routes names one request per Git
 * executable; it must still deploy, refresh and withdraw. The subject is kept: a request
 * shaped for a whole-Agent Sandbox is not the same request.
 */
export function repositoryRequestDestinations(
  requests: readonly (DeploymentRequestMatch | CredentialInjectionRule)[],
): readonly Readonly<Record<string, unknown>>[] {
  const destinations: Record<string, unknown>[] = [];
  for (const { binary: _binary, ...destination } of requests) {
    if (!destinations.some((existing) => isDeepStrictEqual(existing, destination))) {
      destinations.push(destination);
    }
  }
  return destinations;
}

const isGitHubHttps = ({ host, ports }: DeploymentRequestMatch) =>
  host.toLowerCase() === "github.com" && ports.some(({ from, to }) => from <= 443 && 443 <= to);

/**
 * Whether the frozen repository requests of a revision still match the current admission of
 * its grants. A revision retained across the upgrade names one Git request per executable, so
 * the comparison ignores executables. Newly eligible publication does not change the policy
 * of an existing revision; publication that is no longer eligible is refused.
 */
export function frozenRepositoryRequestsApproved({
  frozen,
  admitted,
  network,
}: Readonly<{
  frozen: readonly CredentialInjectionRule[];
  admitted: readonly CredentialInjectionRule[] | undefined;
  network: readonly DeploymentRequestMatch[];
}>): boolean {
  const frozenDestinations = repositoryRequestDestinations(frozen);
  const isRepositoryRequest = (request: CredentialInjectionRule) =>
    isGitHubHttps(request) ||
    frozenDestinations.some((saved) =>
      isDeepStrictEqual(saved, repositoryRequestDestinations([request])[0]),
    );
  const approved = repositoryRequestDestinations(admitted?.filter(isRepositoryRequest) ?? []);
  // Only the repository requests: a direct Template route may also use github.com.
  const requestedNetwork = frozen.map(injectionRequestMatch);
  const frozenNetwork = network.filter((request) =>
    requestedNetwork.some((saved) => isDeepStrictEqual(saved, request)),
  );
  return (
    admitted?.some(isGitHubHttps) === true &&
    isDeepStrictEqual(frozenDestinations, approved) &&
    isDeepStrictEqual(frozenNetwork, requestedNetwork)
  );
}
