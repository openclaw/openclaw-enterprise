import { createHmac } from "node:crypto";
import { directoryObjectId, directoryProviderId, entraTenant } from "./directory-anchor.ts";
import { isIP } from "node:net";
import { authorizationCodeRequest, createAuthorizationURL } from "better-auth/oauth2";
import {
  providerExchangeFailure,
  providerJSON,
  rejected,
  type PinnedEndpoint,
  type ProviderExchange,
} from "./provider-transport.ts";
import { verifyIdToken } from "./id-token.ts";
import {
  oidcEnrollmentPolicy,
  oidcMappedGroupIds,
  type OidcEnrollmentPolicy,
  type ResolvedOidcEnrollmentPolicy,
} from "./oidc-enrollment.ts";

// Generic OpenID Connect sign-in against one operator-configured issuer. The four URLs are
// configuration copied from the IdP's discovery document; the controller never runs
// discovery, so nothing at request time chooses what it fetches.

export type OidcTokenAuth = "client_secret_post" | "client_secret_basic";

export interface OidcLoginConfiguration {
  readonly directoryAnchor?: "sub" | "oid";
  readonly scopes?: readonly string[];
  readonly enrollment?: OidcEnrollmentPolicy | undefined;
  // The exact `iss` value, compared byte for byte.
  readonly issuer: string;
  readonly authorizationUrl: string;
  readonly tokenUrl: PinnedEndpoint;
  readonly jwksUrl: PinnedEndpoint;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tokenAuth: OidcTokenAuth;
  // The Console button label: "Continue with <displayName>".
  readonly displayName: string;
}

// OIDC sign-in's configuration as the controller receives it: the guarded profile's
// recovery user ID travels with each configured provider.
export interface OidcSignInConfiguration extends OidcLoginConfiguration {
  readonly recoveryUserId: string;
}

export interface ResolvedOidcLoginConfiguration extends Omit<OidcLoginConfiguration, "enrollment"> {
  readonly enrollment?: ResolvedOidcEnrollmentPolicy | undefined;
}

export interface ConfiguredOidcProvider<C = OidcLoginConfiguration> {
  readonly key?: string;
  readonly route: string;
  readonly config: C;
}

export const OIDC_DEFAULT_DISPLAY_NAME = "single sign-on";
export const MAX_OIDC_PROVIDERS = 8;
export const OIDC_PROVIDER_KEY_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
// Printable text: no control, format, separator-other or unassigned characters.
export const OIDC_DISPLAY_NAME_PATTERN = /^[^\p{C}\p{Zl}\p{Zp}]{1,40}$/u;

export function oidcDisplayNamesMatch(left: string, right: string): boolean {
  // Match the Console's whitespace handling without changing the configured label.
  const escaped = left.replace(/ +/g, " ").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + escaped + "$", "iu").test(right.replace(/ +/g, " "));
}

const requiredSuffixes = [
  "ISSUER",
  "AUTHORIZATION_URL",
  "TOKEN_URL",
  "JWKS_URL",
  "CLIENT_ID",
  "CLIENT_SECRET",
] as const;
const providerSuffixes = [
  ...requiredSuffixes,
  "SCOPES",
  "TOKEN_AUTH",
  "DISPLAY_NAME",
  "ENROLLMENT",
] as const;
const legacyVariables = providerSuffixes.map((suffix) => `OCC_AUTH_OIDC_${suffix}`);
const legacyVariableSet = new Set<string>(legacyVariables);

const remedies = {
  variables:
    "Check for missing or empty OIDC settings. Remove unknown OCC_AUTH_OIDC_ variables. Check prefixes and keep single and named settings separate.",
  labels:
    "Use distinct DISPLAY_NAME labels of 1 to 40 printable characters. Reserve Google when Google sign-in is enabled.",
  values: "Check OIDC HTTPS URLs and client credentials. Remove control and hidden characters.",
};

// Parser messages can quote operator input. Only the fixed remedy belongs in the startup log.
export class OidcSettingsError extends Error {
  readonly reason: string;

  constructor(problem: keyof typeof remedies, message: string) {
    super(message);
    this.reason = remedies[problem];
  }
}

