import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { Pool } from "pg";
import { isBindingValue } from "../../apps/controller/src/auth/session-binding.ts";
import type { HumanAuthenticationAccount } from "../../packages/occ/src/index.ts";
import { cookieHeaderFromSetCookie } from "./auth-session.ts";
import { createOidcProvider, type OidcIssuerEndpoints } from "./oidc-provider.ts";
import type { Credentials, FixtureOidc, SignInApp } from "./postgres-sign-in-installation.ts";
import {
  accountPrincipalId as untypedAccountPrincipalId,
  changeAccount as untypedChangeAccount,
  consoleOrigin as origin,
  createAccount,
  oidcSignIn as untypedOidcSignIn,
  passwordSignIn as untypedPasswordSignIn,
  readAccount as readUntypedAccount,
  signedInHeaders,
} from "./production-sign-in.mjs";
import { injectLocalhost as injectRequest } from "./inject-json.ts";

export type { Credentials, FixtureAccount, SignInApp } from "./postgres-sign-in-installation.ts";
export type App = Pick<SignInApp, "close" | "inject" | "ready">;
export type SessionHeaders = Awaited<ReturnType<typeof signedInHeaders>>;
export { createAccount, signedInHeaders };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

export function text(value: unknown): string {
  assert.ok(typeof value === "string");
  return value;
}

export function integer(value: unknown): number {
  assert.ok(typeof value === "number");
  assert.ok(Number.isInteger(value));
  return value;
}

function assertAccountSnapshot(value: unknown): asserts value is HumanAuthenticationAccount {
  const account = record(value);
  text(account.userId);
  integer(account.version);
  assert.equal(typeof account.disabled, "boolean");
  text(account.principalId);
  assert.ok(Array.isArray(account.methods));
  const methods: unknown[] = account.methods;
  for (const methodValue of methods) {
    const method = record(methodValue);
    text(method.methodId);
    text(method.providerId);
    text(method.subject);
  }
}

export async function readAccount(app: SignInApp, headers: Record<string, string>, userId: string) {
  const value: unknown = await readUntypedAccount(app, headers, userId);
  assertAccountSnapshot(value);
  return value;
}

export type InjectedResponse = {
  statusCode: number;
  body: string;
  headers: Record<string, unknown> & {
    "set-cookie"?: string | string[];
    location?: string;
    "retry-after"?: string | number;
  };
  json(): unknown;
};

function assertInjectedResponse(value: unknown): asserts value is InjectedResponse {
  const response = record(value);
  integer(response.statusCode);
  text(response.body);
  const headers = record(response.headers);
  const cookie = headers["set-cookie"];
  assert.ok(
    cookie === undefined ||
      typeof cookie === "string" ||
      (Array.isArray(cookie) && cookie.every((part: unknown) => typeof part === "string")),
  );
  assert.ok(headers.location === undefined || typeof headers.location === "string");
  const retryAfter = headers["retry-after"];
  assert.ok(
    retryAfter === undefined || typeof retryAfter === "string" || typeof retryAfter === "number",
  );
  assert.equal(typeof response.json, "function");
}

export function response(value: unknown): InjectedResponse {
  assertInjectedResponse(value);
  return value;
}

