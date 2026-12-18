import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:https";
import { createConnection, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { IncomingHttpHeaders } from "node:http";
import type { TestContext } from "node:test";
import {
  AgentResponse,
  type ComputeDriver,
  type PermissionAction,
  type ConfigurationDriver,
  type SecretDriver,
} from "../../packages/contracts/src/index.ts";
import { once } from "node:events";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

import { createPostgresControllerAuth } from "./password-hasher.ts";
import { betterAuthIssuer } from "../../apps/controller/src/auth/index.ts";
import { oidcLoginConfiguration } from "../../apps/controller/src/auth/oidc.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import { deriveNativeAdminHost } from "../../apps/controller/src/gateway/native-admin.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import {
  OpenClawController,
  PostgresPlatformState,
  PostgresHumanAuthentication,
} from "../../packages/occ/src/index.ts";
import { createFixtureResponse } from "./console-fixture-response.ts";
import { createTestConfigurationDriver } from "./configuration-driver.ts";
import { createTestSecretDriver } from "./secret-driver.ts";
import { cookieHeaderFromSetCookie } from "./auth-session.ts";
import { injectJson as inject } from "./inject-json.ts";
import {
  ensureDevelopmentBootstrap,
  privateBootstrapDirectory,
} from "./bootstrap-installation.mjs";
import { createHarnessConfiguration, withNativeAdminGateway } from "./harness-configuration.ts";
import { createReadyComputeDriver } from "./development.ts";
import { selfSigned } from "./certificates.ts";
import { fixtureOidcIssuer } from "./production-sign-in.mjs";
import { temporaryDirectory } from "./temporary-directory.mjs";
import { waitUntil } from "./wait-for.ts";

type NativeApp = ReturnType<typeof createFastifyApp>;

interface NativeSession {
  origin: string;
  sessionKey: string;
  cookie: string;
}
interface NativeTarget {
  origin: string;
}
interface UpstreamRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
}
interface NativeApiOptions {
  origin?: string;
  exchange?: boolean;
  nativeAdminEnabled?: boolean;
  poolOptions?: Pick<pg.PoolConfig, "max" | "connectionTimeoutMillis">;
  auditSink?: (sink: PostgresPlatformState["auditSink"]) => PostgresPlatformState["auditSink"];
}
type NativeApi = Awaited<ReturnType<typeof createApi>>;
type NativeUpstream = Awaited<ReturnType<typeof startNativeHttpsUpstream>>;

const databaseUrl = process.env.OCC_TEST_DATABASE_URL;
export const adminEmail = "postgres-admin@openclaw.local";
const adminPassword = "postgres-development-password";
const authSecret = "native-admin-postgres-auth-secret-minimum-32-bytes";
export const publicOrigin = "https://console.example.test:9443";
const authBaseURL = publicOrigin;
const cookieDomain = "example.test";
export const nativeDomain = `native-pg.${cookieDomain}`;
export const nativeGatewayApiKey = `native-postgres-gateway-key-${randomUUID()}`;
export const nativeBrowserCredential = randomBytes(32).toString("hex");
// Production renews every 25 s and bounds each renewal at 5 s, which is the documented
// 30 s revocation bound. A short interval proves the same renewal path without the wait.
const leaseIntervalMs = 500;
const leaseRenewalTimeoutMs = 5_000;
export const requiresPostgres = {
  skip: databaseUrl
    ? false
    : "Set OCC_TEST_DATABASE_URL to a migrated disposable PostgreSQL database.",
};

export function assertNativeGitCoauthorClaim(
  headers: IncomingHttpHeaders,
  expected?: { name: string | null; email: string },
) {
  assert.equal(headers["x-occ-git-coauthor-name"], undefined);
  assert.equal(headers["x-occ-git-coauthor-email"], undefined);
  assert.equal(headers["x-occ-git-coauthor-email-verified"], undefined);
  const assertion = headers["x-occ-git-coauthor-assertion"];
  if (!expected) {
    assert.equal(assertion, undefined);
    return;
  }
  assert.ok(typeof assertion === "string");
  const envelope = /^v1\.([\w-]+)\.([0-9a-f]{64})$/u.exec(assertion);
  assert.ok(envelope);
  const [, payload, mac] = envelope;
  assert.ok(payload);
  assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")), [
    expected.name,
    expected.email,
  ]);
  assert.equal(
    mac,
    createHmac("sha256", Buffer.from(nativeBrowserCredential, "hex"))
      .update(JSON.stringify(["oce-git-coauthor:v1", headers["x-occ-identity"], payload]))
      .digest("hex"),
  );
}

