import { isDeepStrictEqual } from "node:util";
import {
  GitHubRepositoryDiscoveryError,
  GitHubInstallationChangedError,
  type GitHubAppIntegration,
} from "./ports/github-app.ts";
import {
  type GitHubAppInstallation,
  type GitHubAppClient,
  type GitHubAppDiscovery,
  type GitHubNamespaceAccess,
  type GitHubRepositoryDiscovery,
  type GitHubRepositoryLimit,
} from "@openclaw-enterprise/contracts";
import { githubAppInstance } from "./credential-client-instance.ts";
import {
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
  github: GitHubAppIntegration,
  input: { appId: string; privateKey: string },
  signal: AbortSignal,
  ids?: readonly string[],
) {
  try {
    const result = await github.listGitHubInstallations(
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

function narrowGrant(
  installation: GitHubAppInstallation,
  grant: GitHubNamespaceAccess,
): GitHubNamespaceAccess | undefined {
  const { contents, pull_requests, actions } = installation.permissions;
  if (contents !== "read" && contents !== "write") {
    return undefined;
  }
  const access = contents === "write" ? grant.access : "read";
  const apiLimits = {
    ...(access === "write" &&
      grant.apiLimits?.pull_requests === "write" &&
      pull_requests === "write" && { pull_requests: "write" as const }),
    ...(grant.apiLimits?.actions === "read" &&
      (actions === "read" || actions === "write") && { actions: "read" as const }),
  };
  return {
    namespaceId: grant.namespaceId,
    access,
    ...(Object.keys(apiLimits).length && { apiLimits }),
  };
}

export function canGrant(installation: GitHubAppInstallation, grant: GitHubNamespaceAccess) {
  return isDeepStrictEqual(narrowGrant(installation, grant), grant);
}

/** An Installation limit can narrow a Namespace grant, but can never supply one. */
export function effectiveGitHubGrant(
  limit: GitHubRepositoryLimit | undefined,
  namespaceId: string,
  installation?: GitHubAppInstallation,
): GitHubNamespaceAccess | undefined {
  if (!limit || limit.installationLimit === "none") {
    return undefined;
  }
  let grant = limit.namespaces.find((entry) => entry.namespaceId === namespaceId);
  if (grant && limit.installationLimit === "read") {
    grant = {
      namespaceId,
      access: "read",
      ...(grant.apiLimits?.actions === "read" && { apiLimits: { actions: "read" as const } }),
    };
  }
  return grant && installation ? narrowGrant(installation, grant) : grant;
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
  const client = await state.credentialClients.find(clientId);
  const account =
    client?.kind === "github-app"
      ? client.installations?.find((i) => i.installationId === installationId)
      : undefined;
  const policy = await state.credentialClients.githubPolicy(clientId, installationId);
  await withdrawGitHubRepositoryAccess(
    state,
    clientId,
    installationId,
    (source, revision) => {
      const grants = revision.sandboxPolicy?.repositoryNetworkPolicy?.grants;
      if (
        ["issues", "pull_requests", "actions"].some((resource) => {
          const needed = source.scope.permissions[resource];
          const current = account?.permissions[resource];
          return (
            needed !== undefined &&
            (account?.suspended || (current !== needed && current !== "write"))
          );
        })
      ) {
        return true;
      }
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
        const assignment = effectiveGitHubGrant(limit, revision.namespaceId);
        return (
          !assignment ||
          (source.scope.permissions.actions === "read" &&
            assignment.apiLimits?.actions !== "read") ||
          (grant.access === "write" &&
            (assignment.access !== "write" ||
              (source.scope.permissions.pull_requests === "write" &&
                assignment.apiLimits?.pull_requests !== "write")))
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
  requestId?: string,
) {
  if (next.some((i) => new URL(i.tokenUrl).origin !== client.githubOrigin)) {
    throw changed();
  }
  if (client.fixedTokenUrls && next.some((i) => !client.allowedTokenUrls.includes(i.tokenUrl))) {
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
            const narrower = narrowGrant(installation, grant);
            if (narrower) {
              remaining.push(narrower);
            }
          }
        }
        await store.setGitHubAssignments(client.id, old.installationId, {
          repositoryId: repo.repositoryId,
          repository: repo.repository,
          namespaces: remaining,
        });
      }
    }
    await withdrawOutsidePolicy(state, client.id, old.installationId, requestId);
  }
  await store.advanceGitHubPolicy();
}

async function observeInstallations(
  state: PlatformUnitOfWork,
  client: LiveClient,
  observed: ReadonlyMap<string, GitHubAppInstallation | undefined>,
) {
  const next = client.installations.flatMap((old) => {
    // Only an exact check can record a missing installation. An unchecked
    // account keeps its approval, including when a different lookup failed.
    if (!observed.has(old.installationId)) {
      return [old];
    }
    const remaining = remainingApproval(old, observed.get(old.installationId));
    return remaining ? [remaining] : [];
  });
  if (!isDeepStrictEqual(next, client.installations)) {
    await state.credentialClients.lockGitHubPolicy();
    await replaceApprovals(state, client, next);
  }
}

async function stored(
  state: PlatformUnitOfWork,
  client: LiveClient,
  integration: (expected?: string) => GitHubAppIntegration,
) {
  if (client.namespaceId && (await exactNamespace(state, client.namespaceId)).status !== "ready") {
    throw changed();
  }
  const github = integration(client.tokenServiceInstanceId);
  return {
    github,
    key: {
      ...githubAppInstance(client),
      origin: client.githubOrigin,
      allowedTokenUrls: client.allowedTokenUrls,
    },
  };
}

function unavailable(error: unknown, requiresSecretReveal: boolean) {
  if (error instanceof GitHubRepositoryDiscoveryError) {
    return new GitHubDiscoveryUnavailableError(error.reason);
  }
  return new GitHubDiscoveryUnavailableError(requiresSecretReveal ? "openshell" : "incomplete");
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
  integration: (expected?: string) => GitHubAppIntegration,
  signal: AbortSignal,
  actorId: string,
  ids?: readonly string[],
) {
  const { id } = client;
  const { github, key } = await stored(state, client, integration);
  const observed = new Map<string, GitHubAppInstallation | undefined>();
  async function read(selected?: readonly string[]) {
    signal.throwIfAborted();
    const result = await github.listGitHubInstallations(key, signal, selected);
    if (result.appId !== client.appId) {
      throw changed();
    }
    for (const installationId of selected ?? []) {
      observed.set(installationId, undefined);
    }
    for (const item of result.installations) {
      observed.set(item.installationId, item);
    }
    return result;
  }

  let result: GitHubAppDiscovery | Error;
  try {
    if (ids) {
      // Check existing approvals independently. A failed check for another
      // account must never erase evidence of a suspension. New accounts can
      // share one check because none of them has access yet.
      const approved = new Set(client.installations.map((i) => i.installationId));
      const added = ids.filter((id) => !approved.has(id));
      const groups = ids.filter((id) => approved.has(id)).map((id) => [id]);
      if (added.length) {
        groups.push(added);
      }
      let app: GitHubAppDiscovery | undefined;
      for (const group of groups) {
        app = await read(group);
      }
      if (!app) {
        throw changed();
      }
      result = { ...app, installations: [...observed.values()].filter((i) => i !== undefined) };
    } else {
      result = await read();
      // An account can move between pages. Verify each omission directly.
      for (const { installationId } of client.installations) {
        if (!observed.has(installationId)) {
          const checked = await read([installationId]);
          if (checked.installations.length) {
            throw changed();
          }
        }
      }
    }
  } catch (error) {
    result = unavailable(error, github.limits.requiresSecretReveal);
  }
  await observeInstallations(state, client, observed);
  await auditDiscovery(state, actorId, id, result instanceof Error);
  return result;
}

export async function discoverGitHubRepositories(
  state: PlatformUnitOfWork,
  client: LiveClient,
  installationId: string,
  integration: (expected?: string) => GitHubAppIntegration,
  signal: AbortSignal,
  actorId: string,
): Promise<(GitHubRepositoryDiscovery & { paths: ReadonlyMap<string, string> }) | Error> {
  const { id } = client;
  const { github, key } = await stored(state, client, integration);
  const approval = client.installations.find((i) => i.installationId === installationId);
  if (!approval || !client.allowedTokenUrls.includes(approval.tokenUrl)) {
    throw changed();
  }
  let current: GitHubRepositoryDiscovery;
  try {
    const policy = await state.credentialClients.githubPolicy(id, installationId);
    const assigned = policy.repositories.map(({ repositoryId, repository }) => ({
      repositoryId,
      repository,
    }));
    current = await github.listGitHubRepositories(key, approval, signal, assigned);
    if (!sameAccount(approval, current.installation)) {
      throw changed();
    }
  } catch (error) {
    await auditDiscovery(state, actorId, id, true, installationId);
    if (error instanceof GitHubInstallationChangedError) {
      await observeInstallations(state, client, new Map([[installationId, error.installation]]));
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
    return unavailable(error, github.limits.requiresSecretReveal);
  }
  const paths = new Map(
    current.repositories.map((r) => [r.repositoryId, r.repository.toLowerCase()]),
  );
  await withdrawRepositories(state, id, installationId, (ref, path) => paths.get(ref) !== path);
  const cancelled = signal.aborted;
  await auditDiscovery(state, actorId, id, cancelled, installationId);
  return cancelled ? new GitHubDiscoveryUnavailableError("incomplete") : { ...current, paths };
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
      await state.credentialClients.setGitHubAssignments(id, installationId, {
        repositoryId: repo.repositoryId,
        repository: repo.repository,
        namespaces: [],
      });
    }
    await withdrawOutsidePolicy(state, id, installationId);
    await state.credentialClients.advanceGitHubPolicy();
  }
}
