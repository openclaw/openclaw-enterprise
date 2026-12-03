import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  CredentialSource,
  CredentialSourceReference,
  OAuthCredentialSource,
  OAuthConnectionRegistration,
  SourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError, type PlatformUnitOfWork } from "@openclaw-enterprise/occ";
import { openShellProviderName } from "../../backends/openshell.ts";
import { BUILTIN_CODEX_OAUTH_PRESET } from "../../backends/token-service/codex-oauth-preset.ts";
import type { OpenShellStoredProviderProfile } from "../sandbox/openshell-gateway-client.ts";
import { oauthSource } from "./oauth-source.ts";
import type { OpenShellTokenServiceOptions } from "./openshell.ts";
import type { OpenShellClientSecrets } from "./openshell-workspace-secret.ts";
import { type OpenShellProviderStore, ownershipConflict } from "./openshell-provider.ts";
import {
  checkRenewableProfile,
  custodyClient,
  nativeCredentialKey,
  nativeRefreshStatus,
  oauthRefresh,
  renewableProfile,
  supportsOpenShellRenewal,
} from "./openshell-refresh.ts";

type OAuthEnrollment = Extract<SourceRegistrationInput, { type: "oauth2-refresh-token" }>;
type OAuthOptions = Pick<
  OpenShellTokenServiceOptions,
  "state" | "tokenServiceInstanceId" | "resolveConnectionClient"
>;

export class OpenShellOAuth {
  private readonly options: OAuthOptions;
  private readonly providers: OpenShellProviderStore;
  private readonly clients: OpenShellClientSecrets;
  constructor(
    options: OAuthOptions,
    providers: OpenShellProviderStore,
    clients: OpenShellClientSecrets,
  ) {
    this.options = options;
    this.providers = providers;
    this.clients = clients;
  }
  async enroll(input: OAuthEnrollment, signal: AbortSignal): Promise<CredentialSource> {
    const ref: CredentialSourceReference = {
      kind: "credential_source",
      namespaceId: input.namespaceId,
      id: "cs_" + randomUUID(),
    };
    const source = oauthSource(input, ref, this.options.tokenServiceInstanceId, "registering");
    const registration = await this.registration(source);

    // Once configured, the Gateway can renew without OCC. Save its identity first so an
    // interrupted enrollment can always be retired. OCC publishes the Source with consent.
    const saved = await this.reserveProvider(ref, source, registration, input.grant, signal);
    await this.enableRenewal(ref, registration, input.grant, signal);
    return saved;
  }

  private async registration(source: OAuthCredentialSource): Promise<OAuthConnectionRegistration> {
    if (source.consent.kind === "builtin_codex") {
      return { ...BUILTIN_CODEX_OAUTH_PRESET, tokenEndpointAuthMethod: "none" };
    }
    const account = await this.options.resolveConnectionClient?.(
      { kind: "oauth_refresh_token", namespaceId: source.namespaceId, sourceId: source.id },
      source,
    );
    if (
      !account ||
      !supportsOpenShellRenewal({
        tokenUrl: account.registration.tokenUrl,
        method: account.registration.tokenEndpointAuthMethod,
        requirePublicAddresses: account.registration.resource !== undefined,
      })
    ) {
      throw new ResourceStateConflictError("The Gateway cannot renew this OAuth registration.");
    }
    return account.registration;
  }

  private async reserveProvider(
    ref: CredentialSourceReference,
    source: OAuthCredentialSource,
    registration: OAuthConnectionRegistration,
    grant: OAuthEnrollment["grant"],
    signal: AbortSignal,
  ) {
    return this.options.state.transact(
      async ({ namespaces, credentialSources, credentialClients }) => {
        const namespace = await namespaces.lockNamespace(ref.namespaceId);
        if (namespace?.status !== "ready") {
          throw new ResourceStateConflictError("The credential source Namespace is not ready.");
        }
        if (
          (await credentialSources.listCredentialSources(namespace.id)).some(
            ({ name }) => name === source.name,
          )
        ) {
          throw new ResourceStateConflictError("A Source already uses this name in the Namespace.");
        }
        const placed = await this.providers.renewableWorkspace(namespace, signal);
        const { client, workspace, workspaceId } = placed;
        custodyClient(client);
        const secretName = await this.clientSecretName(
          source,
          registration,
          credentialClients,
          workspace,
          signal,
        );
        const refresh = oauthRefresh(registration, grant.refreshToken, secretName);
        const key = nativeCredentialKey(source);
        const name = openShellProviderName(ref.id);
        const profile = renewableProfile(name, key, this.providers.labels(ref), refresh);
        await client.importProviderProfile(workspace, profile, signal);
        const storedProfile = await client.getProviderProfile(workspace, name, signal);
        const profileVersion = this.providers.ownedProfileVersion(storedProfile, ref);
        if (!storedProfile) {
          ownershipConflict();
        }
        let providerId: string | undefined;
        try {
          checkRenewableProfile(storedProfile, source, refresh);
          await this.providers.renewableWorkspace(namespace, signal, workspaceId);
          const created = this.providers.provider(
            await client.createProvider(
              {
                workspace,
                name,
                type: name,
                labels: this.providers.labels(ref),
                credentials: { [key]: grant.accessToken },
                credentialExpirationTimes: { [key]: grant.expiresAt },
              },
              signal,
            ),
            ref,
            workspace,
          );
          providerId = created.id;
          await this.providers.renewableWorkspace(namespace, signal, workspaceId);
          this.providers.provider(
            await client.getProvider(workspace, name, signal),
            ref,
            workspace,
            created.id,
          );
          const saved = await credentialSources.createCredentialSource({
            ...source,
            backendRef: { workspace, workspaceId, providerId: created.id, profileVersion },
          });
          return this.providers.locator(saved, "registering").source;
        } catch (error) {
          await this.providers.discardEnrollment(
            namespace,
            ref,
            source,
            workspaceId,
            profileVersion,
            providerId,
          );
          throw error;
        }
      },
    );
  }