function nativeOriginForAgent(
  installationId: string,
  namespaceId: string,
  agentId: string,
  origin: string,
) {
  const publicUrl = new URL(origin);
  publicUrl.hostname = deriveNativeAdminHost(
    installationId,
    { namespaceId, id: agentId },
    nativeDomain,
  );
  return `${publicUrl.protocol}//${publicUrl.host}`;
}

function nativeComputeDriver(upstreamPort: number): ComputeDriver {
  return createReadyComputeDriver("native-admin-postgres-compute", {
    implementation: "native-admin-postgres-test-upstream",
    validateHarnessAuth() {},
    async getGatewayBrowserRequest(revision, { principalId, mode }) {
      const subject = `oce:v1:${createHash("sha256").update(principalId).digest("hex")}`;
      return {
        endpoint: `wss://localhost:${upstreamPort}/native-browser/namespaces/${revision.namespaceId}/agents/${revision.agentId}/`,
        subject,
        headers: {
          "x-occ-identity": subject,
          "x-occ-browser-key": nativeBrowserCredential,
          "x-openclaw-scopes": mode === "admin" ? "operator.admin" : "operator.sessions.write",
        },
      };
    },
    getGatewayEndpoint(revision: Parameters<NonNullable<ComputeDriver["getGatewayEndpoint"]>>[0]) {
      return `wss://localhost:${upstreamPort}/namespaces/${revision.namespaceId}/agents/${revision.agentId}/`;
    },
  });
}

export async function startNativeHttpsUpstream(t: TestContext) {
  const directory = await temporaryDirectory(t, "openclaw-native-admin-pg-upstream-");
  const { key, cert, certPath } = await selfSigned(directory, {
    days: 2,
    subjectAltName: `DNS:localhost,IP:127.0.0.1,DNS:console.example.test,DNS:*.${nativeDomain}`,
  });

  const requests: UpstreamRequest[] = [];
  const upgrades: Omit<UpstreamRequest, "method">[] = [];
  const peers: Duplex[] = [];
  const upgradedSockets = new Set<Duplex>();
  const server = createServer({ key, cert }, async (request, response) => {
    requests.push({
      method: request.method,
      url: request.url,
      headers: { ...request.headers },
    });
    response.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "set-cookie": "native_session=must-not-leak; Path=/",
      "x-native-upstream": "reached",
    });
    response.end("native postgres upstream\n");
  });
  server.on("upgrade", (request, socket) => {
    peers.push(socket);
    upgradedSockets.add(socket);
    socket.once("close", () => upgradedSockets.delete(socket));
    upgrades.push({ url: request.url, headers: { ...request.headers } });
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Connection: Upgrade",
        "Upgrade: websocket",
        "",
        "",
      ].join("\r\n"),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    // Successful reconnects may still be open; close owned upgrades before the server.
    for (const socket of upgradedSockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    port: address.port,
    requests,
    upgrades,
    cert,
    key,
    peers,
    directory,
    certPath,
  };
}

export async function ensureBootstrap(t: TestContext) {
  const observer = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  t.after(() => observer.end());
  const state = new PostgresPlatformState(observer);
  if ((await state.loadInstallation()) !== undefined) {
    return;
  }
  const directory = await privateBootstrapDirectory(t, "openclaw-native-admin-pg-bootstrap-");
  await ensureDevelopmentBootstrap(t, {
    databaseUrl,
    directory,
    email: adminEmail,
    password: adminPassword,
    authSecret,
    authBaseURL: "https://console.oce.localhost",
    installationName: "Native admin PostgreSQL session test",
  });
}

