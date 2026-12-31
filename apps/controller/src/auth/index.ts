import { isNonEmptyString } from "@openclaw-enterprise/utils";
import { createHmac, randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { APIError, betterAuth, type Auth, type BetterAuthOptions } from "better-auth";
import { splitSetCookieHeader } from "better-auth/cookies";
import { memoryAdapter, type MemoryDB } from "better-auth/adapters/memory";
import { apiKey } from "@better-auth/api-key";
import type { ApiKey } from "@better-auth/api-key/types";
import type { AuditEvent, ServicePrincipal } from "@openclaw-enterprise/contracts";
import {
  NativeIAMDriver,
  createAuthPrincipalSeed,
  validateAuthAccountPrincipalSeed,
  type AuthPrincipalSeed,
  type AuthPrincipalSeedOptions,
} from "@openclaw-enterprise/iam";
import {
  PostgresCommitOutcomeUnknownError,
  PostgresHumanAuthentication,
  PostgresScimUsers,
  PostgresScimConfiguration,
  PostgresScimGroups,
  CallerStateDeniedError,
  ScopeViolationError,
  type ControllerOptions,
  type HumanAuthenticationActivation,
  type HumanAuthenticationActivationHooks,
  type HumanAuthenticationActor,
  type HumanAuthenticationRecovery,
  type HumanAuthenticationAccount,
  createPostgresAuthBinding,
  type SchemaAuthPoolV1,
  type SchemaAuthAdapterOptionsV1,
  type PostgresPlatformState,
  type PreparedPasswordAccount,
  type PlatformUnitOfWork,
  type ScimGroupAllowlist,
} from "@openclaw-enterprise/occ";
import type { IAMDriver } from "@openclaw-enterprise/contracts";
import {
  createHumanLogin,
  googleProviderId,
  CALLBACK_DENIALS,
  PASSWORD_DENIAL_AUDIT_UNAVAILABLE,
} from "./human-login.ts";
import type { ExternalProviderName } from "./human-login.ts";
import { googleLoginConfiguration, type GoogleSignInConfiguration } from "./google.ts";
import {
  OIDC_PROVIDER_KEY_PATTERN,
  oidcLoginConfigurations,
  oidcProviderId,
  validateOidcProviders,
  type ConfiguredOidcProvider,
  type OidcSignInConfiguration,
} from "./oidc.ts";
import { directoryObjectId } from "./directory-anchor.ts";
import { oidcMappedGroupIds, resolveOidcEnrollmentPolicy } from "./oidc-enrollment.ts";
import { sessionBindingKey, sessionKeyHeader, sessionKeyMatches } from "./session-binding.ts";
import { sessionAuthority } from "./session-authority.ts";
import { createServiceKeyVerification } from "./service-key-verification.ts";
import { createServiceKeyMutations, type ServiceKeyAudit } from "./service-keys.ts";
import { createPasswordSignOut } from "./password-sign-out.ts";
import { createPasswordSessions } from "./password-sessions.ts";
import {
  authLibraryFailureEvent,
  authLibraryLog,
  withAuthLogContext,
  type AuthLibraryOperation,
  type AuthLogRequest,
} from "./library-log.ts";
import { scryptPasswordHasher, type PasswordHasher } from "./password-hasher.ts";
import { resolveClientAddress, type ClientAddressConfiguration } from "./client-address.ts";
import {
  SignInRateLimited,
  keyedAdmission,
  admissionKey,
  passwordFailureAdmission,
  passwordFailureBudget,
  type PasswordSignInAdmission,
  type PasswordSlowLaneOptions,
} from "./admission.ts";
import {
  issueKnownDevice,
  knownDeviceFromCookieHeader,
  knownDeviceSetCookie,
  verifyKnownDevice,
  type KnownDeviceAccountState,
} from "./known-device.ts";

export {
  googleLoginConfiguration,
  type GoogleLoginConfiguration,
  type GoogleSignInConfiguration,
} from "./google.ts";
export {
  MAX_OIDC_PROVIDERS,
  OIDC_DEFAULT_DISPLAY_NAME,
  OIDC_DISPLAY_NAME_PATTERN,
  OIDC_PROVIDER_KEY_PATTERN,
  oidcDisplayNamesMatch,
  oidcLoginConfiguration,
  oidcLoginConfigurations,
  validateOidcProviders,
  type ConfiguredOidcProvider,
  type OidcLoginConfiguration,
  type OidcSignInConfiguration,
} from "./oidc.ts";
export { scryptPasswordHasher, type PasswordHasher } from "./password-hasher.ts";

/**
 * Who may sign in with a password in the guarded profile: every enrolled account
 * (`all`, the default) or only the recovery account (`recovery-only`).
 */
export type PasswordSignInPolicy = "all" | "recovery-only";

/** The slow-lane floors a composition may shorten or observe (see `passwordSlowLaneFloors`). */
export type PasswordSlowLaneFloors = Pick<
  PasswordSlowLaneOptions,
  "floorMs" | "maxFloorMs" | "waitFloor"
>;

export interface HumanLoginConfiguration {
  readonly google?: GoogleSignInConfiguration;
  readonly oidcProviders?: readonly ConfiguredOidcProvider<OidcSignInConfiguration>[];
  /** Set only for `recovery-only`; absent means every enrolled account keeps its password. */
  readonly passwordSignIn?: "recovery-only";
}

/** Parses OCC_AUTH_PASSWORD_SIGN_IN; empty or unset keeps the default, `all`. */
export function passwordSignInPolicy(
  environment: Readonly<Record<string, string | undefined>>,
): PasswordSignInPolicy {
  const value = environment.OCC_AUTH_PASSWORD_SIGN_IN?.trim() ?? "";
  if (value === "" || value === "all") {
    return "all";
  }
  if (value === "recovery-only") {
    return value;
  }
  throw new Error("OCC_AUTH_PASSWORD_SIGN_IN must be all or recovery-only.");
}

/**
 * Parses every external sign-in provider. The recovery user ID
 * (OCC_AUTH_RECOVERY_USER_ID) seeds the guarded profile, so it is required exactly
 * when at least one provider is configured. Recovery-only password sign-in needs a
 * provider: without one it would leave only the recovery account able to sign in.
 */
export function humanLoginConfiguration(
  environment: Readonly<Record<string, string | undefined>>,
): HumanLoginConfiguration {
  if (
    Object.keys(environment).some(
      (key) => key.startsWith("OCC_AUTH_GITHUB_") && environment[key] !== undefined,
    )
  ) {
    throw new Error(
      "Direct GitHub sign-in settings are retired. Use OIDC; see docs/guides/deploy/oidc-upgrade.md.",
    );
  }
  const google = googleLoginConfiguration(environment);
  const oidcProviders = oidcLoginConfigurations(environment, {
    googleEnabled: google !== undefined,
  });
  const recoveryUserId = environment.OCC_AUTH_RECOVERY_USER_ID;
  const passwordSignIn = passwordSignInPolicy(environment);
  if (google === undefined && oidcProviders.length === 0) {
    if (recoveryUserId !== undefined) {
      throw new Error(
        "External sign-in requires client ID, client secret and recovery user ID for Google or OIDC.",
      );
    }
    if (passwordSignIn !== "all") {
      throw new Error("OCC_AUTH_PASSWORD_SIGN_IN=recovery-only requires Google or OIDC sign-in.");
    }
    return {};
  }
  if (recoveryUserId === undefined || recoveryUserId.trim().length === 0) {
    throw new Error(
      google === undefined
        ? "OIDC sign-in requires its provider settings and a recovery user ID."
        : "Google sign-in requires client ID, client secret and recovery user ID.",
    );
  }
  const providers = oidcProviders.map((provider) => ({
    ...provider,
    config: { ...provider.config, recoveryUserId },
  }));
  return {
    ...(google === undefined ? {} : { google: { ...google, recoveryUserId } }),
    ...(providers.length === 0 ? {} : { oidcProviders: providers }),
    ...(passwordSignIn === "all" ? {} : { passwordSignIn }),
  };
}
export {
  clientAddressConfiguration,
  resolveClientAddress,
  type ClientAddressConfiguration,
} from "./client-address.ts";
import type {
  AdmissionHeaders,
  AdmissionRequest,
  AdmissionVerifier,
  AdmittedCaller,
  AdmittedSession,
} from "../admission/admission-verifier.ts";
import { AdmissionFailure, UNTRUSTED_ORIGIN_MESSAGE } from "../admission/admission-verifier.ts";
import { failure, RequestFailure, unstorableTextFailure } from "../http/errors.ts";
import {
  betterAuthIssuer,
  deriveSharedCookieDomain,
  validateAuthSecret,
  validateScimBaseURL,
  validHttpBaseURL,
} from "./configuration.ts";

export {
  betterAuthIssuer,
  deriveSharedCookieDomain,
  normalizeSharedCookieDomain,
  hostnameMatchesSharedCookieDomain,
  OCC_BETTER_AUTH_ISSUER_PREFIX,
} from "./configuration.ts";

const LOCAL_PASSWORD_MIN_LENGTH = 12;
const LOCAL_PASSWORD_MAX_LENGTH = 128;
export const OCC_AUTH_COOKIE_PREFIX = "openclaw_occ";
export const OCC_SHARED_AUTH_COOKIE_PREFIX = "openclaw_occ_shared";
export const OCC_SERVICE_KEY_HEADER = "x-api-key";
const SERVICE_KEY_CONFIG = "occ-service";
const serviceKeyVerification = createServiceKeyVerification();
// The createServiceKey schema allows 1 to 32 characters, which Ajv counts in code points.
// Better Auth counts UTF-16 units, so its own cap is twice that: a 32-emoji name is 64 units.
// The schema stays the authority; storage is unbounded text.
export const SERVICE_KEY_NAME_MAX_LENGTH = 32;
const SERVICE_KEY_NAME_MAX_UTF16_UNITS = SERVICE_KEY_NAME_MAX_LENGTH * 2;
type ControllerPlugins = (
  | ReturnType<typeof apiKey>
  | ReturnType<typeof createHumanLogin>["plugin"]
  | ReturnType<typeof createServiceKeyVerification>["plugin"]
  | ReturnType<typeof createPasswordSignOut>
)[];
type ControllerBetterAuth = Auth<BetterAuthOptions & { plugins: ControllerPlugins }>;

export interface ServiceKey {
  readonly id: string;
  readonly servicePrincipalId: string;
  readonly namespaceId?: string;
  readonly name: string;
  readonly expiresAt: string;
}

interface ServiceKeyIssue {
  readonly principal: ServicePrincipal;
  readonly name: string;
  readonly expiresIn?: number;
}

type IssuedServiceKey = ServiceKey & { readonly key: string };

export interface ControllerAuthOptions {
  readonly mode: "development" | "production";
  readonly installationId: string;
  readonly baseURL: string;
  readonly secret: string;
  readonly database?: BetterAuthOptions["database"];
  readonly memoryDatabase?: MemoryDB;
  readonly agentDomain: string;
  /** Shared sessions are the default; native exchange keeps the parent session host-only. */
  readonly sessionMode?: "shared-cookie" | "host-only-exchange";
  readonly humanLogin?: ReturnType<typeof createHumanLogin>;
  /** Trusted proxies whose client-address header keys sign-in admission. */
  readonly clientAddress?: ClientAddressConfiguration;
  /**
   * Whether a user administers the Installation. Once the shared budget is spent, only
   * administrators' passwords (and, with an external provider, the recovery account's) are
   * still checked (slowly). Without it no administrator is.
   */
  readonly passwordAdministrator?: (userId: string) => Promise<boolean>;
  /** Replaces the in-memory failure-counting password admission (both profiles). */
  readonly passwordAdmission?: PasswordSignInAdmission;
  /**
   * Replaces the default admission's slow-lane floors; budgets and slots stay
   * `passwordFailureBudget`. The server leaves it unset; tests shorten the floor cap so
   * paced refusals do not wait the full eight seconds, and observe when floors start.
   */
  readonly passwordSlowLaneFloors?: PasswordSlowLaneFloors;
  /**
   * Hashes and verifies every local password. Default `scryptPasswordHasher`; the server
   * leaves it unset. Tests that do not exercise hashing pass a cheap one built in their own
   * helpers, so fixtures do not spend a full scrypt per account and sign-in.
   */
  readonly passwordHasher?: PasswordHasher;
  /**
   * The password-only profile's known-device account state (see known-device.ts). Without
   * it, and without an external provider, no known-device entries are issued.
   */
  readonly knownDeviceState?: KnownDeviceAccountState;
  /**
   * Password-only sign-in refusal observations. PostgreSQL records successful sign-ins in the
   * State transaction that creates the session.
   */
  readonly passwordSignInAudit?: {
    refused(requestId: string): Promise<void>;
  };
  /** Receives runtime operational events, such as a sign-in lane entering the slow lane. */
  readonly onOperationalEvent?: (event: Readonly<Record<string, unknown>>) => void;
}

/**
 * The logged form of a limited sign-in lane's key: keyed by the auth secret, so a log
 * reader cannot test candidate emails or addresses against it, and truncated. Stable for
 * one secret, so repeated reports about one target correlate.
 */
export function signInLimitKeyHash(secret: string, key: string): string {
  return createHmac("sha256", secret).update(`sign-in-limited\0${key}`).digest("hex").slice(0, 16);
}

export interface PostgresControllerAuthOptions extends Omit<
  ControllerAuthOptions,
  "database" | "memoryDatabase"
> {
  readonly pool: SchemaAuthPoolV1;
  readonly scimSource?: string;
  readonly scimBaseURL?: string;
  readonly scimGroupAllowlist?: ScimGroupAllowlist;
  readonly bindScimGroup?: (unit: PlatformUnitOfWork, groupId: string) => Promise<void>;
  readonly state?: PostgresPlatformState;
  readonly iamDriver?: IAMDriver;
  readonly defaultUserGroupIds?: readonly string[];
  readonly google?: GoogleSignInConfiguration;
  readonly oidc?: OidcSignInConfiguration;
  readonly oidcProviders?: readonly ConfiguredOidcProvider<OidcSignInConfiguration>[];
  /** Guarded profile only: `recovery-only` admits only the recovery account's password. */
  readonly passwordSignIn?: "recovery-only";
  /** Receives nonfatal startup conditions as structured log events. */
  readonly onWarning?: (event: { readonly event: string; readonly message: string }) => void;
  /** Counts an external sign-in callback that matched no pending attempt (not audited). */
  readonly onUnmatchedCallback?: (provider: ExternalProviderName) => void;
}

type PostgresProviderOptions = Pick<
  PostgresControllerAuthOptions,
  "google" | "oidc" | "oidcProviders" | "scimSource"
>;

function postgresOidcProviders({
  google,
  oidc,
  oidcProviders,
  scimSource,
}: PostgresProviderOptions) {
  if (oidc !== undefined && oidcProviders !== undefined) {
    throw new Error("Legacy oidc and oidcProviders options cannot be combined.");
  }
  const configured = oidc === undefined ? oidcProviders : [{ route: "oidc", config: oidc }];
  const providers = validateOidcProviders(configured === undefined ? [] : configured, {
    googleEnabled: google !== undefined,
  });
  if (scimSource !== undefined && providers.some(({ key }) => key !== undefined)) {
    throw new Error("SCIM requires flat OIDC settings and cannot select a named provider.");
  }
  return providers;
}

// A named provider can use the legacy callback. Never bind SCIM by route or list order.
function flatOidc<Config>(providers: readonly ConfiguredOidcProvider<Config>[]) {
  return providers.length === 1 && providers[0]?.key === undefined
    ? providers[0]?.config
    : undefined;
}

export function scimGroupBindingOptions(
  state: PostgresPlatformState,
  installationId: string,
  options: PostgresProviderOptions & Pick<PostgresControllerAuthOptions, "scimGroupAllowlist">,
): Pick<ControllerOptions, "resolveScimGroups"> {
  const { scimSource, scimGroupAllowlist } = options;
  if (!scimSource || !scimGroupAllowlist) {
    return {};
  }
  const oidc = flatOidc(postgresOidcProviders(options));
  if (!oidc) {
    return {};
  }
  return {
    resolveScimGroups: PostgresScimGroups.resolveBindings(
      state,
      installationId,
      scimSource,
      oidcProviderId(oidc),
      scimGroupAllowlist,
    ),
  };
}

export interface AuthenticatedAccount {
  readonly id: string;
  readonly email: string;
  readonly name: string;
}

export type AuthenticatedSession = AdmittedSession;

/** A validated, hashed account that has not been written yet. */
export type PreparedAuthAccount = PreparedPasswordAccount;

export interface ProvisionAuthAccountInput {
  readonly email: string;
  readonly password: string;
  readonly name?: string;
}

/** The administrator account writer requires its authority on the creating State unit. */
export type ProvisionAuthAccount = (
  seed: AuthPrincipalSeed,
  auditEvent: AuditEvent,
  prepared: PreparedAuthAccount,
  external: { readonly providerId: string; readonly subject: string } | undefined,
  authority: {
    readonly holdSession: (unit: PlatformUnitOfWork) => Promise<void>;
    readonly authorize: (unit: PlatformUnitOfWork) => Promise<AuditEvent>;
  },
) => Promise<void>;

export function createPostgresAuthAccountProvisioner({
  state,
  installationId,
}: {
  readonly state: PostgresPlatformState;
  readonly installationId: string;
}): ProvisionAuthAccount {
  const persistence = new PostgresHumanAuthentication(
    state,
    installationId,
    betterAuthIssuer(installationId),
  );
  return async (seed, auditEvent, prepared, external, authority) => {
    if (
      authority === undefined ||
      typeof authority.holdSession !== "function" ||
      typeof authority.authorize !== "function"
    ) {
      throw new ScopeViolationError("Account provisioning requires complete assigning authority.");
    }
    await persistence.provisionPasswordAccount(prepared, seed, auditEvent, external, {
      holdSession: authority.holdSession,
      authorize: async (unit) => {
        const currentAuditEvent = await authority.authorize(unit);
        const current = await state.loadNativeIAMStateInTransaction(unit, installationId);
        validateAuthAccountPrincipalSeed(seed, current, installationId);
        return currentAuditEvent;
      },
    });
  };
}

export {
  AuthAccountRoleInvalidError,
  AuthAccountRoleNotFoundError,
  type AuthPrincipalSeed,
  type AuthPrincipalSeedOptions,
} from "@openclaw-enterprise/iam";

interface NamedOidcAttachment {
  readonly key: string;
  readonly issuer: string;
  readonly clientId: string;
}

export interface NamedOidcSignInProvider {
  readonly key: string;
  readonly route: string;
  readonly label: string;
  readonly authorizationUrl: string;
}

export interface ControllerAuth {
  readonly scim?: {
    readonly configuration: PostgresScimConfiguration;
    readonly users: PostgresScimUsers;
    readonly groups: PostgresScimGroups;
    readonly baseUrl: string;
    readonly memberBaseUrls: readonly string[];
  };
  readonly nativeBrowser?: PostgresHumanAuthentication["nativeBrowser"];
  readonly auth: ControllerBetterAuth;
  readonly issuer: string;
  readonly sessionCookieName: string;
  readonly sharedCookieDomain?: string;
  readonly admissionVerifier: ControllerAdmissionVerifier;
  /** Users this startup's activation left unenrolled (no Principal or not exactly one password). */
  readonly activationSkipped?: readonly string[];
  /** Who may sign in with a password: `recovery-only` only in the guarded profile. */
  readonly passwordSignIn: PasswordSignInPolicy;
  /**
   * Recovery-only password sign-in: enabled accounts, other than the recovery account, with
   * no identity for a configured provider. They cannot sign in until one is attached.
   */
  readonly withoutExternalIdentity?: readonly string[];
  readonly googleEnabled: boolean;
  /** Provider-instance key for Google identities; set only while Google sign-in is configured. */
  readonly googleProviderId?: string;
  googleStart(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  googleCallback(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  googleResult(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  readonly oidcEnabled: boolean;
  /** What the Console needs to offer legacy-route OIDC sign-in; set only when route "oidc" is configured. */
  readonly oidcSignIn?: { readonly label: string; readonly authorizationUrl: string };
  /** Named OIDC providers for /api/auth/providers; set only when named providers are configured. */
  readonly oidcProviders?: readonly NamedOidcSignInProvider[];
  oidcStart(request: FastifyRequest, reply: FastifyReply, providerKey?: string): Promise<void>;
  oidcCallback(request: FastifyRequest, reply: FastifyReply, providerKey?: string): Promise<void>;
  oidcResult(request: FastifyRequest, reply: FastifyReply, providerKey?: string): Promise<void>;
  readAccount?(
    userId: string,
    actor: HumanAuthenticationActor,
  ): Promise<HumanAuthenticationAccount>;
  readAgentAccountNames?(
    namespaceId: string,
    agentId: string,
    actor: HumanAuthenticationActor,
  ): Promise<readonly { principalId: string; displayName: string }[]>;
  attachGoogle?(
    userId: string,
    subject: string,
    actor: HumanAuthenticationActor,
    expectedVersion: number,
  ): Promise<unknown>;
  attachOidc?(
    userId: string,
    subject: string,
    actor: HumanAuthenticationActor,
    expectedVersion: number,
    expectedProvider?: NamedOidcAttachment,
  ): Promise<unknown>;
  changeAccount?(
    userId: string,
    operation: "disable" | "enable" | "revoke",
    actor: HumanAuthenticationActor,
    expectedVersion: number,
  ): Promise<void>;
  readRecovery?(actor: HumanAuthenticationActor): Promise<HumanAuthenticationRecovery>;
  replaceRecovery?(
    userId: string,
    principalId: string,
    expectedCurrentUserId: string,
    actor: HumanAuthenticationActor,
    expectedVersion: number,
  ): Promise<HumanAuthenticationRecovery & { changed: boolean }>;
  enrolAccount?(
    userId: string,
    actor: HumanAuthenticationActor,
  ): Promise<{ principalId: string; version: number; created: boolean }>;
  detachMethod?(
    userId: string,
    methodId: string,
    actor: HumanAuthenticationActor,
    expectedVersion: number,
  ): Promise<{ methodId: string; providerId: string }>;
  /** "guarded" once State-owned human sign-in admission is active. */
  readonly humanProfile: "password" | "guarded";
  prepareAccount(input: ProvisionAuthAccountInput): Promise<PreparedAuthAccount>;
  writePreparedAccount(prepared: PreparedAuthAccount): Promise<AuthenticatedAccount>;
  createAccount(input: ProvisionAuthAccountInput): Promise<AuthenticatedAccount>;
  deleteAccount(account: Pick<AuthenticatedAccount, "id">): Promise<void>;
  principalSeed(
    account: Pick<AuthenticatedAccount, "id">,
    options: AuthPrincipalSeedOptions,
  ): AuthPrincipalSeed;
  signInEmail(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  signOut(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  session(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  resolveSession(request: FastifyRequest): Promise<AuthenticatedSession | undefined>;
  withSessionAuthority<T>(session: AuthenticatedSession, work: () => Promise<T>): Promise<T>;
  holdSession(
    unit: PlatformUnitOfWork,
    session: AuthenticatedSession,
    request: FastifyRequest,
  ): Promise<void>;
  createServiceKey(input: ServiceKeyIssue): Promise<IssuedServiceKey>;
  getServiceKey(id: string): Promise<ServiceKey | undefined>;
  listServiceKeys(
    principal: Pick<ServicePrincipal, "id" | "namespaceId">,
    cursor?: string,
  ): Promise<{ keys: ServiceKey[]; nextCursor?: string }>;
  revokeServiceKey(key: ServiceKey): Promise<void>;
  readonly serviceKeyMutations?: {
    issue(input: ServiceKeyIssue, audit: ServiceKeyAudit): Promise<IssuedServiceKey>;
    revoke(key: ServiceKey, event: AuditEvent): Promise<boolean>;
  };
}

function authHeaders(headers: AdmissionHeaders | FastifyRequest["headers"] | undefined): Headers {
  if (headers instanceof Headers) {
    return new Headers(headers);
  }
  const prepared = new Headers();
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined) {
      continue;
    }
    if (typeof value === "string") {
      prepared.set(name, value);
      continue;
    }
    for (const entry of value) {
      prepared.append(name, entry);
    }
  }
  return prepared;
}

function sessionHeaders(
  headers: AdmissionHeaders | FastifyRequest["headers"],
  cookieName: string,
): Headers {
  const prepared = authHeaders(headers);
  const count = (prepared.get("cookie") ?? "")
    .split(";")
    .filter((cookie) => cookie.slice(0, cookie.indexOf("=")).trim() === cookieName).length;
  if (count > 1) {
    throw new AdmissionFailure(401, "UNAUTHENTICATED", "The session cookie is ambiguous.");
  }
  return prepared;
}

function setAuthHeaders(reply: FastifyReply, headers?: Headers | null): void {
  if (!headers) {
    return;
  }
  const cookies: string[] = [];
  headers.forEach((value, name) => {
    if (name.toLowerCase() === "set-cookie") {
      cookies.push(...splitSetCookieHeader(value));
      return;
    }
    reply.header(name, value);
  });
  if (cookies.length > 0) {
    reply.header("set-cookie", cookies);
  }
}

function authFailure(error: unknown): { readonly status: number; readonly code: string } {
  if (error instanceof AdmissionFailure || error instanceof RequestFailure) {
    return { status: error.status, code: error.code };
  }
  if (error instanceof APIError || (typeof error === "object" && error !== null)) {
    const candidate = error as Record<string, unknown>;
    const status =
      error instanceof APIError ? error.statusCode : (candidate.statusCode ?? candidate.status);
    if (
      typeof status === "number" &&
      Number.isSafeInteger(status) &&
      status >= 400 &&
      status < 500
    ) {
      return {
        status,
        code:
          status === 401
            ? "UNAUTHENTICATED"
            : status === 409
              ? "RESOURCE_CONFLICT"
              : status === 429
                ? "RATE_LIMITED"
                : "FORBIDDEN",
      };
    }
    if (error instanceof APIError) {
      if (
        typeof status === "number" &&
        Number.isSafeInteger(status) &&
        status >= 500 &&
        status < 600
      ) {
        return { status: 503, code: "DEPENDENCY_UNAVAILABLE" };
      }
      return { status: 401, code: "UNAUTHENTICATED" };
    }
  }
  return { status: 503, code: "DEPENDENCY_UNAVAILABLE" };
}

/** Better Auth refused a service-key name's length; the route answers 400, not a 503. */
export class ServiceKeyNameRefused extends Error {
  constructor(cause: unknown) {
    super("The service-key name was refused.", { cause });
    this.name = "ServiceKeyNameRefused";
  }
}

function serviceKeyNameRefusal(error: unknown): boolean {
  const code = (error as { readonly body?: { readonly code?: unknown } } | null)?.body?.code;
  return error instanceof Error && error.name === "APIError" && code === "INVALID_NAME_LENGTH";
}

/** A curated auth endpoint answered 5xx: its database or audit store failed. */
class AuthDependencyUnavailable extends Error {
  constructor(cause?: unknown) {
    super("Authentication dependency unavailable.", cause === undefined ? undefined : { cause });
    this.name = "AuthDependencyUnavailable";
  }
}

/**
 * A rejected password whose denial audit could not be written. The response is 503 (audit
 * outages fail closed), yet admission still counts it as a credential failure.
 */
class DenialAuditUnavailable extends Error {
  constructor(cause: unknown) {
    super("The sign-in denial could not be audited.", { cause });
    this.name = "DenialAuditUnavailable";
  }
}

// Only account disablement and provider unavailability have specific Console reasons.
// Other callback failures use the generic rejection or unavailable response.
const callbackReasons: Readonly<Record<(typeof CALLBACK_DENIALS)[number], string>> = {
  ACCOUNT_DISABLED: "account-disabled",
  PROVIDER_UNAVAILABLE: "provider-unavailable",
};

/** An audited callback refusal whose Console reason the callback redirect carries. */
class CallbackRefusal extends AdmissionFailure {
  readonly consoleReason: string;
  constructor(consoleReason: string) {
    super(401, "UNAUTHENTICATED", "Authentication was not accepted.");
    this.consoleReason = consoleReason;
  }
}

async function callbackRefusal(response: Response): Promise<CallbackRefusal | undefined> {
  try {
    const body = (await response.json()) as { readonly code?: unknown } | null;
    const code = CALLBACK_DENIALS.find((denial) => denial === body?.code);
    return code === undefined ? undefined : new CallbackRefusal(callbackReasons[code]);
  } catch {
    return undefined;
  }
}

async function deniedWithoutAudit(response: Response): Promise<boolean> {
  try {
    const body = (await response.json()) as { readonly code?: unknown } | null;
    return body?.code === PASSWORD_DENIAL_AUDIT_UNAVAILABLE;
  } catch {
    return false;
  }
}

// Credential rejections spend the password budget; dependency failures do not, except a
// rejection whose denial audit failed.
function countsAsSignInFailure(error: unknown): boolean {
  if (error instanceof DenialAuditUnavailable) {
    return true;
  }
  const { status } = authFailure(error);
  return status >= 400 && status < 500;
}

function authBody(request: FastifyRequest): Record<string, unknown> {
  return typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)
    ? (request.body as Record<string, unknown>)
    : {};
}

function ensureEmailPassword(input: Record<string, unknown>): { email: string; password: string } {
  const { email, password } = input;
  if (!isNonEmptyString(email) || !isNonEmptyString(password)) {
    throw new AdmissionFailure(401, "UNAUTHENTICATED", "Email and password are required.");
  }
  return { email, password };
}

function untrustedOrigin(): AdmissionFailure {
  return new AdmissionFailure(
    403,
    "FORBIDDEN",
    "The browser origin is not trusted.",
    "untrusted_origin",
  );
}

function requireTrustedBrowserOrigin(request: FastifyRequest, expectedOrigin: string): void {
  const origin = request.headers.origin;
  if (Array.isArray(origin)) {
    throw untrustedOrigin();
  }
  if (origin !== undefined) {
    if (origin !== expectedOrigin) {
      throw untrustedOrigin();
    }
    return;
  }

  if (request.headers["sec-fetch-site"] === "cross-site") {
    throw untrustedOrigin();
  }
}

/**
 * Applies the optional x-occ-session-key header to a resolved cookie session.
 * Absent keeps the cookie-only contract; a malformed, duplicated or foreign key
 * rejects instead of acting on whichever session the shared cookie now carries.
 */
function requireSessionKey(headers: Headers, secret: string, sessionId: string | undefined): void {
  const key = sessionKeyHeader(headers);
  if (key === undefined) {
    return;
  }
  if (key === null || (sessionId !== undefined && !sessionKeyMatches(secret, sessionId, key))) {
    throw new AdmissionFailure(401, "UNAUTHENTICATED", "The session key does not match.");
  }
}

function responseSessionId(response: unknown): string | undefined {
  const session =
    typeof response === "object" && response !== null
      ? (response as { readonly session?: unknown }).session
      : undefined;
  const id =
    typeof session === "object" && session !== null
      ? (session as Record<string, unknown>).id
      : undefined;
  return isNonEmptyString(id) ? id : undefined;
}

function requireSessionMutationOrigin(headers: Headers, expectedOrigin: string): void {
  const fetchSite = headers.get("sec-fetch-site");
  if (
    headers.get("origin") !== expectedOrigin ||
    (fetchSite !== null && fetchSite !== "same-origin")
  ) {
    throw untrustedOrigin();
  }
}

function preparedId(
  context: { generateId(options: { model: "user" | "account" }): string | false },
  model: "user" | "account",
): string {
  const generated = context.generateId({ model });
  return typeof generated === "string" && generated.length > 0 ? generated : randomUUID();
}

function accountName(input: ProvisionAuthAccountInput): string {
  return input.name?.trim() || input.email.trim();
}

function safeSessionResponse(
  response: unknown,
  secret: string,
): {
  readonly authenticated: true;
  readonly sessionKey: string;
  readonly user: { readonly id: string; readonly email: string; readonly name: string };
} | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const { session, user } = response as { readonly session?: unknown; readonly user?: unknown };
  if (
    typeof session !== "object" ||
    session === null ||
    typeof user !== "object" ||
    user === null
  ) {
    return null;
  }
  const { id: sessionKey } = session as Record<string, unknown>;
  const { id, email, name } = user as Record<string, unknown>;
  if (
    !isNonEmptyString(sessionKey) ||
    !isNonEmptyString(id) ||
    !isNonEmptyString(email) ||
    !isNonEmptyString(name)
  ) {
    return null;
  }
  return {
    authenticated: true,
    sessionKey: sessionBindingKey(secret, sessionKey),
    user: { id, email, name },
  };
}

function safeAuthenticatedSession(
  response: unknown,
  includeAccountProfile = false,
): AuthenticatedSession | undefined {
  if (typeof response !== "object" || response === null) {
    return undefined;
  }
  const { session, user } = response as { readonly session?: unknown; readonly user?: unknown };
  if (
    typeof session !== "object" ||
    session === null ||
    typeof user !== "object" ||
    user === null
  ) {
    return undefined;
  }
  const { id, expiresAt } = session as Record<string, unknown>;
  const { id: userId, name, email, emailVerified } = user as Record<string, unknown>;
  if (!isNonEmptyString(id) || !isNonEmptyString(userId)) {
    return undefined;
  }
  const expiry =
    expiresAt instanceof Date
      ? expiresAt
      : typeof expiresAt === "string"
        ? new Date(expiresAt)
        : undefined;
  if (expiry === undefined || Number.isNaN(expiry.getTime())) {
    return undefined;
  }
  return {
    id,
    userId,
    expiresAt: expiry.toISOString(),
    ...(includeAccountProfile &&
      typeof name === "string" &&
      typeof email === "string" &&
      typeof emailVerified === "boolean" && { accountProfile: { name, email, emailVerified } }),
  };
}

/** What an auth endpoint says when it fails: `refused` for a refusal, `action` names it. */
interface AuthEndpointFailure {
  /** The one answer to every refusal, so it says nothing about the account or the factor. */
  readonly refused: string;
  /** Names the operation in the outage answer, for example "Sign-in". */
  readonly action: string;
}

function waitDuration(seconds: number): string {
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

// The status already tells a rate limit and an outage apart from a refusal, and Retry-After
// already carries the wait, so these answers reveal nothing the refusal hides.
function authFailureMessage(error: unknown, status: number, failure: AuthEndpointFailure): string {
  // A malformed request names its offending field, as on every API route. Every caller
  // checks the Origin before it reads any credential, so naming the refused Origin
  // reveals nothing about the session or password; keep it that way, because the
  // endpoint's own message would misdirect a CLI user.
  if (error instanceof RequestFailure) {
    return error.message;
  }
  if (error instanceof AdmissionFailure && error.reason === "untrusted_origin") {
    return UNTRUSTED_ORIGIN_MESSAGE;
  }
  if (status === 429) {
    // Only the password limiter sets a wait; the external sign-in budgets refill each minute.
    return error instanceof SignInRateLimited
      ? `Too many attempts. Wait ${waitDuration(error.retryAfterSeconds)}, then try again.`
      : "Too many attempts. Wait a minute, then try again.";
  }
  if (status === 503) {
    return `${failure.action} is temporarily unavailable. Try again shortly. If it continues, ask an operator to check the API logs.`;
  }
  return failure.refused;
}

/**
 * The request an auth library call serves, for its log lines: never the path or query. Reading
 * it never throws, so logging cannot change an answer.
 */
function authLogRequest(request: FastifyRequest): AuthLogRequest | undefined {
  try {
    const route = request.routeOptions.url;
    return {
      requestId: request.id,
      method: request.method,
      ...(route === undefined ? {} : { route }),
    };
  } catch {
    return undefined;
  }
}

// The curated endpoints runPrivateEndpoint calls, as log operations.
function privateEndpointOperation(path: string): AuthLibraryOperation {
  if (path === "/oce/password") {
    return "sign-in-password";
  }
  if (path === "/oce/sign-out") {
    return "sign-out";
  }
  if (path.endsWith("/callback")) {
    return "provider-callback";
  }
  return path.endsWith("/result") ? "provider-result" : "provider-start";
}

const commitOutcomeUnknownRequests = new WeakSet<FastifyRequest>();

/** Whether an auth endpoint answered 503 after an uncertain PostgreSQL commit outcome. */
export function isAuthCommitOutcomeUnknown(request: FastifyRequest): boolean {
  return commitOutcomeUnknownRequests.has(request);
}

function isCommitOutcomeUnknown(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    if (current instanceof PostgresCommitOutcomeUnknownError) {
      return true;
    }
    seen.add(current);
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}

async function sendAuthEndpoint(
  operation: AuthLibraryOperation,
  request: FastifyRequest,
  reply: FastifyReply,
  run: () => Promise<{
    readonly response?: unknown;
    readonly headers?: Headers | null;
    readonly status?: number;
  } | null>,
  data: (response: unknown) => unknown,
  failureText: AuthEndpointFailure,
): Promise<void> {
  try {
    const result = await withAuthLogContext(operation, authLogRequest(request), run);
    setAuthHeaders(reply, result?.headers);
    reply.status(result?.status ?? 200).send({
      data: data(result?.response ?? null),
      meta: { requestId: request.id },
    });
  } catch (error) {
    if (isCommitOutcomeUnknown(error)) {
      commitOutcomeUnknownRequests.add(request);
      try {
        const operationId =
          (request.routeOptions?.schema as { readonly operationId?: string } | undefined)
            ?.operationId ?? operation;
        request.log.error({
          event: "http.commit_outcome_unknown",
          requestId: request.id,
          operationId,
          code: "COMMIT_OUTCOME_UNKNOWN",
        });
      } catch {
        // A failed diagnostic must never replace the 503 response.
      }
      reply.status(503).send({
        error: {
          code: "DEPENDENCY_UNAVAILABLE",
          message:
            "The operation outcome is unknown. Do not retry automatically; inspect current state before a deliberate new action.",
        },
        meta: { requestId: request.id },
      });
      return;
    }
    const failure = authFailure(error);
    if (error instanceof SignInRateLimited) {
      reply.header("retry-after", String(error.retryAfterSeconds));
    }
    reply.status(failure.status).send({
      error: {
        code: failure.code,
        message: authFailureMessage(error, failure.status, failureText),
      },
      meta: { requestId: request.id },
    });
  }
}

async function createOccAuthDatabase(
  pool: SchemaAuthPoolV1,
): Promise<NonNullable<BetterAuthOptions["database"]>> {
  const { database, schema } = await createPostgresAuthBinding(pool);
  const { drizzleAdapter } = await import("better-auth/adapters/drizzle");
  return drizzleAdapter(database, {
    provider: "pg",
    schema,
    camelCase: true,
    transaction: true,
  } satisfies SchemaAuthAdapterOptionsV1);
}

export class ControllerAdmissionVerifier implements AdmissionVerifier {
  readonly #auth: ControllerBetterAuth;
  readonly #installationId: string;
  readonly #issuer: string;
  readonly #sessionCookieName: string;
  readonly #secret: string;
  readonly #browserOrigin: string;

  constructor(
    auth: ControllerBetterAuth,
    installationId: string,
    cookieName: string,
    secret: string,
    browserOrigin: string,
  ) {
    this.#auth = auth;
    this.#secret = secret;
    this.#sessionCookieName = cookieName;
    this.#browserOrigin = browserOrigin;
    this.#installationId = installationId;
    this.#issuer = betterAuthIssuer(installationId);
  }

  async verifyControllerRequest(request: AdmissionRequest): Promise<AdmittedCaller> {
    const headers = authHeaders(request.headers);
    if (
      request.authorizationHeader === undefined &&
      !headers.has(OCC_SERVICE_KEY_HEADER) &&
      headers.has("cookie") &&
      !["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase())
    ) {
      requireSessionMutationOrigin(headers, this.#browserOrigin);
    }
    return this.verify(request);
  }

  async verify(request: AdmissionRequest): Promise<AdmittedCaller> {
    if (request.authorizationHeader !== undefined) {
      throw new AdmissionFailure(
        401,
        "UNAUTHENTICATED",
        "Controller API bearer authentication is disabled.",
        "authorization_header",
      );
    }
    if (request.requestedScope.installationId !== this.#installationId) {
      throw new AdmissionFailure(403, "FORBIDDEN", "The admitted Installation does not match.");
    }

    const headers = authHeaders(request.headers);
    const logRequest: AuthLogRequest = {
      requestId: request.requestId,
      method: request.method,
      ...(request.route === undefined ? {} : { route: request.route }),
    };
    // An explicitly supplied key never falls back to a potentially more privileged cookie.
    if (headers.has(OCC_SERVICE_KEY_HEADER)) {
      const result = await withAuthLogContext("verify-api-key", logRequest, () =>
        serviceKeyVerification.verify(() =>
          this.#auth.api.verifyApiKey({
            body: { key: headers.get(OCC_SERVICE_KEY_HEADER)!, configId: SERVICE_KEY_CONFIG },
          }),
        ),
      );
      if (!result.valid || !result.key) {
        throw new AdmissionFailure(401, "UNAUTHENTICATED", "A valid service API key is required.");
      }
      const key = serviceKeyDetails(result.key, this.#installationId);
      if (!key) {
        throw new AdmissionFailure(401, "UNAUTHENTICATED", "A valid service API key is required.");
      }
      return {
        externalIdentity: {
          issuer: `${this.#issuer}:service-key`,
          subject: key.servicePrincipalId,
        },
        admittedScope: {
          installationId: this.#installationId,
          ...(key.namespaceId === undefined ? {} : { namespaceId: key.namespaceId }),
        },
        decisionId: `adm_${randomUUID()}`,
        method: "api_key",
        serviceKeyId: key.id,
      };
    }

    const session = await withAuthLogContext("verify-session", logRequest, () =>
      this.#auth.api.getSession({
        headers: sessionHeaders(headers, this.#sessionCookieName),
        query: { disableCookieCache: true, disableRefresh: true },
        asResponse: false,
        returnHeaders: true,
      }),
    );
    const response = session && "response" in session ? session.response : session;
    const authenticatedSession = safeAuthenticatedSession(response, request.includeAccountProfile);
    if (authenticatedSession === undefined) {
      throw new AdmissionFailure(401, "UNAUTHENTICATED", "A valid controller session is required.");
    }
    requireSessionKey(headers, this.#secret, authenticatedSession.id);

    return {
      externalIdentity: { issuer: this.#issuer, subject: authenticatedSession.userId },
      admittedScope: {
        installationId: this.#installationId,
        ...(request.requestedScope.namespaceId === undefined
          ? {}
          : { namespaceId: request.requestedScope.namespaceId }),
      },
      decisionId: `adm_${randomUUID()}`,
      method: "session" as const,
      session: authenticatedSession,
    };
  }
}

function serviceKeyDetails(
  key: Pick<ApiKey, "id" | "configId" | "referenceId" | "metadata" | "name" | "expiresAt">,
  installationId: string,
): ServiceKey | undefined {
  const metadata = key.metadata as Record<string, unknown> | null;
  if (
    key.configId !== SERVICE_KEY_CONFIG ||
    !isNonEmptyString(key.referenceId) ||
    metadata?.installationId !== installationId ||
    (metadata.namespaceId !== undefined && !isNonEmptyString(metadata.namespaceId)) ||
    !isNonEmptyString(key.name) ||
    !key.expiresAt
  ) {
    return undefined;
  }
  return {
    id: key.id,
    servicePrincipalId: key.referenceId,
    ...(metadata.namespaceId === undefined ? {} : { namespaceId: metadata.namespaceId as string }),
    name: key.name,
    expiresAt: new Date(key.expiresAt).toISOString(),
  };
}

/** Bootstrap-only registration; routine issuance never accepts supplied key material. */
export async function registerBootstrapServiceKey(
  options: PostgresControllerAuthOptions,
  principal: ServicePrincipal,
  key: string,
): Promise<ServiceKey> {
  if (!/^occ_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(key)) {
    throw new Error(
      "Bootstrap service key must encode 32 random bytes as unpadded base64url with occ_ prefix.",
    );
  }
  const auth = controllerAuth(
    { ...options, database: await createOccAuthDatabase(options.pool) },
    key,
  );
  const { key: _plaintext, ...registered } = await auth.createServiceKey({
    principal,
    name: "bootstrap-admin",
  });
  return registered;
}

export function createControllerAuth(options: ControllerAuthOptions): ControllerAuth {
  return controllerAuth(options);
}

function controllerAuth(
  options: ControllerAuthOptions & {
    readonly passwordSessions?: ReturnType<typeof createPasswordSessions>;
    readonly serviceKeyState?: PostgresPlatformState;
  },
  bootstrapKey?: string,
): ControllerAuth {
  if (options.mode !== "development" && options.mode !== "production") {
    throw new Error("Controller auth requires an explicit runtime mode.");
  }
  validateAuthSecret(options.secret);
  if (!validHttpBaseURL(options.baseURL)) {
    throw new Error("OCC_AUTH_BASE_URL must be an absolute HTTP origin URL.");
  }

  const expectedBrowserOrigin = new URL(options.baseURL).origin;
  const sessionMode = options.sessionMode ?? "shared-cookie";
  if (sessionMode !== "shared-cookie" && sessionMode !== "host-only-exchange") {
    throw new Error("Session mode must be shared-cookie or host-only-exchange.");
  }
  const derivedCookieDomain = deriveSharedCookieDomain(options.baseURL, options.agentDomain);
  const hostBoundSession = sessionMode === "host-only-exchange";
  const sharedCookieDomain = hostBoundSession ? undefined : derivedCookieDomain;
  const humanLogin = options.humanLogin;
  const passwordSessions = options.passwordSessions;
  const serviceKeyMutations =
    options.serviceKeyState === undefined
      ? undefined
      : createServiceKeyMutations(
          options.serviceKeyState,
          options.installationId,
          SERVICE_KEY_CONFIG,
        );
  const oidcEnabled = (humanLogin?.oidcProviders.length ?? 0) > 0;
  if (hostBoundSession && (!oidcEnabled || humanLogin?.googleProviderId !== undefined)) {
    throw new Error("Host-only exchange requires guarded OIDC sign-in without Google.");
  }
  const cookiePrefix = hostBoundSession ? OCC_AUTH_COOKIE_PREFIX : OCC_SHARED_AUTH_COOKIE_PREFIX;
  const sessionCookieName = `${hostBoundSession ? "__Host-" : "__Secure-"}${cookiePrefix}.session_token`;
  const issuer = betterAuthIssuer(options.installationId);
  const withSessionAuthority = sessionAuthority();
  if (
    (humanLogin !== undefined ||
      passwordSessions !== undefined ||
      serviceKeyMutations !== undefined) &&
    typeof options.database !== "function"
  ) {
    throw new Error("The human authentication profile requires its guarded State adapter.");
  }
  const humanDatabase =
    typeof options.database === "function"
      ? (humanLogin?.database(options.database) ??
        passwordSessions?.database(options.database) ??
        options.database)
      : options.database;
  const database =
    serviceKeyMutations !== undefined && typeof humanDatabase === "function"
      ? serviceKeyMutations.database(humanDatabase)
      : humanDatabase;
  const passwordHasher = options.passwordHasher ?? scryptPasswordHasher;
  const auth = betterAuth<BetterAuthOptions & { plugins: ControllerPlugins }>({
    appName: "OpenClaw Control Plane",
    baseURL: options.baseURL,
    basePath: "/auth",
    secret: options.secret,
    database:
      database ??
      memoryAdapter(
        options.memoryDatabase ?? {
          user: [],
          session: [],
          account: [],
          verification: [],
          apikey: [],
        },
      ),
    ...(humanLogin === undefined
      ? {
          // Credential refusals are Better Auth warnings with no request or account; the
          // sign-in audit records them instead. Errors go to the structured log when there
          // is one (a refused API key as one informational line), else to the console.
          logger: {
            level: "error",
            ...(options.onOperationalEvent === undefined
              ? {}
              : { log: authLibraryLog(options.onOperationalEvent) }),
          },
          // As in the guarded profile, so the router never prints an unclassified exception to
          // the console. Nothing on this profile calls the router today, so it changes no response.
          onAPIError: { throw: true },
        }
      : {
          session: {
            expiresIn: 8 * 60 * 60,
            disableSessionRefresh: true,
            cookieCache: { enabled: false },
          },
          logger: { disabled: true },
          // Better Call logs an unclassified exception to the console even when the auth
          // logger is disabled, and since Better Auth 1.7.9 `onAPIError.onError` can only
          // observe it. Throwing leaves the router without logging; runPrivateEndpoint owns
          // the error, logs it as one structured line and answers it as a dependency failure.
          onAPIError: { throw: true },
        }),
    ...(bootstrapKey === undefined
      ? {}
      : { logger: { disabled: true }, onAPIError: { throw: true } }),
    plugins: [
      ...(humanLogin === undefined
        ? [createPasswordSignOut(passwordSessions?.revoke)]
        : [humanLogin.plugin]),
      apiKey({
        configId: SERVICE_KEY_CONFIG,
        ...(bootstrapKey === undefined ? {} : { customKeyGenerator: async () => bootstrapKey }),
        defaultPrefix: "occ_",
        enableMetadata: true,
        enableSessionForAPIKeys: false,
        requireName: true,
        maximumNameLength: SERVICE_KEY_NAME_MAX_UTF16_UNITS,
        rateLimit: { enabled: false },
        keyExpiration: { defaultExpiresIn: 30 * 24 * 60 * 60 },
      }),
      serviceKeyVerification.plugin,
    ],
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: false,
      minPasswordLength: LOCAL_PASSWORD_MIN_LENGTH,
      maxPasswordLength: LOCAL_PASSWORD_MAX_LENGTH,
      password: {
        hash: (password) => passwordHasher.hash(password),
        verify: (input) => passwordHasher.verify(input),
      },
    },
    trustedOrigins: [options.baseURL],
    rateLimit: { enabled: humanLogin === undefined },
    advanced: {
      ...(humanLogin === undefined ? {} : { ipAddress: { ipAddressHeaders: ["x-occ-client-ip"] } }),
      cookiePrefix,
      ...(hostBoundSession
        ? {
            // Better Auth otherwise prepends __Secure- even to an explicit __Host- name.
            useSecureCookies: false,
            cookies: { session_token: { name: sessionCookieName } },
          }
        : {
            useSecureCookies: true,
            crossSubDomainCookies: { enabled: true, domain: derivedCookieDomain },
          }),
      defaultCookieAttributes: {
        httpOnly: true,
        path: "/",
        sameSite: "lax",
        secure: true,
      },
    },
  });
  const api = auth.api;
  // The known-device cookie is host-only (__Host-) whenever the origin is HTTPS. With an
  // external provider its name follows the curated endpoints that issue it.
  const knownDeviceSecure = humanLogin?.knownDeviceSecure ?? true;
  // What a known-device entry is bound to: with an external provider, the guarded account
  // state (versions and enabled state); otherwise the composition's password state. Without
  // either, no entry is issued.
  const knownDeviceState: KnownDeviceAccountState =
    humanLogin?.knownDeviceState ?? options.knownDeviceState ?? (async () => undefined);
  // Bound fresh proof reads before account access. Signed keys constrain resources only;
  // a refused or failed proof retains those constraints on the ordinary shared lane.
  const knownDeviceReads = keyedAdmission(
    { perMinute: 30, concurrent: 2 },
    { perMinute: 600, concurrent: passwordFailureBudget.slow.evaluating },
  );
  // Failure-counting admission for password sign-in in both profiles, keyed on email (or a
  // known device) and, behind a trusted proxy, client address. Reserved accounts are slowed,
  // never refused (see admission.ts).
  const passwordAdmission =
    options.passwordAdmission ??
    passwordFailureAdmission({
      ...passwordFailureBudget,
      ...(options.passwordSlowLaneFloors === undefined
        ? {}
        : { slow: { ...passwordFailureBudget.slow, ...options.passwordSlowLaneFloors } }),
      countsAsFailure: countsAsSignInFailure,
      ...(options.onOperationalEvent === undefined
        ? {}
        : {
            onLimited: ({ lane, key }) =>
              options.onOperationalEvent!({
                event: "authentication.sign-in-limited",
                lane,
                ...(key === undefined ? {} : { keyHash: signInLimitKeyHash(options.secret, key) }),
              }),
          }),
      // Timing differences here are hidden by the slow lane's floor. Lookup failures
      // propagate, so an outage is 503 rather than a refusal.
      async isReserved(email) {
        // Invalid spellings must not select a reserved account through storage normalization.
        if (unstorableTextFailure("body", email) !== undefined) {
          return false;
        }
        if (humanLogin !== undefined) {
          // The recovery account is the documented way in when a provider is down, so
          // strangers spending its email can slow it but never refuse it.
          if (await humanLogin.isRecoveryEmail(email)) {
            return true;
          }
          // Recovery-only: every other password is refused unread, reserved or not.
          if (humanLogin.passwordSignIn === "recovery-only") {
            return false;
          }
        }
        if (options.passwordAdministrator === undefined) {
          return false;
        }
        const found = await (await auth.$context).internalAdapter.findUserByEmail(email);
        return found !== null && (await options.passwordAdministrator(found.user.id));
      },
    });

  /** Validates and hashes a new password account without writing it. */
  async function prepareAccount(input: ProvisionAuthAccountInput): Promise<PreparedAuthAccount> {
    const email = input.email.trim().toLowerCase();
    const password = input.password;
    if (!isNonEmptyString(email) || !isNonEmptyString(password)) {
      throw new Error("Account creation requires email and password.");
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      throw APIError.from("BAD_REQUEST", {
        code: "INVALID_EMAIL",
        message: "Email must be a valid address.",
      });
    }
    const context = await auth.$context;
    if (password.length < context.password.config.minPasswordLength) {
      throw APIError.from("BAD_REQUEST", {
        code: "PASSWORD_TOO_SHORT",
        message: "Password is too short.",
      });
    }
    if (password.length > context.password.config.maxPasswordLength) {
      throw APIError.from("BAD_REQUEST", {
        code: "PASSWORD_TOO_LONG",
        message: "Password is too long.",
      });
    }
    const existing = await context.internalAdapter.findUserByEmail(email);
    if (existing?.user) {
      await context.password.hash(password);
      throw APIError.fromStatus("CONFLICT", {
        code: "USER_ALREADY_EXISTS",
        message: "The requested account already exists.",
      });
    }
    return Object.freeze({
      id: preparedId(context, "user"),
      emailVerified: true,
      email,
      name: accountName({ ...input, email }),
      passwordHash: await context.password.hash(password),
      credentialId: preparedId(context, "account"),
    });
  }

  /** Writes a prepared account through Better Auth, for compositions without original State. */
  async function writePreparedAccount(
    prepared: PreparedAuthAccount,
  ): Promise<AuthenticatedAccount> {
    const context = await auth.$context;
    const created = await context.adapter.create<
      Record<string, unknown>,
      { id: string; email: string; name: string }
    >({
      model: "user",
      data: {
        id: prepared.id,
        email: prepared.email,
        name: prepared.name,
        emailVerified: prepared.emailVerified,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      forceAllowId: true,
    });
    try {
      await context.adapter.create({
        model: "account",
        data: {
          id: prepared.credentialId,
          userId: prepared.id,
          providerId: "credential",
          accountId: prepared.id,
          password: prepared.passwordHash,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        forceAllowId: true,
      });
    } catch (error) {
      await context.internalAdapter.deleteUser(prepared.id).catch(() => {});
      throw error;
    }
    return Object.freeze({ id: created.id, email: created.email, name: created.name });
  }

  async function createAccount(input: ProvisionAuthAccountInput): Promise<AuthenticatedAccount> {
    const prepared = await prepareAccount(input);
    const context = await auth.$context;
    const created = await context.internalAdapter.createUser(
      { email: prepared.email, name: prepared.name, emailVerified: prepared.emailVerified },
      { method: "admin" },
    );
    try {
      await context.internalAdapter.linkAccount({
        userId: created.id,
        providerId: "credential",
        accountId: created.id,
        password: prepared.passwordHash,
      });
    } catch (error) {
      await context.internalAdapter.deleteUser(created.id).catch(() => {});
      throw error;
    }
    return Object.freeze({
      id: created.id,
      email: created.email,
      name: created.name,
    });
  }

  async function deleteAccount(account: Pick<AuthenticatedAccount, "id">): Promise<void> {
    const context = await auth.$context;
    await context.internalAdapter.deleteUser(account.id);
  }

  function clientAddressOf(request: FastifyRequest): string {
    return resolveClientAddress(
      options.clientAddress,
      request.ip,
      options.clientAddress === undefined
        ? undefined
        : request.headers[options.clientAddress.header],
    );
  }

  async function runPrivateEndpoint(
    request: FastifyRequest,
    path: string,
    body?: Record<string, unknown>,
  ) {
    const url = new URL(`/auth${path}`, options.baseURL);
    if (request.method === "GET") {
      url.search = new URL(request.url, options.baseURL).search;
    }
    const headers = authHeaders(request.headers);
    headers.set("host", new URL(options.baseURL).host);
    // Sign-in admission keys on this value; Better Auth reads only this address header.
    headers.set("x-occ-client-ip", clientAddressOf(request));
    // Password sign-in keeps the established browser/CLI origin contract; sign-out already
    // required the exact browser Origin before reaching this point.
    if (!headers.has("origin") && path === "/oce/password") {
      headers.set("origin", expectedBrowserOrigin);
    }
    if (body !== undefined) {
      headers.set("content-type", "application/json");
    }
    const authRequest = new Request(url, {
      method: request.method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let response: Response;
    try {
      response = await withAuthLogContext(
        privateEndpointOperation(path),
        authLogRequest(request),
        () => auth.handler(authRequest),
      );
    } catch (error) {
      // Better Auth answers its own APIErrors; it throws only an error it cannot classify
      // (onAPIError.throw), such as a database or audit failure. Its message may hold
      // dependency detail, so only the operation and its code or class name are logged.
      try {
        withAuthLogContext(privateEndpointOperation(path), authLogRequest(request), () =>
          options.onOperationalEvent?.(authLibraryFailureEvent(error)),
        );
      } catch {
        // Logging never changes the answer.
      }
      throw new AuthDependencyUnavailable(error);
    }
    if (!response.ok) {
      if (response.status === 429) {
        throw APIError.fromStatus("TOO_MANY_REQUESTS", {
          message: "Authentication rate limit exceeded.",
        });
      }
      if (response.status >= 500) {
        const failure = new AuthDependencyUnavailable();
        // The curated password endpoint marks a rejection whose denial audit failed; the
        // response stays 503, but the guess spends budget as in the password-only profile.
        if (path === "/oce/password" && (await deniedWithoutAudit(response))) {
          throw new DenialAuditUnavailable(failure);
        }
        throw failure;
      }
      const refusal = path.endsWith("/callback") ? await callbackRefusal(response) : undefined;
      throw (
        refusal ?? new AdmissionFailure(401, "UNAUTHENTICATED", "Authentication was not accepted.")
      );
    }
    return { response: await response.json(), headers: response.headers, status: response.status };
  }

  interface ExternalSignInRoutes {
    start(request: FastifyRequest, reply: FastifyReply): Promise<void>;
    callback(request: FastifyRequest, reply: FastifyReply): Promise<void>;
    result(request: FastifyRequest, reply: FastifyReply): Promise<void>;
  }

  // Browser endpoints for one external provider; its absence is a 403 (start/result) or
  // the console error redirect (callback), as before.
  function externalProviderRoutes(
    route: string,
    label: string,
    configured: boolean,
  ): ExternalSignInRoutes {
    return {
      async start(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        await sendAuthEndpoint(
          "provider-start",
          request,
          reply,
          () => {
            if (!configured) {
              throw new AdmissionFailure(403, "FORBIDDEN", `${label} sign-in is unavailable.`);
            }
            // Sets the browser-binding cookie, so it takes the same exact-Origin and
            // Sec-Fetch-Site guard as sign-out and the result exchange.
            requireSessionMutationOrigin(authHeaders(request.headers), expectedBrowserOrigin);
            return runPrivateEndpoint(request, `/oce/providers/${route}/start`);
          },
          (value) => value,
          { refused: `${label} sign-in could not be started.`, action: `${label} sign-in` },
        );
      },
      async callback(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        reply.header("cache-control", "no-store");
        reply.header("referrer-policy", "no-referrer");
        try {
          if (!configured) {
            throw new Error(`${label} sign-in unavailable.`);
          }
          const result = await runPrivateEndpoint(request, `/oce/providers/${route}/callback`);
          setAuthHeaders(reply, result.headers);
          reply.redirect("/console/");
        } catch (error) {
          // A refusal keeps its reason. A callback that failed inside OCE (its database or
          // audit store) is an outage, not a refusal of this identity. Every other refusal,
          // including a provider this API does not configure, stays generic.
          const reason =
            error instanceof CallbackRefusal
              ? error.consoleReason
              : error instanceof AuthDependencyUnavailable
                ? "unavailable"
                : undefined;
          reply.redirect(
            reason === undefined
              ? `/console/?authError=${route}`
              : `/console/?authError=${route}&authReason=${reason}`,
          );
        }
      },
      async result(request: FastifyRequest, reply: FastifyReply): Promise<void> {
        reply.header("cache-control", "no-store");
        await sendAuthEndpoint(
          "provider-result",
          request,
          reply,
          () => {
            if (!configured) {
              throw new AdmissionFailure(403, "FORBIDDEN", `${label} sign-in is unavailable.`);
            }
            // Reads the session cookie, so it takes the same exact-Origin guard as sign-out.
            requireSessionMutationOrigin(authHeaders(request.headers), expectedBrowserOrigin);
            return runPrivateEndpoint(request, `/oce/providers/${route}/result`, authBody(request));
          },
          (value) => {
            const sessionKey = (value as { readonly sessionKey?: unknown } | null)?.sessionKey;
            return { sessionKey: isNonEmptyString(sessionKey) ? sessionKey : null };
          },
          { refused: `${label} sign-in could not be confirmed.`, action: `${label} sign-in` },
        );
      },
    };
  }
  const googleRoutes = externalProviderRoutes(
    "google",
    "Google",
    humanLogin?.googleProviderId !== undefined,
  );
  const oidcRoutesByRoute = new Map<string, ExternalSignInRoutes>(
    (humanLogin?.oidcProviders ?? []).map((provider) => [
      provider.route,
      externalProviderRoutes(provider.route, "OIDC", true),
    ]),
  );
  function resolveOidcRoutes(providerKey?: string): ExternalSignInRoutes {
    if (providerKey !== undefined && !OIDC_PROVIDER_KEY_PATTERN.test(providerKey)) {
      return externalProviderRoutes("oidc", "OIDC", false);
    }
    const route = providerKey === undefined ? "oidc" : `oidc/${providerKey}`;
    return oidcRoutesByRoute.get(route) ?? externalProviderRoutes(route, "OIDC", false);
  }
  const legacyOidc = humanLogin?.oidcProviders.find((provider) => provider.route === "oidc");
  const namedOidcProviders: readonly NamedOidcSignInProvider[] = (humanLogin?.oidcProviders ?? [])
    .filter(
      (provider): provider is typeof provider & { readonly key: string } =>
        provider.key !== undefined,
    )
    .map(({ key, route, label, authorizationUrl }) => ({
      key,
      route,
      label,
      authorizationUrl,
    }));

  async function signInEmail(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await sendAuthEndpoint(
      "sign-in-password",
      request,
      reply,
      async () => {
        // Better Auth server API calls skip origin middleware without a Request context.
        requireTrustedBrowserOrigin(request, expectedBrowserOrigin);
        const input = authBody(request);
        const body = ensureEmailPassword(input);
        // Read from the validated input, not the credential pair, so the admission key
        // is plainly derived from the email alone.
        const email = String(input.email).trim().toLowerCase();
        // An email with a NUL character or an unpaired surrogate is a 400, as on every API
        // route. It is refused inside admission, so it spends budget like the bad-credential
        // answer it replaces. The password is never stored as text and is not checked.
        const unstorableEmail = unstorableTextFailure("body", { email: input.email });
        const deviceCookie = knownDeviceFromCookieHeader(request.headers.cookie, knownDeviceSecure);
        // The account's state is read only for an entry issued for this email, so a
        // forged or foreign cookie reads nothing; a stale entry just means no exemption.
        let deviceConstraints: readonly string[] = [];
        const device =
          unstorableEmail === undefined
            ? await verifyKnownDevice(
                options.secret,
                email,
                deviceCookie,
                Date.now(),
                knownDeviceState,
                (keys, read) => {
                  deviceConstraints = keys;
                  return knownDeviceReads.admit(
                    keys.map((key) => admissionKey("device", key)),
                    async () => {
                      const state = await read();
                      // A completed fresh read can establish a stale/disabled entry. Only
                      // an unavailable proof retains constraints; it never grants an exemption.
                      deviceConstraints = [];
                      return state;
                    },
                  );
                },
              )
            : undefined;
        // The address lane needs a trusted proxy: without one, browsers behind the ingress
        // share its address, so only the email (or known-device) lane applies.
        const attempt = {
          ...(options.clientAddress === undefined
            ? {}
            : { clientAddress: clientAddressOf(request) }),
          email,
          ...(device === undefined ? { deviceConstraints } : { knownDevice: device.deviceKey }),
        };
        if (humanLogin) {
          // The curated endpoint checks the password, issues the session and marks the
          // browser as a known device; only credential rejections spend budget.
          return passwordAdmission.admit(attempt, async () => {
            // Preserve the guarded denial audit without looking up the invalid email.
            if (unstorableEmail !== undefined) {
              try {
                await humanLogin.recordPasswordDenial();
              } catch (error) {
                throw new DenialAuditUnavailable(error);
              }
              throw unstorableEmail;
            }
            return runPrivateEndpoint(request, "/oce/password", body);
          });
        }
        return passwordAdmission.admit(attempt, async () => {
          const audit = options.passwordSignInAudit;
          // The entry is bound to the account's state read before the password check: a
          // password reset or account recreation that commits during the sign-in then bumps
          // the state past it and revokes the entry, instead of the old password's sign-in
          // being bound to the new state. A failed read only skips the marking.
          const accountState =
            unstorableEmail === undefined
              ? await knownDeviceState(email).catch(() => undefined)
              : undefined;
          let result;
          try {
            // Audited as a refusal, as Better Auth's own invalid-email answer was.
            if (unstorableEmail !== undefined) {
              throw unstorableEmail;
            }
            const signIn = () =>
              api.signInEmail({
                body: { ...body, rememberMe: true },
                headers: authHeaders(request.headers),
                asResponse: false,
                returnHeaders: true,
                returnStatus: true,
              });
            result = await (passwordSessions?.run(request.id, signIn) ?? signIn());
          } catch (error) {
            if (audit !== undefined && countsAsSignInFailure(error)) {
              try {
                await audit.refused(request.id);
              } catch (auditError) {
                // Denial audits fail closed (503), but the wrong password still spends budget.
                throw new DenialAuditUnavailable(auditError);
              }
            }
            throw error;
          }
          // Only a successful sign-in marks the browser as a known device for this email.
          // Rejections throw; a success leaves the status unset (200).
          if ((result.status ?? 200) === 200 && accountState !== undefined) {
            result.headers.append(
              "set-cookie",
              knownDeviceSetCookie(
                knownDeviceSecure,
                issueKnownDevice(options.secret, email, accountState, Date.now(), deviceCookie),
              ),
            );
          }
          return result;
        });
      },
      (response) => {
        const sessionKey = (response as { readonly sessionKey?: unknown } | null)?.sessionKey;
        return isNonEmptyString(sessionKey)
          ? { authenticated: true, sessionKey }
          : { authenticated: true };
      },
      {
        refused: "The caller did not provide valid authentication credentials.",
        action: "Sign-in",
      },
    );
  }

  async function signOut(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await sendAuthEndpoint(
      "sign-out",
      request,
      reply,
      async () => {
        // Better Auth server API calls skip origin middleware without a Request context.
        requireSessionMutationOrigin(authHeaders(request.headers), expectedBrowserOrigin);
        const headers = sessionHeaders(request.headers, sessionCookieName);
        const pinnedKey = sessionKeyHeader(headers);
        let currentSessionId: string | undefined;
        if (pinnedKey !== undefined || !humanLogin) {
          if (pinnedKey !== undefined) {
            requireSessionKey(headers, options.secret, undefined);
          }
          currentSessionId = responseSessionId(
            await api.getSession({
              headers,
              query: { disableCookieCache: true, disableRefresh: true },
              asResponse: false,
              returnHeaders: false,
              returnStatus: false,
            }),
          );
          if (pinnedKey !== undefined) {
            // A pinned tab ends only its own session; a cookie replaced by another
            // sign-in is neither revoked nor cleared.
            if (currentSessionId === undefined) {
              throw new AdmissionFailure(401, "UNAUTHENTICATED", "The session key does not match.");
            }
            requireSessionKey(headers, options.secret, currentSessionId);
          }
        }
        // Guarded logout already holds the user in its original State transaction.
        if (humanLogin) {
          return runPrivateEndpoint(request, "/oce/sign-out");
        }
        const signOut = () =>
          api.signOut({
            headers,
            asResponse: false,
            returnHeaders: true,
            returnStatus: true,
          });
        const revoke = () => passwordSessions?.run(request.id, signOut) ?? signOut();
        return currentSessionId === undefined
          ? revoke()
          : withSessionAuthority(currentSessionId, revoke);
      },
      (response) => response,
      { refused: "The controller session could not be revoked.", action: "Sign-out" },
    );
  }

  async function session(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    await sendAuthEndpoint(
      "session-check",
      request,
      reply,
      async () => {
        const headers = sessionHeaders(request.headers, sessionCookieName);
        requireSessionKey(headers, options.secret, undefined);
        // An old session check can finish after a fresh sign-in in another tab.
        // Its response must never clear the new session's browser cookie.
        const result = await api.getSession({
          headers,
          query: { disableCookieCache: true, disableRefresh: true },
          asResponse: false,
          returnHeaders: true,
          returnStatus: true,
        });
        requireSessionKey(headers, options.secret, responseSessionId(result?.response));
        result?.headers?.delete("set-cookie");
        return result;
      },
      (response) => safeSessionResponse(response, options.secret),
      { refused: "The controller session could not be resolved.", action: "The session check" },
    );
  }

  async function resolveSession(
    request: FastifyRequest,
  ): Promise<AuthenticatedSession | undefined> {
    const headers = sessionHeaders(request.headers, sessionCookieName);
    requireSessionKey(headers, options.secret, undefined);
    const session = safeAuthenticatedSession(
      await withAuthLogContext("resolve-session", authLogRequest(request), () =>
        api.getSession({
          headers,
          query: { disableCookieCache: true, disableRefresh: true },
          asResponse: false,
          returnHeaders: false,
          returnStatus: false,
        }),
      ),
    );
    if (session !== undefined) {
      requireSessionKey(headers, options.secret, session.id);
    }
    return session;
  }

  async function createServiceKey({
    principal,
    name,
    expiresIn,
  }: ServiceKeyIssue): Promise<IssuedServiceKey> {
    // The server-only userId parameter is the plugin's referenceId. It identifies the
    // existing IAM automation identity and creates no human account or session.
    let created;
    try {
      created = await withAuthLogContext("create-service-key", undefined, () =>
        api.createApiKey({
          body: {
            configId: SERVICE_KEY_CONFIG,
            userId: principal.id,
            name,
            ...(expiresIn === undefined ? {} : { expiresIn }),
            metadata: {
              installationId: options.installationId,
              ...(principal.namespaceId === undefined
                ? {}
                : { namespaceId: principal.namespaceId }),
            },
          },
        }),
      );
    } catch (error) {
      throw serviceKeyNameRefusal(error) ? new ServiceKeyNameRefused(error) : error;
    }
    const metadata = serviceKeyDetails(created, options.installationId);
    if (metadata === undefined) {
      throw new Error("Invalid service key metadata.");
    }
    return { ...metadata, key: created.key };
  }

  return {
    auth,
    issuer,
    sessionCookieName,
    ...(sharedCookieDomain === undefined ? {} : { sharedCookieDomain }),
    admissionVerifier: new ControllerAdmissionVerifier(
      auth,
      options.installationId,
      sessionCookieName,
      options.secret,
      expectedBrowserOrigin,
    ),
    prepareAccount,
    writePreparedAccount,
    createAccount,
    deleteAccount,
    principalSeed: (
      account: Pick<AuthenticatedAccount, "id">,
      seedOptions: AuthPrincipalSeedOptions,
    ) =>
      createAuthPrincipalSeed(
        options.installationId,
        betterAuthIssuer(options.installationId),
        account,
        seedOptions,
      ),
    humanProfile: humanLogin === undefined ? "password" : "guarded",
    passwordSignIn: humanLogin?.passwordSignIn ?? "all",
    googleEnabled: humanLogin?.googleProviderId !== undefined,
    googleStart: googleRoutes.start,
    googleCallback: googleRoutes.callback,
    googleResult: googleRoutes.result,
    oidcEnabled,
    ...(legacyOidc === undefined
      ? {}
      : { oidcSignIn: { label: legacyOidc.label, authorizationUrl: legacyOidc.authorizationUrl } }),
    ...(namedOidcProviders.length === 0 ? {} : { oidcProviders: namedOidcProviders }),
    oidcStart: (request, reply, providerKey) =>
      resolveOidcRoutes(providerKey).start(request, reply),
    oidcCallback: (request, reply, providerKey) =>
      resolveOidcRoutes(providerKey).callback(request, reply),
    oidcResult: (request, reply, providerKey) =>
      resolveOidcRoutes(providerKey).result(request, reply),
    signInEmail,
    signOut,
    session,
    resolveSession,
    withSessionAuthority: (session, work) => withSessionAuthority(session.id, work),
    holdSession: async (_unit, session, request) => {
      const current = await resolveSession(request);
      if (current?.id !== session.id || current.userId !== session.userId) {
        throw new CallerStateDeniedError("The assigning session is no longer current.");
      }
    },
    createServiceKey,
    async getServiceKey(id) {
      const context = await auth.$context;
      const key = await context.adapter.findOne<ApiKey>({
        model: "apikey",
        where: [{ field: "id", value: id }],
      });
      return key ? serviceKeyDetails(key, options.installationId) : undefined;
    },
    async listServiceKeys(principal, cursor) {
      const pageSize = 50;
      const context = await auth.$context;
      // The development memory adapter sorts with localeCompare, but its gt uses JS string order.
      const memoryCursor = database == null ? cursor : undefined;
      const rows = await context.adapter.findMany<Parameters<typeof serviceKeyDetails>[0]>({
        model: "apikey",
        select: ["id", "configId", "referenceId", "metadata", "name", "expiresAt"],
        where: [
          { field: "configId", value: SERVICE_KEY_CONFIG },
          { field: "referenceId", value: principal.id },
          ...(cursor !== undefined && memoryCursor === undefined
            ? [{ field: "id", operator: "gt" as const, value: cursor }]
            : []),
        ],
        sortBy: { field: "id", direction: "asc" },
        limit: memoryCursor === undefined ? pageSize + 1 : Number.MAX_SAFE_INTEGER,
      });
      const scanned =
        memoryCursor === undefined
          ? rows
          : rows.filter((row) => row.id.localeCompare(memoryCursor) > 0);
      const page = scanned.slice(0, pageSize);
      const keys = page.flatMap((row) => {
        const key = serviceKeyDetails(row, options.installationId);
        return key && key.namespaceId === principal.namespaceId ? [key] : [];
      });
      return {
        keys,
        ...(scanned.length > pageSize ? { nextCursor: page[pageSize - 1]!.id } : {}),
      };
    },
    async revokeServiceKey(key) {
      // Better Auth recommends direct storage deletion for server-managed
      // revocation. Deletion also prevents a concurrent verification update
      // from restoring a previously read enabled=true value.
      const context = await auth.$context;
      await context.adapter.delete({
        model: "apikey",
        where: [
          { field: "id", value: key.id },
          { field: "configId", value: SERVICE_KEY_CONFIG },
          { field: "referenceId", value: key.servicePrincipalId },
        ],
      });
    },
    ...(serviceKeyMutations === undefined
      ? {}
      : {
          serviceKeyMutations: {
            issue: (input: ServiceKeyIssue, audit: ServiceKeyAudit) =>
              serviceKeyMutations.issue(audit, () => createServiceKey(input)),
            revoke: serviceKeyMutations.revoke,
          },
        }),
  };
}

/**
 * Startup and stopped maintenance share this one-way activation path. External sign-in
 * requires the native IAM Driver, so both authorize through it. The configured recovery
 * user id only seeds the first activation: once a designation exists (possibly moved by an
 * online replacement) it is kept, and `seedIgnored` reports a differing seed. Every call
 * re-checks the actual holder. Refused preconditions throw ScopeViolationError.
 */
export async function activateRecoveryAccount(
  persistence: PostgresHumanAuthentication,
  iamDriver: NativeIAMDriver,
  installationId: string,
  seedRecoveryUserId: string,
  hooks?: HumanAuthenticationActivationHooks,
): Promise<HumanAuthenticationActivation & { recoveryUserId: string; seedIgnored: boolean }> {
  const existing = await persistence.recoveryDesignation();
  const seedIgnored = existing !== undefined && existing.userId !== seedRecoveryUserId;
  const recoveryUserId = seedIgnored ? existing.userId : seedRecoveryUserId;
  // Its Principal must still administer the Installation; activateRecovery re-checks
  // enrolment, enabled state and the password.
  const principal = await iamDriver.lookupIdentity({
    issuer: betterAuthIssuer(installationId),
    subject: recoveryUserId,
  });
  if (!principal || principal.kind !== "principal") {
    throw new ScopeViolationError("Recovery Principal is unavailable.");
  }
  const decision = await iamDriver.authorize({
    principalId: principal.id,
    action: "administer",
    resource: { kind: "installation", id: installationId },
  });
  if (!decision.allowed || decision.driverId !== iamDriver.id) {
    throw new ScopeViolationError("Recovery account must administer the Installation.");
  }
  const activation = await persistence.activateRecovery(recoveryUserId, principal.id, hooks);
  return { ...activation, recoveryUserId, seedIgnored };
}

/** Whether a Better Auth user's Principal holds Installation `administer`. */
async function administersInstallation(
  iamDriver: IAMDriver,
  installationId: string,
  userId: string,
): Promise<boolean> {
  const principal = await iamDriver.lookupIdentity({
    issuer: betterAuthIssuer(installationId),
    subject: userId,
  });
  if (!principal || principal.kind !== "principal") {
    return false;
  }
  const decision = await iamDriver.authorize({
    principalId: principal.id,
    action: "administer",
    resource: { kind: "installation", id: installationId },
  });
  return decision.allowed;
}

/**
 * The password-only profile's known-device account state: the user, its one password method
 * and that method's authentication version. Undefined without exactly one password.
 */
async function passwordKnownDeviceState(
  pool: SchemaAuthPoolV1,
  email: string,
): Promise<string | undefined> {
  const { rows } = await pool.query<{
    user_id: string;
    method_id: string;
    authentication_version: number;
  }>(
    `SELECT u.id AS user_id, m.id AS method_id, m.authentication_version
     FROM occ."user" u
     JOIN occ.account m ON m.user_id = u.id AND m.provider_id = 'credential'
       AND m.password IS NOT NULL AND m.password <> ''
     WHERE u.email = $1`,
    [email],
  );
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    return undefined;
  }
  return `password\0${row.user_id}\0${row.method_id}\0${row.authentication_version}`;
}

/** Hash a local password exactly as the controller's password sign-in verifies it. */
export async function hashLocalPassword(password: string): Promise<string> {
  if (password.length < LOCAL_PASSWORD_MIN_LENGTH || password.length > LOCAL_PASSWORD_MAX_LENGTH) {
    throw new Error(
      `Passwords must contain ${LOCAL_PASSWORD_MIN_LENGTH} to ${LOCAL_PASSWORD_MAX_LENGTH} characters.`,
    );
  }
  return scryptPasswordHasher.hash(password);
}

export async function createPostgresControllerAuth(
  options: PostgresControllerAuthOptions,
): Promise<ControllerAuth> {
  const {
    pool,
    state,
    iamDriver,
    google,
    oidc: configuredOidc,
    oidcProviders: configuredOidcProviders,
    scimSource,
    scimBaseURL,
    scimGroupAllowlist,
    bindScimGroup,
    defaultUserGroupIds = [],
    passwordSignIn,
    onWarning,
    onUnmatchedCallback,
    ...controllerOptions
  } = options;
  validateScimBaseURL(scimBaseURL);
  const oidcProviders = postgresOidcProviders(options).map((provider) => ({
    ...provider,
    config: {
      ...provider.config,
      enrollment:
        provider.config.enrollment === undefined
          ? undefined
          : resolveOidcEnrollmentPolicy(provider.config.enrollment, defaultUserGroupIds),
    },
  }));
  // Each provider's sign-in sets its mapped memberships, so no other provider can map or
  // assign one. Resolution already refuses a provider's own groupIds.
  const assignedGroupIds = new Set(
    oidcProviders.flatMap(({ config }) => config.enrollment?.groupIds ?? []),
  );
  const mappedGroupIds = new Set<string>();
  for (const groupId of oidcProviders.flatMap(({ config }) =>
    config.enrollment === undefined ? [] : oidcMappedGroupIds(config.enrollment),
  )) {
    if (mappedGroupIds.has(groupId)) {
      throw new Error(`OIDC enrollment groupMappings name Group ${groupId} in two providers.`);
    }
    if (assignedGroupIds.has(groupId)) {
      throw new Error(
        `OIDC enrollment groupMappings name Group ${groupId} from another provider's groupIds.`,
      );
    }
    mappedGroupIds.add(groupId);
  }

  const recoveryUserId = google?.recoveryUserId ?? oidcProviders[0]?.config.recoveryUserId;
  const guarded = recoveryUserId !== undefined;
  const oidc = flatOidc(oidcProviders);
  if (
    oidcProviders.some(({ config }) => config.directoryAnchor !== undefined) &&
    scimSource === undefined
  ) {
    throw new Error("A directory anchor requires a configured SCIM source.");
  }
  if (
    scimSource !== undefined &&
    (!/^[a-z][a-z0-9-]{0,62}$/.test(scimSource) ||
      !guarded ||
      !oidc ||
      !state ||
      passwordSignIn !== "recovery-only" ||
      !iamDriver ||
      !NativeIAMDriver.usesStateForAuthorization(iamDriver, iamDriver.authorize, state))
  ) {
    throw new Error(
      "SCIM requires a named source, guarded OIDC, recovery-only password sign-in and PostgreSQL native IAM.",
    );
  }
  // Sessions from an external provider instance outside this set (removed, or a changed
  // issuer or client ID) stop authenticating; password sessions are unaffected.
  const externalProviderIds = [
    ...(google === undefined ? [] : [googleProviderId(google)]),
    ...oidcProviders.map((provider) => oidcProviderId(provider.config)),
  ];
  const persistence =
    state === undefined
      ? undefined
      : new PostgresHumanAuthentication(
          state,
          options.installationId,
          betterAuthIssuer(options.installationId),
          {
            externalProviderIds,
            ...(passwordSignIn === undefined ? {} : { passwordSignIn }),
            ...(scimSource !== undefined && oidc
              ? {
                  scimDirectory: {
                    source: scimSource,
                    provider: oidcProviderId(oidc),
                  },
                }
              : {}),
          },
        );
  let scim: ControllerAuth["scim"];
  if (
    state &&
    persistence &&
    iamDriver &&
    NativeIAMDriver.usesStateForAuthorization(iamDriver, iamDriver.authorize, state)
  ) {
    const consoleBase = new URL("/scim/v2", options.baseURL).href;
    const baseUrl = scimBaseURL ?? consoleBase;
    scim = {
      configuration: new PostgresScimConfiguration(
        state,
        persistence,
        options.installationId,
        {
          baseUrl,
          ...(scimSource === undefined
            ? {}
            : {
                source: {
                  id: scimSource,
                },
              }),
          ...(oidc === undefined
            ? {}
            : {
                oidc: {
                  providerId: oidcProviderId(oidc),
                  displayName: oidc.displayName,
                  issuer: oidc.issuer,
                  clientId: oidc.clientId,
                  enrollment: {
                    createAccount: oidc.enrollment?.createAccount.enabled ?? false,
                    assignGroups:
                      (oidc.enrollment?.groupIds.length ?? 0) > 0 ||
                      oidc.enrollment?.groupMappings !== undefined,
                  },
                },
              }),
          recoveryOnly: guarded && passwordSignIn === "recovery-only",
        },
        iamDriver.id,
      ),
      users: new PostgresScimUsers(
        state,
        betterAuthIssuer(options.installationId),
        oidc?.directoryAnchor === "oid" ? directoryObjectId : undefined,
        defaultUserGroupIds,
      ),
      groups: new PostgresScimGroups(state, scimGroupAllowlist, bindScimGroup),
      baseUrl,
      memberBaseUrls: [baseUrl, consoleBase],
    };
  }
  const providerLabel = google !== undefined ? "Google" : "OIDC";
  if (!guarded && passwordSignIn !== undefined) {
    throw new Error("Recovery-only password sign-in requires Google or OIDC sign-in.");
  }
  if (!guarded && persistence && (await persistence.recoveryDesignation())) {
    throw new Error(
      "An activated human authentication profile requires a configured external sign-in provider.",
    );
  }
  if (guarded) {
    if (
      [google, ...oidcProviders.map((provider) => provider.config)].some(
        (provider) => provider !== undefined && provider.recoveryUserId !== recoveryUserId,
      )
    ) {
      throw new Error(
        "All configured external sign-in providers require the same recovery user ID.",
      );
    }
    if (!persistence || !(iamDriver instanceof NativeIAMDriver)) {
      throw new Error(
        `${providerLabel} sign-in requires original PostgreSQL State and the native IAM Driver.`,
      );
    }

    if (options.mode === "production" && new URL(options.baseURL).protocol !== "https:") {
      throw new Error(`Production ${providerLabel} sign-in requires HTTPS.`);
    }
  }
  for (const provider of oidcProviders) {
    if (provider.config.enrollment !== undefined) {
      await persistence!.validateEnrollment({
        groupIds: provider.config.enrollment.groupIds,
        groupMappings: { managed: oidcMappedGroupIds(provider.config.enrollment) },
        role: provider.config.enrollment.createAccount.role,
      });
    }
  }
  const humanLogin = !guarded
    ? undefined
    : createHumanLogin(
        persistence!,
        {
          recoveryUserId,
          ...(google === undefined ? {} : { google }),
          oidcProviders,
          ...(scimSource === undefined ? {} : { scimSource }),
          ...(passwordSignIn === undefined ? {} : { passwordSignIn }),
        },
        options.baseURL,
        {
          trustedClientAddress: controllerOptions.clientAddress !== undefined,
          enrollmentPrincipal: (account, role) =>
            createAuthPrincipalSeed(
              options.installationId,
              betterAuthIssuer(options.installationId),
              account,
              role == null ? { grant: "none" } : { roleId: role.id, scope: role.scope },
            ),
          ...(controllerOptions.onOperationalEvent === undefined
            ? {}
            : { onOperationalEvent: controllerOptions.onOperationalEvent }),
          ...(onUnmatchedCallback === undefined ? {} : { onUnmatchedCallback }),
        },
      );
  const auth = controllerAuth({
    ...controllerOptions,
    ...(state === undefined ? {} : { serviceKeyState: state }),
    ...(humanLogin === undefined ? {} : { humanLogin }),
    // Password-only: bind known-device entries to the password method's authentication
    // version, which the database bumps on every password change. The guarded profile's
    // state (bound to the enabled state, not the account version) comes from humanLogin.
    knownDeviceState: (email: string) => passwordKnownDeviceState(pool, email),
    ...(iamDriver === undefined
      ? {}
      : {
          passwordAdministrator: (userId: string) =>
            administersInstallation(iamDriver, options.installationId, userId),
        }),
    ...(humanLogin !== undefined || persistence === undefined
      ? {}
      : {
          passwordSessions: createPasswordSessions(persistence),
          passwordSignInAudit: {
            refused: (requestId: string) =>
              persistence.recordDenied(
                "INVALID_CREDENTIALS",
                undefined,
                undefined,
                undefined,
                requestId,
              ),
          },
        }),
    database: await createOccAuthDatabase(pool),
  });
  // Finish static auth initialization before the one-way activation transaction.
  await auth.auth.$context;
  let activationSkipped: readonly string[] = [];
  let withoutExternalIdentity: readonly string[] = [];
  if (guarded) {
    const activation = await activateRecoveryAccount(
      persistence!,
      // Checked above: external sign-in requires the native IAM Driver.
      iamDriver as NativeIAMDriver,
      options.installationId,
      recoveryUserId,
    );
    if (activation.seedIgnored) {
      onWarning?.({
        event: "authentication.recovery-seed-warning",
        message:
          "OCC_AUTH_RECOVERY_USER_ID differs from the recorded recovery designation, which is kept.",
      });
    }
    activationSkipped = activation.skipped;
    const designation = await persistence!.recoveryDesignation();
    if (!designation) {
      throw new Error("Recovery designation is unavailable.");
    }
    if (passwordSignIn === "recovery-only") {
      withoutExternalIdentity =
        await persistence!.accountsWithoutExternalIdentity(externalProviderIds);
    }
  }
  return {
    ...auth,
    ...(scim === undefined ? {} : { scim }),
    holdSession: async (unit, session) => {
      if (guarded) {
        await persistence!.holdSession(unit, session.userId, session.id);
      }
      if (!(await unit.installations.holdAuthenticationSession(session.id, session.userId))) {
        throw new CallerStateDeniedError("The assigning session is no longer current.");
      }
    },
    ...(guarded && persistence ? { nativeBrowser: persistence.nativeBrowser } : {}),
    ...(activationSkipped.length === 0 ? {} : { activationSkipped }),
    ...(withoutExternalIdentity.length === 0 ? {} : { withoutExternalIdentity }),
    ...(humanLogin === undefined
      ? {}
      : {
          ...(humanLogin.googleProviderId === undefined
            ? {}
            : { googleProviderId: humanLogin.googleProviderId }),
          readAccount: (userId: string, actor: HumanAuthenticationActor) =>
            persistence!.readAccount(userId, actor),
          readAgentAccountNames: (
            namespaceId: string,
            agentId: string,
            actor: HumanAuthenticationActor,
          ) => persistence!.readAgentAccountNames(namespaceId, agentId, actor),
          ...(humanLogin.googleProviderId === undefined
            ? {}
            : {
                attachGoogle: (
                  userId: string,
                  subject: string,
                  actor: HumanAuthenticationActor,
                  expectedVersion: number,
                ) =>
                  persistence!.attachExternal(
                    userId,
                    humanLogin.googleProviderId!,
                    subject,
                    actor,
                    expectedVersion,
                  ),
              }),
          ...(humanLogin.oidcProviders.length === 0
            ? {}
            : {
                attachOidc: (
                  userId: string,
                  subject: string,
                  actor: HumanAuthenticationActor,
                  expectedVersion: number,
                  expectedProvider?: NamedOidcAttachment,
                ) => {
                  const provider = humanLogin.oidcProviders.find(
                    (entry) => entry.key === expectedProvider?.key,
                  );
                  if (provider === undefined) {
                    throw failure(
                      409,
                      "RESOURCE_CONFLICT",
                      expectedProvider === undefined
                        ? "Named OIDC providers require POST /api/auth/accounts/{userId}/providers/oidc/{providerKey} with expectedIssuer and expectedClientId."
                        : `OIDC sign-in provider "${expectedProvider.key}" is not configured.`,
                    );
                  }
                  if (
                    expectedProvider !== undefined &&
                    oidcProviderId(expectedProvider) !== provider.providerId
                  ) {
                    throw failure(
                      409,
                      "RESOURCE_CONFLICT",
                      "The OIDC issuer or client ID does not match the selected provider.",
                    );
                  }
                  return persistence!.attachExternal(
                    userId,
                    provider.providerId,
                    subject,
                    actor,
                    expectedVersion,
                  );
                },
              }),
          changeAccount: (
            userId: string,
            operation: "disable" | "enable" | "revoke",
            actor: HumanAuthenticationActor,
            expectedVersion: number,
          ) => persistence!.changeAccount(userId, operation, actor, expectedVersion),
          readRecovery: (actor: HumanAuthenticationActor) => persistence!.readRecovery(actor),
          replaceRecovery: async (
            userId: string,
            principalId: string,
            expectedCurrentUserId: string,
            actor: HumanAuthenticationActor,
            expectedVersion: number,
          ) => {
            const replaced = await persistence!.replaceRecovery(
              userId,
              principalId,
              expectedCurrentUserId,
              actor,
              expectedVersion,
            );
            return {
              userId: replaced.userId,
              principalId: replaced.principalId,
              methodId: replaced.methodId,
              changed: replaced.changed,
            };
          },
          enrolAccount: (userId: string, actor: HumanAuthenticationActor) =>
            persistence!.enrolAccount(userId, actor),
          detachMethod: (
            userId: string,
            methodId: string,
            actor: HumanAuthenticationActor,
            expectedVersion: number,
          ) => persistence!.detachExternal(userId, methodId, actor, expectedVersion),
        }),
  };
}
