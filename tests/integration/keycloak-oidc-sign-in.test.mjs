import {
  createKeycloakTestRealm,
  keycloakBrowserRoute,
  keycloakHostPort,
  keycloakRealmAdmin,
  keycloakRealmRows,
  rotateKeycloakClientSecret,
} from "../helpers/ci-keycloak-realm.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import test, { after } from "node:test";
import { asRecord } from "../../packages/utils/src/index.ts";
import { enrollmentWait } from "../helpers/keycloak-enrollment-wait.ts";
import { tlsPeerCertificate } from "../helpers/tls-peer-certificate.ts";
import pg from "pg";
import { chromium } from "playwright";
import { oidcLoginConfiguration, oidcProviderId } from "../../apps/controller/src/auth/oidc.ts";
import { providerJSON } from "../../apps/controller/src/auth/provider-transport.ts";
import { deriveNativeAdminHost } from "../../apps/controller/src/gateway/native-admin.ts";
import { PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { chromiumTrustArg, startHttpsIngress } from "../helpers/console-app.mjs";
import { createReadyComputeDriver } from "../helpers/development.ts";
import {
  createHarnessConfiguration,
  withNativeAdminGateway,
} from "../helpers/harness-configuration.ts";
import { trustLocalUpstreamCertificate } from "../helpers/native-admin-postgres.ts";
import { composeProduction } from "../helpers/password-hasher.ts";
import { grantAgentSecretOperate } from "../helpers/postgres-harness-auth.ts";
import { installationRoles } from "../helpers/postgres-sign-in-installation.ts";
import {
  accountPrincipalId,
  authRowCounts,
  bootstrapProductionInstallation,
  clientAddresses,
  composeProductionSignIn,
  createAccount,
  oidcUpgradeSettings,
  productionSignInConfiguration,
  readAccount,
  sessionCookieName,
  signedInHeaders,
} from "../helpers/production-sign-in.mjs";
import { integer, record, recordData, text } from "../helpers/postgres-sign-in-test-boundaries.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import {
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
    return { ...prepared, aliceId, adminId, adminPassword, authSecret, roles };
  } finally {
    await app.close();
  }
}

/** @param {{ cert: Buffer }} tls @param {() => void} checkActive @param {() => boolean} isClosing @param {AbortSignal} signal */
async function ensureBrowser(tls, checkActive, isClosing, signal) {
  if (browser !== undefined) {
    return;
  }
  const leaf = await keycloakLeaf();
  checkActive();
  const launched = await chromium.launch({
    headless: true,
    // Trusts exactly the two lane leaves: the Console origin and Keycloak.
    args: [
      chromiumTrustArg([tls.cert, leaf]),
      `--host-resolver-rules=${keycloakBrowserRoute(new URL(issuer).hostname)}`,
    ],
    ...(process.env.OCC_TEST_BROWSER_EXECUTABLE
      ? { executablePath: process.env.OCC_TEST_BROWSER_EXECUTABLE }
      : {}),
  });
  if (isClosing() || signal.aborted) {
    await launched.close();
    checkActive();
  }
  browser = launched;
  cleanup.push(() => launched.close());
}

/** @type {ReturnType<ReturnType<typeof enrollmentWait>>} */
const unmeasured = (_operation, promise) => promise;

/**
 * Composes the production API with `tokenAuth` and listens on loopback behind the lane's
 * HTTPS origin. One composition serves every page a test opens, so a flow that spans two
 * sign-ins runs against one controller, never a restarted one.
 * @param {TestContext} t
 * @param {OidcTokenAuth} tokenAuth
 * @param {{ settings?: import("../helpers/sign-in-chart.ts").SignInSettings, secrets?: Record<string, string> }} overrides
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

  async function startListeners() {
    app = await composeProductionSignIn(t, {
      ...prepared.composition,
      settings: { ...prepared.settings(tokenAuth), ...overrides.settings },
      ...(overrides.secrets
        ? { secrets: { ...prepared.composition.secrets, ...overrides.secrets } }
        : {}),
    });
    const tls = {
      key: await readFile(process.env.OCC_TEST_KEYCLOAK_CONSOLE_KEY),
      cert: await readFile(process.env.OCC_TEST_KEYCLOAK_CONSOLE_CERT),
    };
    // Bind the realm's fixed redirect port before the OS picks a port for the app.
    checkActive();
    ingress = await startHttpsIngress({ port: consolePort, upstreamPort: () => upstreamPort, tls });
    checkActive();
    await app.listen({ host: "127.0.0.1", port: 0 });
    checkActive();
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    upstreamPort = address.port;
    return tls;
  }

  const listening = startListeners();
  t.after(async () => {
    closing = true;
    upstreamPort = undefined;
    // A cancelled test can leave either bind in flight. Setup reports its own failure.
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
  const tls = await listening;
  checkActive();
  await ensureBrowser(tls, checkActive, () => closing, t.signal);
  return prepared;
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
 */
