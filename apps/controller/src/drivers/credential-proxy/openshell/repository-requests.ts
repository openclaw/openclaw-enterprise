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

/** Pull request creation was admitted for `gh` only before it moved to `/**`. */
const RETAINED_PULL_REQUEST_CREATION_BINARY = "/usr/local/bin/gh";

type RepositoryRequest = DeploymentRequestMatch | CredentialInjectionRule;

/** The `/**` form of a retained `gh` pull request creation request; other requests as is. */
export function currentRepositoryRequest<T extends RepositoryRequest>(request: T): T {
  const policy = request.requestPolicy;
  const retained =
    request.binary === RETAINED_PULL_REQUEST_CREATION_BINARY &&
    request.host === "api.github.com" &&
    policy?.type === "http" &&
    policy.method === "POST" &&
    /^\/repos\/[^/]+\/[^/]+\/pulls$/u.test(policy.path);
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
 * request creation retained with `gh` compares as `/**`. Other routes and whole-Agent Sandbox
 * (`subject`) requests keep their exact executable or subject.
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

function retainedExactCreationRequest(
  request: CredentialInjectionRule,
): CredentialInjectionRule | undefined {
  const policy = request.requestPolicy;
  if (
    request.host !== "api.github.com" ||
    policy?.type !== "http" ||
    policy.method !== "POST" ||
    !/^\/repos\/[^/]+\/[^/]+\/(?:issues|pulls)\/\*\*$/u.test(policy.path)
  ) {
    return undefined;
  }
  return {
    ...request,
    requestPolicy: { ...policy, path: policy.path.slice(0, -3) },
  };
}

/**
 * Whether the frozen repository injection requests of a revision still match the current
 * admission of its grants. A retained OpenShell revision admitted before `/**` names the legacy
 * Git executables or `gh` for pull request creation; retained exact `POST /issues` and
 * `POST /pulls` requests remain approved when the matching `/**` write subtree is admitted.
 * Other non-Git routes and whole-Agent (`subject`) requests still require an exact match.
 * Newly eligible publication does not change an existing revision; publication that is no
 * longer eligible is refused.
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
  const admittedSubset = admitted.flatMap((request) => {
    if (
      isGitHubHttps(request) ||
      frozenCanonical.some((saved) => isDeepStrictEqual(saved, request))
    ) {
      return [request];
    }
    const exact = retainedExactCreationRequest(request);
    if (exact && frozenCanonical.some((saved) => isDeepStrictEqual(saved, exact))) {
      return [exact];
    }
    return [];
  });
  const approvedCanonical = canonicalizeRepositoryRequests(admittedSubset);
  return approvedCanonical !== undefined && isDeepStrictEqual(frozenCanonical, approvedCanonical);
}
