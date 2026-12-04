import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  GitHubAppSourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import {
  ResourceStateConflictError,
  ScopeViolationError,
  CredentialServiceSourceInputError,
  type PlatformReadView,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import { GITHUB_APP_INSTALLATION_STRATEGY } from "../../../backends/openshell/gateway-client.ts";
import { createGitHubAppSourceIssuer, type GitHubAppSourceIssuer } from "../github-app-issuer.ts";
import {
  requireConfiguredGitHubScope,
  requireInstallationTokenUrl,
  isGitHubAppSourceScopeCurrent,
} from "../github-app-source.ts";
import { buildGitHubAppSource } from "../source-metadata.ts";
import type { OpenShellCredentialServiceOptions } from "./driver.ts";
import { ownershipConflict } from "./provider.ts";
import type { OpenShellClientSecrets } from "./workspace-secret.ts";

type Source = Readonly<GitHubAppInstallationCredentialSource>;
type Clients = PlatformReadView["credentialClients"];
type Client = Awaited<ReturnType<Clients["find"]>>;

/** OCC admits a fixed scope. Only the Gateway uses the registered key for issuance. */
export class OpenShellGitHub {
  private readonly issuer: GitHubAppSourceIssuer;
  private readonly options: OpenShellCredentialServiceOptions;
  private readonly clients: OpenShellClientSecrets;

  constructor(options: OpenShellCredentialServiceOptions, clients: OpenShellClientSecrets) {
    this.options = options;
    this.clients = clients;
    this.issuer = createGitHubAppSourceIssuer(options.githubAppIssuerOptions);
  }

  async verifyKey(appId: string, key: string, signal: AbortSignal) {
    try {
      await this.issuer.verifySigningKey(appId, key, signal);
    } catch {
      throw new ScopeViolationError("The GitHub App identity could not be verified.");
    }
  }

  private checkedClient(client: Client, source: Source) {
    const credentialServiceInstanceId = this.options.credentialServiceInstanceId;
    const workspaceId = client?.backendRef?.workspaceId;
    if (
      client?.kind !== "github-app" ||
      client.namespaceId !== source.namespaceId ||
      client.appId !== source.scope.appId ||
      client.credentialServiceInstanceId !== credentialServiceInstanceId ||
      !workspaceId ||
      !client.registrationRef
    ) {
      ownershipConflict();
    }
    const endpoint = this.issuer.installationTokenUrl(source.scope.installationId);
    requireInstallationTokenUrl(client.allowedTokenUrls, endpoint);
    return { client: { ...client, credentialServiceInstanceId }, workspaceId, endpoint };
  }

  assertApproved(source: Source) {
    const config = this.options.githubApp;
    if (
      !config ||
      source.credentialServiceInstanceId !== this.options.credentialServiceInstanceId ||
      !isGitHubAppSourceScopeCurrent(source, config.registry, config.repositoryNetworkPolicyCeiling)
    ) {
      throw new ResourceStateConflictError("The GitHub App Source scope is no longer approved.");
    }
  }

  async assertScope(source: Source, clients: Clients) {
    if (source.state !== "ready") {
      throw new ResourceStateConflictError("The GitHub App Source is not ready.");
    }
    this.assertApproved(source);
    const client = await clients.find(source.credentialClientId);
    if (this.checkedClient(client, source).workspaceId !== source.backendRef?.workspaceId) {
      ownershipConflict();
    }
  }

  source(
    ref: CredentialSourceReference,
    input: GitHubAppSourceRegistrationInput,
  ): GitHubAppInstallationCredentialSource {
    const config = this.options.githubApp;
    if (!config) {
      throw new ResourceStateConflictError("GitHub App Source enrollment is unavailable.");
    }
    const scope = requireConfiguredGitHubScope(input, config);
    const repositories = scope.repositories.map(({ repository, repositoryId }) => {
      if (!repository.includes("/") || !repositoryId) {
        throw new CredentialServiceSourceInputError(
          "OpenShell requires the full repository name and numeric repository ID in the registry.",
        );
      }
      return { repository, repositoryId };
    });
    return buildGitHubAppSource(
      input,
      ref,
      this.options.credentialServiceInstanceId,
      {
        ...scope,
        repositories,
      },
      "registering",
    );
  }

  async buildRefreshConfig(
    source: Source,
    clients: PlatformUnitOfWork["credentialClients"],
    workspace: string,
    signal: AbortSignal,
  ) {
    const { client, endpoint } = this.checkedClient(
      await clients.lock(source.credentialClientId),
      source,
    );
    const scope = source.scope;
    const privateKey = await this.clients.reference(client, workspace, endpoint, signal);
    return {
      strategy: GITHUB_APP_INSTALLATION_STRATEGY,
      tokenUrl: this.issuer.installationTokenUrl("{installation_id}"),
      inputs: {
        // GitHub accepts the numeric App ID as the JWT issuer.
        parameters: {
          client_id: scope.appId,
          installation_id: scope.installationId,
          repository_ids: JSON.stringify(
            scope.repositories.map(({ repositoryId }) => Number(repositoryId)),
          ),
          permissions: JSON.stringify(scope.permissions),
        },
        inlineSecrets: {},
        workspaceSecretNames: { private_key: privateKey },
      },
    } as const;
  }
}
