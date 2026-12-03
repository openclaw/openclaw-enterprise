import { isDeepStrictEqual } from "node:util";

import type {
  RepositoryAccess,
  RepositoryOption,
  RepositoryNetworkPolicyCeiling,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";

import { immutableCopy } from "@openclaw-enterprise/utils";
import { exactNamespace } from "./resource-scope.ts";
import { validRepositoryAccess } from "./repository-credential-validation.ts";
import { discoverGitHubRepositories, requireLiveClient } from "./github-discovery.ts";
import { ResourceStateConflictError } from "./errors.ts";
import type { PlatformStateStore } from "./ports/platform-state-store.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type {
  RepositoryPolicyDependencies,
  InstallationRepositoryAdmission,
  PrepareStagedRepositorySource,
  StagedRepositoryCeiling,
  StagedRepositoryCredentialAdmission,
} from "./repository-policy.ts";

export interface GitHubAssignment {
  readonly githubAppClientId: string;
  readonly githubInstallationId: string;
}

export interface LiveRepositoryOption {
  readonly repository: string;
  readonly review: string;
  readonly allowedAccess: "read" | "write";
  readonly publish: boolean;
}

/** An immutable projection for one operation. Each evaluator closes over the same policy. */
export interface LiveRepositoryPolicy {
  readonly version: string;
  readonly policy: InstallationRepositoryAdmission["policy"];
  readonly options: ReadonlyMap<string, LiveRepositoryOption>;
  readonly ceiling: RepositoryNetworkPolicyCeiling;
  readonly prepare: PrepareStagedRepositorySource;
  readonly projectCeiling: StagedRepositoryCeiling;
  readonly admit: StagedRepositoryCredentialAdmission;
}

export type LoadRepositoryPolicy = (
  state: PlatformReadView,
  namespaceId: string,
  clientId: string,
  installationId: string,
) => Promise<LiveRepositoryPolicy | undefined>;

export function staleRepositoryPolicy(): never {
  throw new ResourceStateConflictError(
    "GitHub access changed or is unavailable. Refresh the account and review the repositories.",
  );
}

function sameAssignment(left?: RepositoryAccess, right?: Partial<GitHubAssignment>) {
  return (
    left?.githubAppClientId === right?.githubAppClientId &&
    left?.githubInstallationId === right?.githubInstallationId
  );
}

export function onlyRemovesRepositories(
  before: RepositoryAccess | undefined,
  after: RepositoryAccess,
) {
  return (
    sameAssignment(before, after) &&
    !!before &&
    after.repositories.length < before.repositories.length &&
    after.repositories.every((entry) =>
      before.repositories.some((saved) => isDeepStrictEqual(entry, saved)),
    )
  );
}

function verifySelection(access: RepositoryAccess, current: LiveRepositoryPolicy) {
  const permissions = new Set<string>();
  for (const item of access.repositories) {
    const option = current.options.get(item.repositoryRef);
    if (
      !option ||
      !item.access ||
      option.review !== item.review ||
      option.repository !== item.repository ||
      (item.access === "write" && option.allowedAccess !== "write")
    ) {
      staleRepositoryPolicy();
    }
    permissions.add(item.access === "write" && option.publish ? "publish" : item.access);
  }
  // One GitHub token covers the entire selection. A renamed peer could otherwise
  // take the path of the writable repository before OCC observes the rename.
  if (permissions.size > 1) {
    throw new ResourceStateConflictError(
      "Choose repositories with the same Git access and pull request permissions, or select Read for all.",
    );
  }
}

export async function verifyGitHubMembership(
  transact: PlatformStateStore["transact"],
  tokenService: (expectedInstanceId?: string) => TokenServiceDriver,
  clientId: string,
  installationId: string,
  signal: AbortSignal,
  actorId: string,
  beforeRead?: (state: PlatformUnitOfWork) => Promise<void>,
) {
  // A confirmed loss commits its withdrawal even when the initiating operation is refused.
  const discovered = await transact(
    async (state) => {
      const client = await state.credentialClients.lockForGitHubReview(clientId);
      requireLiveClient(client);
      await beforeRead?.(state);
      return discoverGitHubRepositories(
        state,
        client,
        installationId,
        tokenService,
        signal,
        actorId,
      );
    },
    { readCommitted: true },
  );
  if (discovered instanceof Error) {
    throw discovered;
  }
  return new Map(
    discovered.repositories.map(({ repositoryId, repository }) => [
      repositoryId,
      repository.toLowerCase(),
    ]),
  );
}

