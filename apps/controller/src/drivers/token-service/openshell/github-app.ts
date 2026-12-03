import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  SourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import {
  ResourceStateConflictError,
  TokenServiceSourceInputError,
  type PlatformReadView,
} from "@openclaw-enterprise/occ";
import { GITHUB_APP_INSTALLATION_STRATEGY } from "../../../backends/openshell/gateway-client.ts";
import { createGitHubDiscovery } from "../github-app-discovery.ts";
import { createGitHubAppSourceIssuer, type GitHubAppSourceIssuer } from "../github-app-issuer.ts";
import {
  admitGitHubAppSourceScope,
  githubAppEnrollment,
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

/** OCC uses the key for discovery. The Gateway issues and renews Source credentials. */
export class OpenShellGitHub {
  readonly verifyKey;
  readonly discovery;
  private readonly issuer: GitHubAppSourceIssuer;
  private readonly options: OpenShellTokenServiceOptions;
  private readonly clients: OpenShellClientSecrets;

  constructor(options: OpenShellTokenServiceOptions, clients: OpenShellClientSecrets) {
    this.options = options;
    this.clients = clients;
    this.issuer = createGitHubAppSourceIssuer(options.githubAppIssuerOptions);
    this.verifyKey = this.issuer.verifySigningKey;
    this.discovery = createGitHubDiscovery(this.issuer, (client, signal) =>
      clients.signGitHubApp(client, (key) => this.issuer.sign(client.appId, key), signal),
    );
  }

  get registration() {
    return this.options.githubApp && !this.options.githubAppPolicy
      ? this.issuer.registration(this.options.githubApp.registry)
      : undefined;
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
    requireInstallationTokenUrl(client, endpoint, !!this.options.githubAppPolicy);
    return { client: { ...client, tokenServiceInstanceId }, workspaceId, endpoint };
  }

  private async assertCurrent(source: Source, view: PlatformReadView) {
    const config = await githubAppEnrollment(
      view,
      this.options.githubAppPolicy ?? this.options.githubApp,
      source,
      source.scope.installationId,
    );
    if (
      source.tokenServiceInstanceId !== this.options.tokenServiceInstanceId ||
      !isGitHubAppSourceScopeCurrent(source, config.registry, config.repositoryNetworkPolicyCeiling)
    ) {
      throw new ResourceStateConflictError("The GitHub App Source scope is no longer approved.");
    }
  }

  async assertScope(source: Source, view: PlatformReadView) {
    if (source.state !== "ready") {
      throw new ResourceStateConflictError("The GitHub App Source is unavailable.");
    }
    await this.assertCurrent(source, view);
    const client = await view.credentialClients.find(source.clientId);
    if (this.checkedClient(client, source).workspaceId !== source.backendRef?.workspaceId) {
      ownershipConflict();
    }
  }

  async source(
    view: PlatformReadView,
    ref: CredentialSourceReference,
    input: Extract<SourceRegistrationInput, { type: "github-app-installation" }>,
  ): Promise<GitHubAppInstallationCredentialSource> {
    const config = await githubAppEnrollment(
      view,
      this.options.githubAppPolicy ?? this.options.githubApp,
      input,
      input.installationId,
    );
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

  async buildRefreshConfig(source: Source, locked: Client, workspace: string, signal: AbortSignal) {
    const { client, endpoint } = this.checkedClient(locked, source);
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