async function openPage(t, prepared, wait = unmeasured) {
  assert.ok(browser, "serveConsole starts the browser");
  const context = await browser.newContext();
  t.after(() => wait("close-context", context.close()));
  const page = await context.newPage();
  /** @type {URLSearchParams[]} */
  const authorizations = [];
  /** @type {number[]} */
  const authorizationStatuses = [];
  /** @type {URL[]} */
  const callbacks = [];
  /** @param {URL} url */
  const authorizationUrl = (url) =>
    `${url.origin}${url.pathname}` === prepared.endpoints.authorizationUrl;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (authorizationUrl(url)) {
      authorizations.push(url.searchParams);
    }
    if (url.origin === origin && url.pathname === callbackPath) {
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
    callback: nextResponse(page, callbackPath),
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
 */
async function signInThroughKeycloak({ prepared, page }, user, password) {
  await page.goto(`${origin}/console/`);
  await page.getByRole("button", { name: "Continue with Keycloak" }).click();
  await page.waitForURL((url) => url.origin === new URL(issuer).origin);
  await page.locator("#username").fill(user);
  await page.locator("#password").fill(password ?? text(prepared.secrets.users[user]?.password));
  await page.locator("#kc-login").click();
}

/**
 * @param {PreparedInstallation} prepared
 * @param {URLSearchParams[]} authorizations
 */
function assertAuthorizationRequest(prepared, authorizations) {
  assert.equal(authorizations.length, 1, "one authorization request reached Keycloak");
  const [parameters] = authorizations;
  assert.ok(parameters);
  assert.equal(parameters.get("response_type"), "code");
  assert.equal(parameters.get("client_id"), prepared.secrets.clientId);
  assert.equal(parameters.get("scope"), "openid");
  assert.equal(parameters.get("code_challenge_method"), "S256");
  assert.match(parameters.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.ok((parameters.get("nonce") ?? "").length > 0, "the request carries a nonce");
  assert.ok((parameters.get("state") ?? "").length > 0, "the request carries a state");
  assert.equal(parameters.get("redirect_uri"), prepared.secrets.redirectUri);
  assert.equal(prepared.secrets.redirectUri, `${origin}${callbackPath}`);
}

/**
 * Follows a started sign-in through the callback and the Console's adoption of its session,
 * and returns that session, which must be alice's.
 * @param {Pick<OpenedPage, "prepared" | "page">} opened
 * @param {Promise<BrowserResponse>} callback
 * @param {Promise<BrowserResponse>} result
 */
async function assertAliceSignedIn({ prepared, page }, callback, result) {
  const redirect = await callback;
  assert.equal(redirect.status(), 302);
  assert.equal(redirect.headers().location, "/console/");
  // The Console adopts only the session its own attempt created, then loads signed in.
  const confirmed = await result;
  assert.equal(confirmed.status(), 200);
  await page.waitForURL(/\/console\/(agents|providers|namespaces|settings)/);
  const session = await readBrowserSession(page);
  assert.ok(session, "the Console has an OCE session");
  assert.equal(session.user.id, prepared.aliceId);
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
    await signInAlice(await openConsole(t, "client_secret_basic"));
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

const nativeAdminDomain = "agents.oce.localhost";

/**
 * Builds clean named multi-provider OIDC settings without legacy OCC_AUTH_OIDC_* variables.
 * @param {PreparedInstallation} prepared
 * @param {readonly {
 *   key: string,
 *   endpoints: { issuer: string, authorizationUrl: string, tokenUrl: string, jwksUrl: string },
 *   clientId: string,
 *   clientSecret: string,
 *   displayName?: string,
 *   tokenAuth?: OidcTokenAuth,
 *   legacyCallback?: boolean,
 *   enrollment?: object,
 * }[]} providers
 * @param {Record<string, string>} [extraSettings]
 */
function buildMultiProviderConfig(prepared, providers, extraSettings = {}) {
  /** @type {Record<string, string | { secretKeyRef: { name: string, key: string } }>} */
  const settings = {
    OCC_AUTH_SECRET: { secretKeyRef: { name: "occ-auth", key: "secret" } },
    OCC_AUTH_BASE_URL: origin,
    OCC_AUTH_RECOVERY_USER_ID: prepared.adminId,
    OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
    OCC_AGENT_NATIVE_ADMIN_DOMAIN: nativeAdminDomain,
    OCC_GATEWAY_API_KEY_PATH: "/etc/openclaw/gateway-api-key/key",
    ...extraSettings,
    OCC_AUTH_OIDC_PROVIDERS: providers.map((provider) => provider.key).join(","),
  };
  /** @type {Record<string, string>} */
  const secrets = { "occ-auth/secret": prepared.authSecret };
  for (const provider of providers) {
    const prefix = `OCC_AUTH_OIDC_${provider.key.replaceAll("-", "_").toUpperCase()}_`;
    const secretName = `occ-oidc-${provider.key}`;
    settings[`${prefix}ISSUER`] = provider.endpoints.issuer;
    settings[`${prefix}AUTHORIZATION_URL`] = provider.endpoints.authorizationUrl;
    settings[`${prefix}TOKEN_URL`] = provider.endpoints.tokenUrl;
    settings[`${prefix}JWKS_URL`] = provider.endpoints.jwksUrl;
    settings[`${prefix}CLIENT_ID`] = { secretKeyRef: { name: secretName, key: "client-id" } };
    settings[`${prefix}CLIENT_SECRET`] = {
      secretKeyRef: { name: secretName, key: "client-secret" },
    };
    settings[`${prefix}TOKEN_AUTH`] = provider.tokenAuth ?? "client_secret_post";
    if (provider.displayName !== undefined) {
      settings[`${prefix}DISPLAY_NAME`] = provider.displayName;
    }
    if (provider.legacyCallback === true) {
      settings[`${prefix}LEGACY_CALLBACK`] = "true";
    }
    if (provider.enrollment !== undefined) {
      settings[`${prefix}ENROLLMENT`] = JSON.stringify(provider.enrollment);
    }
    secrets[`${secretName}/client-id`] = provider.clientId;
    secrets[`${secretName}/client-secret`] = provider.clientSecret;
  }
  return { settings, secrets };
}

/**
 * Starts the production API behind the lane's HTTPS Console ingress with named OIDC providers.
 * Supports restarting the API in place while keeping the Console HTTPS ingress bound.
 * @param {TestContext} t
 * @param {{
 *   providers: Parameters<typeof buildMultiProviderConfig>[1],
 *   extraSettings?: Record<string, string>,
 *   createComputeDriver?: (id: string) => import("../../packages/contracts/src/index.ts").ComputeDriver,
 *   beforeRequest?: (
 *     request: import("fastify").FastifyRequest,
 *     app: Awaited<ReturnType<typeof composeProduction>>,
 *   ) => Promise<void> | void,
 * }} options
 */
async function startMultiProviderConsole(
  t,
  { providers, extraSettings = {}, createComputeDriver, beforeRequest },
) {
  const prepared = await prepareInstallation(t);
  t.signal.throwIfAborted();
  let closing = false;
  /** @type {Awaited<ReturnType<typeof composeProduction>> | undefined} */
  let app;
  /** @type {Awaited<ReturnType<typeof startHttpsIngress>> | undefined} */
  let ingress;
  /** @type {number | undefined} */
  let upstreamPort;

  function checkActive() {
    t.signal.throwIfAborted();
    if (closing) {
      throw new Error("Multi-provider Console fixture is closing");
    }
  }

  async function composeAndListen(nextProviders, nextExtraSettings) {
    const { settings, secrets } = buildMultiProviderConfig(
      prepared,
      nextProviders,
      nextExtraSettings,
    );
    const config = await productionSignInConfiguration(t, {
      databaseUrl,
      settings,
      secrets,
    });
    if (createComputeDriver !== undefined) {
      config.drivers.computeDriver = createComputeDriver(
        config.drivers.installation.drivers.compute.id,
      );
    }
    const nextApp = await composeProduction(config);
    if (beforeRequest !== undefined) {
      nextApp.addHook("onRequest", async (request) => {
        await beforeRequest(request, nextApp);
      });
    }
    checkActive();
    await nextApp.listen({ host: "127.0.0.1", port: 0 });
    const address = nextApp.server.address();
    assert.ok(address && typeof address !== "string");
    app = nextApp;
    upstreamPort = address.port;
    return nextApp;
  }

  async function startListeners() {
    const tls = {
      key: await readFile(process.env.OCC_TEST_KEYCLOAK_CONSOLE_KEY),
      cert: await readFile(process.env.OCC_TEST_KEYCLOAK_CONSOLE_CERT),
    };
    checkActive();
    ingress = await startHttpsIngress({ port: consolePort, upstreamPort: () => upstreamPort, tls });
    checkActive();
    await composeAndListen(providers, extraSettings);
    return tls;
  }

  const listening = startListeners();
  t.after(async () => {
    closing = true;
    upstreamPort = undefined;
    await listening.catch(() => {});
    try {
      if (ingress) {
        await ingress.close();
      }
    } finally {
      if (app) {
        await app.close();
      }
    }
  });
  const tls = await listening;
  checkActive();
  await ensureBrowser(tls, checkActive, () => closing, t.signal);
  return {
    prepared,
    getApp: () => {
      assert.ok(app, "expected multi-provider Console API to be running");
      return app;
    },
    restart: async (nextProviders, nextExtraSettings = extraSettings) => {
      upstreamPort = undefined;
      if (app) {
        const previous = app;
        app = undefined;
        await previous.close();
      }
      return composeAndListen(nextProviders, nextExtraSettings);
    },
  };
}

/** @param {string} claimName */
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

/**
 * Creates a confidential PKCE-S256 OIDC client in the realm addressed by `realmIssuer`.
 * @param {TestContext} t
 * @param {string} realmIssuer
 * @param {{ username: string, password: string }} admin
 * @param {{
 *   clientId: string,
 *   clientSecret: string,
 *   redirectUris: string[],
 *   protocolMappers?: object[],
 *   cleanup?: boolean,
 * }} options
 */
async function createKeycloakClient(
  t,
  realmIssuer,
  admin,
  { clientId, clientSecret, redirectUris, protocolMappers = [], cleanup = true },
) {
  await keycloakRealmAdmin(realmIssuer, admin, "POST", "/clients", {
    clientId,
    secret: clientSecret,
    enabled: true,
    protocol: "openid-connect",
    publicClient: false,
    bearerOnly: false,
    clientAuthenticatorType: "client-secret",
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    frontchannelLogout: false,
    redirectUris,
    webOrigins: [],
    attributes: { "pkce.code.challenge.method": "S256" },
    ...(protocolMappers.length === 0 ? {} : { protocolMappers }),
  });
  const [client] = keycloakRealmRows(
    await keycloakRealmAdmin(
      realmIssuer,
      admin,
      "GET",
      `/clients?clientId=${encodeURIComponent(clientId)}`,
    ),
  );
  assert.ok(client, `expected created Keycloak client ${clientId}`);
  if (cleanup) {
    t.after(() => keycloakRealmAdmin(realmIssuer, admin, "DELETE", `/clients/${client.id}`));
  }
  return { id: client.id, clientId, clientSecret };
}

/**
 * @param {TestContext} t
 * @param {string} realmIssuer
 * @param {{ username: string, password: string }} admin
 * @param {string} name
 * @param {boolean} [cleanup]
 */
async function createKeycloakGroup(t, realmIssuer, admin, name, cleanup = true) {
  await keycloakRealmAdmin(realmIssuer, admin, "POST", "/groups", { name });
  const rows = keycloakRealmRows(
    await keycloakRealmAdmin(
      realmIssuer,
      admin,
      "GET",
      `/groups?search=${encodeURIComponent(name)}&exact=true`,
    ),
  );
  const group = rows.find((candidate) => candidate.name === name);
  assert.ok(group, `expected created Keycloak group ${name}`);
  if (cleanup) {
    t.after(() => keycloakRealmAdmin(realmIssuer, admin, "DELETE", `/groups/${group.id}`));
  }
  return { id: group.id, name };
}

/**
 * @param {TestContext} t
 * @param {string} realmIssuer
 * @param {{ username: string, password: string }} admin
 * @param {{
 *   username: string,
 *   password: string,
 *   email: string,
 *   firstName?: string,
 *   lastName?: string,
 *   groupIds?: readonly string[],
 *   cleanup?: boolean,
 * }} options
 */
async function createKeycloakUser(
  t,
  realmIssuer,
  admin,
  {
    username,
    password,
    email,
    firstName = "Test",
    lastName = "User",
    groupIds = [],
    cleanup = true,
  },
) {
  await keycloakRealmAdmin(realmIssuer, admin, "POST", "/users", {
    username,
    enabled: true,
    firstName,
    lastName,
    email,
    emailVerified: true,
    credentials: [{ type: "password", value: password, temporary: false }],
  });
  const [user] = keycloakRealmRows(
    await keycloakRealmAdmin(
      realmIssuer,
      admin,
      "GET",
      `/users?username=${encodeURIComponent(username)}&exact=true`,
    ),
  );
  assert.ok(user, `expected created Keycloak user ${username}`);
  if (cleanup) {
    t.after(() => keycloakRealmAdmin(realmIssuer, admin, "DELETE", `/users/${user.id}`));
  }
  for (const groupId of groupIds) {
    await keycloakRealmAdmin(realmIssuer, admin, "PUT", `/users/${user.id}/groups/${groupId}`);
  }
  return { id: user.id, username, password, email };
}

/**
 * Opens a fresh isolated browser context and tracks one provider's authorization and callback.
 * @param {TestContext} t
 * @param {{ authorizationUrl: string }} endpoints
 * @param {string} expectedCallbackPath
 */
async function openMultiPage(t, endpoints, expectedCallbackPath) {
  assert.ok(browser, "startMultiProviderConsole launches the browser");
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  /** @type {URLSearchParams[]} */
  const authorizations = [];
  /** @type {number[]} */
  const authorizationStatuses = [];
  const matchesAuthorization = (/** @type {URL} */ url) =>
    `${url.origin}${url.pathname}` === endpoints.authorizationUrl;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (matchesAuthorization(url)) {
      authorizations.push(url.searchParams);
    }
  });
  page.on("response", (response) => {
    if (matchesAuthorization(new URL(response.url()))) {
      authorizationStatuses.push(response.status());
    }
  });
  return {
    context,
    page,
    authorizations,
    authorizationStatuses,
    callback: nextResponse(page, expectedCallbackPath),
  };
}

/**
 * Clicks a provider button on `/console/`, submits Keycloak's real login form on the expected
 * realm, and returns the callback response without asserting success (for refusal cases too).
 * @param {{ page: Page, callback: Promise<BrowserResponse> }} opened
 * @param {{
 *   buttonName: string,
 *   username: string,
 *   password: string,
 *   expectedIssuer: string,
 *   visibleButtons?: readonly string[],
 * }} options
 */
async function submitKeycloakLogin(
  opened,
  { buttonName, username, password, expectedIssuer, visibleButtons = [] },
) {
  const { page } = opened;
  await page.goto(`${origin}/console/`);
  for (const label of visibleButtons) {
    await page.getByRole("button", { name: label }).waitFor();
  }
  await page.getByRole("button", { name: buttonName }).click();
  const expected = new URL(expectedIssuer);
  await page.waitForURL(
    (url) => url.origin === expected.origin && url.pathname.startsWith(`${expected.pathname}/`),
  );
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();
  return opened.callback;
}

/**
 * Completes a real browser login through a configured Keycloak realm and verifies Console adoption.
 * @param {Awaited<ReturnType<typeof openMultiPage>>} opened
 * @param {{
 *   buttonName: string,
 *   username: string,
 *   password: string,
 *   expectedIssuer: string,
 *   expectedClientId: string,
 *   expectedCallbackPath: string,
 *   expectedResultPath: string,
 *   expectedUserId?: string,
 *   visibleButtons?: readonly string[],
 * }} options
 */
async function completeMultiProviderLogin(opened, options) {
  const result = nextResponse(opened.page, options.expectedResultPath);
  const redirect = await submitKeycloakLogin(opened, options);
  assert.equal(redirect.status(), 302);
  assert.equal(redirect.headers().location, "/console/");
  const confirmed = await result;
  assert.equal(confirmed.status(), 200);
  await opened.page.waitForURL(/\/console\/(agents|providers|namespaces|settings)/);
  const session = await readBrowserSession(opened.page);
  assert.ok(session, "the Console has an OCE session");
  if (options.expectedUserId !== undefined) {
    assert.equal(session.user.id, options.expectedUserId);
  }
  assert.equal(text(recordData(await confirmed.json()).sessionKey), session.sessionKey);
  assert.equal(opened.authorizations.length, 1, "one authorization request reached Keycloak");
  const [params] = opened.authorizations;
  assert.ok(params);
  assert.equal(params.get("response_type"), "code");
  assert.equal(params.get("client_id"), options.expectedClientId);
  assert.equal(params.get("code_challenge_method"), "S256");
  assert.match(params.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
  assert.equal(params.get("redirect_uri"), `${origin}${options.expectedCallbackPath}`);
  assert.deepEqual(opened.authorizationStatuses, [200], "Keycloak showed its login form");
  return session;
}

/**
 * Signs in as the local recovery administrator through the Console's real browser login form.
 * @param {TestContext} t
 * @param {PreparedInstallation} prepared
 * @param {string} waitForProviderButton
 */
async function signInRecoveryBrowser(t, prepared, waitForProviderButton) {
  assert.ok(browser, "startMultiProviderConsole launches the browser");
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`${origin}/console/`);
  await page.getByRole("button", { name: waitForProviderButton }).waitFor();
  const recoveryButton = page.getByRole("button", { name: "Recovery sign-in" });
  if (await recoveryButton.isVisible()) {
    await recoveryButton.click();
  }
  await page.locator("#username").fill(adminEmail);
  await page.locator("#password").fill(prepared.adminPassword);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL(/\/console\/(agents|providers|namespaces|settings)/);
  const session = await readBrowserSession(page);
  assert.ok(session, "recovery sign-in established a Console session");
  assert.equal(session.user.id, prepared.adminId);
  return { context, page, session };
}

/**
 * In-process HTTPS Agent Gateway upstream answering both HTTP chat completions and
 * native browser proxy requests under a local trusted leaf certificate.
 * @param {TestContext} t
 */
async function startAgentGatewayUpstream(t) {
  const directory = await temporaryDirectory(t, "openclaw-kc-agent-upstream-");
  const { key, cert } = await selfSigned(directory, {
    days: 2,
    subjectAltName: "DNS:localhost,IP:127.0.0.1",
  });
  trustLocalUpstreamCertificate(t, cert);
  /** @type {{ agentId: string, prompt: string, apiKey: string | undefined }[]} */
  const chatRequests = [];
  /** @type {{ agentId: string, url: string, identity: string | undefined, scopes: string | undefined }[]} */
  const browserRequests = [];
  let completionSequence = 0;

  const server = createHttpsServer({ key, cert }, (request, response) => {
    const url = request.url ?? "/";
    const chatMatch = /^\/chat\/namespaces\/[^/]+\/agents\/([^/]+)\/v1\/chat\/completions$/.exec(
      url,
    );
    if (request.method === "POST" && chatMatch) {
      const agentId = chatMatch[1];
      /** @type {Buffer[]} */
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const parsed = asRecord(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
        const last = asRecord(messages.at(-1));
        const prompt = typeof last?.content === "string" ? last.content : "";
        const apiKey =
          typeof request.headers["x-api-key"] === "string"
            ? request.headers["x-api-key"]
            : undefined;
        chatRequests.push({ agentId, prompt, apiKey });
        completionSequence += 1;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: `chatcmpl-kc-${completionSequence}`,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: `Agent ${agentId} reply: ${prompt}`,
                },
                finish_reason: "stop",
              },
            ],
          }),
        );
      });
      return;
    }
    const browserMatch = /^\/native-browser\/namespaces\/[^/]+\/agents\/([^/]+)\//.exec(url);
    if (request.method === "GET" && browserMatch) {
      const agentId = browserMatch[1];
      browserRequests.push({
        agentId,
        url,
        identity:
          typeof request.headers["x-occ-identity"] === "string"
            ? request.headers["x-occ-identity"]
            : undefined,
        scopes:
          typeof request.headers["x-openclaw-scopes"] === "string"
            ? request.headers["x-openclaw-scopes"]
            : undefined,
      });
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "x-native-upstream": "reached",
      });
      response.end(`native browser upstream for ${agentId}\n`);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("not found\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve(undefined)));
      server.closeAllConnections();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { port: address.port, chatRequests, browserRequests };
}

