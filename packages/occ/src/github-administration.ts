import { isDeepStrictEqual } from "node:util";
import { maxGitHubPolicyRepositories } from "@openclaw-enterprise/contracts";
import type {
  AuditEvent,
  TokenServiceDriver,
  GitHubAppInstallation,
  GitHubInstallationLimitChange,
  GitHubRepositoryChange,
  GitHubRepositoryLimit,
} from "@openclaw-enterprise/contracts";
import type { GitHubAppIntegration } from "./ports/github-app.ts";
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
import {
  reviewGitHubClient,
  stageEndpoints,
  syncEndpoints,
  tokenUrls,
} from "./github-endpoints.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { lockNamespace } from "./resource-scope.ts";

type Hold = (state: PlatformUnitOfWork) => Promise<void>;
type Selection = { version: string; installations: readonly GitHubAppInstallation[] };
export type GitHubRepositoryUpdate = { version: string } & (
  | { changes: readonly GitHubRepositoryChange[] }
  | { installationLimits: readonly GitHubInstallationLimitChange[] }
);

function onlyNarrows(
  change: GitHubRepositoryChange | GitHubInstallationLimitChange,
  old: GitHubRepositoryLimit | undefined,
) {
  if (!old || old.repository !== change.repository) {
    return false;
  }
  if ("access" in change) {
    return (
      change.access === "none" || (change.access === "read" && old.installationLimit !== "none")
    );
  }
  return change.namespaces.every((grant) =>
    old.namespaces.some(
      (before) =>
        before.namespaceId === grant.namespaceId &&
        (before.access === "write" || grant.access === "read") &&
        (!grant.apiLimits || !!before.apiLimits),
    ),
  );
}

