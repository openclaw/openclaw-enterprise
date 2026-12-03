import { isDeepStrictEqual } from "node:util";
import {
  GitHubRepositoryDiscoveryError,
  GitHubInstallationChangedError,
  type GitHubAppInstallation,
  type GitHubAppClient,
  type GitHubAppDiscovery,
  type GitHubNamespaceAccess,
  type GitHubRepositoryDiscovery,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { githubAppInstance } from "./credential-client-instance.ts";
import {
  DependencyUnavailableError,
  GitHubDiscoveryUnavailableError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import { withdrawGitHubRepositoryAccess } from "./github-withdrawal.ts";
import type { StoredCredentialClient } from "./ports/credential-clients.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { exactNamespace } from "./resource-scope.ts";

export type LiveClient = StoredCredentialClient &
  GitHubAppClient & {
    readonly installations: readonly GitHubAppInstallation[];
    readonly githubOrigin: string;
  };

export function requireLiveClient(
  client: StoredCredentialClient | undefined,
): asserts client is LiveClient {
  if (
    client?.kind !== "github-app" ||
    !client.installations ||
    !client.githubOrigin ||
    !client.tokenServiceInstanceId
  ) {
    throw new ScopeViolationError(
      "Choose a registered GitHub App with live installation approvals.",
    );
  }
}

export function changed() {
  return new ResourceStateConflictError(
    "GitHub access or its approval changed. Reload and review the selection.",
  );
}

export function reviewedInstallations(
  reviewed: readonly GitHubAppInstallation[],
  current: readonly GitHubAppInstallation[],
) {
  const ids = new Set<string>();
  return reviewed.map((selection) => {
    const verified = current.find((i) => i.installationId === selection.installationId);
    if (
      !verified ||
      verified.suspended ||
      ids.has(verified.installationId) ||
      !isDeepStrictEqual(verified, selection)
    ) {
      throw changed();
    }
    ids.add(verified.installationId);
    return verified;
  });
}

export async function suppliedApp(
  driver: TokenServiceDriver,
  input: { appId: string; privateKey: string },
  signal: AbortSignal,
  ids?: readonly string[],
) {
  if (!driver.githubAppCustody || !driver.listGitHubInstallations) {
    throw new DependencyUnavailableError("GitHub App discovery is unavailable.");
  }
  try {
    const result = await driver.listGitHubInstallations(
      { appId: input.appId, privateKey: input.privateKey },
      signal,
      ids,
    );
    if (result.appId === input.appId) {
      return result;
    }
  } catch {
    // Never forward a signer or transport error. It may include private material.
  }
  throw new GitHubDiscoveryUnavailableError("verification");
}

export function canGrant(installation: GitHubAppInstallation, grant: GitHubNamespaceAccess) {
  return (
    ["read", "write"].includes(installation.permissions.contents ?? "") &&
    (grant.access === "read" || installation.permissions.contents === "write") &&
    (!grant.apiLimits ||
      (grant.access === "write" && installation.permissions.pull_requests === "write"))
  );
}

function sameAccount(left: GitHubAppInstallation, right: GitHubAppInstallation) {
  return (
    !right.suspended &&
    left.installationId === right.installationId &&
    left.tokenUrl === right.tokenUrl &&
    left.accountId === right.accountId &&
    left.accountType === right.accountType &&
    left.accountLogin === right.accountLogin
  );
}

// New GitHub permissions must never restore a previously removed local grant.
function remainingApproval(
  before: GitHubAppInstallation,
  current: GitHubAppInstallation | undefined,
) {
  if (!current || !sameAccount(before, current)) {
    return undefined;
  }
  const levels = ["none", "read", "write", "admin"];
  const permissions: Record<string, string> = {};
  for (const [name, level] of Object.entries(before.permissions)) {
    const now = current.permissions[name];
    if (now !== undefined) {
      permissions[name] = levels.indexOf(now) < levels.indexOf(level) ? now : level;
    }
  }
  return { ...before, permissions };
}

/** Check only the repositories the revision can use. A shared Source can contain more. */
export async function withdrawOutsidePolicy(
  state: PlatformUnitOfWork,
  clientId: string,
  installationId: string,
  requestId?: string,
) {
  const policy = await state.credentialClients.githubPolicy(clientId, installationId);
  await withdrawGitHubRepositoryAccess(
    state,
    clientId,
    installationId,
    (source, revision) => {
      const grants = revision.sandboxPolicy?.repositoryNetworkPolicy?.grants;
      if (!grants?.length) {
        return true;
      }
      return grants.some((grant) => {
        const pin = source.scope.repositories.find(
          (r) => r.repository.toLowerCase() === grant.repository,
        );
        const limit = policy.repositories.find(
          (r) =>
            r.repositoryId === pin?.repositoryId && r.repository.toLowerCase() === grant.repository,
        );
        const assignment = limit?.namespaces.find((n) => n.namespaceId === revision.namespaceId);
        return (
          !assignment ||
          (grant.access === "write" &&
            (assignment.access !== "write" || limit?.access !== "write")) ||
          (grant.access === "write" &&
            source.scope.permissions.pull_requests === "write" &&
            !assignment.apiLimits)
        );
      });
    },
    new Date().toISOString(),
    requestId,
  );
}

/** The caller holds the Client and policy locks. Keep existing grants only for the same account. */
export async function replaceApprovals(
  state: PlatformUnitOfWork,
  client: LiveClient,
  next: readonly GitHubAppInstallation[],
  fixedUrls: boolean,
  requestId?: string,
) {
  if (next.some((i) => new URL(i.tokenUrl).origin !== client.githubOrigin)) {
    throw changed();
  }
  if (fixedUrls && next.some((i) => !client.allowedTokenUrls.includes(i.tokenUrl))) {
    throw new ResourceStateConflictError(
      "OpenShell fixes mint URLs at registration. Register a separate Client for this installation.",
    );
  }
  const store = state.credentialClients;
  await store.setGitHubInstallations(client.id, next);
  for (const old of client.installations) {
    const installation = next.find((i) => i.installationId === old.installationId);
    if (isDeepStrictEqual(old, installation)) {
      continue;
    }
    if (installation) {
      const policy = await store.githubPolicy(client.id, old.installationId);
      for (const repo of policy.repositories) {
        const remaining: GitHubNamespaceAccess[] = [];
        if (sameAccount(old, installation)) {
          for (const grant of repo.namespaces) {
            const access = installation.permissions.contents === "write" ? grant.access : "read";
            const narrower = {
              namespaceId: grant.namespaceId,
              access,
              ...(canGrant(installation, grant) &&
                grant.apiLimits && { apiLimits: grant.apiLimits }),
            };
            if (canGrant(installation, narrower)) {
              remaining.push(narrower);
            }
          }
        }
        await store.setGitHubAssignments(
          client.id,
          old.installationId,
          repo.repositoryId,
          remaining,
        );
      }
    }
    await withdrawOutsidePolicy(state, client.id, old.installationId, requestId);
  }
  await store.advanceGitHubPolicy();
}

async function observeInstallations(
  state: PlatformUnitOfWork,
  client: LiveClient,
  observed: readonly GitHubAppInstallation[],
  fixed: boolean,
  only?: readonly string[],
) {
  const next = client.installations.flatMap((old) => {
    if (only && !only.includes(old.installationId)) {
      return [old];
    }
    const remaining = remainingApproval(
      old,
      observed.find((i) => i.installationId === old.installationId),
    );
    return remaining ? [remaining] : [];
  });
  if (!isDeepStrictEqual(next, client.installations)) {
    await state.credentialClients.lockGitHubPolicy();
    await replaceApprovals(state, client, next, fixed);
  }
}

async function stored(
  state: PlatformUnitOfWork,
  client: LiveClient,
  owner: (expected?: string) => TokenServiceDriver,
) {
  if (client.namespaceId && (await exactNamespace(state, client.namespaceId)).status !== "ready") {
    throw changed();
  }
  const driver = owner(client.tokenServiceInstanceId);
  if (!driver.githubAppCustody) {
    throw new DependencyUnavailableError(
      "The selected TokenService cannot discover GitHub access.",
    );
  }
  return {
    driver,
    fixed: driver.githubAppCustody === "openshell",
    key: {
      ...githubAppInstance(client),
      origin: client.githubOrigin,
      allowedTokenUrls: client.allowedTokenUrls,
    },
  };
}

function unavailable(error: unknown, fixed: boolean) {
  if (error instanceof GitHubRepositoryDiscoveryError) {
    return new GitHubDiscoveryUnavailableError(error.reason);
  }
  return new GitHubDiscoveryUnavailableError(fixed ? "openshell" : "incomplete");
}

async function auditDiscovery(
  state: PlatformUnitOfWork,
  actorId: string,
  clientId: string,
  failed: boolean,
  installationId?: string,
) {
  const installation = await state.installations.getInstallation();
  if (!installation) {
    throw changed();
  }
  await state.audit.append({
    id: `aud_${crypto.randomUUID()}`,
    installationId: installation.id,
    occurredAt: new Date().toISOString(),
    kind: "access",
    actorId,
    source: "occ",
    action: "openclaw.credential_clients.github_app.discover",
    resource: { kind: "installation", id: installation.id },
    outcome: failed ? "failure" : "success",
    details: {
      credentialClientId: clientId,
      ...(installationId && { githubInstallationId: installationId }),
    },
  });
}

// Return a sanitized failure so the independent transaction commits the audit and
// any confirmed loss before the caller refuses the request. Never infer loss from an outage.
export async function discoverGitHubInstallations(
  state: PlatformUnitOfWork,
  client: LiveClient,
  owner: (expected?: string) => TokenServiceDriver,
  signal: AbortSignal,
  actorId: string,
  ids?: readonly string[],
) {
  const { id } = client;
  const { driver, key, fixed } = await stored(state, client, owner);
  let current: GitHubAppDiscovery;
  try {
    if (!driver.listGitHubInstallations) {
      throw changed();
    }
    current = await driver.listGitHubInstallations(key, signal, ids);
    if (current.appId !== client.appId) {
      throw changed();
    }
    // An account can move to an earlier page during enumeration. Inspect
    // missing approvals by ID before treating their absence as a removal.
    if (!ids) {
      const seen = new Set(current.installations.map((i) => i.installationId));
      const missing = client.installations
        .map((i) => i.installationId)
        .filter((id) => !seen.has(id));
      if (missing.length) {
        const checked = await driver.listGitHubInstallations(key, signal, missing);
        if (checked.appId !== client.appId || checked.installations.length) {
          throw changed();
        }
      }
    }
  } catch (error) {
    await auditDiscovery(state, actorId, id, true);
    return unavailable(error, fixed);
  }
  await observeInstallations(state, client, current.installations, fixed, ids);
  await auditDiscovery(state, actorId, id, false);
  return current;
}

export async function discoverGitHubRepositories(
  state: PlatformUnitOfWork,
  client: LiveClient,
  installationId: string,
  owner: (expected?: string) => TokenServiceDriver,
  signal: AbortSignal,
  actorId: string,
): Promise<GitHubRepositoryDiscovery | Error> {
  const { id } = client;
  const { driver, key, fixed } = await stored(state, client, owner);
  const approval = client.installations.find((i) => i.installationId === installationId);
  if (!approval || !client.allowedTokenUrls.includes(approval.tokenUrl)) {
    throw changed();
  }
  let current: GitHubRepositoryDiscovery;
  try {
    if (!driver.listGitHubRepositories) {
      throw changed();
    }
    const policy = await state.credentialClients.githubPolicy(id, installationId);
    const assigned = policy.repositories.map(({ repositoryId, repository }) => ({
      repositoryId,
      repository,
    }));
    current = await driver.listGitHubRepositories(key, approval, signal, assigned);
    if (!sameAccount(approval, current.installation)) {
      throw changed();
    }
  } catch (error) {
    await auditDiscovery(state, actorId, id, true, installationId);
    if (error instanceof GitHubInstallationChangedError) {
      await observeInstallations(
        state,
        client,
        error.installation ? [error.installation] : [],
        fixed,
        [installationId],
      );
      return changed();
    }
    if (error instanceof GitHubRepositoryDiscoveryError && error.removed.length) {
      // A later timeout or cleanup failure cannot undo an earlier exact check.
      // Only the confirmed ID and path pairs are evidence of loss.
      const removed = new Map(
        error.removed.map((r) => [r.repositoryId, r.repository.toLowerCase()]),
      );
      await withdrawRepositories(
        state,
        id,
        installationId,
        (ref, path) => removed.get(ref) === path,
      );
    }
    return unavailable(error, fixed);
  }
  const paths = new Map(
    current.repositories.map((r) => [r.repositoryId, r.repository.toLowerCase()]),
  );
  await withdrawRepositories(state, id, installationId, (ref, path) => paths.get(ref) !== path);
  const cancelled = signal.aborted;
  await auditDiscovery(state, actorId, id, cancelled, installationId);
  return cancelled ? new GitHubDiscoveryUnavailableError("incomplete") : current;
}

async function withdrawRepositories(
  state: PlatformUnitOfWork,
  id: string,
  installationId: string,
  removed: (repositoryId: string, path: string) => boolean,
) {
  // Compare with the current assignments after concurrent policy edits have committed.
  await state.credentialClients.lockGitHubPolicy();
  const policy = await state.credentialClients.githubPolicy(id, installationId);
  const lost = policy.repositories.filter((r) =>
    removed(r.repositoryId, r.repository.toLowerCase()),
  );
  if (lost.length) {
    for (const repo of lost) {
      await state.credentialClients.setGitHubAssignments(id, installationId, repo.repositoryId, []);
    }
    await withdrawOutsidePolicy(state, id, installationId);
    await state.credentialClients.advanceGitHubPolicy();
  }
}
