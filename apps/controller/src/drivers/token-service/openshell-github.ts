import { randomUUID } from "node:crypto";
import type {
  CredentialRefreshStatus,
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  GitHubAppClientSecretInstance,
  Namespace,
  SourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import {
  CredentialDeliveryFailedError,
  DependencyUnavailableError,
  PostgresCommitOutcomeUnknownError,
  ResourceStateConflictError,
  ScopeViolationError,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";

import { openShellProviderName } from "../../backends/openshell.ts";
import type { GitHubAppRepositorySelection } from "../repo/github/access/repository-grant.ts";
import { providerClockSkewMs } from "../repo/github/access/driver/lifetime.ts";
import { createGitHubAppSourceIssuer, type GitHubAppSourceIssuer } from "./github-app-issuer.ts";
import {
  admitGitHubAppSourceScope,
  isGitHubAppSourceScopeCurrent,
  qualifyGitHubAppSourceScopeWithCeiling,
} from "./github-app-source.ts";
import type { OpenShellTokenServiceOptions } from "./openshell.ts";
import type { OpenShellClientSecrets } from "./openshell-clients.ts";
import { type OpenShellProviderStore, ownershipConflict } from "./openshell-providers.ts";
import { githubAppRenewalLeadMs, sourceMaintenanceResult } from "./source-maintenance.ts";

// Keep the normal renewal margin ahead of the Gateway's five-minute minimum
// remaining lifetime for an ordinary credential read.
const renewalLeadMs = 5 * 60_000 + githubAppRenewalLeadMs;

type Source = Readonly<GitHubAppInstallationCredentialSource>;
type Client = Awaited<ReturnType<PlatformUnitOfWork["credentialClients"]["find"]>>;
type Grant = Awaited<ReturnType<GitHubAppSourceIssuer["mintInstallationToken"]>>;

function material(grant: Grant) {
  return {
    credentials: { GITHUB_TOKEN: grant.credential },
    credentialExpirationTimes: { GITHUB_TOKEN: grant.expiresAt },
  };
}

function expiry(provider: {
  readonly credentialExpirationTimes?: Readonly<Record<string, string>>;
}) {
  const value = provider.credentialExpirationTimes?.GITHUB_TOKEN;
  if (!value || !Number.isFinite(Date.parse(value))) {
    ownershipConflict();
  }
  return value;
}

/**
 * Keep signing authority in the Client's Workspace Secret. The API schedules this
 * owner to recheck the finite repository grant on every mint. Only the resulting
 * installation token is available for direct Provider attachment.
 */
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
    if (
      client?.kind !== "github-app" ||
      client.namespaceId !== namespaceId ||
      client.appId !== appId ||
      client.tokenServiceInstanceId !== tokenServiceInstanceId ||
      !client.backendRef ||
      !client.registrationRef
    ) {
      ownershipConflict();
    }
    return { ...client, tokenServiceInstanceId };
  }

  private approved(source: Source) {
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

  async assertScope(source: Source) {
    this.approved(source);
    const client = await this.options.state.read(({ credentialClients }) =>
      credentialClients.find(source.clientId),
    );
    const approved = this.checkedClient(client, source.namespaceId, source.scope.appId);
    if (approved.backendRef?.workspaceId !== source.backendRef?.workspaceId) {
      ownershipConflict();
    }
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
      await this.issuer.revoke(grant.credential, AbortSignal.timeout(3000)).catch(() => false);
      throw new ResourceStateConflictError(
        "The GitHub installation token is already due for renewal.",
      );
    }
    return grant;
  }

  async enroll(
    input: Extract<SourceRegistrationInput, { type: "github-app-installation" }>,
    signal: AbortSignal,
  ): Promise<Source> {
    const config = this.options.githubApp;
    if (!config) {
      throw new ResourceStateConflictError("GitHub App Source enrollment is unavailable.");
    }
    const scope = qualifyGitHubAppSourceScopeWithCeiling(
      admitGitHubAppSourceScope(input, config.registry),
      config.repositoryNetworkPolicyCeiling,
    );
    const ref = {
      kind: "credential_source" as const,
      namespaceId: input.namespaceId,
      id: "cs_" + randomUUID(),
    };
    const profile = this.providers.profile(ref, input.type);
    let grant: Grant | undefined;
    try {
      return await this.options.state.transact(
        async ({ namespaces, credentialClients, credentialSources }) => {
          const namespace = await namespaces.lockNamespace(ref.namespaceId);
          if (namespace?.status !== "ready") {
            ownershipConflict();
          }
          const client = this.checkedClient(
            await credentialClients.lock(input.clientId),
            namespace.id,
            scope.appId,
          );
          const {
            client: gateway,
            workspace,
            workspaceId,
          } = await this.providers.renewableWorkspace(
            namespace,
            signal,
            client.backendRef?.workspaceId,
          );
          if (
            (await credentialSources.listCredentialSources(namespace.id)).some(
              (other) => other.name === input.name,
            )
          ) {
            throw new ResourceStateConflictError(
              "A Source already uses this name in the Namespace.",
            );
          }
          grant = await this.mint(client, scope, signal);
          const source: Source = {
            id: ref.id,
            namespaceId: ref.namespaceId,
            name: input.name,
            type: input.type,
            clientId: input.clientId,
            ownerCapability: "token_service",
            tokenServiceInstanceId: this.options.tokenServiceInstanceId,
            state: "ready",
            scope: { ...scope, repositories: grant.repositories },
            createdAt: new Date().toISOString(),
          };
          this.approved(source);
          await gateway.importProviderProfile(workspace, profile, signal);
          const version = this.providers.profileVersion(
            await gateway.getProviderProfile(workspace, profile.id, signal),
            ref,
            source.type,
          );
          let providerId: string | undefined;
          try {
            await this.providers.renewableWorkspace(namespace, signal, workspaceId);
            const created = this.providers.provider(
              await gateway.createProvider(
                {
                  workspace,
                  name: profile.id,
                  type: profile.id,
                  labels: this.providers.labels(ref),
                  ...material(grant),
                },
                signal,
              ),
              ref,
              workspace,
            );
            providerId = created.id;
            const saved = {
              ...source,
              backendRef: { workspaceId, providerId: created.id, profileVersion: version },
            };
            await this.providers.readProvider(
              await this.providers.renewableWorkspace(namespace, signal, workspaceId),
              ref,
              created.id,
              signal,
              saved,
            );
            await credentialSources.createCredentialSource(saved);
            return saved;
          } catch (error) {
            await this.providers.discardEnrollment(
              namespace,
              ref,
              source,
              workspaceId,
              version,
              providerId,
            );
            throw error;
          }
        },
      );
    } catch (error) {
      // A committed Source can already be in use. Never revoke it on an ambiguous commit.
      if (grant && !(error instanceof PostgresCommitOutcomeUnknownError)) {
        await this.issuer.revoke(grant.credential, AbortSignal.timeout(3000)).catch(() => false);
      }
      throw error;
    }
  }

  private async current(
    namespace: Readonly<Namespace>,
    ref: CredentialSourceReference,
    source: Source,
    signal: AbortSignal,
  ) {
    const { workspaceId, providerId } = this.providers.locator(
      source,
      source.state === "deleting" ? "deleting" : "ready",
    );
    const placed = await this.providers.renewableWorkspace(namespace, signal, workspaceId);
    const name = openShellProviderName(ref.id);
    const raw = await placed.client.getProvider(placed.workspace, name, signal);
    if (!raw && source.state === "deleting") {
      return;
    }
    const provider = this.providers.provider(raw, ref, placed.workspace, providerId);
    const profile = await placed.client.getProviderProfile(placed.workspace, name, signal);
    if (
      this.providers.profileVersion(profile, ref, source.type) !== source.backendRef?.profileVersion
    ) {
      ownershipConflict();
    }
    return { ...placed, provider, expiresAt: expiry(provider) };
  }

  async status(
    ref: CredentialSourceReference,
    signal: AbortSignal,
  ): Promise<CredentialRefreshStatus> {
    const { source, namespace } = await this.options.state.read(async (view) => ({
      namespace: await view.namespaces.findNamespace(ref.namespaceId),
      source: this.providers.locator(
        await view.credentialSources.findCredentialSource(ref.namespaceId, ref.id),
        "ready",
      ).source,
    }));
    if (namespace?.status !== "ready" || source.type !== "github-app-installation") {
      ownershipConflict();
    }
    await this.assertScope(source);
    const current = await this.current(namespace, ref, source, signal);
    if (!current) {
      ownershipConflict();
    }
    return {
      state: Date.parse(current.expiresAt) > Date.now() ? "ready" : "failed",
      expiresAt: current.expiresAt,
    };
  }

  async renew(ref: CredentialSourceReference, signal: AbortSignal, mode: "forced" | "due") {
    const committed = await this.options.state.transact(async (transaction) => {
      const { namespaces, credentialClients, credentialSources } = transaction;
      const namespace = await namespaces.lockNamespace(ref.namespaceId);
      const found = await credentialSources.lockCredentialSource(ref.namespaceId, ref.id);
      if (
        namespace?.status !== "ready" ||
        found?.ownerCapability !== "token_service" ||
        found.state !== "ready" ||
        found.type !== "github-app-installation"
      ) {
        if (mode === "due") {
          return;
        }
        ownershipConflict();
      }
      this.approved(found);
      const client = this.checkedClient(
        await credentialClients.lock(found.clientId),
        namespace.id,
        found.scope.appId,
      );
      const current = await this.current(namespace, ref, found, signal);
      if (!current || current.workspaceId !== client.backendRef?.workspaceId) {
        ownershipConflict();
      }
      const { client: gateway, workspace, provider, expiresAt } = current;
      if (mode === "due" && Date.parse(expiresAt) - Date.now() > renewalLeadMs) {
        // Retry serving confirmation after any lost response without exporting a token.
        return { version: provider.resourceVersion, minted: false };
      }
      if (!gateway.updateProviderCredentialsConditionally) {
        throw new DependencyUnavailableError("The Gateway cannot rotate this Provider.");
      }
      const check = this.options.checkGitRecipients;
      if (!check) {
        throw new CredentialDeliveryFailedError(false);
      }
      // A refusal can queue a withdrawal on this transaction. Commit that work
      // before reporting failure. Recheck after the network exchange, immediately
      // before the conditional write can expose the token to attached Sandboxes.
      try {
        await check(current.namespace, ref, transaction, signal);
      } catch {
        return { blocked: true as const };
      }
      const grant = await this.mint(client, found.scope, signal);
      try {
        await check(current.namespace, ref, transaction, signal);
      } catch {
        await this.issuer.revoke(grant.credential, AbortSignal.timeout(3000)).catch(() => false);
        return { blocked: true as const };
      }
      const updated = this.providers.provider(
        await gateway.updateProviderCredentialsConditionally(
          {
            workspace,
            name: provider.name,
            type: provider.name,
            labels: this.providers.labels(ref),
            ...material(grant),
          },
          provider.resourceVersion,
          signal,
        ),
        ref,
        workspace,
        provider.id,
      );
      if (
        BigInt(updated.resourceVersion) <= BigInt(provider.resourceVersion) ||
        Date.parse(expiry(updated)) !== Date.parse(grant.expiresAt)
      ) {
        ownershipConflict();
      }
      return { version: updated.resourceVersion, minted: true };
    });
    if (!committed) {
      return;
    }
    if ("blocked" in committed) {
      throw new CredentialDeliveryFailedError(false);
    }
    const proxy = this.options.credentialProxy;
    try {
      if (!proxy?.notifyCredentialUpdated) {
        throw new Error("Delivery acknowledgement is unavailable.");
      }
      await proxy.notifyCredentialUpdated(
        { sourceRef: ref, version: committed.version },
        () => Promise.reject(new Error("Native delivery cannot export credentials.")),
        signal,
      );
    } catch {
      throw new CredentialDeliveryFailedError(committed.minted);
    }
  }

  async maintain(limit: number, afterId?: string) {
    const sources = await this.options.state.read(({ credentialSources }) =>
      credentialSources.scanReadyTokenServiceSourceIds(
        "github-app-installation",
        this.options.tokenServiceInstanceId,
        limit,
        afterId,
      ),
    );
    const outcomes = await Promise.allSettled(
      sources.map(({ namespaceId, id }) =>
        this.renew(
          { kind: "credential_source", namespaceId, id },
          AbortSignal.timeout(30_000),
          "due",
        ),
      ),
    );
    return sourceMaintenanceResult(sources, limit, outcomes);
  }

  async revoke(
    namespace: Readonly<Namespace>,
    ref: CredentialSourceReference,
    source: Source,
    signal: AbortSignal,
  ) {
    const current = await this.current(namespace, ref, source, signal);
    if (!current) {
      return;
    }
    // A timed-out conditional update can outlive its database lock. Once the
    // Source is deleting no new mint can start. Advance the Provider version so
    // every earlier write either won first (retry retirement) or can no longer win.
    const { client, workspace, provider } = current;
    if (!client.advanceProviderVersion) {
      throw new DependencyUnavailableError("The Gateway cannot retire this Provider safely.");
    }
    const retired = this.providers.provider(
      await client.advanceProviderVersion(
        workspace,
        provider.name,
        provider.resourceVersion,
        signal,
      ),
      ref,
      workspace,
      provider.id,
    );
    const usableUntil = Date.parse(current.expiresAt);
    if (
      BigInt(retired.resourceVersion) <= BigInt(provider.resourceVersion) ||
      Date.parse(expiry(retired)) !== usableUntil
    ) {
      ownershipConflict();
    }
    // The issuer subtracts one skew allowance before caching. Wait for expiry
    // plus the same allowance if the Gateway can no longer release the value.
    if (usableUntil + 2 * providerClockSkewMs <= Date.now()) {
      return;
    }
    if (usableUntil > Date.now()) {
      const operator = this.options.backend.client.credentialClientForNamespace(current.workspace);
      const { value } = await operator.getProviderCredential(
        current.workspace,
        current.provider.name,
        "GITHUB_TOKEN",
        signal,
        "revoke",
      );
      if (await this.issuer.revoke(value, signal)) {
        return;
      }
    }
    throw new ResourceStateConflictError("GitHub App Source credential retirement is unconfirmed.");
  }
}
