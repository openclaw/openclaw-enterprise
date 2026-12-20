import { randomUUID } from "node:crypto";
import { isOAuthScopeToken, usesSharedTokenLifecycle } from "@openclaw-enterprise/contracts";
import type {
  OAuthCredentialSource,
  GcpWorkloadIdentitySource,
  JwtBearerSource,
  OAuthConnectionAccessToken,
  OAuthConnectionGrant,
  OAuthRefreshAttempt,
  OAuthConnectionClient,
  OAuthAccountRef,
  TokenResolveOptions,
  OAuthConnectionStatus,
  SecretDriver,
} from "@openclaw-enterprise/contracts";
import {
  BrowserAuthorizationError,
  CredentialDeliveryFailedError,
  CredentialIssuanceFailedError,
  ResourceStateConflictError,
  oauthConsentUpgradeRequired,
  refreshPinnedOAuthGrant,
  type PlatformStateStore,
  type OAuthTokenCustody,
} from "@openclaw-enterprise/occ";
import { setTimeout as delay } from "node:timers/promises";
import { asRecord, isNonEmptyString, raceAbortSignal } from "@openclaw-enterprise/utils";
import { issueGoogleAccessToken, type ReadGoogleIdentity } from "./google-workload-identity.ts";
import { createRefreshAttempt } from "./oauth-refresh-attempt.ts";

type RenewalOperation = <T>(signal: AbortSignal, operation: () => Promise<T>) => Promise<T>;

type ServiceAccountSource = GcpWorkloadIdentitySource | JwtBearerSource;
type JwtMint = (source: JwtBearerSource, signal: AbortSignal) => Promise<ApprovedGrant>;
type GrantSource = OAuthCredentialSource | ServiceAccountSource;
type GrantCustody<Source extends GrantSource = GrantSource> = Pick<
  OAuthTokenCustody,
  "sourceId" | "secret"
> & {
  readonly sourceType: Source["type"];
};
type OAuthRenewal = GrantCustody<OAuthCredentialSource> & {
  readonly resolveClient: () => Promise<OAuthIssuerClient>;
};
type ServiceAccountRenewal = GrantCustody<ServiceAccountSource> & {
  readonly issue: (signal: AbortSignal) => Promise<ApprovedGrant>;
};
type GrantRenewal = OAuthRenewal | ServiceAccountRenewal;
type TokenSourceRef = Pick<OAuthTokenCustody, "namespaceId" | "sourceId">;
type TokenCustodyRef = Pick<OAuthTokenCustody, "namespaceId" | "sourceId" | "secret">;

type CodexGrantRefresh = (request: {
  readonly grant: Pick<OAuthConnectionGrant, "refreshToken" | "grantedScopes">;
  readonly signal: AbortSignal;
  readonly attempt: OAuthRefreshAttempt;
}) => Promise<
  | Awaited<ReturnType<typeof refreshPinnedOAuthGrant>>
  | {
      readonly refreshToken: string;
      readonly grantedScopes: readonly string[];
      readonly accessToken?: never;
      readonly expiresAt?: never;
    }
>;

type OAuthIssuerClient =
  | OAuthConnectionClient
  | {
      readonly refreshGrant: CodexGrantRefresh;
    };

type ClientRetry = "client_refused" | "client_unavailable";

type ApprovedGrant = Pick<OAuthConnectionGrant, "accessToken" | "expiresAt" | "grantedScopes"> & {
  readonly refreshToken?: string;
};

type StoredGrant = ApprovedGrant & {
  readonly version: string;
  readonly renewAt: string;
};

type ReadyGrant = StoredGrant & { readonly phase: "ready" };
type PendingAccessGrant = StoredGrant & { readonly phase: "access_pending" };
type ClientRetryGrant = StoredGrant & { readonly phase: ClientRetry };
type RenewingGrant = StoredGrant & {
  readonly phase: "renewing" | "renewing_unavailable";
  readonly renewalDeadline: string;
};

type OAuthMaterial = ReadyGrant | PendingAccessGrant | ClientRetryGrant | RenewingGrant;

interface FailedRefresh {
  readonly phase: "failed";
  readonly failureCode: string;
}

// Includes both Secret Driver CAS operations and the issuer exchange. A provider HTTP deadline
// alone cannot distinguish an abandoned owner from a healthy one still committing a rotated grant.
const RENEWAL_BUDGET_MS = 5 * 60_000;
// Bound downstream delivery fan-out independently of the issuer renewal budget so a stalled
// recipient cannot pin the per-Source renewal slot for five minutes.
const DELIVERY_NOTIFICATION_TIMEOUT_MS = 30_000;

type StoredConnection = OAuthMaterial | FailedRefresh;

type CurrentProjection = { version: "current"; expiresAt: string };
type ChangedProjection = { version: "changed" };
type ProjectionConflict = { conflict: string };
type OAuthProjectionCheck = CurrentProjection | ChangedProjection | ProjectionConflict;

