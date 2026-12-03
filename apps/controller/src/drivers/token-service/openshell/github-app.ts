import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  SourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import {
  ResourceStateConflictError,
  ScopeViolationError,
  TokenServiceSourceInputError,
  type PlatformReadView,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import { GITHUB_APP_INSTALLATION_STRATEGY } from "../../../backends/openshell/gateway-client.ts";
import { createGitHubAppSourceIssuer, type GitHubAppSourceIssuer } from "../github-app-issuer.ts";
import {
  admitGitHubAppSourceScope,
  requireInstallationTokenUrl,
  isGitHubAppSourceScopeCurrent,
  qualifyGitHubAppSourceScopeWithCeiling,
} from "../github-app-source.ts";
import { buildGitHubAppSource } from "../source-metadata.ts";
import type { OpenShellTokenServiceOptions } from "./driver.ts";
import { ownershipConflict } from "./provider.ts";
import type { OpenShellClientSecrets } from "./workspace-secret.ts";

type Source = Readonly<GitHubAppInstallationCredentialSource>;
type Clients = PlatformReadView["credentialClients"];
type Client = Awaited<ReturnType<Clients["find"]>>;

/** OCC admits a fixed scope. Only the Gateway uses the registered key for issuance. */
export class OpenShellGitHub {
  private readonly issuer: GitHubAppSourceIssuer;
  private readonly options: OpenShellTokenServiceOptions;
  private readonly clients: OpenShellClientSecrets;

  constructor(options: OpenShellTokenServiceOptions, clients: OpenShellClientSecrets) {
    this.options = options;
    this.clients = clients;
    this.issuer = createGitHubAppSourceIssuer(options.githubAppIssuerOptions);
  }

  get registration() {
    return this.options.githubApp && this.issuer.registration(this.options.githubApp.registry);
  }

  async verifyKey(appId: string, key: string, signal: AbortSignal) {
    try {
      await this.issuer.verifySigningKey(appId, key, signal);
    } catch {
      throw new ScopeViolationError("The GitHub App identity could not be verified.");
    }
  }

  private checkedClient(client: Client, source: Source) {
    const tokenServiceInstanceId = this.options.tokenServiceInstanceId;
    const workspaceId = client?.backendRef?.workspaceId;
    if (
      client?.kind !== "github-app" ||
      client.namespaceId !== source.namespaceId ||
      client.appId !== source.scope.appId ||
      client.tokenServiceInstanceId !== tokenServiceInstanceId ||
      !workspaceId ||
      !client.registrationRef
    ) {
      ownershipConflict();
    }
    const endpoint = this.issuer.installationTokenUrl(source.scope.installationId);
    requireInstallationTokenUrl(client.allowedTokenUrls, endpoint);
    return { client: { ...client, tokenServiceInstanceId }, workspaceId, endpoint };
  }

  private assertCurrent(source: Source) {
    const config = this.options.githubApp;
    if (
      !config ||
      source.state !== "ready" ||
      source.tokenServiceInstanceId !== this.options.tokenServiceInstanceId ||
      !isGitHubAppSourceScopeCurrent(source, config.registry, config.repositoryNetworkPolicyCeiling)
    ) {
      throw new ResourceStateConflictError("The GitHub App Source scope is no longer approved.");
    }
  }

  async assertScope(source: Source, clients: Clients) {
    this.assertCurrent(source);
    const client = await clients.find(source.clientId);
    if (this.checkedClient(client, source).workspaceId !== source.backendRef?.workspaceId) {
      ownershipConflict();
    }
  }

  source(
    ref: CredentialSourceReference,
    input: Extract<SourceRegistrationInput, { type: "github-app-installation" }>,
  ): GitHubAppInstallationCredentialSource {
    const config = this.options.githubApp;
    if (!config) {
      throw new ResourceStateConflictError("GitHub App Source enrollment is unavailable.");
    }
    const scope = qualifyGitHubAppSourceScopeWithCeiling(
      admitGitHubAppSourceScope(input, config.registry),
      config.repositoryNetworkPolicyCeiling,
    );
    const repositories = scope.repositories.map(({ repository, repositoryId }) => {
      if (!repository.includes("/") || !repositoryId) {
        throw new TokenServiceSourceInputError(
          "OpenShell requires the full repository name and numeric repository ID in the registry.",
        );
      }
      return { repository, repositoryId };
    });
    return buildGitHubAppSource(
      input,
      ref,
      this.options.tokenServiceInstanceId,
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
    const { client, endpoint } = this.checkedClient(await clients.lock(source.clientId), source);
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