/**
 * Compute driver wired to our in-process HTTPS Agent Gateway upstream for both HTTP chat
 * and native browser proxy routes.
 * @param {string} id
 * @param {number} upstreamPort
 */
function agentChatComputeDriver(id, upstreamPort) {
  const { supportsGatewayManagedMode: _managedMode, ...driver } = createReadyComputeDriver(id, {
    implementation: "keycloak-multi-oidc-chat-upstream",
    async preflight() {},
    validateHarnessAuth() {},
    getChatCompletionsEndpoint(revision) {
      return {
        status: "available",
        url: `https://127.0.0.1:${upstreamPort}/chat/namespaces/${revision.namespaceId}/agents/${revision.agentId}/v1/chat/completions`,
        model: "openclaw:agent",
      };
    },
    async getGatewayBrowserRequest(revision, { principalId, mode }) {
      return {
        endpoint: `wss://localhost:${upstreamPort}/native-browser/namespaces/${revision.namespaceId}/agents/${revision.agentId}/`,
        subject: `occ:${principalId}`,
        headers: {
          "x-occ-identity": `occ:${principalId}`,
          "x-occ-browser-key": "server-browser-credential",
          "x-openclaw-scopes": mode === "admin" ? "operator.admin" : "operator.sessions.write",
        },
      };
    },
    getGatewayEndpoint(revision) {
      return `wss://localhost:${upstreamPort}/namespaces/${revision.namespaceId}/agents/${revision.agentId}/`;
    },
  });
  return driver;
}

/**
 * Creates, configures, deploys, and activates one Agent in a ready Namespace.
 * @param {Awaited<ReturnType<typeof composeProduction>>} app
 * @param {PreparedInstallation} prepared
 * @param {{ host: string, cookie: string, origin: string }} adminHeaders
 * @param {string} installationId
 * @param {string} namespaceId
 * @param {string} name
 */