export async function createApi(
  t: TestContext,
  label: string,
  upstreamPort: number,
  options: NativeApiOptions = {},
) {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 6,
    ...options.poolOptions,
  });
  let closed = false;
  t.after(async () => {
    if (!closed) {
      closed = true;
      await pool.end();
    }
  });
  const state = new PostgresPlatformState(pool);
  const installation = await state.loadInstallation();
  assert.ok(installation, "the native admin PostgreSQL suite requires a bootstrapped Installation");
  const iamDriver = new NativeIAMDriver(state, {
    id: `native-admin-iam-${label}`,
  });
  const origin = options.origin ?? publicOrigin;
  const recoveryUserId = (
    await pool.query<{ id: string }>('SELECT id FROM occ."user" WHERE email=$1', [adminEmail])
  ).rows[0]!.id;
  const humanAuthentication = new PostgresHumanAuthentication(
    state,
    installation.id,
    betterAuthIssuer(installation.id),
  );
  // Provider redirects are exercised by the browser suite; API cases use recovery login.
  const oidc = oidcLoginConfiguration({
    OCC_AUTH_OIDC_ISSUER: fixtureOidcIssuer.issuer,
    OCC_AUTH_OIDC_AUTHORIZATION_URL: fixtureOidcIssuer.authorizationUrl,
    OCC_AUTH_OIDC_TOKEN_URL: fixtureOidcIssuer.tokenUrl,
    OCC_AUTH_OIDC_JWKS_URL: fixtureOidcIssuer.jwksUrl,
    OCC_AUTH_OIDC_CLIENT_ID: "native-session-proof",
    OCC_AUTH_OIDC_CLIENT_SECRET: "native-session-proof-secret",
    OCC_AUTH_OIDC_TOKEN_AUTH: "client_secret_post",
    OCC_AUTH_OIDC_DISPLAY_NAME: "Test SSO",
  });
  assert.ok(oidc);
  const auth = await createPostgresControllerAuth({
    mode: "development",
    installationId: installation.id,
    baseURL: origin,
    secret: authSecret,
    pool,
    state,
    iamDriver,
    agentDomain: nativeDomain,
    sessionMode: options.exchange ? "host-only-exchange" : "shared-cookie",
    oidc: { ...oidc, recoveryUserId },
  });
  const computeDriver = nativeComputeDriver(upstreamPort);
  const configurationDriver = createTestConfigurationDriver({
    id: `native-admin-configuration-${label}`,
  }) as ConfigurationDriver;
  const secretDriver = createTestSecretDriver({
    id: `native-admin-secret-${label}`,
  }) as SecretDriver;
  const controller = new OpenClawController(installation, {
    state,
    recordOperations: false,
  });
  for (const driver of [iamDriver, computeDriver, configurationDriver, secretDriver]) {
    controller.registerDriver(driver);
    controller.selectDriver(driver.capability, driver.id);
  }
  // This direct fixture performs trusted API initialization before admitting an Agent.
  await controller.initializeSandboxNetworkPolicyCeiling();
  const app = createFastifyApp({
    controller,
    iamDriver,
    computeDriver,
    configurationDriver,
    secretDriver,
    resolveHarness: resolveApprovedHarness,
    auditSink: options.auditSink?.(state.auditSink) ?? state.auditSink,
    auth,
    provisionAuthAccount: (seed, audit, prepared, external) =>
      humanAuthentication.provisionPasswordAccount(prepared, seed, audit, external),
    development: { enabled: false },
    publicOrigin: origin,
    nativeAdmin: {
      enabled: options.nativeAdminEnabled ?? true,
      domain: nativeDomain,
      ...(options.exchange ? { sessionMode: "host-only-exchange" } : {}),
    },
    nativeAdminGatewayApiKey: async () => nativeGatewayApiKey,
    nativeAdminWebSocketLeaseIntervalMs: leaseIntervalMs,
  });
  app.addHook("onClose", async () => {
    if (!closed) {
      closed = true;
      await pool.end();
    }
  });
  return { app, auth, controller, iamDriver, state, pool, origin };
}

export async function signIn(
  app: NativeApp,
  credentials = { email: adminEmail, password: adminPassword },
  origin = authBaseURL,
) {
  const response = await inject(app, "POST", "/api/auth/sign-in/email", {
    headers: { origin },
    body: { email: credentials.email, password: credentials.password },
  });
  assert.equal(response.statusCode, 200, response.body);
  const setCookie = response.headers["set-cookie"];
  const cookie = cookieHeaderFromSetCookie(
    Array.isArray(setCookie) ? setCookie : setCookie === undefined ? [] : [String(setCookie)],
  );
  assert.match(cookie, /(?:__Secure-)?openclaw_occ(?:_shared)?\.session_token=/);
  const current = await inject(app, "GET", "/api/auth/session", { headers: { cookie } });
  assert.equal(current.statusCode, 200, current.body);
  const sessionKey: unknown = current.json().data.sessionKey;
  assert.equal(typeof sessionKey, "string");
  return { origin, cookie, sessionKey: sessionKey as string };
}

