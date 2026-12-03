import type {
  CredentialSourceReference,
  GitHubAppClientSecretInstance,
  GitHubAppInstallationCredentialSource,
  SourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import {
  CredentialDeliveryFailedError,
  DependencyUnavailableError,
  ResourceStateConflictError,
  ScopeViolationError,
  type PlatformReadView,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import type { GitHubAppRepositorySelection } from "../../repo/github/access/repository-grant.ts";
import { providerClockSkewMs } from "../../repo/github/access/driver/lifetime.ts";
import { createGitHubAppSourceIssuer, type GitHubAppSourceIssuer } from "../github-app-issuer.ts";
import {
  admitGitHubAppSourceScope,
  isGitHubAppSourceScopeCurrent,
  qualifyGitHubAppSourceScopeWithCeiling,
} from "../github-app-source.ts";
import { githubAppRenewalLeadMs } from "../source-maintenance.ts";
import { buildGitHubAppSource } from "../source-metadata.ts";
import type { OpenShellTokenServiceOptions } from "./driver.ts";
import { ownershipConflict, type OpenShellProviderStore, type StoredProvider } from "./provider.ts";
import type { OpenShellClientSecrets } from "./workspace-secret.ts";

// Allow for the Gateway's five-minute minimum remaining lifetime on ordinary reads.
const renewalLeadMs = 5 * 60_000 + githubAppRenewalLeadMs;

type Source = Readonly<GitHubAppInstallationCredentialSource>;
type Clients = PlatformReadView["credentialClients"];
type Client = Awaited<ReturnType<Clients["find"]>>;
type Renewal = { blocked: true } | { version: string; minted: boolean };

/** OCC checks the repository grant and attached recipients before replacing an installation token.
 * The shared signing key remains in its Workspace Secret. Only the token goes into the Provider. */
export class OpenShellGitHub {
  private readonly options: OpenShellTokenServiceOptions;
  private readonly providers: OpenShellProviderStore;
  private readonly clients: OpenShellClientSecrets;
  private readonly issuer: GitHubAppSourceIssuer;

  constructor(
    options: OpenShellTokenServiceOptions,
    providers: OpenShellProviderStore,
    clients: OpenShellClientSecrets,
  ) {
    this.options = options;
    this.providers = providers;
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

  private checkedClient(client: Client, namespaceId: string, appId: string) {
    const tokenServiceInstanceId = this.options.tokenServiceInstanceId;
    const workspaceId = client?.backendRef?.workspaceId;
    if (
      client?.kind !== "github-app" ||
      client.namespaceId !== namespaceId ||
      client.appId !== appId ||
      client.tokenServiceInstanceId !== tokenServiceInstanceId ||
      !workspaceId ||
      !client.registrationRef
    ) {
      ownershipConflict();
    }
    return { client: { ...client, tokenServiceInstanceId }, workspaceId };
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
    if (
      this.checkedClient(client, source.namespaceId, source.scope.appId).workspaceId !==
      source.backendRef?.workspaceId
    ) {
      ownershipConflict();
    }
  }

  async discard(credential: string) {
    await this.issuer.revoke(credential, AbortSignal.timeout(3000)).catch(() => false);
  }

  private async mint(
    client: GitHubAppClientSecretInstance,
    scope: GitHubAppRepositorySelection,
    signal: AbortSignal,
  ) {
    const grant = await this.clients.withSigningKey(client, signal, async (key) => {
      try {
        return await this.issuer.mintInstallationToken(scope, key, signal);
      } catch {
        throw new DependencyUnavailableError(
          "GitHub did not return an approved installation token.",
        );
      }
    });
    if (Date.parse(grant.expiresAt) - Date.now() <= renewalLeadMs) {
      await this.discard(grant.credential);
      throw new ResourceStateConflictError(
        "The GitHub installation token is already due for renewal.",
      );
    }
    return grant;
  }

  async issue(
    tx: PlatformUnitOfWork,
    ref: CredentialSourceReference,
    input: Extract<SourceRegistrationInput, { type: "github-app-installation" }>,
    signal: AbortSignal,
  ) {
    const config = this.options.githubApp;
    if (!config) {
      throw new ResourceStateConflictError("GitHub App Source enrollment is unavailable.");
    }
    const scope = qualifyGitHubAppSourceScopeWithCeiling(
      admitGitHubAppSourceScope(input, config.registry),
      config.repositoryNetworkPolicyCeiling,
    );
    const { client, workspaceId } = this.checkedClient(
      await tx.credentialClients.lock(input.clientId),
      ref.namespaceId,
      scope.appId,
    );
    const grant = await this.mint(client, scope, signal);
    const source = buildGitHubAppSource(input, ref, this.options.tokenServiceInstanceId, {
      ...scope,
      repositories: grant.repositories,
    });
    try {
      this.assertCurrent(source);
    } catch (error) {
      await this.discard(grant.credential);
      throw error;
    }
    return { source, workspaceId, credential: grant.credential, expiresAt: grant.expiresAt };
  }

  async renew(
    tx: PlatformUnitOfWork,
    ref: CredentialSourceReference,
    saved: StoredProvider,
    signal: AbortSignal,
    mode: "forced" | "due",
  ): Promise<Renewal> {
    const { source } = saved;
    if (source.type !== "github-app-installation") {
      ownershipConflict();
    }
    this.assertCurrent(source);
    const { client, workspaceId } = this.checkedClient(
      await tx.credentialClients.lock(source.clientId),
      source.namespaceId,
      source.scope.appId,
    );
    if (workspaceId !== saved.workspaceId) {
      ownershipConflict();
    }
    const current = await this.providers.installation(saved, signal);
    if (mode === "due" && Date.parse(current.expiresAt) - Date.now() > renewalLeadMs) {
      // Retry serving confirmation after a lost reply without minting again.
      return { version: current.version, minted: false };
    }
    const check = this.options.checkGitRecipients;
    if (!check) {
      throw new CredentialDeliveryFailedError(false);
    }
    // A refusal may queue withdrawal in this transaction. Commit that work before reporting failure.
    try {
      await check(current.namespace, ref, tx, signal);
    } catch {
      return { blocked: true };
    }
    const grant = await this.mint(client, source.scope, signal);
    // Check again after the GitHub exchange and before exposing the new token to attached Sandboxes.
    try {
      await check(current.namespace, ref, tx, signal);
    } catch {
      await this.discard(grant.credential);
      return { blocked: true };
    }
    const version = await current.replace(grant.credential, grant.expiresAt);
    return { version, minted: true };
  }

  async confirmDelivery(ref: CredentialSourceReference, result: Renewal, signal: AbortSignal) {
    if ("blocked" in result) {
      throw new CredentialDeliveryFailedError(false);
    }
    const proxy = this.options.credentialProxy;
    try {
      if (!proxy?.notifyCredentialUpdated) {
        throw new Error("Delivery acknowledgement is unavailable.");
      }
      await proxy.notifyCredentialUpdated(
        { sourceRef: ref, version: result.version },
        () => Promise.reject(new Error("Native delivery cannot export credentials.")),
        signal,
      );
    } catch {
      throw new CredentialDeliveryFailedError(result.minted);
    }
  }

  async revoke(expiresAt: string, credential: () => Promise<string>, signal: AbortSignal) {
    // The issuer already deducted one skew allowance. Wait for expiry plus a second
    // allowance if the Gateway can no longer release the credential for revocation.
    const usableUntil = Date.parse(expiresAt);
    if (usableUntil + 2 * providerClockSkewMs <= Date.now()) {
      return;
    }
    if (usableUntil > Date.now() && (await this.issuer.revoke(await credential(), signal))) {
      return;
    }
    throw new ResourceStateConflictError("GitHub App Source credential retirement is unconfirmed.");
  }
}