async function deployReadyAgent(app, prepared, adminHeaders, installationId, namespaceId, name) {
  const configResponse = await app.inject({
    method: "POST",
    url: `/namespaces/${namespaceId}/configurations`,
    headers: adminHeaders,
    payload: {
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    },
  });
  assert.equal(configResponse.statusCode, 201, configResponse.body);
  const configurationId = text(recordData(configResponse.json()).id);

  const secretResponse = await app.inject({
    method: "POST",
    url: `/namespaces/${namespaceId}/secrets`,
    headers: adminHeaders,
    payload: {
      name: `${name} key`,
      value: `test-key-${randomUUID()}`,
    },
  });
  assert.equal(secretResponse.statusCode, 201, secretResponse.body);
  const secretRef = record(recordData(secretResponse.json()).ref);

  const agentResponse = await app.inject({
    method: "POST",
    url: `/namespaces/${namespaceId}/agents`,
    headers: adminHeaders,
    payload: {
      name,
      configurationId,
      harnessAuth: { method: "api_key", source: secretRef },
      gatewayManagedMode: false,
    },
  });
  assert.equal(agentResponse.statusCode, 201, agentResponse.body);
  const agent = recordData(agentResponse.json());
  const agentId = text(agent.id);

  const nativeUrl = new URL(origin);
  nativeUrl.hostname = deriveNativeAdminHost(
    installationId,
    { namespaceId, id: agentId },
    nativeAdminDomain,
  );
  const nativeOrigin = `${nativeUrl.protocol}//${nativeUrl.host}`;

  const patched = await app.inject({
    method: "PATCH",
    url: `/namespaces/${namespaceId}/configurations/${configurationId}`,
    headers: adminHeaders,
    payload: {
      values: withNativeAdminGateway(
        createHarnessConfiguration("openclaw", "gpt-4.1"),
        nativeOrigin,
      ),
    },
  });
  assert.equal(patched.statusCode, 200, patched.body);
  await grantAgentSecretOperate(prepared.pool, { namespaceId, id: agentId }, text(secretRef.id));

  const deployed = await app.inject({
    method: "POST",
    url: `/namespaces/${namespaceId}/agents/${agentId}/deploy`,
    headers: adminHeaders,
    payload: {},
  });
  assert.equal(deployed.statusCode, 202, deployed.body);
  const revisionId = text(recordData(deployed.json()).id);
  await prepared.state.transact((unit) =>
    unit.agents.compareAndSetActiveRevision(namespaceId, agentId, undefined, revisionId),
  );

  const status = await app.inject({
    method: "GET",
    url: `/namespaces/${namespaceId}/agents/${agentId}/native-admin`,
    headers: adminHeaders,
  });
  assert.equal(status.statusCode, 200, status.body);
  const nativeStatus = recordData(status.json());
  assert.equal(nativeStatus.status, "available");
  return { id: agentId, revisionId, nativeOrigin };
}

/**
 * Runs a same-origin fetch inside the live Chromium browser context using its real session cookie.
 * @param {Page} page
 * @param {string} path
 * @param {{ method?: string, body?: object, sessionKey?: string }} [options]
 */
