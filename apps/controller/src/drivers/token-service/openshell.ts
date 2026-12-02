import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  isName,
  type AccessBinding,
  type Backend,
  type CredentialClientSecretInstance,
  type CredentialClientSecretRegistration,
  type CredentialProxyDriver,
  type CredentialRefreshStatus,
  type CredentialSource,
  type CredentialSourceReference,
  type ErrorDetail,
  type GitHubAppInstallationCredentialSource,
  type JSONSchema,
  type Namespace,
  type OAuthAccountRef,
  type OAuthClientSecretInstance,
  type OAuthConnectionClient,
  type OAuthCredentialSource,
  type ResolvedCredential,
  type SourceLifecycleConfig,
  type SourceRefreshOperation,
  type SourceRegistrationInput,
  type SourceUpdate,
  type TokenServiceDeviceAuthorizationContext,
  type TokenServiceDriver,
  type TokenServiceSourceInstance,
} from "@openclaw-enterprise/contracts";
import {
  CredentialDeliveryFailedError,
  ResourceStateConflictError,
  ScopeViolationError,
  TokenServiceSourceInputError,
  type PlatformStateStore,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import { isNonEmptyString } from "@openclaw-enterprise/utils";

import {
  openShellSourceCredentialEnvironment,
  type OpenShellGateway,
} from "../../backends/openshell.ts";
import {
  OpenShellProviderStore,
  ownershipConflict,
  type OpenShellNativeProvider,
} from "./openshell-provider.ts";

import {
  enrollCodexDeviceAuthorization,
  startCodexDeviceAuthorization,
} from "./codex-device-authorization.ts";
import type { GitHubAppEnrollment } from "./github-app-source.ts";
import type { GitHubAppIssuerOptions } from "./github-app-issuer.ts";
import { OpenShellGitHub } from "./openshell-github.ts";
import { OpenShellOAuth } from "./openshell-oauth.ts";
import { nativeCredentialKey, nativeRefreshStatus } from "./openshell-refresh.ts";
import { OpenShellClientSecrets } from "./openshell-clients.ts";
import { isWorkspaceSecretValue } from "./openshell-workspace-secret.ts";

export type { OpenShellNativeProvider } from "./openshell-provider.ts";

const maxProviderCredentialBytes = 8192;

export interface OpenShellTokenServiceOptions {
  /** Installation selection used for Driver routing and OpenShell resource labels. */
  readonly driverId: string;
  /** Persisted owner of Clients and Sources for this Driver and backing store. */
  readonly tokenServiceInstanceId: string;
  readonly backend: Backend<OpenShellGateway>;
  readonly storeIdentity: string;
  readonly state: PlatformStateStore;
  readonly resolveNamespace: (namespace: Readonly<Namespace>) => Promise<Readonly<Namespace>>;
  readonly resolveConnectionClient?: (
    ref: OAuthAccountRef,
    source?: Readonly<OAuthCredentialSource>,
  ) => Promise<OAuthConnectionClient>;
  readonly checkGitRecipients?: (
    namespace: Readonly<Namespace>,
    ref: CredentialSourceReference,
    transaction: PlatformUnitOfWork,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly githubApp?: GitHubAppEnrollment;
  readonly githubAppIssuerOptions?: GitHubAppIssuerOptions;
  readonly credentialProxy?: Pick<CredentialProxyDriver, "notifyCredentialUpdated">;
}

function validateLifecycle(config: SourceLifecycleConfig): void {
  if (Object.keys(config.settings).length !== 0) {
    throw new TokenServiceSourceInputError(
      "OpenShell requires a static Source with no lifecycle settings.",
    );
  }
}

function requireClientSecret(value: string) {
  if (!isNonEmptyString(value) || !isWorkspaceSecretValue(value)) {
    // Only this reason crosses the Driver boundary. Never forward the supplied value.
    throw new TokenServiceSourceInputError(
      "Invalid Credential Client secret.",
      "client_secret_invalid",
    );
  }
}

function staticCredential(value: string): string {
  if (!isNonEmptyString(value) || value.includes("\0") || !value.isWellFormed()) {
    throw new TokenServiceSourceInputError(
      "A static Source requires one nonempty UTF-8 credential value without NUL, CR, or LF.",
    );
  }
  if (/[\r\n]/.test(value)) {
    throw new TokenServiceSourceInputError(
      "OpenShell static credentials must not contain CR or LF.",
      "line_break_not_allowed",
    );
  }
  if (Buffer.byteLength(value, "utf8") > maxProviderCredentialBytes) {
    throw new TokenServiceSourceInputError(
      "OpenShell Provider credentials must be at most 8,192 UTF-8 bytes.",
    );
  }
  return value;
}

export class OpenShellTokenServiceDriver implements TokenServiceDriver {
  static readonly implementation = "openshell/token-service";

  static readonly configurationSchema: JSONSchema = Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  });

  static validateConfiguration(): readonly ErrorDetail[] {
    return [];
  }

  static readonly readStoreIdentity = OpenShellProviderStore.readStoreIdentity;
  private readonly providers: OpenShellProviderStore;
  readonly capability = "token_service";
  readonly implementation = OpenShellTokenServiceDriver.implementation;
  readonly clientScopes: TokenServiceDriver["clientScopes"];
  private readonly github: OpenShellGitHub;
  private readonly oauth: OpenShellOAuth;
  private readonly clients: OpenShellClientSecrets;
  readonly id: string;
  private readonly options: OpenShellTokenServiceOptions;

  constructor(options: OpenShellTokenServiceOptions) {
    this.id = options.driverId;
    this.options = options;
    this.providers = new OpenShellProviderStore(options);
    this.clientScopes = options.backend.client.hasOperatorCredentials
      ? { oauth2: ["namespace"], "github-app": ["namespace"] }
      : {};
    this.clients = new OpenShellClientSecrets({
      driverId: this.id,
      tokenServiceInstanceId: options.tokenServiceInstanceId,
      gateway: options.backend.client,
      workspaceFor: this.providers.workspaceFor.bind(this.providers),
      checkStore: this.providers.checkStore.bind(this.providers),
    });
    this.github = new OpenShellGitHub(options, this.providers, this.clients);
    this.oauth = new OpenShellOAuth(options, this.providers, this.clients);
    if (
      !isNonEmptyString(options.tokenServiceInstanceId) ||
      options.backend.drivers.token_service !== this.id
    ) {
      throw new ScopeViolationError(
        "The selected OpenShell Backend must declare this TokenService Driver.",
      );
    }
  }

  private assertDeviceEnrollment(context: TokenServiceDeviceAuthorizationContext) {
    if (
      context.harnessId !== "codex" ||
      !isNonEmptyString(context.namespaceId) ||
      !isNonEmptyString(context.ownerPrincipalId)
    ) {
      throw new ScopeViolationError("Device login is unavailable for this enrollment.");
    }
  }

  async startDeviceAuthorization(
    context: TokenServiceDeviceAuthorizationContext,
    signal: AbortSignal,
  ) {
    this.assertDeviceEnrollment(context);
    return startCodexDeviceAuthorization(signal);
  }

  async pollDeviceAuthorization(
    context: TokenServiceDeviceAuthorizationContext,
    privateState: string,
    beforeCreate: () => Promise<void>,
    signal: AbortSignal,
  ) {
    this.assertDeviceEnrollment(context);
    return enrollCodexDeviceAuthorization(
      privateState,
      context,
      beforeCreate,
      this.createSource.bind(this),
      signal,
    );
  }

  async prepareClientSecret(
    client: CredentialClientSecretRegistration,
    secret: string,
    signal: AbortSignal,
    namespace?: Readonly<Namespace>,
  ) {
    requireClientSecret(secret);
    const prepared = await this.clients.prepare(client, signal, namespace);
    if (client.kind === "github-app") {
      await this.github.verifyKey(client.appId, secret, signal);
    }
    return prepared;
  }

  async registerClientSecret(
    client: CredentialClientSecretRegistration,
    secret: string,
    signal: AbortSignal,
  ) {
    requireClientSecret(secret);
    return this.clients.register(client, secret, signal);
  }

  async updateClientSecret(
    client: CredentialClientSecretInstance,
    secret: string,
    signal: AbortSignal,
  ) {
    requireClientSecret(secret);
    if (client.kind === "github-app") {
      await this.github.verifyKey(client.appId, secret, signal);
    }
    return this.clients.rotate(client, secret, signal);
  }

  resolveClientSecret(client: OAuthClientSecretInstance, signal: AbortSignal) {
    return this.clients.resolve(client, signal);
  }

  removeClientSecret(client: CredentialClientSecretInstance, signal: AbortSignal) {
    return this.clients.remove(client, signal);
  }

  recoverClientSecret(
    client: CredentialClientSecretInstance,
    mode: "cleanup" | "teardown" | "confirm",
    signal: AbortSignal,
  ) {
    return this.clients.recover(client, mode, signal);
  }

  private ownedRef(source: TokenServiceSourceInstance): CredentialSourceReference {
    if (source.tokenServiceInstanceId !== this.options.tokenServiceInstanceId) {
      throw new ResourceStateConflictError("This Source belongs to another TokenService instance.");
    }
    const ref = source.sourceRef;
    if (
      ref.kind !== "credential_source" ||
      !isNonEmptyString(ref.namespaceId) ||
      !isNonEmptyString(ref.id)
    ) {
      throw new ScopeViolationError("OpenShell requires a Namespace credential Source.");
    }
    return ref;
  }

  async createSource(
    input: SourceRegistrationInput,
    signal: AbortSignal,
  ): Promise<CredentialSource> {
    signal.throwIfAborted();
    if (!isNonEmptyString(input.namespaceId) || !isName(input.name)) {
      throw new ScopeViolationError("The credential source identity is invalid.");
    }
    if (input.type === "oauth2-refresh-token") {
      return this.oauth.enroll(input, signal);
    }
    if (input.type === "github-app-installation") {
      return this.github.enroll(input, signal);
    }
    if (input.type !== "static") {
      throw new TokenServiceSourceInputError(
        "The OpenShell TokenService does not support this Source.",
      );
    }
    validateLifecycle(input.lifecycleConfig);
    const credential = staticCredential(input.secret);
    const ref: CredentialSourceReference = {
      kind: "credential_source",
      namespaceId: input.namespaceId,
      id: "cs_" + randomUUID(),
    };
    const profile = this.providers.profile(ref);
    return this.options.state.transact(async ({ namespaces, credentialSources }) => {
      const namespace = await namespaces.lockNamespace(ref.namespaceId);
      if (namespace?.status !== "ready") {
        throw new ResourceStateConflictError("The credential source Namespace is not ready.");
      }
      if (
        (await credentialSources.listCredentialSources(namespace.id)).some(
          ({ name }) => name === input.name,
        )
      ) {
        throw new ResourceStateConflictError("A Source already uses this name in the Namespace.");
      }
      const { client, workspace, workspaceId } = await this.providers.workspaceFor(
        namespace,
        signal,
      );
      await client.importProviderProfile(workspace, profile, signal);
      this.providers.profileVersion(
        await client.getProviderProfile(workspace, profile.id, signal),
        ref,
      );
      await this.providers.workspaceFor(namespace, signal, workspaceId);
      // TODO: Require the Workspace and profile identity on create when OpenShell #5931 ships.
      const created = this.providers.provider(
        await client.createProvider(
          {
            workspace,
            name: profile.id,
            type: profile.id,
            labels: this.providers.labels(ref),
            credentials: { [openShellSourceCredentialEnvironment(ref.id)]: credential },
          },
          signal,
        ),
        ref,
        workspace,
      );
      await this.providers.workspaceFor(namespace, signal, workspaceId);
      const saved = await credentialSources.createCredentialSource({
        id: ref.id,
        namespaceId: ref.namespaceId,
        name: input.name,
        type: "static",
        ownerCapability: "token_service",
        tokenServiceInstanceId: this.options.tokenServiceInstanceId,
        state: "ready",
        config: input.config,
        ...(input.connectionTemplateId === undefined
          ? {}
          : { connectionTemplateId: input.connectionTemplateId }),
        backendRef: { workspaceId, providerId: created.id },
        createdAt: new Date().toISOString(),
      });
      return this.providers.locator(saved, "ready").source;
    });
  }

  async updateSource(
    source: TokenServiceSourceInstance,
    update: SourceUpdate,
    signal: AbortSignal,
  ): Promise<CredentialSource> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    if (update.lifecycleConfig) {
      validateLifecycle(update.lifecycleConfig);
    }
    const credential = update.secret !== undefined ? staticCredential(update.secret) : undefined;
    const updated = await this.options.state.transact(async ({ namespaces, credentialSources }) => {
      const namespace = await namespaces.lockNamespace(ref.namespaceId);
      if (namespace?.status !== "ready") {
        throw new ResourceStateConflictError("The credential source Namespace is not ready.");
      }
      const found = await credentialSources.lockCredentialSource(ref.namespaceId, ref.id);
      const { source: owned, workspaceId, providerId } = this.providers.locator(found, "ready");
      if (owned.type !== "static") {
        throw new ResourceStateConflictError("Only a ready static Source can be updated.");
      }
      const placed = await this.providers.workspaceFor(namespace, signal, workspaceId);
      const current = await this.providers.readProvider(placed, ref, providerId, signal, owned);
      if (credential === undefined) {
        return { source: owned };
      }
      const { client, workspace } = placed;
      if (!client.updateProviderCredentialsConditionally) {
        ownershipConflict();
      }
      // TODO: Require the registered Provider ID on update when OpenShell #5931 ships.
      const rotated = this.providers.provider(
        await client.updateProviderCredentialsConditionally(
          {
            workspace,
            name: current.name,
            type: current.name,
            labels: this.providers.labels(ref),
            credentials: { [openShellSourceCredentialEnvironment(ref.id)]: credential },
          },
          current.resourceVersion,
          signal,
        ),
        ref,
        workspace,
        current.id,
      );
      const after = await this.providers.workspaceFor(namespace, signal, workspaceId);
      const observed = await this.providers.readProvider(after, ref, providerId, signal, owned);
      if (
        observed.resourceVersion !== rotated.resourceVersion ||
        BigInt(rotated.resourceVersion) <= BigInt(current.resourceVersion) ||
        observed.profileVersion !== current.profileVersion
      ) {
        ownershipConflict();
      }
      return { source: owned, version: rotated.resourceVersion };
    });
    const delivery = this.options.credentialProxy;
    if (updated.version !== undefined && delivery !== undefined) {
      try {
        if (!delivery.notifyCredentialUpdated) {
          throw new CredentialDeliveryFailedError();
        }
        await delivery.notifyCredentialUpdated(
          { sourceRef: ref, version: updated.version },
          () => this.resolveCredential(source, signal),
          signal,
        );
      } catch {
        throw new CredentialDeliveryFailedError();
      }
    }
    return updated.source;
  }

  private async savedSource(
    ref: CredentialSourceReference,
    purpose: "delivery" | "withdrawal" = "delivery",
  ) {
    return this.options.state.read(async ({ namespaces, credentialSources }) => {
      const namespace = await namespaces.findNamespace(ref.namespaceId);
      if (
        namespace?.status !== "ready" &&
        !(purpose === "withdrawal" && namespace?.status === "deleting")
      ) {
        throw new ResourceStateConflictError("The credential source Namespace is not ready.");
      }
      const found = await credentialSources.findCredentialSource(ref.namespaceId, ref.id);
      return {
        namespace,
        ...this.providers.locator(
          found,
          purpose === "withdrawal" && found?.state === "deleting" ? "deleting" : "ready",
        ),
      };
    });
  }

  private deliveryWorkspace(
    namespace: Readonly<Namespace>,
    source: CredentialSource,
    workspaceId: string,
    signal: AbortSignal,
  ) {
    return source.type === "static"
      ? this.providers.workspaceFor(namespace, signal, workspaceId)
      : this.providers.renewableWorkspace(namespace, signal, workspaceId);
  }

  /** Look up the authoritative Provider for same-Backend attachment without reading its value. */
  async resolveNativeProvider(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
    purpose: "delivery" | "withdrawal" = "delivery",
  ): Promise<OpenShellNativeProvider> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const {
      namespace,
      workspaceId,
      providerId,
      source: saved,
    } = await this.savedSource(ref, purpose);
    const placed =
      purpose === "withdrawal"
        ? await this.providers.workspaceFor(namespace, signal, workspaceId)
        : await this.deliveryWorkspace(namespace, saved, workspaceId, signal);
    if (saved.type === "github-app-installation" && purpose === "delivery") {
      await this.github.assertScope(saved);
    }
    return this.providers.readProvider(placed, ref, providerId, signal, saved, purpose);
  }

  async resolveCredential(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
  ): Promise<ResolvedCredential> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const { namespace, workspaceId, providerId, source: saved } = await this.savedSource(ref);
    const placed = await this.deliveryWorkspace(namespace, saved, workspaceId, signal);
    if (saved.type === "github-app-installation") {
      await this.github.assertScope(saved);
    }
    const current = await this.providers.readProvider(placed, ref, providerId, signal, saved);
    const operator = this.options.backend.client.credentialClientForNamespace(current.workspace);
    const resolved = await operator.getProviderCredential(
      current.workspace,
      current.name,
      nativeCredentialKey(saved),
      signal,
    );
    const after = await this.deliveryWorkspace(namespace, saved, workspaceId, signal);
    if (
      !isDeepStrictEqual(
        current,
        await this.providers.readProvider(after, ref, providerId, signal, saved),
      )
    ) {
      ownershipConflict();
    }
    return {
      credential: resolved.value,
      version: current.resourceVersion,
      ...(resolved.expirationTime === undefined ? {} : { expiresAt: resolved.expirationTime }),
    };
  }

  assertCurrentGitHubAppSourceScope(source: Readonly<GitHubAppInstallationCredentialSource>) {
    return this.github.assertScope(source);
  }

  maintainGitSources(limit: number, afterId?: string) {
    return this.github.maintain(limit, afterId);
  }

  async forceRefresh(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
  ): Promise<SourceRefreshOperation> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    if ((await this.savedSource(ref)).source.type === "github-app-installation") {
      await this.github.renew(ref, signal, "forced");
      return { ...source, operationId: randomUUID() };
    }
    return this.oauth.withProvider(ref, "ready", signal, async (current) => {
      const operationId = randomUUID();
      const result = await current.manager.rotateProviderCredential(
        current.workspace,
        current.name,
        current.key,
        operationId,
        signal,
      );
      nativeRefreshStatus(result, current.source, current.providerId, current.name);
      return { ...source, operationId };
    });
  }

  async getRefreshStatus(
    operation: SourceRefreshOperation,
    signal: AbortSignal,
  ): Promise<CredentialRefreshStatus> {
    signal.throwIfAborted();
    const ref = this.ownedRef(operation);
    if ((await this.savedSource(ref)).source.type === "github-app-installation") {
      return this.github.status(ref, signal);
    }
    return this.oauth.withProvider(ref, "ready", signal, async (current) => {
      const result = await current.manager.getProviderRefreshStatus(
        current.workspace,
        current.name,
        current.key,
        signal,
      );
      return nativeRefreshStatus(result, current.source, current.providerId, current.name);
    });
  }

  async removeSource(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
  ): Promise<readonly AccessBinding[]> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    return this.options.state.transact(async ({ namespaces, credentialSources, iamPolicy }) => {
      const namespace = await namespaces.lockNamespace(ref.namespaceId);
      if (!namespace) {
        throw new ResourceStateConflictError("The credential source Namespace is unavailable.");
      }
      const found = await credentialSources.lockCredentialSource(ref.namespaceId, ref.id);
      const { workspaceId, providerId, source: saved } = this.providers.locator(found, "deleting");
      if (saved.type === "oauth2-refresh-token" && !saved.consent.revocationRequestedBy) {
        throw new ResourceStateConflictError("The OAuth Source is not retiring.");
      }
      if (
        saved.type !== "oauth2-refresh-token" &&
        (await credentialSources.findBlockingReference(ref.namespaceId, ref.id))
      ) {
        throw new ResourceStateConflictError("The credential source is still referenced.");
      }
      if (saved.type === "github-app-installation") {
        await this.github.revoke(namespace, ref, saved, signal);
      }
      await this.providers.removeNativeSource(
        namespace,
        ref,
        saved,
        workspaceId,
        providerId,
        signal,
      );
      signal.throwIfAborted();
      if (saved.type === "oauth2-refresh-token") {
        if (!saved.consent.revokedAt) {
          await credentialSources.confirmOAuthRevocation(
            ref.namespaceId,
            ref.id,
            new Date().toISOString(),
          );
        }
        if (await credentialSources.hasReferences(ref.namespaceId, ref.id)) {
          return [];
        }
      }
      const removed = (await iamPolicy.listAccessBindings(ref.namespaceId)).filter(
        (binding) => binding.resourceKind === "credential_source" && binding.resourceId === ref.id,
      );
      if (!(await credentialSources.deleteCredentialSource(ref.namespaceId, ref.id))) {
        throw new ResourceStateConflictError("The credential source changed during deletion.");
      }
      return Object.freeze(removed);
    });
  }
}