  private async enableRenewal(
    ref: CredentialSourceReference,
    registration: OAuthConnectionRegistration,
    grant: OAuthEnrollment["grant"],
    signal: AbortSignal,
  ): Promise<void> {
    await this.withProvider(
      ref,
      "registering",
      signal,
      async ({
        source: current,
        name,
        providerId,
        workspace,
        manager,
        key,
        credentialClients,
        profile,
      }) => {
        const secretName = await this.clientSecretName(
          current,
          registration,
          credentialClients,
          workspace,
          signal,
        );
        const refresh = oauthRefresh(registration, grant.refreshToken, secretName);
        checkRenewableProfile(profile, current, refresh);
        const status = await manager.configureProviderRefresh(
          {
            workspace,
            provider: name,
            credentialKey: key,
            strategy: refresh.strategy,
            material: refresh.material,
            secretMaterialKeys: refresh.secretMaterialKeys,
            materialSecrets: refresh.materialSecrets,
            requestId: randomUUID(),
            expirationTime: grant.expiresAt,
          },
          signal,
        );
        if (
          nativeRefreshStatus(status, current, providerId, name).state !== "ready" ||
          !isDeepStrictEqual(status.materialSecrets, refresh.materialSecrets)
        ) {
          throw new ResourceStateConflictError(
            "The native Source has no confirmed credential or matching Client.",
          );
        }
      },
    );
  }

  private async clientSecretName(
    source: Readonly<OAuthCredentialSource>,
    registration: OAuthConnectionRegistration,
    credentialClients: PlatformUnitOfWork["credentialClients"],
    workspace: string,
    signal: AbortSignal,
  ) {
    if (source.consent.kind === "builtin_codex") {
      return undefined;
    }
    const stored = await credentialClients.lock(source.consent.oauthClientId);
    if (
      !stored ||
      stored.kind !== "oauth2" ||
      stored.namespaceId !== source.namespaceId ||
      stored.clientId !== registration.clientId ||
      stored.issuer !== registration.issuer ||
      stored.tokenEndpointAuthMethod !== registration.tokenEndpointAuthMethod ||
      !stored.allowedTokenUrls.includes(registration.tokenUrl)
    ) {
      ownershipConflict();
    }
    if (
      stored.tokenEndpointAuthMethod === "none" ||
      stored.tokenServiceInstanceId !== this.options.tokenServiceInstanceId
    ) {
      ownershipConflict();
    }
    return this.clients.reference(
      { ...stored, tokenServiceInstanceId: this.options.tokenServiceInstanceId },
      workspace,
      registration.tokenUrl,
      signal,
    );
  }

  async withProvider<T>(
    ref: CredentialSourceReference,
    expectedState: "registering" | "ready",
    signal: AbortSignal,
    operation: (current: {
      name: string;
      providerId: string;
      source: Readonly<OAuthCredentialSource>;
      credentialClients: PlatformUnitOfWork["credentialClients"];
      profile: OpenShellStoredProviderProfile;
      workspace: string;
      manager: ReturnType<typeof custodyClient>;
      key: string;
    }) => Promise<T>,
  ) {
    return this.options.state.transact(
      async ({ namespaces, credentialSources, credentialClients }) => {
        const namespace = await namespaces.lockNamespace(ref.namespaceId);
        if (namespace?.status !== "ready") {
          throw new ResourceStateConflictError("The credential source Namespace is not ready.");
        }
        const found = await credentialSources.lockCredentialSource(ref.namespaceId, ref.id);
        const {
          workspaceId,
          providerId,
          source: saved,
        } = this.providers.locator(found, expectedState);
        if (saved.type !== "oauth2-refresh-token") {
          throw new ResourceStateConflictError("This Source has no native OAuth renewal.");
        }
        const placed = await this.providers.renewableWorkspace(namespace, signal, workspaceId);
        const name = openShellProviderName(ref.id);
        const profile = await placed.client.getProviderProfile(placed.workspace, name, signal);
        if (
          !profile ||
          this.providers.ownedProfileVersion(profile, ref) !== saved.backendRef?.profileVersion
        ) {
          ownershipConflict();
        }
        checkRenewableProfile(profile, saved);
        this.providers.provider(
          await placed.client.getProvider(placed.workspace, name, signal),
          ref,
          placed.workspace,
          providerId,
        );
        return operation({
          source: saved,
          credentialClients,
          profile,
          name,
          providerId,
          workspace: placed.workspace,
          manager: custodyClient(placed.client),
          key: nativeCredentialKey(saved),
        });
      },
    );
  }
}
