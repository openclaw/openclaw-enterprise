import { randomUUID, timingSafeEqual } from "node:crypto";

import {
  isGitHubFineGrainedToken,
  isName,
  isRepositoryTokenSource,
  SecretValue,
  usesSharedTokenLifecycle,
} from "@openclaw-enterprise/contracts";
import type {
  AccessBinding,
  CredentialRefreshStatus,
  CredentialProxyDriver,
  CredentialSource,
  CredentialSourceDeviceAuthorization,
  CredentialClient,
  CredentialClientSecretInstance,
  CredentialClientSecretRegistration,
  JwtBearerClientSecretInstance,
  OAuthClientSecretInstance,
  CredentialSourceReference,
  ErrorDetail,
  GitHubAppClient,
  GitHubAppInstallationCredentialSource,
  PrivateSecretRef,
  SecretDriver,
  JSONSchema,
  ResolvedCredential,
  SourceLifecycleConfig,
  SourceRefreshOperation,
  GitHubAppSourceRegistrationInput,
  SourceRegistrationInput,
  SourceUpdate,
  TokenServiceDriver,
  TokenServiceDeviceAuthorizationContext,
  TokenServiceDeviceAuthorizationResult,
  TokenServiceSourceInstance,
} from "@openclaw-enterprise/contracts";
import {
  ResourceStateConflictError,
  PostgresCommitOutcomeUnknownError,
  CredentialDeliveryFailedError,
  ScopeViolationError,
  TokenServiceSourceInputError,
} from "@openclaw-enterprise/occ";
import type { PlatformReadView, PlatformStateStore } from "@openclaw-enterprise/occ";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

import { withoutMutationDeadline } from "../../../admission/mutation-deadline.ts";
import type { RenewableAccessTokens } from "../../../backends/token-service/oauth-connection.ts";
import {
  issueJwtBearerToken,
  jwtBearerAuthority,
  validateJwtBearerClient,
} from "../../../connections/jwt-bearer-issuer.ts";
import { withComputeAbortSignal } from "../../compute/operation-context.ts";
import { parseGitHubNumericId } from "../../repo/github/access/repository-grant.ts";
import { providerClockSkewMs } from "../../repo/github/access/driver/lifetime.ts";
import {
  enrollCodexDeviceAuthorization,
  startCodexDeviceAuthorization,
} from "../codex-device-authorization.ts";
import { GitHubBotIdentityCache } from "../../repo/github/commit-identity.ts";
import {
  createGitHubAppSourceIssuer,
  GitHubTokenRefusedError,
  refusedMintRetryMs,
  type GitHubAppIssuerOptions,
  type GitHubAppSourceIssuer,
  type GitHubSigningClient,
  invalidGitHubGrantExpiry,
} from "../../../connections/github-app-issuer.ts";
import {
  type GitHubAppPolicy,
  approvedGitHubScope,
  lockGitHubEnrollment,
  requireCurrentGitHubScope,
  requireInstallationTokenUrl,
} from "../../../connections/github-app-enrollment.ts";
import {
  decodeGitHubAppSourceCredential,
  maximumGitHubAppRenewalLeadMs,
  minimumGitHubAppRenewalLeadMs,
  resolveGitHubAppSourceCredential,
} from "../github-app-source.ts";

import { buildGitHubAppSource, buildOAuthSource, buildStaticSource } from "../source-metadata.ts";

const maxSecretValueBytes: number = Reflect.get(SecretValue, "maxLength");
const allClientScopes = Object.freeze(["installation", "namespace"] as const);
const removedCredential = JSON.stringify({ removed: true });
// An expired, newly versioned projection retires the old token without copying its bytes.
const expiredGitHubProjection = "expired-github-app-credential";

function checkLifecycle(config: SourceLifecycleConfig): void {
  if (Object.keys(config.settings).length !== 0) {
    throw new TokenServiceSourceInputError("A static source has no lifecycle settings.");
  }
}

function validateRepositoryToken(
  source: { readonly config: Readonly<Record<string, string>> },
  secret: string,
): void {
  if (isRepositoryTokenSource(source) && !isGitHubFineGrainedToken(secret)) {
    throw new TokenServiceSourceInputError(
      "The GitHub repository token is invalid.",
      "repository_token_invalid",
    );
  }
}

function encodeCredential(value: string): {
  stored: string;
  version: string;
} {
  if (!isNonEmptyString(value) || value.includes("\0") || !value.isWellFormed()) {
    throw new TokenServiceSourceInputError(
      "A static source requires one nonempty UTF-8 credential value.",
    );
  }
  const version = randomUUID();
  const encoded = JSON.stringify({ credential: value, version });
  if (Buffer.byteLength(encoded, "utf8") > maxSecretValueBytes) {
    throw new TokenServiceSourceInputError(
      "The encoded credential exceeds the Secret storage limit.",
    );
  }
  return { stored: encoded, version };
}

function decodeCredential(value: string) {
  let record: Record<string, unknown> | undefined;
  try {
    record = asRecord(JSON.parse(value));
  } catch {
    // Parsing failures must not expose a secret through an exception message.
  }
  if (!isNonEmptyString(record?.credential) || !isNonEmptyString(record?.version)) {
    throw new ResourceStateConflictError("The stored TokenService credential is invalid.");
  }
  return { credential: record.credential, version: record.version };
}

function encodeGitHubAppCredential(
  {
    credential,
    expiresAt,
    providerExpiresAt,
  }: Awaited<ReturnType<GitHubAppSourceIssuer["mintInstallationToken"]>>,
  {
    projectedDelivery,
    deliveryPending = false,
  }: { projectedDelivery: boolean; deliveryPending?: boolean },
) {
  const version = randomUUID();
  // Fix the lead once per token so API restarts and redelivery keep the same deadline.
  // Allow time for a projected Secret to reach the workload without churning short tokens.
  const lifetimeMs = Date.parse(expiresAt) - Date.now();
  const renewalLeadMs = Math.min(
    maximumGitHubAppRenewalLeadMs,
    Math.max(minimumGitHubAppRenewalLeadMs, Math.floor(lifetimeMs / 2)),
  );
  const stored = JSON.stringify({
    credential,
    ...(projectedDelivery && { renewalLeadMs }),
    expiresAt,
    providerExpiresAt,
    version,
    ...(deliveryPending && { deliveryPending: true }),
  });
  if (Buffer.byteLength(stored, "utf8") > maxSecretValueBytes) {
    throw new TokenServiceSourceInputError(
      "The encoded credential exceeds the Secret storage limit.",
    );
  }
  return { stored, version };
}

