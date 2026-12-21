import { oauthIssuerOperations } from "../../apps/controller/src/connections/oauth-issuer.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { sandboxNamespaceLifecycleBinding } from "../../apps/controller/src/composition/namespace-lifecycle.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

import { createPostgresControllerAuth } from "./password-hasher.ts";
import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { postgresAgentAuditState } from "../../apps/controller/src/composition/control-plane-audit.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import { AgentResponse } from "../../packages/contracts/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { OpenClawController, PostgresPlatformState } from "../../packages/occ/src/index.ts";
import { authenticatedHeaders, cookieHeaderFromSetCookie } from "./auth-session.ts";
import {
  ensureDevelopmentBootstrap,
  privateBootstrapDirectory,
} from "./bootstrap-installation.mjs";
import { createFixtureResponse } from "./console-fixture-response.ts";
import { createTestConfigurationDriver } from "./configuration-driver.ts";
import { createHarnessConfiguration } from "./harness-configuration.ts";
import { databaseUrl } from "./postgres-database.mjs";
import { createRuntimeLogComputeDriver } from "./runtime-logs.ts";
import { createTestSecretDriver } from "./secret-driver.ts";

const adminEmail = "postgres-admin@openclaw.local";
const adminPassword = "postgres-development-password";
const origin = "https://console.oce.localhost";

// Bootstraps the shared development Installation once per database; later suites reuse it.
export async function ensurePostgresAgentBootstrap(
  t,
  { label, authSecret, databaseUrl: selectedDatabaseUrl = databaseUrl },
) {
  const observer = new pg.Pool({ connectionString: selectedDatabaseUrl, max: 2 });
  t.after(() => observer.end());
  if ((await new PostgresPlatformState(observer).loadInstallation()) !== undefined) {
    return;
  }
  await ensureDevelopmentBootstrap(t, {
    databaseUrl: selectedDatabaseUrl,
    directory: await privateBootstrapDirectory(t, `openclaw-${label}-pg-`),
    email: adminEmail,
    password: adminPassword,
    authSecret,
    authBaseURL: origin,
    agentDomain: "agents.oce.localhost",
    installationName: `${label} PostgreSQL test`,
  });
}

/**
 * The real Fastify controller over PostgreSQL State and Native IAM, with the bootstrap
 * administrator signed in by password. Compute is the runtime-log test Driver; Configuration
 * and Secret are the test Drivers.
 *
 * @param t the test context; pools and the app close after it.
 * @param {object} options
 * @param options.label names the Drivers (`<label>-pg-iam`, …) and, when this run bootstraps
 *   the database, its Installation.
 * @param options.authSecret the session signing secret (at least 32 characters).
 * @param {string} [options.authBaseURL] Console test origin, including the assigned loopback port.
 * @param [options.bootstrapDatabaseUrl] an owned case database, also used by the default transport.
 * @param [options.createAuditSink] receives the PostgreSQL audit sink and returns the sink the
 *   app writes to (default: that sink).
 * @param [options.requestAudit] enables PostgreSQL audit for HTTP requests and the private Gateway listener.
 * @param {boolean} [options.requireDisclosureReceipt] require a committed Agent audit access record.
 * @param [options.openShellAuditHeaders] enables the OpenShell audit receiver with these exporter headers.
 * @param [options.appOptions] extra Fastify app options, such as `agentRuntimeLogs`. They are
 *   spread last, so they may also replace a default above.
 * @param [options.controllerOptions]
 * @param [options.repositoryAdmission] Bind a configured Installation repository policy.
 * @param [options.stateOptions]
 * @param [options.sandboxDriver]
 * @param [options.secretDriver]
 * @param [options.transportDatabaseUrl]
 * @param [options.poolOptions]
 * @returns `{ pool, databaseUrl, state, controller, computeDriver, app, principal, inject, deployAgent }`.
 *   `inject(method, url, body)` sends an administrator request. `deployAgent(name)` creates a
 *   ready Namespace, an Agent Configuration and an Agent using the fixture Compute
 *   Driver’s runtime authentication. It deploys the Agent and returns
 *   `{ namespace, agent, revision, createRequestId }`.
 */
