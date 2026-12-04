import { createHash } from "node:crypto";

import {
  admitGitHubAppSourceScope,
  type GitHubAppEnrollment,
} from "../connections/github-app-enrollment.ts";
import {
  effectiveGitHubGrant,
  type LiveRepositoryPolicy,
  type LiveRepositorySelection,
  type PlatformReadView,
} from "@openclaw-enterprise/occ";

import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import { GitHubRepositoryPolicy } from "../drivers/repo/github/policy.ts";
import { type GitHubRepositoryRegistration } from "../drivers/repo/github/access/registry.ts";
import {
  admitOpenShellRepositoryCredentials,
  openShellRepositorySourceCeiling,
  prepareOpenShellRepositorySource,
} from "./openshell-credential-admission.ts";
import { admitStrandsBoxRepositoryCredentials } from "./strands-box-credential-admission.ts";
import {
  repositoryPolicyOwner,
  type RepositoryPolicyInput,
} from "./repository-credentials/policy.ts";

/** Project one approved account into the existing GitHub evaluator. Never retain a
 * Namespace's policy on the shared Driver, or infer a grant from discovery alone. */
export function composeLiveRepositoryPolicy(
  input: RepositoryPolicyInput<Readonly<{ sessionDurationSeconds: number }>>,
  supportsIssueCreation: () => boolean = () => false,
  supportsReads: () => boolean = () => false,
) {
  const owner = repositoryPolicyOwner(input);
  const { sessionDurationSeconds } = input.selection.configuration;
  const policy = new GitHubRepositoryPolicy(owner, undefined, { sessionDurationSeconds });
  const live = async (
    view: PlatformReadView,
    namespaceId: string,
    clientId: string,
    installationId: string,
  ): Promise<(LiveRepositoryPolicy & GitHubAppEnrollment) | undefined> => {
    const client = await view.credentialClients.find(clientId);
    if (
      client?.kind !== "github-app" ||
      (client.namespaceId !== undefined && client.namespaceId !== namespaceId)
    ) {
      return undefined;
    }
    const installation = client.installations?.find(
      (entry) => entry.installationId === installationId,
    );
    if (
      !installation ||
      installation.suspended ||
      !client.githubOrigin ||
      installation.tokenUrl !==
        `${client.githubOrigin}/app/installations/${installationId}/access_tokens` ||
      !client.allowedTokenUrls.includes(installation.tokenUrl)
    ) {
      return undefined;
    }
    const contents = installation.permissions.contents;
    if (contents !== "read" && contents !== "write") {
      return undefined;
    }
    const { version, repositories } = await view.credentialClients.githubPolicy(
      clientId,
      installationId,
    );
    const readable = (level: string | undefined) => level === "read" || level === "write";
    const readPulls = supportsReads() && readable(installation.permissions.pull_requests);
    // GitHub returns pull requests from the Issues family too.
    const readIssues = readPulls && readable(installation.permissions.issues);
    const readPermissions = {
      ...(readPulls && { pull_requests: "read" as const }),
      ...(readIssues && { issues: "read" as const }),
    };
    const limits = [];
    const options = new Map<string, LiveRepositorySelection>();
    const approved: GitHubRepositoryRegistration[] = [];
    for (const limit of repositories) {
      const grant = effectiveGitHubGrant(limit, namespaceId);
      if (!grant) {
        continue;
      }
      const repository = limit.repository.toLowerCase();
      const repositoryId = limit.repositoryId;
      const access = contents === "write" ? grant.access : "read";
      const apiLimits =
        access === "write" &&
        grant.apiLimits?.pull_requests === "write" &&
        installation.permissions.pull_requests === "write"
          ? { pull_requests: "write" as const }
          : undefined;
      const permissions = {
        metadata: "read",
        contents: access,
        ...readPermissions,
        ...apiLimits,
        ...(access === "write" &&
          installation.permissions.issues === "write" &&
          supportsIssueCreation() && { issues: "write" }),
      };
      const review = createHash("sha256")
        .update(
          JSON.stringify([
            namespaceId,
            clientId,
            client.appId,
            installation.tokenUrl,
            installation.accountId,
            installation.accountType,
            installation.accountLogin,
            repositoryId,
            repository,
            permissions,
            ...(readPulls ? [readPermissions] : []),
          ]),
        )
        .digest("hex");
      options.set(repositoryId, { repository, access, review, ...(apiLimits && { apiLimits }) });
      // Even without an Installation cap the network ceiling lists only
      // repositories this Namespace was granted through the approved account.
      limits.push({ repository, access } as const);
      approved.push({
        repositoryRef: repositoryId,
        repositoryId,
        repository,
        namespaces: [
          {
            namespaceId,
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions,
            ...(apiLimits && { apiLimits }),
          },
        ],
      });
    }
    const selected = new GitHubRepositoryPolicy(
      owner,
      {
        version: 1,
        backendId: owner.backendId,
        providerInstanceId: clientId,
        appId: client.appId,
        githubInstallationId: installationId,
        maximumDurationSeconds: sessionDurationSeconds,
        repositories: approved,
      },
      { sessionDurationSeconds, live: true, readPermissions },
    );
    const { registry } = selected;
    const enrollment = { registry, repositoryNetworkPolicyCeiling: Object.freeze(limits) };
    return {
      ...enrollment,
      resolveScope: (refs) => admitGitHubAppSourceScope(enrollment, namespaceId, refs),
      policy: selected,
      version,
      options,
      prepare: (selection) => prepareOpenShellRepositorySource(registry, selection),
      projectCeiling: (selection) => openShellRepositorySourceCeiling(registry, selection),
      admit: (selection) =>
        selection.sandbox instanceof StrandsBoxSandboxDriver
          ? admitStrandsBoxRepositoryCredentials(registry, selection)
          : admitOpenShellRepositoryCredentials(registry, selection),
    };
  };
  return Object.freeze({
    repositoryOwner: owner,
    repositoryPolicy: policy,
    repositoryAdmission: Object.freeze({ policy, backendId: owner.backendId, live }),
    authorityIdentity: undefined,
    resolveRepositoryDelivery: undefined,
  });
}
