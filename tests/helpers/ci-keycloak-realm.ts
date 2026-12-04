import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, type TestContext } from "node:test";
import {
  Agent,
  buildConnector,
  getGlobalDispatcher,
  setGlobalDispatcher,
} from "../../apps/controller/node_modules/undici/index.js";
import { asRecord } from "../../packages/utils/src/index.ts";
import { keycloakHost, keycloakTokenHost } from "../../scripts/ci/keycloak.ts";
import {
  keycloakAdminRequestUrl,
  keycloakClientTokenUrl,
  keycloakIssuerOrigin,
} from "./ci-keycloak-urls.ts";

export const keycloakHostPort = Number(process.env.OCC_TEST_KEYCLOAK_HOST_PORT ?? "443");

export function keycloakBrowserRoute(host: string) {
  return `MAP ${host}:443 127.0.0.1:${keycloakHostPort}`;
}

if (keycloakHostPort !== 443) {
  // Route real HTTPS while retaining the Host header and certificate name that OIDC verifies.
  const connect = buildConnector({});
  const dispatcher = new Agent({
    connect(options, callback) {
      if (
        options.protocol === "https:" &&
        (options.port === "" || options.port === "443") &&
        (options.hostname === keycloakHost || options.hostname === keycloakTokenHost)
      ) {
        connect(
          {
            ...options,
            hostname: "127.0.0.1",
            servername: options.hostname,
            port: String(keycloakHostPort),
          },
          callback,
        );
      } else {
        connect(options, callback);
      }
    },
  });
  const original = getGlobalDispatcher();
  setGlobalDispatcher(dispatcher);
  after(async () => {
    setGlobalDispatcher(original);
    await dispatcher.destroy();
  });
}

type RealmAdmin = { username: string; password: string };
type RealmRow = Record<string, unknown> & { id: string };

export interface KeycloakTestRealm {
  readonly realm: string;
  readonly issuer: string;
  readonly authorizationUrl: string;
  readonly tokenUrl: string;
  readonly jwksUrl: string;
}

function isRealmRow(value: unknown): value is RealmRow {
  const id = asRecord(value)?.id;
  return typeof id === "string" && id.length > 0;
}

async function keycloakAdminToken(base: string, admin: RealmAdmin): Promise<string> {
  const token = await fetch(`${base}/realms/master/protocol/openid-connect/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "password",
      client_id: "admin-cli",
      username: admin.username,
      password: admin.password,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(token.status, 200, "the lane administrator signs in to Keycloak");
  const accessToken = asRecord(await token.json())?.access_token;
  assert.ok(
    typeof accessToken === "string" && accessToken.length > 0,
    "invalid Keycloak admin token",
  );
  return accessToken;
}

/** Read a Keycloak collection at the call site, retaining the complete rows for fixture updates. */
export function keycloakRealmRows(value: unknown): readonly RealmRow[] {
  assert.ok(Array.isArray(value), "expected a Keycloak realm collection");
  const rows: readonly unknown[] = value;
  assert.ok(rows.every(isRealmRow), "expected each Keycloak realm row to have an id");
  return rows;
}

/** Calls the Keycloak admin API as the lane's bootstrap administrator. */
export async function keycloakRealmAdmin(
  issuer: string,
  admin: RealmAdmin,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: object,
  realm?: string,
): Promise<unknown> {
  const url = keycloakAdminRequestUrl(issuer, path, realm);
  const accessToken = await keycloakAdminToken(keycloakIssuerOrigin(issuer), admin);
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    assert.fail(
      `Keycloak ${method} ${path} answered HTTP ${response.status}: ${await response.text()}`,
    );
  }
  return response.status === 200 ? response.json() : response;
}

/**
 * Creates a disposable enabled Keycloak realm and removes it when the test finishes.
 * The returned endpoints use the lane's canonical HTTPS host and path layout.
 */
export async function createKeycloakTestRealm(
  t: Pick<TestContext, "after">,
  issuer: string,
  admin: RealmAdmin,
  realmName = `oce-partner-${randomBytes(6).toString("hex")}`,
): Promise<KeycloakTestRealm> {
  assert.match(realmName, /^[a-zA-Z0-9_-]+$/, "disposable Keycloak realm name must be safe");
  assert.ok(
    realmName !== "master" && realmName !== "oce",
    "disposable Keycloak realm must not overwrite master or oce",
  );
  const base = keycloakIssuerOrigin(issuer);
  const accessToken = await keycloakAdminToken(base, admin);
  const created = await fetch(`${base}/admin/realms`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      realm: realmName,
      enabled: true,
      sslRequired: "external",
      registrationAllowed: false,
      resetPasswordAllowed: false,
      rememberMe: false,
      loginWithEmailAllowed: false,
      duplicateEmailsAllowed: false,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!created.ok) {
    assert.fail(
      `Keycloak POST /admin/realms (${realmName}) answered HTTP ${created.status}: ${await created.text()}`,
    );
  }
  t.after(async () => {
    const token = await keycloakAdminToken(base, admin);
    const removed = await fetch(`${base}/admin/realms/${encodeURIComponent(realmName)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!removed.ok && removed.status !== 404) {
      assert.fail(
        `Keycloak DELETE /admin/realms/${realmName} answered HTTP ${removed.status}: ${await removed.text()}`,
      );
    }
  });
  const realmIssuer = `${base}/realms/${realmName}`;
  return {
    realm: realmName,
    issuer: realmIssuer,
    authorizationUrl: `${realmIssuer}/protocol/openid-connect/auth`,
    tokenUrl: `${realmIssuer}/protocol/openid-connect/token`,
    jwksUrl: `${realmIssuer}/protocol/openid-connect/certs`,
  };
}

/** Regenerate one real client's secret, then verify its previous secret no longer authenticates. */
export async function rotateKeycloakClientSecret(
  issuer: string,
  admin: RealmAdmin,
  clientId: string,
  previousSecret: string,
  tokenUrl: string,
  realm?: string,
): Promise<string> {
  const clientTokenUrl = keycloakClientTokenUrl(issuer, tokenUrl, realm);
  const [client] = keycloakRealmRows(
    await keycloakRealmAdmin(
      issuer,
      admin,
      "GET",
      `/clients?clientId=${encodeURIComponent(clientId)}`,
      undefined,
      realm,
    ),
  );
  assert.ok(client, "expected the Keycloak client to rotate");
  const next = asRecord(
    await keycloakRealmAdmin(
      issuer,
      admin,
      "POST",
      `/clients/${client.id}/client-secret`,
      undefined,
      realm,
    ),
  )?.value;
  assert.ok(typeof next === "string" && next.length > 0 && next !== previousSecret);
  const rejected = await fetch(clientTokenUrl, {
    method: "POST",
    headers: {
      authorization: "Basic " + Buffer.from(`${clientId}:${previousSecret}`).toString("base64"),
    },
    // A client authentication failure is distinguishable from a rejection of this unused grant.
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "unused-test-grant" }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(rejected.status, 401);
  const error = asRecord(await rejected.json())?.error;
  assert.ok(typeof error === "string" && ["invalid_client", "unauthorized_client"].includes(error));
  return next;
}
