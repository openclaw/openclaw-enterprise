import { isDeepStrictEqual } from "node:util";
import { maxGitHubPolicyRepositories } from "@openclaw-enterprise/contracts";
import type {
  AuditEvent,
  GitHubAppInstallation,
  GitHubRepositoryChange,
  GitHubRepositoryLimit,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ResourceStateConflictError } from "./errors.ts";
import {
  type LiveClient,
  canGrant,
  changed,
  discoverGitHubInstallations,
  discoverGitHubRepositories,
  replaceApprovals,
  requireLiveClient,
  reviewedInstallations,
  withdrawOutsidePolicy,
} from "./github-discovery.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { lockNamespace } from "./resource-scope.ts";

type Hold = (state: PlatformUnitOfWork) => Promise<void>;
type Selection = { version: string; installations: readonly GitHubAppInstallation[] };
type Changes = { version: string; changes: readonly GitHubRepositoryChange[] };

function onlyNarrows(change: GitHubRepositoryChange, old: GitHubRepositoryLimit | undefined) {
  return (
    !!old &&
    change.repository === old.repository &&
    (old.access === "write" || change.access !== "write") &&
    change.namespaces.every((grant) =>
      old.namespaces.some(
        (before) =>
          before.namespaceId === grant.namespaceId &&
          (before.access === "write" || grant.access === "read") &&
          (!grant.apiLimits || !!before.apiLimits),
      ),
    )
  );
}

