import { isDeepStrictEqual } from "node:util";

import {
  ANY_EXECUTABLE,
  requestCovered,
  sandboxDeploymentNetworkRequests,
  type CredentialInjectionRule,
  type DeploymentRequestMatch,
} from "@openclaw-enterprise/contracts";
import { githubActionsDownloadGrants } from "../../repo/github/actions-downloads.ts";

/**
 * Legacy Git executables admitted on OpenShell before Git routes moved to `/**`. Kept private
 * so retained revisions continue to deploy, read back, refresh, and withdraw without admitting
 * arbitrary or missing executables.
 */
const RETAINED_OPEN_SHELL_GIT_BINARIES: ReadonlySet<string> = new Set([
  "/usr/bin/git",
  "/usr/lib/git-core/git-remote-https",
  "/usr/lib/git-core/git-remote-http",
  "/usr/libexec/git-core/git-remote-https",
  "/usr/libexec/git-core/git-remote-http",
]);

/** Pull request creation and Actions access were admitted for `gh` only before moving to `/**`. */
const RETAINED_GITHUB_CLI_BINARY = "/usr/local/bin/gh";
const OPEN_SHELL_ACTIONS_DOWNLOAD_REQUESTS = sandboxDeploymentNetworkRequests(
  githubActionsDownloadGrants({ binary: ANY_EXECUTABLE }),
);

type RepositoryRequest = DeploymentRequestMatch | CredentialInjectionRule;

/** The `/**` form of a retained `gh` pull request creation or Actions request; other requests as is. */
export function currentRepositoryRequest<T extends RepositoryRequest>(request: T): T {
  const policy = request.requestPolicy;
  const retained =
    request.binary === RETAINED_GITHUB_CLI_BINARY &&
    policy?.type === "http" &&
    ((request.host === "api.github.com" &&
      ((policy.method === "POST" && /^\/repos\/[^/]+\/[^/]+\/pulls$/u.test(policy.path)) ||
        (policy.method === "GET" &&
          /^\/repos\/[^/]+\/[^/]+\/actions\/(?:runs|jobs|artifacts)\/\*\*$/u.test(policy.path)))) ||
      (policy.method === "GET" &&
        policy.path === "/**" &&
        requestCovered(
          { ...request, binary: ANY_EXECUTABLE },
          OPEN_SHELL_ACTIONS_DOWNLOAD_REQUESTS,
        )));
  return retained ? { ...request, binary: ANY_EXECUTABLE } : request;
}

export function isGitHubHttps({ host, ports }: DeploymentRequestMatch): boolean {
  return (
    host.toLowerCase() === "github.com" && ports.some(({ from, to }) => from <= 443 && 443 <= to)
  );
}

function openShellGitBinaryMode(binary: string | undefined): "any" | "retained" | undefined {
  if (binary === ANY_EXECUTABLE) {
    return "any";
  }
  return binary !== undefined && RETAINED_OPEN_SHELL_GIT_BINARIES.has(binary)
    ? "retained"
    : undefined;
}

export function isAllowedOpenShellGitBinary(binary: string | undefined): boolean {
  return openShellGitBinaryMode(binary) !== undefined;
}

/**
 * Canonicalize repository requests for destination comparison across the Git any-executable
 * upgrade. OpenShell Git routes may use `/**` (current) or retained legacy Git executables
 * (never mixed, never arbitrary or missing executables, and never duplicate entries). Pull
 * request creation and Actions routes retained with `gh` compare as `/**`. Other routes and
 * whole-Agent Sandbox (`subject`) requests keep their exact executable or subject.
 */
export function canonicalizeRepositoryRequests(
  requests: readonly RepositoryRequest[],
): readonly Readonly<Record<string, unknown>>[] | undefined {
  const seenExact: RepositoryRequest[] = [];
  const canonical: Record<string, unknown>[] = [];
  let gitMode: "any" | "retained" | undefined;

  for (const request of requests) {
    if (seenExact.some((existing) => isDeepStrictEqual(existing, request))) {
      return undefined;
    }
    seenExact.push(request);

    if (isGitHubHttps(request) && request.subject === undefined) {
      const mode = openShellGitBinaryMode(request.binary);
      if (!mode || (gitMode !== undefined && gitMode !== mode)) {
        return undefined;
      }
      gitMode = mode;
      const { binary: _binary, ...destination } = request;
      if (!canonical.some((existing) => isDeepStrictEqual(existing, destination))) {
        canonical.push(destination);
      }
      continue;
    }

    if (request.binary === undefined && request.subject === undefined) {
      return undefined;
    }
    canonical.push({ ...currentRepositoryRequest(request) });
  }
  return canonical;
}

/**
 * Whether the frozen repository injection requests of a revision still match the current
 * admission of its grants. A retained OpenShell revision admitted before `/**` names the legacy
 * Git executables or `gh` for pull request creation or Actions reads; other non-Git routes and
 * whole-Agent (`subject`) requests still require an exact match. Newly eligible publication does
 * not change an existing revision; publication that is no longer eligible is refused.
 */
export function frozenRepositoryRequestsApproved(
  frozen: readonly CredentialInjectionRule[],
  admitted: readonly CredentialInjectionRule[] | undefined,
): boolean {
  if (!admitted?.some(isGitHubHttps)) {
    return false;
  }
  const frozenCanonical = canonicalizeRepositoryRequests(frozen);
  if (!frozenCanonical) {
    return false;
  }
  const admittedSubset = admitted.filter(
    (request) =>
      isGitHubHttps(request) || frozenCanonical.some((saved) => isDeepStrictEqual(saved, request)),
  );
  const approvedCanonical = canonicalizeRepositoryRequests(admittedSubset);
  return approvedCanonical !== undefined && isDeepStrictEqual(frozenCanonical, approvedCanonical);
}
