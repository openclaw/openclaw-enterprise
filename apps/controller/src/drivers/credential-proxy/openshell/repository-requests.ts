import { isDeepStrictEqual } from "node:util";

import {
  ANY_EXECUTABLE,
  type CredentialInjectionRule,
  type DeploymentRequestMatch,
} from "@openclaw-enterprise/contracts";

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

export function isGitHubHttps({ host, ports }: DeploymentRequestMatch): boolean {
  return (
    host.toLowerCase() === "github.com" && ports.some(({ from, to }) => from <= 443 && 443 <= to)
  );
}

export function isAllowedOpenShellGitBinary(binary: string | undefined): boolean {
  return (
    binary === ANY_EXECUTABLE ||
    (binary !== undefined && RETAINED_OPEN_SHELL_GIT_BINARIES.has(binary))
  );
}

/**
 * Canonicalize repository requests for destination comparison across the Git any-executable
 * upgrade. OpenShell Git routes may use `/**` (current) or retained legacy Git executables
 * (never mixed, never arbitrary or missing executables, and never duplicate entries). Non-Git
 * routes (such as pull request creation) and whole-Agent Sandbox (`subject`) requests keep
 * their exact executable or subject.
 */
export function canonicalizeRepositoryRequests(
  requests: readonly (DeploymentRequestMatch | CredentialInjectionRule)[],
): readonly Readonly<Record<string, unknown>>[] | undefined {
  const seenExact: (DeploymentRequestMatch | CredentialInjectionRule)[] = [];
  const canonical: Record<string, unknown>[] = [];
  let openShellGitMode: "any" | "retained" | undefined;

  for (const request of requests) {
    if (seenExact.some((existing) => isDeepStrictEqual(existing, request))) {
      return undefined;
    }
    seenExact.push(request);

    if (isGitHubHttps(request) && request.subject === undefined) {
      if (request.binary === ANY_EXECUTABLE) {
        if (openShellGitMode === "retained") {
          return undefined;
        }
        openShellGitMode = "any";
      } else if (
        typeof request.binary === "string" &&
        RETAINED_OPEN_SHELL_GIT_BINARIES.has(request.binary)
      ) {
        if (openShellGitMode === "any") {
          return undefined;
        }
        openShellGitMode = "retained";
      } else {
        return undefined;
      }
      const { binary: _binary, ...destination } = request;
      if (!canonical.some((existing) => isDeepStrictEqual(existing, destination))) {
        canonical.push(destination);
      }
      continue;
    }

    if (request.binary === undefined && request.subject === undefined) {
      return undefined;
    }
    canonical.push({ ...request });
  }
  return canonical;
}

/**
 * Whether the frozen repository injection requests of a revision still match the current
 * admission of its grants. A retained OpenShell revision admitted before `/**` names the legacy
 * Git executables; non-Git routes (like pull request creation) and whole-Agent (`subject`)
 * requests still require an exact match. Newly eligible publication does not change an existing
 * revision; publication that is no longer eligible is refused.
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
