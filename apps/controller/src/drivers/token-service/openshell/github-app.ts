import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  GitHubAppSourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import { TokenServiceSourceInputError, type PlatformReadView } from "@openclaw-enterprise/occ";
import { GITHUB_APP_INSTALLATION_STRATEGY } from "../../../backends/openshell/gateway-client.ts";
import {
  approvedGitHubScope,
  requireInstallationTokenUrl,
  requireCurrentGitHubScope,
} from "../../../connections/github-app-enrollment.ts";
import type { GitHubAppSourceIssuer } from "../../../connections/github-app-issuer.ts";
import { GitHubBotIdentityCache } from "../../repo/github/commit-identity.ts";
import { buildGitHubAppSource } from "../source-metadata.ts";
import type { OpenShellTokenServiceOptions } from "./driver.ts";
import { ownershipConflict } from "./provider.ts";
import type { OpenShellClientSecrets } from "./workspace-secret.ts";

type Source = Readonly<GitHubAppInstallationCredentialSource>;
type Clients = PlatformReadView["credentialClients"];
type Client = Awaited<ReturnType<Clients["find"]>>;

/** Bind the Client's Workspace Secret to a Provider for native issuance and renewal. */
export class OpenShellGitHub {
  private readonly issuer: GitHubAppSourceIssuer;
  private readonly gitIdentities: GitHubBotIdentityCache;
  private readonly options: OpenShellTokenServiceOptions;
  private readonly clients: OpenShellClientSecrets;

  constructor(
    options: OpenShellTokenServiceOptions,
    clients: OpenShellClientSecrets,
    issuer: GitHubAppSourceIssuer,
  ) {
    this.options = options;
    this.clients = clients;
    this.issuer = issuer;
    this.gitIdentities = new GitHubBotIdentityCache(this.issuer);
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
    requireInstallationTokenUrl(client, endpoint, typeof this.options.githubApp === "function");
    return { client: { ...client, tokenServiceInstanceId }, workspaceId, endpoint };
  }

  async assertScope(source: Source, view: PlatformReadView) {
    await requireCurrentGitHubScope(
      view,
      this.options.githubApp,
      source,
      this.options.tokenServiceInstanceId,
    );
    const { client, workspaceId } = this.checkedClient(
      await view.credentialClients.find(source.credentialClientId),
      source,
    );
    if (workspaceId !== source.backendRef?.workspaceId) {
      ownershipConflict();
    }
    return client;
  }

  async resolveGitCommitIdentity(source: Source, signal: AbortSignal) {
    const client = await this.options.state.read((view) => this.assertScope(source, view));
    if (client.githubOrigin !== undefined && client.githubOrigin !== this.issuer.origin) {
      ownershipConflict();
    }
    this.clients.assertSigningClient(client);
    return this.gitIdentities.resolve(client.appId, signal, async (useJwt) => {
      return useJwt(await this.clients.signClientAssertion(client, signal));
    });
  }

  async source(
    view: PlatformReadView,
    ref: CredentialSourceReference,
    input: GitHubAppSourceRegistrationInput,
  ): Promise<GitHubAppInstallationCredentialSource> {
    const scope = await approvedGitHubScope(view, this.options.githubApp, input);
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
    const secretName = await this.clients.reference(client, workspace, endpoint, signal);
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
        workspaceSecretNames: { private_key: secretName },
      },
    } as const;
  }
}