export async function createPostgresAgentApp(
  t,
  {
    label,
    authSecret,
    authBaseURL = origin,
    createAuditSink = (persisted) => persisted,
    requestAudit = false,
    requireDisclosureReceipt,
    appOptions,
    openShellAuditHeaders,
    controllerOptions,
    repositoryAdmission,
    stateOptions,
    sandboxDriver,
    bootstrapDatabaseUrl = databaseUrl,
    transportDatabaseUrl = bootstrapDatabaseUrl,
    secretDriver = createTestSecretDriver({ id: `${label}-pg-secret` }),
    poolOptions = {},
  },
) {
  await ensurePostgresAgentBootstrap(t, {
    label,
    authSecret,
    databaseUrl: bootstrapDatabaseUrl,
  });
  const pool = new pg.Pool({ connectionString: transportDatabaseUrl, max: 6, ...poolOptions });
  t.after(() => pool.end());
  const state = new PostgresPlatformState(pool, stateOptions);
  const installation = await state.loadInstallation();
  assert.ok(installation);
  const auth = await createPostgresControllerAuth({
    mode: "development",
    installationId: installation.id,
    baseURL: authBaseURL,
    agentDomain: "agents.oce.localhost",
    secret: authSecret,
    pool,
  });
  const iamDriver = new NativeIAMDriver(state, { id: `${label}-pg-iam` });
  const computeDriver = createRuntimeLogComputeDriver({
    id: `${label}-pg-compute`,
    ...(sandboxDriver === undefined ? {} : { sandboxNamespaceName: kubernetesNamespaceName }),
  });
  const configurationDriver = createTestConfigurationDriver({ id: `${label}-pg-config` });
  const options = {
    oauthIssuer: oauthIssuerOperations,
    state,
    ...(appOptions?.agentAuditCursorSecret === undefined
      ? {}
      : { agentAuditState: postgresAgentAuditState(state, requireDisclosureReceipt) }),
    recordOperations: false,
    namespaceLifecycleBindings:
      sandboxDriver?.ensureNamespace === undefined
        ? []
        : [sandboxNamespaceLifecycleBinding(computeDriver, sandboxDriver)],
    ...controllerOptions,
  };
  const controller = repositoryAdmission
    ? OpenClawController.forInstallation(installation, options, repositoryAdmission)
    : new OpenClawController(installation, options);
  for (const driver of [iamDriver, computeDriver, configurationDriver, secretDriver]) {
    controller.registerDriver(driver);
    controller.selectDriver(driver.capability, driver.id);
  }
  if (sandboxDriver !== undefined) {
    controller.registerDriver(sandboxDriver);
    controller.selectDriver("sandbox", sandboxDriver.id);
  }
  // This fixture owns explicit trusted initialization; the generic HTTP adapter never seeds State.
  await controller.initializeSandboxNetworkPolicyCeiling();
  function createApp(selectedController = controller) {
    const auditSink = createAuditSink(state.auditSink);
    const created = createFastifyApp({
      controller: selectedController,
      iamDriver,
      computeDriver,
      configurationDriver,
      secretDriver,
      resolveHarness: resolveApprovedHarness,
      auditSink,
      ...(requestAudit
        ? { durableRequestAuditSink: state.auditSink, gatewayRuntimeAuditWriter: state }
        : {}),
      auth,
      provisionAuthAccount: createPostgresAuthAccountProvisioner({
        state,
        installationId: installation.id,
      }),
      ...(openShellAuditHeaders && {
        openShellRuntimeAudit: { headers: openShellAuditHeaders, writer: state },
      }),
      development: { enabled: false },
      ...appOptions,
    });
    t.after(() => created.close());
    return created;
  }
  const app = createApp();
  const fixtureResponse = createFixtureResponse(app.getSchemas());

  const signIn = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    payload: JSON.stringify({ email: adminEmail, password: adminPassword }),
  });
  assert.equal(signIn.statusCode, 200, signIn.body);
  const setCookie = signIn.headers["set-cookie"];
  const session = {
    origin: authBaseURL,
    cookie: cookieHeaderFromSetCookie(Array.isArray(setCookie) ? setCookie : [setCookie]),
  };
  const inject = (method, url, body, selectedApp = app) =>
    selectedApp.inject({
      method,
      url,
      headers: {
        host:
          appOptions?.publicOrigin && url.startsWith("/oauth/callback")
            ? new URL(appOptions.publicOrigin).host
            : "127.0.0.1",
        ...authenticatedHeaders(session),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });

  const account = await pool.query(`SELECT id FROM occ."user" WHERE email = $1`, [adminEmail]);
  const principal = (await state.loadNativeIAMState()).identities.find(
    (identity) => identity.kind === "principal" && identity.subject === account.rows[0].id,
  );
  assert.ok(principal);

  async function deployAgent(name, { development = !sandboxDriver?.provisionHarness } = {}) {
    const created = await inject("POST", "/namespaces", { name: `${name} ${randomUUID()}` });
    assert.equal(created.statusCode, 201, created.body);
    const namespace = created.json().data;
    await controller.handleNamespaceLifecycle(principal.id, namespace.id, "ready");
    const configuration = await inject("POST", `/namespaces/${namespace.id}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration(
        sandboxDriver === undefined ? "openclaw" : "codex",
        "gpt-4.1",
      ),
    });
    assert.equal(configuration.statusCode, 201, configuration.body);
    const createdAgent = await inject("POST", `/namespaces/${namespace.id}/agents`, {
      name: `${name} ${randomUUID()}`,
      ...(sandboxDriver === undefined ? {} : { executionMode: "dedicated" }),
      configurationId: configuration.json().data.id,
      harnessAuth: { method: "runtime" },
    });
    const {
      data: agent,
      meta: { requestId: createRequestId },
    } = fixtureResponse(
      { status: createdAgent.statusCode, body: /** @type {unknown} */ (createdAgent.json()) },
      201,
      AgentResponse,
      "create Agent",
    );
    const revision = await controller.deployAgent(
      principal.id,
      { namespaceId: namespace.id, agentId: agent.id, development },
      resolveApprovedHarness,
    );
    return { namespace, agent, revision, createRequestId };
  }

  return {
    pool,
    databaseUrl: transportDatabaseUrl,
    state,
    controller,
    computeDriver,
    app,
    createApp,
    principal,
    inject,
    deployAgent,
    adminAccount: { email: adminEmail, password: adminPassword },
  };
}
