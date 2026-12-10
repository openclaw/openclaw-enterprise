import { buildSandboxInstallation, modelAdmission } from "./sandbox-driver-installation-fixture.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import {
  createHarnessKey,
  createSlackValidationFixture,
  invalidInlinePlans,
  provisioningRequestBody,
  runChannelReferenceRefusals,
  verifyInlineConfigurationRefusals,
  verifyInlineProvisioningRecovery,
} from "./occ-api-inline-provisioning-cases.ts";
import * as firstDeploymentCases from "./occ-api-first-deployment-cases.ts";
import { runBackendAssociations, runBackendIdCharacterRule } from "./occ-api-backend-cases.ts";
import {
  registerAuthorizationDecisionCases,
  registerBootstrapAuthorizationEvidenceCase,
  prepareAuditMutations,
  verifyDependencyFailure,
  registerDeploymentAuthorizationEvidenceCase,
} from "./occ-api-authorization-evidence-cases.ts";
import {
  registerGatewayAdmissionCases,
  registerSshAdmissionCases,
} from "./occ-api-compute-admission-cases.ts";
import {
  registerCodexPluginApproversCase,
  registerCodexPluginPolicyCases,
  registerOpenClawPluginPolicyCases,
  registerPluginAuthorizationCase,
  registerPluginHarnessCase,
  registerPluginSnapshotCase,
} from "./occ-api-plugin-policy-cases.ts";
import {
  runBodylessRoutes,
  runAgentDeletionMutationBoundary,
  prepareNamespaceLifecycle,
  runNamespaceIsolation,
  runResourceRoutes,
} from "./occ-api-resource-route-cases.ts";
import {
  bindHarnessKey,
  bootstrapInstallation as bootstrap,
  createAgent,
  createConfiguration,
  createInjectedControllerFixture,
  createNamespace,
  createProvisioningCapableComputeDriver,
  enrollStaticSource,
  grantAgentSourceOperate,
  identifier,
  injectedRequest,
  readyNamespaceFixture as bootstrapReadyNamespace,
  slackValidationConfiguration,
} from "./occ-api-injected-fixture.ts";
import { fetchLoopback } from "../helpers/console-fixture-transport.ts";
import { importedPluginPackage, pluginArchive } from "../helpers/imported-plugin-package.ts";
import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { SlackChannelDriver } from "../../apps/controller/src/drivers/channel/slack.ts";
import { validateModelCredentialReferences } from "../../apps/controller/src/drivers/configuration/model-auth.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import { resolveApprovedHarness as resolveApprovedDevelopmentHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import {
  AgentDeletingError,
  AuthorizationDeniedError,
  BOOTSTRAP_DEFAULT_NAMESPACE_NAME,
  ResourceStateConflictError,
  ScopeViolationError,
} from "../../packages/occ/src/index.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import {
  AGENT_DELETING,
  DEDICATED_STORAGE_ROUTING_REQUIRED,
  SLACK_ROUTE_NOT_CONFIGURED,
} from "../helpers/refusal-text.mjs";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { availablePort } from "../helpers/available-port.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { listen } from "../helpers/listen.ts";
import { stopProcess } from "../helpers/stop-process.mjs";
import { servedAs } from "../helpers/agent-identity.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { admittedConfiguration } from "../helpers/admitted-configuration.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import {
  firstDeploymentFixture,
  slackFirstDeploymentFixture,
} from "./occ-api-first-deployment-fixture.ts";

const repository = fileURLToPath(new URL("../..", import.meta.url));
const entrypoint = fileURLToPath(new URL("../../apps/controller/src/server.mjs", import.meta.url));
const missingRevisionId = "rev_3dd29693-ce8b-4b4c-97c4-14b4c68c6e9c";
const missingAgentId = "agt_6f1c9b2d-8e34-4a1f-9c57-2d0b8e4a71c3";

function childEnvironment(port, overrides = {}) {
  const environment = {
    ...process.env,
    NODE_ENV: "development",
    OCC_HOST: "127.0.0.1",
    OCC_PORT: String(port),
    OCC_AUTH_BASE_URL: "https://console.oce.localhost",
    OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.localhost",
    OCC_AUTH_SECRET: "openclaw-development-auth-secret-minimum-32-bytes",
    ...overrides,
  };

  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) {
      delete environment[key];
    }
  }

  return environment;
}

function startChild(port, overrides = {}) {
  const child = spawn(process.execPath, [entrypoint], {
    cwd: repository,
    env: childEnvironment(port, overrides),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });

  return { child, output: () => output };
}

// The missing-database case clears any inherited URL. The others use a closed port so
// PERSISTENCE_UNAVAILABLE distinguishes reaching the database from an earlier refusal.
// STARTUP_FAILED is a catch-all, so it cannot identify the exact reason for refusal.
async function assertUnsafeStartupRejected(t) {
  const configuredDatabase = { OCC_DATABASE_URL: "postgresql://127.0.0.1:1/openclaw" };
  const installationPath = join(
    await temporaryDirectory(t, "openclaw-enterprise-startup-refusal-"),
    "installation.json",
  );
  await writeFile(installationPath, JSON.stringify(createInstallationDriverConfiguration()));
  const productionEnvironment = {
    ...configuredDatabase,
    NODE_ENV: "production",
    OCC_HOST: "192.0.2.10",
    OCC_CONFIG_PATH: installationPath,
  };
  for (const [description, overrides, code] of [
    [
      "missing development database",
      { OCC_DATABASE_URL: undefined },
      "DATABASE_CONFIGURATION_INVALID",
    ],
    [
      "production mode",
      { ...configuredDatabase, NODE_ENV: "production", OCC_HOST: "192.0.2.10" },
      "STARTUP_FAILED",
    ],
    [
      "complete production configuration reaches the database",
      productionEnvironment,
      "PERSISTENCE_UNAVAILABLE",
    ],
    [
      "short production auth secret",
      { ...productionEnvironment, OCC_AUTH_SECRET: "insecure" },
      "AUTH_SECRET_INVALID",
    ],
    ["nonloopback bind", { ...configuredDatabase, OCC_HOST: "192.0.2.10" }, "STARTUP_FAILED"],
    ["unsafe container bind", { ...configuredDatabase, OCC_HOST: "0.0.0.0" }, "STARTUP_FAILED"],
    [
      "low-entropy auth secret",
      { ...configuredDatabase, OCC_AUTH_SECRET: "insecure" },
      "AUTH_SECRET_INVALID",
    ],
    [
      "invalid auth base URL",
      { ...configuredDatabase, OCC_AUTH_BASE_URL: "not-a-url" },
      "AUTH_BASE_URL_INVALID",
    ],
    [
      "nonloopback auth base URL",
      { ...configuredDatabase, OCC_AUTH_BASE_URL: "http://192.0.2.10:3000" },
      "AUTH_BASE_URL_INVALID",
    ],
  ]) {
    const port = await availablePort();
    const processState = startChild(port, overrides);
    let deadline;

    try {
      const result = await Promise.race([
        once(processState.child, "exit"),
        new Promise((_, reject) => {
          deadline = setTimeout(
            () => reject(new Error(`${description} did not reject startup within 15 seconds`)),
            15_000,
          );
        }),
      ]);
      const [exitCode] = result;
      assert.notEqual(exitCode, 0, `${description} must fail closed:\n${processState.output()}`);
      assert.match(processState.output(), new RegExp(`"code":"${code}"`), description);
    } finally {
      clearTimeout(deadline);
      await stopProcess(processState.child, { graceMs: 1_000 });
    }
  }
}