const dnsName =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function oidcScopes(value: string | undefined): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const scopes = [...new Set(value.trim().split(/ +/))];
  if (
    !scopes.includes("openid") ||
    scopes.some((scope) => !/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope))
  ) {
    throw new Error(
      "OCC_AUTH_OIDC_SCOPES must be space-delimited OAuth scope tokens including openid.",
    );
  }
  return Object.freeze(scopes);
}

// An `https:` URL on the default port with a DNS host and no userinfo, query or fragment.
// Returns the parsed URL, or undefined.
function endpointURL(value: string): URL | undefined {
  if (/\p{C}/u.test(value)) {
    return undefined;
  }
  // WHATWG URL parsing repairs tabs, escapes, empty userinfo, and backslashes in an
  // authority. Refuse those spellings before selecting a confidential destination.
  const authority = /^https:\/\/([^/?#]+)(?:\/|$)/i.exec(value)?.[1];
  const hostname = authority?.replace(/:443$/i, "");
  if (
    hostname === undefined ||
    !/^[A-Za-z0-9.-]+$/.test(hostname) ||
    !dnsName.test(hostname.toLowerCase())
  ) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    value.includes("?") ||
    value.includes("#") ||
    isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0 ||
    !dnsName.test(url.hostname)
  ) {
    return undefined;
  }
  return url;
}

export function oidcLoginConfiguration(
  environment: Readonly<Record<string, string | undefined>>,
): OidcLoginConfiguration | undefined {
  if (
    environment.OCC_SCIM_ANCHOR === undefined &&
    legacyVariables.every((name) => environment[name] === undefined)
  ) {
    return undefined;
  }
  return parseOidcProvider(environment, "OCC_AUTH_OIDC_");
}

function parseOidcProvider(
  environment: Readonly<Record<string, string | undefined>>,
  prefix: string,
  key?: string,
): OidcLoginConfiguration {
  function required(suffix: (typeof requiredSuffixes)[number]): string {
    const value = environment[prefix + suffix]?.trim();
    if (!value) {
      throw new OidcSettingsError(
        "variables",
        "OIDC sign-in requires issuer, authorization URL, token URL, JWKS URL, client ID and client secret.",
      );
    }
    return value;
  }
  function credential(suffix: "CLIENT_ID" | "CLIENT_SECRET"): string {
    const value = required(suffix);
    if (/\p{C}/u.test(value)) {
      throw new OidcSettingsError(
        "values",
        prefix + suffix + " must not contain control characters.",
      );
    }
    return value;
  }
  function endpoint(suffix: "AUTHORIZATION_URL" | "TOKEN_URL" | "JWKS_URL"): PinnedEndpoint {
    const url = endpointURL(required(suffix));
    if (!url) {
      throw new OidcSettingsError(
        "values",
        prefix +
          suffix +
          " must be an https URL on port 443 with a DNS host name and no query or fragment.",
      );
    }
    return url.href as PinnedEndpoint;
  }

  // Match the literal issuer, including its trailing slash. URL parsing drops an explicit :443.
  const issuer = required("ISSUER");
  if (!endpointURL(issuer) || /^https:\/\/[^/]*:/i.test(issuer)) {
    throw new OidcSettingsError(
      "values",
      prefix +
        "ISSUER must be an https URL on port 443 with a DNS host name and no query or fragment, written without a port.",
    );
  }
  const provider = {
    issuer,
    authorizationUrl: endpoint("AUTHORIZATION_URL"),
    tokenUrl: endpoint("TOKEN_URL"),
    jwksUrl: endpoint("JWKS_URL"),
    clientId: credential("CLIENT_ID"),
    clientSecret: credential("CLIENT_SECRET"),
  };
  const tokenAuth = environment[prefix + "TOKEN_AUTH"]?.trim() || "client_secret_post";
  if (tokenAuth !== "client_secret_post" && tokenAuth !== "client_secret_basic") {
    throw new Error(prefix + "TOKEN_AUTH must be client_secret_post or client_secret_basic.");
  }
  const scopes = oidcScopes(environment[prefix + "SCOPES"]);
  const anchor = environment.OCC_SCIM_ANCHOR;
  if (
    anchor !== undefined &&
    (!environment.OCC_SCIM_SOURCE || (anchor !== "sub" && anchor !== "oid"))
  ) {
    throw new Error("OCC_SCIM_ANCHOR requires a SCIM source and must be sub or oid.");
  }
  if (anchor === "oid") {
    entraTenant(issuer);
  }
  if (anchor === "oid" && scopes !== undefined && !scopes.includes("profile")) {
    throw new Error("OCC_SCIM_ANCHOR=oid requires the profile scope.");
  }
  const label = environment[prefix + "DISPLAY_NAME"]?.trim();
  // Only the original unnamed configuration treats an explicit blank label as the default.
  const displayName = key === undefined ? label || OIDC_DEFAULT_DISPLAY_NAME : (label ?? key);
  if (!OIDC_DISPLAY_NAME_PATTERN.test(displayName)) {
    throw new OidcSettingsError(
      "labels",
      prefix + "DISPLAY_NAME must be 1 to 40 printable characters.",
    );
  }
  const enrollment = environment[prefix + "ENROLLMENT"];
  return {
    ...(enrollment === undefined
      ? {}
      : { enrollment: oidcEnrollmentPolicy(JSON.parse(enrollment)) }),
    ...provider,
    ...(anchor === undefined ? {} : { directoryAnchor: anchor }),
    ...(scopes === undefined ? {} : { scopes }),
    tokenAuth,
    displayName,
  };
}

export function validateOidcProviders<C extends OidcLoginConfiguration>(
  providers: readonly ConfiguredOidcProvider<C>[],
  options?: { readonly googleEnabled?: boolean },
): readonly ConfiguredOidcProvider<C>[] {
  if (providers.length > MAX_OIDC_PROVIDERS) {
    throw new Error(`At most ${MAX_OIDC_PROVIDERS} OIDC sign-in providers may be configured.`);
  }
  const hasNamed = providers.some((provider) => provider.key !== undefined);
  const hasUnnamed = providers.some((provider) => provider.key === undefined);
  if (hasNamed && hasUnnamed) {
    throw new Error("Unnamed and named OIDC sign-in providers cannot be combined.");
  }
  const seenKeys = new Set<string>();
  const seenRoutes = new Set<string>();
  const seenProviderIds = new Set<string>();
  const seenLabels: string[] = options?.googleEnabled === true ? ["Google"] : [];
  for (const provider of providers) {
    if (provider.key !== undefined) {
      if (!OIDC_PROVIDER_KEY_PATTERN.test(provider.key)) {
        throw new Error(`Invalid OIDC provider key "${provider.key}".`);
      }
      if (seenKeys.has(provider.key)) {
        throw new Error(`Duplicate OIDC provider key "${provider.key}".`);
      }
      seenKeys.add(provider.key);
      if (provider.route !== "oidc" && provider.route !== `oidc/${provider.key}`) {
        throw new Error(
          `OIDC provider "${provider.key}" must use route "oidc" or "oidc/${provider.key}".`,
        );
      }
    } else if (provider.route !== "oidc") {
      throw new Error('Unnamed OIDC provider must use route "oidc".');
    }
    if (seenRoutes.has(provider.route)) {
      throw new Error(`Duplicate OIDC provider route "${provider.route}".`);
    }
    seenRoutes.add(provider.route);
    const providerId = oidcProviderId(provider.config);
    if (seenProviderIds.has(providerId)) {
      throw new Error("OIDC sign-in providers must use distinct issuer and client ID pairs.");
    }
    seenProviderIds.add(providerId);
    const label = provider.config.displayName;
    if (!OIDC_DISPLAY_NAME_PATTERN.test(label) || label.trim() !== label) {
      throw new OidcSettingsError(
        "labels",
        "OIDC displayName must be 1 to 40 printable characters.",
      );
    }
    if (seenLabels.some((existing) => oidcDisplayNamesMatch(existing, label))) {
      throw new OidcSettingsError("labels", `Duplicate OIDC sign-in button label "${label}".`);
    }
    seenLabels.push(label);
  }
  return providers;
}

function rejectUnknownVariables(defined: readonly string[], allowed: ReadonlySet<string>) {
  const unexpected = defined.filter((name) => !allowed.has(name)).sort();
  if (unexpected.length > 0) {
    throw new OidcSettingsError(
      "variables",
      `Unexpected OIDC environment variable: ${unexpected[0]}.`,
    );
  }
}

export function oidcLoginConfigurations(
  environment: Readonly<Record<string, string | undefined>>,
  options?: { readonly googleEnabled?: boolean },
): readonly ConfiguredOidcProvider[] {
  const definedOidcVars = Object.keys(environment).filter(
    (name) => name.startsWith("OCC_AUTH_OIDC_") && environment[name] !== undefined,
  );
  if (environment.OCC_AUTH_OIDC_PROVIDERS !== undefined) {
    if (environment.OCC_SCIM_SOURCE !== undefined || environment.OCC_SCIM_ANCHOR !== undefined) {
      throw new Error("SCIM requires flat OIDC settings and cannot select a named provider.");
    }
    const rawKeys = environment.OCC_AUTH_OIDC_PROVIDERS;
    if (rawKeys.length === 0) {
      throw new Error("OCC_AUTH_OIDC_PROVIDERS must list at least one provider key.");
    }
    const keys = rawKeys.split(",");
    if (keys.length > MAX_OIDC_PROVIDERS) {
      throw new Error(`OCC_AUTH_OIDC_PROVIDERS allows at most ${MAX_OIDC_PROVIDERS} providers.`);
    }
    const seenKeys = new Set<string>();
    for (const key of keys) {
      if (!OIDC_PROVIDER_KEY_PATTERN.test(key)) {
        throw new Error(
          `OCC_AUTH_OIDC_PROVIDERS contains an invalid provider key: ${JSON.stringify(key)}.`,
        );
      }
      if (seenKeys.has(key)) {
        throw new Error(`OCC_AUTH_OIDC_PROVIDERS contains duplicate provider key "${key}".`);
      }
      seenKeys.add(key);
    }
    if (legacyVariables.some((name) => environment[name] !== undefined)) {
      throw new OidcSettingsError(
        "variables",
        "Legacy OCC_AUTH_OIDC_* variables cannot be combined with OCC_AUTH_OIDC_PROVIDERS.",
      );
    }
    const allowedVars = new Set<string>(["OCC_AUTH_OIDC_PROVIDERS"]);
    const providers: ConfiguredOidcProvider[] = [];
    for (const key of keys) {
      const prefix = `OCC_AUTH_OIDC_${key.replaceAll("-", "_").toUpperCase()}_`;
      for (const suffix of providerSuffixes) {
        allowedVars.add(prefix + suffix);
      }
      allowedVars.add(`${prefix}LEGACY_CALLBACK`);
      const rawLegacyCallback = environment[`${prefix}LEGACY_CALLBACK`];
      let route = `oidc/${key}`;
      if (rawLegacyCallback !== undefined) {
        if (rawLegacyCallback === "true") {
          route = "oidc";
        } else if (rawLegacyCallback !== "false") {
          throw new Error(`${prefix}LEGACY_CALLBACK must be true or false.`);
        }
      }
      providers.push({ key, route, config: parseOidcProvider(environment, prefix, key) });
    }
    rejectUnknownVariables(definedOidcVars, allowedVars);
    return validateOidcProviders(providers, options);
  }
  rejectUnknownVariables(definedOidcVars, legacyVariableSet);
  const config = oidcLoginConfiguration(environment);
  return config === undefined ? [] : validateOidcProviders([{ route: "oidc", config }], options);
}

/**
 * The provider instance for an issuer and client: each attached method is then an exact
 * `(iss, sub)` pair for that client. Changing either makes a new instance.
 */
export function oidcProviderId(
  config: Pick<OidcLoginConfiguration, "issuer" | "clientId" | "directoryAnchor">,
): string {
  return directoryProviderId(config.issuer, config.clientId, config.directoryAnchor);
}

export async function oidcAuthorizationURL(
  config: OidcLoginConfiguration,
  state: string,
  codeVerifier: string,
  redirectURI: string,
  nonce: string,
): Promise<URL> {
  let scopes: readonly string[];
  if (config.scopes !== undefined) {
    scopes = config.scopes;
  } else if (config.enrollment !== undefined) {
    scopes = [...new Set(["openid", "email", "profile", ...config.enrollment.additionalScopes])];
  } else if (config.directoryAnchor === "oid") {
    scopes = ["openid", "profile"];
  } else {
    scopes = ["openid"];
  }
  return createAuthorizationURL({
    id: "oidc",
    options: { clientId: config.clientId, clientSecret: config.clientSecret },
    authorizationEndpoint: config.authorizationUrl,
    scopes: [...scopes],
    state,
    codeVerifier,
    redirectURI,
    nonce,
  });
}

// As for Google, the nonce is derived from the one-use, browser-bound attempt state.
export function oidcNonce(secret: string, state: string): string {
  return createHmac("sha256", secret).update(`oce-oidc-nonce\0${state}`).digest("base64url");
}

export async function exchangeOidcSubject(
  config: ResolvedOidcLoginConfiguration,
  code: string,
  codeVerifier: string,
  redirectURI: string,
  nonce: string,
  deadlineMs = 10_000,
): Promise<ProviderExchange> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  timer.unref();
  try {
    const request = await authorizationCodeRequest({
      code,
      codeVerifier,
      redirectURI,
      options: { clientId: config.clientId, clientSecret: config.clientSecret },
      tokenEndpoint: config.tokenUrl,
      authentication: config.tokenAuth === "client_secret_basic" ? "basic" : "post",
    });
    const data = await providerJSON(
      config.tokenUrl,
      { method: "POST", ...request },
      controller.signal,
      "token",
    );
    if ("error" in data || typeof data.id_token !== "string" || !data.id_token) {
      throw rejected();
    }
    // Fetched for every callback, uncached: key rotation needs no restart, and an
    // unreachable JWKS fails sign-in closed.
    const jwks = await providerJSON(config.jwksUrl, {}, controller.signal, "jwks");
    controller.signal.throwIfAborted();
    const claims = verifyIdToken(data.id_token, {
      issuers: new Set([config.issuer]),
      clientId: config.clientId,
      nonce,
      jwks,
      now: Date.now(),
    });
    if (claims === undefined) {
      return { denial: "EXTERNAL_IDENTITY_REJECTED" };
    }
    let subject = claims.sub as string;
    if (config.directoryAnchor === "oid") {
      if (!directoryObjectId(claims.oid) || claims.tid !== entraTenant(config.issuer)) {
        return { denial: "EXTERNAL_IDENTITY_REJECTED" };
      }
      subject = claims.oid;
    }
    const identity = { subject };
    const policy = config.enrollment;
    if (policy !== undefined) {
      const claim = claims[policy.admission.groupsClaim];
      const groups = typeof claim === "string" ? [claim] : claim;
      if (
        !Array.isArray(groups) ||
        groups.some((group) => typeof group !== "string") ||
        !policy.admission.anyOf.some((group) => groups.includes(group))
      ) {
        return { denial: "EXTERNAL_IDENTITY_REJECTED" };
      }
      const mappings = policy.groupMappings;
      return {
        ...identity,
        enrollment: {
          groupIds: policy.groupIds,
          ...(mappings === undefined
            ? {}
            : {
                groupMappings: {
                  issuedAt: claims.iat as number,
                  matched: [
                    ...new Set(
                      mappings
                        .filter(({ claimValue }) => groups.includes(claimValue))
                        .flatMap(({ groupIds }) => groupIds),
                    ),
                  ].sort(),
                  managed: oidcMappedGroupIds(policy),
                },
              }),
          createAccount: policy.createAccount,
          policyId: policy.policyId,
          profile: oidcEnrollmentProfile(claims, policy.createAccount.requireVerifiedEmail),
        },
      };
    }
    return identity;
  } catch (error) {
    // Never expose provider response bodies, token values or request credentials.
    return providerExchangeFailure(error, controller.signal);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function oidcEnrollmentProfile(
  claims: Record<string, unknown>,
  requireVerifiedEmail: boolean,
): { email: string; name: string; emailVerified: boolean } | undefined {
  if (
    (Object.hasOwn(claims, "email_verified") && typeof claims.email_verified !== "boolean") ||
    (requireVerifiedEmail && claims.email_verified !== true) ||
    typeof claims.email !== "string"
  ) {
    return undefined;
  }
  const email = claims.email.trim().toLowerCase();
  const name =
    typeof claims.name === "string" && claims.name.trim().length > 0 ? claims.name.trim() : email;
  if (
    !email.isWellFormed() ||
    email.includes("\uFFFD") ||
    email.length > 320 ||
    email.includes("\0") ||
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
    !name.isWellFormed() ||
    name.includes("\uFFFD") ||
    name.includes("\0") ||
    name.length > 200
  ) {
    return undefined;
  }
  return { email, name, emailVerified: claims.email_verified === true };
}
