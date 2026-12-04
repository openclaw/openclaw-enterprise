import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  GitHubAppSourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import { CredentialServiceSourceInputError, type PlatformReadView } from "@openclaw-enterprise/occ";
import { GITHUB_APP_INSTALLATION_STRATEGY } from "../../../backends/openshell/gateway-client.ts";
import {
  approvedGitHubScope,
  requireInstallationTokenUrl,
  requireCurrentGitHubScope,
} from "../../../connections/github-app-enrollment.ts";
import { buildGitHubAppSource } from "../source-metadata.ts";
import type { OpenShellCredentialServiceOptions } from "./driver.ts";
import { ownershipConflict } from "./provider.ts";
import type { OpenShellClientSecrets } from "./workspace-secret.ts";

type Source = Readonly<GitHubAppInstallationCredentialSource>;
type Clients = PlatformReadView["credentialClients"];
type Client = Awaited<ReturnType<Clients["find"]>>;

/** Bind the Client's Workspace Secret to a Provider for native issuance and renewal. */
export class OpenShellGitHub {
  private readonly installationTokenUrl: (installationId: string) => string;
  private readonly options: OpenShellCredentialServiceOptions;
  private readonly clients: OpenShellClientSecrets;

  constructor(
    options: OpenShellCredentialServiceOptions,
    clients: OpenShellClientSecrets,
    installationTokenUrl: (installationId: string) => string,
  ) {
    this.options = options;
    this.clients = clients;
    this.installationTokenUrl = installationTokenUrl;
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
    const endpoint = this.installationTokenUrl(source.scope.installationId);
    requireInstallationTokenUrl(client, endpoint, typeof this.options.githubApp === "function");
    return { client: { ...client, credentialServiceInstanceId }, workspaceId, endpoint };
  }

  async assertScope(source: Source, view: PlatformReadView) {
    await requireCurrentGitHubScope(
      view,
      this.options.githubApp,
      source,
      this.options.credentialServiceInstanceId,
    );
    const client = await view.credentialClients.find(source.credentialClientId);
    if (this.checkedClient(client, source).workspaceId !== source.backendRef?.workspaceId) {
      ownershipConflict();
    }
  }

  async source(
    view: PlatformReadView,
    ref: CredentialSourceReference,
    input: GitHubAppSourceRegistrationInput,
  ): Promise<GitHubAppInstallationCredentialSource> {
    const scope = await approvedGitHubScope(view, this.options.githubApp, input);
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

  async buildRefreshConfig(source: Source, locked: Client, workspace: string, signal: AbortSignal) {
    const { client, endpoint } = this.checkedClient(locked, source);
    const scope = source.scope;
    const secretName = await this.clients.reference(client, workspace, endpoint, signal);
    return {
      strategy: GITHUB_APP_INSTALLATION_STRATEGY,
      tokenUrl: this.installationTokenUrl("{installation_id}"),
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
        workspaceSecretNames: { private_key: secretName },
      },
    } as const;
  }
}