function sourceMaintenanceResult(
  sources: ReadonlyArray<{ readonly id: string; readonly namespaceId: string }>,
  limit: number,
  outcomes: readonly PromiseSettledResult<unknown>[],
) {
  return {
    cursor: sources.length === limit ? sources.at(-1)?.id : undefined,
    // Each failed Source by ID, for the maintenance log.
    failures: sources.flatMap(({ id, namespaceId }, index) => {
      const outcome = outcomes[index];
      return outcome?.status === "rejected"
        ? [{ id, namespaceId, delivery: outcome.reason instanceof CredentialDeliveryFailedError }]
        : [];
    }),
    failed: outcomes.some(
      (outcome) =>
        outcome.status === "rejected" && !(outcome.reason instanceof CredentialDeliveryFailedError),
    ),
    deliveryFailed: outcomes.some(
      (outcome) =>
        outcome.status === "rejected" && outcome.reason instanceof CredentialDeliveryFailedError,
    ),
  };
}

type ProjectedCredential = { version: string; credential: string };
type SourceProjectionCheck =
  | {
      version: "current" | "changed";
      expiresAt?: string;
      gitDelivery?: { version: string; pending: boolean };
    }
  | { conflict: string };

type StaticUpdateGuard = (
  ref: CredentialSourceReference,
  signal: AbortSignal,
  revisions: PlatformReadView["revisions"],
) => Promise<void>;