export async function createNativeAgent(
  api: NativeApi,
  session: NativeSession,
  upstream: NativeUpstream,
  options: { gitCoauthor?: boolean; gatewayManagedMode?: boolean } = {},
) {
  const adminAccount = await api.pool.query(`SELECT id FROM occ."user" WHERE email = $1 LIMIT 1`, [
    adminEmail,
  ]);
  assert.equal(adminAccount.rowCount, 1, "bootstrap administrator account must exist");
  const principal = (await api.state.loadNativeIAMState()).identities.find(
    (identity) =>
      identity.kind === "principal" &&
      identity.issuer === api.auth.issuer &&
      identity.subject === adminAccount.rows[0].id,
  );
  assert.ok(principal, "bootstrap administrator principal must exist");
  const namespaceResponse = await inject(api.app, "POST", "/namespaces", {
    session,
    body: { name: `Native admin PG ${randomUUID()}` },
  });
  assert.equal(namespaceResponse.statusCode, 201, namespaceResponse.body);
  const namespace = namespaceResponse.json().data;
  await api.controller.handleNamespaceLifecycle(principal.id, namespace.id, "ready");

  const configurationResponse = await inject(
    api.app,
    "POST",
    `/namespaces/${namespace.id}/configurations`,
    {
      session,
      body: {
        kind: "agent",
        values: createHarnessConfiguration("openclaw", "gpt-4.1"),
      },
    },
  );
  assert.equal(configurationResponse.statusCode, 201, configurationResponse.body);
  const configuration = configurationResponse.json().data;

  const fixtureResponse = createFixtureResponse(api.app.getSchemas());

  const agentResponse = await inject(api.app, "POST", `/namespaces/${namespace.id}/agents`, {
    session,
    body: {
      name: `Native admin Agent ${randomUUID()}`,
      configurationId: configuration.id,
      harnessAuth: { method: "runtime" },
      gatewayManagedMode: options.gatewayManagedMode ?? false,
    },
  });
  const { data: agent } = fixtureResponse(
    { status: agentResponse.statusCode, body: agentResponse.json<unknown>() },
    201,
    AgentResponse,
    "create native admin Agent",
  );
  const nativeOrigin = nativeOriginForAgent(
    api.controller.installation.id,
    namespace.id,
    agent.id,
    api.origin,
  );
  const values = withNativeAdminGateway(
    createHarnessConfiguration("openclaw", "gpt-4.1"),
    nativeOrigin,
  );
  if (options.gitCoauthor) {
    Object.assign(values.gateway.auth.trustedProxy, {
      gitCoauthor: {
        nameHeader: "x-occ-git-coauthor-name",
        emailHeader: "x-occ-git-coauthor-email",
        emailVerifiedHeader: "x-occ-git-coauthor-email-verified",
      },
    });
  }
  const compatibleConfiguration = await inject(
    api.app,
    "PATCH",
    `/namespaces/${namespace.id}/configurations/${configuration.id}`,
    {
      session,
      body: { values },
    },
  );
  assert.equal(compatibleConfiguration.statusCode, 200, compatibleConfiguration.body);

  const revision = await api.controller.deployAgent(
    principal.id,
    { development: true, namespaceId: namespace.id, agentId: agent.id },
    resolveApprovedHarness,
  );
  await api.state.transact((unit) =>
    unit.agents.compareAndSetActiveRevision(namespace.id, agent.id, undefined, revision.id),
  );
  const status = await inject(
    api.app,
    "GET",
    `/namespaces/${namespace.id}/agents/${agent.id}/native-admin`,
    { session },
  );
  assert.equal(status.statusCode, 200, status.body);
  assert.equal(status.json().data.status, "available");
  assert.match(status.json().data.host, new RegExp(`\\.${nativeDomain.replaceAll(".", "\\.")}$`));
  assert.equal(upstream.requests.length, 0);
  return { namespace, agent, revision, native: status.json().data, principal };
}

export async function nativeGet(
  api: NativeApi,
  native: NativeTarget,
  cookie: string,
  path = "/settings/profile?tab=devices",
) {
  return inject(api.app, "GET", path, {
    headers: {
      host: new URL(native.origin).host,
      cookie,
      origin: native.origin,
    },
  });
}