// Authentication responses and parser errors can include credentials.
export function parseAuthResponse(
  label: string,
  response: Pick<InjectedResponse, "json">,
): unknown {
  try {
    return response.json();
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

export async function authOperation<T>(label: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(`${label} failed`);
  }
}

export function recordData(value: unknown): Record<string, unknown> {
  return record(record(value).data);
}

export async function injectLocalhost(
  app: App,
  method: Parameters<typeof injectRequest>[1],
  url: string,
  options: Parameters<typeof injectRequest>[3] = {},
): Promise<InjectedResponse> {
  return response(await injectRequest(app, method, url, options));
}

type NamedOidcOptions = {
  issuer: string | OidcIssuerEndpoints;
  clientId: string;
  clientSecret: string;
};

function namedProvider(key: string, options: NamedOidcOptions) {
  const { clientId, clientSecret } = options;
  const issuer =
    typeof options.issuer === "string"
      ? {
          issuer: options.issuer,
          authorizationUrl: new URL("/authorize", options.issuer).href,
          tokenUrl: new URL("/oauth/token", options.issuer).href,
          jwksUrl: new URL("/.well-known/jwks.json", options.issuer).href,
        }
      : options.issuer;
  const idp = createOidcProvider({ issuer, clientId, clientSecret });

  const prefix = `OCC_AUTH_OIDC_${key.toUpperCase()}`;
  const name = `occ-oidc-${key}`;
  const settings = {
    [`${prefix}_ISSUER`]: issuer.issuer,
    [`${prefix}_AUTHORIZATION_URL`]: issuer.authorizationUrl,
    [`${prefix}_TOKEN_URL`]: issuer.tokenUrl,
    [`${prefix}_JWKS_URL`]: issuer.jwksUrl,
    [`${prefix}_CLIENT_ID`]: { secretKeyRef: { name, key: "client-id" } },
    [`${prefix}_CLIENT_SECRET`]: { secretKeyRef: { name, key: "client-secret" } },
  };
  const secrets = {
    [`${name}/client-id`]: clientId,
    [`${name}/client-secret`]: clientSecret,
  };

  async function start(
    app: SignInApp,
    route: string,
    authorization: { subject: string; claims?: Record<string, unknown> },
    remoteAddress: string,
  ) {
    const started = await injectLocalhost(app, "POST", `/api/auth/providers/${route}/start`, {
      remoteAddress,
      headers: { origin },
    });
    assert.equal(started.statusCode, 200, `start ${route}`);
    const data = recordData(parseAuthResponse(`start ${route}`, started));
    const attemptId = text(data.attemptId);
    const url = new URL(text(data.url));
    const state = url.searchParams.get("state");
    assert.ok(isBindingValue(attemptId) && isBindingValue(state));
    // This fixture exchanges a code locally. Check where a real browser would go first.
    const endpoint = new URL(issuer.authorizationUrl);
    assert.equal(url.origin, endpoint.origin);
    assert.equal(url.pathname, endpoint.pathname);
    assert.equal(url.searchParams.get("client_id"), clientId);
    assert.equal(
      url.searchParams.get("redirect_uri"),
      `${origin}/api/auth/providers/${route}/callback`,
    );
    const code = idp.authorize(url, authorization);
    const cookie = cookieHeaderFromSetCookie(started.headers["set-cookie"]);

    // A restart or a replay can change the receiving controller or route. Keep the
    // original code, state, browser cookie and client address for every delivery.
    const callback = (receiver: SignInApp, target = route) =>
      injectLocalhost(
        receiver,
        "GET",
        `/api/auth/providers/${target}/callback?state=${state}&code=${code}`,
        { remoteAddress, headers: { cookie } },
      );
    return { attemptId, url, callback };
  }

  return {
    idp,
    settings,
    secrets,
    identity: { issuer: issuer.issuer, clientId },
    expected: { expectedIssuer: issuer.issuer, expectedClientId: clientId },
    start,
  };
}

export function namedOidcProviders(
  t: TestContext,
  options: Record<"corp" | "partner", NamedOidcOptions>,
) {
  const corp = namedProvider("corp", options.corp);
  const partner = namedProvider("partner", options.partner);
  const providers = new Map([
    [new URL(corp.identity.issuer).origin, corp.idp],
    [new URL(partner.identity.issuer).origin, partner.idp],
  ]);
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const idp = providers.get(url.origin);
    return idp ? idp.answer(new Request(input, init)) : originalFetch(input, init);
  });
  return { corp, partner };
}

export async function attachOidc(
  app: SignInApp,
  headers: Record<string, string>,
  userId: string,
  subject: string,
  provider?: { key: string; expectedIssuer: string; expectedClientId: string },
) {
  const { version } = await readAccount(app, headers, userId);
  const path = "/api/auth/accounts/" + userId + "/providers/oidc";
  const identity = { subject, expectedVersion: version };
  if (provider === undefined) {
    return injectLocalhost(app, "POST", path, { headers, body: identity });
  }
  const { key, expectedIssuer, expectedClientId } = provider;
  return injectLocalhost(app, "POST", path + "/" + key, {
    headers,
    body: { ...identity, expectedIssuer, expectedClientId },
  });
}

export async function passwordSignIn(
  app: App,
  origin: string,
  account: Credentials,
  remoteAddress?: string,
): Promise<InjectedResponse> {
  return response(await untypedPasswordSignIn(app, origin, account, remoteAddress));
}

export async function changeAccount(
  app: SignInApp,
  headers: SessionHeaders,
  userId: string,
  operation: string,
  expectedVersion?: number,
): Promise<InjectedResponse> {
  return response(await untypedChangeAccount(app, headers, userId, operation, expectedVersion));
}

export async function accountPrincipalId(pool: Pool, userId: string): Promise<string> {
  return text(await untypedAccountPrincipalId(pool, userId));
}

export async function oidcSignIn(
  app: SignInApp,
  origin: string,
  provider: FixtureOidc,
  authorization: { subject: string },
  remoteAddress: string,
): Promise<{ callback: InjectedResponse }> {
  const result = record(
    await untypedOidcSignIn(app, origin, provider, authorization, remoteAddress),
  );
  return { callback: response(result.callback) };
}

export function responseData(value: { json(): unknown }): unknown {
  return record(value.json()).data;
}

export function events(value: readonly unknown[]): Record<string, unknown>[] {
  return value.map(record);
}

export function number(value: unknown): number {
  assert.ok(typeof value === "number");
  return value;
}

export function first<T>(values: readonly T[]): T {
  const value = values[0];
  assert.ok(value !== undefined);
  return value;
}

function isApp(value: unknown): value is App {
  return (
    isRecord(value) &&
    typeof value.close === "function" &&
    typeof value.inject === "function" &&
    typeof value.ready === "function"
  );
}

export function app(value: unknown): App {
  assert.ok(isApp(value));
  return value;
}