async function browserApiFetch(page, path, options = {}) {
  return page.evaluate(
    async ({ path: target, method, body, sessionKey }) => {
      /** @type {Record<string, string>} */
      const headers = {};
      if (sessionKey !== undefined) {
        headers["x-occ-session-key"] = sessionKey;
      }
      if (body !== undefined) {
        headers["content-type"] = "application/json";
      }
      const response = await fetch(target, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const textBody = await response.text();
      let json;
      try {
        json = JSON.parse(textBody);
      } catch {
        json = null;
      }
      return { status: response.status, json, text: textBody };
    },
    {
      path,
      method: options.method ?? "GET",
      body: options.body,
      sessionKey: options.sessionKey,
    },
  );
}

test(
  "two Keycloak realms sign in the same admin-attached user for permitted Agent chat while denying sibling Agents and admin access",
  { skip: requiresKeycloak, timeout: 120_000 },
  async (t) => {
    const suffix = randomBytes(4).toString("hex");
    const prepared = await prepareInstallation(t);
    const partnerRealm = await createKeycloakTestRealm(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      `oce-partner-${suffix}`,
    );
    assert.notEqual(partnerRealm.issuer, prepared.endpoints.issuer);

    // Prove the two realms serve genuinely separate OIDC issuers and RS256 signing keys.
    const [corpJwks, partnerJwks] = await Promise.all([
      providerJSON(prepared.endpoints.jwksUrl, {}, AbortSignal.timeout(10_000), "jwks"),
      providerJSON(partnerRealm.jwksUrl, {}, AbortSignal.timeout(10_000), "jwks"),
    ]);
    const corpKids = new Set(
      corpJwks.keys.filter((key) => key.use === "sig" && key.alg === "RS256").map((key) => key.kid),
    );
    const partnerKids = partnerJwks.keys
      .filter((key) => key.use === "sig" && key.alg === "RS256")
      .map((key) => key.kid);
    assert.ok(corpKids.size > 0 && partnerKids.length > 0);
    assert.ok(
      partnerKids.every((kid) => !corpKids.has(kid)),
      "disposable partner realm uses its own RS256 signing keys",
    );

    const corpClient = await createKeycloakClient(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        clientId: `corp-chat-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/callback`],
      },
    );
    const corpUser = await createKeycloakUser(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        username: `alice-corp-${suffix}`,
        password: randomBytes(24).toString("base64url"),
        email: `alice-corp-${suffix}@example.test`,
        firstName: "Alice",
        lastName: "Corp",
      },
    );

    const partnerClient = await createKeycloakClient(
      t,
      partnerRealm.issuer,
      prepared.secrets.admin,
      {
        clientId: `partner-chat-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/partner/callback`],
        cleanup: false,
      },
    );
    const partnerUser = await createKeycloakUser(t, partnerRealm.issuer, prepared.secrets.admin, {
      username: `alice-partner-${suffix}`,
      password: randomBytes(24).toString("base64url"),
      email: `alice-partner-${suffix}@example.test`,
      firstName: "Alice",
      lastName: "Partner",
      cleanup: false,
    });

    const upstream = await startAgentGatewayUpstream(t);
    const providers = [
      {
        key: "corp",
        endpoints: prepared.endpoints,
        clientId: corpClient.clientId,
        clientSecret: corpClient.clientSecret,
        displayName: "Corp Keycloak",
        legacyCallback: true,
      },
      {
        key: "partner",
        endpoints: partnerRealm,
        clientId: partnerClient.clientId,
        clientSecret: partnerClient.clientSecret,
        displayName: "Partner Keycloak",
      },
    ];
    const server = await startMultiProviderConsole(t, {
      providers,
      extraSettings: { OCC_AGENT_NATIVE_ADMIN_ENABLED: "true" },
      createComputeDriver: (id) => agentChatComputeDriver(id, upstream.port),
    });
    const app = server.getApp();

    // Provision Namespace, two sibling Agents, and one human account attached to both realms.
    const persistedInstallation = await prepared.state.loadInstallation();
    assert.ok(persistedInstallation);
    const adminHeaders = await signedInHeaders(
      app,
      origin,
      { email: adminEmail, password: prepared.adminPassword },
      prepared.address(),
    );
    const namespaceResponse = await app.inject({
      method: "POST",
      url: "/namespaces",
      headers: adminHeaders,
      payload: { name: `Multi-OIDC Chat ${suffix}` },
    });
    assert.equal(namespaceResponse.statusCode, 201, namespaceResponse.body);
    const namespaceId = text(recordData(namespaceResponse.json()).id);
    await prepared.state.transact((unit) =>
      unit.namespaces.transitionNamespaceStatus(namespaceId, ["provisioning", "ready"], "ready"),
    );

    const agentA = await deployReadyAgent(
      app,
      prepared,
      adminHeaders,
      persistedInstallation.id,
      namespaceId,
      `Agent A ${suffix}`,
    );
    const agentB = await deployReadyAgent(
      app,
      prepared,
      adminHeaders,
      persistedInstallation.id,
      namespaceId,
      `Agent B ${suffix}`,
    );

    // No Installation role: aliceMulti gets only exact Namespace read + Agent A read/operate.
    const aliceMulti = await createAccount(app, adminHeaders, {
      email: `alice-multi-${suffix}@example.test`,
      password: randomBytes(24).toString("base64url"),
    });
    const aliceMultiPrincipalId = await accountPrincipalId(prepared.pool, aliceMulti.id);
    for (const [providerKey, subject, expectedIssuer, expectedClientId] of [
      ["corp", corpUser.id, prepared.endpoints.issuer, corpClient.clientId],
      ["partner", partnerUser.id, partnerRealm.issuer, partnerClient.clientId],
    ]) {
      const attached = await app.inject({
        method: "POST",
        url: `/api/auth/accounts/${aliceMulti.id}/providers/oidc/${providerKey}`,
        headers: adminHeaders,
        payload: {
          subject,
          expectedIssuer,
          expectedClientId,
          expectedVersion: integer(
            record(await readAccount(app, adminHeaders, aliceMulti.id)).version,
          ),
        },
      });
      assert.equal(attached.statusCode, 200, attached.body);
    }

    const nsReadRoleId = `role-ns-read-${suffix}`;
    const agentAChatRoleId = `role-agent-a-chat-${suffix}`;
    await prepared.pool.query(
      `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
       VALUES ($1, $2, 'Multi-OIDC Namespace read', $3::jsonb),
              ($4, $2, 'Multi-OIDC Agent A chat', $5::jsonb)`,
      [
        nsReadRoleId,
        namespaceId,
        JSON.stringify([{ action: "read", resourceKind: "namespace" }]),
        agentAChatRoleId,
        JSON.stringify([
          { action: "read", resourceKind: "agent" },
          { action: "operate", resourceKind: "agent" },
        ]),
      ],
    );
    await prepared.pool.query(
      `INSERT INTO occ.iam_access_bindings
         (id, namespace_id, identity_subject_id, group_subject_id, role_id, resource_kind, resource_id)
       VALUES ($1, $2, $3, NULL, $4, 'namespace', $2),
              ($5, $2, $3, NULL, $6, 'agent', $7)`,
      [
        `binding-ns-${suffix}`,
        namespaceId,
        aliceMultiPrincipalId,
        nsReadRoleId,
        `binding-agent-a-${suffix}`,
        agentAChatRoleId,
        agentA.id,
      ],
    );

    /**
     * Verifies permitted Agent A read/chat/native-browser access and strict denials on sibling
     * Agent B, Installation read, and Namespace creation for one signed-in browser context.
     * @param {Page} page
     * @param {{ user: { id: string }, sessionKey: string }} session
     * @param {string} realmLabel
     */
    async function verifyAgentChatAndRbac(page, session, realmLabel) {
      assert.equal(session.user.id, aliceMulti.id);
      assert.equal(await accountPrincipalId(prepared.pool, session.user.id), aliceMultiPrincipalId);

      // Permitted: Namespace agent list shows only Agent A, never sibling Agent B.
      const listed = await browserApiFetch(page, `/namespaces/${namespaceId}/agents`, {
        sessionKey: session.sessionKey,
      });
      assert.equal(listed.status, 200, listed.text);
      const listedIds = record(listed.json).data;
      assert.ok(Array.isArray(listedIds));
      assert.deepEqual(
        listedIds.map((item) => text(record(item).id)),
        [agentA.id],
      );

      // Permitted: Agent A read + native-admin chat availability.
      const readA = await browserApiFetch(page, `/namespaces/${namespaceId}/agents/${agentA.id}`, {
        sessionKey: session.sessionKey,
      });
      assert.equal(readA.status, 200, readA.text);
      assert.equal(text(recordData(readA.json).id), agentA.id);

      const nativeA = await browserApiFetch(
        page,
        `/namespaces/${namespaceId}/agents/${agentA.id}/native-admin`,
        { sessionKey: session.sessionKey },
      );
      assert.equal(nativeA.status, 200, nativeA.text);
      assert.equal(recordData(nativeA.json).status, "available");
      assert.equal(recordData(nativeA.json).mode, "chat");

      // Permitted: live HTTP Agent A chat turn relayed to the in-process HTTPS Gateway upstream.
      const chatBefore = upstream.chatRequests.length;
      const prompt = `hello via ${realmLabel}`;
      const chatA = await browserApiFetch(page, `/agents/${agentA.id}/chat`, {
        method: "POST",
        sessionKey: session.sessionKey,
        body: { messages: [{ role: "user", content: prompt }] },
      });
      assert.equal(chatA.status, 200, chatA.text);
      const choices = record(chatA.json).choices;
      assert.ok(Array.isArray(choices) && choices.length === 1);
      assert.equal(
        text(record(record(choices[0]).message).content),
        `Agent ${agentA.id} reply: ${prompt}`,
      );
      assert.equal(upstream.chatRequests.length, chatBefore + 1);
      assert.equal(upstream.chatRequests.at(-1)?.agentId, agentA.id);
      assert.equal(upstream.chatRequests.at(-1)?.prompt, prompt);
      assert.ok(upstream.chatRequests.at(-1)?.apiKey, "Gateway API key forwarded to upstream");

      // Permitted: live native-browser HTTP proxy to Agent A using Chromium's real shared cookie.
      const browserCookies = await page.context().cookies(origin);
      const sharedCookie = browserCookies.find((cookie) => cookie.name === sessionCookieName);
      assert.ok(sharedCookie, "browser holds the shared OCC session cookie");
      const cookieHeader = `${sharedCookie.name}=${sharedCookie.value}`;
      const browserBefore = upstream.browserRequests.length;
      const nativeProxyA = await app.inject({
        method: "GET",
        url: `/chat/main/turn-${realmLabel}`,
        headers: {
          host: new URL(agentA.nativeOrigin).host,
          origin: agentA.nativeOrigin,
          cookie: cookieHeader,
        },
      });
      assert.equal(nativeProxyA.statusCode, 200, nativeProxyA.body);
      assert.equal(nativeProxyA.body, `native browser upstream for ${agentA.id}\n`);
      assert.equal(upstream.browserRequests.length, browserBefore + 1);
      assert.equal(upstream.browserRequests.at(-1)?.identity, `occ:${aliceMultiPrincipalId}`);
      assert.equal(upstream.browserRequests.at(-1)?.scopes, "operator.sessions.write");

      // Denied: sibling Agent B read, native-admin, native proxy, and chat.
      const readB = await browserApiFetch(page, `/namespaces/${namespaceId}/agents/${agentB.id}`, {
        sessionKey: session.sessionKey,
      });
      assert.equal(readB.status, 403, readB.text);

      const nativeB = await browserApiFetch(
        page,
        `/namespaces/${namespaceId}/agents/${agentB.id}/native-admin`,
        { sessionKey: session.sessionKey },
      );
      assert.equal(nativeB.status, 403, nativeB.text);

      const nativeProxyB = await app.inject({
        method: "GET",
        url: `/chat/main/denied-${realmLabel}`,
        headers: {
          host: new URL(agentB.nativeOrigin).host,
          origin: agentB.nativeOrigin,
          cookie: cookieHeader,
        },
      });
      assert.equal(nativeProxyB.statusCode, 403, nativeProxyB.body);

      const chatB = await browserApiFetch(page, `/agents/${agentB.id}/chat`, {
        method: "POST",
        sessionKey: session.sessionKey,
        body: { messages: [{ role: "user", content: "must not reach agent B" }] },
      });
      // HTTP chat conceals an Agent the caller can neither read nor operate with 404 while
      // auditing the underlying operate authorization denial and never reaching the upstream.
      assert.equal(chatB.status, 404, chatB.text);
      assert.equal(
        upstream.chatRequests.some((entry) => entry.agentId === agentB.id),
        false,
        "Agent B upstream must never receive a chat request",
      );
      assert.equal(
        upstream.browserRequests.some((entry) => entry.agentId === agentB.id),
        false,
        "Agent B upstream must never receive a native-browser request",
      );

      // Denied: Installation read and Namespace creation (admin-only).
      const installationRead = await browserApiFetch(page, "/installation", {
        sessionKey: session.sessionKey,
      });
      assert.equal(installationRead.status, 403, installationRead.text);

      const namespaceCreate = await browserApiFetch(page, "/namespaces", {
        method: "POST",
        sessionKey: session.sessionKey,
        body: { name: `Forbidden ${realmLabel} ${suffix}` },
      });
      assert.equal(namespaceCreate.status, 403, namespaceCreate.text);
    }

    const expectedButtons = ["Continue with Corp Keycloak", "Continue with Partner Keycloak"];
    const auditBefore = (await prepared.state.transact((unit) => unit.audit.list())).length;

    // Chromium context 1: sign in via Corp Keycloak (realm `oce`, legacy callback).
    const corpOpened = await openMultiPage(
      t,
      prepared.endpoints,
      "/api/auth/providers/oidc/callback",
    );
    const corpSession = await completeMultiProviderLogin(corpOpened, {
      buttonName: "Continue with Corp Keycloak",
      username: corpUser.username,
      password: corpUser.password,
      expectedIssuer: prepared.endpoints.issuer,
      expectedClientId: corpClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/callback",
      expectedResultPath: "/api/auth/providers/oidc/result",
      expectedUserId: aliceMulti.id,
      visibleButtons: expectedButtons,
    });
    await verifyAgentChatAndRbac(corpOpened.page, corpSession, "corp");

    // Fresh Chromium context 2: sign in via Partner Keycloak (disposable realm `oce-partner-*`).
    const partnerOpened = await openMultiPage(
      t,
      partnerRealm,
      "/api/auth/providers/oidc/partner/callback",
    );
    const partnerSession = await completeMultiProviderLogin(partnerOpened, {
      buttonName: "Continue with Partner Keycloak",
      username: partnerUser.username,
      password: partnerUser.password,
      expectedIssuer: partnerRealm.issuer,
      expectedClientId: partnerClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/partner/callback",
      expectedResultPath: "/api/auth/providers/oidc/partner/result",
      expectedUserId: aliceMulti.id,
      visibleButtons: expectedButtons,
    });
    assert.notEqual(partnerSession.sessionKey, corpSession.sessionKey);
    await verifyAgentChatAndRbac(partnerOpened.page, partnerSession, "partner");

    // Verify durable Postgres audit records attribute both completions and Agent B denials to aliceMulti.
    const auditEvents = (await prepared.state.transact((unit) => unit.audit.list())).slice(
      auditBefore,
    );
    const completedChats = auditEvents.filter(
      (event) =>
        event.action === "openclaw.agents.chat.completed" &&
        event.outcome === "success" &&
        event.actorId === aliceMultiPrincipalId &&
        event.resource.id === agentA.id,
    );
    assert.equal(completedChats.length, 2, "both realms' Agent A chat turns were audited");
    const agentBDenials = auditEvents.filter(
      (event) =>
        event.kind === "authorization_denial" &&
        event.actorId === aliceMultiPrincipalId &&
        event.resource.id === agentB.id &&
        event.authorization?.action === "operate",
    );
    assert.ok(agentBDenials.length >= 2, "both realms' Agent B operate denials were audited");
  },
);

