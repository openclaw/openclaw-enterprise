import { randomUUID } from "node:crypto";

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
  type OAuthConnectionRegistration,
  type OAuthCredentialSource,
  type ResolvedCredential,
  type SourceLifecycleConfig,
  type SourceRefreshOperation,
  type SourceRegistrationInput,
  type SourceUpdate,
  type StoredCredentialSource,
  type TokenServiceDeviceAuthorizationContext,
  type TokenServiceDriver,
  type TokenServiceSourceInstance,
} from "@openclaw-enterprise/contracts";
import {
  CredentialDeliveryFailedError,
  PostgresCommitOutcomeUnknownError,
  ResourceStateConflictError,
  ScopeViolationError,
  TokenServiceSourceInputError,
  type PlatformStateStore,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

import type { OpenShellGateway } from "../../../backends/openshell.ts";
import { BUILTIN_CODEX_OAUTH_PRESET } from "../../../backends/token-service/codex-oauth-preset.ts";
import {
  enrollCodexDeviceAuthorization,
  startCodexDeviceAuthorization,
} from "../codex-device-authorization.ts";
import type { GitHubAppEnrollment } from "../github-app-source.ts";
import type { GitHubAppIssuerOptions } from "../github-app-issuer.ts";
import { sourceMaintenanceResult } from "../source-maintenance.ts";
import { buildOAuthSource, buildStaticSource } from "../source-metadata.ts";
import { OpenShellGitHub } from "./github-app.ts";
import {
  OpenShellProviderStore,
  ownershipConflict,
  type OpenShellNativeProvider,
  type ProviderEnrollment,
  type ProviderIdentity,
  type StoredProvider,
} from "./provider.ts";
import { oauthRefresh, supportsOpenShellRenewal } from "./refresh.ts";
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

async function lockReadyNamespace(tx: PlatformUnitOfWork, namespaceId: string) {
  const namespace = await tx.namespaces.lockNamespace(namespaceId);
  if (namespace?.status !== "ready") {
    throw new ResourceStateConflictError("The credential source Namespace is not ready.");
  }
  return namespace;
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
  private readonly clients: OpenShellClientSecrets;
  private readonly github: OpenShellGitHub;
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
    const ref: CredentialSourceReference = {
      kind: "credential_source",
      namespaceId: input.namespaceId,
      id: "cs_" + randomUUID(),
    };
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
      const saved = await tx.credentialSources.createCredentialSource({ ...record, backendRef });
      return this.storedProvider(namespace, source.id, saved, source.state).source;
    };
    return this.providers.create(namespace, input, saveIdentity, signal);
  }

  private storedProvider(
    namespace: Readonly<Namespace>,
    sourceId: string,
    source: Readonly<StoredCredentialSource> | undefined,
    state: CredentialSource["state"],
  ): StoredProvider {
    if (
      source?.ownerCapability !== "token_service" ||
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

  private async enrollGitHub(
    ref: CredentialSourceReference,
    input: Extract<SourceRegistrationInput, { type: "github-app-installation" }>,
    signal: AbortSignal,
  ) {
    let issued: string | undefined;
    try {
      return await this.options.state.transact(async (tx) => {
        const namespace = await this.lockEnrollment(tx, input);
        const enrollment = await this.github.issue(tx, ref, input, signal);
        issued = enrollment.credential;
        return this.registerSource(tx, namespace, enrollment, signal);
      });
    } catch (error) {
      // A committed Source may already be serving the token if the commit reply was lost.
      if (issued && !(error instanceof PostgresCommitOutcomeUnknownError)) {
        await this.github.discard(issued);
      }
      throw error;
    }
  }

  private async enrollOAuth(
    ref: CredentialSourceReference,
    input: Extract<SourceRegistrationInput, { type: "oauth2-refresh-token" }>,
    signal: AbortSignal,
  ) {
    const source = buildOAuthSource(input, ref, this.options.tokenServiceInstanceId, "registering");
    const registration = await this.registration(source);
    const { grant } = input;
    const refreshFor = async (
      tx: PlatformUnitOfWork,
      current: OAuthCredentialSource,
      workspace: string,
    ) => {
      const secretName = await this.clientSecretName(
        current,
        registration,
        tx.credentialClients,
        workspace,
        signal,
      );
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
          refreshFor: (workspace) => refreshFor(tx, source, workspace),
        },
        signal,
      );
    });
    await this.options.state.transact(async (tx) => {
      const current = await this.lockSource(tx, ref, "registering");
      await this.providers.configureRenewal(
        current,
        grant.expiresAt,
        (account, workspace) => refreshFor(tx, account, workspace),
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
    return this.options.state.read(async ({ namespaces, credentialSources, credentialClients }) => {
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
        await this.github.assertScope(saved.source, credentialClients);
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
    return this.options.state.read(({ credentialClients }) =>
      this.github.assertScope(source, credentialClients),
    );
  }

  async maintainGitSources(limit: number, afterId?: string) {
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
        this.refresh(
          { kind: "credential_source", namespaceId, id },
          AbortSignal.timeout(30_000),
          "due",
        ),
      ),
    );
    return sourceMaintenanceResult(sources, limit, outcomes);
  }

  async forceRefresh(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
  ): Promise<SourceRefreshOperation> {
    signal.throwIfAborted();
    const operationId = await this.refresh(this.ownedRef(source), signal, "forced");
    return { ...source, operationId };
  }

  private async refresh(
    ref: CredentialSourceReference,
    signal: AbortSignal,
    mode: "forced" | "due",
  ) {
    const result = await this.options.state.transact(
      async (tx) => {
        const namespace = await tx.namespaces.lockNamespace(ref.namespaceId);
        const found = await tx.credentialSources.lockCredentialSource(ref.namespaceId, ref.id);
        if (namespace?.status !== "ready" || found?.state !== "ready") {
          // A Source selected by the maintenance scan can retire before we take its lock.
          if (mode === "due") {
            return;
          }
          ownershipConflict();
        }
        const saved = this.storedProvider(namespace, ref.id, found, "ready");
        if (saved.source.type === "github-app-installation") {
          return { delivery: await this.github.renew(tx, ref, saved, signal, mode) };
        }
        if (mode === "due") {
          ownershipConflict();
        }
        return { operationId: await this.providers.forceRefresh(saved, signal) };
      },
      {
        // A withdrawal may commit while renewal waits for the Namespace lock. Both
        // recipient checks must see that withdrawal even on stricter database defaults.
        readCommitted: true,
      },
    );
    if (result?.delivery) {
      await this.github.confirmDelivery(ref, result.delivery, signal);
    }
    return result?.operationId ?? randomUUID();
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
        await this.github.assertScope(saved.source, tx.credentialClients);
        const { expiresAt } = await this.providers.installation(saved, signal);
        return {
          state: Date.parse(expiresAt) > Date.now() ? "ready" : "failed",
          expiresAt,
        };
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
      const stored = this.storedProvider(namespace, ref.id, found, "deleting");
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
      await this.providers.remove(stored, signal, this.github.revoke.bind(this.github));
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