export function createGitHubAdministration(
  transactions: Pick<ControllerTransactions, "transact" | "requireIndependentMutation">,
  authorize: (actor: string, state?: PlatformUnitOfWork, hold?: Hold) => Promise<void>,
  holdAuthority: Hold,
  integration: (expected?: string) => GitHubAppIntegration,
  owner: (instance?: string) => TokenServiceDriver,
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
    const result = await reviewGitHubClient(
      transactions,
      id,
      owner,
      signal,
      async (state, client) => {
        await authorize(actor, state, hold);
        return work(state, client);
      },
      hold,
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
        : await discoverGitHubInstallations(state, client, integration, signal(), actor);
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
      const limit = integration(client.tokenServiceInstanceId).limits.tokenUrlLimit;
      if (limit !== undefined && input.installations.length > limit) {
        throw new ResourceStateConflictError(`Select up to ${limit} GitHub installations.`);
      }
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
      const result = await discoverGitHubInstallations(
        state,
        client,
        integration,
        signal(),
        actor,
        ids,
      );
      return result instanceof Error ? result : [...retained, ...result.installations];
    });
    const reviewed = reviewedInstallations(input.installations, current);
    const urls = tokenUrls(reviewed);
    const record = async (
      state: PlatformUnitOfWork,
      items: readonly GitHubAppInstallation[],
      event: AuditEvent,
    ) => {
      await state.audit.append({
        ...event,
        details: { ...audit.details, installationIds: items.map((i) => i.installationId) },
      });
    };
    async function locked(state: PlatformUnitOfWork, version: string) {
      const store = state.credentialClients;
      const client = await store.lockForGitHubReview(id);
      requireLiveClient(client);
      integration(client.tokenServiceInstanceId);
      if ((await store.lockGitHubPolicy()) !== version) {
        throw changed();
      }
      return client;
    }

    const staged = await save(actor, hold, async (state) => {
      const client = await locked(state, input.version);
      const endpoints = client.endpointState;
      if (
        !endpoints ||
        (!endpoints.pending &&
          !endpoints.superseded?.length &&
          isDeepStrictEqual([...endpoints.urls].sort(), urls) &&
          isDeepStrictEqual(tokenUrls(client.installations), urls))
      ) {
        await replaceApprovals(state, client, reviewed, audit.requestId);
        await record(state, reviewed, audit);
        const saved = await state.credentialClients.find(id);
        requireLiveClient(saved);
        return { saved };
      }
      // Persist removals and the reviewed target before a Gateway write. A
      // concurrent review must not publish either request against a stale version.
      const kept = client.installations.filter((item) => urls.includes(item.tokenUrl));
      let version = input.version;
      if (kept.length !== client.installations.length) {
        version = await replaceApprovals(state, client, kept, audit.requestId);
        await record(state, kept, { ...audit, id: `aud_${crypto.randomUUID()}` });
      }
      // An older timed-out removal can still land if the Gateway currently
      // shows the desired list: an identical replacement would not advance its
      // version. Confirm the retained subset before restoring that account.
      const outstanding = [
        ...(endpoints.superseded ?? []),
        ...(endpoints.pending ? [endpoints.pending] : []),
      ];
      const narrow =
        kept.length < reviewed.length &&
        outstanding.some((prior) => urls.some((url) => !prior.includes(url)));
      const pending = narrow ? tokenUrls(kept) : urls;
      await stageEndpoints(state, client, pending);
      return { version, pending };
    });
    if (staged.saved) {
      return staged.saved;
    }
    const sync = async (state: PlatformUnitOfWork, expected: readonly string[]) => {
      const client = await locked(state, staged.version);
      if (!isDeepStrictEqual(client.endpointState?.pending, expected)) {
        throw changed();
      }
      await syncEndpoints(state, client, owner, signal());
      return client;
    };
    if (!isDeepStrictEqual(staged.pending, urls)) {
      await save(actor, hold, async (state) => {
        await sync(state, staged.pending);
        const narrowed = await state.credentialClients.find(id);
        requireLiveClient(narrowed);
        await stageEndpoints(state, narrowed, urls);
      });
    }
    return save(actor, hold, async (state) => {
      const client = await sync(state, urls);
      const changedApprovals = !isDeepStrictEqual(client.installations, reviewed);
      if (changedApprovals) {
        await replaceApprovals(state, client, reviewed, audit.requestId);
      }
      if (staged.version === input.version || changedApprovals) {
        await record(state, reviewed, audit);
      }
      const updated = await state.credentialClients.find(id);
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
        : await discoverGitHubRepositories(
            state,
            client,
            installationId,
            integration,
            signal(),
            actor,
          );
      if (current instanceof Error) {
        return current;
      }
      const installation = client.installations.find((i) => i.installationId === installationId);
      if (!installation) {
        throw changed();
      }
      const visible = new Map(current?.repositories.map((r) => [r.repositoryId, r.repository]));
      const policy = await state.credentialClients.githubPolicy(id, installationId, true);
      return {
        installation,
        ...(current && { repositories: current.repositories }),
        version: policy.version,
        limits: policy.repositories.flatMap((row) => {
          // An Installation maximum follows the ID. Show the current name
          // without moving any other Client's grants to that path.
          const repository = visible.get(row.repositoryId);
          if (savedOnly || row.namespaces.length) {
            return [row];
          }
          return repository ? [{ ...row, repository }] : [];
        }),
      };
    });
  }

  async function updateGitHubAppRepositories(
    actor: string,
    id: string,
    installationId: string,
    input: GitHubRepositoryUpdate,
    audit: AuditEvent,
    hold?: Hold,
  ) {
    const restrictInstallation = "installationLimits" in input;
    if (restrictInstallation && "changes" in input) {
      throw changed();
    }
    const changes = restrictInstallation ? input.installationLimits : input.changes;
    const ids = changes.map((r) => r.repositoryId);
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
      if (changes.every((r) => onlyNarrows(r, saved.get(r.repositoryId)))) {
        return undefined;
      }
      return discoverGitHubRepositories(
        state,
        client,
        installationId,
        integration,
        signal(),
        actor,
      );
    });
    return save(actor, hold, async (state) => {
      const store = state.credentialClients;
      const namespaceIds = restrictInstallation
        ? []
        : [...new Set(input.changes.flatMap((r) => r.namespaces.map((n) => n.namespaceId)))].sort();
      const client = await store.lockForGitHubReview(
        id,
        restrictInstallation ? { repositoryIds: ids } : { namespaceIds },
      );
      requireLiveClient(client);
      for (const ns of namespaceIds) {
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
      for (const change of changes) {
        if (
          !onlyNarrows(change, saved.get(change.repositoryId)) &&
          observed.get(change.repositoryId) !== change.repository
        ) {
          throw changed();
        }
      }
      // Capture affected pairs before a denial removes their assignments.
      // Only a separate Installation edit can write through other Clients.
      const affected = restrictInstallation
        ? await store.githubAssignments(ids)
        : [{ clientId: id, installationId }];
      if (restrictInstallation) {
        for (const limit of input.installationLimits) {
          await store.setGitHubLimit(limit);
        }
      } else {
        for (const change of input.changes) {
          const { namespaces, repositoryId } = change;
          const maximum = saved.get(repositoryId)?.installationLimit;
          if (
            (maximum === "none" && namespaces.length) ||
            new Set(namespaces.map((n) => n.namespaceId)).size !== namespaces.length ||
            namespaces.some(
              (n) =>
                (client.namespaceId && n.namespaceId !== client.namespaceId) ||
                (n.access === "write" && maximum === "read") ||
                !canGrant(installation, n),
            )
          ) {
            throw new ResourceStateConflictError(
              "Keep each Namespace assignment within the Client scope, approved GitHub permissions and Installation limit.",
            );
          }
          await store.setGitHubAssignments(id, installationId, change);
        }
      }
      // Bound the complete saved catalog, including assignments from earlier edits.
      if (namespaceIds.length) {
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
          scope: restrictInstallation ? "installation" : "client",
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
