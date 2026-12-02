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

export const OIDC_DEFAULT_DISPLAY_NAME = "single sign-on";

const requiredVariables = [
  "OCC_AUTH_OIDC_ISSUER",
  "OCC_AUTH_OIDC_AUTHORIZATION_URL",
  "OCC_AUTH_OIDC_TOKEN_URL",
  "OCC_AUTH_OIDC_JWKS_URL",
  "OCC_AUTH_OIDC_CLIENT_ID",
  "OCC_AUTH_OIDC_CLIENT_SECRET",
] as const;
const optionalVariables = [
  "OCC_SCIM_ANCHOR",
  "OCC_AUTH_OIDC_SCOPES",
  "OCC_AUTH_OIDC_TOKEN_AUTH",
  "OCC_AUTH_OIDC_DISPLAY_NAME",
  "OCC_AUTH_OIDC_ENROLLMENT",
] as const;

const dnsName =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Printable text: no control, format, separator-other or unassigned characters.
const displayNamePattern = /^[^\p{C}\p{Zl}\p{Zp}]{1,40}$/u;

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
    [...requiredVariables, ...optionalVariables].every((name) => environment[name] === undefined)
  ) {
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
  const scopes = oidcScopes(environment.OCC_AUTH_OIDC_SCOPES);
  const anchor = environment.OCC_SCIM_ANCHOR;
  if (
    anchor !== undefined &&
    (!environment.OCC_SCIM_SOURCE || (anchor !== "sub" && anchor !== "oid"))
  ) {
    throw new Error("OCC_SCIM_ANCHOR requires a SCIM source and must be sub or oid.");
  }
  if (anchor === "oid") {
    entraTenant(values.OCC_AUTH_OIDC_ISSUER);
  }
  if (anchor === "oid" && scopes !== undefined && !scopes.includes("profile")) {
    throw new Error("OCC_SCIM_ANCHOR=oid requires the profile scope.");
  }
  if (!displayNamePattern.test(displayName)) {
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
    ...(anchor === undefined ? {} : { directoryAnchor: anchor }),
    ...(scopes === undefined ? {} : { scopes }),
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
      return {
        ...identity,
        enrollment: {
          groupIds: policy.groupIds,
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
  const email = oidcEmail(claims, requireVerifiedEmail);
  if (email === undefined) {
    return undefined;
  }
  const name =
    typeof claims.name === "string" && claims.name.trim().length > 0 ? claims.name.trim() : email;
  if (!name.isWellFormed() || name.includes("\uFFFD") || name.includes("\0") || name.length > 200) {
    return undefined;
  }
  return { email, name, emailVerified: claims.email_verified === true };
}

function oidcEmail(
  claims: Record<string, unknown>,
  requireVerifiedEmail: boolean,
): string | undefined {
  if (
    (Object.hasOwn(claims, "email_verified") && typeof claims.email_verified !== "boolean") ||
    (requireVerifiedEmail && claims.email_verified !== true) ||
    typeof claims.email !== "string"
  ) {
    return undefined;
  }
  const email = claims.email.trim().toLowerCase();
  if (
    !email.isWellFormed() ||
    email.includes("\uFFFD") ||
    email.length > 320 ||
    email.includes("\0") ||
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
  ) {
    return undefined;
  }
  return email;
}