test(
  "separate Keycloak realms enforce independent enrollment policies and refuse cross-realm email collisions",
  { skip: requiresKeycloak, timeout: 120_000 },
  async (t) => {
    const suffix = randomBytes(4).toString("hex");
    const prepared = await prepareInstallation(t);
    const partnerRealm = await createKeycloakTestRealm(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      `oce-partner-${suffix}`,
    );

    // Distinct Installation Roles and Groups for each provider's enrollment policy.
    const corpRoleId = `role-corp-enroll-${suffix}`;
    const partnerRoleId = `role-partner-enroll-${suffix}`;
    const corpGroupId = `group-corp-enroll-${suffix}`;
    const partnerGroupId = `group-partner-enroll-${suffix}`;
    await prepared.pool.query(
      `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
       VALUES ($1, NULL, 'Corp Enrolled Role', $2::jsonb),
              ($3, NULL, 'Partner Enrolled Role', $4::jsonb)`,
      [
        corpRoleId,
        JSON.stringify([{ action: "read", resourceKind: "installation" }]),
        partnerRoleId,
        JSON.stringify([{ action: "read", resourceKind: "preset" }]),
      ],
    );
    await prepared.pool.query(
      `INSERT INTO occ.iam_groups (id, namespace_id, name)
       VALUES ($1, NULL, 'Corp Enrolled Group'),
              ($2, NULL, 'Partner Enrolled Group')`,
      [corpGroupId, partnerGroupId],
    );

    // Corp realm (`oce`): `groups` claim allows only `employees`.
    const corpEmployeesGroup = await createKeycloakGroup(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      "employees",
    );
    const corpPartnersGroup = await createKeycloakGroup(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      "partners",
    );
    const corpClient = await createKeycloakClient(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        clientId: `corp-enroll-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/callback`],
        protocolMappers: [groupMembershipMapper("groups")],
      },
    );
    const sharedEmail = `corp-emp-${suffix}@example.test`;
    const corpAllowedUser = await createKeycloakUser(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        username: `corp-emp-${suffix}`,
        password: randomBytes(24).toString("base64url"),
        email: sharedEmail,
        firstName: "Corp",
        lastName: "Employee",
        groupIds: [corpEmployeesGroup.id],
      },
    );
    const corpRefusedUser = await createKeycloakUser(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        username: `corp-partner-only-${suffix}`,
        password: randomBytes(24).toString("base64url"),
        email: `corp-partner-only-${suffix}@example.test`,
        firstName: "Corp",
        lastName: "WrongGroup",
        groupIds: [corpPartnersGroup.id],
      },
    );

    // Partner realm (`oce-partner-*`): `teams` claim allows only `partners`.
    const partnerTeamsGroup = await createKeycloakGroup(
      t,
      partnerRealm.issuer,
      prepared.secrets.admin,
      "partners",
      false,
    );
    const partnerClient = await createKeycloakClient(
      t,
      partnerRealm.issuer,
      prepared.secrets.admin,
      {
        clientId: `partner-enroll-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/partner/callback`],
        protocolMappers: [groupMembershipMapper("teams")],
        cleanup: false,
      },
    );
    const partnerAllowedUser = await createKeycloakUser(
      t,
      partnerRealm.issuer,
      prepared.secrets.admin,
      {
        username: `partner-ok-${suffix}`,
        password: randomBytes(24).toString("base64url"),
        email: `partner-ok-${suffix}@example.test`,
        firstName: "Partner",
        lastName: "Member",
        groupIds: [partnerTeamsGroup.id],
        cleanup: false,
      },
    );
    const partnerCollisionUser = await createKeycloakUser(
      t,
      partnerRealm.issuer,
      prepared.secrets.admin,
      {
        username: `partner-collide-${suffix}`,
        password: randomBytes(24).toString("base64url"),
        email: sharedEmail,
        firstName: "Partner",
        lastName: "Collision",
        groupIds: [partnerTeamsGroup.id],
        cleanup: false,
      },
    );

    await startMultiProviderConsole(t, {
      providers: [
        {
          key: "corp",
          endpoints: prepared.endpoints,
          clientId: corpClient.clientId,
          clientSecret: corpClient.clientSecret,
          displayName: "Corp Keycloak",
          legacyCallback: true,
          enrollment: {
            admission: { groupsClaim: "groups", anyOf: ["employees"] },
            createAccount: {
              enabled: true,
              role: { id: corpRoleId, scope: "installation" },
              requireVerifiedEmail: true,
            },
            groupIds: [corpGroupId],
          },
        },
        {
          key: "partner",
          endpoints: partnerRealm,
          clientId: partnerClient.clientId,
          clientSecret: partnerClient.clientSecret,
          displayName: "Partner Keycloak",
          enrollment: {
            admission: { groupsClaim: "teams", anyOf: ["partners"] },
            createAccount: {
              enabled: true,
              role: { id: partnerRoleId, scope: "installation" },
              requireVerifiedEmail: true,
            },
            groupIds: [partnerGroupId],
          },
        },
      ],
    });

    const principalBindings = async (principalId) =>
      (
        await prepared.pool.query(
          "SELECT role_id FROM occ.iam_access_bindings WHERE identity_subject_id = $1 ORDER BY role_id",
          [principalId],
        )
      ).rows.map((row) => text(record(row).role_id));
    const principalGroups = async (principalId) =>
      (
        await prepared.pool.query(
          "SELECT group_id FROM occ.iam_group_memberships WHERE principal_id = $1 ORDER BY group_id",
          [principalId],
        )
      ).rows.map((row) => text(record(row).group_id));

    // 1. Corp user with `groups: ["employees"]` enrolls with Role A and Group A.
    const corpEnrolledPage = await openMultiPage(
      t,
      prepared.endpoints,
      "/api/auth/providers/oidc/callback",
    );
    const corpEnrolledSession = await completeMultiProviderLogin(corpEnrolledPage, {
      buttonName: "Continue with Corp Keycloak",
      username: corpAllowedUser.username,
      password: corpAllowedUser.password,
      expectedIssuer: prepared.endpoints.issuer,
      expectedClientId: corpClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/callback",
      expectedResultPath: "/api/auth/providers/oidc/result",
    });
    const corpEnrolledPrincipalId = await accountPrincipalId(
      prepared.pool,
      corpEnrolledSession.user.id,
    );
    assert.deepEqual(await principalBindings(corpEnrolledPrincipalId), [corpRoleId]);
    assert.deepEqual(await principalGroups(corpEnrolledPrincipalId), [corpGroupId]);
    assert.equal(
      (
        await browserApiFetch(corpEnrolledPage.page, "/installation", {
          sessionKey: corpEnrolledSession.sessionKey,
        })
      ).status,
      200,
    );

    // 2. Corp user with only `groups: ["partners"]` is refused (`?authError=oidc`) with zero account created.
    const beforeCorpRefusal = await authRowCounts(prepared.pool);
    const corpRefusedPage = await openMultiPage(
      t,
      prepared.endpoints,
      "/api/auth/providers/oidc/callback",
    );
    const corpRefusedCallback = await submitKeycloakLogin(corpRefusedPage, {
      buttonName: "Continue with Corp Keycloak",
      username: corpRefusedUser.username,
      password: corpRefusedUser.password,
      expectedIssuer: prepared.endpoints.issuer,
    });
    assert.equal(corpRefusedCallback.status(), 302);
    assert.equal(corpRefusedCallback.headers().location, "/console/?authError=oidc");
    await corpRefusedPage.page.getByText("Could not sign in with Corp Keycloak").first().waitFor();
    assert.equal(await readBrowserSession(corpRefusedPage.page), null);
    assert.deepEqual(
      await authRowCounts(prepared.pool),
      beforeCorpRefusal,
      "refused corp group must create no user, method, or session",
    );

    // 3. Partner user with `teams: ["partners"]` enrolls with distinct account, Role B, and Group B.
    const partnerEnrolledPage = await openMultiPage(
      t,
      partnerRealm,
      "/api/auth/providers/oidc/partner/callback",
    );
    const partnerEnrolledSession = await completeMultiProviderLogin(partnerEnrolledPage, {
      buttonName: "Continue with Partner Keycloak",
      username: partnerAllowedUser.username,
      password: partnerAllowedUser.password,
      expectedIssuer: partnerRealm.issuer,
      expectedClientId: partnerClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/partner/callback",
      expectedResultPath: "/api/auth/providers/oidc/partner/result",
    });
    assert.notEqual(partnerEnrolledSession.user.id, corpEnrolledSession.user.id);
    const partnerEnrolledPrincipalId = await accountPrincipalId(
      prepared.pool,
      partnerEnrolledSession.user.id,
    );
    assert.deepEqual(await principalBindings(partnerEnrolledPrincipalId), [partnerRoleId]);
    assert.deepEqual(await principalGroups(partnerEnrolledPrincipalId), [partnerGroupId]);
    assert.equal(
      (
        await browserApiFetch(partnerEnrolledPage.page, "/installation", {
          sessionKey: partnerEnrolledSession.sessionKey,
        })
      ).status,
      403,
    );

    // 4. Distinct partner user sharing the corp user's email is refused (`?authError=oidc/partner`),
    //    with zero implicit merge and zero extra occ.account row added to the corp user.
    const beforeCollision = await authRowCounts(prepared.pool);
    const collisionPage = await openMultiPage(
      t,
      partnerRealm,
      "/api/auth/providers/oidc/partner/callback",
    );
    const collisionCallback = await submitKeycloakLogin(collisionPage, {
      buttonName: "Continue with Partner Keycloak",
      username: partnerCollisionUser.username,
      password: partnerCollisionUser.password,
      expectedIssuer: partnerRealm.issuer,
    });
    assert.equal(collisionCallback.status(), 302);
    assert.equal(collisionCallback.headers().location, "/console/?authError=oidc/partner");
    await collisionPage.page.getByText("Could not sign in with Partner Keycloak").first().waitFor();
    assert.equal(await readBrowserSession(collisionPage.page), null);
    assert.deepEqual(
      await authRowCounts(prepared.pool),
      beforeCollision,
      "cross-realm email collision must not create a user, method, or session",
    );
    const corpAccountMethods = (
      await prepared.pool.query(
        "SELECT provider_id FROM occ.account WHERE user_id = $1 ORDER BY provider_id",
        [corpEnrolledSession.user.id],
      )
    ).rows.map((row) => text(record(row).provider_id));
    assert.deepEqual(
      corpAccountMethods,
      [
        "credential",
        oidcProviderId({ issuer: prepared.endpoints.issuer, clientId: corpClient.clientId }),
      ].sort(),
      "corp user keeps only its original credential and corp OIDC method",
    );
  },
);