export class OCCTokenServiceDriver implements TokenServiceDriver {
  static readonly implementation = "occ/token-service";
  static readonly configurationSchema: JSONSchema = Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  });

  static validateConfiguration(): readonly ErrorDetail[] {
    return [];
  }

  readonly capability = "token_service";
  readonly implementation = OCCTokenServiceDriver.implementation;
  readonly sourceRegistrationTypes = Object.freeze([
    "static",
    "oauth2-refresh-token",
    "github-app-installation",
    "gcp-workload-identity",
  ] as const);
  readonly clientScopes: TokenServiceDriver["clientScopes"] = Object.freeze({
    "oauth2-public": allClientScopes,
    oauth2: allClientScopes,
    "github-app": allClientScopes,
    "oauth2-signing": allClientScopes,
  });
  readonly id: string;
  private readonly installationId: string;
  private readonly store: SecretDriver;
  private readonly tokenServiceInstanceId: string;
  private readonly state: PlatformStateStore;
  private readonly tokens: RenewableAccessTokens | undefined;
  private readonly githubApp: GitHubAppPolicy | undefined;
  private readonly projectedDelivery: boolean;
  private readonly githubAppIssuer: GitHubAppSourceIssuer;
  private readonly gitIdentities: GitHubBotIdentityCache;
  private readonly renewingGitSources = new Map<string, Promise<boolean>>();
  // Earliest next due mint per Source after GitHub refused or throttled one, or its scope was refused.
  private readonly mintRetryAt = new Map<string, number>();
  private staticUpdateGuard?: StaticUpdateGuard;
  private readonly credentialProxy:
    | Pick<
        CredentialProxyDriver,
        "notifyCredentialUpdated" | "requiresRuntimeRetirementForStaticUpdate"
      >
    | undefined;

  constructor(
    id: string,
    installationId: string,
    store: SecretDriver,
    tokenServiceInstanceId: string,
    state: PlatformStateStore,
    credentialProxy?: Pick<
      CredentialProxyDriver,
      "notifyCredentialUpdated" | "requiresRuntimeRetirementForStaticUpdate"
    >,
    tokens?: RenewableAccessTokens,
    githubAppIssuerOptions?: GitHubAppIssuerOptions,
    githubApp?: GitHubAppPolicy,
    projectedDelivery = false,
  ) {
    if (!isNonEmptyString(tokenServiceInstanceId)) {
      throw new ResourceStateConflictError("The TokenService instance identity is unavailable.");
    }
    this.id = id;
    this.installationId = installationId;
    this.store = store;
    this.tokenServiceInstanceId = tokenServiceInstanceId;
    this.state = state;
    this.credentialProxy = credentialProxy;
    this.tokens = tokens;
    this.githubApp = githubApp;
    this.projectedDelivery = projectedDelivery;
    this.githubAppIssuer = createGitHubAppSourceIssuer(githubAppIssuerOptions);
    this.gitIdentities = new GitHubBotIdentityCache(this.githubAppIssuer);
  }

  private ownedRef(source: TokenServiceSourceInstance): CredentialSourceReference {
    if (source.tokenServiceInstanceId !== this.tokenServiceInstanceId) {
      throw new ResourceStateConflictError("This source belongs to another TokenService instance.");
    }
    const ref = source.sourceRef;
    if (
      ref.kind !== "credential_source" ||
      !isNonEmptyString(ref.namespaceId) ||
      !isNonEmptyString(ref.id)
    ) {
      throw new ScopeViolationError("The OCC TokenService requires a Namespace source.");
    }
    return ref;
  }

  private ownedSource(found: CredentialSource | undefined): CredentialSource | undefined {
    if (found !== undefined && found.tokenServiceInstanceId !== this.tokenServiceInstanceId) {
      throw new ResourceStateConflictError("This source belongs to another TokenService instance.");
    }
    return found;
  }

  private storageRef(ref: CredentialSourceReference): PrivateSecretRef {
    return {
      installationId: this.installationId,
      id: JSON.stringify([
        "token_service",
        this.tokenServiceInstanceId,
        ref.kind,
        ref.namespaceId,
        ref.id,
      ]),
    };
  }

  private tokenRef(ref: CredentialSourceReference) {
    return {
      namespaceId: ref.namespaceId,
      sourceId: ref.id,
      secret: this.storageRef(ref),
    };
  }

  private clientSecretRef(client: CredentialClientSecretInstance): PrivateSecretRef {
    const { id, kind, namespaceId, tokenServiceInstanceId } = client;
    const scope = namespaceId === undefined ? "installation" : "namespace";
    if (
      client.registrationRef !== undefined ||
      client.backendRef !== undefined ||
      tokenServiceInstanceId !== this.tokenServiceInstanceId ||
      !isNonEmptyString(id) ||
      (namespaceId !== undefined && !isNonEmptyString(namespaceId)) ||
      !this.clientScopes[kind]?.includes(scope)
    ) {
      throw new ScopeViolationError("The client secret is not owned by this TokenService.");
    }

    let purpose: string;
    let authority: string;
    if (
      kind === "oauth2" &&
      /^https:\/\/[^/?#@\s\\]+(?:\/[^?#\s\\]*)?$/.test(client.issuer) &&
      URL.canParse(client.issuer)
    ) {
      purpose = "oauth_client";
      authority = client.issuer;
    } else if (kind === "oauth2-signing") {
      purpose = "jwt_bearer_client";
      authority = jwtBearerAuthority(client);
    } else if (kind === "github-app" && parseGitHubNumericId(client.appId) !== undefined) {
      purpose = "github_app_client";
      authority = client.appId;
    } else {
      throw new ScopeViolationError("The client secret authority is invalid.");
    }
    // A Namespace registration always includes its actual Namespace.
    const owner = kind === "github-app" && namespaceId === undefined ? [] : [namespaceId ?? null];
    return {
      installationId: this.installationId,
      id: JSON.stringify([
        "token_service",
        tokenServiceInstanceId,
        purpose,
        ...owner,
        id,
        authority,
      ]),
    };
  }

  assertClientSecret(secret: string): void {
    if (
      !isNonEmptyString(secret) ||
      secret.includes("\0") ||
      !secret.isWellFormed() ||
      Buffer.byteLength(secret, "utf8") > maxSecretValueBytes
    ) {
      throw new ScopeViolationError("The client secret is invalid.");
    }
  }

  async registerClientSecret(
    client: CredentialClientSecretRegistration,
    secret: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const ref = this.clientSecretRef(client);
    this.assertClientSecret(secret);
    if (client.kind === "oauth2-signing") {
      if (!client.allowedTokenUrls.includes(client.template.oauthMetadata.tokenUrl)) {
        throw new ScopeViolationError("The signing Client must approve the Template token URL.");
      }
      validateJwtBearerClient(client, secret);
    }
    await withComputeAbortSignal(signal, () => this.store.create(ref, secret));
  }

  async updateClientSecret(
    client: CredentialClientSecretInstance,
    secret: string,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const ref = this.clientSecretRef(client);
    this.assertClientSecret(secret);
    if (client.kind === "oauth2-signing") {
      // This operation replaces the PEM only. A different key ID needs a new registration.
      // Check the saved approval before signing with the replacement key. An update
      // to an unknown registration must not send an assertion to its supplied URL.
      await withComputeAbortSignal(signal, () =>
        this.store.withValue(ref, () => issueJwtBearerToken(client, secret, signal)),
      );
      signal.throwIfAborted();
    }
    await withComputeAbortSignal(signal, () => this.store.update(ref, secret));
  }

  /** Only the expiring grant leaves the private store read. */
  async issueJwtBearerToken(client: JwtBearerClientSecretInstance, signal: AbortSignal) {
    signal.throwIfAborted();
    if (client.kind !== "oauth2-signing") {
      throw new ScopeViolationError("This Client cannot sign a JWT Bearer grant.");
    }
    return withComputeAbortSignal(signal, () =>
      this.store.withValue(this.clientSecretRef(client), (key) =>
        issueJwtBearerToken(client, key, signal),
      ),
    );
  }

  /** Only OCC's GitHub integration receives the assertion. The key stays inside the store read. */
  async signClientAssertion(client: GitHubSigningClient, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (client.kind !== "github-app") {
      throw new ScopeViolationError("This Client cannot sign an App JWT.");
    }
    return this.signAppAssertion(client.appId, this.clientSecretRef(client), signal);
  }

  private signAppAssertion(appId: string, ref: PrivateSecretRef, signal: AbortSignal) {
    return withComputeAbortSignal(signal, () =>
      this.store.withValue(ref, async (key) => {
        signal.throwIfAborted();
        return this.githubAppIssuer.sign(appId, key);
      }),
    );
  }

  async resolveClientSecret(
    client: OAuthClientSecretInstance,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    if (client.kind !== "oauth2") {
      throw new ScopeViolationError("Only an OAuth client secret can be resolved.");
    }
    return withComputeAbortSignal(signal, () =>
      this.store.withValue(this.clientSecretRef(client), async (value) => value),
    );
  }

  async removeClientSecret(
    client: CredentialClientSecretInstance,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    await withComputeAbortSignal(signal, () => this.store.delete(this.clientSecretRef(client)));
  }

  private assertDeviceEnrollment(context: TokenServiceDeviceAuthorizationContext): void {
    if (
      context.harnessId !== "codex" ||
      !isNonEmptyString(context.namespaceId) ||
      !isNonEmptyString(context.ownerPrincipalId) ||
      !this.tokens
    ) {
      throw new ScopeViolationError("Device login is unavailable for this enrollment.");
    }
  }

  async startDeviceAuthorization(
    context: TokenServiceDeviceAuthorizationContext,
    signal: AbortSignal,
  ): Promise<CredentialSourceDeviceAuthorization> {
    this.assertDeviceEnrollment(context);
    return startCodexDeviceAuthorization(signal);
  }

  async pollDeviceAuthorization(
    context: TokenServiceDeviceAuthorizationContext,
    privateState: string,
    beforeCreate: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<TokenServiceDeviceAuthorizationResult> {
    this.assertDeviceEnrollment(context);
    return enrollCodexDeviceAuthorization(
      privateState,
      context,
      beforeCreate,
      this.createSource.bind(this),
      signal,
    );
  }

  private assertGitHubAppClient(
    client: (Readonly<CredentialClient> & { readonly tokenServiceInstanceId?: string }) | undefined,
    namespaceId: string,
    appId: string,
  ): asserts client is Readonly<GitHubAppClient> & { readonly tokenServiceInstanceId: string } {
    if (
      client?.kind !== "github-app" ||
      (client.namespaceId !== undefined && client.namespaceId !== namespaceId) ||
      client.appId !== appId ||
      client.tokenServiceInstanceId !== this.tokenServiceInstanceId
    ) {
      throw new ResourceStateConflictError("The GitHub App client is unavailable for this Source.");
    }
  }

  private approvedKey(
    client: (Readonly<CredentialClient> & { readonly tokenServiceInstanceId?: string }) | undefined,
    namespaceId: string,
    scope: { readonly appId: string; readonly installationId: string },
  ) {
    this.assertGitHubAppClient(client, namespaceId, scope.appId);
    requireInstallationTokenUrl(
      client,
      this.githubAppIssuer.installationTokenUrl(scope.installationId),
      typeof this.githubApp === "function",
    );
    return this.clientSecretRef(client);
  }

  private currentGitHubAppKey(source: Readonly<GitHubAppInstallationCredentialSource>) {
    return this.state.read(async (view) => {
      await requireCurrentGitHubScope(view, this.githubApp, source, this.tokenServiceInstanceId);
      const client = await view.credentialClients.find(source.credentialClientId);
      return {
        ref: this.approvedKey(client, source.namespaceId, source.scope),
        origin: client?.githubOrigin,
      };
    });
  }

  /** Validate effective Source authority without reading credential material. */
  async assertCurrentGitHubAppSourceScope(source: Readonly<GitHubAppInstallationCredentialSource>) {
    await this.currentGitHubAppKey(source);
  }

  async resolveGitCommitIdentity(
    source: Readonly<GitHubAppInstallationCredentialSource>,
    signal: AbortSignal,
  ) {
    const { ref, origin } = await this.currentGitHubAppKey(source);
    signal.throwIfAborted();
    if (origin !== undefined && origin !== this.githubAppIssuer.origin) {
      throw new ResourceStateConflictError("The GitHub App origin changed.");
    }
    const { appId } = source.scope;
    return this.gitIdentities.resolve(appId, signal, async (useJwt) => {
      return useJwt(await this.signAppAssertion(appId, ref, signal));
    });
  }

  private async createGitHubAppSource(
    input: GitHubAppSourceRegistrationInput,
    ref: CredentialSourceReference,
    signal: AbortSignal,
  ): Promise<GitHubAppInstallationCredentialSource> {
    const { scope, signingKeyRef } = await this.state.read(async (view) => {
      const namespace = await view.namespaces.findNamespace(ref.namespaceId);
      if (namespace?.status !== "ready") {
        throw new ResourceStateConflictError("The credential source Namespace is not ready.");
      }
      const scope = await approvedGitHubScope(view, this.githubApp, input);
      const client = await view.credentialClients.find(input.credentialClientId);
      return { scope, signingKeyRef: this.approvedKey(client, ref.namespaceId, scope) };
    });
    const installationToken = await withComputeAbortSignal(signal, () =>
      this.store.withValue(signingKeyRef, (privateKey) =>
        this.githubAppIssuer.mintInstallationToken(scope, privateKey, signal),
      ),
    );
    if (installationToken.disposition !== "mint") {
      throw new Error("GitHub did not issue a usable installation token.");
    }
    const source = buildGitHubAppSource(
      input,
      ref,
      this.tokenServiceInstanceId,
      {
        ...scope,
        repositories: installationToken.repositories,
      },
      "ready",
    );
    try {
      const { stored } = encodeGitHubAppCredential(installationToken, {
        projectedDelivery: this.projectedDelivery,
      });
      return await this.state.transact(async (state) => {
        const namespace = await state.namespaces.lockNamespace(ref.namespaceId);
        if (namespace?.status !== "ready") {
          throw new ResourceStateConflictError("The credential source Namespace is not ready.");
        }
        // Keep the Client active until the Source reference commits.
        this.approvedKey(
          await lockGitHubEnrollment(state, input, this.githubApp),
          source.namespaceId,
          source.scope,
        );
        await requireCurrentGitHubScope(state, this.githubApp, source, this.tokenServiceInstanceId);
        await state.credentialSources.createCredentialSource(source, input.deployment);
        await withComputeAbortSignal(signal, () => this.store.create(this.storageRef(ref), stored));
        signal.throwIfAborted();
        return source;
      });
    } catch (error) {
      if (!(error instanceof PostgresCommitOutcomeUnknownError)) {
        await this.githubAppIssuer
          .revoke(installationToken.credential, AbortSignal.timeout(3_000))
          .catch(() => false);
      }
      throw error;
    }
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
      id: `cs_${randomUUID()}`,
    };
    if (input.type === "static") {
      checkLifecycle(input.lifecycleConfig);
      validateRepositoryToken(input, input.secret);
      const stored = encodeCredential(input.secret);
      return this.state.transact(async ({ namespaces, credentialSources }) => {
        const namespace = await namespaces.lockNamespace(input.namespaceId);
        if (namespace?.status !== "ready") {
          throw new ResourceStateConflictError("The credential source Namespace is not ready.");
        }
        const source = {
          ...buildStaticSource(input, ref, this.tokenServiceInstanceId),
          createdAt: new Date().toISOString(),
        };
        await credentialSources.createCredentialSource(source);
        await withComputeAbortSignal(signal, () =>
          this.store.create(this.storageRef(ref), stored.stored),
        );
        signal.throwIfAborted();
        return source;
      });
    }
    if (input.type === "github-app-installation") {
      return this.createGitHubAppSource(input, ref, signal);
    }
    const tokens = this.tokens;
    if (!tokens) {
      throw new ResourceStateConflictError(
        "Access token custody is unavailable for this TokenService.",
      );
    }
    if (input.type === "gcp-workload-identity") {
      const source = {
        ...input,
        id: ref.id,
        tokenServiceInstanceId: this.tokenServiceInstanceId,
        state: "ready" as const,
        createdAt: new Date().toISOString(),
      };
      return withComputeAbortSignal(signal, () =>
        tokens.registerWorkloadIdentity(this.tokenRef(ref), source, signal),
      );
    }
    const source = buildOAuthSource(input, ref, this.tokenServiceInstanceId, "ready");
    return withComputeAbortSignal(signal, () =>
      tokens.registerSource(this.tokenRef(ref), source, input.grant, signal),
    );
  }

  /** Check delivery constraints under the same locks as Agent admission. */
  bindStaticUpdateGuard(check: StaticUpdateGuard) {
    this.staticUpdateGuard = check;
  }

  async updateSource(
    source: TokenServiceSourceInstance,
    update: SourceUpdate,
    signal: AbortSignal,
  ): Promise<CredentialSource> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    if (update.lifecycleConfig) {
      checkLifecycle(update.lifecycleConfig);
    }
    let version: string | undefined;
    const updated = await this.state.transact(
      async ({ namespaces, credentialSources, revisions }) => {
        const namespace = await namespaces.lockNamespace(ref.namespaceId);
        if (namespace?.status !== "ready") {
          throw new ResourceStateConflictError("The credential source Namespace is not ready.");
        }
        const found = this.ownedSource(
          await credentialSources.lockCredentialSource(ref.namespaceId, ref.id),
        );
        if (found?.state !== "ready" || found.type !== "static") {
          throw new ResourceStateConflictError("Only a ready static Source can be updated.");
        }
        if (update.secret !== undefined) {
          validateRepositoryToken(found, update.secret);
          if (
            isRepositoryTokenSource(found) &&
            (await credentialSources.findRepositoryTokenCopy(ref.namespaceId, ref.id, true))
          ) {
            throw new ResourceStateConflictError(
              "A repository token write is awaiting reconciliation.",
            );
          }
          // Admission locks this Namespace and Source before requesting execution.
          await this.staticUpdateGuard?.(ref, signal, revisions);
          const stored = encodeCredential(update.secret);
          await withComputeAbortSignal(signal, () =>
            this.store.update(this.storageRef(ref), stored.stored),
          );
          version = stored.version;
        } else if (update.lifecycleConfig) {
          await withComputeAbortSignal(signal, () =>
            this.store.withValue(this.storageRef(ref), async () => undefined),
          );
        }
        signal.throwIfAborted();
        return found;
      },
      { readCommitted: true },
    );
    if (
      version &&
      !isRepositoryTokenSource(updated) &&
      !this.credentialProxy?.requiresRuntimeRetirementForStaticUpdate
    ) {
      await this.notifyCredentialUpdated(source, version, signal);
    }
    return updated;
  }

  async notifyCredentialUpdated(
    source: TokenServiceSourceInstance,
    version: string,
    signal: AbortSignal,
  ): Promise<void> {
    const proxy = this.credentialProxy;
    if (!proxy) {
      return;
    }
    if (!proxy.notifyCredentialUpdated) {
      throw new CredentialDeliveryFailedError();
    }
    try {
      await proxy.notifyCredentialUpdated(
        { sourceRef: this.ownedRef(source), version },
        () => this.readCredential(source, signal, "delivery"),
        signal,
      );
    } catch {
      throw new CredentialDeliveryFailedError();
    }
  }

  /** Confirm a projected Source version without returning credential material to its observer. */
  async currentSourceVersion(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
    repository?: PlatformReadView["credentialSources"],
  ): Promise<string> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const findSource = (sources: PlatformReadView["credentialSources"]) =>
      sources.findCredentialSource(ref.namespaceId, ref.id);
    const found = this.ownedSource(
      repository
        ? await findSource(repository)
        : await this.state.read(({ credentialSources }) => findSource(credentialSources)),
    );
    if (found?.state !== "ready") {
      throw new ResourceStateConflictError("The credential source is unavailable.");
    }
    if (usesSharedTokenLifecycle(found.type)) {
      if (!this.tokens) {
        throw new ResourceStateConflictError("Access token custody is unavailable.");
      }
      return withComputeAbortSignal(signal, () =>
        this.tokens!.currentVersion(this.tokenRef(ref), signal),
      );
    }
    if (found.type === "github-app-installation") {
      await this.assertCurrentGitHubAppSourceScope(found);
      return withComputeAbortSignal(signal, () =>
        this.store.withValue(
          this.storageRef(ref),
          async (value) => decodeGitHubAppSourceCredential(value).version,
        ),
      );
    }
    return withComputeAbortSignal(signal, () =>
      this.store.withValue(this.storageRef(ref), async (value) => decodeCredential(value).version),
    );
  }

  /** Confirm a projected Source without returning credential bytes. */
  async verifySourceProjection(
    source: TokenServiceSourceInstance,
    projected: ProjectedCredential,
    signal: AbortSignal,
  ): Promise<SourceProjectionCheck> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const found = this.ownedSource(
      await this.state.read(({ credentialSources }) =>
        credentialSources.findCredentialSource(ref.namespaceId, ref.id),
      ),
    );
    if (found?.state !== "ready") {
      return { conflict: "The credential source is unavailable." };
    }
    if (found.type === "static") {
      return this.verifyStaticProjection(source, projected, signal);
    }
    if (usesSharedTokenLifecycle(found.type)) {
      if (!this.tokens) {
        return { conflict: "Access token custody is unavailable." };
      }
      return withComputeAbortSignal(signal, () =>
        this.tokens!.verifyProjection(
          this.tokenRef(ref),
          projected,
          (actualValue, candidateValue) => {
            const actual = Buffer.from(actualValue);
            const candidate = Buffer.from(candidateValue);
            return actual.length === candidate.length && timingSafeEqual(actual, candidate);
          },
          signal,
        ),
      );
    }
    if (found.type === "github-app-installation") {
      try {
        await this.assertCurrentGitHubAppSourceScope(found);
      } catch {
        return { conflict: "The GitHub App credential source scope is unavailable." };
      }
      return withComputeAbortSignal(signal, () =>
        this.store.withValue(this.storageRef(ref), async (value) => {
          const { credential, version, expiresAt, deliveryPending } =
            decodeGitHubAppSourceCredential(value);
          const actual = Buffer.from(credential);
          const candidate = Buffer.from(projected.credential);
          const same = actual.length === candidate.length && timingSafeEqual(actual, candidate);
          if (projected.version !== version) {
            // Shortening or closing a token keeps its bytes under a new version. Only
            // then is the stored expiry this token's deadline.
            return {
              version: "changed" as const,
              gitDelivery: { version, pending: deliveryPending === true },
              ...(same && { expiresAt }),
            };
          }
          if (
            this.projectedDelivery &&
            Date.parse(expiresAt) <= Date.now() &&
            projected.credential === expiredGitHubProjection
          ) {
            return { version: "current" as const, expiresAt };
          }
          if (!same) {
            return { conflict: "The projected GitHub credential does not match its Source." };
          }
          return { version: "current" as const, expiresAt };
        }),
      );
    }
    return { conflict: "The credential source type is unsupported for projection verification." };
  }

  /** Confirm an immutable projection without returning credential material to its observer. */
  async verifyStaticProjection(
    source: TokenServiceSourceInstance,
    projected: ProjectedCredential,
    signal: AbortSignal,
  ): Promise<{ version: "current" | "changed" } | { conflict: string }> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const found = this.ownedSource(
      await this.state.read(({ credentialSources }) =>
        credentialSources.findCredentialSource(ref.namespaceId, ref.id),
      ),
    );
    if (found?.state !== "ready" || found.type !== "static") {
      return { conflict: "The static credential source is unavailable." };
    }
    return withComputeAbortSignal(signal, () =>
      this.store.withValue(this.storageRef(ref), async (value) => {
        const { credential, version } = decodeCredential(value);
        if (projected.version !== version) {
          return { version: "changed" as const };
        }
        const actual = Buffer.from(credential);
        const candidate = Buffer.from(projected.credential);
        if (actual.length !== candidate.length || !timingSafeEqual(actual, candidate)) {
          return { conflict: "The projected static credential does not match its Source." };
        }
        return { version: "current" as const };
      }),
    );
  }

  async resolveCredential(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
  ): Promise<ResolvedCredential> {
    return this.readCredential(source, signal, "use");
  }

  private async readCredential(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
    purpose: "use" | "delivery",
  ): Promise<ResolvedCredential> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const found = this.ownedSource(
      await this.state.read(({ credentialSources }) =>
        credentialSources.findCredentialSource(ref.namespaceId, ref.id),
      ),
    );
    if (found?.state !== "ready") {
      throw new ResourceStateConflictError("The credential source is unavailable.");
    }
    if (found.type === "static" && isRepositoryTokenSource(found)) {
      throw new ResourceStateConflictError("A repository token requires repository delivery.");
    }
    if (usesSharedTokenLifecycle(found.type)) {
      const token = await withComputeAbortSignal(signal, async () =>
        this.tokens?.resolve(
          this.tokenRef(ref),
          {
            signal,
            deadlineAt: new Date(Date.now() + 30_000).toISOString(),
            minimumValidityMs: 0,
          },
          purpose,
        ),
      );
      if (!token) {
        throw new ResourceStateConflictError("The access token is unavailable.");
      }
      return {
        credential: token.accessToken,
        version: token.version,
        expiresAt: token.expiresAt,
      };
    }
    const resolved =
      found.type === "github-app-installation"
        ? await this.resolveGitHubAppCredential(
            found,
            ref,
            signal,
            purpose === "delivery" && this.projectedDelivery,
          )
        : await withComputeAbortSignal(signal, () =>
            this.store.withValue(this.storageRef(ref), async (value) => decodeCredential(value)),
          );
    signal.throwIfAborted();
    return resolved;
  }

  async resolveRepositoryToken(
    source: TokenServiceSourceInstance,
    authorityCheckedAt: number,
    signal: AbortSignal,
  ): Promise<ResolvedCredential> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const found = this.ownedSource(
      await this.state.read(({ credentialSources }) =>
        credentialSources.findCredentialSource(ref.namespaceId, ref.id),
      ),
    );
    const expiresAt = authorityCheckedAt + 15 * 60_000;
    if (found?.state !== "ready" || found.type !== "static" || !isRepositoryTokenSource(found)) {
      throw new ResourceStateConflictError("The repository token Source is unavailable.");
    }
    const resolved = await withComputeAbortSignal(signal, () =>
      this.store.withValue(this.storageRef(ref), async (value) => decodeCredential(value)),
    );
    signal.throwIfAborted();
    if (!isGitHubFineGrainedToken(resolved.credential) || expiresAt <= Date.now()) {
      throw new ResourceStateConflictError("The repository token Source cannot be delivered.");
    }
    return { ...resolved, expiresAt: new Date(expiresAt).toISOString() };
  }

  async forceRefresh(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
  ): Promise<SourceRefreshOperation> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const found = this.ownedSource(
      await this.state.read(({ credentialSources }) =>
        credentialSources.findCredentialSource(ref.namespaceId, ref.id),
      ),
    );
    if (found?.state !== "ready") {
      throw new ResourceStateConflictError("The credential source is unavailable.");
    }
    if (usesSharedTokenLifecycle(found.type)) {
      if (!this.tokens) {
        throw new ResourceStateConflictError("Access token custody is unavailable.");
      }
      await withComputeAbortSignal(signal, () => this.tokens!.refresh(this.tokenRef(ref), signal));
      return { ...source, operationId: randomUUID() };
    }
    if (found.type === "github-app-installation") {
      await this.renewGitHubAppSource(source, signal, "forced");
      return { ...source, operationId: randomUUID() };
    }
    throw new ResourceStateConflictError(
      "A static credential cannot be refreshed; update the source.",
    );
  }

  async maintainAccessTokenSources(limit: number, afterId?: string) {
    const tokens = this.tokens;
    if (!tokens) {
      return { cursor: undefined, failed: false, deliveryFailed: false, failures: [] };
    }
    const sources = await this.state.read(({ oauthCredentials }) =>
      oauthCredentials.listDueAccessTokenSources(this.tokenServiceInstanceId, limit, afterId),
    );
    const outcomes = await Promise.allSettled(
      sources.map(({ id, namespaceId }) => {
        const signal = AbortSignal.timeout(30_000);
        return withComputeAbortSignal(signal, () =>
          tokens.refresh(
            this.tokenRef({ kind: "credential_source", namespaceId, id }),
            signal,
            "due",
          ),
        );
      }),
    );
    return sourceMaintenanceResult(sources, limit, outcomes);
  }

  /** Process one page independently of Agent deployments. */
  async maintainGitSources(limit: number, afterId?: string) {
    if (!this.githubApp) {
      return { cursor: undefined, failed: false, deliveryFailed: false, failures: [] };
    }
    const sources = await this.state.read(({ credentialSources }) =>
      credentialSources.scanReadyTokenServiceSourceIds(
        "github-app-installation",
        this.tokenServiceInstanceId,
        limit,
        afterId,
      ),
    );
    const outcomes = await Promise.allSettled(
      sources.map(({ id, namespaceId }) =>
        this.renewGitHubAppSource(
          {
            sourceRef: { kind: "credential_source", namespaceId, id },
            tokenServiceInstanceId: this.tokenServiceInstanceId,
          },
          AbortSignal.timeout(30_000),
          "due",
        ),
      ),
    );
    return sourceMaintenanceResult(sources, limit, outcomes);
  }

  private async renewGitHubAppSource(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
    mode: "due" | "forced",
  ): Promise<void> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const current = this.renewingGitSources.get(ref.id);
    if (current) {
      const minted = await current.catch((error: unknown) => {
        // Joining the attempt does not attribute its committed mutation to this caller.
        throw error instanceof CredentialDeliveryFailedError
          ? new CredentialDeliveryFailedError(false)
          : error;
      });
      // A forced request can share a mint, but a maintenance check or redelivery does not mint.
      if (!minted && mode === "forced") {
        await this.renewGitHubAppSource(source, signal, mode);
      }
      return;
    }
    // Manual rotation and API maintenance share one owner through Provider acknowledgement.
    const renewal = this.runGitHubAppRenewal(source, signal, mode).finally(() =>
      this.renewingGitSources.delete(ref.id),
    );
    this.renewingGitSources.set(ref.id, renewal);
    await renewal;
  }

  private async runGitHubAppRenewal(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
    mode: "due" | "forced",
  ): Promise<boolean> {
    const ref = source.sourceRef;
    const stored = this.storageRef(ref);
    const waiting = mode === "due" && (this.mintRetryAt.get(ref.id) ?? 0) > Date.now();
    const committed = await this.state.transact(async (view) => {
      const { namespaces, credentialClients, credentialSources } = view;
      const namespace = await namespaces.findNamespace(ref.namespaceId);
      if (typeof this.githubApp === "function") {
        // Policy changes can affect several Clients. Serialize renewal with withdrawal
        // in the same lock order, before taking the Source lock.
        await credentialClients.lockGitHubPolicy();
      }
      const current = this.ownedSource(
        await credentialSources.lockCredentialSource(ref.namespaceId, ref.id),
      );
      if (
        namespace?.status !== "ready" ||
        current?.type !== "github-app-installation" ||
        current.state !== "ready"
      ) {
        if (mode === "forced") {
          throw new ResourceStateConflictError("The GitHub App Source is unavailable.");
        }
        return undefined;
      }
      try {
        await requireCurrentGitHubScope(view, this.githubApp, current, this.tokenServiceInstanceId);
      } catch (error) {
        // A refused scope cannot deliver either: report it once per wait, not on every scan.
        if (waiting && error instanceof ResourceStateConflictError) {
          return undefined;
        }
        this.waitAfterRefusal(ref.id, error);
      }
      const projectedDelivery = this.projectedDelivery;
      const previous = await withComputeAbortSignal(signal, () =>
        this.store.withValue(stored, async (value) => decodeGitHubAppSourceCredential(value)),
      );
      const receipt = mode === "due" ? previous : undefined;
      const pending = receipt?.deliveryPending
        ? { version: receipt.version, minted: false, rejected: false }
        : undefined;
      if (receipt) {
        // A receipt may outlive the delivery implementation that wrote it.
        // Retry an already committed delivery until the ordinary mint window.
        const lead = projectedDelivery
          ? (receipt.renewalLeadMs ?? minimumGitHubAppRenewalLeadMs)
          : minimumGitHubAppRenewalLeadMs;
        const remaining = Date.parse(receipt.expiresAt) - Date.now();
        if (remaining > lead) {
          return pending;
        }
        if (projectedDelivery && pending) {
          // Alternate independent scans, starting with delivery. Persist the next
          // turn before I/O so a timeout on either side cannot starve the other.
          const next = JSON.stringify({
            ...receipt,
            mintBeforeRedelivery: receipt.mintBeforeRedelivery ? undefined : true,
          });
          await withComputeAbortSignal(signal, () => this.store.update(stored, next));
          if (!receipt.mintBeforeRedelivery) {
            return pending;
          }
        }
      }
      if (waiting) {
        // Keep delivering a saved version; the next mint waits for GitHub.
        return pending;
      }
      const client = await credentialClients.find(current.credentialClientId);
      const signingKeyRef = this.approvedKey(client, current.namespaceId, current.scope);
      // Never replace the only record of a rejected grant before retirement.
      // Pending delivery above can still tell the Pod that the grant is unusable.
      if (previous.expiresAt === invalidGitHubGrantExpiry) {
        await this.retireStoredGitHubGrant(stored, previous, signal);
      }
      const installationToken = await withComputeAbortSignal(signal, () =>
        this.store.withValue(signingKeyRef, (privateKey) =>
          this.githubAppIssuer.mintInstallationToken(
            current.scope,
            privateKey,
            signal,
            projectedDelivery || previous.expiresAt === invalidGitHubGrantExpiry
              ? previous
              : undefined,
            mode,
          ),
        ),
      ).catch((error: unknown) => this.waitAfterRefusal(ref.id, error));
      this.mintRetryAt.delete(ref.id);
      if (installationToken.disposition === "defer") {
        if (receipt && receipt.renewalLeadMs !== minimumGitHubAppRenewalLeadMs) {
          const deferred = JSON.stringify({
            ...receipt,
            mintBeforeRedelivery: undefined,
            renewalLeadMs: minimumGitHubAppRenewalLeadMs,
          });
          await withComputeAbortSignal(signal, () => this.store.update(stored, deferred));
        }
        return pending;
      }
      const replacement = encodeGitHubAppCredential(installationToken, {
        projectedDelivery,
        deliveryPending: this.credentialProxy !== undefined,
      });
      const rejected = installationToken.disposition === "invalidate";
      const expired = rejected || installationToken.disposition === "expire";
      // The Source is still locked. A verified reduction or rejection must survive the
      // maintenance caller's cancellation, but a new grant must honor that cancellation.
      const writeSignal = installationToken.reducesLifetime ? AbortSignal.timeout(3_000) : signal;
      await withComputeAbortSignal(writeSignal, () =>
        this.store.update(stored, replacement.stored),
      );
      if (expired) {
        // Box may already have cached this token with its old deadline.
        const revoked = await this.githubAppIssuer
          .revoke(installationToken.credential, AbortSignal.timeout(3_000))
          .catch(() => false);
        if (revoked) {
          // Preserve the provider's confirmation on this exact version under the Source lock.
          await this.confirmGitHubRevocation(
            stored,
            decodeGitHubAppSourceCredential(replacement.stored),
          );
        }
      }
      return {
        version: replacement.version,
        minted: installationToken.disposition === "mint",
        rejected,
      };
    });
    if (committed && this.credentialProxy !== undefined) {
      const { version } = committed;
      // Keep the pending version in custody so another API pass can retry a failed push.
      await this.notifyCredentialUpdated(source, version, signal);
      await this.state.transact(async ({ namespaces, credentialSources }) => {
        const namespace = await namespaces.findNamespace(ref.namespaceId);
        const current = this.ownedSource(
          await credentialSources.lockCredentialSource(ref.namespaceId, ref.id),
        );
        if (namespace?.status !== "ready" || current?.state !== "ready") {
          return;
        }
        await withComputeAbortSignal(signal, async () => {
          const {
            deliveryPending,
            mintBeforeRedelivery: _mintBeforeRedelivery,
            ...receipt
          } = await this.store.withValue(stored, async (value) =>
            decodeGitHubAppSourceCredential(value),
          );
          if (deliveryPending && receipt.version === version) {
            await this.store.update(stored, JSON.stringify(receipt));
          }
        });
      });
    }
    if (committed?.rejected || (mode === "forced" && !committed?.minted)) {
      throw new Error("GitHub did not issue a usable installation token.");
    }
    return committed?.minted ?? false;
  }

  async getRefreshStatus(
    operation: SourceRefreshOperation,
    signal: AbortSignal,
  ): Promise<CredentialRefreshStatus> {
    signal.throwIfAborted();
    const ref = this.ownedRef(operation);
    const found = this.ownedSource(
      await this.state.read(({ credentialSources }) =>
        credentialSources.findCredentialSource(ref.namespaceId, ref.id),
      ),
    );
    if (found?.state !== "ready") {
      throw new ResourceStateConflictError("The credential source is unavailable.");
    }
    if (usesSharedTokenLifecycle(found.type)) {
      const status = await withComputeAbortSignal(signal, async () =>
        this.tokens?.status(this.tokenRef(ref), signal),
      );
      if (!status) {
        throw new ResourceStateConflictError("Access token custody is unavailable.");
      }
      const { schedule: _schedule, ...refresh } = status;
      return refresh;
    }
    if (found.type === "github-app-installation") {
      const { expiresAt } = await this.resolveGitHubAppCredential(found, ref, signal);
      signal.throwIfAborted();
      return { state: "ready", expiresAt };
    }
    throw new ResourceStateConflictError("A static credential has no refresh operation.");
  }

  private async resolveGitHubAppCredential(
    source: GitHubAppInstallationCredentialSource,
    ref: CredentialSourceReference,
    signal: AbortSignal,
    projectExpiry = false,
  ) {
    await this.assertCurrentGitHubAppSourceScope(source);
    return withComputeAbortSignal(signal, () =>
      this.store.withValue(this.storageRef(ref), async (value) => {
        const now = Date.now();
        if (projectExpiry) {
          const { version, expiresAt } = decodeGitHubAppSourceCredential(value);
          if (Date.parse(expiresAt) <= now) {
            return { version, expiresAt, credential: expiredGitHubProjection };
          }
        }
        return resolveGitHubAppSourceCredential(value, now);
      }),
    );
  }

  private async retireGitHubAppCredential(
    stored: PrivateSecretRef,
    signal: AbortSignal,
  ): Promise<void> {
    const current = await withComputeAbortSignal(signal, () =>
      this.store.withValue(stored, async (value) =>
        value === removedCredential ? undefined : decodeGitHubAppSourceCredential(value),
      ),
    );
    if (current) {
      await this.retireStoredGitHubGrant(stored, current, signal);
    }
  }

  /** A refusal cannot clear on its own, unlike a network or 5xx failure: wait before the next mint. */
  private waitAfterRefusal(id: string, error: unknown): never {
    if (error instanceof GitHubTokenRefusedError || error instanceof ResourceStateConflictError) {
      const wait =
        error instanceof GitHubTokenRefusedError ? error.retryAfterMs : refusedMintRetryMs;
      this.mintRetryAt.set(id, Date.now() + wait);
    }
    throw error;
  }

  private async retireStoredGitHubGrant(
    stored: PrivateSecretRef,
    current: ReturnType<typeof decodeGitHubAppSourceCredential>,
    signal: AbortSignal,
  ): Promise<void> {
    if (
      current.providerRevoked ||
      Date.parse(current.providerExpiresAt) + providerClockSkewMs <= Date.now()
    ) {
      return;
    }
    if (!(await this.githubAppIssuer.revoke(current.credential, signal))) {
      throw new ResourceStateConflictError(
        "GitHub App Source credential retirement is unconfirmed.",
      );
    }
    await this.confirmGitHubRevocation(stored, current);
  }

  private async confirmGitHubRevocation(
    stored: PrivateSecretRef,
    current: ReturnType<typeof decodeGitHubAppSourceCredential>,
  ): Promise<void> {
    const confirmed = JSON.stringify({
      ...current,
      mintBeforeRedelivery: undefined,
      providerRevoked: true,
    });
    await withComputeAbortSignal(AbortSignal.timeout(3_000), () =>
      this.store.update(stored, confirmed),
    );
  }

  async removeSource(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
  ): Promise<readonly AccessBinding[]> {
    signal.throwIfAborted();
    const ref = this.ownedRef(source);
    const found = await this.state.read((view) =>
      view.credentialSources.findCredentialSource(ref.namespaceId, ref.id),
    );
    if (found?.type === "oauth2-refresh-token") {
      this.ownedSource(found);
      if (found.state !== "deleting" || !found.consent.revocationRequestedBy) {
        throw new ResourceStateConflictError("The OAuth Source is not retiring.");
      }
      if (!found.consent.revokedAt) {
        if (!this.tokens) {
          throw new ResourceStateConflictError("OAuth custody is unavailable.");
        }
        await withComputeAbortSignal(signal, () => this.tokens!.retire(this.tokenRef(ref), signal));
        await this.state.transact((unit) =>
          unit.credentialSources.confirmOAuthRevocation(
            ref.namespaceId,
            ref.id,
            new Date().toISOString(),
          ),
        );
      }
      return this.state.transact(async ({ credentialSources, iamPolicy }) => {
        if (await credentialSources.hasReferences(ref.namespaceId, ref.id)) {
          return [];
        }
        const removed = (await iamPolicy.listAccessBindings(ref.namespaceId)).filter(
          (b) => b.resourceKind === "credential_source" && b.resourceId === ref.id,
        );
        await credentialSources.deleteCredentialSource(ref.namespaceId, ref.id);
        return Object.freeze(removed);
      });
    }
    const retirement = await this.state.transact(
      async ({ namespaces, credentialSources, iamPolicy }) => {
        if (!(await namespaces.lockNamespace(ref.namespaceId))) {
          throw new ResourceStateConflictError("The credential source Namespace is unavailable.");
        }
        const found = this.ownedSource(
          await credentialSources.lockCredentialSource(ref.namespaceId, ref.id),
        );
        if (found?.state !== "deleting") {
          throw new ResourceStateConflictError("The credential source is not retiring.");
        }
        if (
          (found.type === "static" &&
            isRepositoryTokenSource(found) &&
            (await credentialSources.findRepositoryTokenCopy(ref.namespaceId, ref.id, false))) ||
          (await credentialSources.findBlockingReference(ref.namespaceId, ref.id))
        ) {
          throw new ResourceStateConflictError("The credential source is still referenced.");
        }
        const stored = this.storageRef(ref);
        const githubApp = found.type === "github-app-installation";
        if (githubApp) {
          await this.retireGitHubAppCredential(stored, signal);
        }
        // The private store owns material erasure and conditional retirement.
        await withoutMutationDeadline(() =>
          withComputeAbortSignal(signal, async () => {
            if (githubApp) {
              // Keep the marker until the Source transaction commits so a retry can see retirement.
              await this.store.update(stored, removedCredential);
              return;
            }
            signal.throwIfAborted();
            await this.store.delete(stored);
          }),
        );
        signal.throwIfAborted();
        const removedBindings = (await iamPolicy.listAccessBindings(ref.namespaceId)).filter(
          (binding) =>
            binding.resourceKind === "credential_source" && binding.resourceId === ref.id,
        );
        if (!(await credentialSources.deleteCredentialSource(ref.namespaceId, ref.id))) {
          throw new ResourceStateConflictError("The credential source changed during deletion.");
        }
        return { bindings: Object.freeze(removedBindings), marker: githubApp ? stored : undefined };
      },
    );
    if (retirement.marker) {
      const marker = retirement.marker;
      await withoutMutationDeadline(() =>
        withComputeAbortSignal(signal, () => this.store.delete(marker)),
      ).catch(() => undefined);
    }
    return retirement.bindings;
  }
}