export function createGitHubAdministration(
  transactions: Pick<ControllerTransactions, "transact" | "requireIndependentMutation">,
  authorize: (actor: string, state?: PlatformUnitOfWork, hold?: Hold) => Promise<void>,
  holdAuthority: Hold,
  owner: (expected?: string) => TokenServiceDriver,
  signal: () => AbortSignal,
) {
  const { transact } = transactions;
  // Recheck the caller after any Client lock wait. Commit observed losses and
  // the signer audit even if the caller can no longer see the result or save it.
  async function review<T>(
    actor: string,
    id: string,
    hold: Hold | undefined,
    work: (state: PlatformUnitOfWork, client: LiveClient) => Promise<T>,
  ) {
    transactions.requireIndependentMutation("GitHub discovery");
    await authorize(actor);
    const result = await transact(
      async (state) => {
        const client = await state.credentialClients.lockForGitHubReview(id);
        await authorize(actor, state, hold);
        requireLiveClient(client);
        return work(state, client);
      },
      { readCommitted: true },
    );
    if (result instanceof Error) {
      throw result;
    }
    await authorize(actor);
    return result as Exclude<T, Error>;
  }

  async function save<T>(
    actor: string,
    hold: Hold | undefined,
    work: (state: PlatformUnitOfWork) => Promise<T>,
  ) {
    return transact(
      async (state) => {
        await holdAuthority(state);
        await authorize(actor, state, hold);
        return work(state);
      },
      { readCommitted: true },
    );
  }

  async function listGitHubAppInstallations(
    actor: string,
    id: string,
    savedOnly: boolean,
    hold?: Hold,
  ) {
    return review(actor, id, hold, async (state, client) => {
      const current = savedOnly
        ? undefined
        : await discoverGitHubInstallations(state, client, owner, signal(), actor);
      if (current instanceof Error) {
        return current;
      }
      const version = await state.credentialClients.lockGitHubPolicy();
      const updated = current ? await state.credentialClients.find(id) : client;
      requireLiveClient(updated);
      return {
        appId: client.appId,
        ...(current && { appName: current.appName, installations: current.installations }),
        version,
        approved: updated.installations,
      };
    });
  }

  async function updateGitHubAppInstallations(
    actor: string,
    id: string,
    input: Selection,
    audit: AuditEvent,
    hold?: Hold,
  ) {
    const current = await review(actor, id, hold, async (state, client) => {
      // An administrator may keep a narrower approval while adding another account.
      const retained = client.installations.filter((old) =>
        input.installations.some((i) => isDeepStrictEqual(old, i)),
      );
      const ids = input.installations
        .filter((i) => !retained.some((old) => isDeepStrictEqual(old, i)))
        .map((i) => i.installationId);
      if (!ids.length) {
        return retained;
      }
      const result = await discoverGitHubInstallations(state, client, owner, signal(), actor, ids);
      return result instanceof Error ? result : [...retained, ...result.installations];
    });
    const reviewed = reviewedInstallations(input.installations, current);
    return save(actor, hold, async (state) => {
      const store = state.credentialClients;
      const client = await store.lockForGitHubReview(id);
      requireLiveClient(client);
      const driver = owner(client.tokenServiceInstanceId);
      if ((await store.lockGitHubPolicy()) !== input.version) {
        throw changed();
      }
      await replaceApprovals(
        state,
        client,
        reviewed,
        driver.githubAppCustody === "openshell",
        audit.requestId,
      );
      await state.audit.append({
        ...audit,
        details: { ...audit.details, installationIds: reviewed.map((i) => i.installationId) },
      });
      const updated = await store.find(id);
      requireLiveClient(updated);
      return updated;
    });
  }

  async function listGitHubAppRepositories(
    actor: string,
    id: string,
    installationId: string,
    savedOnly: boolean,
    hold?: Hold,
  ) {
    return review(actor, id, hold, async (state, client) => {
      const current = savedOnly
        ? undefined
        : await discoverGitHubRepositories(state, client, installationId, owner, signal(), actor);
      if (current instanceof Error) {
        return current;
      }
      const installation = client.installations.find((i) => i.installationId === installationId);
      if (!installation) {
        throw changed();
      }
      const visible = new Set(current?.repositories.map((r) => r.repositoryId));
      const policy = await state.credentialClients.githubPolicy(id, installationId, true);
      return {
        installation,
        ...(current && { repositories: current.repositories }),
        version: policy.version,
        limits: policy.repositories.filter(
          (r) => savedOnly || visible.has(r.repositoryId) || r.namespaces.length,
        ),
      };
    });
  }

  async function updateGitHubAppRepositories(
    actor: string,
    id: string,
    installationId: string,
    input: Changes,
    audit: AuditEvent,
    hold?: Hold,
  ) {
    const ids = input.changes.map((r) => r.repositoryId);
    if (!ids.length || new Set(ids).size !== ids.length) {
      throw changed();
    }
    // Finish discovery separately. If GitHub removed a repository, its withdrawal
    // must commit even though the resulting policy version invalidates this save.
    const verified = await review(actor, id, hold, async (state, client) => {
      if (!client.installations.some((i) => i.installationId === installationId)) {
        throw changed();
      }
      const policy = await state.credentialClients.githubPolicy(id, installationId, true);
      if (policy.version !== input.version) {
        throw changed();
      }
      const saved = new Map(policy.repositories.map((r) => [r.repositoryId, r]));
      if (input.changes.every((r) => onlyNarrows(r, saved.get(r.repositoryId)))) {
        return undefined;
      }
      return discoverGitHubRepositories(state, client, installationId, owner, signal(), actor);
    });
    return save(actor, hold, async (state) => {
      const store = state.credentialClients;
      const namespaceIds = new Set(
        input.changes.flatMap((r) => r.namespaces.map((n) => n.namespaceId)),
      );
      const client = await store.lockForGitHubReview(id, input.changes);
      requireLiveClient(client);
      for (const ns of [...namespaceIds].sort()) {
        if ((await lockNamespace(state, ns)).status !== "ready") {
          throw changed();
        }
      }
      const installation = client.installations.find((i) => i.installationId === installationId);
      if (!installation || (await store.lockGitHubPolicy()) !== input.version) {
        throw changed();
      }
      const policy = await store.githubPolicy(id, installationId, true);
      const saved = new Map(policy.repositories.map((r) => [r.repositoryId, r]));
      const observed = new Map(verified?.repositories.map((r) => [r.repositoryId, r.repository]));
      const affected = await store.githubAssignments(ids);
      for (const change of input.changes) {
        const { access, namespaces, repositoryId } = change;
        const old = saved.get(repositoryId);
        if (!onlyNarrows(change, old) && observed.get(repositoryId) !== change.repository) {
          throw changed();
        }
        if (
          (access === "none" && namespaces.length) ||
          new Set(namespaces.map((n) => n.namespaceId)).size !== namespaces.length ||
          namespaces.some(
            (n) =>
              (client.namespaceId && n.namespaceId !== client.namespaceId) ||
              (n.access === "write" && access !== "write") ||
              !canGrant(installation, n),
          )
        ) {
          throw new ResourceStateConflictError(
            "Keep each Namespace assignment within the Client scope, approved GitHub permissions and Installation limit.",
          );
        }
        await store.setGitHubLimit(change);
        await store.setGitHubAssignments(id, installationId, repositoryId, namespaces);
      }
      // Bound the complete saved catalog, including assignments from earlier edits.
      if (namespaceIds.size) {
        const assigned = await store.githubPolicy(id, installationId);
        const counts = new Map<string, number>();
        for (const repo of assigned.repositories) {
          for (const { namespaceId } of repo.namespaces) {
            const count = (counts.get(namespaceId) ?? 0) + 1;
            if (count > maxGitHubPolicyRepositories) {
              throw new ResourceStateConflictError(
                `Assign at most ${maxGitHubPolicyRepositories} repositories per Namespace for this Client and GitHub account.`,
              );
            }
            counts.set(namespaceId, count);
          }
        }
      }
      for (const pair of affected) {
        await withdrawOutsidePolicy(state, pair.clientId, pair.installationId, audit.requestId);
      }
      const version = await store.advanceGitHubPolicy();
      await state.audit.append({
        ...audit,
        details: {
          ...audit.details,
          githubInstallationId: installationId,
          repositoryIds: ids,
          version,
        },
      });
      return { version };
    });
  }
  return {
    listGitHubAppInstallations,
    updateGitHubAppInstallations,
    listGitHubAppRepositories,
    updateGitHubAppRepositories,
  };
}