export async function createAgentPermissionSession(
  api: NativeApi,
  namespaceId: string,
  agentId: string,
  label: string,
  actions: PermissionAction[] = ["read"],
) {
  const suffix = randomUUID();
  const credentials = {
    email: `${label}-${suffix}@openclaw.local`,
    password: `native-admin-denial-${suffix}`,
    name: `Native admin ${label}`,
  };
  const administrator = await signIn(api.app, undefined, api.origin);
  const created = await inject(api.app, "POST", "/api/auth/accounts", {
    session: administrator,
    body: credentials,
  });
  assert.equal(created.statusCode, 201, created.body);
  const account = created.json().data;
  const roleId = `role-${label}-${suffix}`;
  const bindingId = `binding-${label}-${suffix}`;
  const principal = await api.iamDriver.lookupIdentity({
    issuer: betterAuthIssuer(api.controller.installation.id),
    subject: account.id,
  });
  assert.ok(principal?.kind === "principal", "the created account must have a human principal");
  assert.equal(principal.id, account.principalId);
  const client = await api.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        roleId,
        namespaceId,
        `Native admin ${label}`,
        JSON.stringify(actions.map((action) => ({ action, resourceKind: "agent" }))),
      ],
    );
    await client.query(
      `INSERT INTO occ.iam_access_bindings
       (id, namespace_id, identity_subject_id, group_subject_id, role_id, resource_kind, resource_id)
       VALUES ($1, $2, $3, NULL, $4, 'agent', $5)`,
      [bindingId, namespaceId, principal.id, roleId, agentId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return {
    session: await signIn(api.app, credentials, api.origin),
    principal,
    account,
    credentials,
    roleId,
  };
}

export async function createReadOperateSession(
  api: NativeApi,
  namespaceId: string,
  agentId: string,
  label: string,
  action: PermissionAction = "operate",
) {
  return createAgentPermissionSession(api, namespaceId, agentId, label, ["read", action]);
}

export function trustLocalUpstreamCertificate(t: TestContext, cert: string) {
  const previous = getCACertificates("default");
  setDefaultCACertificates([...previous, cert]);
  t.after(() => setDefaultCACertificates(previous));
}

export async function listen(app: NativeApp) {
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

export async function openNativeWebSocket(
  port: number,
  native: NativeTarget,
  cookie: string,
  path = "/session/socket",
) {
  const socket = createConnection({ host: "127.0.0.1", port });
  await once(socket, "connect");
  const key = randomBytes(16).toString("base64");
  socket.write(
    [
      `GET ${path} HTTP/1.1`,
      `Host: ${new URL(native.origin).host}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      `Origin: ${native.origin}`,
      `Cookie: ${cookie}`,
      "",
      "",
    ].join("\r\n"),
  );
  let received = "";
  const onData = (chunk: Buffer) => {
    received += chunk.toString("latin1");
  };
  socket.on("data", onData);
  await waitUntil("the WebSocket upgrade response", () => received.includes("\r\n\r\n"), {
    timeoutMs: 5_000,
    intervalMs: 25,
  });
  assert.match(received, /^HTTP\/1\.1 101 /);
  return socket;
}

export async function assertNativeWebSocketRejected(
  port: number,
  native: NativeTarget,
  cookie: string,
  options: { origin?: string | undefined } = {},
) {
  const socket = createConnection({ host: "127.0.0.1", port });
  await once(socket, "connect");
  const key = randomBytes(16).toString("base64");
  const origin = Object.hasOwn(options, "origin") ? options.origin : native.origin;
  const headers = [
    "GET /session/socket HTTP/1.1",
    `Host: ${new URL(native.origin).host}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    `Cookie: ${cookie}`,
  ];
  if (origin !== undefined) {
    headers.push(`Origin: ${origin}`);
  }
  socket.write([...headers, "", ""].join("\r\n"));
  let received = "";
  socket.on("data", (chunk) => {
    received += chunk.toString("latin1");
  });
  const closed = once(socket, "close").then(() => true);
  const deadline = Date.now() + 2_000;
  while (!received.includes("\r\n\r\n") && !socket.destroyed && Date.now() < deadline) {
    if (await Promise.race([closed, delay(25).then(() => false)])) {
      break;
    }
  }
  socket.destroy();
  assert.doesNotMatch(received, /^HTTP\/1\.1 101 /);
}

// The socket must survive renewals while its admission holds, then close at the first
// renewal after the mutation: within one interval plus the renewal's own time bound.
export async function assertSocketClosesAfterMutation(
  socket: Socket,
  mutate: () => Promise<unknown>,
) {
  await delay(leaseIntervalMs * 2.5);
  assert.equal(socket.destroyed, false, "an admitted socket must survive lease renewals");
  const timeoutMs = leaseIntervalMs + leaseRenewalTimeoutMs;
  let closedAt: number | undefined;
  const closed = Promise.race([
    once(socket, "close").then(() => {
      closedAt = Date.now();
      return true;
    }),
    delay(10_000, false, { ref: false }),
  ]);
  await mutate();
  const mutatedAt = Date.now();
  assert.equal(await closed, true, "socket remained open after the mutation");
  assert.notEqual(closedAt, undefined);
  const closedAfterMs = Math.max(0, closedAt! - mutatedAt);
  assert.ok(
    closedAfterMs <= timeoutMs,
    `lease close took ${closedAfterMs}ms (bound ${timeoutMs}ms)`,
  );
  return closedAfterMs;
}
