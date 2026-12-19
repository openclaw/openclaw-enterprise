import { randomUUID } from "node:crypto";

import {
  isName,
  type AccessBinding,
  type Backend,
  type CredentialClientRecoveryMode,
  type CredentialClientSecretInstance,
  type CredentialClientSecretRegistration,
  type CredentialProxyDriver,
  type CredentialRefreshStatus,
  type CredentialSource,
  type CredentialSourceReference,
  type ErrorDetail,
  type GitHubAppInstallationCredentialSource,
  type JSONSchema,
  type JwtBearerSourceRegistrationInput,
  type Namespace,
  type NamespaceLifecycleHooks,
  type OAuthAccountRef,
  type OAuthClientSecretInstance,
  type OAuthConnectionClient,
  type OAuthConnectionRegistration,
  type OAuthCredentialSource,
  type ResolvedCredential,
  type SourceLifecycleConfig,
  type SourceRefreshOperation,
  type GitHubAppSourceRegistrationInput,
  type OAuthSourceRegistrationInput,
  type SourceRegistrationInput,
  type SourceUpdate,
  type TokenServiceDeviceAuthorizationContext,
  type TokenServiceDriver,
  type TokenServiceSourceInstance,
} from "@openclaw-enterprise/contracts";
import {
  CredentialDeliveryFailedError,
  publicNamespaceShape,
  ResourceStateConflictError,
  ScopeViolationError,
  TokenServiceSourceInputError,
  type PlatformStateStore,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

import {
  OpenShellBackendConfigurationFailure,
  type OpenShellGateway,
} from "../../../backends/openshell/backend.ts";
import { namespaceIdentityRefusal } from "../../../backends/openshell/gateway-errors.ts";
import {
  ensureOpenShellWorkspace,
  removeOpenShellWorkspace,
} from "../../../backends/openshell/workspace.ts";
import { BUILTIN_CODEX_OAUTH_PRESET } from "../../../backends/token-service/codex-oauth-preset.ts";
import {
  enrollCodexDeviceAuthorization,
  startCodexDeviceAuthorization,
} from "../codex-device-authorization.ts";
import {
  lockGitHubEnrollment,
  type GitHubAppPolicy,
} from "../../../connections/github-app-enrollment.ts";
import {
  createGitHubAppSourceIssuer,
  type GitHubAppIssuerOptions,
  type GitHubSigningClient,
} from "../../../connections/github-app-issuer.ts";
import { buildJwtBearerSource, buildOAuthSource, buildStaticSource } from "../source-metadata.ts";
import { OpenShellGitHub } from "./github-app.ts";
import {
  OpenShellProviderStore,
  ownershipConflict,
  type OpenShellNativeProvider,
  type ProviderEnrollment,
  type ProviderIdentity,
  type StoredProvider,
} from "./provider.ts";
import { oauthRefresh } from "./refresh.ts";
import { OpenShellClientSecrets, isWorkspaceSecretValue } from "./workspace-secret.ts";

export type { OpenShellNativeProvider } from "./provider.ts";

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
  readonly credentialProxy?: Pick<CredentialProxyDriver, "notifyCredentialUpdated">;
  readonly githubApp?: GitHubAppPolicy;
  readonly githubAppIssuerOptions?: GitHubAppIssuerOptions;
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

async function lockReadyNamespace(tx: PlatformUnitOfWork, namespaceId: string) {
  const namespace = await tx.namespaces.lockNamespace(namespaceId);
  if (namespace?.status !== "ready") {
    throw new ResourceStateConflictError("The credential source Namespace is not ready.");
  }
  return publicNamespaceShape(namespace);
}

function workspaceFailure(error: unknown) {
  const reason = namespaceIdentityRefusal(error);
  if (reason) {
    return { failure: "permanent" as const, reason };
  }
  if (error instanceof OpenShellBackendConfigurationFailure) {
    return {
      failure: "permanent" as const,
      reason:
        "Check the OpenShell Workspace name (at most 19 characters), state and OCC Namespace ownership.",
    };
  }
  throw error;
}

function workspaceLifecycle(providers: OpenShellProviderStore): NamespaceLifecycleHooks {
  return {
    cleanupIdentity: ({ namespace, signal }) => providers.cleanupIdentity(namespace, signal),
    async ensureNamespace({ namespace, signal }) {
      try {
        const placed = await providers.workspacePlacement(namespace, signal);
        await ensureOpenShellWorkspace(placed.client, placed.namespace, signal);
        return { namespaceId: namespace.id, namespaceReady: true };
      } catch (error) {
        return { namespaceId: namespace.id, namespaceReady: false, ...workspaceFailure(error) };
      }
    },
    async deleteNamespace({ namespace, signal }) {
      try {
        const placed = await providers.workspacePlacement(namespace, signal);
        const namespaceDeleted = await removeOpenShellWorkspace(
          placed.client,
          placed.namespace,
          signal,
        );
        return { namespaceId: namespace.id, namespaceDeleted };
      } catch (error) {
        return { namespaceId: namespace.id, namespaceDeleted: false, ...workspaceFailure(error) };
      }
    },
  };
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
  readonly namespaceLifecycleHooks?: NamespaceLifecycleHooks;
  readonly capability = "token_service";
  readonly implementation = OpenShellTokenServiceDriver.implementation;
  readonly sourceRegistrationTypes = Object.freeze([
    "static",
    "oauth2-refresh-token",
    "oauth2-jwt-bearer",
    "github-app-installation",
  ] as const);
  readonly clientScopes: TokenServiceDriver["clientScopes"];
  readonly assertClientSecret = requireClientSecret;
  private readonly clients: OpenShellClientSecrets;
  private readonly github: OpenShellGitHub;
  readonly id: string;
  private readonly options: OpenShellTokenServiceOptions;

  constructor(options: OpenShellTokenServiceOptions) {
    this.id = options.driverId;
    this.options = options;
    this.providers = new OpenShellProviderStore(options);
    // A paired Sandbox already runs the Backend lifecycle around its runtime resources.
    if (options.backend.drivers.sandbox === undefined) {
      this.namespaceLifecycleHooks = workspaceLifecycle(this.providers);
    }
    this.clientScopes = {
      "oauth2-public": ["installation", "namespace"],
      "oauth2-signing": ["namespace"],
      ...(options.backend.client.hasOperatorCredentials && {
        oauth2: ["namespace"],
        "github-app": ["namespace"],
      }),
    };
    const issuer = createGitHubAppSourceIssuer(options.githubAppIssuerOptions);
    this.clients = new OpenShellClientSecrets({
      driverId: this.id,
      tokenServiceInstanceId: options.tokenServiceInstanceId,
      gateway: options.backend.client,
      workspaceFor: this.providers.workspaceFor.bind(this.providers),
      checkStore: this.providers.checkStore.bind(this.providers),
      signGitHubApp: issuer.sign,
    });
    this.github = new OpenShellGitHub(options, this.clients, issuer.installationTokenUrl);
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
    return this.clients.prepare(client, secret, signal, namespace);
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
    return this.clients.rotate(client, secret, signal);
  }

  signClientAssertion(client: GitHubSigningClient, signal: AbortSignal): Promise<string> {
    return this.clients.signClientAssertion(client, signal);
  }

  resolveClientSecret(client: OAuthClientSecretInstance, signal: AbortSignal) {
    return this.clients.resolve(client, signal);
  }

  removeClientSecret(client: CredentialClientSecretInstance, signal: AbortSignal) {
    return this.clients.remove(client, signal);
  }

  recoverClientSecret(
    client: CredentialClientSecretInstance,
    mode: CredentialClientRecoveryMode,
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
    const ref: CredentialSourceReference = {
      kind: "credential_source",
      namespaceId: input.namespaceId,
      id: "cs_" + randomUUID(),
    };
    if (input.type === "oauth2-jwt-bearer") {
      return this.enrollJwtBearer(ref, input, signal);
    }
    if (input.type === "oauth2-refresh-token") {
      return this.enrollOAuth(ref, input, signal);
    }
    if (input.type === "github-app-installation") {
      return this.enrollGitHub(ref, input, signal);
    }
    if (input.type !== "static") {
      throw new TokenServiceSourceInputError(
        "The OpenShell TokenService does not support this Source.",
      );
    }
    validateLifecycle(input.lifecycleConfig);
    const credential = staticCredential(input.secret);
    const source = buildStaticSource(input, ref, this.options.tokenServiceInstanceId);
    return this.options.state.transact(async (tx) => {
      const namespace = await this.lockEnrollment(tx, input);
      return this.registerSource(tx, namespace, { source, credential }, signal);
    });
  }

  private async lockEnrollment(
    tx: PlatformUnitOfWork,
    input: Pick<SourceRegistrationInput, "namespaceId" | "name">,
  ) {
    const namespace = await lockReadyNamespace(tx, input.namespaceId);
    if (
      (await tx.credentialSources.listCredentialSources(namespace.id)).some(
        ({ name }) => name === input.name,
      )
    ) {
      throw new ResourceStateConflictError("A Source already uses this name in the Namespace.");
    }
    return namespace;
  }

  private async registerSource(
    tx: PlatformUnitOfWork,
    namespace: Readonly<Namespace>,
    input: ProviderEnrollment,
    signal: AbortSignal,
  ) {
    const { source } = input;
    const saveIdentity = async (backendRef: ProviderIdentity) => {
      const record =
        source.type === "static" ? { ...source, createdAt: new Date().toISOString() } : source;
      const saved = await tx.credentialSources.createCredentialSource(
        { ...record, backendRef },
        "deployment" in input && input.deployment,
      );
      return this.storedProvider(namespace, source.id, saved, source.state).source;
    };
    return this.providers.create(namespace, input, saveIdentity, signal);
  }

  private storedProvider(
    namespace: Readonly<Namespace>,
    sourceId: string,
    source: Readonly<CredentialSource> | undefined,
    state: CredentialSource["state"],
  ): StoredProvider {
    if (
      source === undefined ||
      source.type === "gcp-workload-identity" ||
      source.namespaceId !== namespace.id ||
      source.id !== sourceId ||
      source.tokenServiceInstanceId !== this.options.tokenServiceInstanceId ||
      source.state !== state
    ) {
      ownershipConflict();
    }
    const ref = asRecord(source.backendRef);
    if (!isNonEmptyString(ref?.workspaceId) || !isNonEmptyString(ref?.providerId)) {
      ownershipConflict();
    }
    return { namespace, source, workspaceId: ref.workspaceId, providerId: ref.providerId };
  }

  private async lockSource(
    tx: PlatformUnitOfWork,
    ref: CredentialSourceReference,
    state: "registering" | "ready",
  ) {
    const namespace = await lockReadyNamespace(tx, ref.namespaceId);
    const found = await tx.credentialSources.lockCredentialSource(ref.namespaceId, ref.id);
    return this.storedProvider(namespace, ref.id, found, state);
  }

  private async enrollJwtBearer(
    ref: CredentialSourceReference,
    input: JwtBearerSourceRegistrationInput,
    signal: AbortSignal,
  ) {
    // Commit the receipt before enabling independent issuance. An interrupted enrollment
    // stays visible as registering and can be removed through ordinary Source deletion.
    const client = await this.options.state.transact(async (tx) => {
      const namespace = await this.lockEnrollment(tx, input);
      const { source, client } = buildJwtBearerSource(
        await tx.credentialClients.lock(input.credentialClientId),
        input,
        ref,
        this.options.tokenServiceInstanceId,
        "registering",
      );
      await this.registerSource(
        tx,
        namespace,
        {
          source,
          refreshFor: (workspace) => this.clients.jwtRefresh(client, workspace, signal),
        },
        signal,
      );
      return client;
    });
    return this.options.state.transact(async (tx) => {
      const current = await this.lockSource(tx, ref, "registering");
      await tx.credentialClients.lock(client.id);
      await this.providers.configureRenewal(
        current,
        undefined,
        (workspace) => this.clients.jwtRefresh(client, workspace, signal),
        signal,
      );
      const published = await tx.credentialSources.markCredentialSourceReady(
        ref.namespaceId,
        ref.id,
      );
      return this.storedProvider(current.namespace, ref.id, published, "ready").source;
    });
  }

  private async enrollGitHub(
    ref: CredentialSourceReference,
    input: GitHubAppSourceRegistrationInput,
    signal: AbortSignal,
  ) {
    // Commit ownership before enabling background minting. Interrupted registrations
    // are discoverable by the same cleanup sweep as abandoned deployment Sources.
    const source = await this.options.state.transact(async (tx) => {
      const namespace = await this.lockEnrollment(tx, input);
      const client = await lockGitHubEnrollment(tx, input, this.options.githubApp);
      const pending = await this.github.source(tx, ref, input);
      await this.registerSource(
        tx,
        namespace,
        {
          source: pending,
          deployment: input.deployment,
          refreshFor: (workspace) =>
            this.github.buildRefreshConfig(pending, client, workspace, signal),
        },
        signal,
      );
      return pending;
    });
    try {
      return await this.options.state.transact(async (tx) => {
        const namespace = await lockReadyNamespace(tx, ref.namespaceId);
        const client = await lockGitHubEnrollment(tx, input, this.options.githubApp);
        const found = await tx.credentialSources.lockCredentialSource(ref.namespaceId, ref.id);
        const current = this.storedProvider(namespace, ref.id, found, "registering");
        await this.providers.configureRenewal(
          current,
          undefined,
          (workspace) => this.github.buildRefreshConfig(source, client, workspace, signal),
          signal,
        );
        const published = await tx.credentialSources.markCredentialSourceReady(
          ref.namespaceId,
          ref.id,
        );
        return this.storedProvider(current.namespace, ref.id, published, "ready").source;
      });
    } catch (error) {
      // A lost commit response can hide successful publication. Only expedite
      // cleanup of an unpublished registration. The durable timeout covers a crash.
      await this.options.state
        .transact(async (tx) => {
          await tx.namespaces.lockNamespace(ref.namespaceId);
          const store = tx.credentialSources;
          const found = await store.lockCredentialSource(ref.namespaceId, ref.id);
          if (found?.state === "registering") {
            await store.deferGitSourceCleanup(ref.namespaceId, ref.id, new Date().toISOString());
            await store.markCredentialSourceDeleting(ref.namespaceId, ref.id);
          }
        })
        .catch(() => undefined);
      throw error;
    }
  }

  private async enrollOAuth(
    ref: CredentialSourceReference,
    input: OAuthSourceRegistrationInput,
    signal: AbortSignal,
  ) {
    const source = buildOAuthSource(input, ref, this.options.tokenServiceInstanceId, "registering");
    const registration = await this.registration(source);
    const { grant } = input;
    const refreshFor = async (tx: PlatformUnitOfWork, workspace: string) => {
      const secret = await this.lockRenewalClient(tx.credentialClients, source, registration);
      const secretName = secret
        ? await this.clients.reference(secret, workspace, registration.tokenUrl, signal)
        : undefined;
      return oauthRefresh(registration, grant.refreshToken, secretName);
    };

    // Commit the identity before the Gateway can renew independently. If enrollment
    // stops here, OCC can retire this Provider. Only consent publication makes it ready.
    const saved = await this.options.state.transact(async (tx) => {
      const namespace = await this.lockEnrollment(tx, input);
      return this.registerSource(
        tx,
        namespace,
        {
          source,
          credential: grant.accessToken,
          expiresAt: grant.expiresAt,
          refreshFor: (workspace) => refreshFor(tx, workspace),
        },
        signal,
      );
    });
    await this.options.state.transact(async (tx) => {
      const current = await this.lockSource(tx, ref, "registering");
      await this.providers.configureRenewal(
        current,
        grant.expiresAt,
        (workspace) => refreshFor(tx, workspace),
        signal,
      );
    });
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
    if (!account || URL.parse(account.registration.tokenUrl)?.protocol !== "https:") {
      throw new ResourceStateConflictError("The Gateway cannot renew this OAuth registration.");
    }
    return account.registration;
  }

  // Check the selected Client before both Provider creation and renewal setup,
  // even when there is no Workspace Secret to reference.
  private async lockRenewalClient(
    credentialClients: PlatformUnitOfWork["credentialClients"],
    source: Readonly<OAuthCredentialSource>,
    registration: OAuthConnectionRegistration,
  ): Promise<OAuthClientSecretInstance | undefined> {
    if (source.consent.kind === "builtin_codex") {
      return undefined;
    }
    if (source.credentialClientId === undefined) {
      ownershipConflict();
    }
    const stored = await credentialClients.lock(source.credentialClientId);
    if (
      !stored ||
      stored.kind !== "oauth2" ||
      (stored.namespaceId !== undefined && stored.namespaceId !== source.namespaceId) ||
      stored.clientId !== registration.clientId ||
      stored.issuer !== registration.issuer ||
      stored.tokenEndpointAuthMethod !== registration.tokenEndpointAuthMethod ||
      !stored.allowedTokenUrls.includes(registration.tokenUrl)
    ) {
      ownershipConflict();
    }
    if (stored.tokenEndpointAuthMethod === "none") {
      if (
        stored.tokenServiceInstanceId !== undefined ||
        stored.registrationRef !== undefined ||
        stored.backendRef !== undefined
      ) {
        ownershipConflict();
      }
      return undefined;
    }
    if (
      stored.namespaceId !== source.namespaceId ||
      stored.tokenServiceInstanceId !== this.options.tokenServiceInstanceId
    ) {
      ownershipConflict();
    }
    return { ...stored, tokenServiceInstanceId: stored.tokenServiceInstanceId };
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
    const updated = await this.options.state.transact(async (tx) => {
      const saved = await this.lockSource(tx, ref, "ready");
      const version = await this.providers.updateStatic(saved, credential, signal);
      return { source: saved.source, version };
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
    return this.options.state.read(async (view) => {
      const { namespaces, credentialSources } = view;
      const namespace = await namespaces.findNamespace(ref.namespaceId);
      if (
        namespace?.status !== "ready" &&
        !(purpose === "withdrawal" && namespace?.status === "deleting")
      ) {
        throw new ResourceStateConflictError("The credential source Namespace is not ready.");
      }
      const found = await credentialSources.findCredentialSource(ref.namespaceId, ref.id);
      const saved = this.storedProvider(
        namespace,
        ref.id,
        found,
        purpose === "withdrawal" && found?.state === "deleting" ? "deleting" : "ready",
      );
      if (purpose === "delivery" && saved.source.type === "github-app-installation") {
        await this.github.assertScope(saved.source, view);
      }
      return saved;
    });
  }

  /** Look up the authoritative Provider for same-Backend attachment without reading its value. */
  async resolveNativeProvider(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
    purpose: "delivery" | "withdrawal" = "delivery",
  ): Promise<OpenShellNativeProvider> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    return this.providers.readProvider(await this.savedSource(ref, purpose), signal, purpose);
  }

  async resolveCredential(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
  ): Promise<ResolvedCredential> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    return this.providers.resolveCredential(await this.savedSource(ref), signal);
  }

  assertCurrentGitHubAppSourceScope(source: Readonly<GitHubAppInstallationCredentialSource>) {
    return this.options.state.read((view) => this.github.assertScope(source, view));
  }

  async forceRefresh(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
  ): Promise<SourceRefreshOperation> {
    const ref = this.ownedRef(source);
    return this.options.state.transact(async (tx) => {
      const saved = await this.lockSource(tx, ref, "ready");
      if (saved.source.type === "github-app-installation") {
        await this.github.assertScope(saved.source, tx);
      }
      const operationId = await this.providers.forceRefresh(saved, signal);
      return { ...source, operationId };
    });
  }

  async getRefreshStatus(
    operation: SourceRefreshOperation,
    signal: AbortSignal,
  ): Promise<CredentialRefreshStatus> {
    signal.throwIfAborted();
    const ref = this.ownedRef(operation);
    return this.options.state.transact<CredentialRefreshStatus>(async (tx) => {
      const saved = await this.lockSource(tx, ref, "ready");
      if (saved.source.type === "github-app-installation") {
        await this.github.assertScope(saved.source, tx);
      }
      return this.providers.getRefreshStatus(saved, signal);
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
      const stored = this.storedProvider(
        publicNamespaceShape(namespace),
        ref.id,
        found,
        "deleting",
      );
      const { source: saved } = stored;
      if (saved.type === "oauth2-refresh-token" && !saved.consent.revocationRequestedBy) {
        throw new ResourceStateConflictError("The OAuth Source is not retiring.");
      }
      if (
        saved.type !== "oauth2-refresh-token" &&
        (await credentialSources.findBlockingReference(ref.namespaceId, ref.id))
      ) {
        throw new ResourceStateConflictError("The credential source is still referenced.");
      }
      await this.providers.remove(stored, signal);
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