test(
  "cross-provider authorization callbacks, receipts, and unknown provider keys fail closed with real Keycloak",
  { skip: requiresKeycloak, timeout: 120_000 },
  async (t) => {
    const suffix = randomBytes(4).toString("hex");
    const prepared = await prepareInstallation(t);
    const partnerRealm = await createKeycloakTestRealm(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      `oce-partner-${suffix}`,
    );

    const corpClient = await createKeycloakClient(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        clientId: `corp-cross-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/callback`],
      },
    );
    const corpUser = await createKeycloakUser(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        username: `cross-user-${suffix}`,
        password: randomBytes(24).toString("base64url"),
        email: `cross-user-${suffix}@example.test`,
        firstName: "Cross",
        lastName: "User",
      },
    );
    const partnerClient = await createKeycloakClient(
      t,
      partnerRealm.issuer,
      prepared.secrets.admin,
      {
        clientId: `partner-cross-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/partner/callback`],
        cleanup: false,
      },
    );

    const crossCallbackChecked = Promise.withResolvers();
    let crossCallbackInjected = false;
    const server = await startMultiProviderConsole(t, {
      providers: [
        {
          key: "corp",
          endpoints: prepared.endpoints,
          clientId: corpClient.clientId,
          clientSecret: corpClient.clientSecret,
          displayName: "Corp Keycloak",
          legacyCallback: true,
        },
        {
          key: "partner",
          endpoints: partnerRealm,
          clientId: partnerClient.clientId,
          clientSecret: partnerClient.clientSecret,
          displayName: "Partner Keycloak",
        },
      ],
      // 1. Intercept the real browser request following Keycloak's 302 redirect to corp's
      //    callback BEFORE corp's handler consumes the attempt, replay real code+state+binding
      //    cookie against partner's callback (must fail closed without consuming corp's attempt),
      //    then let corp's real callback proceed.
      beforeRequest: async (request, runningApp) => {
        if (
          crossCallbackInjected ||
          request.method !== "GET" ||
          !request.url.startsWith("/api/auth/providers/oidc/callback?")
        ) {
          return;
        }
        crossCallbackInjected = true;
        try {
          const callbackUrl = new URL(request.url, origin);
          const code = callbackUrl.searchParams.get("code");
          const state = callbackUrl.searchParams.get("state");
          assert.ok(code && state, "Keycloak redirect carries real code and state");
          const cookieHeader = String(request.headers.cookie ?? "");
          assert.ok(
            cookieHeader.includes("__Host-occ_login_attempt="),
            "browser carries corp's real login-attempt binding cookie",
          );
          const beforeCross = await authRowCounts(prepared.pool);
          const crossCallback = await runningApp.inject({
            method: "GET",
            url: `/api/auth/providers/oidc/partner/callback?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`,
            headers: {
              host: new URL(origin).host,
              cookie: cookieHeader,
            },
          });
          assert.equal(crossCallback.statusCode, 302);
          assert.equal(crossCallback.headers.location, "/console/?authError=oidc/partner");
          assert.equal(
            String(crossCallback.headers["set-cookie"] ?? "").includes(sessionCookieName),
            false,
            "cross-provider callback must not set a session cookie",
          );
          assert.deepEqual(
            await authRowCounts(prepared.pool),
            beforeCross,
            "cross-provider callback must not create any session or account",
          );
          crossCallbackChecked.resolve(undefined);
        } catch (error) {
          crossCallbackChecked.reject(error);
        }
      },
    });
    const app = server.getApp();

    const adminHeaders = await signedInHeaders(
      app,
      origin,
      { email: adminEmail, password: prepared.adminPassword },
      prepared.address(),
    );
    const crossAccount = await createAccount(app, adminHeaders, {
      email: `cross-account-${suffix}@example.test`,
      password: randomBytes(24).toString("base64url"),
    });
    const attached = await app.inject({
      method: "POST",
      url: `/api/auth/accounts/${crossAccount.id}/providers/oidc/corp`,
      headers: adminHeaders,
      payload: {
        subject: corpUser.id,
        expectedIssuer: prepared.endpoints.issuer,
        expectedClientId: corpClient.clientId,
        expectedVersion: integer(
          record(await readAccount(app, adminHeaders, crossAccount.id)).version,
        ),
      },
    });
    assert.equal(attached.statusCode, 200, attached.body);

    const opened = await openMultiPage(t, prepared.endpoints, "/api/auth/providers/oidc/callback");
    const { page, context } = opened;
    /** @type {string | undefined} */
    let corpAttemptId;
    const crossResultChecked = Promise.withResolvers();

    // Capture corp's real attemptId when Console posts /api/auth/providers/oidc/start.
    page.on("response", async (response) => {
      if (new URL(response.url()).pathname === "/api/auth/providers/oidc/start") {
        try {
          corpAttemptId = text(recordData(await response.json()).attemptId);
        } catch {
          // Handled by downstream assertions if missing.
        }
      }
    });

    // 2. Intercept Console's /api/auth/providers/oidc/result exchange after corp's callback
    //    succeeded, post corp's real attemptId + receipt cookie + session cookie to partner's
    //    result endpoint (must answer 401 without consuming corp's receipt), then continue.
    await page.route(`${origin}/api/auth/providers/oidc/result`, async (route) => {
      try {
        const postBody = record(JSON.parse(route.request().postData() ?? "{}"));
        const postedAttemptId = text(postBody.attemptId);
        if (corpAttemptId !== undefined) {
          assert.equal(postedAttemptId, corpAttemptId);
        }
        const browserCookies = await context.cookies(origin);
        assert.ok(
          browserCookies.some((cookie) => cookie.name === "__Host-occ_login_receipt"),
          "corp callback set the real login receipt cookie",
        );
        assert.ok(
          browserCookies.some((cookie) => cookie.name === sessionCookieName),
          "corp callback set the real session cookie",
        );
        const cookieHeader = browserCookies
          .map((cookie) => `${cookie.name}=${cookie.value}`)
          .join("; ");
        const crossResult = await app.inject({
          method: "POST",
          url: "/api/auth/providers/oidc/partner/result",
          headers: {
            host: new URL(origin).host,
            origin,
            "sec-fetch-site": "same-origin",
            cookie: cookieHeader,
          },
          payload: { attemptId: postedAttemptId },
        });
        assert.equal(crossResult.statusCode, 401, crossResult.body);
        assert.equal(
          asRecord(asRecord(crossResult.json())?.data)?.sessionKey,
          undefined,
          "cross-provider result must not return a sessionKey",
        );
        crossResultChecked.resolve(undefined);
      } catch (error) {
        crossResultChecked.reject(error);
      }
      await route.continue();
    });

    const session = await completeMultiProviderLogin(opened, {
      buttonName: "Continue with Corp Keycloak",
      username: corpUser.username,
      password: corpUser.password,
      expectedIssuer: prepared.endpoints.issuer,
      expectedClientId: corpClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/callback",
      expectedResultPath: "/api/auth/providers/oidc/result",
      expectedUserId: crossAccount.id,
    });
    await crossCallbackChecked.promise;
    await crossResultChecked.promise;
    assert.equal(session.user.id, crossAccount.id);

    // 3. Unknown :providerKey and accessing legacy-callback provider `corp` at `/oidc/corp/*`
    //    all fail closed with zero sessions created.
    const beforeClosed = await authRowCounts(prepared.pool);
    const syntheticBinding = randomBytes(32).toString("base64url");
    const browserCookieHeader = (await context.cookies(origin))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
    for (const providerKey of ["nonexistent", "corp"]) {
      const startClosed = await app.inject({
        method: "POST",
        url: `/api/auth/providers/oidc/${providerKey}/start`,
        headers: {
          host: new URL(origin).host,
          origin,
          "sec-fetch-site": "same-origin",
        },
      });
      assert.equal(startClosed.statusCode, 403, `${providerKey} start must fail closed`);
      assert.equal(
        String(startClosed.headers["set-cookie"] ?? "").includes(sessionCookieName),
        false,
      );

      const callbackClosed = await app.inject({
        method: "GET",
        url: `/api/auth/providers/oidc/${providerKey}/callback?state=${syntheticBinding}&code=unused-code`,
        headers: { host: new URL(origin).host },
      });
      assert.equal(callbackClosed.statusCode, 302, `${providerKey} callback must redirect`);
      assert.equal(callbackClosed.headers.location, `/console/?authError=oidc/${providerKey}`);
      assert.equal(
        String(callbackClosed.headers["set-cookie"] ?? "").includes(sessionCookieName),
        false,
      );

      const resultClosed = await app.inject({
        method: "POST",
        url: `/api/auth/providers/oidc/${providerKey}/result`,
        headers: {
          host: new URL(origin).host,
          origin,
          "sec-fetch-site": "same-origin",
          cookie: browserCookieHeader,
        },
        payload: { attemptId: corpAttemptId ?? syntheticBinding },
      });
      assert.equal(resultClosed.statusCode, 403, `${providerKey} result must fail closed`);
    }
    assert.deepEqual(
      await authRowCounts(prepared.pool),
      beforeClosed,
      "unknown and disabled named routes create zero sessions or accounts",
    );
  },
);