// Only the Credential Source can say which renewal material the Secret must contain.
function checkRefreshToken(sourceType: GrantSource["type"], refreshToken: unknown) {
  const valid =
    sourceType === "oauth2-refresh-token"
      ? isNonEmptyString(refreshToken)
      : refreshToken === undefined;
  if (!valid) {
    throw new Error("Invalid access token custody.");
  }
}

function material(value: string, sourceType: GrantSource["type"]): StoredConnection {
  let data: Record<string, unknown> | undefined;
  try {
    data = asRecord(JSON.parse(value));
  } catch {
    // A JSON parser error can quote private bytes.
    throw new Error("Invalid access token custody.");
  }
  if (!data) {
    throw new Error("Invalid access token custody.");
  }
  if (data.phase === "failed" && isNonEmptyString(data.failureCode)) {
    return data as unknown as FailedRefresh;
  }
  checkRefreshToken(sourceType, data.refreshToken);
  if (
    ![
      "ready",
      "access_pending",
      "renewing",
      "renewing_unavailable",
      "client_refused",
      "client_unavailable",
    ].includes(String(data.phase)) ||
    !["version", "accessToken", "expiresAt", "renewAt"].every((key) =>
      isNonEmptyString(data[key]),
    ) ||
    !Array.isArray(data.grantedScopes) ||
    !data.grantedScopes.every(isOAuthScopeToken) ||
    Object.hasOwn(data, "clientSecret") ||
    !Number.isFinite(Date.parse(data.expiresAt as string)) ||
    !Number.isFinite(Date.parse(data.renewAt as string)) ||
    ((data.phase === "renewing" || data.phase === "renewing_unavailable") &&
      (!isNonEmptyString(data.renewalDeadline) ||
        !Number.isFinite(Date.parse(data.renewalDeadline))))
  ) {
    throw new Error("Invalid access token custody.");
  }
  return data as unknown as OAuthMaterial;
}

function ready(
  grant: ApprovedGrant,
  now = Date.now(),
  version: string = randomUUID(),
): OAuthMaterial {
  const expires = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expires) || expires <= now) {
    throw new BrowserAuthorizationError("access_token_expired", "retry");
  }
  // Begin renewal ten minutes before expiry, or halfway through a shorter token's lifetime.
  // A projected file (Strands Box) reaches the Pod only after the kubelet's volume sync.
  const renewAt = expires - Math.min(600_000, Math.ceil((expires - now) / 2));
  return {
    grantedScopes: grant.grantedScopes,
    accessToken: grant.accessToken,
    ...(grant.refreshToken !== undefined && { refreshToken: grant.refreshToken }),
    expiresAt: grant.expiresAt,
    phase: "ready",
    version,
    renewAt: new Date(renewAt).toISOString(),
  };
}

function status(current: StoredConnection): OAuthConnectionStatus {
  if (current.phase === "failed") {
    // Terminal records have no refresh token left. A configuration edit cannot recover one.
    return { state: "failed", failureCode: current.failureCode, recoveryAction: "reauthorize" };
  }
  if (current.phase === "renewing" || current.phase === "renewing_unavailable") {
    // Only a persisted terminal CAS can retire downstream delivery and its renewal schedule.
    return { state: "pending", expiresAt: current.expiresAt };
  }
  const schedule = {
    nextRefreshAt: current.renewAt,
    schedule: {
      version: current.version,
      nextRefreshAt: current.renewAt,
      grantedScopes: current.grantedScopes,
    },
    expiresAt: current.expiresAt,
  };
  if (current.phase === "access_pending") {
    return { ...schedule, state: "pending" };
  }
  if (current.phase !== "ready") {
    return {
      ...schedule,
      state: "failed",
      failureCode: current.phase,
      recoveryAction: current.phase === "client_unavailable" ? "retry" : "fix_configuration",
    };
  }
  return { ...schedule, state: Date.now() < Date.parse(current.expiresAt) ? "ready" : "pending" };
}

