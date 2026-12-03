import { createHash } from "node:crypto";

import type { GitHubAppEnrollment } from "../drivers/token-service/github-app-source.ts";
import type { LiveRepositoryPolicy, PlatformReadView } from "@openclaw-enterprise/occ";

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
    const limits = [];
    const options = new Map<
      string,
      { repository: string; review: string; allowedAccess: "read" | "write"; publish: boolean }
    >();
    const approved: GitHubRepositoryRegistration[] = [];
    for (const limit of repositories) {
      const grant = limit.namespaces.find((entry) => entry.namespaceId === namespaceId);
      if (!grant || limit.installationLimit === "none") {
        continue;
      }
      const repository = limit.repository.toLowerCase();
      const repositoryId = limit.repositoryId;
      const access =
        contents === "write" && grant.access === "write" && limit.installationLimit !== "read"
          ? "write"
          : "read";
      const publish =
        access === "write" &&
        grant.apiLimits?.pull_requests === "write" &&
        installation.permissions.pull_requests === "write";
      const permissions = {
        metadata: "read",
        contents: access,
        ...(publish && { pull_requests: "write" }),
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
          ]),
        )
        .digest("hex");
      options.set(repositoryId, {
        repository,
        review,
        allowedAccess: access,
        publish,
      });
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
            ...(publish && { apiLimits: { pull_requests: "write" } }),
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
      { sessionDurationSeconds, live: true },
    );
    const { registry } = selected;
    const ceiling = Object.freeze(limits);
    const projection: LiveRepositoryPolicy = {
      policy: selected,
      version,
      options,
      ceiling,
      prepare: (selection) => prepareOpenShellRepositorySource(registry, selection),
      projectCeiling: (selection) => openShellRepositorySourceCeiling(registry, selection),
      admit: (selection) =>
        selection.sandbox instanceof StrandsBoxSandboxDriver
          ? admitStrandsBoxRepositoryCredentials(registry, selection)
          : admitOpenShellRepositoryCredentials(registry, selection),
    };
    return { ...projection, registry, repositoryNetworkPolicyCeiling: ceiling };
  };
  return Object.freeze({
    repositoryOwner: owner,
    repositoryPolicy: policy,
    repositoryAdmission: Object.freeze({ policy, backendId: owner.backendId, live }),
    authorityIdentity: undefined,
    resolveRepositoryDelivery: undefined,
  });
}
