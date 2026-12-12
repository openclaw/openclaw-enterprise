import {
  createKeycloakTestRealm,
  keycloakHostPort,
  keycloakRealmAdmin,
  keycloakRealmRows,
  rotateKeycloakClientSecret,
} from "../helpers/ci-keycloak-realm.ts";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { keycloakTokenHost } from "../../scripts/ci/keycloak.ts";
import { keycloakAdminRequestUrl, parseKeycloakIssuer } from "../helpers/ci-keycloak-urls.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { asRecord } from "../../packages/utils/src/index.ts";
import { enrollmentWait } from "../helpers/keycloak-enrollment-wait.ts";
import { tlsPeerCertificate } from "../helpers/tls-peer-certificate.ts";
import pg from "pg";
import { launchTrustingBrowser } from "../helpers/trusted-chromium.ts";
import { chromium } from "playwright";
import { oidcLoginConfiguration, oidcProviderId } from "../../apps/controller/src/auth/oidc.ts";
import { providerJSON } from "../../apps/controller/src/auth/provider-transport.ts";
import { createOccMetrics } from "../../apps/controller/src/metrics/index.ts";
import { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { startHttpsIngress } from "../helpers/console-app.mjs";
import { installationRoles } from "../helpers/postgres-sign-in-installation.ts";
import {
  accountPrincipalId,
  authRowCounts,
  bootstrapProductionInstallation,
  clientAddresses,
  composeProductionSignIn,
  createAccount,
  oidcUpgradeSettings,
  readAccount,
  signedInHeaders,
} from "../helpers/production-sign-in.mjs";
import { integer, record, recordData, text } from "../helpers/postgres-sign-in-test-boundaries.ts";
import { waitFor } from "../helpers/wait-for.ts";
import {
  assertScimLifecycle,
  readBrowserSession,
  readKeycloakSecrets,
  registerKeycloakSessionLifecycleCases,
} from "./keycloak-session-lifecycle-cases.ts";

// Real Keycloak, prepared by scripts/ci/prepare.ts for the keycloak-oidc lane
// (docs/testing/kubernetes.md#keycloak-oidc-tests): it imports tests/fixtures/keycloak/realm-oce.json and serves
// https://keycloak.oce.localhost under a per-run CA that this process trusts through
// NODE_EXTRA_CA_CERTS. The browser fills Keycloak's login form, and the controller
// reaches the real token and JWKS endpoints with its production HTTPS transport.
const issuer = process.env.OCC_TEST_KEYCLOAK_ISSUER;
const secretsFile = process.env.OCC_TEST_KEYCLOAK_SECRETS_FILE;
const databaseUrl = process.env.OCC_TEST_DATABASE_URL;
const consolePort = Number(process.env.OCC_TEST_KEYCLOAK_CONSOLE_PORT);
const missing =
  !issuer ||
  !secretsFile ||
  !databaseUrl ||
  !Number.isInteger(consolePort) ||
  !process.env.OCC_TEST_KEYCLOAK_CA_CERT ||
  !process.env.OCC_TEST_KEYCLOAK_CONSOLE_CERT ||
  !process.env.OCC_TEST_KEYCLOAK_CONSOLE_KEY ||
  !process.env.NODE_EXTRA_CA_CERTS;
// The lane fails on a skip; outside it, this names what is missing.
const requiresKeycloak = missing
  ? "requires the keycloak-oidc lane's prepared Keycloak (docs/testing/kubernetes.md#keycloak-oidc-tests)"
  : false;

function modulusBits(n) {
  const bytes = Buffer.from(n, "base64url");
  let leading = 0;
  while (leading < bytes.length && bytes[leading] === 0) {
    leading += 1;
  }
  const top = bytes[leading] ?? 0;
  return (bytes.length - leading - 1) * 8 + (32 - Math.clz32(top));
}

test(
  "Keycloak discovery matches the configured endpoints and its JWKS offers an RS256 key of 2,048 bits or more",
  { skip: requiresKeycloak },
  async () => {
    const secrets = JSON.parse(await readFile(secretsFile, "utf8"));
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    const discovery = await response.json();

    // OCE does no runtime discovery: an operator copies these four values into its
    // configuration. Production parsing must accept them as Keycloak publishes them, which
    // follows the endpoint rules (HTTPS, port 443, DNS hosts, issuer without a port).
    const config = oidcLoginConfiguration({
      OCC_AUTH_OIDC_ISSUER: discovery.issuer,
      OCC_AUTH_OIDC_AUTHORIZATION_URL: discovery.authorization_endpoint,
      OCC_AUTH_OIDC_TOKEN_URL: discovery.token_endpoint,
      OCC_AUTH_OIDC_JWKS_URL: discovery.jwks_uri,
      OCC_AUTH_OIDC_CLIENT_ID: secrets.clientId,
      OCC_AUTH_OIDC_CLIENT_SECRET: secrets.clientSecret,
    });
    // `iss` is compared with the configured string, so it must be the lane's exact issuer.
    assert.equal(config.issuer, issuer);
    assert.equal(config.authorizationUrl, `${issuer}/protocol/openid-connect/auth`);
    assert.equal(config.tokenUrl, `${issuer}/protocol/openid-connect/token`);
    assert.equal(config.jwksUrl, `${issuer}/protocol/openid-connect/certs`);
    assert.ok(discovery.code_challenge_methods_supported.includes("S256"));
    assert.ok(discovery.id_token_signing_alg_values_supported.includes("RS256"));
    for (const method of ["client_secret_post", "client_secret_basic"]) {
      assert.ok(discovery.token_endpoint_auth_methods_supported.includes(method), method);
    }

    // The controller's own bounded transport reads the JWKS, as it does at each callback.
    const jwks = await providerJSON(config.jwksUrl, {}, AbortSignal.timeout(10_000), "jwks");
    const signing = jwks.keys.filter((key) => key.use === "sig" && key.alg === "RS256");
    assert.ok(signing.length > 0, "the realm offers an RS256 signing key");
    for (const key of signing) {
      assert.equal(key.kty, "RSA");
      assert.equal(typeof key.kid, "string");
      assert.ok(key.kid.length > 0);
      assert.ok(modulusBits(key.n) >= 2048, `RS256 key ${key.kid} is at least 2,048 bits`);
    }
  },
);

// The realm's one redirect URI names this origin, so it is OCC_AUTH_BASE_URL.
const origin = `https://console.oce.localhost:${consolePort}`;
const adminEmail = "keycloak-recovery@example.test";
// realm-oce.json fixes alice's user ID, so her subject is known before sign-in.
const aliceSubject = "6f1c1e9a-3d4b-4c55-9a2e-0a11ce000001";

/** @typedef {import("node:test").TestContext} TestContext */
/** @typedef {import("playwright").Page} Page */
/** @typedef {import("playwright").Response} BrowserResponse */
/** @typedef {import("../../apps/controller/src/auth/oidc.ts").OidcTokenAuth} OidcTokenAuth */
/** @typedef {Awaited<ReturnType<typeof prepareInstallation>>} PreparedInstallation */
/** @typedef {Awaited<ReturnType<typeof openPage>>} OpenedPage */

/** @type {Awaited<ReturnType<typeof prepareInstallationFixture>> | undefined} */
let installation;
/** @type {import("playwright").Browser | undefined} */
let browser;
const cleanup = [];
after(async () => {
  for (const close of cleanup.reverse()) {
    await close();
  }
});

/** The Keycloak leaf served on the fixture port, verified against the lane CA. */
async function keycloakLeaf() {
  const ca = await readFile(process.env.OCC_TEST_KEYCLOAK_CA_CERT);
  return tlsPeerCertificate({
    host: "127.0.0.1",
    port: keycloakHostPort,
    servername: new URL(issuer).hostname,
    ca,
  });
}

/**
 * Bootstraps one production Installation for the file, then, as its recovery administrator,
 * creates alice's account and attaches her Keycloak subject. carol has no account.
 * @param {TestContext} t
 */
async function prepareInstallation(t) {
  installation ??= await prepareInstallationFixture(t);
  return installation;
}

/** @param {TestContext} t */
async function prepareInstallationFixture(t) {
  const secrets = readKeycloakSecrets(JSON.parse(await readFile(text(secretsFile), "utf8")));
  const pool = new pg.Pool({ connectionString: databaseUrl });
  cleanup.push(() => pool.end());
  const state = new PostgresPlatformState(pool);
  const authSecret = randomBytes(32).toString("base64url");
  const adminPassword = await bootstrapProductionInstallation(t, {
    databaseUrl,
    email: adminEmail,
    authSecret,
  });
  const admin = await pool.query('SELECT id FROM occ."user" WHERE email = $1', [adminEmail]);
  const recoveryAccount = record(admin.rows[0]);
  const adminId = text(recoveryAccount.id);
  const endpoints = {
    issuer: text(issuer),
    authorizationUrl: `${issuer}/protocol/openid-connect/auth`,
    tokenUrl: `${issuer}/protocol/openid-connect/token`,
    jwksUrl: `${issuer}/protocol/openid-connect/certs`,
  };
  const prepared = {
    pool,
    state,
    secrets,
    endpoints,
    address: clientAddresses("198.21"),
    composition: {
      databaseUrl,
      secrets: {
        "occ-auth/secret": authSecret,
        "occ-oidc-login/client-id": secrets.clientId,
        "occ-oidc-login/client-secret": secrets.clientSecret,
      },
    },
    // The chart's OIDC upgrade, served from the lane's HTTPS origin.
    settings: (/** @type {OidcTokenAuth} */ tokenAuth) =>
      Object.freeze({
        ...oidcUpgradeSettings(adminId, endpoints, { tokenAuth, displayName: "Keycloak" }),
        OCC_AUTH_BASE_URL: origin,
        OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.localhost",
      }),
  };
  const roles = await installationRoles(state, pool);
  const app = await composeProductionSignIn(t, {
    ...prepared.composition,
    settings: prepared.settings("client_secret_post"),
  });
  try {
    const headers = await signedInHeaders(
      app,
      origin,
      { email: adminEmail, password: adminPassword },
      prepared.address(),
    );
    const created = await app.inject({
      method: "POST",
      url: "/api/auth/accounts",
      headers,
      payload: {
        email: "alice@example.test",
        password: randomBytes(24).toString("base64url"),
        roleId: roles.reader.id,
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const aliceId = text(recordData(created.json()).id);
    const attached = await app.inject({
      method: "POST",
      url: `/api/auth/accounts/${aliceId}/providers/oidc`,
      headers,
      payload: {
        subject: aliceSubject,
        expectedVersion: integer(record(await readAccount(app, headers, aliceId)).version),
      },
    });
    assert.equal(attached.statusCode, 200, attached.body);
    return { ...prepared, aliceId, recoveryHeaders: headers, adminId, adminPassword, authSecret };
  } finally {
    await app.close();
  }
}

/** @type {ReturnType<ReturnType<typeof enrollmentWait>>} */
const unmeasured = (_operation, promise) => promise;

/**
 * @typedef {{
 *   settings?: import("../helpers/sign-in-chart.ts").SignInSettings,
 *   secrets?: Record<string, string>,
 *   replaceSettings?: boolean,
 *   metrics?: import("../../apps/controller/src/metrics/index.ts").OccMetrics,
 * }} ConsoleOverrides
 */

/**
 * Composes the production API with `tokenAuth` and listens on loopback behind the lane's
 * HTTPS origin. One composition serves every page a test opens, unless a test explicitly
 * calls `restart(...)` to swap controller settings while keeping the HTTPS ingress bound.
 * @param {TestContext} t
 * @param {OidcTokenAuth} tokenAuth
 * @param {ConsoleOverrides} [overrides]
 */
async function serveConsole(t, tokenAuth, overrides = {}, wait = unmeasured) {
  const prepared = await prepareInstallation(t);
  t.signal.throwIfAborted();
  let closing = false;
  /** @type {Awaited<ReturnType<typeof composeProductionSignIn>> | undefined} */
  let app;
  /** @type {Awaited<ReturnType<typeof startHttpsIngress>> | undefined} */
  let ingress;
  /** @type {number | undefined} */
  let upstreamPort;

  function checkActive() {
    t.signal.throwIfAborted();
    if (closing) {
      throw new Error("Console fixture is closing");
    }
  }

  /** @param {ConsoleOverrides} nextOverrides */
  async function composeAndListen(nextOverrides) {
    const settings = nextOverrides.replaceSettings
      ? (nextOverrides.settings ?? {})
      : { ...prepared.settings(tokenAuth), ...nextOverrides.settings };
    const secrets = nextOverrides.replaceSettings
      ? (nextOverrides.secrets ?? {})
      : { ...prepared.composition.secrets, ...nextOverrides.secrets };
    const nextApp = await composeProductionSignIn(t, {
      databaseUrl,
      settings,
      secrets,
      ...(nextOverrides.metrics === undefined ? {} : { metrics: nextOverrides.metrics }),
    });
    app = nextApp;
    checkActive();
    await nextApp.listen({ host: "127.0.0.1", port: 0 });
    checkActive();
    const address = nextApp.server.address();
    assert.ok(address && typeof address !== "string");
    upstreamPort = address.port;
    return nextApp;
  }

  async function startListeners() {
    const tls = {
      key: await readFile(process.env.OCC_TEST_KEYCLOAK_CONSOLE_KEY),
      cert: await readFile(process.env.OCC_TEST_KEYCLOAK_CONSOLE_CERT),
    };
    // Bind the realm's fixed redirect port before the OS picks a port for the app.
    checkActive();
    ingress = await startHttpsIngress({ port: consolePort, upstreamPort: () => upstreamPort, tls });
    checkActive();
    return composeAndListen(overrides);
  }

  let listening = startListeners();
  t.after(async () => {
    closing = true;
    upstreamPort = undefined;
    // A timeout can race either the initial bind or a replacement. The caller
    // receives the original failure. Drain the operation before closing its app.
    await listening.catch(() => {});
    try {
      if (ingress) {
        await wait("close-ingress", ingress.close());
      }
    } finally {
      if (app) {
        await wait("close-console", app.close());
      }
    }
  });
  await listening;
  checkActive();
  if (browser === undefined) {
    await keycloakLeaf();
    const directory = await mkdtemp(join(tmpdir(), "oce-keycloak-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    checkActive();
    const launched = await launchTrustingBrowser(chromium, directory, {
      caFiles: [text(process.env.OCC_TEST_KEYCLOAK_CA_CERT)],
      hosts: [
        { host: new URL(origin).hostname, address: "127.0.0.1" },
        { host: `${new URL(issuer).hostname}:443`, address: `127.0.0.1:${keycloakHostPort}` },
      ],
    });
    if (closing || t.signal.aborted) {
      await launched.close();
      checkActive();
    }
    browser = launched;
    cleanup.push(() => launched.close());
  }
  return {
    ...prepared,
    upstream: `http://127.0.0.1:${upstreamPort}`,
    getApp: () => {
      assert.ok(app, "expected Console API to be running");
      return app;
    },
    /** @param {ConsoleOverrides} nextOverrides */
    restart: (nextOverrides) => {
      checkActive();
      listening = listening.then(async (previous) => {
        checkActive();
        upstreamPort = undefined;
        app = undefined;
        await wait("close-console", previous.close());
        checkActive();
        return composeAndListen(nextOverrides);
      });
      return listening;
    },
  };
}

/**
 * Waits for the next response on an API path, bounded by Playwright's default timeout.
 * @param {Page} page
 * @param {string} pathname
 */
function nextResponse(page, pathname) {
  const response = page.waitForResponse(
    (candidate) => new URL(candidate.url()).pathname === pathname,
  );
  // A wait a refused flow never satisfies must not surface as an unhandled rejection.
  response.catch(() => {});
  return response;
}

/**
 * Opens a fresh browser context (no Keycloak session) on the served Console. It records each
 * authorization request and the status Keycloak answered it with: 200 is its login form,
 * 302 a redirect from a live Keycloak session.
 * @param {TestContext} t
 * @param {PreparedInstallation} prepared
 * @param {typeof unmeasured} [wait]
 * @param {{ authorizationUrl?: string, callbackPath?: string }} [options]
 */
async function openPage(t, prepared, wait = unmeasured, options = {}) {
  assert.ok(browser, "serveConsole starts the browser");
  const context = await browser.newContext();
  t.after(() => wait("close-context", context.close()));
  const page = await context.newPage();
  const expectedAuthorizationUrl = options.authorizationUrl ?? prepared.endpoints.authorizationUrl;
  const expectedCallbackPath = options.callbackPath ?? callbackPath;
  /** @type {URLSearchParams[]} */
  const authorizations = [];
  /** @type {number[]} */
  const authorizationStatuses = [];
  /** @type {URL[]} */
  const callbacks = [];
  /** @param {URL} url */
  const authorizationUrl = (url) => `${url.origin}${url.pathname}` === expectedAuthorizationUrl;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (authorizationUrl(url)) {
      authorizations.push(url.searchParams);
    }
    if (url.origin === origin && url.pathname === expectedCallbackPath) {
      callbacks.push(url);
    }
  });
  page.on("response", (response) => {
    if (authorizationUrl(new URL(response.url()))) {
      authorizationStatuses.push(response.status());
    }
  });
  return {
    prepared,
    page,
    authorizations,
    authorizationStatuses,
    callbacks,
    callback: nextResponse(page, expectedCallbackPath),
  };
}

/**
 * @param {TestContext} t
 * @param {OidcTokenAuth} tokenAuth
 */
async function openConsole(t, tokenAuth) {
  return openPage(t, await serveConsole(t, tokenAuth));
}

const callbackPath = "/api/auth/providers/oidc/callback";
const resultPath = "/api/auth/providers/oidc/result";

/**
 * Starts sign-in from the Console and fills Keycloak's real login form as `user`.
 * @param {Pick<OpenedPage, "prepared" | "page">} opened
 * @param {string} user
 * @param {string} [password]
 * @param {{
 *   buttonName?: string,
 *   expectedIssuer?: string,
 *   expectedButtons?: readonly string[],
 *   submit?: boolean,
 * }} [options]
 */
async function signInThroughKeycloak({ prepared, page }, user, password, options = {}) {
  await page.goto(`${origin}/console/`);
  const buttonName = options.buttonName ?? "Continue with Keycloak";
  const button = page.getByRole("button", { name: buttonName, exact: true });
  if (options.expectedButtons !== undefined) {
    await button.waitFor();
    assert.deepEqual(
      await page.locator(".auth-providers button").allTextContents(),
      options.expectedButtons,
    );
  }
  await button.click();
  const expected = new URL(options.expectedIssuer ?? issuer);
  const expectedPathPrefix = `${expected.pathname.replace(/\/$/, "")}/`;
  await page.waitForURL((url) =>
    options.expectedIssuer === undefined
      ? url.origin === expected.origin
      : url.origin === expected.origin && url.pathname.startsWith(expectedPathPrefix),
  );
  await page.locator("#username").fill(user);
  await page.locator("#password").fill(password ?? text(prepared.secrets.users[user]?.password));
  if (options.submit !== false) {
    await page.locator("#kc-login").click();
  }
}

/**
 * @param {PreparedInstallation} prepared
 * @param {URLSearchParams[]} authorizations
 * @param {{ clientId?: string, redirectUri?: string, scope?: string }} [expected]
 */
function assertAuthorizationRequest(prepared, authorizations, expected = {}) {
  assert.equal(authorizations.length, 1, "one authorization request reached Keycloak");
  const [parameters] = authorizations;
  assert.ok(parameters);
  assert.equal(parameters.get("response_type"), "code");
  assert.equal(parameters.get("client_id"), expected.clientId ?? prepared.secrets.clientId);
  assert.equal(parameters.get("scope"), expected.scope ?? "openid");
  assert.equal(parameters.get("code_challenge_method"), "S256");
  assert.match(parameters.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.ok((parameters.get("nonce") ?? "").length > 0, "the request carries a nonce");
  assert.ok((parameters.get("state") ?? "").length > 0, "the request carries a state");
  const expectedRedirectUri = expected.redirectUri ?? prepared.secrets.redirectUri;
  assert.equal(parameters.get("redirect_uri"), expectedRedirectUri);
  if (expected.redirectUri === undefined) {
    assert.equal(prepared.secrets.redirectUri, `${origin}${callbackPath}`);
  }
}

/**
 * Follows a started sign-in through the callback and the Console's adoption of its session,
 * checking cookie attributes and optional expected user ID.
 * @param {Page} page
 * @param {Promise<BrowserResponse>} callback
 * @param {Promise<BrowserResponse>} result
 * @param {string | null} expectedUserId
 */
async function assertSignedIn(page, callback, result, expectedUserId) {
  const redirect = await callback;
  assert.equal(redirect.status(), 302);
  assert.equal(redirect.headers().location, "/console/");
  // The Console adopts only the session its own attempt created, then loads signed in.
  const confirmed = await result;
  assert.equal(confirmed.status(), 200);
  await page.waitForURL(/\/console\/(agents|providers|namespaces|settings)/);
  const session = await readBrowserSession(page);
  assert.ok(session, "the Console has an OCE session");
  if (expectedUserId !== null) {
    assert.equal(session.user.id, expectedUserId);
  }
  const cookies = await page.context().cookies(origin);
  const sharedSession = cookies.find(
    (cookie) => cookie.name === "__Secure-openclaw_occ_shared.session_token",
  );
  assert.equal(sharedSession?.domain, ".oce.localhost");
  assert.equal(sharedSession?.secure, true);
  assert.equal(sharedSession?.httpOnly, true);
  assert.equal(
    cookies.find((cookie) => cookie.name === "__Host-occ_known_device")?.domain,
    "console.oce.localhost",
  );
  assert.equal(text(recordData(await confirmed.json()).sessionKey), session.sessionKey);
  return session;
}

/**
 * Follows a started sign-in through the callback and the Console's adoption of its session,
 * and returns that session, which must be alice's.
 * @param {Pick<OpenedPage, "prepared" | "page">} opened
 * @param {Promise<BrowserResponse>} callback
 * @param {Promise<BrowserResponse>} result
 */
async function assertAliceSignedIn({ prepared, page }, callback, result) {
  return assertSignedIn(page, callback, result, prepared.aliceId);
}

/**
 * Signs alice in through Keycloak's login form on a fresh page and checks the request.
 * @param {OpenedPage} opened
 */
async function signInAlice(opened) {
  const result = nextResponse(opened.page, resultPath);
  await signInThroughKeycloak(opened, "alice");
  const session = await assertAliceSignedIn(opened, opened.callback, result);
  assertAuthorizationRequest(opened.prepared, opened.authorizations);
  assert.deepEqual(opened.authorizationStatuses, [200], "Keycloak showed its login form");
  return session;
}

/**
 * @param {PreparedInstallation} prepared
 * @param {string} method
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<unknown>}
 */
const keycloakAdmin = (prepared, method, path, body) =>
  keycloakRealmAdmin(issuer, prepared.secrets.admin, method, path, body);

/** @param {PreparedInstallation} prepared */
async function aliceSessions(prepared) {
  return (
    await prepared.pool.query("SELECT id FROM occ.session WHERE user_id = $1 ORDER BY id", [
      prepared.aliceId,
    ])
  ).rows.map((/** @type {unknown} */ row) => text(record(row).id));
}

test(
  "attached alice signs in through Keycloak with client_secret_post",
  { skip: requiresKeycloak },
  async (t) => {
    await signInAlice(await openConsole(t, "client_secret_post"));
  },
);

test(
  "attached alice signs in through Keycloak with client_secret_basic",
  { skip: requiresKeycloak },
  async (t) => {
    // The two names serve the same realm. A successful sign-in alone can't detect
    // accidental use of the public issuer for either server request.
    const backchannel = `https://${keycloakTokenHost}`;
    assert.ok(process.env.OCC_TEST_KEYCLOAK_TOKEN_ORIGIN === backchannel);
    const { realm } = parseKeycloakIssuer(text(issuer));
    const token = `/realms/${realm}/protocol/openid-connect/token`;
    const keys = `/realms/${realm}/protocol/openid-connect/certs`;
    const prepared = await serveConsole(t, "client_secret_basic", {
      settings: {
        OCC_AUTH_OIDC_TOKEN_URL: backchannel + token,
        OCC_AUTH_OIDC_JWKS_URL: backchannel + keys,
      },
    });
    const opened = await openPage(t, prepared);
    const responses = channel("undici:request:headers");
    /** @type {string[]} */
    const seen = [];
    /** @param {unknown} event */
    function observe(event) {
      const message = asRecord(event);
      const request = asRecord(message?.request);
      if (request?.path !== token && request?.path !== keys) {
        return;
      }
      const method = request.path === token ? "POST" : "GET";
      const ok =
        request.method === method &&
        request.origin === backchannel &&
        asRecord(message?.response)?.statusCode === 200;
      seen.push(ok ? method : "unexpected");
    }
    responses.subscribe(observe);
    try {
      await signInAlice(opened);
    } finally {
      responses.unsubscribe(observe);
    }
    assert.deepEqual(seen, ["POST", "GET"]);
  },
);

registerKeycloakSessionLifecycleCases({
  requiresKeycloak,
  aliceSubject,
  callbackPath,
  resultPath,
  serveConsole,
  openConsole,
  openPage,
  nextResponse,
  signInThroughKeycloak,
  signInAlice,
  assertAliceSignedIn,
  assertAuthorizationRequest,
  keycloakAdmin,
  aliceSessions,
});

test(
  "real Keycloak enrollment enforces groups and email policy without inventing verification",
  { skip: requiresKeycloak, timeout: 300_000 },
  async (t) => {
    const waitForRow = enrollmentWait(t);
    const setup = waitForRow(0);
    const prepared = await setup("prepare-installation", prepareInstallation(t));
    const admin = (wait, method, path, body) =>
      wait(
        method === "DELETE" ? "delete-realm-resource" : "configure-realm",
        keycloakAdmin(prepared, method, path, body),
      );
    // This lane owns the disposable realm. Temporarily suppress its standard
    // email mappings so per-client mappings can exercise absent claims. Restore
    // them before any later lane file uses the realm.
    const scopes = keycloakRealmRows(await admin(setup, "GET", "/client-scopes"));
    const emailScope = scopes.find((scope) => scope.name === "email");
    assert.ok(emailScope);
    const emailMappers = keycloakRealmRows(
      await admin(setup, "GET", `/client-scopes/${emailScope.id}/protocol-mappers/models`),
    );
    for (const mapper of emailMappers) {
      const config = asRecord(mapper.config);
      assert.ok(
        mapper.config === undefined || mapper.config === null || config,
        "invalid Keycloak mapper config",
      );
      await admin(
        setup,
        "PUT",
        `/client-scopes/${emailScope.id}/protocol-mappers/models/${mapper.id}`,
        {
          ...mapper,
          config: { ...config, "id.token.claim": "false" },
        },
      );
      t.after(() =>
        keycloakAdmin(
          prepared,
          "PUT",
          `/client-scopes/${emailScope.id}/protocol-mappers/models/${mapper.id}`,
          mapper,
        ),
      );
    }
    // Each row states independent expectations for strict and permissive policy.
    const cases = [];
    for (const [verification, strict, permissive] of [
      [true, true, true],
      [false, false, true],
      [undefined, false, true],
      ["true", false, false],
      [1, false, false],
      [null, false, false],
      [[], false, false],
      [{}, false, false],
    ]) {
      for (const [requireVerifiedEmail, allowed] of [
        [true, strict],
        [false, permissive],
      ]) {
        cases.push({
          name: `email policy ${requireVerifiedEmail}, claim ${JSON.stringify(verification)}`,
          requireVerifiedEmail,
          verification,
          groups: "members",
          allowed,
        });
      }
    }
    for (const [name, groups, allowed] of [
      ["array", ["other", "members"], true],
      ["missing", undefined, false],
      ["null", null, false],
      ["number", 1, false],
      ["object", {}, false],
      ["empty array", [], false],
      ["mixed array", ["members", 1], false],
      ["case mismatch", "Members", false],
      ["leading space", " members", false],
      ["trailing space", "members ", false],
      ["comma joined", "members,other", false],
    ]) {
      cases.push({
        name: `groups ${name}`,
        groups,
        verification: true,
        requireVerifiedEmail: true,
        allowed,
      });
    }
    for (const email of ["alice@example.test", " ALICE@EXAMPLE.TEST ", null, 42, "not-an-email"]) {
      cases.push({
        name: `invalid or occupied email ${JSON.stringify(email)}`,
        email,
        groups: "members",
        verification: false,
        requireVerifiedEmail: false,
        allowed: false,
      });
    }
    cases.push({
      name: "unsupported token signature",
      groups: "members",
      verification: true,
      requireVerifiedEmail: false,
      signingAlgorithm: "HS256",
      allowed: false,
    });
    for (const [index, scenario] of cases.entries()) {
      await t.test(scenario.name, async (subtest) => {
        const wait = waitForRow(index + 1);
        const username = `enrollment-${randomUUID()}`;
        const password = randomBytes(24).toString("base64url");
        const email = scenario.email === undefined ? `${username}@example.test` : scenario.email;
        const clientId = `client-${randomUUID()}`;
        const clientSecret = randomBytes(32).toString("base64url");
        const mapper = (name, value) => ({
          name,
          protocol: "openid-connect",
          protocolMapper: "oidc-hardcoded-claim-mapper",
          config: {
            "claim.name": name,
            "claim.value": typeof value === "string" ? value : JSON.stringify(value),
            "jsonType.label": typeof value === "string" ? "String" : "JSON",
            "id.token.claim": "true",
            "access.token.claim": "false",
            "userinfo.token.claim": "false",
          },
        });
        // The IdP emits exactly this client's profile claims in its signed token.
        await admin(wait, "POST", "/clients", {
          clientId,
          secret: clientSecret,
          enabled: true,
          protocol: "openid-connect",
          publicClient: false,
          standardFlowEnabled: true,
          redirectUris: [`${origin}${callbackPath}`],
          defaultClientScopes: ["email", "profile"],
          optionalClientScopes: [],
          attributes: { "id.token.signed.response.alg": scenario.signingAlgorithm ?? "RS256" },
          protocolMappers: [
            ...(email === null ? [] : [mapper("email", email)]),
            ...(scenario.groups === undefined ? [] : [mapper("groups", scenario.groups)]),
            ...(scenario.verification === undefined
              ? []
              : [mapper("email_verified", scenario.verification)]),
          ],
        });
        const [client] = keycloakRealmRows(
          await admin(wait, "GET", `/clients?clientId=${clientId}`),
        );
        assert.ok(client);
        subtest.after(() => admin(wait, "DELETE", `/clients/${client.id}`));
        await admin(wait, "POST", "/users", {
          username,
          enabled: true,
          firstName: "Enrollment",
          lastName: "User",
          email: `${username}@example.test`,
          emailVerified: true,
          credentials: [{ type: "password", value: password, temporary: false }],
        });
        const [user] = keycloakRealmRows(
          await admin(wait, "GET", `/users?username=${username}&exact=true`),
        );
        assert.ok(user);
        subtest.after(() => admin(wait, "DELETE", `/users/${user.id}`));
        const query = (sql, values) => wait("query-users", prepared.pool.query(sql, values));
        const count = async () =>
          (await query('SELECT count(*)::int AS n FROM occ."user"')).rows[0].n;
        const before = await count();
        await wait(
          "serve-console",
          serveConsole(
            subtest,
            "client_secret_post",
            {
              secrets: {
                "occ-oidc-login/client-id": clientId,
                "occ-oidc-login/client-secret": clientSecret,
              },
              settings: {
                OCC_AUTH_OIDC_ENROLLMENT: JSON.stringify({
                  admission: { groupsClaim: "groups", anyOf: ["members"] },
                  createAccount: {
                    enabled: true,
                    role: null,
                    requireVerifiedEmail: scenario.requireVerifiedEmail,
                  },
                  groupIds: [],
                }),
              },
            },
            wait,
          ),
        );
        const open = async () => {
          const flow = await wait("open-page", openPage(subtest, prepared, wait));
          await wait("sign-in", signInThroughKeycloak(flow, username, password));
          const callback = await wait("wait-for-callback", flow.callback);
          return { flow, callback };
        };
        const { flow, callback } = await open();
        if (!scenario.allowed) {
          assert.match(callback.headers().location, /authError=oidc/);
          assert.equal(await count(), before, "denial cannot create an account");
          return;
        }
        assert.equal(callback.headers().location, "/console/");
        await wait(
          "wait-for-console",
          flow.page.waitForURL(/\/console\/(agents|providers|namespaces|settings)/),
        );
        const { rows } = await query('SELECT id, email_verified FROM occ."user" WHERE email = $1', [
          email,
        ]);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].email_verified, scenario.verification === true);
        assert.equal(await count(), before + 1);
        const { callback: returning } = await open();
        assert.equal(returning.headers().location, "/console/");
        assert.equal(await count(), before + 1, "returning login reuses the account");
        assert.equal(
          (await query('SELECT id FROM occ."user" WHERE email = $1', [email])).rows[0].id,
          rows[0].id,
        );
      });
    }
  },
);

/** @param {{ key: string, displayName: string, legacyCallback?: boolean }} provider */
function providerPaths(provider) {
  const route = provider.legacyCallback === true ? "oidc" : `oidc/${provider.key}`;
  return {
    buttonName: `Continue with ${provider.displayName}`,
    startPath: `/api/auth/providers/${route}/start`,
    callbackPath: `/api/auth/providers/${route}/callback`,
    resultPath: `/api/auth/providers/${route}/result`,
  };
}

/** Builds clean named multi-provider OIDC settings without legacy OCC_AUTH_OIDC_* variables. */
function buildMultiProviderConfig(prepared, providers, extraSettings = {}) {
  const settings = {
    OCC_AUTH_SECRET: { secretKeyRef: { name: "occ-auth", key: "secret" } },
    OCC_AUTH_BASE_URL: origin,
    OCC_AUTH_RECOVERY_USER_ID: prepared.adminId,
    OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
    OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.localhost",
    OCC_GATEWAY_API_KEY_PATH: "/etc/openclaw/gateway-api-key/key",
    ...extraSettings,
    OCC_AUTH_OIDC_PROVIDERS: providers.map((p) => p.key).join(","),
  };
  const secrets = { "occ-auth/secret": prepared.authSecret };
  for (const p of providers) {
    const prefix = `OCC_AUTH_OIDC_${p.key.replaceAll("-", "_").toUpperCase()}_`;
    const secret = `occ-oidc-${p.key}`;
    Object.assign(settings, {
      [`${prefix}ISSUER`]: p.endpoints.issuer,
      [`${prefix}AUTHORIZATION_URL`]: p.endpoints.authorizationUrl,
      [`${prefix}TOKEN_URL`]: p.endpoints.tokenUrl,
      [`${prefix}JWKS_URL`]: p.endpoints.jwksUrl,
      [`${prefix}CLIENT_ID`]: { secretKeyRef: { name: secret, key: "client-id" } },
      [`${prefix}CLIENT_SECRET`]: { secretKeyRef: { name: secret, key: "client-secret" } },
      [`${prefix}TOKEN_AUTH`]: "client_secret_post",
      [`${prefix}DISPLAY_NAME`]: p.displayName,
      ...(p.legacyCallback ? { [`${prefix}LEGACY_CALLBACK`]: "true" } : {}),
      ...(p.enrollment ? { [`${prefix}ENROLLMENT`]: JSON.stringify(p.enrollment) } : {}),
    });
    secrets[`${secret}/client-id`] = p.clientId;
    secrets[`${secret}/client-secret`] = p.clientSecret;
  }
  return { replaceSettings: true, settings, secrets };
}

function groupMembershipMapper(claimName) {
  return {
    name: `OCE ${claimName} claim`,
    protocol: "openid-connect",
    protocolMapper: "oidc-group-membership-mapper",
    consentRequired: false,
    config: {
      "claim.name": claimName,
      "full.path": "false",
      "id.token.claim": "true",
      "access.token.claim": "false",
      "userinfo.token.claim": "false",
    },
  };
}

/** Admin CRUD helper for one Keycloak realm; registers `t.after` deletes when `cleanup` is true. */
function realmFixture(t, realmIssuer, admin, cleanup) {
  const call = (method, path, body) => keycloakRealmAdmin(realmIssuer, admin, method, path, body);
  async function create(collection, body, query, match = (row) => Boolean(row)) {
    const created = await call("POST", collection, body);
    // Record ownership before the lookup so even a failed read leaves a cleanup target.
    assert.ok(created instanceof Response && created.status === 201);
    const prefix = keycloakAdminRequestUrl(realmIssuer, collection) + "/";
    const location = created.headers.get("location");
    assert.ok(location && location.startsWith(prefix), "Unexpected Keycloak creation location");
    const id = location.slice(prefix.length);
    assert.ok(/^[A-Za-z0-9_-]+$/.test(id), "Expected one Keycloak resource ID");
    if (cleanup) {
      t.after(() => call("DELETE", `${collection}/${id}`));
    }
    const row = keycloakRealmRows(await call("GET", `${collection}?${query}`)).find(match);
    assert.ok(row && row.id === id, `expected created Keycloak row in ${collection}`);
    return row;
  }
  return {
    async client(clientId, redirectUri, protocolMappers = []) {
      const clientSecret = randomBytes(32).toString("base64url");
      await create(
        "/clients",
        {
          clientId,
          secret: clientSecret,
          enabled: true,
          protocol: "openid-connect",
          publicClient: false,
          standardFlowEnabled: true,
          directAccessGrantsEnabled: false,
          redirectUris: [redirectUri],
          attributes: { "pkce.code.challenge.method": "S256" },
          ...(protocolMappers.length === 0 ? {} : { protocolMappers }),
        },
        `clientId=${encodeURIComponent(clientId)}`,
      );
      return { clientId, clientSecret };
    },
    async group(name) {
      const row = await create(
        "/groups",
        { name },
        `search=${encodeURIComponent(name)}&exact=true`,
        (candidate) => candidate.name === name,
      );
      return { id: row.id, name };
    },
    async user(username, groupIds = []) {
      const password = randomBytes(24).toString("base64url");
      const row = await create(
        "/users",
        {
          username,
          enabled: true,
          firstName: "Test",
          lastName: "User",
          email: `${username}@example.test`,
          emailVerified: true,
          credentials: [{ type: "password", value: password, temporary: false }],
        },
        `username=${encodeURIComponent(username)}&exact=true`,
      );
      for (const groupId of groupIds) {
        await call("PUT", `/users/${row.id}/groups/${groupId}`);
      }
      return { id: row.id, username, password };
    },
  };
}

/** Creates a disposable partner realm alongside `oce`, plus PKCE-S256 `corp` and `partner` clients. */
async function createTwoRealmPair(t, prepared, label, options = {}) {
  const suffix = randomBytes(4).toString("hex");
  const { admin } = prepared.secrets;
  const partnerRealm = await createKeycloakTestRealm(
    t,
    prepared.endpoints.issuer,
    admin,
    `oce-partner-${suffix}`,
  );
  const corp = realmFixture(t, prepared.endpoints.issuer, admin, true);
  // Disposable partner realm removal deletes its clients, groups, and users together.
  const partner = realmFixture(t, partnerRealm.issuer, admin, false);
  const corpCreds = await corp.client(
    `corp-${label}-${suffix}`,
    `${origin}${callbackPath}`,
    options.corpMappers,
  );
  const partnerCreds = await partner.client(
    `partner-${label}-${suffix}`,
    `${origin}/api/auth/providers/oidc/partner/callback`,
    options.partnerMappers,
  );
  const corpProvider = {
    key: "corp",
    endpoints: prepared.endpoints,
    ...corpCreds,
    displayName: "Corp Keycloak",
    legacyCallback: true,
  };
  const partnerProvider = {
    key: "partner",
    endpoints: partnerRealm,
    ...partnerCreds,
    displayName: "Partner Keycloak",
  };
  return { suffix, partnerRealm, corp, partner, corpProvider, partnerProvider };
}

/** Creates an unprivileged human account and binds each `(provider, subject)` pinning issuer/client. */
async function setupDualAccount(app, prepared, email, bindings) {
  const adminHeaders = await signedInHeaders(
    app,
    origin,
    { email: adminEmail, password: prepared.adminPassword },
    prepared.address(),
  );
  const account = await createAccount(app, adminHeaders, {
    email,
    password: randomBytes(24).toString("base64url"),
  });
  for (const [provider, subject] of bindings) {
    const response = await app.inject({
      method: "POST",
      url: `/api/auth/accounts/${account.id}/providers/oidc/${provider.key}`,
      headers: adminHeaders,
      payload: {
        subject,
        expectedIssuer: provider.endpoints.issuer,
        expectedClientId: provider.clientId,
        expectedVersion: integer(record(await readAccount(app, adminHeaders, account.id)).version),
      },
    });
    assert.equal(response.statusCode, 200, response.body);
  }
  const principalId = await accountPrincipalId(prepared.pool, account.id);
  return { adminHeaders, account, principalId };
}

async function serveMultiProviderConsole(t, prepared, providers, extraSettings = {}, options = {}) {
  const config = (next, nextExtra) => ({
    ...buildMultiProviderConfig(prepared, next, nextExtra),
    ...(options.metrics === undefined ? {} : { metrics: options.metrics }),
  });
  const served = await serveConsole(t, "client_secret_post", config(providers, extraSettings));
  return {
    getApp: served.getApp,
    restart: (next, nextExtra = extraSettings) => served.restart(config(next, nextExtra)),
  };
}

async function startProviderSignIn(t, prepared, provider, user, options = {}) {
  const paths = providerPaths(provider);
  const opened = await openPage(t, prepared, unmeasured, {
    authorizationUrl: provider.endpoints.authorizationUrl,
    callbackPath: paths.callbackPath,
  });
  const result = nextResponse(opened.page, paths.resultPath);
  const startUrl = `${origin}${paths.startPath}`;
  /** @type {Record<string, unknown> | undefined} */
  let start;
  /** @param {import("playwright-core").Route} route */
  const captureStart = async (route) => {
    const response = await route.fetch();
    const body = await response.body();
    assert.equal(response.status(), 200);
    start = recordData(JSON.parse(body.toString("utf8")));
    await route.fulfill({ response, body });
  };
  await opened.page.route(startUrl, captureStart);
  try {
    await signInThroughKeycloak(opened, user.username, user.password, {
      buttonName: paths.buttonName,
      expectedIssuer: provider.endpoints.issuer,
      expectedButtons: options.expectedButtons,
      submit: options.submit,
    });
  } finally {
    await opened.page.unroute(startUrl, captureStart);
  }
  assert.ok(start, `expected ${paths.startPath} response`);
  return { opened, paths, result, start };
}

async function completeProviderSignIn(t, prepared, provider, user, options = {}) {
  const { opened, paths, result } = await startProviderSignIn(t, prepared, provider, user, options);
  const session = await assertSignedIn(
    opened.page,
    opened.callback,
    result,
    options.expectedUserId ?? null,
  );
  assertAuthorizationRequest(prepared, opened.authorizations, {
    clientId: provider.clientId,
    redirectUri: `${origin}${paths.callbackPath}`,
    scope: provider.enrollment === undefined ? "openid" : "openid email profile",
  });
  assert.deepEqual(opened.authorizationStatuses, [200], "Keycloak showed its login form");
  return { ...opened, session };
}

async function assertCallbackRefused(page, callback, location, message) {
  const redirect = await callback;
  assert.equal(redirect.status(), 302);
  assert.equal(redirect.headers().location, location);
  await page.getByText(message).first().waitFor();
  assert.equal(await readBrowserSession(page), null);
}

async function signInRecoveryBrowser(t, prepared, waitForButton) {
  const { page } = await openPage(t, prepared);
  await page.goto(`${origin}/console/`);
  await page.getByRole("button", { name: waitForButton, exact: true }).waitFor();
  const recovery = page.getByRole("button", { name: "Recovery sign-in" });
  if (await recovery.isVisible()) {
    await recovery.click();
  }
  await page.locator("#username").fill(adminEmail);
  await page.locator("#password").fill(prepared.adminPassword);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(/\/console\/(agents|providers|namespaces|settings)/);
  const session = await readBrowserSession(page);
  assert.equal(session?.user.id, prepared.adminId);
  return { page, session };
}

function browserApiFetch(page, path, { method = "GET", body, sessionKey } = {}) {
  return page.evaluate(
    async ({ target, method: m, body: payload, key }) => {
      const response = await fetch(target, {
        method: m,
        headers: {
          ...(key ? { "x-occ-session-key": key } : {}),
          ...(payload ? { "content-type": "application/json" } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      const textBody = await response.text();
      try {
        return { status: response.status, json: JSON.parse(textBody), text: textBody };
      } catch {
        return { status: response.status, json: null, text: textBody };
      }
    },
    { target: path, method, body, key: sessionKey },
  );
}

test(
  "two Keycloak realms with distinct RS256 JWKS sign in the same admin-attached user with equivalent scoped namespace access",
  { skip: requiresKeycloak, timeout: 120_000 },
  async (t) => {
    const prepared = await prepareInstallation(t);
    const { suffix, partnerRealm, corp, partner, corpProvider, partnerProvider } =
      await createTwoRealmPair(t, prepared, "rbac");
    assert.notEqual(partnerRealm.issuer, prepared.endpoints.issuer);

    const rs256Kids = async (jwksUrl) =>
      (await providerJSON(jwksUrl, {}, AbortSignal.timeout(10_000), "jwks")).keys
        .filter((key) => key.use === "sig" && key.alg === "RS256")
        .map((key) => key.kid);
    const [corpKids, partnerKids] = await Promise.all([
      rs256Kids(prepared.endpoints.jwksUrl),
      rs256Kids(partnerRealm.jwksUrl),
    ]);
    assert.ok(corpKids.length > 0 && partnerKids.length > 0);
    assert.ok(
      partnerKids.every((kid) => !corpKids.includes(kid)),
      "realms use disjoint RS256 kids",
    );

    const corpUser = await corp.user(`alice-corp-${suffix}`);
    const partnerUser = await partner.user(`alice-partner-${suffix}`);
    const server = await serveMultiProviderConsole(t, prepared, [corpProvider, partnerProvider]);
    const app = server.getApp();
    const { adminHeaders, account, principalId } = await setupDualAccount(
      app,
      prepared,
      `alice-multi-${suffix}@example.test`,
      [
        [corpProvider, corpUser.id],
        [partnerProvider, partnerUser.id],
      ],
    );

    const boundMethods = (
      await prepared.pool.query(
        "SELECT provider_id, account_id FROM occ.account WHERE user_id = $1 AND identity_only ORDER BY provider_id",
        [account.id],
      )
    ).rows.map((row) => [text(record(row).provider_id), text(record(row).account_id)]);
    const methodEntry = (p, sub) => [
      oidcProviderId({ issuer: p.endpoints.issuer, clientId: p.clientId }),
      sub,
    ];
    assert.deepEqual(
      boundMethods,
      [methodEntry(corpProvider, corpUser.id), methodEntry(partnerProvider, partnerUser.id)].sort(
        ([left], [right]) => left.localeCompare(right),
      ),
    );

    const createReadyNamespace = async (name) => {
      const res = await app.inject({
        method: "POST",
        url: "/namespaces",
        headers: adminHeaders,
        payload: { name },
      });
      assert.equal(res.statusCode, 201, res.body);
      const id = text(recordData(res.json()).id);
      await prepared.state.transact((u) =>
        u.namespaces.transitionNamespaceStatus(id, ["provisioning", "ready"], "ready"),
      );
      return id;
    };
    const nsAllowed = await createReadyNamespace(`Multi-OIDC Allowed ${suffix}`);
    const nsSibling = await createReadyNamespace(`Multi-OIDC Sibling ${suffix}`);

    const roleId = `role-ns-read-${suffix}`;
    await prepared.pool.query(
      "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, $2, 'Namespace read', $3::jsonb)",
      [roleId, nsAllowed, JSON.stringify([{ action: "read", resourceKind: "namespace" }])],
    );
    await prepared.pool.query(
      "INSERT INTO occ.iam_access_bindings (id, namespace_id, identity_subject_id, role_id, resource_kind, resource_id) VALUES ($1, $2, $3, $4, 'namespace', $2)",
      [`binding-ns-${suffix}`, nsAllowed, principalId, roleId],
    );

    const expectedButtons = ["Continue with Corp Keycloak", "Continue with Partner Keycloak"];
    const assertScopedAccess = async (page, session) => {
      assert.equal(session.user.id, account.id);
      assert.equal(await accountPrincipalId(prepared.pool, session.user.id), principalId);
      const auth = { sessionKey: session.sessionKey };
      const allowed = await browserApiFetch(page, `/namespaces/${nsAllowed}`, auth);
      assert.equal(allowed.status, 200, allowed.text);
      assert.equal(text(recordData(allowed.json).id), nsAllowed);
      const agents = await browserApiFetch(page, `/namespaces/${nsAllowed}/agents`, auth);
      assert.equal(agents.status, 200, agents.text);
      assert.deepEqual(record(agents.json).data, []);
      for (const path of [
        `/namespaces/${nsSibling}`,
        `/namespaces/${nsSibling}/agents`,
        "/installation",
      ]) {
        assert.equal((await browserApiFetch(page, path, auth)).status, 403, path);
      }
      assert.equal(
        (
          await browserApiFetch(page, "/namespaces", {
            ...auth,
            method: "POST",
            body: { name: `Forbidden ${suffix}` },
          })
        ).status,
        403,
      );
    };

    const corpSignedIn = await completeProviderSignIn(t, prepared, corpProvider, corpUser, {
      expectedUserId: account.id,
      expectedButtons,
    });
    await assertScopedAccess(corpSignedIn.page, corpSignedIn.session);

    const partnerSignedIn = await completeProviderSignIn(
      t,
      prepared,
      partnerProvider,
      partnerUser,
      { expectedUserId: account.id, expectedButtons },
    );
    assert.notEqual(partnerSignedIn.session.sessionKey, corpSignedIn.session.sessionKey);
    await assertScopedAccess(partnerSignedIn.page, partnerSignedIn.session);
  },
);

test(
  "separate Keycloak realms parse group-membership mappers under independent enrollment policies",
  { skip: requiresKeycloak, timeout: 120_000 },
  async (t) => {
    const prepared = await prepareInstallation(t);
    const { suffix, corp, partner, corpProvider, partnerProvider } = await createTwoRealmPair(
      t,
      prepared,
      "enroll",
      {
        corpMappers: [groupMembershipMapper("groups")],
        partnerMappers: [groupMembershipMapper("teams")],
      },
    );

    const [corpRoleId, partnerRoleId] = [`role-corp-${suffix}`, `role-partner-${suffix}`];
    const [corpGroupId, partnerGroupId] = [`group-corp-${suffix}`, `group-partner-${suffix}`];
    await prepared.pool.query(
      "INSERT INTO occ.iam_roles (id, namespace_id, name, permissions) VALUES ($1, NULL, 'Corp Role', $2::jsonb), ($3, NULL, 'Partner Role', $4::jsonb)",
      [
        corpRoleId,
        JSON.stringify([{ action: "read", resourceKind: "installation" }]),
        partnerRoleId,
        JSON.stringify([{ action: "read", resourceKind: "preset" }]),
      ],
    );
    await prepared.pool.query(
      "INSERT INTO occ.iam_groups (id, namespace_id, name) VALUES ($1, NULL, 'Corp Group'), ($2, NULL, 'Partner Group')",
      [corpGroupId, partnerGroupId],
    );

    const corpGroup = await corp.group(`employees-${suffix}`);
    const corpUser = await corp.user(`corp-emp-${suffix}`, [corpGroup.id]);
    const partnerGroup = await partner.group(`partners-${suffix}`);
    const guestGroup = await partner.group(`guests-${suffix}`);
    const partnerUser = await partner.user(`partner-ok-${suffix}`, [partnerGroup.id]);
    const guestUser = await partner.user(`partner-guest-${suffix}`, [guestGroup.id]);

    const policy = (groupsClaim, groupName, roleId, groupId) => ({
      admission: { groupsClaim, anyOf: [groupName] },
      createAccount: {
        enabled: true,
        role: { id: roleId, scope: "installation" },
        requireVerifiedEmail: true,
      },
      groupIds: [groupId],
    });
    const enrolledCorp = {
      ...corpProvider,
      enrollment: policy("groups", corpGroup.name, corpRoleId, corpGroupId),
    };
    const enrolledPartner = {
      ...partnerProvider,
      enrollment: policy("teams", partnerGroup.name, partnerRoleId, partnerGroupId),
    };
    await serveMultiProviderConsole(t, prepared, [enrolledCorp, enrolledPartner]);

    const queryIds = async (sql, id) =>
      (await prepared.pool.query(sql, [id])).rows.map((row) => text(record(row).id));
    const assertEnrolled = async (provider, user, roleId, groupId, installStatus) => {
      const signedIn = await completeProviderSignIn(t, prepared, provider, user);
      const pid = await accountPrincipalId(prepared.pool, signedIn.session.user.id);
      assert.deepEqual(
        await queryIds(
          "SELECT role_id AS id FROM occ.iam_access_bindings WHERE identity_subject_id = $1 ORDER BY role_id",
          pid,
        ),
        [roleId],
      );
      assert.deepEqual(
        await queryIds(
          "SELECT group_id AS id FROM occ.iam_group_memberships WHERE principal_id = $1 ORDER BY group_id",
          pid,
        ),
        [groupId],
      );
      const res = await browserApiFetch(signedIn.page, "/installation", {
        sessionKey: signedIn.session.sessionKey,
      });
      assert.equal(res.status, installStatus);
      return signedIn.session.user.id;
    };

    const corpUserId = await assertEnrolled(enrolledCorp, corpUser, corpRoleId, corpGroupId, 200);
    const partnerUserId = await assertEnrolled(
      enrolledPartner,
      partnerUser,
      partnerRoleId,
      partnerGroupId,
      403,
    );
    assert.notEqual(partnerUserId, corpUserId);

    const beforeRefusal = await authRowCounts(prepared.pool);
    const refused = await startProviderSignIn(t, prepared, enrolledPartner, guestUser);
    await assertCallbackRefused(
      refused.opened.page,
      refused.opened.callback,
      "/console/?authError=oidc/partner",
      "Could not sign in with Partner Keycloak",
    );
    // An unmatched callback has the same redirect but never writes a login audit.
    assert.equal(refused.opened.callbacks.length, 1);
    const [returned] = refused.opened.callbacks;
    assert.ok(returned);
    const callback = returned.searchParams;
    const original = new URL(text(refused.start.url)).searchParams;
    assert.match(text(original.get("state")), /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(callback.getAll("state"), original.getAll("state"));
    assert.equal(callback.has("error"), false);
    assert.equal(callback.getAll("code").length, 1);
    assert.ok(callback.get("code"));
    const attemptId = text(refused.start.attemptId);
    assert.match(attemptId, /^[A-Za-z0-9_-]{43}$/);
    const audit = await waitFor("refused partner enrollment login audit", async () => {
      const events = await prepared.state.transact((unit) => unit.audit.list());
      return events.some(
        (event) =>
          event.action === "authentication.login" && event.details?.attemptId === attemptId,
      )
        ? events
        : undefined;
    });
    const matches = audit.filter(
      (event) => event.action === "authentication.login" && event.details?.attemptId === attemptId,
    );
    assert.equal(matches.length, 1);
    const [denial] = matches;
    assert.ok(denial);
    assert.equal(denial.outcome, "denied");
    assert.equal(denial.details?.provider, "oidc");
    assert.equal(
      denial.details?.providerId,
      oidcProviderId({
        issuer: enrolledPartner.endpoints.issuer,
        clientId: enrolledPartner.clientId,
      }),
    );
    assert.deepEqual(await authRowCounts(prepared.pool), beforeRefusal);

    // Only the missing membership changes before this same user retries.
    await keycloakRealmAdmin(
      enrolledPartner.endpoints.issuer,
      prepared.secrets.admin,
      "PUT",
      `/users/${encodeURIComponent(guestUser.id)}/groups/${encodeURIComponent(partnerGroup.id)}`,
    );
    const admitted = await assertEnrolled(
      enrolledPartner,
      guestUser,
      partnerRoleId,
      partnerGroupId,
      403,
    );
    assert.notEqual(admitted, partnerUserId);
    assert.notEqual(admitted, corpUserId);
  },
);

test(
  "Keycloak partner client secret rotation and provider removal isolate sessions and preserve sibling sign-in",
  { skip: requiresKeycloak, timeout: 120_000 },
  async (t) => {
    const prepared = await prepareInstallation(t);
    const { suffix, partnerRealm, corp, partner, corpProvider, partnerProvider } =
      await createTwoRealmPair(t, prepared, "rotate");
    const corpUser = await corp.user(`alice-rot-corp-${suffix}`);
    const partnerUser = await partner.user(`alice-rot-partner-${suffix}`);

    const metrics = createOccMetrics("api");
    const unmatchedOidcCallbacks = async () => {
      const count =
        /^occ_sign_in_unmatched_callbacks_total\{[^}]*provider="oidc"[^}]*\} (\d+)$/m.exec(
          await metrics.exposition(),
        )?.[1];
      assert.ok(count !== undefined, "oidc unmatched callback counter is present");
      return Number(count);
    };
    const server = await serveMultiProviderConsole(
      t,
      prepared,
      [corpProvider, partnerProvider],
      { OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only" },
      { metrics },
    );
    const { account, principalId } = await setupDualAccount(
      server.getApp(),
      prepared,
      `alice-rot-${suffix}@example.test`,
      [
        [corpProvider, corpUser.id],
        [partnerProvider, partnerUser.id],
      ],
    );

    const corpActive = await completeProviderSignIn(t, prepared, corpProvider, corpUser, {
      expectedUserId: account.id,
    });
    const partnerActive = await completeProviderSignIn(t, prepared, partnerProvider, partnerUser, {
      expectedUserId: account.id,
    });
    const recoveryActive = await signInRecoveryBrowser(t, prepared, "Continue with Corp Keycloak");

    // Pause an in-flight partner login on Keycloak's form before rotating partner's client secret.
    const inFlight = await startProviderSignIn(t, prepared, partnerProvider, partnerUser, {
      submit: false,
    });
    assertAuthorizationRequest(prepared, inFlight.opened.authorizations, {
      clientId: partnerProvider.clientId,
      redirectUri: `${origin}${inFlight.paths.callbackPath}`,
    });
    assert.deepEqual(
      inFlight.opened.authorizationStatuses,
      [200],
      "Keycloak showed its login form for the paused partner sign-in",
    );
    const originalState = text(inFlight.opened.authorizations[0]?.get("state"));
    assert.match(originalState, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(inFlight.opened.callbacks.length, 0, "no callback before submitting paused login");

    // Rotate partner's secret in live Keycloak (verifies direct HTTP 401 for the previous secret).
    const rotatedSecret = await rotateKeycloakClientSecret(
      partnerRealm.issuer,
      prepared.secrets.admin,
      partnerProvider.clientId,
      partnerProvider.clientSecret,
      partnerRealm.tokenUrl,
    );

    // Before restart, the controller's stale partner secret fails closed while corp stays unaffected.
    const beforeStale = await authRowCounts(prepared.pool);
    const stale = await startProviderSignIn(t, prepared, partnerProvider, partnerUser);
    await assertCallbackRefused(
      stale.opened.page,
      stale.opened.callback,
      "/console/?authError=oidc/partner&authReason=provider-unavailable",
      "Partner Keycloak sign-in is unavailable right now",
    );
    assert.deepEqual(await authRowCounts(prepared.pool), beforeStale);
    await completeProviderSignIn(t, prepared, corpProvider, corpUser, {
      expectedUserId: account.id,
    });

    // After restart with the rotated secret, existing sessions stay valid, the pre-rotation attempt
    // fails closed on secret-digest mismatch, and a fresh partner login succeeds.
    const rotatedPartner = { ...partnerProvider, clientSecret: rotatedSecret };
    await server.restart([corpProvider, rotatedPartner]);
    assert.equal((await readBrowserSession(corpActive.page))?.user.id, account.id);
    assert.equal((await readBrowserSession(partnerActive.page))?.user.id, account.id);
    assert.equal((await readBrowserSession(recoveryActive.page))?.user.id, prepared.adminId);

    const attemptCookies = (await inFlight.opened.page.context().cookies(origin)).filter(
      (cookie) => cookie.name === "__Host-occ_login_attempt",
    );
    assert.equal(attemptCookies.length, 1, "paused browser kept its attempt binding cookie");
    const [attemptCookie] = attemptCookies;
    assert.ok(attemptCookie);
    assert.match(attemptCookie.value, /^[A-Za-z0-9_-]{43}$/);
    const loginAudits = async () =>
      (await prepared.state.transact((u) => u.audit.list())).filter(
        ({ action }) => action === "authentication.login",
      );
    const beforePreRotation = await authRowCounts(prepared.pool);
    const loginAuditsBefore = (await loginAudits()).length;
    const unmatchedBefore = await unmatchedOidcCallbacks();
    const preRotationCallback = nextResponse(inFlight.opened.page, inFlight.paths.callbackPath);
    await inFlight.opened.page.locator("#kc-login").click();
    await assertCallbackRefused(
      inFlight.opened.page,
      preRotationCallback,
      "/console/?authError=oidc/partner",
      "Could not sign in with Partner Keycloak",
    );
    assert.equal(
      inFlight.opened.callbacks.length,
      1,
      "resumed partner login reached the controller callback once",
    );
    const [resumedCallback] = inFlight.opened.callbacks;
    assert.ok(resumedCallback);
    assert.deepEqual(resumedCallback.searchParams.getAll("state"), [originalState]);
    assert.deepEqual(
      resumedCallback.searchParams.getAll("error"),
      [],
      "Keycloak returned no OAuth error on the resumed login",
    );
    const resumedCodes = resumedCallback.searchParams.getAll("code");
    assert.equal(resumedCodes.length, 1, "Keycloak returned one authorization code");
    const [resumedCode] = resumedCodes;
    assert.ok(resumedCode && resumedCode.length > 0, "authorization code is non-empty");
    assert.equal(
      await unmatchedOidcCallbacks(),
      unmatchedBefore + 1,
      "resumed pre-rotation attempt was counted as an unmatched callback",
    );
    assert.equal(
      (await loginAudits()).length,
      loginAuditsBefore,
      "unmatched pre-rotation callback wrote no matched-attempt login audit",
    );
    assert.deepEqual(await authRowCounts(prepared.pool), beforePreRotation);
    const partnerFresh = await completeProviderSignIn(t, prepared, rotatedPartner, partnerUser, {
      expectedUserId: account.id,
    });

    // Removing partner lazily retires its sessions once each while keeping corp and recovery active.
    const partnerProviderId = oidcProviderId({
      issuer: partnerRealm.issuer,
      clientId: partnerProvider.clientId,
    });
    const endedAudits = async () =>
      (await prepared.state.transact((u) => u.audit.list())).filter(
        ({ action }) => action === "authentication.session.end",
      );
    const baselineEndedIds = new Set((await endedAudits()).map(({ id }) => id));
    const newEndedAudits = async () =>
      (await endedAudits()).filter(({ id }) => !baselineEndedIds.has(id));
    const assertPartnerRetirementAudit = (audit) => {
      assert.ok(audit);
      assert.equal(audit.kind, "mutation");
      assert.equal(audit.outcome, "success");
      assert.equal(audit.actorId, principalId);
      assert.equal(audit.details?.userId, account.id);
      assert.equal(audit.details?.providerId, partnerProviderId);
      assert.equal(audit.details?.reason, "PROVIDER_NOT_CONFIGURED");
    };
    await server.restart([corpProvider]);
    assert.equal(
      (await newEndedAudits()).length,
      0,
      "no PROVIDER_NOT_CONFIGURED audit before partner session lookups",
    );

    assert.equal(await readBrowserSession(partnerActive.page), null);
    const afterFirstLookup = await waitFor("first partner retirement audit", async () => {
      const events = await newEndedAudits();
      return events.length > 0 ? events : undefined;
    });
    assert.equal(
      afterFirstLookup.length,
      1,
      "first partner session lookup emits one PROVIDER_NOT_CONFIGURED audit (+1)",
    );
    const [firstAudit] = afterFirstLookup;
    assert.ok(firstAudit);
    assertPartnerRetirementAudit(firstAudit);

    assert.equal(await readBrowserSession(partnerFresh.page), null);
    const afterSecondLookup = await waitFor("second partner retirement audit", async () => {
      const events = await newEndedAudits();
      return events.length > afterFirstLookup.length ? events : undefined;
    });
    assert.equal(
      afterSecondLookup.length,
      2,
      "second partner session lookup emits one PROVIDER_NOT_CONFIGURED audit (+1)",
    );
    const secondOnly = afterSecondLookup.filter(({ id }) => id !== firstAudit.id);
    assert.equal(secondOnly.length, 1, "second lookup appended one distinct audit row");
    assertPartnerRetirementAudit(secondOnly[0]);

    assert.equal(await readBrowserSession(partnerActive.page), null);
    const afterRepeatLookup = await newEndedAudits();
    assert.equal(
      afterRepeatLookup.length,
      2,
      "repeating the first partner session lookup emits no extra audit (0)",
    );
    assert.deepEqual(
      afterRepeatLookup.map(({ id }) => id).sort(),
      afterSecondLookup.map(({ id }) => id).sort(),
    );

    assert.equal((await readBrowserSession(corpActive.page))?.user.id, account.id);
    assert.equal((await readBrowserSession(recoveryActive.page))?.user.id, prepared.adminId);
    await completeProviderSignIn(t, prepared, corpProvider, corpUser, {
      expectedUserId: account.id,
      expectedButtons: ["Continue with Corp Keycloak"],
    });
    await signInRecoveryBrowser(t, prepared, "Continue with Corp Keycloak");
  },
);

// Run last because enabling SCIM takes over enrollment for this file's Installation.
test(
  "SCIM deactivation ends a provisioned Keycloak user's OCE session and blocks fresh sign-in",
  { skip: requiresKeycloak },
  async (t) => {
    const prepared = await serveConsole(t, "client_secret_post", {
      settings: { OCC_SCIM_SOURCE: "keycloak-test", OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only" },
    });
    const [carol] = keycloakRealmRows(
      await keycloakAdmin(prepared, "GET", "/users?username=carol&exact=true"),
    );
    await assertScimLifecycle(prepared, text(carol.id), async () => {
      const flow = await openPage(t, prepared);
      await signInThroughKeycloak(flow, "carol");
      return flow;
    });
  },
);