function retryClient(current: OAuthMaterial, phase: ClientRetry): OAuthMaterial {
  // A new version also fences an earlier due SQL schedule if its acknowledgement was lost.
  return {
    ...current,
    phase,
    version: randomUUID(),
    renewAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function failure(failureCode: string): FailedRefresh {
  return { phase: "failed", failureCode };
}

async function exchangeGrant(
  grant: Pick<OAuthConnectionGrant, "refreshToken" | "grantedScopes">,
  client: OAuthIssuerClient,
  signal: AbortSignal,
  attempt: OAuthRefreshAttempt,
) {
  if ("refreshGrant" in client) {
    return client.refreshGrant({ grant, signal, attempt });
  }
  let secret: string | undefined;
  if (client.registration.tokenEndpointAuthMethod !== "none") {
    secret = await client.readSecret?.(signal);
    if (!isNonEmptyString(secret)) {
      throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
    }
  }
  return refreshPinnedOAuthGrant({ ...client.registration, ...grant }, signal, secret, (init) =>
    client.fetchToken({ init, attempt }),
  );
}

function renewedGrant(
  current: OAuthMaterial,
  refreshToken: string,
  issued: Awaited<ReturnType<typeof exchangeGrant>>,
): OAuthMaterial {
  const grant = {
    accessToken: issued.accessToken ?? current.accessToken,
    expiresAt: issued.expiresAt ?? current.expiresAt,
    grantedScopes: issued.grantedScopes,
    refreshToken: issued.refreshToken ?? refreshToken,
  };
  const partial = issued.accessToken === undefined;
  const now = Date.now();
  if (partial && (current.phase !== "ready" || Date.parse(grant.expiresAt) <= now)) {
    // Keep the rotated grant for retry without delivering unavailable or expired access.
    return {
      ...grant,
      phase: "access_pending",
      version: current.version,
      renewAt: new Date(now + 60_000).toISOString(),
    };
  }
  return ready(grant, now, partial ? current.version : undefined);
}

type ExchangeResult = { grant: OAuthMaterial } | { error: unknown };

function renewalResult(
  current: OAuthMaterial,
  result: ExchangeResult,
  sent: boolean,
  deadline: number,
): StoredConnection {
  if (!sent) {
    // Only a setup failure is safe to retry. A transport that returns a grant
    // without marking its send has violated the contract and may have spent it.
    return "error" in result
      ? retryClient(current, "client_unavailable")
      : failure("refresh_outcome_unknown");
  }
  if (Date.now() >= deadline) {
    return failure("refresh_outcome_unknown");
  }
  if ("grant" in result) {
    return result.grant;
  }
  const { error } = result;
  if (error instanceof BrowserAuthorizationError) {
    // An authentication refusal leaves the grant usable with a corrected Client secret.
    return error.code === "client_refused"
      ? retryClient(current, "client_refused")
      : failure(error.code);
  }
  // A lost response can hide a successful rotation. Replaying the old token can revoke
  // the entire family. A future manual retry would need private retention, an explicit
  // choice by the owner and a warning about revocation. Never schedule that retry.
  return failure("refresh_outcome_unknown");
}

/** The TokenService uses one private store. Its CAS fences refresh across API replicas. */
export class AccessTokenGrantStore {
  private readonly secrets: SecretDriver;

  constructor(secrets: SecretDriver) {
    this.secrets = secrets;
  }

  async create(custody: GrantCustody, grant: ApprovedGrant, signal: AbortSignal) {
    signal.throwIfAborted();
    checkRefreshToken(custody.sourceType, grant.refreshToken);
    const initial = ready(grant);
    await this.secrets.create(custody.secret, JSON.stringify(initial));
    return {
      custody,
      schedule: {
        version: initial.version,
        nextRefreshAt: initial.renewAt,
      },
    };
  }

  observe(custody: GrantCustody, signal: AbortSignal, minimumValidityMs?: number) {
    signal.throwIfAborted();
    return this.secrets.withValue(custody.secret, async (value) => {
      signal.throwIfAborted();
      const stored = material(value, custody.sourceType);
      return {
        status: status(stored),
        token:
          minimumValidityMs === undefined ? undefined : eligibleToken(stored, minimumValidityMs),
        phase: stored.phase,
        version: stored.phase !== "failed" ? stored.version : undefined,
        renewAt: stored.phase !== "failed" ? Date.parse(stored.renewAt) : undefined,
        renewalDeadline:
          stored.phase === "renewing" || stored.phase === "renewing_unavailable"
            ? Date.parse(stored.renewalDeadline)
            : undefined,
      };
    });
  }

  async renew(
    custody: GrantRenewal,
    signal: AbortSignal,
    scheduledVersion?: string,
    scheduleIndependentDelivery?: () => Promise<void>,
  ): Promise<OAuthConnectionStatus & { readonly credentialUpdated?: true }> {
    signal.throwIfAborted();
    const previous = await this.secrets.withValue(custody.secret, async (value) => value);
    const current = material(previous, custody.sourceType);
    const observed = status(current);
    if (current.phase === "failed") {
      return observed;
    }
    if (current.phase === "renewing" || current.phase === "renewing_unavailable") {
      if (Date.now() < Date.parse(current.renewalDeadline)) {
        return observed;
      }
      // A lost issuer response may have rotated the grant. A final CAS fences the owner and
      // never replays its request. If its result already won, use that result for scheduling.
      const unknown = failure("refresh_outcome_unknown");
      const fenced = await this.secrets.compareAndSwap(
        custody.secret,
        previous,
        JSON.stringify(unknown),
      );
      return fenced ? status(unknown) : (await this.observe(custody, signal)).status;
    }
    // Reuse the committed token on retry. With separate copies, a missed delivery
    // to one recipient must not delay the next renewal for the others until expiry.
    const renewAfter =
      scheduleIndependentDelivery || scheduledVersion === undefined || current.phase !== "ready"
        ? current.renewAt
        : current.expiresAt;
    if (current.version !== scheduledVersion && Date.parse(renewAfter) > Date.now()) {
      return observed;
    }
    if (custody.sourceType !== "oauth2-refresh-token") {
      // Unlike a rotating refresh grant, minting a short-lived token spends no
      // secret. A failed exchange leaves the current value and schedule intact.
      const next = ready(await custody.issue(signal));
      await scheduleIndependentDelivery?.();
      signal.throwIfAborted();
      if (!(await this.secrets.compareAndSwap(custody.secret, previous, JSON.stringify(next)))) {
        return (await this.observe(custody, signal)).status;
      }
      return { ...status(next), credentialUpdated: true };
    }
    const { refreshToken, grantedScopes } = current;
    if (!refreshToken) {
      throw new Error("Missing OAuth refresh token.");
    }
    const deadline = Date.now() + RENEWAL_BUDGET_MS;
    const intent = JSON.stringify({
      ...current,
      phase: current.phase === "ready" ? "renewing" : "renewing_unavailable",
      renewalDeadline: new Date(deadline).toISOString(),
      // Two owners can start in the same millisecond. Only this owner may undo its claim.
      claimId: randomUUID(),
    });
    const tokenSignal = AbortSignal.any([signal, AbortSignal.timeout(RENEWAL_BUDGET_MS)]);
    const swap = async (expected: string, replacement: string) =>
      this.secrets.compareAndSwap(custody.secret, expected, replacement);
    const attempt = createRefreshAttempt(tokenSignal, deadline, async () => {
      if (!(await swap(previous, intent))) {
        return false;
      }
      // Only the claim owner can exchange the grant. Make recovery durable
      // before the issuer can rotate it, including an early manual renewal.
      await scheduleIndependentDelivery?.();
      return true;
    });
    let result: ExchangeResult;
    try {
      const issued = await exchangeGrant(
        { refreshToken, grantedScopes },
        await custody.resolveClient(),
        tokenSignal,
        attempt,
      );
      result = { grant: renewedGrant(current, refreshToken, issued) };
    } catch (error) {
      result = { error };
    }

    const dispatch = await attempt.finish();
    if (dispatch === "lost") {
      return { state: "pending" };
    }

    // A lost store reply means either value could be current. Replace the original
    // first to fence a delayed claim, then try only this owner's unique intent.
    const publish = async (value: string) => {
      if (dispatch === "unconfirmed") {
        return (await swap(previous, value)) || swap(intent, value);
      }
      return swap(dispatch === "unclaimed" ? previous : intent, value);
    };

    const sent = dispatch === "sent";
    if (!sent && "error" in result && signal.aborted) {
      if (dispatch !== "unclaimed") {
        // Preserve the schedule while changing the bytes a late claim would compare.
        await publish(JSON.stringify({ ...current, claimId: randomUUID() }));
      }
      signal.throwIfAborted();
    }

    const next = renewalResult(current, result, sent, deadline);
    if (!(await publish(JSON.stringify(next)))) {
      return sent ? { state: "pending" } : (await this.observe(custody, signal)).status;
    }
    return {
      ...status(next),
      ...(next.phase === "ready" &&
        next.version !== current.version && { credentialUpdated: true }),
    };
  }

  async delete(custody: Pick<OAuthTokenCustody, "secret">, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await this.secrets.delete(custody.secret);
  }

  verifyProjection(
    custody: GrantCustody,
    projected: { version: string; credential: string },
    matchesCredential: (actual: string, candidate: string) => boolean,
    signal: AbortSignal,
  ): Promise<OAuthProjectionCheck> {
    signal.throwIfAborted();
    return this.secrets.withValue(custody.secret, async (value) => {
      signal.throwIfAborted();
      const stored = material(value, custody.sourceType);
      if (stored.phase === "failed") {
        return { conflict: "The access token is unavailable." };
      }
      if (projected.version !== stored.version) {
        return { version: "changed" as const };
      }
      if (stored.phase !== "ready" && stored.phase !== "renewing") {
        return { conflict: "The access token is unavailable." };
      }
      if (!matchesCredential(stored.accessToken, projected.credential)) {
        return { conflict: "The projected access token does not match its Source." };
      }
      return { version: "current" as const, expiresAt: stored.expiresAt };
    });
  }
}

function eligibleToken(
  stored: StoredConnection,
  minimumValidityMs: number,
): OAuthConnectionAccessToken | undefined {
  const now = Date.now();
  if (
    (stored.phase !== "ready" && stored.phase !== "renewing") ||
    Date.parse(stored.expiresAt) <= now + minimumValidityMs ||
    (stored.phase === "renewing" && Date.parse(stored.renewalDeadline) <= now)
  ) {
    return undefined;
  }
  return {
    accessToken: stored.accessToken,
    grantedScopes: stored.grantedScopes,
    expiresAt: stored.expiresAt,
    version: stored.version,
    nextRefreshAt: stored.renewAt,
  };
}

/**
 * OCC renews provider-issued access tokens by exchanging a refresh token,
 * signing a fresh JWT, or impersonating a service account through Google
 * Workload Identity Federation. All share storage, expiry checks, scheduling,
 * versioning and delivery notifications.
 */
export class RenewableAccessTokens {
  private readonly grants: AccessTokenGrantStore;
  private readonly state: PlatformStateStore;
  private readonly client: (
    ref: OAuthAccountRef,
    registrationSource?: Readonly<OAuthCredentialSource>,
  ) => Promise<OAuthConnectionClient>;
  private readonly codexRefresh: CodexGrantRefresh | undefined;
  private readonly notifyRenewed:
    ((ref: TokenSourceRef, version: string, signal: AbortSignal) => Promise<void>) | undefined;
  private readonly renewing = new Map<string, Promise<OAuthConnectionStatus>>();
  private readonly role: "api" | "worker";
  private readonly independentRecipients: boolean;
  private readonly deliveryTimeoutMs: number;
  private readonly runRenewal: RenewalOperation;
  private readonly mintSigningGrant: JwtMint | undefined;
  private readonly readGoogleIdentity: ReadGoogleIdentity | undefined;

  constructor(
    state: PlatformStateStore,
    secrets: SecretDriver,
    resolveClient: (
      ref: OAuthAccountRef,
      registrationSource?: Readonly<OAuthCredentialSource>,
    ) => Promise<OAuthConnectionClient>,
    codexRefresh?: CodexGrantRefresh,
    notifyRenewed?: (ref: TokenSourceRef, version: string, signal: AbortSignal) => Promise<void>,
    options: {
      role?: "api" | "worker";
      independentRecipients?: boolean;
      deliveryTimeoutMs?: number;
      runRenewal?: RenewalOperation;
      readGoogleIdentity?: ReadGoogleIdentity;
      mintSigningGrant?: JwtMint;
    } = {},
  ) {
    this.state = state;
    this.grants = new AccessTokenGrantStore(secrets);
    this.independentRecipients = options.independentRecipients ?? false;
    this.deliveryTimeoutMs = options.deliveryTimeoutMs ?? DELIVERY_NOTIFICATION_TIMEOUT_MS;
    this.client = resolveClient;
    this.codexRefresh = codexRefresh;
    this.notifyRenewed = notifyRenewed;
    this.role = options.role ?? "api";
    this.runRenewal = options.runRenewal ?? ((_signal, operation) => operation());
    this.readGoogleIdentity = options.readGoogleIdentity;
    this.mintSigningGrant = options.mintSigningGrant;
  }

  private async custody(ref: TokenCustodyRef) {
    const custody = await this.state.read((view) =>
      view.oauthCredentials.findTokenCustody(ref.namespaceId, ref.sourceId),
    );
    return this.checkCustody(ref, custody);
  }

  private checkCustody<T extends OAuthTokenCustody>(ref: TokenCustodyRef, custody: T | undefined) {
    if (
      custody !== undefined &&
      (custody.secret.installationId !== ref.secret.installationId ||
        custody.secret.id !== ref.secret.id)
    ) {
      throw new ResourceStateConflictError("Access token custody does not match its Source.");
    }
    return custody;
  }

  private async resolveClient(
    { namespaceId, sourceId }: TokenSourceRef,
    registrationSource?: Readonly<OAuthCredentialSource>,
  ): Promise<OAuthIssuerClient> {
    const source =
      registrationSource ??
      (await this.state.read((view) =>
        view.credentialSources.findCredentialSource(namespaceId, sourceId),
      ));
    if (
      source === undefined ||
      source.type !== "oauth2-refresh-token" ||
      source.id !== sourceId ||
      source.namespaceId !== namespaceId ||
      source.consent.revocationRequestedBy !== undefined
    ) {
      throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
    }
    if (source.consent.kind === "builtin_codex") {
      if (!this.codexRefresh) {
        throw new BrowserAuthorizationError("client_unavailable", "fix_configuration");
      }
      return {
        refreshGrant: this.codexRefresh,
      };
    }
    return this.client({ kind: "oauth_refresh_token", namespaceId, sourceId }, registrationSource);
  }

  /** Publish the ready Source and its usable private grant as one database mutation. */
  async registerSource(
    ref: TokenCustodyRef,
    source: OAuthCredentialSource,
    grant: OAuthConnectionGrant,
    signal: AbortSignal,
  ): Promise<OAuthCredentialSource> {
    await this.resolveClient(ref, source);
    await this.publishSource(ref, source, grant, signal);
    return source;
  }

  private async issueServiceAccountToken(source: ServiceAccountSource, signal: AbortSignal) {
    if (source.type === "gcp-workload-identity") {
      return issueGoogleAccessToken(source.serviceAccountEmail, signal, this.readGoogleIdentity);
    }
    if (!this.mintSigningGrant) {
      throw new ResourceStateConflictError("JWT Bearer issuance is unavailable.");
    }
    return this.mintSigningGrant(source, signal);
  }

  async registerServiceAccount(
    ref: TokenCustodyRef,
    source: ServiceAccountSource,
    signal: AbortSignal,
  ) {
    if (this.role !== "api") {
      throw new ResourceStateConflictError("Service account issuance requires the API process.");
    }
    const grant = await this.issueServiceAccountToken(source, signal).catch(() => {
      throw new CredentialIssuanceFailedError();
    });
    // Once publication starts, a lost response can mean the Source already exists.
    await this.publishSource(ref, source, grant, signal);
    return source;
  }

  private async publishSource(
    ref: TokenCustodyRef,
    source: GrantSource,
    grant: ApprovedGrant,
    signal: AbortSignal,
  ) {
    const { custody, schedule } = await this.grants.create(
      { sourceId: ref.sourceId, secret: ref.secret, sourceType: source.type },
      grant,
      signal,
    );
    try {
      signal.throwIfAborted();
      return await this.state.transact(async (unit) => {
        const namespace = await unit.namespaces.lockNamespace(source.namespaceId);
        if (namespace?.status !== "ready") {
          throw new ResourceStateConflictError("The credential source Namespace is not ready.");
        }
        // Don't publish a Source if its signing Client was retired during issuance.
        if (
          source.type === "oauth2-jwt-bearer" &&
          !(await unit.credentialClients.lock(source.credentialClientId))
        ) {
          throw new ResourceStateConflictError("The signing Client is no longer available.");
        }
        const created = await unit.credentialSources.createCredentialSource(source);
        if (created.type !== source.type) {
          throw new ResourceStateConflictError("The persisted credential Source is invalid.");
        }
        await unit.oauthCredentials.createTokenCustody(ref);
        await unit.oauthCredentials.recordTokenSchedule(source.namespaceId, source.id, {
          scheduledVersion: schedule.version,
          nextRefreshAt: schedule.nextRefreshAt,
        });
        signal.throwIfAborted();
        return created;
      });
    } catch (error) {
      // A lost commit acknowledgement cannot justify deleting custody that the database owns.
      await this.custody(ref)
        .then(async (published) => {
          if (published === undefined) {
            await this.grants.delete(custody, AbortSignal.timeout(RENEWAL_BUDGET_MS));
          }
        })
        .catch(() => undefined);
      throw error;
    }
  }

  async status(ref: TokenCustodyRef, signal: AbortSignal): Promise<OAuthConnectionStatus> {
    const custody = await this.activeCustody(ref);
    if (custody === "reauthorize") {
      return oauthConsentUpgradeRequired;
    }
    return custody ? (await this.grants.observe(custody, signal)).status : { state: "pending" };
  }

  async currentVersion(ref: TokenCustodyRef, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const custody = await this.activeCustody(ref);
    if (!custody || custody === "reauthorize") {
      throw new ResourceStateConflictError("The access token is unavailable.");
    }
    const observed = await this.grants.observe(custody, signal);
    if (!observed.version || (observed.phase !== "ready" && observed.phase !== "renewing")) {
      throw new ResourceStateConflictError("The access token is unavailable.");
    }
    const active = await this.activeCustody(ref);
    if (!active || active === "reauthorize") {
      throw new ResourceStateConflictError("The access token is unavailable.");
    }
    return observed.version;
  }

  async verifyProjection(
    ref: TokenCustodyRef,
    projected: { version: string; credential: string },
    matchesCredential: (actual: string, candidate: string) => boolean,
    signal: AbortSignal,
  ): Promise<OAuthProjectionCheck> {
    signal.throwIfAborted();
    let custody: GrantCustody | "reauthorize" | undefined;
    try {
      custody = await this.activeCustody(ref);
    } catch (error) {
      if (error instanceof ResourceStateConflictError) {
        return { conflict: error.message };
      }
      throw error;
    }
    if (!custody || custody === "reauthorize") {
      return { conflict: "The access token is unavailable." };
    }
    const result = await this.grants.verifyProjection(
      custody,
      projected,
      matchesCredential,
      signal,
    );
    if ("version" in result && result.version === "current") {
      // Disconnect can commit while the Secret Driver reads an otherwise usable token.
      let active: OAuthTokenCustody | "reauthorize" | undefined;
      try {
        active = await this.activeCustody(ref);
      } catch (error) {
        if (error instanceof ResourceStateConflictError) {
          return { conflict: error.message };
        }
        throw error;
      }
      if (!active || active === "reauthorize") {
        return { conflict: "The access token is unavailable." };
      }
    }
    return result;
  }

  async retire(ref: TokenCustodyRef, signal: AbortSignal) {
    const custody = await this.custody(ref);
    if (custody) {
      await this.grants.delete(custody, signal);
    }
  }

  private activeCustody(ref: TokenCustodyRef) {
    return this.state.read(async (view) => {
      const source = await view.credentialSources.findCredentialSource(
        ref.namespaceId,
        ref.sourceId,
      );
      if (source?.state !== "ready" || !usesSharedTokenLifecycle(source.type)) {
        return undefined;
      }
      const consent = source.type === "oauth2-refresh-token" ? source.consent : undefined;
      if (consent?.revocationRequestedBy !== undefined) {
        return undefined;
      }
      let mcpScopes: readonly string[] | undefined;
      if (consent?.kind === "connection_template") {
        // An upgrade preserves the original grant for retirement. Saving a newer
        // Template cannot authorize credentials issued under its unconfigured version.
        const version = source.connectionTemplateId
          ? await view.connectionTemplates.findOAuthConnectionTemplateVersion(
              source.connectionTemplateId,
              consent.version,
            )
          : undefined;
        if (!version?.oauthMetadata.configured) {
          return "reauthorize" as const;
        }
        if (version.oauthMetadata.setup === "mcp_discovery") {
          mcpScopes = consent.grantedScopes;
        }
      }
      const custody = this.checkCustody(
        ref,
        await view.oauthCredentials.findTokenCustody(ref.namespaceId, ref.sourceId),
      );
      if (!custody) {
        return undefined;
      }
      if (source.type === "gcp-workload-identity" || source.type === "oauth2-jwt-bearer") {
        return {
          ...custody,
          sourceType: source.type,
          issue: (signal: AbortSignal) => this.issueServiceAccountToken(source, signal),
        };
      }
      return {
        ...custody,
        sourceType: source.type,
        resolveClient: () => this.resolveClient(ref),
        mcpScopes,
      };
    });
  }

  private async scheduleIndependentDelivery(ref: TokenSourceRef) {
    await this.state.transact(async ({ credentialSources, oauthCredentials }) => {
      // Serialize with acknowledgement of the previous version. Keep that
      // version scheduled until every recipient has acknowledged delivery.
      const source = await credentialSources.lockCredentialSource(ref.namespaceId, ref.sourceId);
      const schedule = await oauthCredentials.findTokenCustody(ref.namespaceId, ref.sourceId);
      if (source?.state !== "ready" || !schedule?.nextRefreshAt) {
        throw new ResourceStateConflictError("The access token is unavailable.");
      }
      if (!schedule.due) {
        await oauthCredentials.recordTokenSchedule(ref.namespaceId, ref.sourceId, "due");
      }
    });
  }

  private renew(ref: TokenSourceRef, custody: GrantRenewal, expectedVersion?: string) {
    const key = `${ref.namespaceId}/${ref.sourceId}`;
    const current = this.renewing.get(key);
    if (current) {
      return current.catch((error: unknown) => {
        throw error instanceof CredentialDeliveryFailedError
          ? new CredentialDeliveryFailedError(false)
          : error;
      });
    }
    // After sending a rotating grant, this owner must finish publishing even if one waiter leaves.
    const signal = AbortSignal.timeout(RENEWAL_BUDGET_MS);
    const attempt = this.runRenewal(signal, () =>
      this.grants
        .renew(
          custody,
          signal,
          expectedVersion,
          this.independentRecipients ? () => this.scheduleIndependentDelivery(ref) : undefined,
        )
        .then(async ({ credentialUpdated, ...outcome }) => {
          if (outcome.state === "pending" && !outcome.schedule) {
            return outcome;
          }
          if (
            outcome.state === "ready" &&
            outcome.schedule !== undefined &&
            outcome.schedule.version !== expectedVersion &&
            this.notifyRenewed !== undefined
          ) {
            const notifiedVersion = outcome.schedule.version;
            const notifyRenewed = this.notifyRenewed;
            const deliverySignal = AbortSignal.any([
              signal,
              AbortSignal.timeout(this.deliveryTimeoutMs),
            ]);
            try {
              await raceAbortSignal(deliverySignal, () =>
                notifyRenewed(ref, notifiedVersion, deliverySignal),
              );
            } catch (error) {
              // Keep the old scheduled version due for redelivery of the committed grant.
              // Shared writes wait for failure before waking a second sender.
              await this.state
                .transact(async ({ credentialSources, oauthCredentials }) => {
                  const source = await credentialSources.lockCredentialSource(
                    ref.namespaceId,
                    ref.sourceId,
                  );
                  const schedule = await oauthCredentials.findTokenCustody(
                    ref.namespaceId,
                    ref.sourceId,
                  );
                  if (
                    source?.state !== "ready" ||
                    schedule?.due !== false ||
                    schedule.nextRefreshAt === undefined ||
                    schedule.scheduledVersion === notifiedVersion
                  ) {
                    return;
                  }
                  // A matching schedule can still be made due if notification timed out.
                  // When a read renewed ahead of SQL, verify custody before waking the old timer.
                  if (schedule.scheduledVersion !== expectedVersion) {
                    const current = await this.grants.observe(custody, signal);
                    if (current.phase !== "ready" || current.version !== notifiedVersion) {
                      return;
                    }
                  }
                  await oauthCredentials.recordTokenSchedule(ref.namespaceId, ref.sourceId, "due");
                })
                .catch(() => undefined);
              throw error instanceof CredentialDeliveryFailedError || deliverySignal.aborted
                ? new CredentialDeliveryFailedError(credentialUpdated === true)
                : error;
            }
          }
          await this.state.transact(async (unit) => {
            const source = await unit.credentialSources.lockCredentialSource(
              ref.namespaceId,
              ref.sourceId,
            );
            if (source?.state !== "ready") {
              return;
            }
            const { phase, status: actual } = await this.grants.observe(custody, signal);
            if (phase === "ready" && actual.schedule) {
              const { version, nextRefreshAt } = actual.schedule;
              let unacknowledged = version !== outcome.schedule?.version;
              if (!unacknowledged && this.notifyRenewed && version === expectedVersion) {
                // A read can rotate only the refresh token while delivery of the
                // unchanged access version is still due. It sent no notification.
                const schedule = await unit.oauthCredentials.findTokenCustody(
                  ref.namespaceId,
                  ref.sourceId,
                );
                if (!schedule?.nextRefreshAt) {
                  return;
                }
                unacknowledged = schedule.scheduledVersion !== version;
              }
              if (unacknowledged) {
                await unit.oauthCredentials.bringForwardTokenRefresh(
                  ref.namespaceId,
                  ref.sourceId,
                  version,
                  nextRefreshAt,
                );
                return;
              }
            }
            if (actual.schedule) {
              const { version, nextRefreshAt, grantedScopes } = actual.schedule;
              await unit.oauthCredentials.recordTokenSchedule(ref.namespaceId, ref.sourceId, {
                scheduledVersion: version,
                nextRefreshAt,
              });
              if (source.type === "oauth2-refresh-token") {
                await unit.oauthCredentials.recordGrantedScopes(
                  ref.namespaceId,
                  ref.sourceId,
                  grantedScopes,
                );
              }
            } else if (actual.state === "failed") {
              await unit.oauthCredentials.recordTokenSchedule(
                ref.namespaceId,
                ref.sourceId,
                "stopped",
              );
            }
          });
          return outcome;
        })
        .finally(() => this.renewing.delete(key)),
    );
    this.renewing.set(key, attempt);
    return attempt;
  }

  async refresh(ref: TokenCustodyRef, signal: AbortSignal, mode: "forced" | "due" = "forced") {
    if (this.role === "worker") {
      throw new ResourceStateConflictError("Access token renewal requires the API process.");
    }
    const custody = await this.activeCustody(ref);
    signal.throwIfAborted();
    if (custody === "reauthorize") {
      // The migration clears the schedule. Stop any stale wake left by an older writer.
      if (mode === "due") {
        await this.state.transact(({ oauthCredentials }) =>
          oauthCredentials.recordTokenSchedule(ref.namespaceId, ref.sourceId, "stopped"),
        );
      }
      return oauthConsentUpgradeRequired;
    }
    if (!custody || (mode === "due" && !custody.due)) {
      return undefined;
    }
    return this.renew(ref, custody, custody.scheduledVersion);
  }

  async resolve(
    ref: TokenCustodyRef,
    options: TokenResolveOptions,
    purpose: "use" | "delivery" = "use",
  ) {
    const { signal } = options;
    // Delivery runs inside renewal. An expired token must fail the copy
    // instead of waiting for the renewal that is waiting for this delivery.
    const canRenew = this.role === "api" && purpose === "use";
    let firstVersion: string | undefined;
    while (!signal.aborted && Date.now() < Date.parse(options.deadlineAt)) {
      const custody = await this.activeCustody(ref);
      if (!custody || custody === "reauthorize" || signal.aborted) {
        return undefined;
      }
      const current = await this.grants.observe(custody, signal, options.minimumValidityMs);
      if (!current.version || signal.aborted || Date.now() >= Date.parse(options.deadlineAt)) {
        return undefined;
      }
      if (current.token) {
        // Disconnect can commit while the Secret Driver reads an otherwise usable token.
        const active = await this.activeCustody(ref);
        if (
          !active ||
          active === "reauthorize" ||
          signal.aborted ||
          Date.now() >= Date.parse(options.deadlineAt)
        ) {
          return undefined;
        }
        if (Date.parse(current.token.expiresAt) <= Date.now() + options.minimumValidityMs) {
          continue;
        }
        // Discovery rechecks the Source after resolution. Publish any MCP scope
        // reduction before use, even if the original Template had only one server.
        // Refresh cannot add scopes. Delivery still owns the scheduled version.
        const { grantedScopes } = current.token;
        if (
          purpose === "use" &&
          active.sourceType === "oauth2-refresh-token" &&
          active.mcpScopes &&
          grantedScopes.length < active.mcpScopes.length
        ) {
          await this.state.transact(({ oauthCredentials }) =>
            oauthCredentials.recordGrantedScopes(ref.namespaceId, ref.sourceId, grantedScopes),
          );
          continue;
        }
        if (canRenew && current.phase === "ready" && current.renewAt! <= Date.now()) {
          // A failed wake leaves the durable schedule available to API maintenance.
          void this.renew(ref, custody, current.version).catch(() => undefined);
        }
        return current.token;
      }
      if (
        !canRenew ||
        (firstVersion !== undefined && current.version !== firstVersion) ||
        (current.phase !== "ready" && current.phase !== "renewing" && current.renewAt! > Date.now())
      ) {
        return undefined;
      }
      firstVersion = current.version;
      if (current.renewalDeadline !== undefined && current.renewalDeadline > Date.now()) {
        // Another replica owns the conditional write. Observe its published result without replay.
        await delay(50, undefined, { signal });
      } else {
        const outcome = await this.renew(ref, custody, current.version);
        if (outcome.state === "failed" || (outcome.state === "pending" && outcome.schedule)) {
          return undefined;
        }
      }
    }
    return undefined;
  }
}