test(
  "Keycloak provider secret rotation and provider removal isolate sessions and preserve sibling provider and recovery sign-in",
  { skip: requiresKeycloak, timeout: 120_000 },
  async (t) => {
    const suffix = randomBytes(4).toString("hex");
    const prepared = await prepareInstallation(t);
    const partnerRealm = await createKeycloakTestRealm(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      `oce-partner-${suffix}`,
    );

    const corpClient = await createKeycloakClient(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        clientId: `corp-rotate-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/callback`],
      },
    );
    const corpUser = await createKeycloakUser(
      t,
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      {
        username: `alice-rot-corp-${suffix}`,
        password: randomBytes(24).toString("base64url"),
        email: `alice-rot-corp-${suffix}@example.test`,
        firstName: "Alice",
        lastName: "RotateCorp",
      },
    );
    const partnerClient = await createKeycloakClient(
      t,
      partnerRealm.issuer,
      prepared.secrets.admin,
      {
        clientId: `partner-rotate-${suffix}`,
        clientSecret: randomBytes(32).toString("base64url"),
        redirectUris: [`${origin}/api/auth/providers/oidc/partner/callback`],
        cleanup: false,
      },
    );
    const partnerUser = await createKeycloakUser(t, partnerRealm.issuer, prepared.secrets.admin, {
      username: `alice-rot-partner-${suffix}`,
      password: randomBytes(24).toString("base64url"),
      email: `alice-rot-partner-${suffix}@example.test`,
      firstName: "Alice",
      lastName: "RotatePartner",
      cleanup: false,
    });

    const corpProviderConfig = (clientSecret) => ({
      key: "corp",
      endpoints: prepared.endpoints,
      clientId: corpClient.clientId,
      clientSecret,
      displayName: "Corp Keycloak",
      legacyCallback: true,
    });
    const partnerProviderConfig = {
      key: "partner",
      endpoints: partnerRealm,
      clientId: partnerClient.clientId,
      clientSecret: partnerClient.clientSecret,
      displayName: "Partner Keycloak",
    };
    const extraSettings = { OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only" };

    const server = await startMultiProviderConsole(t, {
      providers: [corpProviderConfig(corpClient.clientSecret), partnerProviderConfig],
      extraSettings,
    });
    const app = server.getApp();

    const adminHeaders = await signedInHeaders(
      app,
      origin,
      { email: adminEmail, password: prepared.adminPassword },
      prepared.address(),
    );
    const aliceRot = await createAccount(app, adminHeaders, {
      email: `alice-rot-${suffix}@example.test`,
      password: randomBytes(24).toString("base64url"),
    });
    const aliceRotPrincipalId = await accountPrincipalId(prepared.pool, aliceRot.id);
    for (const [providerKey, subject, expectedIssuer, expectedClientId] of [
      ["corp", corpUser.id, prepared.endpoints.issuer, corpClient.clientId],
      ["partner", partnerUser.id, partnerRealm.issuer, partnerClient.clientId],
    ]) {
      const attached = await app.inject({
        method: "POST",
        url: `/api/auth/accounts/${aliceRot.id}/providers/oidc/${providerKey}`,
        headers: adminHeaders,
        payload: {
          subject,
          expectedIssuer,
          expectedClientId,
          expectedVersion: integer(
            record(await readAccount(app, adminHeaders, aliceRot.id)).version,
          ),
        },
      });
      assert.equal(attached.statusCode, 200, attached.body);
    }

    // Context 1: active corp session.
    const corpContext1 = await openMultiPage(
      t,
      prepared.endpoints,
      "/api/auth/providers/oidc/callback",
    );
    await completeMultiProviderLogin(corpContext1, {
      buttonName: "Continue with Corp Keycloak",
      username: corpUser.username,
      password: corpUser.password,
      expectedIssuer: prepared.endpoints.issuer,
      expectedClientId: corpClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/callback",
      expectedResultPath: "/api/auth/providers/oidc/result",
      expectedUserId: aliceRot.id,
    });

    // Context 2: active partner session.
    const partnerContext2 = await openMultiPage(
      t,
      partnerRealm,
      "/api/auth/providers/oidc/partner/callback",
    );
    await completeMultiProviderLogin(partnerContext2, {
      buttonName: "Continue with Partner Keycloak",
      username: partnerUser.username,
      password: partnerUser.password,
      expectedIssuer: partnerRealm.issuer,
      expectedClientId: partnerClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/partner/callback",
      expectedResultPath: "/api/auth/providers/oidc/partner/result",
      expectedUserId: aliceRot.id,
    });

    // Context 3: active local recovery administrator password session.
    const recoveryContext3 = await signInRecoveryBrowser(
      t,
      prepared,
      "Continue with Corp Keycloak",
    );

    // Context 4: start an in-flight corp browser login before secret rotation (pausing once
    // Keycloak's login form is open, after /start created the pre-rotation attempt in Postgres
    // and set __Host-occ_login_attempt in the browser).
    const inFlightContext4 = await openMultiPage(
      t,
      prepared.endpoints,
      "/api/auth/providers/oidc/callback",
    );
    await inFlightContext4.page.goto(`${origin}/console/`);
    await inFlightContext4.page
      .getByRole("button", { name: "Continue with Corp Keycloak" })
      .click();
    const expectedCorpIssuer = new URL(prepared.endpoints.issuer);
    await inFlightContext4.page.waitForURL(
      (url) =>
        url.origin === expectedCorpIssuer.origin &&
        url.pathname.startsWith(`${expectedCorpIssuer.pathname}/`),
    );
    await inFlightContext4.page.locator("#username").fill(corpUser.username);
    await inFlightContext4.page.locator("#password").fill(corpUser.password);

    // Rotate corp's real Keycloak client secret and restart API with the rotated secret.
    const rotatedCorpSecret = await rotateKeycloakClientSecret(
      prepared.endpoints.issuer,
      prepared.secrets.admin,
      corpClient.clientId,
      corpClient.clientSecret,
      prepared.endpoints.tokenUrl,
    );
    await server.restart(
      [corpProviderConfig(rotatedCorpSecret), partnerProviderConfig],
      extraSettings,
    );

    // Active corp, partner, and recovery sessions all stay valid across client secret rotation.
    assert.equal((await readBrowserSession(corpContext1.page))?.user.id, aliceRot.id);
    assert.equal((await readBrowserSession(partnerContext2.page))?.user.id, aliceRot.id);
    assert.equal((await readBrowserSession(recoveryContext3.page))?.user.id, prepared.adminId);

    // Submitting the pre-rotation in-flight corp login now fails closed (`?authError=oidc`)
    // because the restarted API rejects the pre-rotation attemptProviderId secret digest.
    await inFlightContext4.page.locator("#kc-login").click();
    const preRotationCallback = await inFlightContext4.callback;
    assert.equal(preRotationCallback.status(), 302);
    assert.equal(preRotationCallback.headers().location, "/console/?authError=oidc");
    await inFlightContext4.page.getByText("Could not sign in with Corp Keycloak").first().waitFor();
    assert.equal(await readBrowserSession(inFlightContext4.page), null);

    // Fresh corp browser login succeeds using the rotated client secret.
    const corpFreshContext = await openMultiPage(
      t,
      prepared.endpoints,
      "/api/auth/providers/oidc/callback",
    );
    await completeMultiProviderLogin(corpFreshContext, {
      buttonName: "Continue with Corp Keycloak",
      username: corpUser.username,
      password: corpUser.password,
      expectedIssuer: prepared.endpoints.issuer,
      expectedClientId: corpClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/callback",
      expectedResultPath: "/api/auth/providers/oidc/result",
      expectedUserId: aliceRot.id,
    });

    // Restart API with corp REMOVED (only partner + local recovery remain configured).
    const endedAudits = async () =>
      (await prepared.state.transact((unit) => unit.audit.list())).filter(
        ({ action }) => action === "authentication.session.end",
      );
    const endedBefore = (await endedAudits()).length;
    const corpProviderId = oidcProviderId({
      issuer: prepared.endpoints.issuer,
      clientId: corpClient.clientId,
    });
    await server.restart([partnerProviderConfig], extraSettings);

    // Corp's active sessions end lazily and record PROVIDER_NOT_CONFIGURED audit events.
    assert.equal(await readBrowserSession(corpContext1.page), null);
    assert.equal(await readBrowserSession(corpFreshContext.page), null);
    // Repeated check neither revives nor duplicates the audit event.
    assert.equal(await readBrowserSession(corpContext1.page), null);

    const newEnded = (await endedAudits()).slice(endedBefore);
    assert.equal(newEnded.length, 2, "both corp sessions recorded PROVIDER_NOT_CONFIGURED");
    for (const audit of newEnded) {
      assert.equal(audit.kind, "mutation");
      assert.equal(audit.outcome, "success");
      assert.equal(audit.actorId, aliceRotPrincipalId);
      assert.equal(audit.details?.userId, aliceRot.id);
      assert.equal(audit.details?.providerId, corpProviderId);
      assert.equal(audit.details?.reason, "PROVIDER_NOT_CONFIGURED");
    }

    // Sibling partner session, fresh partner browser sign-in, and recovery session/sign-in all work.
    assert.equal((await readBrowserSession(partnerContext2.page))?.user.id, aliceRot.id);
    assert.equal((await readBrowserSession(recoveryContext3.page))?.user.id, prepared.adminId);

    const partnerFreshContext = await openMultiPage(
      t,
      partnerRealm,
      "/api/auth/providers/oidc/partner/callback",
    );
    await partnerFreshContext.page.goto(`${origin}/console/`);
    await partnerFreshContext.page
      .getByRole("button", { name: "Continue with Partner Keycloak" })
      .waitFor();
    assert.equal(
      await partnerFreshContext.page
        .getByRole("button", { name: "Continue with Corp Keycloak" })
        .count(),
      0,
      "removed corp provider is no longer offered on Console sign-in",
    );
    await completeMultiProviderLogin(partnerFreshContext, {
      buttonName: "Continue with Partner Keycloak",
      username: partnerUser.username,
      password: partnerUser.password,
      expectedIssuer: partnerRealm.issuer,
      expectedClientId: partnerClient.clientId,
      expectedCallbackPath: "/api/auth/providers/oidc/partner/callback",
      expectedResultPath: "/api/auth/providers/oidc/partner/result",
      expectedUserId: aliceRot.id,
    });

    await signInRecoveryBrowser(t, prepared, "Continue with Partner Keycloak");
  },
);
