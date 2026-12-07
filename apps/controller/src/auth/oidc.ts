import { createHash, createHmac } from "node:crypto";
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
  type OidcEnrollmentPolicy,
  type ResolvedOidcEnrollmentPolicy,
} from "./oidc-enrollment.ts";

// Generic OpenID Connect sign-in against one operator-configured issuer. The four URLs are
// configuration copied from the IdP's discovery document; the controller never runs
// discovery, so nothing at request time chooses what it fetches.

export type OidcTokenAuth = "client_secret_post" | "client_secret_basic";

export interface OidcLoginConfiguration {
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
const optionalSuffixes = ["TOKEN_AUTH", "DISPLAY_NAME", "ENROLLMENT"] as const;
const namedProviderSuffixes = [
  ...requiredSuffixes,
  ...optionalSuffixes,
  "LEGACY_CALLBACK",
] as const;
const requiredVariables = [
  "OCC_AUTH_OIDC_ISSUER",
  "OCC_AUTH_OIDC_AUTHORIZATION_URL",
  "OCC_AUTH_OIDC_TOKEN_URL",
  "OCC_AUTH_OIDC_JWKS_URL",
  "OCC_AUTH_OIDC_CLIENT_ID",
  "OCC_AUTH_OIDC_CLIENT_SECRET",
] as const;
const optionalVariables = [
  "OCC_AUTH_OIDC_TOKEN_AUTH",
  "OCC_AUTH_OIDC_DISPLAY_NAME",
  "OCC_AUTH_OIDC_ENROLLMENT",
] as const;
const legacyVariables = [...requiredVariables, ...optionalVariables] as const;
const legacyVariableSet = new Set<string>(legacyVariables);

const dnsName =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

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
  if (legacyVariables.every((name) => environment[name] === undefined)) {
    return undefined;
  }
  const values = Object.fromEntries(
    requiredVariables.map((name) => [name, environment[name]?.trim() ?? ""]),
  ) as Record<(typeof requiredVariables)[number], string>;
  if (Object.values(values).some((value) => value.length === 0)) {
    throw new Error(
      "OIDC sign-in requires issuer, authorization URL, token URL, JWKS URL, client ID and client secret.",
    );
  }
  for (const variable of ["OCC_AUTH_OIDC_CLIENT_ID", "OCC_AUTH_OIDC_CLIENT_SECRET"] as const) {
    if (/\p{C}/u.test(values[variable])) {
      throw new Error(`${variable} must not contain control characters.`);
    }
  }
  const issuer = endpointURL(values.OCC_AUTH_OIDC_ISSUER);
  // `iss` is compared with the configured string, so an explicit port (even `:443`, which the
  // URL parser drops) would never match a token; refuse it here rather than at every callback.
  if (issuer === undefined || /^https:\/\/[^/]*:/i.test(values.OCC_AUTH_OIDC_ISSUER)) {
    throw new Error(
      "OCC_AUTH_OIDC_ISSUER must be an https URL on port 443 with a DNS host name and no query or fragment, written without a port.",
    );
  }
  const endpoints = {} as Record<"authorization" | "token" | "jwks", string>;
  for (const [name, variable] of [
    ["authorization", "OCC_AUTH_OIDC_AUTHORIZATION_URL"],
    ["token", "OCC_AUTH_OIDC_TOKEN_URL"],
    ["jwks", "OCC_AUTH_OIDC_JWKS_URL"],
  ] as const) {
    const url = endpointURL(values[variable]);
    if (url === undefined) {
      throw new Error(
        `${variable} must be an https URL on port 443 with a DNS host name and no query or fragment.`,
      );
    }
    endpoints[name] = url.href;
  }
  const tokenAuth = environment.OCC_AUTH_OIDC_TOKEN_AUTH?.trim() || "client_secret_post";
  if (tokenAuth !== "client_secret_post" && tokenAuth !== "client_secret_basic") {
    throw new Error("OCC_AUTH_OIDC_TOKEN_AUTH must be client_secret_post or client_secret_basic.");
  }
  const displayName = environment.OCC_AUTH_OIDC_DISPLAY_NAME?.trim() || OIDC_DEFAULT_DISPLAY_NAME;
  if (!OIDC_DISPLAY_NAME_PATTERN.test(displayName)) {
    throw new Error("OCC_AUTH_OIDC_DISPLAY_NAME must be 1 to 40 printable characters.");
  }
  return {
    ...(environment.OCC_AUTH_OIDC_ENROLLMENT === undefined
      ? {}
      : {
          enrollment: oidcEnrollmentPolicy(JSON.parse(environment.OCC_AUTH_OIDC_ENROLLMENT)),
        }),
    // The configured string itself: `iss` must match it exactly, trailing slash included.
    issuer: values.OCC_AUTH_OIDC_ISSUER,
    authorizationUrl: endpoints.authorization,
    // Checked above: each selected endpoint is HTTPS on 443 with a DNS host. This is the only place a
    // PinnedEndpoint is constructed.
    tokenUrl: endpoints.token as PinnedEndpoint,
    jwksUrl: endpoints.jwks as PinnedEndpoint,
    clientId: values.OCC_AUTH_OIDC_CLIENT_ID,
    clientSecret: values.OCC_AUTH_OIDC_CLIENT_SECRET,
    tokenAuth,
    displayName,
  };
}