export type RepositoryDraftReview = Readonly<{
  access: RepositoryAccess;
  current: LiveRepositoryPolicy | undefined;
}>;

export interface RepositoryPicker {
  readonly options: readonly (RepositoryOption & {
    readonly review?: string;
    readonly allowedAccess?: "read" | "write";
  })[];
  readonly notConfigured?: true;
  readonly githubInstallations?: readonly (GitHubAssignment & {
    readonly clientName: string;
    readonly accountLogin: string;
  })[];
}

export function createLiveRepositoryOperations(
  dependencies: Pick<
    RepositoryPolicyDependencies,
    | "authority"
    | "transactions"
    | "getUpdatableAgent"
    | "installationId"
    | "tokenService"
    | "tokenServiceInstanceId"
    | "discoveryTimeoutMs"
    | "validateDeploymentGitHubAppClient"
  >,
  livePolicy: () => LoadRepositoryPolicy | undefined,
) {
  async function authorizeAssignment(
    principalId: string,
    previous: RepositoryAccess | undefined,
    next: RepositoryAccess,
  ) {
    if (
      (next.githubAppClientId || previous?.githubInstallationId) &&
      !sameAssignment(previous, next)
    ) {
      await dependencies.authority.authorize(principalId, "administer", {
        kind: "installation",
        id: dependencies.installationId,
      });
    }
  }

  async function currentPolicy(
    principalId: string,
    namespaceId: string,
    assignment: GitHubAssignment,
    authorize: () => Promise<void>,
  ) {
    const load = livePolicy();
    if (!load) {
      return staleRepositoryPolicy();
    }
    const { githubAppClientId: clientId, githubInstallationId: installationId } = assignment;
    dependencies.transactions.requireIndependentMutation("GitHub discovery");
    let reviewedVersion: string | undefined;
    const membership = await verifyGitHubMembership(
      dependencies.transactions.transact,
      dependencies.tokenService,
      clientId,
      installationId,
      AbortSignal.timeout(dependencies.discoveryTimeoutMs),
      principalId,
      async (state) => {
        // A caller can lose the Agent or Namespace assignment while waiting for the Client.
        await authorize();
        const selected = await load(state, namespaceId, clientId, installationId);
        if (
          (await exactNamespace(state, namespaceId)).status !== "ready" ||
          !selected?.options.size
        ) {
          staleRepositoryPolicy();
        }
        reviewedVersion = selected.version;
      },
    );
    await authorize();
    const current = await dependencies.transactions.read((view) =>
      load(view, namespaceId, clientId, installationId),
    );
    if (
      !current?.options.size ||
      current.version !== reviewedVersion ||
      [...current.options].some(([id, option]) => membership.get(id) !== option.repository)
    ) {
      return staleRepositoryPolicy();
    }
    return current;
  }

  async function reviewRepositoryAccess(
    principalId: string,
    namespaceId: string,
    access: RepositoryAccess,
    authorize: () => Promise<void>,
  ) {
    const { githubAppClientId, githubInstallationId } = access;
    if (!githubAppClientId || !githubInstallationId) {
      return staleRepositoryPolicy();
    }
    const current = await currentPolicy(
      principalId,
      namespaceId,
      { githubAppClientId, githubInstallationId },
      authorize,
    );
    verifySelection(access, current);
    return current;
  }

  async function editableAssignment(principalId: string, namespaceId: string, agentId?: string) {
    if (!agentId) {
      await dependencies.authority.authorize(principalId, "create", {
        kind: "agent",
        id: namespaceId,
        namespaceId,
      });
      return undefined;
    }
    const agent = await dependencies.getUpdatableAgent(principalId, namespaceId, agentId);
    if (agent.status !== "active") {
      throw new ResourceStateConflictError("The Agent does not accept repository changes.");
    }
    return agent.repositoryAccess;
  }

  // Fastify wraps the mutation and audit in one transaction. Finish network discovery
  // first so a refusal cannot roll back a confirmed withdrawal or hold admission locks.
  async function reviewRepositoryDraft(
    principalId: string,
    namespaceId: string,
    agentId: string | undefined,
    access: unknown,
  ): Promise<RepositoryDraftReview | undefined> {
    if (!livePolicy() || !validRepositoryAccess(access) || !access.githubAppClientId) {
      return undefined;
    }
    const previous = await editableAssignment(principalId, namespaceId, agentId);
    await authorizeAssignment(principalId, previous, access);
    if (onlyRemovesRepositories(previous, access)) {
      return { access: immutableCopy(access), current: undefined };
    }
    const current = await reviewRepositoryAccess(principalId, namespaceId, access, async () => {
      await authorizeAssignment(
        principalId,
        await editableAssignment(principalId, namespaceId, agentId),
        access,
      );
    });
    return { access: immutableCopy(access), current };
  }

  // Take the Client and policy locks before the Agent lock, as withdrawal does.
  async function lockLiveReview(
    state: PlatformUnitOfWork,
    namespaceId: string,
    access: RepositoryAccess,
    current: LiveRepositoryPolicy,
  ) {
    if (!access.githubAppClientId || !access.githubInstallationId) {
      return staleRepositoryPolicy();
    }
    await dependencies.validateDeploymentGitHubAppClient(
      namespaceId,
      access.githubAppClientId,
      undefined,
      state,
      access.githubInstallationId,
    );
    if ((await state.credentialClients.lockGitHubPolicy()) !== current.version) {
      staleRepositoryPolicy();
    }
  }

  async function liveOptions(
    principalId: string,
    namespaceId: string,
    agentId: string | undefined,
    assigned: RepositoryAccess | undefined,
    query: Partial<GitHubAssignment>,
  ): Promise<RepositoryPicker> {
    const admin = (
      await dependencies.authority.authorizationDecision(principalId, "administer", {
        kind: "installation",
        id: dependencies.installationId,
      })
    ).decision.allowed;
    const owner = dependencies.tokenServiceInstanceId();
    const githubInstallations = await dependencies.transactions.read(async (view) => {
      const pairs = [];
      for (const client of await view.credentialClients.list()) {
        if (
          client.kind !== "github-app" ||
          client.tokenServiceInstanceId !== owner ||
          (client.namespaceId !== undefined && client.namespaceId !== namespaceId)
        ) {
          continue;
        }
        for (const installation of client.installations ?? []) {
          const pair = {
            githubAppClientId: client.id,
            githubInstallationId: installation.installationId,
          };
          if (installation.suspended || (!admin && !sameAssignment(assigned, pair))) {
            continue;
          }
          const policy = await view.credentialClients.githubPolicy(
            client.id,
            installation.installationId,
          );
          if (
            policy.repositories.some((repo) =>
              repo.namespaces.some((grant) => grant.namespaceId === namespaceId),
            )
          ) {
            pairs.push({
              ...pair,
              clientName: client.displayName,
              accountLogin: installation.accountLogin,
            });
          }
        }
      }
      return pairs;
    });
    if (!query.githubAppClientId && !query.githubInstallationId) {
      return { options: [], githubInstallations };
    }
    const pair = githubInstallations.find(
      (entry) =>
        entry.githubAppClientId === query.githubAppClientId &&
        entry.githubInstallationId === query.githubInstallationId,
    );
    if (!pair) {
      return staleRepositoryPolicy();
    }
    const authorize = async () => {
      const assignment = await editableAssignment(principalId, namespaceId, agentId);
      if (admin) {
        await dependencies.authority.authorize(principalId, "administer", {
          kind: "installation",
          id: dependencies.installationId,
        });
      } else if (!sameAssignment(assignment, pair)) {
        staleRepositoryPolicy();
      }
    };
    const current = await currentPolicy(principalId, namespaceId, pair, authorize);
    const catalog = await current.policy.listCatalog({ namespaceId });
    const disclose =
      admin &&
      (await dependencies.authority.canRead(principalId, {
        kind: "agent",
        namespaceId,
        id: namespaceId,
      })) &&
      (await dependencies.authority.canRead(principalId, {
        kind: "sandbox_policy",
        namespaceId,
        id: namespaceId,
      }));
    const options = catalog.options.map(({ repositoryRef, displayName, allowedProfiles }) => {
      const item = current.options.get(repositoryRef)!;
      const { review, allowedAccess, publish } = item;
      return {
        repositoryRef,
        displayName,
        allowedProfiles,
        review,
        allowedAccess,
        ...(publish && { description: "Write also permits opening pull requests." }),
        ...(disclose && { githubAccess: { repository: item.repository, access: allowedAccess } }),
      };
    });
    return { options, githubInstallations };
  }

  return {
    authorizeAssignment,
    editableAssignment,
    reviewRepositoryDraft,
    reviewRepositoryAccess,
    lockLiveReview,
    liveOptions,
  };
}