async function request(url, method, path, options = {}) {
  const headers = {
    host: "console.oce.localhost",
    ...(options.identity === false ? {} : authenticatedHeaders(options.session)),
    ...options.headers,
  };
  let body;

  if (Object.hasOwn(options, "body")) {
    body = JSON.stringify(options.body);
    headers["content-type"] ??= "application/json";
  } else if (Object.hasOwn(options, "rawBody")) {
    body = options.rawBody;
  }

  const response = await fetchLoopback(`${url}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.match(response.headers.get("content-type") ?? "", /application\/json/i);
  const payload = await response.json();
  assert.match(payload.meta?.requestId ?? "", identifier("req"));
  assert.equal(response.headers.get("x-request-id"), payload.meta.requestId);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");

  if (response.ok) {
    assert.deepEqual(Object.keys(payload).sort(), ["data", "meta"]);
  } else {
    assert.deepEqual(Object.keys(payload).sort(), ["error", "meta"]);
    assert.equal(typeof payload.error.code, "string");
    assert.ok(payload.error.code.length > 0);
    assert.match(payload.error.code, /^[A-Z][A-Z_]*$/);
    assert.equal(typeof payload.error.message, "string");
    assert.ok(payload.error.message.length > 0);
  }

  return {
    status: response.status,
    headers: response.headers,
    body: payload,
    data: payload.data,
  };
}

async function defaultNamespace(controller) {
  const result = await controller.request("GET", "/namespaces");
  assert.equal(result.status, 200);
  const found = result.data.find(
    (namespace) => namespace.name === BOOTSTRAP_DEFAULT_NAMESPACE_NAME,
  );
  assert.ok(found, "fresh bootstrap must create the default Namespace");
  assert.equal(found.status, "provisioning");
  return found;
}

function assertOnlyDefaultNamespace(response) {
  assert.equal(response.status, 200);
  assert.deepEqual(
    response.data.map((namespace) => namespace.name),
    [BOOTSTRAP_DEFAULT_NAMESPACE_NAME],
  );
}

function createProvisioningCapableConfigurationDriver() {
  return createTestConfigurationDriver({ id: "configuration-provisioning-api", exact: true });
}

const diffsPluginId = "occ-plugin:diffs";
const linearPluginId = "codex-plugin:linear@openai-curated-remote";

function pluginPolicy(overrides = {}) {
  return { enabled: true, toolDefaults: { approval: "none" }, ...overrides };
}

function createInjectedFixture(options = {}) {
  return createInjectedControllerFixture(options, {
    wrapPlatformState(baseState) {
      return baseState;
    },
    invokeApplication(factory, appOptions) {
      return factory(appOptions);
    },
  });
}

async function configuredController(options = {}) {
  const fixture = await createInjectedFixture(options);
  return {
    fixture,
    /** @type {import("./occ-api-injected-fixture.ts").FixtureRequest} */
    request: (method, pathname, options) => injectedRequest(fixture.app, method, pathname, options),
  };
}

async function readyNamespaceFixture(namespaceName, controllerOptions, bootstrapName) {
  const controller = await configuredController(controllerOptions);
  return bootstrapReadyNamespace(controller, namespaceName, bootstrapName);
}

test("guarded first deployment returns 409 and audits an unready Namespace without credential or work effects", async () => {
  await firstDeploymentCases.runUnreadyNamespace();
});

test("direct first-deployment intent boundary rejects malformed values before I/O", async (t) => {
  await firstDeploymentCases.runMalformedIntentBoundary(
    t,
    resolveApprovedDevelopmentHarness,
    ScopeViolationError,
  );
});

test("direct first-deployment captures intent for exact current receipt authority", async (t) => {
  await firstDeploymentCases.runDirectReceiptAuthority(
    t,
    AuthorizationDeniedError,
    ResourceStateConflictError,
  );
});

test("direct first-deployment captures scalars once for fresh admission and recovery", async (t) => {
  await firstDeploymentCases.runScalarCapture(t, missingAgentId);
});

test("guarded first deployment propagates snapshot read failures without entering admission", async () => {
  await firstDeploymentCases.runSnapshotReadFailure();
});

test("guarded first deployment admits enabled Slack over real HTTP and recovers without I/O", async (t) => {
  await firstDeploymentCases.runSlackLoopback(t);
});

test("first-deployment CLI recovers a lost committed response with the original caller and intent", async (t) => {
  const directory = await temporaryDirectory(t, "oce-first-deployment-cli-");
  const cli = join(directory, "occ");
  const execute = promisify(execFile);
  await execute("go", ["build", "-trimpath", "-o", cli, "./cmd/occ"]);
  for (const reply of ["dropped", "malformed"]) {
    await t.test(`${reply} committed reply`, async (t) => {
      const deployment = await firstDeploymentFixture();
      const { controller, namespace } = deployment;
      const fixture = controller.fixture;
      // Provision an automation identity in the actual native IAM fixture. The HTTP auth
      // service issues its key; the CLI never impersonates the administrator's session.
      const automation = {
        kind: "service_principal",
        id: `sp_${randomUUID()}`,
        namespaceId: namespace.id,
      };
      fixture.state.identities.push(automation);
      fixture.state.bindings.push({
        id: "first-deployment-cli-automation",
        namespaceId: namespace.id,
        subjectKind: "identity",
        subjectId: automation.id,
        roleId: fixture.state.roles[0].id,
      });
      const app = fixture.createApp(undefined, createFastifyApp);
      let relay;
      try {
        const origin = await app.listen({ host: "127.0.0.1", port: 0 });
        const issued = await request(origin, "POST", "/api/auth/service-keys", {
          session: app.defaultSession,
          body: {
            servicePrincipalId: automation.id,
            namespaceId: namespace.id,
            name: "first-deployment-cli",
          },
        });
        assert.equal(issued.status, 201, JSON.stringify(issued.body));
        const keyFile = join(directory, "caller service-key.json");
        await writeFile(keyFile, JSON.stringify({ data: issued.data }), { mode: 0o600 });
        const forwarded = [];
        const relayErrors = [];
        relay = createServer();
        await firstDeploymentCases.runCliRecovery(t, {
          deployment,
          cli,
          directory,
          execute,
          reply,
          origin,
          keyFile,
          forwarded,
          relayErrors,
          relay,
          automationId: automation.id,
        });
      } finally {
        if (relay?.listening) {
          await new Promise((resolve, reject) =>
            relay.close((error) => (error ? reject(error) : resolve())),
          );
        }
        await app.close();
      }
    });
  }
});

test("guarded first deployment enforces exact Source operate before custody, provider, and admission", async (t) => {
  for (const stage of [
    "before",
    "before-backend",
    "after-backend",
    "before-admission",
    "cross-namespace",
  ]) {
    const beforeResponse = t.mock.fn();
    const {
      controller,
      namespace,
      agent,
      bot,
      path,
      intent,
      work,
      sourceOwner,
      sourceReads,
      providerCalls,
    } = await slackFirstDeploymentFixture(true, beforeResponse);
    const fixture = controller.fixture;
    const deny = () =>
      fixture.state.restrictions.push({
        id: `deny-source-${stage}`,
        namespaceId: namespace.id,
        resourceKind: "credential_source",
        resourceId: bot.id,
        action: "operate",
        effect: "deny",
      });
    if (stage === "before") {
      deny();
    }
    if (stage === "before-backend") {
      const read = fixture.platformState.read.bind(fixture.platformState);
      fixture.platformState.read = async (operation) => {
        const result = await read(operation);
        if (result?.id === bot.id) {
          deny();
        }
        return result;
      };
    }
    if (stage === "after-backend") {
      const resolve = sourceOwner.resolveCredential.bind(sourceOwner);
      sourceOwner.resolveCredential = async (...args) => {
        const result = await resolve(...args);
        deny();
        return result;
      };
    }
    if (stage === "before-admission") {
      // Revoke Source authority after the provider request and before locked admission.
      beforeResponse.mock.mockImplementationOnce(deny);
    }
    if (stage === "cross-namespace") {
      const read = fixture.platformState.read.bind(fixture.platformState);
      fixture.platformState.read = (operation) =>
        read((unit) =>
          operation({
            ...unit,
            configurations: {
              ...unit.configurations,
              findConfiguration: async (...args) => {
                const saved = await unit.configurations.findConfiguration(...args);
                return {
                  ...saved,
                  secretBindings: {
                    SLACK_BOT_TOKEN: {
                      source: { ...bot.ref, namespaceId: `ns_${randomUUID()}` },
                    },
                  },
                };
              },
            },
          }),
        );
    }
    const app = fixture.createApp(undefined, createFastifyApp);
    let result;
    try {
      const url = await app.listen({ host: "127.0.0.1", port: 0 });
      result = await request(url, "POST", `${path}/deploy-first`, {
        session: app.defaultSession,
        body: intent,
      });
    } finally {
      await app.close();
    }
    assert.equal(
      result.status,
      stage === "cross-namespace" ? 404 : 403,
      JSON.stringify(result.body),
    );
    assert.equal(work().length, 0);
    assert.deepEqual(
      await fixture.platformState.read((unit) =>
        unit.revisions.listRevisionMetadata(namespace.id, agent.id),
      ),
      [],
    );
    assert.equal(providerCalls(), stage === "before-admission" ? 1 : 0);
    const reads = sourceReads();
    assert.equal(reads, ["after-backend", "before-admission"].includes(stage) ? 1 : 0);
    t.diagnostic(
      JSON.stringify({ stage, sender: providerCalls(), sourceReads: reads, work: work().length }),
    );
  }
});

test("stock deploy baseline: a lost reply and re-POST admit independent revisions", async () => {
  const { controller, fixture, namespace } = await readyNamespaceFixture("deploy-retry-baseline", {
    recordOperations: true,
  });
  await firstDeploymentCases.runStockDeployRetry(controller, fixture, namespace);
});

test("ordinary deploy rejects request bodies and admits the current saved generation", async () => {
  const { controller, fixture, namespace } = await readyNamespaceFixture(
    "deploy-generation-baseline",
    { recordOperations: true },
  );
  await firstDeploymentCases.runOrdinaryDeployGeneration(controller, fixture, namespace);
});

test("OCC Fastify serves singleton, Namespace, Configuration, and Agent resource routes", () =>
  runResourceRoutes({
    configuredController,
    bootstrap,
    defaultNamespace,
    createNamespace,
    createAgent,
    missingRevisionId,
    missingAgentId,
  }));

test("Agent deletion closes every synchronous mutation boundary before teardown", async () => {
  await runAgentDeletionMutationBoundary({
    configuredController,
    AgentDeletingError,
    deletingMessage: AGENT_DELETING,
  });
});

test("Agent Backend API preserves nullable drafts and immutable revision associations", async () => {
  await runBackendAssociations(configuredController);
});

test("Installation Backend IDs and Agent backendId share the API schema's character rule", async () => {
  await runBackendIdCharacterRule(configuredController);
});

test("Names follow the Backend ID text rule, so C1 controls are refused", async () => {
  const controller = await configuredController();
  await bootstrap(controller);
  // 200 code points (400 UTF-16 units) with an interior NBSP is a valid Name.
  const namespace = await createNamespace(controller, `name\u00a0${"😀".repeat(195)}`);
  const configuration = await createConfiguration(controller, namespace.id);

  // C0, DEL and C1 controls (PostgreSQL's [[:cntrl:]] name checks refuse all three),
  // line and paragraph separators, edge whitespace, and 201 code points.
  for (const name of [
    "name\u0000x",
    "name\u007fx",
    "name\u0080x",
    "name\u0085x",
    "name\u009fx",
    "name\u2028x",
    "name\u2029x",
    " name",
    "name\u00a0",
    "😀".repeat(201),
  ]) {
    const refusedNamespace = await controller.request("POST", "/namespaces", { body: { name } });
    assertApiError(refusedNamespace, 400, "INVALID_REQUEST");
    const refusedAgent = await controller.request("POST", `/namespaces/${namespace.id}/agents`, {
      body: { name, configurationId: configuration.id },
    });
    assertApiError(refusedAgent, 400, "INVALID_REQUEST");
  }
});

test("Installation API exposes Agent provisioning capabilities without configured Backends", async () => {
  let ensureNamespaceCalls;
  let deleteNamespaceCalls;
  const computeDriver = createReadyComputeDriver("compute-provisioning-capable", {
    agentProvisioning: { executionModes: ["dedicated"] },
    async ensureNamespace(namespace) {
      ensureNamespaceCalls.push(namespace.id);
      return { namespaceId: namespace.id, namespaceReady: true };
    },
    async deleteNamespace(namespace) {
      deleteNamespaceCalls.push(namespace.id);
      return { namespaceId: namespace.id, namespaceDeleted: true };
    },
    validateHarnessAuth() {},
    validateAgentProvisioning() {},
    async stopRevision() {},
  });
  const controller = await configuredController({
    backends: [],
    backendSummaries: [],
    computeDriver,
  });
  const { computeCalls } = controller.fixture;
  ensureNamespaceCalls = computeCalls.ensureNamespace;
  deleteNamespaceCalls = computeCalls.deleteNamespace;
  const bootstrapped = await bootstrap(controller);
  assert.deepEqual(bootstrapped.capabilities, {
    agentProvisioning: { executionModes: ["dedicated"] },
  });

  const installation = await controller.request("GET", "/installation");
  assert.equal(installation.status, 200);
  // Without a provisioning Sandbox Driver, dedicated OpenClaw cannot be admitted (finding 1608);
  // without any Sandbox Driver, Embedded OpenClaw can (#2670). Bootstrap reports neither.
  assert.deepEqual(installation.data.capabilities, {
    ...bootstrapped.capabilities,
    openclaw: { executionModes: ["embedded"] },
  });

  const backends = await controller.request("GET", "/backends");
  assert.equal(backends.status, 200);
  assert.deepEqual(backends.data, []);
});

registerPluginSnapshotCase(configuredController);

registerCodexPluginPolicyCases(configuredController);

registerPluginHarnessCase(configuredController);

test("a saved Google package refuses an incompatible Agent mode, Harness or Compute", async (t) => {
  const model = await modelAdmission(t);
  const kubernetes = createTestKubernetesComputeDriver("compute-google-placement", {
    ...model.selection,
    gatewayRuntime: true,
  });
  kubernetes.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  const controller = await configuredController({
    computeDriver: kubernetes,
    modelOptions: model.options,
  });
  await bootstrap(controller);
  const namespace = await createNamespace(controller, "google-package-placement");
  const configuration = await createConfiguration(
    controller,
    namespace.id,
    createHarnessConfiguration("openclaw", "gpt-5.1"),
  );
  const driver = new OCCPluginDriver();
  controller.fixture.controller.installPluginDrivers([driver, new CodexPluginDriver()]);
  const packageId = "occ-plugin:google@1.1.0";
  const plugins = { [packageId]: { enabled: true } };
  const agentsPath = `/namespaces/${namespace.id}/agents`;
  const created = await controller.request("POST", agentsPath, {
    body: {
      name: "Workspace Agent",
      executionMode: "dedicated",
      configurationId: configuration.id,
      plugins,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const path = `${agentsPath}/${created.data.id}`;
  const capabilities = await controller.request("GET", `${path}/plugins/capabilities`);
  assert.equal(capabilities.status, 200);
  assert.equal(capabilities.data.policyScopeByPlugin[packageId], "enablement_only");
  for (const unsupportedPolicy of [
    { toolDefaults: { approval: "all_actions" } },
    { tools: { "gmail.users.messages.list": { enabled: false } } },
    { approvers: [] },
  ]) {
    const policy = await controller.request("PATCH", path, {
      body: {
        configurationId: configuration.id,
        plugins: { [packageId]: { enabled: true, ...unsupportedPolicy } },
      },
    });
    assertApiError(policy, 400, "INVALID_REQUEST");
    assert.match(policy.body.error.message, /Google Workspace.*supports .*enablement/);
  }
  const mode = await controller.request("PATCH", path, {
    body: { configurationId: configuration.id, executionMode: "embedded" },
  });
  assert.equal(mode.status, 400, JSON.stringify(mode.body));
  assert.match(mode.body.error.message, /Google Workspace requires a dedicated OpenClaw Agent/);
  const saved = (await controller.request("GET", path)).data;
  assert.equal(saved.executionMode, "dedicated");
  assert.deepEqual(saved.plugins, plugins);

  await controller.fixture.platformState.transact((unit) =>
    unit.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  model.install(controller.fixture.controller);
  await bindHarnessKey(controller.fixture, namespace.id, saved);
  const changeHarness = async (harnessId) => {
    const changed = await controller.request(
      "PATCH",
      `/namespaces/${namespace.id}/configurations/${configuration.id}`,
      {
        body: { values: createHarnessConfiguration(harnessId, "gpt-5.1") },
      },
    );
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  };
  await changeHarness("codex");
  const deploy = await controller.request("POST", `${path}/deploy`, {
    body: { development: true },
  });
  assert.equal(deploy.status, 400, JSON.stringify(deploy.body));
  assert.match(deploy.body.error.message, /Clear the Agent's existing plugin selections/);
  // Clearing the old selection uses its saved Driver, even after the Configuration names a new Harness.
  const cleared = await controller.request("PATCH", path, {
    body: { configurationId: configuration.id, plugins: {} },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  // A second Agent in the same Installation can select and admit a plugin through Codex.
  const codexAgent = await controller.request("POST", agentsPath, {
    body: {
      name: "Codex Agent",
      configurationId: configuration.id,
      executionMode: "dedicated",
      plugins: { [linearPluginId]: { enabled: true } },
    },
  });
  assert.equal(codexAgent.status, 201, JSON.stringify(codexAgent.body));
  await bindHarnessKey(controller.fixture, namespace.id, codexAgent.data);
  const codexRevision = await controller.request(
    "POST",
    `${agentsPath}/${codexAgent.data.id}/deploy`,
    { body: { development: true } },
  );
  assert.equal(codexRevision.status, 202, JSON.stringify(codexRevision.body));
  assert.equal(codexRevision.data.plugins.driver.id, "codex-plugin");

  // The Sandbox can provision native workers. The replacement Compute cannot deliver the package.
  await changeHarness("openclaw");
  const restored = await controller.request("PATCH", path, {
    body: { configurationId: configuration.id, plugins },
  });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  const unsupportedCompute = createReadyComputeDriver("compute-without-packages", {
    resolveHarnessConfiguration: model.resolveHarnessConfiguration,
    validateHarnessAuth() {},
    async stopRevision() {},
  });
  controller.fixture.controller.registerDriver(unsupportedCompute);
  controller.fixture.controller.selectDriver("compute", unsupportedCompute.id);
  const unsupported = await controller.request("POST", `${path}/deploy`, {
    body: { development: true },
  });
  assert.equal(unsupported.status, 400, JSON.stringify(unsupported.body));
  assert.equal(unsupported.body.error.message, "Google Workspace requires Kubernetes Compute.");
  assert.deepEqual((await controller.request("GET", `${path}/revisions`)).data, []);

  controller.fixture.controller.selectDriver("compute", kubernetes.id);
  const admitted = await controller.request("POST", `${path}/deploy`, {
    body: { development: true },
  });
  assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
  assert.deepEqual(admitted.data.plugins, {
    driver: { id: driver.id, implementation: driver.implementation },
    plugins,
  });

  // A credential-free selection must remain removable when its old Driver is unavailable.
  controller.fixture.controller.installPluginDrivers([]);
  const removedWithoutDriver = await controller.request("PATCH", path, {
    body: { configurationId: configuration.id, plugins: {} },
  });
  assert.equal(removedWithoutDriver.status, 200, JSON.stringify(removedWithoutDriver.body));
  assert.deepEqual(removedWithoutDriver.data.plugins, {});
});

test("plugin preview and publication share an upload budget per authenticated principal", async () => {
  const controller = await configuredController();
  await bootstrap(controller);
  const ns = await createNamespace(controller, "plugin-upload-budget");
  const path = `/namespaces/${ns.id}/plugin-releases`;
  // A tiny, incomplete request reaches schema validation without inspecting an archive.
  const upload = { body: {} };
  const previews = await Promise.all(
    Array.from({ length: 21 }, () => controller.request("POST", path + "/preview", upload)),
  );
  assert.ok(previews.some((response) => response.status === 400));
  assert.ok(previews.some((response) => response.status === 429));
  // An exhausted caller receives the shared limit before Fastify parses the publication body.
  const publish = await controller.request("POST", path, { rawBody: "{" });
  assertApiError(publish, 429, "RATE_LIMITED");
  assert.ok(Number(publish.headers.get("retry-after")) >= 1);

  // The second caller has its own budget, and reaches its own Namespace permission check.
  const reader = await controller.fixture.createAuthPrincipal("plugin-upload-budget-reader");
  controller.fixture.state.identities.push(reader.principal);
  const other = await controller.request("POST", path + "/preview", {
    ...upload,
    session: reader.session,
  });
  assertApiError(other, 403, "FORBIDDEN");
  // Denied callers also have a bounded budget before the Namespace grant check.
  const denied = await Promise.all(
    Array.from({ length: 20 }, () =>
      controller.request("POST", path + "/preview", { ...upload, session: reader.session }),
    ),
  );
  assert.ok(denied.some((response) => response.status === 403));
  assert.ok(denied.some((response) => response.status === 429));
});

test("a publisher reviews one remote MCP URL and publishes only the reviewed endpoint", async (t) => {
  const installation = buildSandboxInstallation();
  const model = await modelAdmission(t, installation);
  const computeDriver = createTestKubernetesComputeDriver("compute-direct-mcp", {
    ...model.selection,
    gatewayRuntime: true,
  });
  computeDriver.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  const controller = await configuredController({
    computeDriver,
    modelOptions: {
      ...model.options,
      sandboxNetworkPolicyCeiling: [
        ...model.options.sandboxNetworkPolicyCeiling,
        {
          id: "direct-mcp-notes",
          binary: "/usr/local/bin/node",
          host: "notes.example.org",
          ports: [{ from: 443, to: 443 }],
        },
      ],
    },
  });
  const { fixture } = controller;
  await bootstrap(controller);
  const namespace = await createNamespace(controller, "direct-mcp");
  await fixture.platformState.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  fixture.controller.installPluginDrivers([new OCCPluginDriver()]);
  model.install(fixture.controller);
  const path = `/namespaces/${namespace.id}/plugin-releases`;
  const input = { mcpUrl: "https://notes.example.org/team/mcp", displayName: "Notes" };
  const preview = (body) => controller.request("POST", path + "/preview", { body });
  // No credential-bearing URL can become a release or appear in a validation error.
  const secret = randomUUID();
  const unsafe = await preview({ mcpUrl: input.mcpUrl + "?token=" + secret });
  assertApiError(unsafe, 422, "INVALID_REQUEST");
  assert.equal(JSON.stringify(unsafe.body).includes(secret), false);
  const review = await preview(input);
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(review.data.format, "mcp-url");
  assert.equal(review.data.name, input.displayName);
  assert.deepEqual(review.data.skills, []);
  assert.deepEqual(
    review.data.mcpServers.map(({ url }) => url),
    [input.mcpUrl],
  );
  const { digest, archiveSha256 } = review.data;
  const serverName = review.data.mcpServers[0].name;
  const publish = (body) =>
    controller.request("POST", path, { body: { ...body, digest, archiveSha256 } });
  assertApiError(await publish({ ...input, archiveBase64: "YQ==" }), 400, "INVALID_REQUEST");
  const tampered = await publish({ ...input, mcpUrl: "https://notes.example.org/admin/mcp" });
  assertApiError(tampered, 409, "RESOURCE_CONFLICT");
  const list = () => fixture.platformState.read((state) => state.pluginReleases.list(namespace.id));
  assert.deepEqual(await list(), []);
  const published = await publish(input);
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.deepEqual(published.data, review.data);
  // Publication exposes a connection slot, without assigning an account or granting tools.
  const catalog = await controller.request("POST", `/namespaces/${namespace.id}/agents/plugins`, {
    body: { harnessId: "openclaw", q: digest },
  });
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  const pluginId = `occ-import:${digest}`;
  assert.deepEqual(
    catalog.data.plugins.map(({ id }) => id),
    [pluginId],
  );
  const slot = catalog.data.credentialSlots.find((entry) => entry.pluginId === pluginId);
  assert.equal(slot.id, serverName);
  assert.deepEqual(slot.sources, []);
  assert.equal(slot.publicAccess, true);

  // Both Harnesses can select this URL before a Template or Source exists.
  const codex = await controller.request("POST", `/namespaces/${namespace.id}/agents/plugins`, {
    body: { harnessId: "codex", catalog: "namespace" },
  });
  assert.equal(codex.status, 200, JSON.stringify(codex.body));
  const publicSlot = codex.data.credentialSlots.find((entry) => entry.pluginId === pluginId);
  assert.equal(publicSlot.id, serverName);
  assert.equal(publicSlot.publicAccess, true);
  for (const harness of ["openclaw", "codex"]) {
    const check = await controller.request("POST", `/namespaces/${namespace.id}/agents/validate`, {
      body: {
        executionMode: "dedicated",
        configuration: { kind: "agent", values: createHarnessConfiguration(harness, "gpt-5.1") },
        plugins: {
          [pluginId]: {
            enabled: true,
            driverPolicy: {
              releaseSha256: digest,
              servers: { [serverName]: { public: true, toolNames: ["read_notes"] } },
            },
          },
        },
      },
    });
    assert.equal(check.status, 204, JSON.stringify(check.body));
  }

  // Bind an eligible Credential Source on a dedicated OpenClaw Agent and admit deployment.
  const configuration = await createConfiguration(
    controller,
    namespace.id,
    createHarnessConfiguration("openclaw", "gpt-5.1"),
  );
  const agent = await controller.request("POST", `/namespaces/${namespace.id}/agents`, {
    body: {
      name: "Direct MCP Agent",
      executionMode: "dedicated",
      configurationId: configuration.id,
    },
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  await bindHarnessKey(fixture, namespace.id, agent.data);
  const template = await controller.request("POST", "/connection-templates", {
    body: {
      namespaceId: namespace.id,
      displayName: "Notes MCP",
      mode: "static",
      destinations: [{ method: "POST", host: "notes.example.org", port: 443, path: "/team/mcp" }],
    },
  });
  assert.equal(template.status, 201, JSON.stringify(template.body));
  const mcpSecret = `notes-mcp-${randomUUID()}`;
  const createdSource = await controller.request(
    "POST",
    `/namespaces/${namespace.id}/credential-sources`,
    {
      body: {
        name: "Notes account",
        type: "static",
        connectionTemplateId: template.data.id,
        secret: mcpSecret,
      },
    },
  );
  assert.equal(createdSource.status, 201, JSON.stringify(createdSource.body));
  const sourceId = createdSource.data.id;
  const catalogWithSource = await controller.request(
    "POST",
    `/namespaces/${namespace.id}/agents/plugins`,
    { body: { harnessId: "openclaw", q: digest } },
  );
  assert.equal(catalogWithSource.status, 200, JSON.stringify(catalogWithSource.body));
  const eligibleSlot = catalogWithSource.data.credentialSlots.find(
    (entry) => entry.pluginId === pluginId,
  );
  assert.deepEqual(
    eligibleSlot.sources.map(({ id }) => id),
    [sourceId],
  );
  grantAgentSourceOperate(fixture, namespace.id, agent.data, sourceId);
  const bound = await controller.request(
    "PATCH",
    `/namespaces/${namespace.id}/agents/${agent.data.id}`,
    {
      body: {
        configurationId: configuration.id,
        plugins: {
          [pluginId]: {
            enabled: true,
            driverPolicy: {
              releaseSha256: digest,
              servers: { [serverName]: { sourceId, toolNames: ["list_notes"] } },
            },
          },
        },
      },
    },
  );
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  assert.equal(JSON.stringify(bound.body).includes(mcpSecret), false);
  const deployed = await controller.request(
    "POST",
    `/namespaces/${namespace.id}/agents/${agent.data.id}/deploy`,
    { body: { development: true } },
  );
  assert.equal(deployed.status, 202, JSON.stringify(deployed.body));
  const [revision] = await fixture.platformState.read((view) =>
    view.revisions.listRevisions(namespace.id, agent.data.id),
  );
  assert.equal(revision.id, deployed.data.id);
  assert.equal(revision.plugins.importedReleases[pluginId].digest, digest);
  assert.equal(JSON.stringify(revision).includes(mcpSecret), false);
  const managedBinding = revision.credentialDeployment.bindings.find(
    (binding) => binding.sourceRef.id === sourceId,
  );
  assert.ok(managedBinding);
  assert.equal(managedBinding.consumer.kind, "plugin");
  const admittedCalls = revision.credentialDeployment.injectionPolicies
    .find((policy) => policy.bindingRef === managedBinding.bindingRef)
    ?.allowedRequests.filter(
      (rule) => rule.requestPolicy?.type === "mcp" && rule.requestPolicy.method === "tools/call",
    );
  assert.equal(admittedCalls?.length, 1);
  assert.equal(admittedCalls[0].host, "notes.example.org");
  assert.deepEqual(admittedCalls[0].requestPolicy, {
    type: "mcp",
    path: "/team/mcp",
    method: "tools/call",
    toolName: "list_notes",
  });
});

async function gitSnapshotArchive(files, wrapper, sha) {
  const tar = Buffer.from(
    await pluginArchive([
      ["pax_global_header", "52 comment=" + sha + "\n"],
      [wrapper + "/", "", { type: "directory" }],
      ...files.map(([name, bytes, options]) => [wrapper + "/" + name, bytes, options ?? {}]),
    ]),
    "base64",
  );
  tar.write("g", 156);
  tar.fill(0x20, 148, 156);
  const sum = tar.subarray(0, 512).reduce((a, b) => a + b, 0);
  tar.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return gzipSync(tar);
}

test("GitHub marketplace publication pins the selected entry to the reviewed commit", async (t) => {
  const repositoryUrl =
    "https://github.com/example/team-plugins/blob/release/candidate/.agents/plugins/marketplace.json";
  const ref = "release/candidate";
  const commit = "a".repeat(40);
  const codexIndex = {
    plugins: [
      { name: "reports", source: { source: "local", path: "./plugins/reports" } },
      { name: "external", source: { source: "url", url: "https://external.example.org/" } },
    ],
  };
  const claudeIndex = {
    plugins: [{ name: "reports", source: "./plugins/other" }],
  };
  const snapshot = await gitSnapshotArchive(
    [
      [".agents/plugins/marketplace.json", JSON.stringify(codexIndex)],
      [".claude-plugin/marketplace.json", JSON.stringify(claudeIndex)],
      [
        "plugins/reports/.codex-plugin/plugin.json",
        JSON.stringify({ name: "reports", description: "Review reports." }),
      ],
      [
        "plugins/reports/skills/report/SKILL.md",
        "---\ndescription: Review reports.\n---\nRead references/guide.txt.\n",
      ],
      ["plugins/reports/skills/report/references/guide.txt", "Reviewed content."],
    ],
    "team-plugins-" + commit,
    commit,
  );
  const certDir = await temporaryDirectory(t, "oce-occ-api-github-");
  const { key, cert } = await selfSigned(certDir, {
    commonName: "codeload.github.com",
    subjectAltName: "DNS:codeload.github.com",
  });
  const reads = [];
  let reply = (_req, res) => res.end(snapshot);
  const githubServer = https.createServer({ key, cert }, (request, response) => {
    reads.push(`${request.headers.host}${request.url}`);
    reply(request, response);
  });
  const githubPort = await listen(t, githubServer);
  const connect = https.Agent.prototype.createConnection;
  t.mock.method(https.Agent.prototype, "createConnection", function (options, callback) {
    assert.equal(options.host, "codeload.github.com");
    assert.equal(options.port, 443);
    assert.notEqual(options.rejectUnauthorized, false);
    return connect.call(
      this,
      { ...options, host: "127.0.0.1", port: githubPort, servername: options.host, ca: cert },
      callback,
    );
  });

  const installation = buildSandboxInstallation();
  const policy = installation.drivers.sandbox.configuration.policy;
  const artifactRule = "codex-artifact-downloads";
  policy.codexArtifactRuleNames = [artifactRule];
  policy.networkPolicies.push({
    name: artifactRule,
    binaries: OPEN_SHELL_CODEX_BINARIES.map((binaryPath) => ({ path: binaryPath })),
    endpoints: [
      {
        host: "artifacts.example.org",
        ports: [443],
        protocol: "rest",
        enforcement: "enforce",
        access: "read_only",
      },
    ],
  });
  const model = await modelAdmission(t, installation);
  const computeDriver = createTestKubernetesComputeDriver("compute-github-import", {
    ...model.selection,
    gatewayRuntime: true,
  });
  computeDriver.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  const controller = await configuredController({
    computeDriver,
    modelOptions: model.options,
  });
  const { fixture } = controller;
  await bootstrap(controller);
  const namespace = await createNamespace(controller, "github-import");
  await fixture.platformState.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  fixture.controller.installPluginDrivers([]);
  model.install(fixture.controller);

  const path = `/namespaces/${namespace.id}/plugin-releases`;
  const source = { repositoryUrl, ref };
  const post = (suffix, body, session) =>
    controller.request("POST", path + suffix, { body, session });
  const reader = await fixture.createAuthPrincipal("marketplace-reader");
  fixture.state.identities.push(reader.principal);
  // Unauthorized callers, unknown Namespaces and unsupported Drivers must fail before any network read.
  const missingNamespaceId = `ns_${randomUUID()}`;
  for (const route of ["/marketplace", "/preview"]) {
    assertApiError(await post(route, source, reader.session), 403, "FORBIDDEN");
    assertApiError(
      await controller.request(
        "POST",
        `/namespaces/${missingNamespaceId}/plugin-releases${route}`,
        {
          body: source,
        },
      ),
      404,
      "NOT_FOUND",
    );
    assertApiError(await post(route, source), 501, "NOT_IMPLEMENTED");
  }
  fixture.controller.installPluginDrivers([new OCCPluginDriver()]);
  for (const body of [
    { ...source, mcpUrl: "https://remote.example.org/mcp" },
    { ...source, archiveBase64: "YQ==" },
    { ...source, commit },
  ]) {
    assertApiError(await post("/preview", body), 400, "INVALID_REQUEST");
  }
  assert.deepEqual(reads, []);

  // The GitHub file link resolves only the linked Codex index despite the coexisting Claude index.
  const listed = await post("/marketplace", source);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.data.commit, commit);
  assert.deepEqual(listed.data.entries[0], {
    name: "reports",
    available: true,
    description: "Review reports.",
  });
  assert.equal(listed.data.entries[1].name, "external");
  assert.equal(listed.data.entries[1].available, false);
  assert.ok(listed.data.entries[1].unavailableReason);
  assert.deepEqual(reads, ["codeload.github.com/example/team-plugins/tar.gz/release%2Fcandidate"]);
  const selected = { repositoryUrl, commit: listed.data.commit, marketplaceEntry: "reports" };
  const review = await post("/preview", selected);
  assert.equal(review.status, 200, JSON.stringify(review.body));
  assert.equal(review.data.commit, commit);
  assert.deepEqual(review.data.skills, ["report"]);
  const { archiveSha256 } = review.data;
  const approved = { digest: review.data.digest, archiveSha256 };
  assertApiError(await post("", { ...selected, ...approved }, reader.session), 403, "FORBIDDEN");
  // A moving ref cannot substitute for the reviewed commit. A valid archive also
  // cannot be published with another entry's digest.
  assertApiError(
    await post("", { ...source, marketplaceEntry: "reports", ...approved }),
    400,
    "INVALID_REQUEST",
  );
  assert.equal(reads.length, 2);
  assertApiError(
    await post("", { ...selected, ...approved, digest: "0".repeat(64) }),
    409,
    "RESOURCE_CONFLICT",
  );
  assert.deepEqual(
    await fixture.platformState.read((state) => state.pluginReleases.list(namespace.id)),
    [],
  );
  const published = await post("", { ...selected, ...approved });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.deepEqual(published.data, review.data);
  assert.equal(reads.at(-1), `codeload.github.com/example/team-plugins/tar.gz/${commit}`);
  const saved = await fixture.platformState.read((state) =>
    state.pluginReleases.find(namespace.id, approved.digest),
  );
  assert.equal(saved.marketplaceEntry, "reports");
  assert.equal(saved.archiveSha256, archiveSha256);

  // Agent selection and deployment must use only the retained release without contacting GitHub.
  const readsAtPublish = reads.length;
  reply = () => {
    throw new Error("Agent save and deploy must not contact GitHub.");
  };
  const pluginId = `occ-import:${approved.digest}`;
  for (const harness of ["openclaw", "codex"]) {
    const configuration = await createConfiguration(
      controller,
      namespace.id,
      createHarnessConfiguration(harness, "gpt-5.1"),
    );
    const agent = await controller.request("POST", `/namespaces/${namespace.id}/agents`, {
      body: {
        name: `GitHub ${harness} Agent`,
        executionMode: "dedicated",
        configurationId: configuration.id,
        plugins: { [pluginId]: { enabled: true } },
      },
    });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    await bindHarnessKey(fixture, namespace.id, agent.data);
    const deployed = await controller.request(
      "POST",
      `/namespaces/${namespace.id}/agents/${agent.data.id}/deploy`,
      { body: { development: true } },
    );
    assert.equal(deployed.status, 202, JSON.stringify(deployed.body));
    const [revision] = await fixture.platformState.read((view) =>
      view.revisions.listRevisions(namespace.id, agent.data.id),
    );
    assert.equal(revision.id, deployed.data.id);
    assert.equal(revision.plugins.importedReleases[pluginId].digest, approved.digest);
  }
  assert.equal(reads.length, readsAtPublish);
  const guide = saved.skills[0].files.find((file) => file.path === "references/guide.txt");
  assert.equal(Buffer.from(guide.contentBase64, "base64").toString(), "Reviewed content.");
});

test("a publisher selects a local Codex marketplace package and retains its reviewed skills", async (t) => {
  const installation = buildSandboxInstallation();
  const policy = installation.drivers.sandbox.configuration.policy;
  const artifactRule = "codex-artifact-downloads";
  policy.codexArtifactRuleNames = [artifactRule];
  policy.networkPolicies.push({
    name: artifactRule,
    binaries: OPEN_SHELL_CODEX_BINARIES.map((path) => ({ path })),
    endpoints: [
      {
        host: "artifacts.example.org",
        ports: [443],
        protocol: "rest",
        enforcement: "enforce",
        access: "read_only",
      },
    ],
  });
  const model = await modelAdmission(t, installation);
  const computeDriver = createTestKubernetesComputeDriver("compute-codex-skills", {
    ...model.selection,
    gatewayRuntime: true,
  });
  computeDriver.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  const controller = await configuredController({
    computeDriver,
    modelOptions: model.options,
  });
  const { fixture } = controller;
  await bootstrap(controller);
  const namespace = await createNamespace(controller, "plugin-codex");
  await fixture.platformState.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  // The Namespace release belongs to OCC even when the consuming Harness is Codex.
  fixture.controller.installPluginDrivers([new OCCPluginDriver()]);
  model.install(fixture.controller);
  const path = `/namespaces/${namespace.id}/plugin-releases`;
  const source = { source: "local", path: "./plugins/notes" };
  const index = JSON.stringify({
    plugins: [
      { name: "notes", source },
      { name: "remote-only", source: "./plugins/remote-only" },
      { name: "portable", source: "./plugins/portable" },
      { name: "external", source: { source: "url", url: "https://example.org/plugin" } },
      { name: "escape", source: { source: "local", path: "../plugins/notes" } },
    ],
  });
  const prefix = "repo/plugins/notes/";
  const guide = "é".repeat(128 * 1024);
  const archiveBase64 = await pluginArchive([
    ["repo/.agents/plugins/marketplace.json", index],
    [
      "repo/plugins/portable/plugin.json",
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "portable",
      }),
    ],
    [
      "repo/plugins/portable/skills/check/SKILL.md",
      "---\nname: check\ndescription: Check a draft.\n---\n",
    ],
    [
      "repo/plugins/portable/skills/check/references/logo.png",
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    ],
    [
      "repo/plugins/remote-only/.codex-plugin/plugin.json",
      JSON.stringify({
        name: "remote-only",
        mcpServers: { mcpServers: { remote: { url: "https://api.openai.com/mcp" } } },
      }),
    ],
    [prefix + ".codex-plugin/plugin.json", JSON.stringify({ name: "notes", apps: "./.app.json" })],
    [
      prefix + "skills/draft/SKILL.md",
      "---\nname: draft\ndescription: Draft notes using the style guide.\n---\nRead references/style/guide.txt.\n",
    ],
    [prefix + "skills/draft/references/style/guide.txt", guide],
    [
      prefix + "skills/revise/SKILL.md",
      "---\ndescription: Revise the draft.\n---\nRevise the draft.\n",
    ],
    [
      prefix + ".mcp.json",
      JSON.stringify({
        mcpServers: {
          notes: { type: "http", url: "https://notes.example.org/mcp" },
          local: { command: "unavailable" },
        },
      }),
    ],
  ]);
  const preview = (marketplaceEntry) =>
    controller.request("POST", path + "/preview", { body: { archiveBase64, marketplaceEntry } });
  // The index must identify one package in the upload. Import never retrieves another source.
  assertApiError(await preview(), 422, "INVALID_REQUEST");
  assertApiError(await preview("external"), 422, "INVALID_REQUEST");
  assertApiError(await preview("escape"), 422, "INVALID_REQUEST");
  const portable = await preview("portable");
  assert.equal(portable.status, 200, JSON.stringify(portable.body));
  assert.equal(portable.data.format, "agent-plugins");
  assert.deepEqual(portable.data.skills, ["check"]);
  const remote = await preview("remote-only");
  assert.equal(remote.status, 200, JSON.stringify(remote.body));
  assert.deepEqual(remote.data.skills, []);
  assert.deepEqual(remote.data.mcpServers, [{ name: "remote", url: "https://api.openai.com/mcp" }]);
  const reviewed = await preview("notes");
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  assert.equal(reviewed.data.format, "codex");
  assert.deepEqual(reviewed.data.skills, ["draft", "revise"]);
  assert.deepEqual(reviewed.data.mcpServers, [
    { name: "notes", url: "https://notes.example.org/mcp" },
  ]);
  assert.deepEqual(reviewed.data.unsupported.map(({ component }) => component).sort(), [
    "apps",
    "mcp:local",
  ]);
  const { digest, archiveSha256 } = reviewed.data;
  const published = await controller.request("POST", path, {
    body: { archiveBase64, marketplaceEntry: "notes", digest, archiveSha256 },
  });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  // Both Harness catalogs use the same immutable release identity.
  const pluginId = `occ-import:${digest}`;
  const catalog = await controller.request("POST", `/namespaces/${namespace.id}/agents/plugins`, {
    body: { harnessId: "openclaw", q: digest.slice(0, 12) },
  });
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  assert.ok(catalog.data.plugins.some(({ id }) => id === pluginId));
  const details = await controller.request(
    "POST",
    `/namespaces/${namespace.id}/agents/plugins/details`,
    { body: { harnessId: "openclaw", pluginId } },
  );
  assert.equal(details.status, 200, JSON.stringify(details.body));
  assert.equal(details.data.id, pluginId);
  const preflight = await controller.request(
    "POST",
    `/namespaces/${namespace.id}/agents/validate`,
    {
      body: {
        configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5.1") },
        executionMode: "dedicated",
        plugins: { [pluginId]: { enabled: true } },
      },
    },
  );
  assert.equal(preflight.status, 204, JSON.stringify(preflight.body));
  const configuration = await createConfiguration(
    controller,
    namespace.id,
    createHarnessConfiguration("openclaw", "gpt-5.1"),
  );
  const agent = await controller.request("POST", `/namespaces/${namespace.id}/agents`, {
    body: {
      name: "Codex Skill Agent",
      executionMode: "dedicated",
      configurationId: configuration.id,
      plugins: { [pluginId]: { enabled: true } },
    },
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  await bindHarnessKey(fixture, namespace.id, agent.data);
  const deployed = await controller.request(
    "POST",
    `/namespaces/${namespace.id}/agents/${agent.data.id}/deploy`,
    { body: { development: true } },
  );
  assert.equal(deployed.status, 202, JSON.stringify(deployed.body));
  const [revision] = await fixture.platformState.read((view) =>
    view.revisions.listRevisions(namespace.id, agent.data.id),
  );
  assert.equal(revision.id, deployed.data.id);
  assert.equal(revision.plugins.importedReleases[pluginId].digest, digest);
  const release = await fixture.platformState.read((view) =>
    view.pluginReleases.find(namespace.id, digest),
  );
  // Retain the exact bytes and nested path at the supporting file size limit.
  const reference = release.skills[0].files.find(
    ({ path }) => path === "references/style/guide.txt",
  );
  assert.equal(Buffer.from(reference.contentBase64, "base64").toString(), guide);
  assert.equal(reference.executable, false);

  // Server-only imports are eligible. A non-executable binary companion still rules out Codex.
  for (const [marketplaceEntry, review] of [
    ["remote-only", remote],
    ["portable", portable],
  ]) {
    const sibling = await controller.request("POST", path, {
      body: {
        archiveBase64,
        marketplaceEntry,
        digest: review.data.digest,
        archiveSha256: review.data.archiveSha256,
      },
    });
    assert.equal(sibling.status, 200, JSON.stringify(sibling.body));
  }
  const remoteId = `occ-import:${remote.data.digest}`;
  const assertModelOriginConflict = async (agent, configurationId) => {
    // The public MCP path differs from /v1 but shares the managed model credential's origin.
    const overlapping = await controller.request("PATCH", agent, {
      body: {
        configurationId,
        plugins: {
          [remoteId]: {
            enabled: true,
            driverPolicy: {
              releaseSha256: remote.data.digest,
              servers: { remote: { public: true, toolNames: ["read_notes"] } },
            },
          },
        },
      },
    });
    assert.equal(overlapping.status, 200, JSON.stringify(overlapping.body));
    const conflict = await controller.request("POST", agent + "/deploy", {
      body: { development: true },
    });
    assertApiError(conflict, 409, "RESOURCE_CONFLICT");
    assert.match(conflict.body.error.message, /public MCP/i);
  };

  await t.test(
    "dedicated OpenClaw pins public MCP approvals alongside skills without a plugin credential",
    async () => {
      // Dedicated OpenClaw needs a Sandbox for the worker and model. The public MCP grant adds no Source.
      const plugins = {
        [pluginId]: {
          enabled: true,
          driverPolicy: {
            releaseSha256: digest,
            servers: {
              notes: {
                public: true,
                toolNames: ["read_notes"],
                tools: { read_notes: { approval: "all_actions" } },
              },
            },
          },
        },
      };
      const agentPath = `/namespaces/${namespace.id}/agents/${agent.data.id}`;
      const saved = await controller.request("PATCH", agentPath, {
        body: { configurationId: configuration.id, plugins },
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const deployment = await controller.request("POST", agentPath + "/deploy", {
        body: { development: true },
      });
      assert.equal(deployment.status, 202, JSON.stringify(deployment.body));
      const admitted = await fixture.platformState.read((view) =>
        view.revisions.findRevision(namespace.id, agent.data.id, deployment.data.id),
      );
      assert.deepEqual(admitted.plugins.plugins, plugins);
      assert.equal(admitted.plugins.importedReleases[pluginId].digest, digest);
      assert.deepEqual(
        admitted.credentialDeployment.bindings.filter(({ consumer }) => consumer.kind === "plugin"),
        [],
      );
      const destinations = admitted.credentialDeployment.injectionPolicies.flatMap(
        ({ allowedRequests }) => allowedRequests.map(({ host }) => host),
      );
      assert.ok(destinations.includes("api.openai.com"));
      assert.ok(!destinations.includes("notes.example.org"));
      await assertModelOriginConflict(agentPath, configuration.id);
    },
  );

  await t.test(
    "a dedicated Codex Agent admits imported skills with an API key and only the OCC Plugin Driver",
    async () => {
      const agents = `/namespaces/${namespace.id}/agents`;
      const pluginId = `occ-import:${digest}`;
      const plugins = { [pluginId]: { enabled: true } };
      // A Namespace reader can discover the mixed release's skills without a hosted account.
      const local = await controller.request("POST", agents + "/plugins", {
        body: { harnessId: "codex", catalog: "namespace" },
      });
      assert.equal(local.status, 200, JSON.stringify(local.body));
      assert.deepEqual(local.data.plugins.map(({ id }) => id).sort(), [pluginId, remoteId].sort());
      assert.deepEqual(
        local.data.credentialSlots
          .map(({ pluginId, id, sources }) => [pluginId, id, sources])
          .sort(),
        [
          [pluginId, "notes", []],
          [remoteId, "remote", []],
        ].sort(),
      );
      const binary = await controller.request("POST", agents + "/plugins/details", {
        body: { harnessId: "codex", pluginId: `occ-import:${portable.data.digest}` },
      });
      assertApiError(binary, 400, "INVALID_REQUEST");
      const native = await controller.request("POST", agents + "/plugins/details", {
        body: { harnessId: "codex", pluginId: linearPluginId },
      });
      assertApiError(native, 501, "NOT_IMPLEMENTED");
      const values = createHarnessConfiguration("codex", "gpt-5.1");
      const preflight = (namespaceId) =>
        controller.request("POST", `/namespaces/${namespaceId}/agents/validate`, {
          body: { executionMode: "dedicated", configuration: { kind: "agent", values }, plugins },
        });
      const other = await createNamespace(controller, "no-codex-import");
      await fixture.platformState.transact((state) =>
        state.namespaces.transitionNamespaceStatus(other.id, "provisioning", "ready"),
      );
      const unknown = await preflight(other.id);
      assertApiError(unknown, 400, "INVALID_REQUEST");
      assert.match(unknown.body.error.message, /unavailable in this Namespace/);
      const allowed = await preflight(namespace.id);
      assert.equal(allowed.status, 204, JSON.stringify(allowed.body));
      const configuration = await createConfiguration(controller, namespace.id, values);
      const configurationId = configuration.id;
      const created = await controller.request("POST", agents, {
        body: { name: "Notes", configurationId, executionMode: "dedicated", plugins },
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const agent = `${agents}/${created.data.id}`;
      await bindHarnessKey(fixture, namespace.id, created.data);
      const owner = { id: "occ-plugin", implementation: "occ/openclaw-plugin" };
      const capabilities = await controller.request("GET", agent + "/plugins/capabilities");
      assert.equal(capabilities.status, 200, JSON.stringify(capabilities.body));
      assert.deepEqual(capabilities.data.driver, owner);
      assert.equal(capabilities.data.hostedCredential, "api_key");
      assert.equal(capabilities.data.tools.enabled, false);
      assert.deepEqual(capabilities.data.credentialSlots, local.data.credentialSlots);
      const saved = await controller.request("POST", agent + "/plugins", {
        body: { catalog: "namespace" },
      });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.deepEqual(saved.data.plugins, local.data.plugins);
      const details = await controller.request("POST", agent + "/plugins/details", {
        body: { pluginId },
      });
      assert.equal(details.status, 200, JSON.stringify(details.body));
      assert.deepEqual(
        details.data,
        local.data.plugins.find(({ id }) => id === pluginId),
      );
      const unconnected = await controller.request("PATCH", agent, {
        body: { configurationId, plugins: { [remoteId]: { enabled: true } } },
      });
      assertApiError(unconnected, 400, "INVALID_REQUEST");
      assert.match(unconnected.body.error.message, /Connect at least one server/);
      const server = await controller.request("PATCH", agent, {
        body: {
          configurationId,
          plugins: {
            [pluginId]: {
              enabled: true,
              driverPolicy: {
                releaseSha256: digest,
                servers: { notes: { sourceId: "unavailable", toolNames: ["read_notes"] } },
              },
            },
          },
        },
      });
      assertApiError(server, 400, "INVALID_REQUEST");
      assert.match(server.body.error.message, /requires one Source/);
      // The refused edit must leave the skills-only selection deployable. No hosted
      // account, MCP binding or package contents should enter the resulting revision.
      const deploy = async () => {
        const deployed = await controller.request("POST", agent + "/deploy", {
          body: { development: true },
        });
        assert.equal(deployed.status, 202, JSON.stringify(deployed.body));
        return fixture.platformState.read((view) =>
          view.revisions.findRevision(namespace.id, created.data.id, deployed.data.id),
        );
      };
      const revision = await deploy();
      assert.deepEqual(revision.plugins.driver, owner);
      assert.deepEqual(revision.plugins.plugins, plugins);
      assert.equal(revision.plugins.importedReleases[pluginId].digest, digest);
      assert.ok(revision.sandboxPolicy.defaults["model-egress"]);
      assert.equal(Object.hasOwn(revision.sandboxPolicy.defaults, artifactRule), false);
      assert.equal(JSON.stringify(revision).includes("contentBase64"), false);
      assert.deepEqual(
        revision.credentialDeployment?.bindings.filter(
          ({ consumer }) => consumer.kind === "plugin",
        ) ?? [],
        [],
      );
      // A disabled selection stays editable but must leave no pin for the Worker to load.
      const disabled = { [pluginId]: { enabled: false } };
      const edited = await controller.request("PATCH", agent, {
        body: { configurationId, plugins: disabled },
      });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      const replacement = await deploy();
      assert.deepEqual(replacement.plugins.plugins, disabled);
      assert.equal(replacement.plugins.importedReleases, undefined);

      await assertModelOriginConflict(agent, configurationId);
    },
  );
});

test("Codex and OpenClaw discover and save public MCP tools without a plugin Source", async (t) => {
  const computeDriver = createTestKubernetesComputeDriver("compute-public-mcp", {
    gatewayRuntime: true,
  });
  computeDriver.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  const lookups = [];
  const requests = [];
  const controller = await configuredController({
    computeDriver,
    // Only the external peer is controlled. The controller uses its normal MCP client and routes.
    managedMcpDiscoveryTransport: {
      async resolveHost(host) {
        lookups.push(host);
        return [{ address: "1.1.1.1", family: 4 }];
      },
      async fetch(target, request) {
        const headers = new Headers(request.headers);
        requests.push({
          url: String(target),
          credentials: ["authorization", "proxy-authorization", "cookie"].filter((key) =>
            headers.has(key),
          ),
        });
        if (request.method !== "POST") {
          return new Response(null, { status: 405 });
        }
        const { id, method } = JSON.parse(request.body);
        if (method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (method !== "initialize" && method !== "tools/list") {
          return new Response(null, { status: 400 });
        }
        const result =
          method === "initialize"
            ? {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "Library", version: "1" },
              }
            : {
                tools: ["search_books", "unsupported.name"].map((name) => ({
                  name,
                  inputSchema: { type: "object" },
                })),
              };
        return Response.json({ jsonrpc: "2.0", id, result });
      },
    },
  });
  await bootstrap(controller);
  const { fixture } = controller;
  fixture.controller.installPluginDrivers([new OCCPluginDriver()]);
  const namespace = await createNamespace(controller, "public-mcp");
  await fixture.platformState.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  const releases = `/namespaces/${namespace.id}/plugin-releases`;
  const agents = `/namespaces/${namespace.id}/agents`;
  const archiveBase64 = await pluginArchive([
    [".codex-plugin/plugin.json", JSON.stringify({ name: "library" })],
    [
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          books: { url: "https://books.example.org/mcp" },
          loans: {
            url: "https://loans.example.org/mcp",
            headers: { Authorization: "Bearer ${LIBRARY_TOKEN}" },
          },
        },
      }),
    ],
  ]);
  const preview = await controller.request("POST", releases + "/preview", {
    body: { archiveBase64 },
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  const { digest, archiveSha256 } = preview.data;
  const published = await controller.request("POST", releases, {
    body: { archiveBase64, digest, archiveSha256 },
  });
  assert.equal(published.status, 200, JSON.stringify(published.body));

  const pluginId = `occ-import:${digest}`;
  const publicConnection = { slot: "books", public: true };
  const discover = (path, overrides = {}) =>
    controller.request("POST", path + "/plugins/details", {
      body: {
        ...(path === agents && { harnessId: "codex" }),
        pluginId,
        managedConnection: publicConnection,
        ...overrides,
      },
    });
  const discoverPublicTools = async (path, overrides = {}) => {
    const denied = { managedConnection: { slot: "loans", public: true } };
    const mixed = { managedConnection: { ...publicConnection, sourceId: "cs_" + randomUUID() } };
    assertApiError(await discover(path, { ...overrides, ...denied }), 409, "RESOURCE_CONFLICT");
    assertApiError(await discover(path, { ...overrides, ...mixed }), 400, "INVALID_REQUEST");
    assert.deepEqual(lookups, []);
    assert.deepEqual(requests, []);

    const details = await discover(path, overrides);
    assert.equal(details.status, 200, JSON.stringify(details.body));
    assert.equal(details.data.id, pluginId);
    assert.deepEqual(
      details.data.tools.map(({ name }) => name),
      ["search_books"],
    );
    assert.deepEqual(lookups.splice(0), ["books.example.org"]);
    assert.ok(requests.length);
    for (const request of requests.splice(0)) {
      assert.deepEqual(request, { url: "https://books.example.org/mcp", credentials: [] });
    }
  };
  // Creation has no model credential or plugin Source. Reject invalid targets before DNS.
  // Both Harnesses can discover a server. Deployment support is checked separately.
  await discoverPublicTools(agents, { harnessId: "openclaw" });
  assertApiError(
    await discover(agents, { pluginId: "occ-import:" + "0".repeat(64) }),
    400,
    "INVALID_REQUEST",
  );
  await discoverPublicTools(agents);

  const select = (binding, slot = "books") => ({
    [pluginId]: {
      enabled: true,
      driverPolicy: { releaseSha256: digest, servers: { [slot]: binding } },
    },
  });
  const values = createHarnessConfiguration("codex", "gpt-5.1");
  const validate = (plugins, configuration = values) =>
    controller.request("POST", agents + "/validate", {
      body: {
        executionMode: "dedicated",
        configuration: { kind: "agent", values: configuration },
        plugins,
      },
    });
  const toolNames = ["search_books"];
  const publicServer = { public: true, toolNames };
  const plugins = select(publicServer);
  const allowed = await validate(plugins);
  assert.equal(allowed.status, 204, JSON.stringify(allowed.body));
  // A headerless descriptor alone grants no public access. A bearer placeholder still requires a Source.
  for (const [label, binding] of [
    ["missing opt-in", { toolNames }],
    ["conflicting Source", { ...publicServer, sourceId: "cs_" + randomUUID() }],
    ["empty tool list", { public: true, toolNames: [] }],
    [
      "approval override",
      { ...publicServer, tools: { search_books: { approval: "all_actions" } } },
    ],
  ]) {
    assertApiError(await validate(select(binding)), 400, "INVALID_REQUEST", label);
  }
  const protectedServer = await validate(select(publicServer, "loans"));
  assertApiError(protectedServer, 400, "INVALID_REQUEST");
  assert.match(protectedServer.body.error.message, /bearer credential requires a Source/);
  const openClawValues = createHarnessConfiguration("openclaw", "gpt-5.1");
  const openClawPlugins = select({
    ...publicServer,
    tools: { search_books: { approval: "all_actions" } },
  });
  const openClawAllowed = await validate(openClawPlugins, openClawValues);
  assert.equal(openClawAllowed.status, 204, JSON.stringify(openClawAllowed.body));
  for (const [label, binding] of [
    ["wildcard tool", { public: true, toolNames: ["*"] }],
    ["unselected tool override", { ...publicServer, tools: { delete_book: { approval: "none" } } }],
    ["credential and public", { ...publicServer, sourceId: "cs_" + randomUUID() }],
  ]) {
    assertApiError(await validate(select(binding), openClawValues), 400, "INVALID_REQUEST", label);
  }
  assertApiError(
    await validate(select(publicServer, "loans"), openClawValues),
    400,
    "INVALID_REQUEST",
  );

  const configuration = await createConfiguration(controller, namespace.id, values);
  const created = await controller.request("POST", agents, {
    body: {
      name: "Public library",
      configurationId: configuration.id,
      executionMode: "dedicated",
      plugins,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // The model login is independent. No credential is provisioned for the imported plugin.
  await bindHarnessKey(fixture, namespace.id, created.data);
  const resolve = t.mock.method(
    fixture.controller.selectedDriver("token_service"),
    "resolveCredential",
  );
  await discoverPublicTools(`${agents}/${created.data.id}`);
  assert.equal(
    resolve.mock.callCount(),
    0,
    "public discovery must not resolve the model credential",
  );
  resolve.mock.restore();
  const deployed = await controller.request("POST", `${agents}/${created.data.id}/deploy`, {
    body: { development: true },
  });
  assert.equal(deployed.status, 202, JSON.stringify(deployed.body));
  const revision = await fixture.platformState.read((state) =>
    state.revisions.findRevision(namespace.id, created.data.id, deployed.data.id),
  );
  assert.equal(revision.executionAdmission.mode, "unprotected");
  assert.deepEqual(revision.plugins.plugins, plugins);
  assert.equal(revision.plugins.importedReleases[pluginId].digest, digest);
  assert.equal(revision.credentialDeployment, undefined);

  // A caller with no plugin Source can tell which endpoint allows the explicit public choice.
  const catalog = await controller.request("POST", agents + "/plugins", {
    body: { harnessId: "codex", catalog: "namespace" },
  });
  assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
  const slots = catalog.data.credentialSlots.filter((slot) => slot.pluginId === pluginId);
  assert.deepEqual(
    slots.map(({ id, publicAccess, sources }) => [id, publicAccess, sources]).sort(),
    [
      ["books", true, []],
      ["loans", undefined, []],
    ],
  );
  const capabilities = await controller.request(
    "GET",
    `${agents}/${created.data.id}/plugins/capabilities`,
  );
  assert.equal(capabilities.status, 200, JSON.stringify(capabilities.body));
  assert.deepEqual(capabilities.data.credentialSlots, slots);
  const openclaw = await controller.request("POST", agents + "/plugins", {
    body: { harnessId: "openclaw" },
  });
  assert.equal(openclaw.status, 200, JSON.stringify(openclaw.body));
  const importedSlots = (data) => data.credentialSlots.filter((slot) => slot.pluginId === pluginId);
  assert.deepEqual(importedSlots(openclaw.data), slots);
  const openClawConfiguration = await createConfiguration(controller, namespace.id, openClawValues);
  const library = await controller.request("POST", agents, {
    body: {
      name: "OpenClaw library",
      configurationId: openClawConfiguration.id,
      executionMode: "dedicated",
      plugins: openClawPlugins,
    },
  });
  assert.equal(library.status, 201, JSON.stringify(library.body));
  const libraryPath = `${agents}/${library.data.id}`;
  const savedCapabilities = await controller.request("GET", libraryPath + "/plugins/capabilities");
  assert.equal(savedCapabilities.status, 200, JSON.stringify(savedCapabilities.body));
  assert.deepEqual(importedSlots(savedCapabilities.data), slots);
  // Reloading a saved catalog must expose the same servers as a fresh create
  // page, including public slots published after the editor was opened.
  for (const [path, body] of [
    [agents, { harnessId: "openclaw", catalog: "namespace" }],
    [libraryPath, { catalog: "namespace" }],
    [libraryPath, {}],
  ]) {
    const listing = await controller.request("POST", path + "/plugins", { body });
    assert.equal(listing.status, 200, JSON.stringify(listing.body));
    assert.deepEqual(importedSlots(listing.data), slots);
    if (body.catalog === "namespace") {
      assert.deepEqual(
        listing.data.plugins.map(({ id }) => id),
        [pluginId],
      );
      assert.deepEqual(listing.data.credentialSlots, slots);
    }
  }
  await discoverPublicTools(libraryPath);
});

test("Codex upload honors declared paths and refuses unsafe or unreadable skill files", async () => {
  const { controller, fixture, namespace } = await readyNamespaceFixture("plugin-codex-paths");
  fixture.controller.installPluginDrivers([new OCCPluginDriver()]);
  const preview = async (overrides, ...extra) => {
    const archiveBase64 = await pluginArchive([
      [
        ".codex-plugin/plugin.json",
        JSON.stringify({
          name: "notes",
          skills: "./guides/",
          mcpServers: "./conf/servers.json",
          ...overrides,
        }),
      ],
      [
        "guides/edit/SKILL.md",
        "---\nname: edit\ndescription: Edit the draft.\n---\nEdit the draft.\n",
      ],
      [
        "skills/other/SKILL.md",
        "---\nname: other\ndescription: Outside the declared skill root.\n---\n",
      ],
      [
        ".mcp.json",
        JSON.stringify({
          mcpServers: { other: { type: "http", url: "https://other.example.org/" } },
        }),
      ],
      [
        "conf/servers.json",
        JSON.stringify({
          mcpServers: { edit: { type: "streamable_http", url: "https://edit.example.org/mcp" } },
        }),
      ],
      ...extra,
    ]);
    return controller.request("POST", `/namespaces/${namespace.id}/plugin-releases/preview`, {
      body: { archiveBase64 },
    });
  };
  const inspected = await preview();
  assert.equal(inspected.status, 200, JSON.stringify(inspected.body));
  assert.equal(inspected.data.format, "codex");
  assert.deepEqual(inspected.data.skills, ["edit"]);
  assert.deepEqual(inspected.data.mcpServers, [
    { name: "edit", url: "https://edit.example.org/mcp" },
  ]);
  // A direct inline server map may declare a server literally named "mcpServers".
  const directNamed = await preview({
    mcpServers: { mcpServers: { url: "https://named.example.org/mcp" } },
  });
  assert.equal(directNamed.status, 200, JSON.stringify(directNamed.body));
  assert.deepEqual(directNamed.data.mcpServers, [
    { name: "mcpServers", url: "https://named.example.org/mcp" },
  ]);
  const directNamedWithSibling = await preview({
    mcpServers: {
      mcpServers: { type: "streamable-http", url: "https://named.example.org/mcp" },
      extra: { url: "https://extra.example.org/mcp" },
    },
  });
  assert.equal(directNamedWithSibling.status, 200, JSON.stringify(directNamedWithSibling.body));
  assert.deepEqual(directNamedWithSibling.data.mcpServers, [
    { name: "extra", url: "https://extra.example.org/mcp" },
    { name: "mcpServers", url: "https://named.example.org/mcp" },
  ]);
  // Portable packages can ship a Codex overlay. Preserve the portable import policy.
  const portable = await preview({}, [
    "plugin.json",
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "portable",
    }),
  ]);
  assert.equal(portable.status, 200, JSON.stringify(portable.body));
  assert.equal(portable.data.format, "agent-plugins");
  assert.deepEqual(portable.data.mcpServers, []);
  // A root skill would give unrelated repository files the same visibility as supporting text.
  assertApiError(
    await preview({ skills: "./" }, ["SKILL.md", "---\ndescription: Read the repository.\n---\n"]),
    422,
    "INVALID_REQUEST",
  );
  assertApiError(await preview({ mcpServers: ["./conf/servers.json"] }), 422, "INVALID_REQUEST");
  // Codex skills require a nonblank description in the frontmatter.
  for (const invalidSkill of [
    "Edit the draft without frontmatter.",
    "---\nname: missing-desc\n---\nNo description.\n",
    '---\nname: blank-desc\ndescription: "   "\n---\nBlank description.\n',
  ]) {
    assertApiError(
      await preview({}, ["guides/bad/SKILL.md", invalidSkill]),
      422,
      "INVALID_REQUEST",
    );
  }
  for (const entry of [
    [".claude-plugin/plugin.json", JSON.stringify({ name: "other" })],
    ["guides/edit/reference.txt", "é".repeat(128 * 1024) + "x"],
    ["guides/edit/binary", Buffer.from([0xff])],
    ["guides/edit/nul", Buffer.from([0])],
    ["guides/edit/run", "#!/bin/sh", { mode: 0o755 }],
  ]) {
    assertApiError(await preview({}, entry), 422, "INVALID_REQUEST");
  }
});

test("plugin preview preserves marketplace precedence and resolves unique entries across coexisting indexes", async () => {
  const { controller, fixture, namespace } = await readyNamespaceFixture(
    "plugin-coexisting-indexes",
  );
  fixture.controller.installPluginDrivers([new OCCPluginDriver(), new CodexPluginDriver()]);
  const preview = (archiveBase64, marketplaceEntry) =>
    controller.request("POST", `/namespaces/${namespace.id}/plugin-releases/preview`, {
      body: { archiveBase64, marketplaceEntry },
    });

  // Base precedence: .claude-plugin/marketplace.json takes precedence over root marketplace.json.
  const claudeAndRoot = await pluginArchive([
    [
      ".claude-plugin/marketplace.json",
      JSON.stringify({ plugins: [{ name: "alpha", source: "./plugins/alpha" }] }),
    ],
    [
      "marketplace.json",
      JSON.stringify({ plugins: [{ name: "alpha", source: "./plugins/ignored" }] }),
    ],
    ["plugins/alpha/.claude-plugin/plugin.json", JSON.stringify({ name: "alpha" })],
    [
      "plugins/alpha/skills/alpha/SKILL.md",
      "---\nname: alpha\ndescription: Alpha Claude skill.\n---\n",
    ],
  ]);
  const claudePreferred = await preview(claudeAndRoot, "alpha");
  assert.equal(claudePreferred.status, 200, JSON.stringify(claudePreferred.body));
  assert.equal(claudePreferred.data.format, "claude");
  assert.deepEqual(claudePreferred.data.skills, ["alpha"]);

  // Coexisting Codex and Claude indexes resolve unique names and reject ambiguous ones.
  const codexAndClaude = await pluginArchive([
    [
      ".agents/plugins/marketplace.json",
      JSON.stringify({
        plugins: [
          { name: "codex-only", source: { source: "local", path: "./plugins/codex-only" } },
          { name: "shared", source: { source: "local", path: "./plugins/shared-codex" } },
        ],
      }),
    ],
    [
      ".claude-plugin/marketplace.json",
      JSON.stringify({
        plugins: [
          { name: "claude-only", source: "./plugins/claude-only" },
          { name: "shared", source: "./plugins/shared-claude" },
        ],
      }),
    ],
    ["plugins/codex-only/.codex-plugin/plugin.json", JSON.stringify({ name: "codex-only" })],
    [
      "plugins/codex-only/skills/write/SKILL.md",
      "---\nname: write\ndescription: Write a Codex note.\n---\n",
    ],
    ["plugins/claude-only/.claude-plugin/plugin.json", JSON.stringify({ name: "claude-only" })],
    [
      "plugins/claude-only/skills/read/SKILL.md",
      "---\nname: read\ndescription: Read a Claude note.\n---\n",
    ],
    ["plugins/shared-codex/.codex-plugin/plugin.json", JSON.stringify({ name: "shared" })],
    [
      "plugins/shared-codex/skills/one/SKILL.md",
      "---\nname: one\ndescription: Shared Codex skill.\n---\n",
    ],
    ["plugins/shared-claude/.claude-plugin/plugin.json", JSON.stringify({ name: "shared" })],
    [
      "plugins/shared-claude/skills/two/SKILL.md",
      "---\nname: two\ndescription: Shared Claude skill.\n---\n",
    ],
  ]);
  const codexUnique = await preview(codexAndClaude, "codex-only");
  assert.equal(codexUnique.status, 200, JSON.stringify(codexUnique.body));
  assert.equal(codexUnique.data.format, "codex");
  assert.deepEqual(codexUnique.data.skills, ["write"]);

  const claudeUnique = await preview(codexAndClaude, "claude-only");
  assert.equal(claudeUnique.status, 200, JSON.stringify(claudeUnique.body));
  assert.equal(claudeUnique.data.format, "claude");
  assert.deepEqual(claudeUnique.data.skills, ["read"]);

  assertApiError(await preview(codexAndClaude, "shared"), 422, "INVALID_REQUEST");
});

test("plugin preview checks PAX skill directory and file names against the Linux byte limit", async () => {
  const { controller, fixture, namespace } = await readyNamespaceFixture("plugin-pax");
  fixture.controller.installPluginDrivers([new OCCPluginDriver(), new CodexPluginDriver()]);
  // Construct a PAX archive in memory. The local filesystem can refuse these names before upload.
  const preview = async (relative) => {
    const archiveBase64 = await pluginArchive([
      [
        "plugin.json",
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: "tiny",
        }),
      ],
      ["skills/tiny/SKILL.md", "---\nname: tiny\ndescription: A small test skill.\n---\n"],
      [`skills/tiny/${relative}`, "supporting file", { pax: {} }],
    ]);
    return controller.request("POST", `/namespaces/${namespace.id}/plugin-releases/preview`, {
      body: { archiveBase64 },
    });
  };
  const allowed = await preview("é".repeat(127) + "x");
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  for (const invalid of ["x".repeat(256), "é".repeat(128) + "/file.txt"]) {
    const rejected = await preview(invalid);
    assertApiError(rejected, 422, "INVALID_REQUEST");
    assert.match(rejected.body.error.message, /path the dedicated worker cannot materialize/u);
  }
});

test("a Namespace publisher admits an immutable plugin release only for Agents in that Namespace", async (t) => {
  const model = await modelAdmission(t);
  const compute = createTestKubernetesComputeDriver("compute-imported-skills", {
    ...model.selection,
    gatewayRuntime: true,
  });
  compute.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  const controller = await configuredController({
    computeDriver: compute,
    modelOptions: model.options,
  });
  await bootstrap(controller);
  const ns = await createNamespace(controller, "plugin-publisher");
  const other = await createNamespace(controller, "unrelated-plugin-namespace");
  // Both Namespaces must be ready for catalog reads. A missing release in the second
  // Namespace must fail because of its ownership, not because provisioning is incomplete.
  for (const tenant of [ns, other]) {
    await controller.fixture.platformState.transact((state) =>
      state.namespaces.transitionNamespaceStatus(tenant.id, "provisioning", "ready"),
    );
  }
  const driver = new OCCPluginDriver();
  const hosted = new CodexPluginDriver();
  controller.fixture.controller.installPluginDrivers([hosted, driver]);
  model.install(controller.fixture.controller);
  const nsPath = `/namespaces/${ns.id}`;
  const otherPath = `/namespaces/${other.id}`;
  const preview = (path, archiveBase64) =>
    controller.request("POST", `${path}/plugin-releases/preview`, { body: { archiveBase64 } });
  const publish = (path, archiveBase64, review) =>
    controller.request("POST", `${path}/plugin-releases`, {
      body: { archiveBase64, digest: review.digest, archiveSha256: review.archiveSha256 },
    });
  const v1 = await importedPluginPackage(t, "marker-before-upgrade", { skillName: "oce-google" });
  const v2 = await importedPluginPackage(t, "marker-after-upgrade", {
    skillName: "oce-google",
    executable: false,
  });
  assert.equal((await preview(otherPath, v1)).status, 200);
  // A publisher reaches JSON parsing. A reader must be refused before the API reads the upload.
  const invalidUpload = { rawBody: "{", headers: { "content-type": "application/json" } };
  for (const route of ["plugin-releases/preview", "plugin-releases"]) {
    assert.equal(
      (await controller.request("POST", `${nsPath}/${route}`, invalidUpload)).status,
      400,
    );
  }
  // Switch this fixture's caller from the Installation-wide grant to an exact Namespace role.
  const admin = controller.fixture.state.roles[0];
  admin.permissions = admin.permissions.filter(({ action }) => action !== "publish_plugins");
  assert.equal((await preview(nsPath, v1)).status, 403);
  for (const route of ["plugin-releases/preview", "plugin-releases"]) {
    assert.equal(
      (await controller.request("POST", `${nsPath}/${route}`, invalidUpload)).status,
      403,
    );
  }
  const role = await controller.request("POST", `${nsPath}/iam/roles`, {
    body: {
      name: "Plugin publisher",
      permissions: [{ action: "publish_plugins", resourceKind: "namespace" }],
    },
  });
  assert.equal(role.status, 201, JSON.stringify(role.body));
  const binding = await controller.request("POST", `${nsPath}/iam/access-bindings`, {
    body: {
      subjectKind: "identity",
      subjectId: controller.fixture.principal.id,
      roleId: role.data.id,
      resourceKind: "namespace",
      resourceId: ns.id,
    },
  });
  assert.equal(binding.status, 201, JSON.stringify(binding.body));
  // The HTTP fixture's IAM reader takes an in-memory policy. Production loads these saved rows from PostgreSQL.
  controller.fixture.state.roles.push(role.data);
  controller.fixture.state.bindings.push(binding.data);
  // The publisher can inspect omissions, but cannot publish a release with no deployable component.
  const unfinished = await importedPluginPackage(t, "unfinished", {
    skillName: "unfinished--skill",
  });
  const omitted = await preview(nsPath, unfinished);
  assert.equal(omitted.status, 200, JSON.stringify(omitted.body));
  assert.deepEqual(omitted.data.skills, []);
  assert.deepEqual(omitted.data.mcpServers, []);
  assert.equal(omitted.data.unsupported.length, 1);
  const empty = await publish(nsPath, unfinished, omitted.data);
  assert.equal(empty.status, 422, JSON.stringify(empty.body));
  assert.match(empty.body.error.message, /no supported skills or hosted MCP servers/u);
  const reviewed = await preview(nsPath, v1);
  assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
  assert.deepEqual(reviewed.data.skills, ["oce-google"]);
  assert.deepEqual(reviewed.data.mcpServers, []);
  assert.equal((await publish(otherPath, v1, reviewed.data)).status, 403);
  // A source that changes after inspection cannot publish under the reviewed digest.
  assert.equal((await publish(nsPath, v2, reviewed.data)).status, 409);
  // Changing only the gzip header preserves all deployed files but invalidates the reviewed upload.
  const repacked = Buffer.from(v1, "base64");
  repacked.writeUInt32LE(repacked.readUInt32LE(4) ^ 1, 4);
  assert.equal(
    (await preview(nsPath, repacked.toString("base64"))).data.digest,
    reviewed.data.digest,
  );
  assert.equal((await publish(nsPath, repacked.toString("base64"), reviewed.data)).status, 409);
  const saved = await publish(nsPath, v1, reviewed.data);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // Repacking changes the reviewed archive, even when its canonical release content is identical.
  const repackedReview = await preview(nsPath, repacked.toString("base64"));
  const republished = await publish(nsPath, repacked.toString("base64"), repackedReview.data);
  assert.equal(republished.status, 409, JSON.stringify(republished.body));
  assert.match(republished.body.error.message, /different package archive/);
  const pluginId = `occ-import:${saved.data.digest}`;
  const byDigest = await controller.request("POST", `${nsPath}/agents/plugins`, {
    body: { harnessId: "openclaw", q: saved.data.digest.slice(0, 12) },
  });
  assert.equal(
    byDigest.data.plugins.some((entry) => entry.id === pluginId),
    true,
  );
  const googleId = "occ-plugin:google@1.1.0";
  const plugins = { [pluginId]: { enabled: true }, [googleId]: { enabled: false } };
  for (const [path, expected] of [
    [nsPath, true],
    [otherPath, false],
  ]) {
    // The create form validates the unsaved Configuration against this Namespace's release.
    const preflight = await controller.request("POST", `${path}/agents/validate`, {
      body: {
        configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-5.1") },
        executionMode: "dedicated",
        plugins,
      },
    });
    assert.equal(preflight.status, expected ? 204 : 400, JSON.stringify(preflight.body));
    if (!expected) {
      assert.match(preflight.body.error.message, /imported plugin release is unavailable/);
    }
    const catalog = await controller.request("POST", `${path}/agents/plugins`, {
      body: { harnessId: "openclaw", q: "import-probe" },
    });
    assert.equal(catalog.status, 200, JSON.stringify(catalog.body));
    assert.equal(
      catalog.data.plugins.some((entry) => entry.id === pluginId),
      expected,
    );
    const details = await controller.request("POST", `${path}/agents/plugins/details`, {
      body: { harnessId: "openclaw", pluginId },
    });
    if (expected) {
      assert.equal(details.status, 200, JSON.stringify(details.body));
      assert.equal(details.data.id, pluginId);
    } else {
      assert.equal(details.status, 400, JSON.stringify(details.body));
    }
  }
  const create = async (namespaceId, harness = "openclaw", selections = plugins) => {
    const config = await createConfiguration(
      controller,
      namespaceId,
      createHarnessConfiguration(harness, "gpt-5.1"),
    );
    return controller.request("POST", `/namespaces/${namespaceId}/agents`, {
      body: {
        name: `Skill user ${config.id}`,
        executionMode: "dedicated",
        configurationId: config.id,
        plugins: selections,
      },
    });
  };
  assert.equal((await create(other.id)).status, 400);
  // This package includes an executable helper. Only the OpenClaw Agent can use it.
  const wrongHarness = await create(ns.id, "codex", { [pluginId]: { enabled: true } });
  assert.equal(wrongHarness.status, 400, JSON.stringify(wrongHarness.body));
  assert.match(wrongHarness.body.error.message, /text-only skills/);
  const agent = await create(ns.id);
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  // A disabled imported selection still belongs to the Namespace catalog. It must not be
  // interpreted as a native OpenClaw package while saving the Agent draft.
  const disabled = await controller.request("PATCH", nsPath + "/agents/" + agent.data.id, {
    body: {
      configurationId: agent.data.configurationId,
      plugins: { [pluginId]: { enabled: false } },
    },
  });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(
    (
      await controller.request("PATCH", nsPath + "/agents/" + agent.data.id, {
        body: { configurationId: agent.data.configurationId, plugins },
      })
    ).status,
    200,
  );
  // The selected import supplies oce-google. Enabling the bundled Google Workspace skill
  // would make its source ambiguous, so the save must fail before changing deployment state.
  const conflict = await controller.request("PATCH", nsPath + "/agents/" + agent.data.id, {
    body: {
      configurationId: agent.data.configurationId,
      plugins: { ...plugins, [googleId]: { enabled: true } },
    },
  });
  assertApiError(conflict, 400, "INVALID_REQUEST");
  assert.match(conflict.body.error.message, /Two enabled plugins provide the skill "oce-google"/);
  await bindHarnessKey(controller.fixture, ns.id, agent.data);
  // Deployment records only the selected release identity. The worker loads the reviewed files
  // from the Namespace-owned archive, even if another release with the same name is published.
  const deployed = await controller.request("POST", `${nsPath}/agents/${agent.data.id}/deploy`, {
    body: { development: true },
  });
  assert.equal(deployed.status, 202, JSON.stringify(deployed.body));
  const reviewedNext = await preview(nsPath, v2);
  assert.equal(reviewedNext.status, 200, JSON.stringify(reviewedNext.body));
  const next = await publish(nsPath, v2, reviewedNext.data);
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.notEqual(next.data.digest, saved.data.digest);
  const history = await controller.fixture.platformState.read((view) =>
    view.revisions.listRevisions(ns.id, agent.data.id),
  );
  assert.equal(history.length, 1);
  const revision = history[0];
  assert.equal(revision.id, deployed.data.id);
  assert.equal(revision.plugins.importedReleases[pluginId].digest, saved.data.digest);
  assert.equal(JSON.stringify(revision).includes("contentBase64"), false);
  const release = await controller.fixture.platformState.read((view) =>
    view.pluginReleases.find(ns.id, revision.plugins.importedReleases[pluginId].digest),
  );
  const files = release.skills[0].files;
  assert.equal(
    Buffer.from(
      files.find((file) => file.path === "references/marker.txt").contentBase64,
      "base64",
    ).toString(),
    "marker-before-upgrade",
  );

  await t.test("a Codex Agent cannot combine Namespace imports and hosted plugins", async () => {
    const id = `occ-import:${next.data.digest}`;
    const imported = { [id]: { enabled: true } };
    const list = (body) =>
      controller.request("POST", `${nsPath}/agents/plugins`, {
        body: { harnessId: "codex", ...body },
      });
    // Both Drivers are installed. The hosted catalog still requires its own login,
    // while the Namespace catalog exposes the text release using OCC.
    assertApiError(await list({}), 400, "PLUGIN_DISCOVERY_CREDENTIALS_REJECTED");
    const local = await list({ catalog: "namespace" });
    assert.equal(local.status, 200, JSON.stringify(local.body));
    assert.deepEqual(
      local.data.plugins.map((plugin) => plugin.id),
      [id],
    );
    const mixed = await create(ns.id, "codex", {
      ...imported,
      [linearPluginId]: { enabled: true },
    });
    assertApiError(mixed, 400, "INVALID_REQUEST");
    assert.match(mixed.body.error.message, /Remove native plugins/);
    // A new API-key Agent with no prior selections should be offered the same
    // Namespace catalog. An installed hosted Driver does not own this selection.
    const blank = await create(ns.id, "codex", {});
    assert.equal(blank.status, 201, JSON.stringify(blank.body));
    await bindHarnessKey(controller.fixture, ns.id, blank.data);
    const capabilities = await controller.request(
      "GET",
      `${nsPath}/agents/${blank.data.id}/plugins/capabilities`,
    );
    assert.equal(capabilities.status, 200, JSON.stringify(capabilities.body));
    assert.equal(capabilities.data.driver.id, driver.id);
    assert.equal(capabilities.data.hostedCredential, "api_key");

    // A saved Codex Agent bound to a hosted PAT Source still lets an operator without
    // Source operate permission browse Namespace skills while blocking hosted discovery.
    const patAgent = await create(ns.id, "codex", {});
    assert.equal(patAgent.status, 201, JSON.stringify(patAgent.body));
    const { source: patSource } = await enrollStaticSource(
      controller.fixture,
      ns.id,
      "codex-pat-without-operate",
      "synthetic-codex-pat",
      "codex-pat",
    );
    const patAttached = await controller.request("PATCH", `${nsPath}/agents/${patAgent.data.id}`, {
      body: {
        configurationId: patAgent.data.configurationId,
        harnessAuth: { method: "credential_source", sourceId: patSource.id },
        credentialSources: [{ sourceId: patSource.id }],
      },
    });
    assert.equal(patAttached.status, 200, JSON.stringify(patAttached.body));
    const savedAdminPermissions = admin.permissions;
    admin.permissions = admin.permissions.filter(
      ({ action, resourceKind }) => !(action === "operate" && resourceKind === "credential_source"),
    );
    try {
      const patCatalog = `${nsPath}/agents/${patAgent.data.id}/plugins`;
      assertApiError(await controller.request("POST", patCatalog, { body: {} }), 403, "FORBIDDEN");
      const patLocal = await controller.request("POST", patCatalog, {
        body: { catalog: "namespace" },
      });
      assert.equal(patLocal.status, 200, JSON.stringify(patLocal.body));
      assert.deepEqual(
        patLocal.data.plugins.map((plugin) => plugin.id),
        [id],
      );
      assert.equal(patLocal.data.plugins[0].policyScope, "enablement_only");
      const patDetails = await controller.request("POST", `${patCatalog}/details`, {
        body: { pluginId: id },
      });
      assert.equal(patDetails.status, 200, JSON.stringify(patDetails.body));
      assert.deepEqual(patDetails.data, patLocal.data.plugins[0]);
      await assert.rejects(
        () =>
          controller.fixture.controller.discoverAgentPlugins(
            controller.fixture.principal.id,
            ns.id,
            { harnessId: "codex", catalog: "namespace", cursor: "opaque" },
          ),
        /does not accept credentials or pagination cursors/,
      );
      await assert.rejects(
        () =>
          controller.fixture.controller.discoverSavedAgentPlugins(
            controller.fixture.principal.id,
            ns.id,
            patAgent.data.id,
            {
              catalog: "namespace",
              credentialSource: {
                kind: "credential_source",
                namespaceId: ns.id,
                id: patSource.id,
              },
            },
          ),
        /does not accept credentials or pagination cursors/,
      );
    } finally {
      admin.permissions = savedAdminPermissions;
    }

    // Removing OCC must also remove access to an otherwise valid, published selection.
    controller.fixture.controller.selectDriver("plugin", hosted.id);
    assertApiError(await list({ catalog: "namespace" }), 501, "NOT_IMPLEMENTED");
    const detail = await controller.request("POST", `${nsPath}/agents/plugins/details`, {
      body: { harnessId: "codex", pluginId: id },
    });
    assertApiError(detail, 501, "NOT_IMPLEMENTED");
    assertApiError(await create(ns.id, "codex", imported), 400, "INVALID_REQUEST");
    assertApiError(await preview(nsPath, v2), 501, "NOT_IMPLEMENTED");
  });
});

test("Namespace deletion removes only its plugin releases after Compute teardown", async (t) => {
  const controller = await configuredController();
  await bootstrap(controller);
  const first = await createNamespace(controller, "plugin-cleanup-first");
  const second = await createNamespace(controller, "plugin-cleanup-second");
  controller.fixture.controller.installPluginDrivers([
    new OCCPluginDriver(),
    new CodexPluginDriver(),
  ]);
  const archiveBase64 = await importedPluginPackage(t, "namespace-cleanup");
  const preview = await controller.request(
    "POST",
    `/namespaces/${first.id}/plugin-releases/preview`,
    {
      body: { archiveBase64 },
    },
  );
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  for (const namespace of [first, second]) {
    const published = await controller.request(
      "POST",
      `/namespaces/${namespace.id}/plugin-releases`,
      {
        body: {
          archiveBase64,
          digest: preview.data.digest,
          archiveSha256: preview.data.archiveSha256,
        },
      },
    );
    assert.equal(published.status, 200, JSON.stringify(published.body));
  }
  const release = (namespaceId) =>
    controller.fixture.platformState.read((view) =>
      view.pluginReleases.find(namespaceId, preview.data.digest),
    );
  assert.equal((await controller.request("DELETE", `/namespaces/${first.id}`)).status, 202);
  // The release remains available until Compute confirms teardown. The Namespace tombstone
  // and audit persist afterward, but code archives belong only to the deleted Namespace.
  assert.ok(await release(first.id));
  await controller.fixture.controller.handleNamespaceLifecycle(
    controller.fixture.principal.id,
    first.id,
    "deleted",
  );
  assert.equal(await release(first.id), undefined);
  assert.ok(await release(second.id));
});

registerOpenClawPluginPolicyCases(configuredController);

registerCodexPluginApproversCase(configuredController);

registerPluginAuthorizationCase(configuredController);

async function assertNoAgentsInNamespace(fixture, namespaceId, message) {
  const agents = await fixture.platformState.read((view) => view.agents.listAgents(namespaceId));
  assert.deepEqual(agents, [], message);
}

const qualifiedGatewayDelivery = (compute, owner) =>
  compute.id === "compute-provisioning-api" && owner.implementation === "occ/token-service";

test("Agent provisioning validates a Configuration Source and a separate Harness Source", async (t) => {
  const model = await modelAdmission(t);
  const computeDriver = createProvisioningCapableComputeDriver();
  const configurationDriver = createProvisioningCapableConfigurationDriver();
  const logLines = [];
  const controller = await configuredController({
    modelOptions: model.options,
    computeDriver,
    configurationDriver,
    gatewayStartupSourceDelivery: qualifiedGatewayDelivery,
    logger: createOccLogger({
      component: "occ-api",
      level: "info",
      destination: jsonLineDestination(logLines),
    }),
  });
  const { fixture } = controller;
  await bootstrap(controller, "Provisioning validation installation");
  const namespace = await createNamespace(controller, "provisioning-validation");

  // Observe successful Configuration writes: unlike Agents, Configurations have no list route.
  const configurationsCreated = [];
  const createConfigurationRecord = configurationDriver.create.bind(configurationDriver);
  configurationDriver.create = async (configuration) => {
    const created = await createConfigurationRecord(configuration);
    if (created.namespaceId === namespace.id) {
      configurationsCreated.push(created.id);
    }
    return created;
  };

  const provisionPath = `/namespaces/${namespace.id}/agents/provision`;
  const provision = (body) => controller.request("POST", provisionPath, { body });

  await fixture.controller.handleNamespaceLifecycle(fixture.principal.id, namespace.id, "ready");
  const modelRef = await createHarnessKey(controller, namespace.id);
  const { source: tool } = await enrollStaticSource(
    controller.fixture,
    namespace.id,
    "tool-api-key",
    `tool-key-${randomUUID()}`,
  );
  const requestBody = ({ configuration, ...overrides } = {}) =>
    provisioningRequestBody(
      modelRef,
      { secretBindings: { TOOL_API_KEY: { source: tool.ref } }, ...configuration },
      overrides,
    );

  const foreignNamespaceId = `ns_${randomUUID()}`;
  const invalidPlans = invalidInlinePlans(requestBody, tool.ref, foreignNamespaceId);
  const state = {
    controller,
    fixture,
    namespace,
    computeDriver,
    configurationDriver,
    logLines,
    configurationsCreated,
    provisionPath,
    provision,
    requestBody,
    invalidPlans,
    linearPluginId,
    diffsPluginId,
    pluginPolicy,
    assertNoAgentsInNamespace,
  };
  await verifyInlineConfigurationRefusals(state);
  // A refusal the caller cannot fix (here the Installation enables dedicated runtime storage
  // without gateway routing) keeps fixed text, since its reason names Installation settings.
  // The API log names it with the request ID for the operator.
  const unrouted = createTestKubernetesComputeDriver("compute-provisioning-unrouted", {
    repositoryCredentials: true,
    routed: false,
  });
  computeDriver.validateAgentProvisioning = (input) => unrouted.validateAgentProvisioning(input);
  const computeRefused = await provision(requestBody());
  assert.equal(computeRefused.status, 409, JSON.stringify(computeRefused.body));
  const refusals = logLines.filter((line) => line.event === "agent_provisioning.compute_refused");
  assert.equal(refusals.length, 1, JSON.stringify(refusals));
  assert.deepEqual(
    {
      severity: refusals[0].severity,
      requestId: refusals[0].requestId,
      reason: refusals[0].reason,
    },
    {
      severity: "WARN",
      requestId: computeRefused.body.meta.requestId,
      reason: DEDICATED_STORAGE_ROUTING_REQUIRED,
    },
  );
  assert.equal(computeRefused.body.error.code, "RESOURCE_CONFLICT");
  assert.equal(
    computeRefused.body.error.message,
    "The Compute Driver cannot provision this execution mode or gateway configuration.",
  );
  // The refusal comes after authorization: a caller who cannot create Agents learns nothing
  // about the Installation's Compute settings.
  fixture.state.restrictions.push({
    id: "deny-provisioning-agent-create",
    namespaceId: namespace.id,
    resourceKind: "agent",
    resourceId: namespace.id,
    action: "create",
    effect: "deny",
  });
  const refusedUnauthorized = await provision(requestBody());
  assert.equal(refusedUnauthorized.status, 403, JSON.stringify(refusedUnauthorized.body));
  // Authorization also precedes OCC's own plan checks. Each body below draws a 400 from
  // an authorized caller; without the grant it is the same 403, so a caller learns nothing about
  // a Namespace they cannot provision in from how the plan is refused.
  const planRefusals = [
    { description: "omitted execution mode", body: requestBody({ executionMode: undefined }) },
    // Provisioning needs dedicated Harness authentication. The rule is about the body, so an
    // authorized caller gets it by name, not a generic "not found" (D547).
    {
      description: "no Harness authentication",
      body: requestBody({ harnessAuth: null }),
      message: "Agent provisioning requires dedicated Harness authentication.",
    },
    {
      description: "runtime Harness authentication",
      body: requestBody({ harnessAuth: { method: "runtime" } }),
      message: "Agent provisioning requires dedicated Harness authentication.",
    },
  ];
  const assertPlanRefusalsDenied = async (grant) => {
    for (const { description, body } of planRefusals) {
      const denied = await provision(body);
      assertApiError(denied, 403, "FORBIDDEN", `${grant}, ${description}`);
    }
  };
  await assertPlanRefusalsDenied("without Agent create");
  fixture.state.restrictions.pop();
  // Installation administer used to be checked only after the plan was validated and stored.
  fixture.state.restrictions.push({
    id: "deny-provisioning-installation-administer",
    resourceKind: "installation",
    action: "administer",
    effect: "deny",
  });
  await assertPlanRefusalsDenied("without Installation administer");
  fixture.state.restrictions.pop();
  for (const { description, body, message } of planRefusals) {
    const refused = await provision(body);
    assert.equal(refused.status, 400, `${description}: ${JSON.stringify(refused.body)}`);
    if (message !== undefined) {
      assert.deepEqual(
        { code: refused.body.error.code, message: refused.body.error.message },
        { code: "INVALID_REQUEST", message },
        description,
      );
    }
  }
  computeDriver.resolveHarnessConfiguration = model.resolveHarnessConfiguration;
  await verifyInlineProvisioningRecovery(state, model.install);
});

registerBootstrapAuthorizationEvidenceCase(createInjectedFixture);

test("OCC development subprocess requires PostgreSQL-backed startup", async (t) => {
  await assertUnsafeStartupRejected(t);
});

test("bodyless OCC routes reject request payloads before IAM or domain side effects", () =>
  runBodylessRoutes({
    configuredController,
    bootstrap,
    createNamespace,
    createAgent,
    missingRevisionId,
  }));

test("API response serializers keep same-$id shared schemas of sibling plugins apart", async () => {
  // The serializer cache keys shared schemas by identity: two plugins that each add a
  // different schema under one $id, with identical route schemas, must not share a build.
  const fixture = await createInjectedFixture();
  const app = fixture.createApp(fixture.principal, createFastifyApp);
  try {
    for (const field of ["first", "second"]) {
      app.register(async (scope) => {
        scope.addSchema({
          $id: "SerializerCacheSibling",
          type: "object",
          properties: { [field]: { type: "string" } },
        });
        scope.get(
          `/serializer-cache/${field}`,
          { schema: { response: { 200: { $ref: "SerializerCacheSibling#" } } } },
          async () => ({ first: "one", second: "two" }),
        );
      });
    }
    for (const [field, value] of [
      ["first", "one"],
      ["second", "two"],
    ]) {
      const response = await app.inject({ method: "GET", url: `/serializer-cache/${field}` });
      assert.equal(response.statusCode, 200, response.body);
      assert.deepEqual(response.json(), { [field]: value });
    }
  } finally {
    await app.close();
  }
});

test("API serializer compiler is the copy Fastify itself loads", () => {
  // apps/controller pins @fastify/fast-json-stringify-compiler for its serializer cache. When
  // a Fastify upgrade moves its own compiler, move the pin with it so one copy serves both.
  const controller = createRequire(new URL("../../apps/controller/package.json", import.meta.url));
  const fastify = createRequire(controller.resolve("fastify"));
  assert.equal(
    realpathSync(controller.resolve("@fastify/fast-json-stringify-compiler")),
    realpathSync(fastify.resolve("@fastify/fast-json-stringify-compiler")),
  );
});

test("OCC isolates Namespace ownership and filters collections by exact IAM grants", () =>
  runNamespaceIsolation({
    configuredController,
    bootstrap,
    createNamespace,
    createAgent,
    missingRevisionId,
  }));

test("two Namespaces become independently ready and deletion tombstones only its exact target", async () => {
  const lifecycle = await prepareNamespaceLifecycle(configuredController);
  const { agentA, firstConfiguration, readyDeployment } = lifecycle;
  assert.equal(readyDeployment.status, 202);
  assert.match(readyDeployment.data.id, identifier("rev"));
  assert.deepEqual(Object.keys(readyDeployment.data).sort(), [
    "agentId",
    "backendId",
    "compute",
    "configuration",
    "configurationGeneration",
    "configurationId",
    "configurationKind",
    "createdAt",
    "credentialSources",
    "development",
    "gatewayManagedMode",
    "harness",
    "harnessAuth",
    "id",
    "namespaceId",
    "revision",
  ]);
  assert.equal(readyDeployment.data.configurationId, firstConfiguration.id);
  assert.equal(readyDeployment.data.configurationKind, "agent");
  assert.equal(readyDeployment.data.configurationGeneration, 1);
  assert.deepEqual(
    readyDeployment.data.configuration,
    admittedConfiguration(servedAs({ model: "first", temperature: "0" }, agentA.data.name), "info"),
  );
  const nextDeployment = await lifecycle.admitSecondRevision();
  assert.deepEqual(
    nextDeployment.data.configuration,
    admittedConfiguration(
      servedAs({ model: "second", temperature: "1" }, agentA.data.name),
      "info",
    ),
  );
  await lifecycle.verifyTombstone(nextDeployment);
});

test("bootstrap, mutations, and denials emit attributable private audit events", async () => {
  const audit = await prepareAuditMutations(configuredController);
  const { fixture, originalIAMDriverId, namespace, agent } = audit;

  const permissions = fixture.state.roles[0].permissions;
  const namespaceCreate = permissions.findIndex(
    (entry) => entry.action === "create" && entry.resourceKind === "namespace",
  );
  permissions.splice(namespaceCreate, 1);
  // Deleting an Agent is destructive and is gated by its own permission rather
  // than riding on update or deploy, so a principal that can change an Agent
  // still cannot tear it down.
  const agentDelete = permissions.findIndex(
    (entry) => entry.action === "delete" && entry.resourceKind === "agent",
  );
  permissions.splice(agentDelete, 1);
  await audit.verifyDeniedRequests(namespace, agent);

  const mutationEvents = fixture.auditSink.events.filter((event) =>
    ["bootstrap", "mutation"].includes(event.kind),
  );
  assert.equal(mutationEvents.length, 5);
  audit.verifyAttributableAudit(originalIAMDriverId, namespace, agent, mutationEvents);
});

registerAuthorizationDecisionCases(configuredController);

registerGatewayAdmissionCases();

registerDeploymentAuthorizationEvidenceCase(configuredController);

test("bootstrap and Namespace creation survive audit failure and still require IAM", async () => {
  const bootstrapFailure = await createInjectedFixture();
  const originalBootstrapAppend = bootstrapFailure.auditSink.append;
  bootstrapFailure.auditSink.append = async () => {
    throw new Error("bootstrap audit unavailable");
  };
  let bootstrapped;
  try {
    bootstrapped = await injectedRequest(bootstrapFailure.app, "POST", "/installation/bootstrap", {
      body: { name: "audit-outage-installation" },
    });
  } finally {
    bootstrapFailure.auditSink.append = originalBootstrapAppend;
  }
  assert.equal(bootstrapped.status, 201);
  const saved = await injectedRequest(bootstrapFailure.app, "GET", "/installation");
  assert.equal(saved.status, 200);
  assert.equal(saved.data.id, bootstrapped.data.id);
  assertOnlyDefaultNamespace(await injectedRequest(bootstrapFailure.app, "GET", "/namespaces"));

  const fixture = await createInjectedFixture();
  await verifyDependencyFailure(fixture, "audit");

  const namespaces = await injectedRequest(fixture.app, "GET", "/namespaces");
  assert.equal(namespaces.status, 200);
  assert.deepEqual(
    namespaces.data.map((item) => item.name).sort(),
    [BOOTSTRAP_DEFAULT_NAMESPACE_NAME, "created-during-outage"].sort(),
  );

  await verifyDependencyFailure(fixture, "iam");

  const stillUnchanged = await injectedRequest(fixture.app, "GET", "/namespaces");
  assert.equal(stillUnchanged.status, 200);
  assert.deepEqual(stillUnchanged.data, namespaces.data);
});

registerSshAdmissionCases();

async function bindSlackDeploymentCredentials(fixture, namespaceId, agent, { app, bot }) {
  await bindHarnessKey(fixture, namespaceId, agent);
  for (const source of [app, bot]) {
    grantAgentSourceOperate(fixture, namespaceId, agent, source.id);
  }
}

test("Agent provisioning and deploy name a refused channel token reference form before Slack validation", async () => {
  // Finding 2506: provisioning ran the Slack Channel Driver's check before the Configuration rules
  // Configuration save applies. That check reads only an env SecretRef, so every refused string
  // form, bound or not, got its generic "Select an environment-backed Secret" answer. These are
  // the bundled Kubernetes Compute's binding rules (OCC applies them by implementation) and the
  // Configuration Drivers' credential slot rule, with both Slack tokens bound.
  const configurationDriver = {
    ...createProvisioningCapableConfigurationDriver(),
    validate: async (configuration) => validateModelCredentialReferences(configuration.values),
  };
  const controller = await configuredController({
    computeDriver: {
      ...createProvisioningCapableComputeDriver(),
      implementation: "occ/kubernetes",
    },
    configurationDriver,
    gatewayStartupSourceDelivery: qualifiedGatewayDelivery,
  });
  await runChannelReferenceRefusals(controller, configurationDriver, assertNoAgentsInNamespace);
});

test("Slack validation rejects swapped credentials and preserves authorization", async () => {
  const controller = await configuredController({
    computeDriver: createProvisioningCapableComputeDriver(),
    configurationDriver: createProvisioningCapableConfigurationDriver(),
    gatewayStartupSourceDelivery: qualifiedGatewayDelivery,
  });
  const { fixture, namespace, base, app, bot, saveConfiguration, createAgent, provision } =
    await createSlackValidationFixture(controller, "slack-admission");
  let calls = 0;
  let response = { ok: true, bot_id: "B123", team_id: "T123" };
  const channel = new SlackChannelDriver(async (url, options) => {
    calls++;
    assert.equal(new URL(url).pathname, "/api/auth.test");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.authorization, "Bearer xoxb-synthetic-bot");
    if (response instanceof Error) {
      throw response;
    }
    return new Response(JSON.stringify(response));
  });
  fixture.controller.installChannelDrivers([{ provider: "slack", driver: channel }]);
  const configuration = slackValidationConfiguration({
    appSource: bot.ref,
    botSource: app.ref,
  });
  // A foreign channel Source is an invalid request, not a scope miss from channel validation.
  const foreignBot = { ...bot.ref, namespaceId: `ns_${randomUUID()}` };
  const foreign = await provision({
    ...configuration,
    secretBindings: {
      ...configuration.secretBindings,
      SLACK_BOT_TOKEN: { source: foreignBot, delivery: { type: "env" } },
    },
  });
  assertApiError(foreign, 400, "INVALID_REQUEST");
  assert.equal(foreign.body.error.message, "Credential Source references cannot cross Namespaces.");
  assert.equal(calls, 0);
  const swapped = await provision(configuration);
  assertApiError(swapped, 400, "CHANNEL_CREDENTIAL_ROLE_MISMATCH");
  assert.equal(swapped.body.error.details[0].path, "/channels/slack/appToken");
  assert.equal(calls, 0);
  await assertNoAgentsInNamespace(fixture, namespace.id);
  configuration.secretBindings.SLACK_APP_TOKEN.source = app.ref;
  const wrongBotRole = await provision(configuration);
  assert.equal(wrongBotRole.body.error.code, "CHANNEL_CREDENTIAL_ROLE_MISMATCH");
  assert.equal(wrongBotRole.body.error.details[0].path, "/channels/slack/botToken");
  assert.equal(calls, 0);
  configuration.secretBindings.SLACK_BOT_TOKEN.source = bot.ref;
  fixture.state.restrictions.push({
    id: "deny-bot",
    namespaceId: namespace.id,
    resourceKind: "credential_source",
    resourceId: bot.id,
    action: "operate",
    effect: "deny",
  });
  assert.equal((await provision(configuration)).status, 403);
  assert.equal(calls, 0);
  fixture.state.restrictions.pop();
  response = new Error("xoxb-sensitive-provider-error");
  const unavailable = await provision(configuration);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error.code, "CHANNEL_CREDENTIAL_UNAVAILABLE");
  assert.equal(unavailable.body.error.details[0].path, "/channels/slack/botToken");
  assert.doesNotMatch(JSON.stringify(unavailable.body), /xoxb|sensitive/);
  response = { ok: false, error: "invalid_auth" };
  assert.equal(
    (await provision(configuration)).body.error.code,
    "CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED",
  );
  response = { ok: true, bot_id: "B123", team_id: "T123" };
  // The in-memory fixture deliberately has no durable work queue. Reaching its
  // error proves credentials passed without substituting for the durable worker test.
  assert.equal((await provision(configuration)).body.error.code, "DEPENDENCY_UNAVAILABLE");
  const enterprise = {
    ok: true,
    bot_id: "B123",
    is_enterprise_install: true,
    enterprise_id: "E123",
  };
  response = { ...enterprise, team_id: enterprise.enterprise_id };
  assert.equal((await provision(configuration)).body.error.code, "DEPENDENCY_UNAVAILABLE");
  const config = await saveConfiguration(configuration);
  const agent = await createAgent("slack-agent", config.id);
  await bindSlackDeploymentCredentials(fixture, namespace.id, agent, { app, bot });
  response = { ok: false, error: "invalid_auth" };
  const deploy = await controller.request("POST", `${base}/agents/${agent.id}/deploy`, {
    body: { development: true },
  });
  assert.equal(deploy.status, 400, JSON.stringify(deploy.body));
  assert.equal(deploy.body.error.details[0].path, "/channels/slack/botToken");
  response = enterprise;
  const good = await controller.request("POST", `${base}/agents/${agent.id}/deploy`, {
    body: { development: true },
  });
  assert.equal(good.status, 202, JSON.stringify(good.body));
  response = { ...enterprise, enterprise_id: "invalid", team_id: "T123" };
  assert.equal((await provision(configuration)).body.error.code, "CHANNEL_CREDENTIAL_UNAVAILABLE");
  response = enterprise;
  // Named accounts do not hide the top-level tokens: OpenClaw starts them as the
  // implicit default account, so they need Source bindings too.
  const namedAccounts = structuredClone(configuration);
  namedAccounts.values.channels.slack.appToken = "xapp-plaintext-default";
  namedAccounts.values.channels.slack.botToken = "xoxb-plaintext-default";
  namedAccounts.values.channels.slack.accounts = {
    work: {
      appToken: { source: "env", provider: "default", id: "SLACK_WORK_APP_TOKEN" },
      botToken: { source: "env", provider: "default", id: "SLACK_WORK_BOT_TOKEN" },
    },
  };
  // OpenClaw also reads SLACK_BOT_TOKEN/SLACK_APP_TOKEN from the environment for the
  // implicit account, so the named account uses other names.
  namedAccounts.secretBindings = {
    SLACK_WORK_APP_TOKEN: { source: app.ref, delivery: { type: "env" } },
    SLACK_WORK_BOT_TOKEN: { source: bot.ref, delivery: { type: "env" } },
  };
  const plaintextDefault = await provision(namedAccounts);
  assertApiError(plaintextDefault, 400, "CHANNEL_CREDENTIAL_BINDING_REQUIRED");
  assert.equal(plaintextDefault.body.error.details[0].path, "/channels/slack/appToken");
  // An account named "default" replaces the implicit one and inherits the top level.
  namedAccounts.values.channels.slack.accounts.default = {};
  const explicitDefault = await provision(namedAccounts);
  assert.equal(explicitDefault.status, 400, JSON.stringify(explicitDefault.body));
  assert.equal(
    explicitDefault.body.error.details[0].path,
    "/channels/slack/accounts/default/appToken",
  );
  delete namedAccounts.values.channels.slack.accounts.default;
  delete namedAccounts.values.channels.slack.appToken;
  delete namedAccounts.values.channels.slack.botToken;
  assert.equal((await provision(namedAccounts)).body.error.code, "DEPENDENCY_UNAVAILABLE");
  const beforeDisabled = calls;
  configuration.values.channels.slack.enabled = false;
  configuration.secretBindings = {};
  const disabled = await provision(configuration);
  assert.equal(disabled.body.error.code, "DEPENDENCY_UNAVAILABLE");
  assert.equal(calls, beforeDisabled);
});

test("Slack validation reads a whole ${NAME} token as the env SecretRef it binds", async () => {
  const controller = await configuredController({
    computeDriver: createProvisioningCapableComputeDriver(),
    configurationDriver: createProvisioningCapableConfigurationDriver(),
    gatewayStartupSourceDelivery: qualifiedGatewayDelivery,
  });
  const { fixture, namespace, base, app, bot, saveConfiguration, createAgent, provision } =
    await createSlackValidationFixture(controller, "slack-whole-reference");
  const tokens = [];
  const channel = new SlackChannelDriver(async (url, options) => {
    assert.equal(new URL(url).pathname, "/api/auth.test");
    tokens.push(options.headers.authorization);
    return new Response(JSON.stringify({ ok: true, bot_id: "B123", team_id: "T123" }));
  });
  fixture.controller.installChannelDrivers([{ provider: "slack", driver: channel }]);
  // Configuration save accepts the whole-reference form and Edit Slack keeps it; OpenClaw reads
  // it as the env SecretRef to that name (finding 2511).
  const configuration = slackValidationConfiguration({
    appSource: app.ref,
    botSource: bot.ref,
    appToken: "${SLACK_APP_TOKEN}",
    botToken: "${SLACK_BOT_TOKEN}",
  });
  // The fixture has no durable work queue: its error means the plan passed channel validation,
  // which sent the bound bot token to Slack.
  assert.equal((await provision(configuration)).body.error.code, "DEPENDENCY_UNAVAILABLE");
  assert.deepEqual(tokens, ["Bearer xoxb-synthetic-bot"]);

  // The name still needs a binding: an unbound one is refused before Slack is called.
  const unbound = structuredClone(configuration);
  delete unbound.secretBindings.SLACK_BOT_TOKEN;
  const refused = await provision(unbound);
  assertApiError(refused, 400, "CHANNEL_CREDENTIAL_BINDING_REQUIRED");
  assert.equal(refused.body.error.details[0].path, "/channels/slack/botToken");
  assert.equal(tokens.length, 1);

  // Deployment of a saved Configuration applies the same rule.
  const config = await saveConfiguration(configuration);
  assert.equal(config.values.channels.slack.botToken, "${SLACK_BOT_TOKEN}");
  const agent = await createAgent("slack-whole-reference", config.id);
  await bindSlackDeploymentCredentials(fixture, namespace.id, agent, { app, bot });
  const deploy = await controller.request("POST", `${base}/agents/${agent.id}/deploy`, {
    body: { development: true },
  });
  assert.equal(deploy.status, 202, JSON.stringify(deploy.body));
  assert.deepEqual(tokens, ["Bearer xoxb-synthetic-bot", "Bearer xoxb-synthetic-bot"]);
});

test("Slack activation without managed egress fails before provider transport", async () => {
  const controller = await configuredController({
    computeDriver: createProvisioningCapableComputeDriver(),
    configurationDriver: createProvisioningCapableConfigurationDriver(),
    gatewayStartupSourceDelivery: qualifiedGatewayDelivery,
  });
  const { fixture, namespace, base, app, bot, saveConfiguration, createAgent, provision } =
    await createSlackValidationFixture(controller, "slack-no-route");
  // Managed routing is a precondition even if another API egress grant could
  // reach Slack. Admission must not probe a direct-internet fallback.
  let calls = 0;
  const channel = new SlackChannelDriver(
    async () => {
      calls++;
      throw new Error("Unexpected provider transport without managed routing");
    },
    undefined,
    { expectProxy: true },
  );
  fixture.controller.installChannelDrivers([{ provider: "slack", driver: channel }]);
  const configuration = slackValidationConfiguration({
    appSource: app.ref,
    botSource: app.ref,
    appToken: "${SLACK_APP_TOKEN}",
    botToken: "${SLACK_BOT_TOKEN}",
  });
  const noRoute = SLACK_ROUTE_NOT_CONFIGURED;
  configuration.secretBindings.SLACK_BOT_TOKEN.source = bot.ref;
  const refused = await provision(configuration);
  assertApiError(refused, 409, "RESOURCE_CONFLICT");
  assert.equal(refused.body.error.message, noRoute);
  assert.doesNotMatch(JSON.stringify(refused.body), /xoxb-synthetic|xapp-synthetic/);
  assert.equal(calls, 0);
  await assertNoAgentsInNamespace(fixture, namespace.id);

  // Deployment of a saved Agent gets the same answer.
  const config = await saveConfiguration(configuration);
  const agent = await createAgent("slack-no-route", config.id);
  await bindSlackDeploymentCredentials(fixture, namespace.id, agent, { app, bot });
  const deploy = await controller.request("POST", `${base}/agents/${agent.id}/deploy`, {
    body: { development: true },
  });
  assertApiError(deploy, 409, "RESOURCE_CONFLICT");
  assert.equal(deploy.body.error.message, noRoute);
  assert.equal(calls, 0);
});

test("saved-Agent discovery offers managed packages only where Agent save admits them", async () => {
  // Finding 2787: the Plugin Driver's catalog takes no Agent, so OCC checks each entry against
  // the Agent's Harness and the Installation's Compute, as Agent save does.
  const sandbox = {
    id: "sandbox-native",
    capability: "sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    implementation: "test-native-sandbox",
    facets: ["networking", "filesystem", "process"],
    async provisionHarness() {},
    async cleanup() {},
  };
  const kubernetes = createTestKubernetesComputeDriver("compute-google-discovery", {
    sandboxDriver: sandbox,
  });
  const controller = await configuredController({ computeDriver: kubernetes });
  await bootstrap(controller);
  const namespace = await createNamespace(controller, "google-package-discovery");
  const configuration = await createConfiguration(
    controller,
    namespace.id,
    createHarnessConfiguration("openclaw", "gpt-5.1"),
  );
  const driver = new OCCPluginDriver();
  controller.fixture.controller.registerDriver(driver);
  controller.fixture.controller.selectDriver("plugin", driver.id);
  const packageId = "occ-plugin:slack@1.0.0";
  const created = await controller.request("POST", `/namespaces/${namespace.id}/agents`, {
    body: {
      name: "Discovery Agent",
      executionMode: "dedicated",
      configurationId: configuration.id,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const path = `/namespaces/${namespace.id}/agents/${created.data.id}`;
  // Each step compares discovery with what saving the package on this Agent returns.
  const discoverAndSave = async () => {
    const catalog = await controller.request("POST", `${path}/plugins`, { body: {} });

    const details = await controller.request("POST", `${path}/plugins/details`, {
      body: { pluginId: packageId },
    });
    const save = await controller.request("PATCH", path, {
      body: { configurationId: configuration.id, plugins: { [packageId]: { enabled: true } } },
    });
    return { catalog, details, save };
  };

  // A dedicated OpenClaw Agent on Kubernetes Compute is offered the package and may save it.
  const offered = await discoverAndSave();
  assert.equal(offered.catalog.status, 200);
  assert.deepEqual(
    offered.catalog.data.plugins.map((entry) => entry.id),
    ["occ-plugin:google@1.1.0", packageId],
  );
  assert.equal(offered.details.status, 200, JSON.stringify(offered.details.body));
  assert.equal(offered.details.data.id, packageId);
  assert.equal(offered.save.status, 200, JSON.stringify(offered.save.body));
  // Finding 2790: an ID the catalog does not offer is the caller's error, not a catalog
  // failure to retry. The unversioned package ID names its versioned one.
  for (const [pluginId, advice] of [
    ["occ-plugin:google", "Use occ-plugin:google@1.1.0."],
    [
      "occ-plugin:nope@1.0.0",
      "Check each plugin ID and its Driver prefix against the catalog for the Agent's Harness.",
    ],
  ]) {
    const unknown = await controller.request("POST", `${path}/plugins/details`, {
      body: { pluginId },
    });
    assertApiError(unknown, 400, "INVALID_REQUEST");
    assert.equal(
      unknown.body.error.message,
      `A plugin selection names a plugin that the selected Plugin Driver (occ-plugin) does not offer: ${pluginId}. ${advice}`,
    );
    assert.equal(unknown.body.error.details, undefined);
  }
  // Request text outside the plugin ID shape is never echoed into the refusal.
  const unshaped = await controller.request("POST", `${path}/plugins/details`, {
    body: { pluginId: "occ-plugin:google\u202e@1.0.0" },
  });
  assertApiError(unshaped, 400, "INVALID_REQUEST");
  assert.match(unshaped.body.error.message, /\(occ-plugin\) does not offer\. Check each plugin ID/);
  const cleared = await controller.request("PATCH", path, {
    body: { configurationId: configuration.id, plugins: {} },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));

  // The same Agent on the Codex Harness: save refuses the package, so discovery hides it.
  const codex = await controller.request(
    "PATCH",
    `/namespaces/${namespace.id}/configurations/${configuration.id}`,
    { body: { values: createHarnessConfiguration("codex", "gpt-5.1") } },
  );
  assert.equal(codex.status, 200, JSON.stringify(codex.body));
  const codexOffer = await discoverAndSave();
  assertApiError(codexOffer.catalog, 501, "NOT_IMPLEMENTED");
  assertApiError(codexOffer.details, 501, "NOT_IMPLEMENTED");
  assertApiError(codexOffer.save, 400, "INVALID_REQUEST");
  assert.match(
    codexOffer.save.body.error.message,
    /No Plugin Driver is enabled for the codex Harness/,
  );

  // Back on OpenClaw, Compute that cannot deliver the package refuses it the same way.
  const openclaw = await controller.request(
    "PATCH",
    `/namespaces/${namespace.id}/configurations/${configuration.id}`,
    { body: { values: createHarnessConfiguration("openclaw", "gpt-5.1") } },
  );
  assert.equal(openclaw.status, 200, JSON.stringify(openclaw.body));
  const unsupportedCompute = createReadyComputeDriver("compute-without-package-discovery", {
    validateHarnessAuth() {},
    async stopRevision() {},
  });
  for (const replacement of [sandbox, unsupportedCompute]) {
    controller.fixture.controller.registerDriver(replacement);
    controller.fixture.controller.selectDriver(replacement.capability, replacement.id);
  }
  const computeOffer = await discoverAndSave();
  assert.equal(computeOffer.catalog.status, 200);
  assert.deepEqual(computeOffer.catalog.data.plugins, []);
  assertApiError(computeOffer.save, 400, "INVALID_REQUEST");
  assert.equal(computeOffer.save.body.error.message, "Slack requires Kubernetes Compute.");
  assertApiError(computeOffer.details, 400, "INVALID_REQUEST");
  assert.equal(computeOffer.details.body.error.message, computeOffer.save.body.error.message);
});

test("ordinary deployment admits only the Configuration and Drivers whose channels were validated", async (t) => {
  await firstDeploymentCases.runOrdinaryChannelAdmission(t);
});