export function normalizeOidcProviders<C extends OidcLoginConfiguration>(
  oidc?: C,
  oidcProviders?: readonly ConfiguredOidcProvider<C>[],
): readonly ConfiguredOidcProvider<C>[] {
  if (oidc !== undefined && oidcProviders !== undefined) {
    throw new Error("Legacy oidc and oidcProviders options cannot be combined.");
  }
  if (oidcProviders !== undefined) {
    return oidcProviders;
  }
  return oidc === undefined ? [] : [{ route: "oidc", config: oidc }];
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
      throw new Error("OIDC displayName must be 1 to 40 printable characters.");
    }
    if (seenLabels.some((existing) => oidcDisplayNamesMatch(existing, label))) {
      throw new Error(`Duplicate OIDC sign-in button label "${label}".`);
    }
    seenLabels.push(label);
  }
  return providers;
}

export function oidcLoginConfigurations(
  environment: Readonly<Record<string, string | undefined>>,
): readonly ConfiguredOidcProvider[] {
  const definedOidcVars = Object.keys(environment).filter(
    (name) => name.startsWith("OCC_AUTH_OIDC_") && environment[name] !== undefined,
  );
  if (environment.OCC_AUTH_OIDC_PROVIDERS !== undefined) {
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
      throw new Error(
        "Legacy OCC_AUTH_OIDC_* variables cannot be combined with OCC_AUTH_OIDC_PROVIDERS.",
      );
    }
    const allowedVars = new Set<string>(["OCC_AUTH_OIDC_PROVIDERS"]);
    const providers: ConfiguredOidcProvider[] = [];
    for (const key of keys) {
      const prefix = `OCC_AUTH_OIDC_${key.replaceAll("-", "_").toUpperCase()}_`;
      for (const suffix of namedProviderSuffixes) {
        allowedVars.add(`${prefix}${suffix}`);
      }
      const scoped: Record<string, string | undefined> = {};
      for (const suffix of [...requiredSuffixes, ...optionalSuffixes]) {
        const value = environment[`${prefix}${suffix}`];
        if (value !== undefined) {
          scoped[`OCC_AUTH_OIDC_${suffix}`] = value;
        }
      }
      const rawDisplayName = environment[`${prefix}DISPLAY_NAME`];
      if (rawDisplayName === undefined) {
        scoped.OCC_AUTH_OIDC_DISPLAY_NAME = key;
      } else {
        const trimmedDisplayName = rawDisplayName.trim();
        if (
          trimmedDisplayName.length === 0 ||
          !OIDC_DISPLAY_NAME_PATTERN.test(trimmedDisplayName)
        ) {
          throw new Error(`${prefix}DISPLAY_NAME must be 1 to 40 printable characters.`);
        }
        scoped.OCC_AUTH_OIDC_DISPLAY_NAME = trimmedDisplayName;
      }
      const rawLegacyCallback = environment[`${prefix}LEGACY_CALLBACK`];
      let route = `oidc/${key}`;
      if (rawLegacyCallback !== undefined) {
        if (rawLegacyCallback === "true") {
          route = "oidc";
        } else if (rawLegacyCallback !== "false") {
          throw new Error(`${prefix}LEGACY_CALLBACK must be true or false.`);
        }
      }
      const config = oidcLoginConfiguration(scoped);
      if (config === undefined) {
        throw new Error(
          "OIDC sign-in requires issuer, authorization URL, token URL, JWKS URL, client ID and client secret.",
        );
      }
      providers.push({ key, route, config });
    }
    const unexpected = definedOidcVars.filter((name) => !allowedVars.has(name)).sort();
    if (unexpected.length > 0) {
      throw new Error(`Unexpected OIDC environment variable: ${unexpected[0]}.`);
    }
    return validateOidcProviders(providers);
  }
  const unexpected = definedOidcVars.filter((name) => !legacyVariableSet.has(name)).sort();
  if (unexpected.length > 0) {
    throw new Error(`Unexpected OIDC environment variable: ${unexpected[0]}.`);
  }
  const config = oidcLoginConfiguration(environment);
  return config === undefined ? [] : validateOidcProviders([{ route: "oidc", config }]);
}

/**
 * The provider instance for an issuer and client: each attached method is then an exact
 * `(iss, sub)` pair for that client. Changing either makes a new instance.
 */
export function oidcProviderId(
  config: Pick<OidcLoginConfiguration, "issuer" | "clientId">,
): string {
  return `oidc:${createHash("sha256").update(`${config.issuer}\0${config.clientId}`).digest("hex")}`;
}

export async function oidcAuthorizationURL(
  config: OidcLoginConfiguration,
  state: string,
  codeVerifier: string,
  redirectURI: string,
  nonce: string,
): Promise<URL> {
  return createAuthorizationURL({
    id: "oidc",
    options: { clientId: config.clientId, clientSecret: config.clientSecret },
    authorizationEndpoint: config.authorizationUrl,
    // Profile claims are requested only for the opt-in enrollment policy.
    scopes:
      config.enrollment === undefined
        ? ["openid"]
        : [...new Set(["openid", "email", "profile", ...config.enrollment.additionalScopes])],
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
      return {
        subject: claims.sub as string,
        enrollment: {
          groupIds: policy.groupIds,
          createAccount: policy.createAccount,
          policyId: policy.policyId,
          profile: oidcEnrollmentProfile(claims, policy.createAccount.requireVerifiedEmail),
        },
      };
    }
    return { subject: claims.sub as string };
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
