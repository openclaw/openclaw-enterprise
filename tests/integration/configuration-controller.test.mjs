import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { registerConfigurationChannelCredentialCases } from "./configuration-channel-credential-cases.ts";
import { registerConfigurationSizeAdmissionCases } from "./configuration-size-admission-cases.ts";
import { registerConfigurationCredentialSaveCases } from "./configuration-credential-save-cases.ts";
import {
  registerConfigurationModelPolicyCases,
  registerConfigurationStoredCompatibilityCases,
} from "./configuration-stored-compatibility-cases.ts";
import { checkConfigurationGatewayTrustedProxyCases } from "./configuration-gateway-trusted-proxy-cases.ts";
import {
  registerConfigurationCrudCases,
  registerConfigurationOwnershipCases,
  registerFilesystemConfigurationCredentialCase,
} from "./configuration-http-lifecycle-cases.ts";
import { FilesystemConfigurationDriver } from "../../apps/controller/src/drivers/configuration/filesystem/index.ts";
import { KubernetesConfigurationDriver } from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import { DockerComputeDriver } from "../../apps/controller/src/drivers/compute/docker/index.ts";
import { SshComputeDriver } from "../../apps/controller/src/drivers/compute/ssh/index.ts";
import test from "node:test";
import { resolveApprovedHarness as resolveApprovedDevelopmentHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { createControllerApp } from "../../apps/controller/src/index.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { renderPresetTemplate } from "../../packages/contracts/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import { InMemoryPlatformState, OpenClawController } from "../../packages/occ/src/index.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { presetVariableTemplate } from "../helpers/configuration-preset-template.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { ensureStaticTokenService } from "../helpers/static-token-service.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import {
  authenticatedHeaders,
  createTestAuthPrincipal,
  signInToControllerApp,
} from "../helpers/auth-session.ts";
import { bindRole } from "../helpers/iam-grants.ts";
import { assertSameAnswer } from "../helpers/refusal-answers.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import {
  unreadablePluginSecretRefusal,
  appServerUnreadablePluginSecretRefusal,
  unreadableGatewayPasswordRefusal,
  invalidSecretProviderDefaultsRefusal,
} from "../helpers/refusal-credential-diagnostics.ts";
import {
  catalogRowNoModel,
  catalogRowUnselected,
  referenceFormRefusal,
  dedicatedCodexVariableRefusal,
  unboundPluginSecretRefusal,
  unboundReferenceRefusal,
  unreadableSlackTokenRefusal,
  unsubstitutedFallbackRefusal,
  unsubstitutedReferenceRefusal,
  codexApiKeyRefusal,
  codexPluginRefusal,
  KUBERNETES_GATEWAY_PASSWORD_REFUSAL,
  KUBERNETES_WORKSPACE_NODE_PASSWORD_REFUSAL,
  kubernetesWorkspaceNodePasswordRefusal,
  pluginPolicyListRefusal,
  runtimeIdRequired,
  unsupportedChannelRefusal,
} from "../helpers/refusal-text.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import {
  OPENCLAW_SANDBOX_SETTINGS,
  openClawSandboxRefusal,
  withSetting,
} from "../helpers/admitted-configuration.ts";
import { importConsoleModule } from "../helpers/console-browser-module.ts";

function createConfigurationBackend() {
  // This deliberately simple substrate exercises the real Fastify, IAM, OCC, and audit paths.
  // Kubernetes transport and ConfigMap ownership are verified by the actual Driver's own tests.
  /** @type {Map<string, import("../../packages/contracts/src/index.ts").Configuration>} */
  const configurations = new Map();
  /** @param {import("../../packages/contracts/src/index.ts").ConfigurationReference} reference */
  const key = ({ namespaceId, id }) => `${namespaceId}/${id}`;
  return {
    id: "configuration-integration",
    capability: /** @type {const} */ ("configuration"),
    implementation: "integration-memory-substrate",
    /** @param {import("../../packages/contracts/src/index.ts").Configuration} configuration */
    async create(configuration) {
      configurations.set(key(configuration), structuredClone(configuration));
      return configuration;
    },
    /** @param {import("../../packages/contracts/src/index.ts").ConfigurationReference} reference */
    async read(reference) {
      return configurations.get(key(reference));
    },
    /** @param {import("../../packages/contracts/src/index.ts").Configuration} configuration */
    async update(configuration) {
      configurations.set(key(configuration), structuredClone(configuration));
      return configuration;
    },
    /** @param {import("../../packages/contracts/src/index.ts").ConfigurationReference} reference */
    async delete(reference) {
      configurations.delete(key(reference));
    },
    async validate() {},
    // Preset saves need a Driver that checks values; the OCC and Compute rules run before it.
    async validateValues() {},
    storedConfigurations() {
      return [...configurations.values()].map((configuration) => structuredClone(configuration));
    },
  };
}

// Building a controller app and signing in to it cost more than most cases, so the cases share
// one administrator and one session, and one app per Driver shape: with or without a Compute
// Driver and a Configuration Driver. Cases run one at a time. Each gets a new Namespace and its
// own Drivers, audit sink and IAM grants: the app's Drivers and sink forward to the running
// case's. A forwarding Driver keeps one identity, because OCC rechecks it on every selection,
// so a case Driver's own id and implementation never reach OCC.
const running = {};
const apps = new Map();
let administrator;
let session;

function forwarder(identity, target) {
  return new Proxy(identity, {
    get(pinned, key) {
      if (Object.hasOwn(pinned, key)) {
        return pinned[key];
      }
      const value = target()[key];
      return typeof value === "function" ? value.bind(target()) : value;
    },
    has: (pinned, key) => Object.hasOwn(pinned, key) || key in target(),
  });
}

async function sharedApp(
  withCompute,
  withConfiguration,
  computeImplementation,
  recordOperations = false,
) {
  const authFixture = await (administrator ??= createTestAuthPrincipal({
    name: "Configuration Integration Administrator",
  }));
  const principal = authFixture.seed.principal;
  const identities = [];
  const roles = [];
  const bindings = [];
  const iam = new NativeIAMDriver({
    loadNativeIAMState: async () => ({
      identities,
      groups: [],
      memberships: [],
      roles,
      bindings,
      restrictions: [],
    }),
  });
  const auditSink = forwarder({}, () => running.auditSink);
  const platformState = new InMemoryPlatformState({ auditSink });
  let controller;
  const app = createControllerApp({
    createController(installation) {
      controller = new OpenClawController(installation, {
        state: platformState,
        recordOperations,
        gatewayStartupSourceDelivery: (compute, owner) =>
          compute.id === "compute-configuration-integration" &&
          owner.implementation === "occ/token-service",
      });
      return controller;
    },
    iamDriver: iam,
    secretDriver: createTestSecretDriver(),
    ...(withConfiguration
      ? {
          configurationDriver: forwarder(
            {
              id: "configuration-integration",
              capability: "configuration",
              implementation: "integration-memory-substrate",
            },
            () => running.configurationDriver,
          ),
        }
      : {}),
    ...(withCompute
      ? {
          computeDriver: forwarder(
            {
              id: "compute-configuration-integration",
              capability: "compute",
              implementation: computeImplementation,
            },
            () => running.computeDriver,
          ),
        }
      : {}),
    resolveHarness: resolveApprovedDevelopmentHarness,
    auditSink,
    development: {
      enabled: true,
      browserOrigin: "https://console.oce.localhost",
      issuer: principal.issuer,
      subject: principal.subject,
      principalId: principal.id,
      installationId: authFixture.installationId,
    },
    auth: authFixture.auth,
  });
  // Each case starts from the administrator's grants alone, or the permissions it names.
  const grant = (permissions = authFixture.seed.roles[0].permissions) => {
    identities.splice(0, Infinity, principal);
    roles.splice(0, Infinity, { id: "role-configuration-integration", permissions });
    bindings.splice(0, Infinity, {
      id: "binding-configuration-integration",
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: "role-configuration-integration",
    });
  };
  grant();
  session ??= await signInToControllerApp(app, authFixture);
  app.defaultSession = session;
  const installed = await request(app, "POST", "/installation/bootstrap", {
    body: { name: "Configuration integration" },
  });
  assert.equal(installed.status, 201);
  return { app, principal, identities, roles, bindings, controller, platformState, grant };
}

let namespaces = 0;

/**
 * @param {{
 *   permissions?: import("../../packages/contracts/src/index.ts").Permission[],
 *   configurationDriver?: import("./configuration-size-admission-cases.ts").ConfigurationFixtureDriver | null,
 *   computeDriver?: import("../../packages/contracts/src/index.ts").ComputeDriver,
 *   computeImplementation?: string,
 *   auditSink?: import("../../packages/audit/src/index.ts").AuditSink,
 *   recordOperations?: boolean,
 * }} [options]
 */
async function fixture({
  permissions,
  configurationDriver = createConfigurationBackend(),
  computeDriver,
  // The Compute identity OCC sees. OCC applies the bundled Kubernetes Compute's channel binding
  // rule only for its implementations (finding 2319).
  computeImplementation = "integration-compute-substrate",
  auditSink = new InMemoryAuditSink(),
  recordOperations = false,
} = {}) {
  Object.assign(running, { configurationDriver, computeDriver, auditSink });
  const shape = `${computeDriver !== undefined}/${configurationDriver !== null}/${computeImplementation}/${recordOperations}`;
  if (!apps.has(shape)) {
    apps.set(
      shape,
      sharedApp(
        computeDriver !== undefined,
        configurationDriver !== null,
        computeImplementation,
        recordOperations,
      ),
    );
  }
  const { grant, ...context } = await apps.get(shape);
  grant(permissions);
  namespaces += 1;
  const namespace = await request(context.app, "POST", "/namespaces", {
    body: { name: `Configuration tenant ${namespaces}` },
  });
  assert.equal(namespace.status, 201);
  return {
    ...context,
    auditSink,
    configurationDriver,
    namespace: namespace.body.data,
    collection: `/namespaces/${namespace.body.data.id}/configurations`,
    presets: `/namespaces/${namespace.body.data.id}/presets`,
  };
}

// A ready Namespace on the Filesystem Configuration Driver, for Configuration and Preset saves.
// The default Compute, like Docker Compute, runs no Configuration rules of its own.
async function saveFixture(t, computeDriver = createReadyComputeDriver("compute-save-rules")) {
  const root = await temporaryDirectory(t, "occ-save-rules-");
  const configurationDriver = new FilesystemConfigurationDriver(root);
  const context = await fixture({ configurationDriver, computeDriver });
  const { id } = context.namespace;
  await context.controller.transact((state) =>
    state.namespaces.transitionNamespaceStatus(id, "provisioning", "ready"),
  );
  return {
    ...context,
    root,
    stored: async () => {
      const entries = await readdir(root);
      return entries.includes(id) ? readdir(join(root, id)) : [];
    },
  };
}

/**
 * @param {import("../../apps/controller/src/index.ts").ControllerApp & {
 *   defaultSession?: Awaited<ReturnType<typeof signInToControllerApp>>,
 * }} app
 * @param {string} method
 * @param {string} pathname
 * @param {{
 *   body?: unknown,
 *   authorization?: boolean,
 *   session?: Awaited<ReturnType<typeof signInToControllerApp>>,
 * }} [options]
 */
async function request(
  app,
  method,
  pathname,
  { body, authorization = true, session = app.defaultSession } = {},
) {
  const headers = authorization ? authenticatedHeaders(session) : {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const response = await app.fetch(
    new Request(`https://console.oce.localhost${pathname}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return {
    status: response.status,
    body: response.status === 204 ? undefined : await response.json(),
  };
}

async function createAgentConfiguration(context, values, label) {
  const created = await request(context.app, "POST", context.collection, {
    body: { kind: "agent", values },
  });
  assert.equal(
    created.status,
    201,
    label === undefined
      ? JSON.stringify(created.body)
      : `${label}: ${JSON.stringify(created.body)}`,
  );
  return created;
}

async function createSavedConfiguration(context, values) {
  const created = await createAgentConfiguration(context, values);
  return { created, item: `${context.collection}/${created.body.data.id}` };
}

function createOpenClawConfiguration() {
  return {
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          apiKey: { source: "store", provider: "teamstore", id: "OPENAI_API_KEY" },
          headers: { "X-Request-Id": "request-123" },
        },
      },
    },
    secrets: {
      providers: { teamstore: { source: "store" } },
      defaults: { store: "teamstore" },
      credential_proxy: { enabled: true },
    },
    agents: { defaults: { sandbox: { mode: "off", scope: "agent" } } },
    plugins: {
      entries: {
        knowledge: {
          enabled: true,
          config: {
            thresholds: [0, 1.25, null],
            labels: ["search", "lookup"],
            fallback: null,
            note: "Bearer documentation-example",
            target: { provider: "openai", id: "gpt-5" },
          },
        },
      },
    },
  };
}

// A model and runtime selection, so deployment reaches the Configuration rules.
const runtimeDefaults = {
  model: "openai/gpt-4.1",
  models: { "openai/gpt-4.1": { agentRuntime: { id: "openclaw" } } },
};
const runtimeSelected = { agents: { defaults: runtimeDefaults } };

const configurationRules = [
  "validateConfiguration",
  "validateHarnessAuth",
  "validateGatewaySettings",
];

// A Compute Driver that runs the named real Kubernetes Compute admission rules, as production
// admission does.
const kubernetesRules = (id, ...rules) => kubernetesRulesOn(id, {}, ...rules);

// kubernetesRules on a Kubernetes Compute built with createTestKubernetesComputeDriver `options`.
function kubernetesRulesOn(id, options, ...rules) {
  const kubernetes = createTestKubernetesComputeDriver(id, options);
  return createReadyComputeDriver(id, {
    implementation: "integration-compute-substrate",
    ...Object.fromEntries(rules.map((rule) => [rule, (...args) => kubernetes[rule](...args)])),
  });
}

// Use a fresh in-memory Configuration store with the named Kubernetes Compute admission rules.
function kubernetesRuleFixture(id, ...rules) {
  const configurationDriver = createConfigurationBackend();
  return fixture({ configurationDriver, computeDriver: kubernetesRules(id, ...rules) });
}

// Readies the Namespace and binds the Agent's Harness authentication to a new Source, so
// deployment admission reaches the Configuration.
async function readyAgent(context, namespace, agentId, configurationId, secretName) {
  await context.controller.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  await ensureStaticTokenService(context.controller, context.platformState);
  const created = await request(
    context.app,
    "POST",
    `/namespaces/${namespace.id}/credential-sources`,
    {
      body: { name: secretName, type: "static", secret: "synthetic-configuration-key" },
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const sourceId = created.body.data.id;
  const admittedAgent = await context.controller.updateAgent(context.principal.id, {
    namespaceId: namespace.id,
    agentId,
    configurationId,
    harnessAuth: { method: "credential_source", sourceId },
    credentialSources: [{ sourceId }],
  });
  context.identities.push({
    kind: "service_principal",
    id: admittedAgent.servicePrincipalId,
    namespaceId: namespace.id,
    agentId: admittedAgent.id,
  });
  if (!context.roles.some(({ id }) => id === "model-consumer")) {
    context.roles.push({
      id: "model-consumer",
      permissions: [{ action: "operate", resourceKind: "credential_source" }],
    });
  }
  // One binding per Agent, so a second Agent in the fixture gets its own grant.
  bindRole(context, admittedAgent.servicePrincipalId, {
    id: `model-consumer-${admittedAgent.id}`,
    roleId: "model-consumer",
    namespaceId: namespace.id,
    resource: { kind: "credential_source", id: sourceId },
  });
}

// Creates a Configuration with `values` and a ready Agent that uses it.
async function deployableAgent(context, namespace, { values, name, secretName, executionMode }) {
  const collection = `/namespaces/${namespace.id}/configurations`;
  const created = await request(context.app, "POST", collection, {
    body: { kind: "agent", values },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const configurationId = created.body.data.id;
  const agent = await request(context.app, "POST", `/namespaces/${namespace.id}/agents`, {
    body: { name, configurationId, ...(executionMode === undefined ? {} : { executionMode }) },
  });
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  await readyAgent(context, namespace, agent.body.data.id, configurationId, secretName);
  return {
    created,
    configurationId,
    item: `${collection}/${configurationId}`,
    agentPath: `/namespaces/${namespace.id}/agents/${agent.body.data.id}`,
  };
}

// A ready Agent whose Configuration holds `valid`, with the Driver that stores it, for
// refusedAtSaveAndDeploy.
async function storedRowAgent(context, valid, { name, secretName, executionMode }) {
  const agent = await deployableAgent(context, context.namespace, {
    values: valid,
    name,
    secretName,
    executionMode,
  });
  return { ...agent, configurationDriver: context.configurationDriver, valid };
}

// A fresh rule-backed fixture with a ready Agent whose stored Configuration selects a runtime.
async function storedConfigurationFixture(computeId, { name, secretName }) {
  const context = await kubernetesRuleFixture(computeId, ...configurationRules);
  const agent = await storedRowAgent(context, runtimeSelected, { name, secretName });
  return { context, agent };
}

// Writes a row past OCC, as an older release's create would have stored it.
async function writePastOcc(configurationDriver, configurationId, values) {
  const stored = configurationDriver
    .storedConfigurations()
    .find(({ id }) => id === configurationId);
  await configurationDriver.update({ ...stored, values });
}

// Agent save of `agent` with `configurationId`, which checks the Configuration it selects.
const agentSave = (context, agent, configurationId = agent.configurationId) =>
  request(context.app, "PATCH", agent.agentPath, { body: { configurationId } });

// A row an older release stored with `values` under a storedRowAgent: Agent save refuses it with
// `message`, before any deployment.
async function refusedAtAgentSave(context, agent, values, message, label = "Agent save") {
  await writePastOcc(agent.configurationDriver, agent.configurationId, values);
  assertRefused(await agentSave(context, agent), message, { label });
}

// An update of the Configuration at `item` to `values` saves and stores them as sent.
async function updateSaved(context, item, values, label) {
  const saved = await request(context.app, "PATCH", item, { body: { values } });
  const prefix = label === undefined ? "" : `${label}: `;
  assert.equal(saved.status, 200, `${prefix}${JSON.stringify(saved.body)}`);
  assert.deepEqual(saved.body.data.values, values, label);
  return saved;
}

// Deployment of the Agent at `agentPath` is admitted.
async function deployAccepted(context, agentPath, label) {
  const deployed = await request(context.app, "POST", `${agentPath}/deploy`, {
    body: { development: true },
  });
  const prefix = label === undefined ? "" : `${label}: `;
  assert.equal(deployed.status, 202, `${prefix}${JSON.stringify(deployed.body)}`);
  return deployed;
}

async function readConfiguration(context, item, label) {
  const read = await request(context.app, "GET", item);
  assert.equal(read.status, 200, label ?? `GET ${item}`);
  return read.body.data;
}

// Seed a document accepted by an older release without changing its current generation.
// The operator must be able to read the exact values to repair them. Do not print credentials.
async function seedAndReadStoredConfiguration(context, path, item, values, label) {
  const current = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...current, values }));
  const read = await readConfiguration(context, item, label);
  assert.ok(isDeepStrictEqual(read.values, values), label ?? "Expected the stored values");
}

// Each scenario expects the complete list of visible revisions on the first page.
async function assertRevisionIds(context, agentPath, expectedIds, label) {
  const { status, body } = await request(context.app, "GET", `${agentPath}/revisions`);
  assert.equal(status, 200, label);
  assert.ok(Array.isArray(body.data), label);
  assert.equal(body.meta.nextCursor, null, label);
  for (const id of expectedIds) {
    assert.ok(typeof id === "string" && id.length > 0, "Expected an admitted revision ID");
  }
  assert.deepEqual(
    body.data.map(({ id }) => id),
    expectedIds,
    label,
  );
  return body.data;
}

// Creates the Configuration a launch of the Preset `template` with `inputs` renders, as the
// Console does.
const launchPreset = (context, template, inputs) =>
  request(context.app, "POST", context.collection, {
    body: { kind: "agent", ...renderPresetTemplate(template, inputs).configuration },
  });

// The refusal texts the save rules name a field or setting with.
const setting = (path, requirement) => `Configuration setting ${path} ${requirement}.`;
// A Slack token SecretRef the Slack Channel Driver cannot read (finding 2514).
const unreadableSlackReference = (path) => unreadableSlackTokenRefusal(path, "secretRef");
const absoluteUrl = (field) =>
  `Configuration field ${field} must be an absolute http or https URL.`;
const modelApi = (field) =>
  `Configuration field ${field} must name a model API the runtime supports, such as openai-responses, openai-completions or anthropic-messages.`;
const userinfo = (field) =>
  `Configuration field ${field} carries a user name or password in the URL. Remove it, or make the whole URL a \${NAME} reference.`;
const inline = (field) =>
  `Configuration field ${field} holds a credential value inline, where a reference is required.`;
const literalKey = (field) =>
  `${inline(field)} Make the value a \${NAME} reference or a SecretRef.`;
const literalModelKey = (field) =>
  `${inline(field)} Save the key as a Credential Source and select it for the Agent's model.`;
const gatewayPassword = `${inline("/gateway/auth/password")} Use the OPENCLAW_GATEWAY_PASSWORD environment reference, whose value the Compute Driver generates, instead.`;
const openaiOnly =
  "must select openai/<model>, the provider of the Agent's Harness authentication binding";
const approvalPolicy = (policy) => ({
  ...runtimeSelected,
  plugins: { entries: { codex: { config: { appServer: { approvalPolicy: policy } } } } },
});
const policyPath = "plugins.entries.codex.config.appServer.approvalPolicy";
const policyEnum = setting(policyPath, 'must be "never", "on-request" or "on-failure"');
const policyRetired = setting(
  policyPath,
  'must not be "untrusted", which the OpenClaw runtime retired: use "on-request"',
);

// The document that holds `value` at the JSON pointer `field`; a segment 0 is a one-item list.
const at = (field, value) =>
  field
    .split("/")
    .slice(1)
    .reduceRight((inner, key) => (key === "0" ? [inner] : { [key]: inner }), value);

const savePreset = (context, template, name = "Refused") =>
  request(context.app, "POST", context.presets, { body: { name, template } });

// A 400 that names `message` and never echoes `sentinel`.
function assertRefused(response, message, { label: detail = "", sentinel } = {}) {
  // Some credential cases use the input itself as the label.
  const label =
    sentinel !== undefined && detail.includes(sentinel) ? "Configuration refusal" : detail;
  assertBadRequest(response, sentinel, label);
  assert.equal(response.body.error.code, "INVALID_REQUEST", label);
  assert.equal(response.body.error.message, message, label);
}

function assertBadRequest(response, sentinel, label = "") {
  // Check for echoes before a failed assertion can print the response.
  const text = JSON.stringify(response.body ?? null);
  if (sentinel !== undefined) {
    assert.ok(!text.includes(sentinel), "Refusal echoed a private fixture value");
  }
  assert.equal(response.status, 400, `${label}: ${text}`);
}

// Every save path that must enforce a rule refuses `values` with the same `message`: Configuration
// create, an update of `item` when given, and a Preset save unless `preset` is false (#2394 and
// #2396 found rules that ran on one path but not another).
async function refusedOnSave(context, values, message, { item, preset = true, sentinel } = {}) {
  const saves = [["POST", context.collection, { kind: "agent", values }]];
  if (item !== undefined) {
    saves.push(["PATCH", item, { values }]);
  }
  if (preset) {
    saves.push([
      "POST",
      context.presets,
      { name: "Refused", template: { configuration: { values } } },
    ]);
  }
  for (const [method, path, body] of saves) {
    const response = await request(context.app, method, path, { body });
    assertRefused(response, message, {
      label:
        sentinel === undefined
          ? `${method} ${path} ${JSON.stringify(values)}`
          : `${method} ${path}`,
      sentinel,
    });
  }
}

// Configuration create stores `values` as sent, and a Preset of `presetValues` saves.
async function acceptedOnSave(context, values, { variables, presetValues = values } = {}) {
  const created = await createAgentConfiguration(context, values);
  assert.deepEqual(created.body.data.values, values);
  const preset = await savePreset(
    context,
    { variables, configuration: { values: presetValues } },
    `Accepted-${created.body.data.id}`,
  );
  assert.equal(preset.status, 201, JSON.stringify(preset.body));
  return created;
}

// No refused save stored a Preset or, on the Filesystem Driver, a Configuration beyond `kept`.
async function assertNothingStored(context, kept = []) {
  assert.deepEqual((await request(context.app, "GET", context.presets)).body.data, []);
  assert.deepEqual(await context.stored(), kept);
}

// Create and update refuse `values` and leave the Agent's Configuration as it was. A row an older
// release stored with them still reads, deployment refuses it with `deploy` (by default the save's
// 400), and an update that keeps them is refused. Then the valid row is stored again.
async function refusedAtSaveAndDeploy(context, agent, values, message, deploy = {}) {
  const { status = 400, message: deployMessage = message } = deploy;
  const label = JSON.stringify(values);
  await refusedOnSave(context, values, message, { item: agent.item, preset: false });
  const unchanged = await readConfiguration(context, agent.item);
  assert.deepEqual(unchanged, agent.created.body.data, label);
  await writePastOcc(agent.configurationDriver, agent.configurationId, values);
  const read = await readConfiguration(context, agent.item);
  assert.deepEqual(read.values, values, label);
  const deployed = await request(context.app, "POST", `${agent.agentPath}/deploy`, {
    body: { development: true },
  });
  assert.equal(deployed.status, status, `${label}: ${JSON.stringify(deployed.body)}`);
  if (status === 400) {
    assert.equal(deployed.body.error.code, "INVALID_REQUEST", label);
  }
  assert.equal(deployed.body.error.message, deployMessage, label);
  const kept = await request(context.app, "PATCH", agent.item, { body: { values } });
  assertRefused(kept, message, { label });
  await writePastOcc(agent.configurationDriver, agent.configurationId, agent.valid);
}

const configurationHttpLifecycleFixtures = {
  createConfigurationBackend,
  fixture,
  createOpenClawConfiguration,
  request,
  readyAgent,
  deployAccepted,
  updateSaved,
  assertRefused,
  literalModelKey,
};
registerConfigurationCrudCases(configurationHttpLifecycleFixtures);

test("Configuration HTTP names a model provider baseUrl or api the runtime cannot use", async (t) => {
  const context = await saveFixture(t);
  const { created, item } = await createSavedConfiguration(context, createOpenClawConfiguration());
  const field = (path) => `/models/providers/openai/${path}`;
  // These values used to save and then fail deployment as an unexplained model probe
  // failure; every save now answers a 400 naming the field and stores nothing.
  for (const [settings, message] of [
    [{ baseUrl: "not a url", api: "openai-responses" }, absoluteUrl(field("baseUrl"))],
    [{ baseUrl: "ftp://models.example/v1" }, absoluteUrl(field("baseUrl"))],
    [{ baseUrl: "https://api.openai.com/v1", api: "openai-bogus" }, modelApi(field("api"))],
    [
      {
        models: [
          { id: "a", name: "a" },
          { id: "b", name: "b", baseUrl: "/v1" },
        ],
      },
      absoluteUrl(field("models/1/baseUrl")),
    ],
    // Only a provider's blank baseUrl means "use the built-in default"; a model's must be set.
    [{ models: [{ id: "a", name: "a", baseUrl: "" }] }, absoluteUrl(field("models/0/baseUrl"))],
    [{ models: [{ id: "a", name: "a", api: 7 }] }, modelApi(field("models/0/api"))],
  ]) {
    await refusedOnSave(context, at("/models/providers/openai", settings), message, { item });
  }
  assert.deepEqual(await readConfiguration(context, item), created.body.data);
  await assertNothingStored(context, [`${created.body.data.id}.json`]);
  // Any API id the pinned runtime accepts, on a provider or a model, still saves, as do a
  // blank provider baseUrl (the runtime's built-in default) and `${VAR}` references the
  // runtime resolves before it validates. local/m is selected, so its catalog row is
  // deployable (finding 3019).
  const local = {
    agents: { defaults: { model: "local/m" } },
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:11434",
          api: "ollama",
          models: [{ id: "m", name: "m", api: "openai-completions", baseUrl: "http://[::1]:9/v1" }],
        },
        openai: { baseUrl: "" },
        gateway: { baseUrl: "${PRIVATE_GATEWAY_URL}", api: "${GATEWAY_MODEL_API}" },
        fallback: { baseUrl: "${FALLBACK_URL:-https://models.example/v1}", api: "${API:-ollama}" },
      },
    },
  };
  await updateSaved(context, item, local);
});

test("Deployment refuses a stored model provider baseUrl or api that saves refuse, with the save's text", async () => {
  // Finding 1549: a row an older release stored with such a value deployed (202) and failed
  // later as an unexplained model probe failure. The rule is OCC's, so it holds on any Compute.
  const field = (path) => `/models/providers/openai/${path}`;
  const rows = [
    [{ baseUrl: "ftp://models.example/v1" }, absoluteUrl(field("baseUrl"))],
    [
      { baseUrl: "https:/models.example/v1" },
      `Configuration field ${field("baseUrl")} must start with https:// or http:// (the // after the scheme is missing).`,
    ],
    [{ baseUrl: "https://models.example/v1", api: "openai-bogus" }, modelApi(field("api"))],
    [
      { models: [{ id: "gpt-4.1", name: "gpt-4.1", baseUrl: "/v1" }] },
      absoluteUrl(field("models/0/baseUrl")),
    ],
    // Deployment already refused a models record (Harness resolution); a header name, only on
    // Kubernetes Compute.
    [
      { models: {} },
      setting("models.providers.openai.models", "must be an array of model entries"),
    ],
    [
      { headers: { "X-Trace ": "v" } },
      setting(
        "models.providers.openai.headers",
        'must use valid HTTP header names, not "X-Trace…"',
      ),
    ],
  ];
  for (const [label, computeDriver] of [
    ["Kubernetes", kubernetesRules("compute-model-provider-deploy", ...configurationRules)],
    [
      "ready",
      createReadyComputeDriver("compute-model-provider-deploy-ready", { validateHarnessAuth() {} }),
    ],
  ]) {
    const configurationDriver = createConfigurationBackend();
    const context = await fixture({ configurationDriver, computeDriver });
    const agent = await storedRowAgent(context, runtimeSelected, {
      name: `${label} model provider consumer`,
      secretName: `${label.toLowerCase()}-model-provider-key`,
    });
    for (const [settings, message] of rows) {
      const values = { ...runtimeSelected, ...at("/models/providers/openai", settings) };
      await refusedAtSaveAndDeploy(context, agent, values, message);
    }
    assert.equal(configurationDriver.storedConfigurations().length, 1, label);
    // No refused deployment admitted a revision; the restored row deploys.
    await assertRevisionIds(context, agent.agentPath, [], label);
    await deployAccepted(context, agent.agentPath, label);
  }
});

test("Configuration HTTP refuses a model provider models setting that is not a list", async (t) => {
  // Finding 1186: the credential rules walk only a list of model rows, so a record of rows
  // carried a literal credential header past them into storage, and OpenClaw refused the
  // document only when the Gateway started. Every provider is checked, selected or not.
  const context = await saveFixture(t);
  const { created, item } = await createSavedConfiguration(context, createOpenClawConfiguration());
  const sentinel = "synthetic-model-credential-not-for-configuration";
  for (const [providers, key] of [
    [
      { gateway: { models: { m: { id: "m", headers: { "x-api-key": sentinel } } } } },
      "models.providers.gateway",
    ],
    [{ "my gateway": { models: null } }, 'models.providers["my gateway"]'],
    [{ openai: { models: "gpt-5" } }, "models.providers.openai"],
    [{ gateway: { models: {} } }, "models.providers.gateway"],
    // The list first, as on Kubernetes Compute, when a header name is refused too.
    [{ gateway: { models: {}, headers: { "x-api-key ": sentinel } } }, "models.providers.gateway"],
  ]) {
    const message = setting(`${key}.models`, "must be an array of model entries");
    await refusedOnSave(context, { models: { providers } }, message, { item, sentinel });
  }
  assert.deepEqual(await readConfiguration(context, item), created.body.data);
  await assertNothingStored(context, [`${created.body.data.id}.json`]);
  // A list, an empty one, or no models setting still saves.
  const listed = { models: { providers: { gateway: { models: [] }, openai: {} } } };
  await updateSaved(context, item, listed);
});

const withAgents = (agents) => ({ agents: { defaults: runtimeDefaults, ...agents } });

// The Gateway roster's text for an Agent ID it rejects.
const gatewayId = (path) =>
  `The OpenClaw Gateway rejects the Agent ID in ${path}: use up to 64 letters, digits, _ or -, not starting with -.`;

// Deployment's text for a model selection whose model names no provider.
const providerModel = (path) =>
  setting(
    `${path}.model`,
    "must name each model as <provider>/<model>, such as openai/gpt-5.1 or codex/gpt-5.1",
  );
const withModel = (model) => withAgents({ defaults: { ...runtimeDefaults, model } });

// A selected Compute with no Configuration rules is not the same as no Compute selected.
// The shared content rules (model providers, settings, roster) must protect Configuration create
// and update in either case.
test("Configuration save checks the shared content rules before a Compute Driver is selected", async () => {
  const context = await fixture();
  const { created, item } = await createSavedConfiguration(context, createOpenClawConfiguration());
  const provider = "/models/providers/gateway";
  for (const [values, message] of [
    [at(provider, { baseUrl: "ftp://models.example/v1" }), absoluteUrl(`${provider}/baseUrl`)],
    [
      at(provider, { models: {} }),
      setting("models.providers.gateway.models", "must be an array of model entries"),
    ],
    [approvalPolicy("untrusted"), policyRetired],
    [withAgents({ entries: { "main!": {} } }), gatewayId('agents.entries["main!"]')],
  ]) {
    await refusedOnSave(context, values, message, { item, preset: false });
  }
  assert.deepEqual(await readConfiguration(context, item), created.body.data);
});

// One shape per rule. Every topology's OpenClaw Gateway rejects each (finding 874).
const rosterRefusals = [
  [{ agents: "x" }, setting("agents", "must be an object")],
  [{ agents: { defaults: [] } }, setting("agents.defaults", "must be an object")],
  [withAgents({ entries: [] }), setting("agents.entries", "must be an object keyed by Agent ID")],
  [withAgents({ entries: { main: null } }), setting("agents.entries.main", "must be an object")],
  [
    withAgents({ list: [{ id: "main" }] }),
    "Configuration setting agents.list is unsupported: remove it and configure each Agent under agents.entries, keyed by its Agent ID.",
  ],
  [
    withAgents({ list: [], entries: { main: {} } }),
    "The OpenClaw Gateway rejects agents.list: remove it and configure each Agent under agents.entries, keyed by its Agent ID.",
  ],
  [withAgents({ entries: { "main!": {} } }), gatewayId('agents.entries["main!"]')],
  [
    withAgents({ ownership: "explicit", entries: { main: {}, Main: {} } }),
    "The OpenClaw Gateway normalizes agents.entries.main and agents.entries.Main to the same Agent ID: rename one.",
  ],
  [
    withAgents({ entries: { main: { default: true } } }),
    "The OpenClaw Gateway rejects agents.entries.main.default: remove it.",
  ],
  [
    withAgents({ ownership: "shared", entries: { main: {} } }),
    'The OpenClaw Gateway accepts only "explicit" for agents.ownership: set it to "explicit", or remove it if agents.entries has at most one entry.',
  ],
  [
    withAgents({ entries: { main: {}, helper: {} } }),
    'The OpenClaw Gateway needs agents.ownership "explicit" for more than one agents.entries entry: set it, or keep one entry.',
  ],
  [
    withAgents({ ownership: "explicit" }),
    'The OpenClaw Gateway needs at least one agents.entries entry when agents.ownership is "explicit": add one, or remove agents.ownership.',
  ],
  // Finding 1828: a model without its provider, as a primary, a fallback or an entry's model;
  // OpenClaw's openrouter:auto selector among them. Fallbacks that are not a list.
  [withModel("fast"), providerModel("agents.defaults")],
  [withModel({ primary: "openai/gpt-4.1", fallbacks: ["fast"] }), providerModel("agents.defaults")],
  [withModel({ primary: "openrouter:auto" }), providerModel("agents.defaults")],
  [withModel({ fallbacks: ["openai/gpt-4.1"] }), providerModel("agents.defaults")],
  [withAgents({ entries: { main: { model: "openai/" } } }), providerModel("agents.entries.main")],
  [
    withModel({ primary: "openai/gpt-4.1", fallbacks: "openai/gpt-4.1-mini" }),
    setting("agents.defaults.model.fallbacks", "must be an array"),
  ],
];

test("Configuration save refuses an agents roster every deployment refuses, with deployment's text", async () => {
  // Deployment runs the real Kubernetes Compute roster rules.
  const context = await kubernetesRuleFixture("compute-roster-integration", "validateHarnessAuth");
  const { configurationDriver } = context;
  const valid = withAgents({});
  const agent = await storedRowAgent(context, valid, {
    name: "Roster consumer",
    secretName: "roster-key",
  });
  // An existing row with the shape still reads, and deployment refuses it as before, with the
  // text the save gives.
  for (const [values, message] of rosterRefusals) {
    await refusedAtSaveAndDeploy(context, agent, values, message);
  }
  assert.equal(configurationDriver.storedConfigurations().length, 1);
  // Only a write that keeps the shape is refused: replacing it with a valid roster saves.
  const unowned = withAgents({ entries: { main: {}, helper: {} } });
  await writePastOcc(configurationDriver, agent.configurationId, unowned);
  const fixed = withAgents({ ownership: "explicit", entries: { main: {}, helper: {} } });
  await updateSaved(context, agent.item, fixed);

  // Rules that depend on the topology stay at deployment: only dedicated execution serves main,
  // so these save (embedded OpenClaw deploys them; see kubernetes-compute.test.mjs).
  // An empty agents.list beside an empty roster is valid everywhere.
  for (const values of [
    withAgents({ entries: { helper: {} } }),
    withAgents({ ownership: "explicit", entries: { main: {}, _main: {} } }),
    withAgents({
      ownership: "explicit",
      entries: { main: {}, helper: {} },
      defaults: { ...runtimeDefaults, sessionStore: { agentId: "helper" } },
    }),
    withAgents({ list: [] }),
  ]) {
    const saved = await createAgentConfiguration(context, values);
    assert.deepEqual(saved.body.data.values, values);
  }
});

test("Configuration save refuses a provider catalog row that no model selection names, with deployment's text", async () => {
  // Finding 3019. Every deployment resolves the Harness from the model policy and first refuses a
  // models.providers.<p>.models row whose id names no selected model. Save accepted
  // such a row, so the draft looked ready until Deploy answered 400.
  const context = await kubernetesRuleFixture("compute-catalog-integration", "validateHarnessAuth");
  const withCatalog = (rows, agents = { defaults: runtimeDefaults }) => ({
    agents,
    models: { providers: { openai: { models: rows } } },
  });
  const selected = withCatalog([{ id: "gpt-4.1" }]);
  const agent = await storedRowAgent(context, selected, {
    name: "Catalog consumer",
    secretName: "catalog-key",
  });
  const catalogRule = catalogRowUnselected("models.providers.openai");
  // Create and update refuse the row. A row an older release stored still reads, deployment
  // refuses it with the same text, and an update that keeps it is refused.
  await refusedAtSaveAndDeploy(
    context,
    agent,
    withCatalog([{ id: "gpt-4.1" }, { id: "gpt-unselected" }]),
    catalogRule,
  );
  // With no model selected at all, the row refusal names the model setting instead: save and
  // deploy share the text (dogfood-member-r67 catalog row 7).
  await refusedAtSaveAndDeploy(
    context,
    agent,
    withCatalog([{ id: "gpt-4.1" }], {}),
    catalogRowNoModel("models.providers.openai"),
  );

  // Session choices can carry metadata without giving automatic fallback permission.
  const alternate = "openai/team/large";
  const choices = {
    ...runtimeDefaults.models,
    [alternate]: { agentRuntime: { id: "openclaw" } },
  };
  const rows = [{ id: "gpt-4.1" }, { id: "team/large" }];
  await refusedAtSaveAndDeploy(
    context,
    agent,
    withCatalog(rows, {
      defaults: {
        ...runtimeDefaults,
        models: choices,
        modelPolicy: { allow: [runtimeDefaults.model] },
      },
    }),
    catalogRule,
  );

  // Rows that name a selected model save: the primary by its id or its complete ref, a fallback,
  // and an Agent entry's own model.
  const fallback = { primary: "openai/gpt-4.1", fallbacks: ["openai/gpt-4.1-mini"] };
  for (const values of [
    withCatalog([{ id: "openai/gpt-4.1" }]),
    withCatalog([{ id: "gpt-4.1" }, { id: "gpt-4.1-mini" }], {
      defaults: { ...runtimeDefaults, model: fallback },
    }),
    withCatalog([{ id: "gpt-4.1" }], { entries: { main: { model: "openai/gpt-4.1" } } }),
  ]) {
    await updateSaved(context, agent.item, values, JSON.stringify(values));
  }

  const switchable = withCatalog(rows, { defaults: { ...runtimeDefaults, models: choices } });
  await updateSaved(context, agent.item, switchable);
  await deployAccepted(context, agent.agentPath, "selectable model without an explicit allow list");

  // A roster can also define choices on one entry that inherits the primary.
  const entry = { models: choices, modelPolicy: { allow: [runtimeDefaults.model, alternate] } };
  await updateSaved(
    context,
    agent.item,
    withCatalog(rows, { defaults: runtimeDefaults, entries: { main: entry } }),
  );
  await deployAccepted(context, agent.agentPath, "roster session model");

  // The same policy works for built-in Embedded OpenClaw without OpenAI metadata.
  const anthropic = ["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-5"];
  await updateSaved(context, agent.item, {
    agents: {
      defaults: {
        model: anthropic[0],
        models: Object.fromEntries(
          anthropic.map((ref) => [ref, { agentRuntime: { id: "openclaw" } }]),
        ),
        modelPolicy: { allow: anthropic },
      },
    },
    models: {
      providers: {
        anthropic: {
          api: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
          models: anthropic.map((ref) => ({ id: ref.split("/")[1] })),
        },
      },
    },
  });
  await deployAccepted(context, agent.agentPath, "Embedded OpenClaw with Anthropic choices");

  // A Preset whose model or catalog row waits on a variable names no model yet: a launch can fill
  // both with one model. It saves; the Configuration a launch creates gets Configuration save's
  // check.
  for (const [index, model] of ["openai/{{ vars.model }}", "{{ vars.model }}"].entries()) {
    const waiting = await savePreset(
      context,
      {
        variables: { model: { type: "string" }, row: { type: "string" } },
        configuration: {
          values: withCatalog([{ id: "{{ vars.row }}" }], {
            defaults: { model, models: { [model]: { agentRuntime: { id: "openclaw" } } } },
          }),
        },
      },
      `Catalog-deferred-${index}`,
    );
    assert.equal(waiting.status, 201, `${model}: ${JSON.stringify(waiting.body)}`);
  }
});

registerConfigurationModelPolicyCases({
  runtimeDefaults,
  runtimeSelected,
  kubernetesRuleFixture,
  storedRowAgent,
  setting,
  refusedAtSaveAndDeploy,
  createAgentConfiguration,
  updateSaved,
  request,
  assertRefused,
  writePastOcc,
});

test("Configuration save refuses a Gateway tool policy that every OpenClaw topology refuses, with deployment's text", async () => {
  // Findings 2688 and 2689. Save and deployment run the real Kubernetes Compute rules. The
  // Agent is embedded, the default: its Gateway applies the policy natively, so a policy only
  // dedicated admission refused saved, deployed and then failed every turn.
  const { context, agent } = await storedConfigurationFixture("compute-tool-policy-integration", {
    name: "Tool policy consumer",
    secretName: "tool-policy-key",
  });
  const withPolicy = (gatewayPolicy) => ({ ...runtimeSelected, tools: { gatewayPolicy } });
  const administrative = setting(
    "tools.gatewayPolicy.allow",
    "must not grant Gateway administrative tools",
  );
  const sessionsActions = setting(
    "tools.gatewayPolicy.actions.sessions",
    "must list the permitted actions",
  );
  // Each refused policy is refused at Configuration create and update. A row stored before the
  // rule still reads; deployment of the embedded Agent refuses it with the same text.
  for (const [gatewayPolicy, message] of [
    [{ allow: ["gateway"] }, administrative],
    [{ allow: ["sessions_list", "nodes"] }, administrative],
    [{ allow: ["sessions"] }, sessionsActions],
    [
      { allow: ["sessions"], actions: { sessions: ["bogus"] } },
      setting("tools.gatewayPolicy.actions.sessions", "must use reviewed task actions"),
    ],
    [
      { allow: ["group:fs"] },
      setting("tools.gatewayPolicy.allow", "must name a concrete tool or action"),
    ],
  ]) {
    await refusedAtSaveAndDeploy(context, agent, withPolicy(gatewayPolicy), message);
  }

  // Agent save refuses a stored row the same way, before any deployment.
  await refusedAtAgentSave(context, agent, withPolicy({ allow: ["sessions"] }), sessionsActions);
  // An administrator repairs the row by saving a policy that lists the actions.
  await updateSaved(
    context,
    agent.item,
    withPolicy({ allow: ["sessions"], actions: { sessions: ["patch"] } }),
  );
  const resaved = await agentSave(context, agent);
  assert.equal(resaved.status, 200, JSON.stringify(resaved.body));

  // A Preset save refuses the same text. A tool that waits on a variable without a default is
  // checked when a Configuration is created from the Preset; a default fills it here.
  await refusedOnSave(context, withPolicy({ allow: ["gateway"] }), administrative);
  const toolTemplate = presetVariableTemplate("tool", withPolicy({ allow: ["{{ vars.tool }}"] }));
  const filled = await savePreset(context, toolTemplate({ type: "string", default: "terminal" }));
  assertRefused(filled, administrative);
  const deferred = await savePreset(context, toolTemplate({ type: "string" }), "Tool-deferred");
  assert.equal(deferred.status, 201, JSON.stringify(deferred.body));
  // A variable can also name an action key; that policy waits too.
  const keyed = await savePreset(
    context,
    presetVariableTemplate(
      "tool",
      withPolicy({ allow: ["dashboard"], actions: { "{{ vars.tool }}": ["read"] } }),
    )({ type: "string" }),
    "Tool-key-deferred",
  );
  assert.equal(keyed.status, 201, JSON.stringify(keyed.body));
});

test("Configuration save refuses workspace bootstrap settings native setup refuses, with deployment's text", async () => {
  // Finding 2699. Compute copies agents.defaults.skipBootstrap and skipOptionalBootstrapFiles into
  // native workspace setup, which refused an invalid one only after deployment started. Every
  // save path and deployment now refuse it, naming the setting and what it accepts.
  const { context, agent } = await storedConfigurationFixture("compute-bootstrap-integration", {
    name: "Bootstrap consumer",
    secretName: "bootstrap-key",
  });
  const withDefaults = (defaults) => ({
    ...runtimeSelected,
    agents: { defaults: { ...runtimeDefaults, ...defaults } },
  });
  const skipBootstrap = setting("agents.defaults.skipBootstrap", "must be true or false");
  const optionalFiles = setting(
    "agents.defaults.skipOptionalBootstrapFiles",
    'must be a list of "SOUL.md", "USER.md", "HEARTBEAT.md" or "IDENTITY.md"',
  );
  // Each value is refused at Configuration create and update. A row stored before the rule still
  // reads; deployment refuses it with the same text.
  for (const [defaults, message] of [
    [{ skipOptionalBootstrapFiles: ["NOPE.md"] }, optionalFiles],
    [{ skipOptionalBootstrapFiles: ["SOUL.md", "AGENTS.md"] }, optionalFiles],
    [{ skipOptionalBootstrapFiles: "SOUL.md" }, optionalFiles],
    [{ skipOptionalBootstrapFiles: true }, optionalFiles],
    [{ skipBootstrap: "true" }, skipBootstrap],
    [{ skipBootstrap: null }, skipBootstrap],
  ]) {
    await refusedAtSaveAndDeploy(context, agent, withDefaults(defaults), message);
  }

  // Agent save refuses a stored row the same way, before any deployment.
  await refusedAtAgentSave(
    context,
    agent,
    withDefaults({ skipOptionalBootstrapFiles: ["NOPE.md"] }),
    optionalFiles,
  );
  // Saving the accepted values repairs the row, and the Agent saves again.
  await updateSaved(
    context,
    agent.item,
    withDefaults({
      skipBootstrap: false,
      skipOptionalBootstrapFiles: ["SOUL.md", "USER.md", "HEARTBEAT.md", "IDENTITY.md"],
    }),
  );
  const resaved = await agentSave(context, agent);
  assert.equal(resaved.status, 200, JSON.stringify(resaved.body));

  // A Preset save refuses the same text. A value that waits on a variable without a default is
  // checked when a Configuration is created from the Preset; a default fills it here.
  await refusedOnSave(
    context,
    withDefaults({ skipOptionalBootstrapFiles: ["NOPE.md"] }),
    optionalFiles,
  );
  await acceptedOnSave(
    context,
    withDefaults({ skipBootstrap: true, skipOptionalBootstrapFiles: [] }),
  );
  const fileTemplate = presetVariableTemplate(
    "file",
    withDefaults({ skipOptionalBootstrapFiles: ["{{ vars.file }}"] }),
  );
  assertRefused(
    await savePreset(context, fileTemplate({ type: "string", default: "NOPE.md" })),
    optionalFiles,
  );
  const deferredFile = await savePreset(context, fileTemplate({ type: "string" }), "File-deferred");
  assert.equal(deferredFile.status, 201, JSON.stringify(deferredFile.body));
  // Written text around the variable that no accepted name can spell is refused now.
  assertRefused(
    await savePreset(
      context,
      presetVariableTemplate(
        "file",
        withDefaults({ skipOptionalBootstrapFiles: ["{{ vars.file }}.txt"] }),
      )({ type: "string" }),
      "File-suffix",
    ),
    optionalFiles,
  );
  // A boolean variable fills skipBootstrap with a boolean; a string variable cannot.
  const skipTemplate = presetVariableTemplate(
    "skip",
    withDefaults({ skipBootstrap: "{{ vars.skip }}" }),
  );
  const deferredSkip = await savePreset(
    context,
    skipTemplate({ type: "boolean" }),
    "Skip-deferred",
  );
  assert.equal(deferredSkip.status, 201, JSON.stringify(deferredSkip.body));
  assertRefused(
    await savePreset(context, skipTemplate({ type: "string" }), "Skip-string"),
    skipBootstrap,
  );
});

test("Configuration save and deployment refuse settings the pinned OpenClaw retired", async () => {
  // Finding 2709. The OpenClaw pin removed these settings; its config validation refuses them,
  // and doctor --fix cannot rewrite OCE's read-only Configuration, so a saved one failed only
  // when the Gateway started. Every save path and deployment refuse each, whatever its value.
  const { context, agent } = await storedConfigurationFixture("compute-retired-integration", {
    name: "Retired settings consumer",
    secretName: "retired-key",
  });
  const { configurationDriver } = context;
  const flushes = "memory flushes use the session model and its fallbacks";
  const retries = "cyber-policy retries use the active model";
  const explicitControls = "configure the individual security controls explicitly";
  for (const [path, replacement, value] of [
    ["security.preset", explicitControls, "personal"],
    ["agents.defaults.compaction.memoryFlush.model", flushes, "openai/gpt-4.1"],
    ["agents.defaults.embeddedAgent.cyberFailover.model", retries, "openai/gpt-4.1"],
    ["plugins.entries.codex.config.appServer.cyberFailover.model", retries, null],
  ]) {
    const values = { ...runtimeSelected };
    const keys = path.split(".");
    let parent = values;
    for (const key of keys.slice(0, -1)) {
      parent = parent[key] = { ...parent[key] };
    }
    parent[keys.at(-1)] = value;
    const message = setting(
      path,
      `must be removed: the OpenClaw runtime retired it (${replacement})`,
    );
    await refusedAtSaveAndDeploy(context, agent, values, message);
    await refusedOnSave(context, values, message);
  }
  // Agent save refuses a stored row the same way, before any deployment.
  const retired = {
    ...runtimeSelected,
    agents: { defaults: { ...runtimeDefaults, compaction: { memoryFlush: { model: "x/m" } } } },
  };
  await refusedAtAgentSave(
    context,
    agent,
    retired,
    setting(
      "agents.defaults.compaction.memoryFlush.model",
      `must be removed: the OpenClaw runtime retired it (${flushes})`,
    ),
  );
  // A saved corporate draft remains editable. A deploy must fail before enqueuing a replacement.
  const corrected = {
    ...runtimeSelected,
    security: { audit: { suppressions: [{ checkId: "example.check" }] } },
    messages: { queue: { allowCollaborativeSteering: false } },
  };
  const legacy = { ...corrected, security: { ...corrected.security, preset: "corporate" } };
  await writePastOcc(configurationDriver, agent.configurationId, legacy);
  const operations = context.controller.pendingOperations();
  assertRefused(
    await request(context.app, "POST", `${agent.agentPath}/deploy`, {
      body: { development: true },
    }),
    setting(
      "security.preset",
      `must be removed: the OpenClaw runtime retired it (${explicitControls})`,
    ),
  );
  assert.deepEqual(context.controller.pendingOperations(), operations);
  await assertRevisionIds(context, agent.agentPath, []);
  const read = await readConfiguration(context, agent.item);
  assert.deepEqual(read.values, legacy);
  const saved = await request(context.app, "PATCH", agent.item, {
    body: { values: corrected, expectedGeneration: read.generation },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const deployed = await deployAccepted(context, agent.agentPath);
  assert.deepEqual(deployed.body.data.configuration.security, corrected.security);
  assert.deepEqual(deployed.body.data.configuration.messages, corrected.messages);

  // The settings beside them still save.
  await acceptedOnSave(context, {
    ...runtimeSelected,
    agents: {
      defaults: {
        ...runtimeDefaults,
        compaction: { memoryFlush: { enabled: false } },
        embeddedAgent: { cyberFailover: { mode: "off", cooloffMs: 1000 } },
      },
    },
  });
});

registerConfigurationStoredCompatibilityCases({
  runtimeSelected,
  storedConfigurationFixture,
  writePastOcc,
  refusedAtAgentSave,
  updateSaved,
  deployAccepted,
  launchPreset,
  savePreset,
  assertRefused,
  refusedOnSave,
  acceptedOnSave,
  refusedAtSaveAndDeploy,
});

test("Configuration save and deployment refuse OpenClaw's sandbox, which the OCE runtime cannot run", async () => {
  // Finding 2767. The pinned OpenClaw runs sandboxed tools in Docker, which the OCE runtime does
  // not have: a Configuration that turned the sandbox on saved and deployed, then failed every
  // turn. Finding 2773: exec host "sandbox" sends shell commands to that sandbox, so each one
  // failed. Every save path, Agent save and deployment run the rule, for the defaults and for one
  // Agent's entry, which overrides them; configuration-occ.test.ts proves each refused and
  // accepted value.
  const { context, agent } = await storedConfigurationFixture("compute-sandbox-integration", {
    name: "Sandbox consumer",
    secretName: "sandbox-key",
  });
  const { configurationDriver } = context;
  const [sandboxMode, execHost] = OPENCLAW_SANDBOX_SETTINGS;
  const defaultsMode = openClawSandboxRefusal(sandboxMode, sandboxMode.path);
  const defaultsHost = openClawSandboxRefusal(execHost, execHost.path);
  const entryHost = openClawSandboxRefusal(execHost, [
    "agents",
    "entries",
    "main",
    ...execHost.entry,
  ]);
  const withSandbox = (sandbox) => ({
    agents: { defaults: { ...runtimeDefaults, ...(sandbox === undefined ? {} : { sandbox }) } },
  });
  // The exec host for every Agent (top-level tools), and for one Agent's entry.
  const withHost = (host, agentHost) => ({
    agents: {
      defaults: runtimeDefaults,
      ...(agentHost === undefined
        ? {}
        : { entries: { main: { tools: { exec: { host: agentHost } } } } }),
    },
    ...(host === undefined ? {} : { tools: { exec: { host } } }),
  });
  // One setting for every Agent, the other on one Agent's entry.
  for (const [values, message] of [
    [withSandbox({ mode: "all", scope: "session" }), defaultsMode],
    [withHost("gateway", "sandbox"), entryHost],
  ]) {
    await refusedAtSaveAndDeploy(context, agent, values, message);
    assertRefused(await savePreset(context, { configuration: { values } }), message, {
      label: "Preset save",
    });
  }
  // Agent save refuses a stored row the same way, before any deployment.
  await refusedAtAgentSave(context, agent, withSandbox({ mode: "all" }), defaultsMode);
  await writePastOcc(configurationDriver, agent.configurationId, runtimeSelected);
  // Accepted values save, with the sandbox settings beside them.
  await acceptedOnSave(context, {
    agents: {
      defaults: { ...runtimeDefaults, sandbox: { mode: "off", scope: "session" } },
      entries: { main: { sandbox: { mode: "off" }, tools: { exec: { host: "node" } } } },
    },
    tools: { exec: { host: "auto" } },
  });
  // A Preset value that waits on a string variable is checked once filled when its written text
  // can still spell "off"; a default fills it here, and a boolean variable never can.
  const modeTemplate = presetVariableTemplate("mode", withSandbox({ mode: "{{ vars.mode }}" }));
  assertRefused(
    await savePreset(context, modeTemplate({ type: "string", default: "all" })),
    defaultsMode,
  );
  const deferred = await savePreset(context, modeTemplate({ type: "string" }), "Mode-deferred");
  assert.equal(deferred.status, 201, JSON.stringify(deferred.body));
  assertRefused(
    await savePreset(context, modeTemplate({ type: "boolean" }), "Mode-boolean"),
    defaultsMode,
  );
  // The exec host follows the same rule, for every Agent and for one Agent's entry.
  for (const [values, message] of [
    [withHost("{{ vars.host }}"), defaultsHost],
    [withHost(undefined, "{{ vars.host }}"), entryHost],
  ]) {
    assertRefused(
      await savePreset(
        context,
        presetVariableTemplate("host", values)({ type: "string", default: "sandbox" }),
      ),
      message,
    );
  }
  const deferredHost = await savePreset(
    context,
    presetVariableTemplate("host", withHost("{{ vars.host }}"))({ type: "string" }),
    "Host-deferred",
  );
  assert.equal(deferredHost.status, 201, JSON.stringify(deferredHost.body));
});

test("Agent save, deployment and the Console's draft hold name the same first stored-row refusal", async () => {
  const { storedConfigurationProblem } = await importConsoleModule(
    "stored-configuration-rules.mjs",
  );
  // Finding 3093. A row saved before a rule existed, or written past OCC, can fail several
  // stored-row rules. Agent save and deploy admission name the first in their order; the Console
  // holds a draft's Deploy with the module it serves (stored-configuration-rules.mjs), which
  // checked only some of the rules, so it named a later problem than the 400, or none. For each
  // pair of rules, the row that fails both gets the earlier rule's refusal from all three.
  const { context, agent } = await storedConfigurationFixture("compute-stored-order", {
    name: "Stored order consumer",
    secretName: "stored-order-key",
  });
  const { configurationDriver } = context;
  // One setting each rule refuses, in deploy's order.
  const problems = [
    ["include", ["agents", "defaults", "$include"], "./defaults.json"],
    ["secretProviderDefaults", ["secrets", "defaults", "env"], "Default"],
    ["gatewayPassword", ["gateway", "auth", "password"], { source: "env", id: "X" }],
    ["workspaceBootstrap", ["agents", "defaults", "skipBootstrap"], "yes"],
    ["retiredSetting", ["security", "preset"], "strict"],
    ["openClawSandbox", ["agents", "defaults", "sandbox", "mode"], "all"],
    ["pluginEntryKey", ["plugins", "entries", "Codex"], { enabled: true }],
    // After the plugin entry key: another spelling of openai (finding 3097), whose entry
    // deploy's model provider settings rule, which runs before this list, accepts.
    ["providerKey", ["models", "providers", "OpenAI"], { baseUrl: "https://models.example/v1" }],
    // Last: a plugins.deny item that is not text, which OpenClaw's config schema refuses (3101).
    ["pluginPolicyList", ["plugins", "deny"], ["discord", 7]],
  ];
  // Deploy's and Agent save's refusal of the stored row `values`, each as its 400 message.
  const refusals = async (values) => {
    await writePastOcc(configurationDriver, agent.configurationId, values);
    const deployed = await request(context.app, "POST", `${agent.agentPath}/deploy`, {
      body: { development: true },
    });
    const saved = await agentSave(context, agent);
    const label = JSON.stringify(values);
    assert.equal(deployed.status, 400, `deploy ${label}: ${JSON.stringify(deployed.body)}`);
    assert.equal(deployed.body.error.code, "INVALID_REQUEST", label);
    assertRefused(saved, deployed.body.error.message, { label: `Agent save ${label}` });
    return deployed.body.error.message;
  };
  const alone = new Map();
  for (const [rule, path, value] of problems) {
    const values = withSetting(runtimeSelected, path, value);
    const message = await refusals(values);
    alone.set(rule, message);
    assert.deepEqual(storedConfigurationProblem(values), { rule, message }, rule);
  }
  for (const [index, [first, firstPath, firstValue]] of problems.entries()) {
    for (const [later, laterPath, laterValue] of problems.slice(index + 1)) {
      const values = withSetting(
        withSetting(runtimeSelected, laterPath, laterValue),
        firstPath,
        firstValue,
      );
      const message = await refusals(values);
      assert.equal(message, alone.get(first), `${first} before ${later}`);
      assert.deepEqual(
        storedConfigurationProblem(values),
        { rule: first, message },
        `${first} before ${later}`,
      );
    }
  }
  await writePastOcc(configurationDriver, agent.configurationId, runtimeSelected);
  assert.equal(storedConfigurationProblem(runtimeSelected), undefined);
});

test("SSH and Docker Compute refuse at save and deployment a Gateway tool policy their embedded Gateway refuses", async () => {
  // Finding 2695. SSH Compute (embedded only) and Docker's embedded Gateway apply
  // tools.gatewayPolicy natively too, so a policy they cannot assemble saved, deployed and then
  // failed every turn. Save and deployment run each real Driver's Configuration rule.
  const computes = [
    [
      "ssh",
      new SshComputeDriver({
        ssh: { identityFile: "/tmp/ssh-test-key", knownHostsFile: "/tmp/ssh-test-hosts" },
        hosts: { "tool-policy": { address: "127.0.0.1", user: "root" } },
        runtime: {
          nodePath: "/usr/bin/node",
          openclawPath: "/opt/openclaw/index.js",
          user: "openclaw",
          root: "/var/lib/ssh-runtime-test",
        },
        network: { gatewayPortRange: { start: 18800, end: 18899 } },
      }),
    ],
    ["docker", new DockerComputeDriver({ images: { gateway: "gateway", agent: "agent" } })],
  ];
  const withPolicy = (gatewayPolicy) => ({ ...runtimeSelected, tools: { gatewayPolicy } });
  for (const [name, driver] of computes) {
    const configurationDriver = createConfigurationBackend();
    const context = await fixture({
      configurationDriver,
      computeDriver: createReadyComputeDriver(`compute-tool-policy-${name}`, {
        implementation: "integration-compute-substrate",
        validateConfiguration: (...args) => driver.validateConfiguration(...args),
      }),
    });
    const agent = await storedRowAgent(context, runtimeSelected, {
      name: `Tool policy consumer ${name}`,
      secretName: `tool-policy-key-${name}`,
    });
    await refusedAtSaveAndDeploy(
      context,
      agent,
      withPolicy({ allow: ["sessions"] }),
      setting("tools.gatewayPolicy.actions.sessions", "must list the permitted actions"),
    );
    await refusedOnSave(
      context,
      withPolicy({ allow: ["gateway"] }),
      setting("tools.gatewayPolicy.allow", "must not grant Gateway administrative tools"),
    );
    // A policy that lists the actions saves, as a Configuration and as a Preset.
    await acceptedOnSave(
      context,
      withPolicy({ allow: ["sessions"], actions: { sessions: ["patch"] } }),
    );
  }
});

test("Preset save refuses an agents roster every deployment refuses, as Configuration save does", async (t) => {
  // Finding 1308: Preset save skipped the agents shape and Gateway roster rules, so a Preset
  // with a roster every deployment refuses saved and failed only when a launch created its
  // Configuration. An Agent ID or ownership that waits on an unfilled variable is checked as far
  // as its written text goes, and in full once filled.
  const context = await saveFixture(
    t,
    kubernetesRules("compute-roster-preset", ...configurationRules),
  );
  const variables = {
    id: { type: "string" },
    ownership: { type: "string" },
    count: { type: "number" },
  };
  const template = (values) => ({ variables, configuration: { values } });
  const onlyExplicit =
    'The OpenClaw Gateway accepts only "explicit" for agents.ownership: set it to "explicit", or remove it if agents.entries has at most one entry.';
  const ownership = (written) => [
    withAgents({ ownership: written, entries: { main: {} } }),
    onlyExplicit,
  ];
  const refused = [
    ...rosterRefusals,
    // Written text no filling makes a valid Agent ID: a space, or a leading -.
    [
      withAgents({ entries: { "main {{ vars.id }}": {} } }),
      gatewayId('agents.entries["main {{ vars.id }}"]'),
    ],
    [
      withAgents({ entries: { "-{{ vars.id }}": {} } }),
      gatewayId('agents.entries["-{{ vars.id }}"]'),
    ],
    // An ownership no filling makes "explicit", or that a number variable fills.
    ownership("shared-{{ vars.ownership }}"),
    ownership("{{ vars.count }}"),
    // Each written part is matched after the one before it, never overlapping it.
    ownership("expl{{ vars.ownership }}plicit"),
    ownership("exp{{ vars.ownership }}x{{ vars.ownership }}t"),
    ownership("ex{{ vars.ownership }}p{{ vars.ownership }}p{{ vars.ownership }}t"),
    // Written text longer than 64 characters makes no valid Agent ID, whatever fills it.
    [
      withAgents({ entries: { [`${"a".repeat(65)}{{ vars.id }}`]: {} } }),
      gatewayId(`agents.entries["${"a".repeat(65)}{{ vars.id }}"]`),
    ],
    // A model no filling makes <provider>/<model>: written text that starts or ends with a
    // slash, or a number variable that is the whole model.
    [withModel("/{{ vars.id }}"), providerModel("agents.defaults")],
    [
      withModel({ primary: "openai/gpt-4.1", fallbacks: ["openai{{ vars.id }}/"] }),
      providerModel("agents.defaults"),
    ],
    [withModel("{{ vars.count }}"), providerModel("agents.defaults")],
    // Finding 1315: many adjacent variables are matched in linear time. Keep this case last.
    ownership(`${"{{ vars.ownership }}".repeat(64)}x`),
  ];
  for (const [index, [values, message]] of refused.entries()) {
    await t.test(`refuses Preset ${index}: ${message}`, async () => {
      const started = Date.now();
      assertRefused(await savePreset(context, template(values)), message, {
        label: JSON.stringify(values),
      });
      if (index === refused.length - 1) {
        // Finding 1315: a save blocks the controller while it checks, so it must stay fast.
        assert.ok(Date.now() - started < 5_000, JSON.stringify(values));
      }
    });
  }
  await assertNothingStored(context);

  // An empty Preset response must not hide a missing Configuration store.
  const heldStore = join(await temporaryDirectory(t, "occ-store-backup-"), "original");
  await rename(context.root, heldStore);
  try {
    const presets = await request(context.app, "GET", context.presets);
    assert.equal(presets.status, 200);
    assert.deepEqual(presets.body.data, []);
    await assert.rejects(assertNothingStored(context), { code: "ENOENT" });
  } finally {
    await rename(heldStore, context.root);
  }
  await assertNothingStored(context);

  // An Agent ID or ownership that a filling can still make valid saves, and the launch's
  // Configuration is checked in full: two IDs that normalize alike, or an ownership filled with
  // anything but "explicit", are refused there with the Configuration save text.
  await t.test("accepts a roster or model that waits on a variable", async () => {
    const accepted = [
      withAgents({ ownership: "explicit", entries: { "{{ vars.id }}": {}, main: {} } }),
      withAgents({ entries: { "agent-{{ vars.id }}": {} } }),
      withAgents({ ownership: "{{ vars.ownership }}", entries: { main: {}, helper: {} } }),
      withAgents({ ownership: "ex{{ vars.ownership }}", entries: { main: {}, helper: {} } }),
      withAgents({ ownership: "ex{{ vars.ownership }}plicit", entries: { main: {}, helper: {} } }),
      withAgents({ entries: { [`${"a".repeat(64)}{{ vars.id }}`]: {} } }),
      withModel("{{ vars.id }}"),
      withModel({ primary: "openai/gpt-4.1", fallbacks: ["openai/{{ vars.id }}"] }),
      // A variable key that a filling can make `primary` supplies the primary model.
      withModel({ "{{ vars.id }}": "openai/gpt-4.1" }),
    ];
    for (const [index, values] of accepted.entries()) {
      const saved = await savePreset(context, template(values), `Templated-${index}`);
      assert.equal(saved.status, 201, `${JSON.stringify(values)}: ${JSON.stringify(saved.body)}`);
    }
    const launch = (values, inputs) =>
      launchPreset(context, template(values), { count: 1, ...inputs });
    for (const [values, inputs, message] of [
      [
        accepted[0],
        { id: "Main" },
        "The OpenClaw Gateway normalizes agents.entries.Main and agents.entries.main to the same Agent ID: rename one.",
      ],
      [accepted[2], { ownership: "shared" }, onlyExplicit],
      [accepted[6], { id: "fast" }, providerModel("agents.defaults")],
      [accepted[8], { id: "other" }, providerModel("agents.defaults")],
    ]) {
      assertRefused(await launch(values, inputs), message);
    }
    const primary = await launch(accepted[8], { id: "primary" });
    assert.equal(primary.status, 201, JSON.stringify(primary.body));
  });
});

test("Configuration save and Kubernetes deployment admission refuse settings preparation would refuse", async () => {
  // Deployment runs the real Kubernetes Compute admission rules. On a dedicated Agent, a refusal
  // in preparation came after the running revision stopped, with no rollback (findings
  // 1113-1115); admission now names the setting first. The Compute's own Configuration rules
  // run too: they do not replace the shared settings rules on save.
  const context = await kubernetesRuleFixture(
    "compute-settings-integration",
    ...configurationRules,
  );
  const { configurationDriver } = context;
  const valid = runtimeSelected;
  const agent = await storedRowAgent(context, valid, {
    name: "Settings consumer",
    secretName: "settings-key",
  });
  const { item, agentPath } = agent;
  const password = (value) => ({ ...valid, gateway: { auth: { password: value } } });
  const withPluginEntries = (base, entries) => ({
    ...base,
    plugins: { ...base.plugins, entries: { ...base.plugins?.entries, ...entries } },
  });
  const searchHeader = (header, value) => ({
    google: { config: { webSearch: { headers: { [header]: value } } } },
  });
  const withPluginAllow = (base, allow) => ({ ...base, plugins: { ...base.plugins, allow } });
  const unboundSearchHeader = (header) =>
    unboundPluginSecretRefusal(
      `plugins.entries.google.config.webSearch.headers.${header}`,
      "SEARCH_HEADER",
      "google",
    );

  // Topology-independent rules: the save refuses with a 400 naming the setting; an existing row
  // still reads, and deployment refuses it before any revision is admitted.
  const generated = { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" };
  for (const [values, message, deployMessage = message] of [
    [approvalPolicy("always"), policyEnum],
    [approvalPolicy("untrusted"), policyRetired],
    [password("literal-gateway-password"), gatewayPassword, KUBERNETES_GATEWAY_PASSWORD_REFUSAL],
  ]) {
    await refusedAtSaveAndDeploy(context, agent, values, message, {
      status: 409,
      message: deployMessage,
    });
  }
  // A password object OpenClaw cannot read stops the Gateway at every start on every Compute
  // (findings 3057, 3061, 3062, 3063): one its schema refuses (no provider, a null provider, other
  // keys; exit 78) and one on a provider or allowlist that cannot serve it. Deploy admission's
  // stored-values rules refuse it with the save's text, before any Compute rule (a 400).
  for (const [values, message] of [
    [
      password({ source: "env", id: "OPENCLAW_GATEWAY_PASSWORD" }),
      unreadableGatewayPasswordRefusal("providerless"),
    ],
    [password({ ...generated, provider: null }), unreadableGatewayPasswordRefusal("providerless")],
    [password({ ...generated, note: "generated" }), unreadableGatewayPasswordRefusal("keys")],
    [
      password({ ...generated, provider: "vault" }),
      unreadableGatewayPasswordRefusal("provider", "vault"),
    ],
    [
      {
        ...password({ source: "env", id: "OPENCLAW_GATEWAY_PASSWORD" }),
        secrets: { defaults: { env: "custom" } },
      },
      unreadableGatewayPasswordRefusal("providerless", "env", "custom"),
    ],
    // An alias written as an environment reference is known only to the runtime, so the refusal
    // names the setting instead of an alias.
    [
      {
        ...password({ source: "env", id: "OPENCLAW_GATEWAY_PASSWORD" }),
        secrets: { defaults: { env: "${ALIAS:-custom}" } },
      },
      unreadableGatewayPasswordRefusal("substitutedAlias"),
    ],
    [
      {
        ...password(generated),
        secrets: { providers: { default: { source: "env", allowlist: ["OTHER"] } } },
      },
      unreadableGatewayPasswordRefusal("allowlist", "OPENCLAW_GATEWAY_PASSWORD"),
    ],
    // A secrets.defaults OpenClaw's configuration check refuses stops the Gateway at every start
    // whatever it references (exit 78, finding 3064): a padded or upper-case alias, one that is
    // not text, another key, or no object. The alias rule runs first, so with a password on
    // provider default the refusal names the alias, not the provider.
    [
      { ...password(generated), secrets: { defaults: { env: " custom " } } },
      invalidSecretProviderDefaultsRefusal("alias", "env", '" custom "', "custom"),
    ],
    [
      { ...password(generated), secrets: { defaults: { env: "BAD" } } },
      invalidSecretProviderDefaultsRefusal("alias", "env", "BAD", "bad"),
    ],
    [
      { ...valid, secrets: { defaults: { file: "Vault" } } },
      invalidSecretProviderDefaultsRefusal("alias", "file", "Vault", "vault"),
    ],
    [
      { ...valid, secrets: { defaults: { env: 7 } } },
      invalidSecretProviderDefaultsRefusal("alias", "env"),
    ],
    // A null reads as the text "null", which the grammar admits: the type check must refuse it.
    [
      { ...valid, secrets: { defaults: { env: null } } },
      invalidSecretProviderDefaultsRefusal("alias", "env"),
    ],
    [
      { ...valid, secrets: { defaults: { envv: "custom" } } },
      invalidSecretProviderDefaultsRefusal("key", '"envv"'),
    ],
    [{ ...valid, secrets: { defaults: "custom" } }, invalidSecretProviderDefaultsRefusal("shape")],
    // `$${NAME}` is an escape the runtime renders as the literal `${NAME}`, so it is checked as
    // written.
    [
      { ...valid, secrets: { defaults: { env: "$${ALIAS}" } } },
      invalidSecretProviderDefaultsRefusal("alias", "env", '"$${ALIAS}"'),
    ],
  ]) {
    await refusedAtSaveAndDeploy(context, agent, values, message);
  }
  assert.equal(configurationDriver.storedConfigurations().length, 1);
  // OpenClaw substitutes `${VAR}` and `${VAR:-fallback}` in an alias before its configuration check
  // and before it reads SecretRefs on that alias, so the alias rule and the password reader leave
  // such an alias to the runtime: a password on provider default or on another provider saves.
  for (const values of [
    { ...password(generated), secrets: { defaults: { env: "${ALIAS:-custom}" } } },
    {
      ...password({ ...generated, provider: "custom" }),
      secrets: { defaults: { env: "${ALIAS:-custom}", file: "${FILE_ALIAS}" } },
    },
  ]) {
    const { item: savedItem } = await createSavedConfiguration(context, values);
    assert.equal((await request(context.app, "DELETE", savedItem)).status, 204);
  }
  assert.equal(configurationDriver.storedConfigurations().length, 1);
  // A stored Configuration the password rule now refuses still reads and deletes.
  const unused = await createAgentConfiguration(context, valid);
  await writePastOcc(
    configurationDriver,
    unused.body.data.id,
    password({ source: "env", id: "OPENCLAW_GATEWAY_PASSWORD" }),
  );
  const unusedItem = `${context.collection}/${unused.body.data.id}`;
  assert.equal((await request(context.app, "GET", unusedItem)).status, 200);
  assert.equal((await request(context.app, "DELETE", unusedItem)).status, 204);
  assert.equal(configurationDriver.storedConfigurations().length, 1);
  // A Preset whose password provider waits on a variable is checked once filled; a default fills
  // it at Preset save.
  const waitingProvider = password({ ...generated, provider: "{{ vars.alias }}" });
  assertRefused(
    await savePreset(context, {
      variables: { alias: { type: "string", default: "vault" } },
      configuration: { values: waitingProvider },
    }),
    unreadableGatewayPasswordRefusal("provider", "vault"),
  );
  const deferredProvider = await savePreset(
    context,
    { variables: { alias: { type: "string" } }, configuration: { values: waitingProvider } },
    "Password-provider-deferred",
  );
  assert.equal(deferredProvider.status, 201, JSON.stringify(deferredProvider.body));
  // The default env alias waits on a variable too: the alias the password names may be it.
  const deferredAlias = await savePreset(
    context,
    {
      variables: { alias: { type: "string" } },
      configuration: {
        values: {
          ...password({ ...generated, provider: "custom" }),
          secrets: { defaults: { env: "{{ vars.alias }}" } },
        },
      },
    },
    "Password-alias-deferred",
  );
  assert.equal(deferredAlias.status, 201, JSON.stringify(deferredAlias.body));
  // A variable default fills the alias at Preset save, where the alias rule checks it.
  assertRefused(
    await savePreset(context, {
      variables: { alias: { type: "string", default: "BAD" } },
      configuration: {
        values: {
          ...password({ ...generated, provider: "custom" }),
          secrets: { defaults: { env: "{{ vars.alias }}" } },
        },
      },
    }),
    invalidSecretProviderDefaultsRefusal("alias", "env", "BAD", "bad"),
  );

  // A plugin secret input OpenClaw cannot read at all stops the Gateway whatever the topology and
  // the bindings, while its configuration still validates (finding 3056): one without a provider,
  // an env id OpenClaw refuses, a provider no secrets.providers entry configures (at an input with
  // a runtime owner, beam enabled, too) and an id the env provider's allowlist omits. Kubernetes
  // Compute's save rules refuse each with deployment's text (finding 3069): before, the save
  // accepted it and only deployment refused it. A stored row still reads, deployment refuses it,
  // and an edit that keeps it gets the same refusal, which names the step.
  const unreadablePluginInputs = [
    [
      withPluginEntries(valid, {
        codex: { config: { appServer: { authToken: { source: "env", id: "RELAY_TOKEN" } } } },
      }),
      unreadablePluginSecretRefusal(
        "plugins.entries.codex.config.appServer.authToken",
        "codex",
        "providerless",
      ),
    ],
    [
      withPluginEntries(
        valid,
        searchHeader("X-Goog-User-Project", {
          source: "env",
          provider: "default",
          id: "search_header",
        }),
      ),
      unreadablePluginSecretRefusal(
        "plugins.entries.google.config.webSearch.headers.X-Goog-User-Project",
        "google",
        "id",
        "search_header",
        "SEARCH_HEADER",
      ),
    ],
    [
      withPluginEntries(valid, {
        beam: {
          enabled: true,
          config: {
            mirror: {
              endpoint: "https://beam.example.test/mirror",
              catalogs: ["main"],
              token: { source: "env", provider: "vault", id: "BEAM_TOKEN" },
            },
          },
        },
      }),
      unreadablePluginSecretRefusal(
        "plugins.entries.beam.config.mirror.token",
        "beam",
        "provider",
        "vault",
      ),
    ],
    [
      {
        ...withPluginEntries(valid, searchHeader("X-Key", "$SEARCH_HEADER")),
        secrets: {
          providers: { default: { source: "env", allowlist: ["OPENCLAW_GATEWAY_PASSWORD"] } },
        },
      },
      unreadablePluginSecretRefusal(
        "plugins.entries.google.config.webSearch.headers.X-Key",
        "google",
        "allowlist",
        "SEARCH_HEADER",
      ),
    ],
    // A plugins.allow that omits google does not make its entry inactive: at startup OpenClaw adds
    // every known plugin entry with config to a non-empty plugins.allow, then resolves its inputs.
    [
      withPluginAllow(
        withPluginEntries(
          valid,
          searchHeader("X-Key", { source: "env", provider: "vault", id: "SEARCH_HEADER" }),
        ),
        ["codex"],
      ),
      unreadablePluginSecretRefusal(
        "plugins.entries.google.config.webSearch.headers.X-Key",
        "google",
        "provider",
        "vault",
      ),
    ],
  ];
  for (const [values, message] of unreadablePluginInputs) {
    await refusedAtSaveAndDeploy(context, agent, values, message);
  }
  await checkConfigurationGatewayTrustedProxyCases(context, agent, {
    request,
    refusedAtSaveAndDeploy,
    savePreset,
    assertRefused,
    deployableAgent,
    deployAccepted,
  });

  // A Preset save refuses it too, unless the plugins or secrets wait on a variable: then it is
  // checked once filled.
  const [[unreadableValues, unreadableMessage]] = unreadablePluginInputs;
  assertRefused(
    await savePreset(context, { configuration: { values: unreadableValues } }),
    unreadableMessage,
  );
  const waitingPluginInput = await savePreset(
    context,
    {
      variables: { provider: { type: "string" } },
      configuration: {
        values: withPluginEntries(
          valid,
          searchHeader("X-Key", { source: "env", provider: "{{ vars.provider }}", id: "SEARCH" }),
        ),
      },
    },
    "Plugin-input-deferred",
  );
  assert.equal(waitingPluginInput.status, 201, JSON.stringify(waitingPluginInput.body));
  // A stored unreadable row does not strand its Configuration: save checks only the new values,
  // so an edit to a document without the reference saves.
  await writePastOcc(configurationDriver, agent.configurationId, unreadableValues);
  await updateSaved(context, item, valid);
  // References OpenClaw reads still save: an env SecretRef on the default alias, the same id on a
  // configured env provider whose allowlist lists it, and the `$NAME` shorthand there.
  for (const value of [
    { source: "env", provider: "default", id: "SEARCH_HEADER" },
    { source: "env", provider: "listed", id: "SEARCH_HEADER" },
    "$SEARCH_HEADER",
  ]) {
    const values = {
      ...withPluginEntries(valid, searchHeader("X-Key", value)),
      secrets: {
        providers: {
          default: { source: "env", allowlist: ["OPENCLAW_GATEWAY_PASSWORD", "SEARCH_HEADER"] },
          listed: { source: "env", allowlist: ["SEARCH_HEADER"] },
        },
      },
    };
    await updateSaved(context, item, values, JSON.stringify(value));
  }
  await updateSaved(context, item, valid);

  // Rules that depend on the Compute Driver or the topology save, and deployment refuses them.
  for (const [values, deployStatus, deployMessage] of [
    [
      password({ source: "env", provider: "default", id: "MY_GATEWAY_PASSWORD" }),
      409,
      KUBERNETES_GATEWAY_PASSWORD_REFUSAL,
    ],
    // An explicit null is unset to the save rule, as for model credentials; Kubernetes refuses it.
    [password(null), 409, KUBERNETES_GATEWAY_PASSWORD_REFUSAL],
    [
      { ...valid, channels: { slack: { enabled: true } } },
      400,
      setting("channels.slack", "is enabled, but channels require a dedicated Agent workload"),
    ],
    // A dedicated Codex plugin entry on this embedded Agent: its Gateway would exit at every start
    // on the unset APP_SERVER_TOKEN and the deployment wait for the convergence deadline.
    [
      withPluginEntries(valid, {
        codex: {
          enabled: true,
          config: {
            appServer: {
              transport: "websocket",
              url: "${APP_SERVER_URL}",
              authToken: "${APP_SERVER_TOKEN}",
            },
          },
        },
      }),
      400,
      dedicatedCodexVariableRefusal(
        "plugins.entries.codex.config.appServer.authToken",
        "APP_SERVER_TOKEN",
      ),
    ],
    // Any other variable a plugin secret input reads stops the embedded Gateway the same way
    // unless a Configuration Secret binding sets it (finding 3041). The save cannot know the
    // Agent's bindings; deployment names the binding to add or the entry to disable.
    [
      withPluginEntries(valid, searchHeader("X-Key", "${SEARCH_HEADER}")),
      400,
      unboundSearchHeader("X-Key"),
    ],
    // OpenClaw trims a secret-input value before it reads `${NAME}`, so a padded reference stops
    // the Gateway too (finding 3046). Save accepts it here: the header name marks no credential.
    [
      withPluginEntries(valid, searchHeader("X-Goog-User-Project", " ${SEARCH_HEADER} ")),
      400,
      unboundSearchHeader("X-Goog-User-Project"),
    ],
    // OpenClaw adds the google entry to a plugins.allow that omits it, so the unbound variable
    // still stops the Gateway.
    [
      withPluginAllow(withPluginEntries(valid, searchHeader("X-Key", "${SEARCH_HEADER}")), [
        "codex",
      ]),
      400,
      unboundSearchHeader("X-Key"),
    ],
    // An APP_SERVER_ name at an enabled Beam is never set on this embedded Agent, and the
    // allowlist's denial of the SecretRef OpenClaw then keeps stops the Gateway (finding 3060).
    [
      {
        ...withPluginEntries(valid, {
          beam: {
            enabled: true,
            config: {
              mirror: {
                endpoint: "https://beam.example.test/mirror",
                catalogs: ["main"],
                token: "${APP_SERVER_TOKEN}",
              },
            },
          },
        }),
        secrets: {
          providers: { default: { source: "env", allowlist: ["OPENCLAW_GATEWAY_PASSWORD"] } },
        },
      },
      400,
      appServerUnreadablePluginSecretRefusal(
        "plugins.entries.beam.config.mirror.token",
        "beam",
        "an embedded",
        "allowlist",
        "APP_SERVER_TOKEN",
      ),
    ],
  ]) {
    const label = JSON.stringify(values);
    await updateSaved(context, item, values, label);
    const deployed = await request(context.app, "POST", `${agentPath}/deploy`, {
      body: { development: true },
    });
    assert.equal(deployed.status, deployStatus, label);
    assert.equal(deployed.body.error.message, deployMessage, label);
  }
  // No refused deployment admitted a revision, so none stopped a running one.
  await assertRevisionIds(context, agentPath, []);

  // A Dedicated Codex Gateway keeps the caller's plugin entries and receives the same bindings, so
  // it exits the same way and its deployment refuses the unbound reference too (finding 3042),
  // before a revision would stop the running one. Its own entry reads APP_SERVER_TOKEN, which
  // Kubernetes Compute sets in that Gateway, so it passes this rule.
  const codexAgent = await deployableAgent(context, context.namespace, {
    values: withPluginEntries(
      createHarnessConfiguration("codex", "gpt-5"),
      searchHeader("X-Key", "${SEARCH_HEADER}"),
    ),
    name: "Dedicated Codex settings consumer",
    secretName: "codex-settings-key",
    executionMode: "dedicated",
  });
  assertRefused(
    await request(context.app, "POST", `${codexAgent.agentPath}/deploy`, {
      body: { development: true },
    }),
    unboundSearchHeader("X-Key"),
    { label: "Dedicated Codex" },
  );
  await assertRevisionIds(context, codexAgent.agentPath, []);
  // A Dedicated Codex Agent whose env provider allowlist omits APP_SERVER_TOKEN (it keeps the
  // Gateway password read on that alias) saves and deploys: OpenClaw substitutes its own entry's
  // `${APP_SERVER_TOKEN}`, which Kubernetes Compute sets, before it reads SecretRefs, so the
  // allowlist never applies to it (finding 3056 review).
  const allowlistedCodex = await deployableAgent(context, context.namespace, {
    values: {
      ...createHarnessConfiguration("codex", "gpt-5"),
      secrets: {
        providers: { default: { source: "env", allowlist: ["OPENCLAW_GATEWAY_PASSWORD"] } },
      },
    },
    name: "Dedicated Codex allowlist consumer",
    secretName: "codex-allowlist-key",
    executionMode: "dedicated",
  });
  await deployAccepted(context, allowlistedCodex.agentPath);

  // OpenClaw reads plugin secret inputs only in the entry keyed by the plugin's exact ID, so it
  // reads no reference in a `Google` entry and its Gateway starts (finding 3072): an unreadable
  // reference there saves, and an unbound variable there deploys.
  const caseVariant = (value) => ({ Google: searchHeader("X-Key", value).google });
  const unreadableVariant = withPluginEntries(
    valid,
    caseVariant({ source: "env", provider: "vault", id: "SEARCH_HEADER" }),
  );
  await updateSaved(context, item, unreadableVariant);
  const variantAgent = await deployableAgent(context, context.namespace, {
    values: withPluginEntries(valid, caseVariant("${SEARCH_HEADER}")),
    name: "Plugin key variant consumer",
    secretName: "plugin-variant-key",
  });
  await deployAccepted(context, variantAgent.agentPath);
  // A `GOOGLE` entry written after google's does not turn google off: each revision reaches the
  // Gateway in PostgreSQL's jsonb key order, keys by length and then byte, where `GOOGLE` comes
  // first and startup auto-enable then enables the google entry (finding 3092). Save refuses an
  // unreadable reference there, and deployment an unbound one, as without the `GOOGLE` entry.
  for (const disabling of [{ enabled: false }, null]) {
    const unreadableShadowed = withPluginEntries(valid, {
      ...searchHeader("X-Key", { source: "env", provider: "vault", id: "SEARCH_HEADER" }),
      GOOGLE: disabling,
    });
    assertRefused(
      await request(context.app, "PATCH", item, { body: { values: unreadableShadowed } }),
      unreadablePluginSecretRefusal(
        "plugins.entries.google.config.webSearch.headers.X-Key",
        "google",
        "provider",
        "vault",
      ),
      { label: JSON.stringify(disabling) },
    );
  }
  const shadowedAgent = await deployableAgent(context, context.namespace, {
    values: withPluginEntries(valid, {
      ...searchHeader("X-Key", "${SEARCH_HEADER}"),
      GOOGLE: { enabled: false },
    }),
    name: "Plugin entry order consumer",
    secretName: "plugin-order-key",
  });
  assertRefused(
    await request(context.app, "POST", `${shadowedAgent.agentPath}/deploy`, {
      body: { development: true },
    }),
    unboundSearchHeader("X-Key"),
    { label: "GOOGLE after google" },
  );
  await assertRevisionIds(context, shadowedAgent.agentPath, []);
  // A longer key comes after google in both orders, so it still turns google off.
  await updateSaved(
    context,
    item,
    withPluginEntries(valid, {
      ...searchHeader("X-Key", { source: "env", provider: "vault", id: "SEARCH_HEADER" }),
      "google ": { enabled: false },
    }),
  );

  // Values every Gateway accepts still save.
  for (const values of [
    approvalPolicy("never"),
    approvalPolicy("on-request"),
    approvalPolicy("on-failure"),
    password({ source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" }),
    password("${OPENCLAW_GATEWAY_PASSWORD}"),
  ]) {
    await updateSaved(context, item, values, JSON.stringify(values));
  }
});

test("Configuration save, Agent save and Kubernetes deployment refuse a plugin policy that turns off a Dedicated Codex Agent's codex plugin", async () => {
  // Finding 3096. Every Dedicated Codex Gateway runs the codex plugin: its plugin runtime enables
  // plugins.entries.codex even when the Agent selects no plugin, and the Gateway entrypoint exits
  // at every start when the Configuration turns that plugin off. Each of these used to save and
  // deploy, and the new Gateway never started. Now every save of a Configuration whose model
  // policy selects Codex refuses it, naming the setting and the fix, and deployment refuses a row
  // stored before the rule, before any revision exists.
  const context = await kubernetesRuleFixture("compute-codex-plugin-policy", ...configurationRules);
  const valid = createHarnessConfiguration("codex", "gpt-5");
  const agent = await storedRowAgent(context, valid, {
    name: "Codex plugin policy consumer",
    secretName: "codex-plugin-policy-key",
    executionMode: "dedicated",
  });
  const withPlugins = (plugins) => ({ ...valid, plugins: { ...valid.plugins, ...plugins } });
  const refused = [
    [{ enabled: false }, ["plugins.enabled", "must not be false", "Remove it"]],
    // OpenClaw compares plugin IDs trimmed and lowercased.
    [{ deny: [" Codex "] }, ["plugins.deny", "must not list codex", "Remove that item"]],
    [{ allow: ["slack"] }, ["plugins.allow", "must list codex", "Add it"]],
  ];
  for (const [plugins, refusal] of refused) {
    await refusedAtSaveAndDeploy(
      context,
      agent,
      withPlugins(plugins),
      codexPluginRefusal(...refusal),
    );
  }
  // The entrypoint stops on a list item that is not text, but so does OpenClaw on any Agent:
  // the rule for every Configuration names it first (finding 3101).
  await refusedAtSaveAndDeploy(
    context,
    agent,
    withPlugins({ allow: ["codex", 1] }),
    pluginPolicyListRefusal("allow"),
  );
  // Agent save checks the Configuration it selects: a row stored before the rule is refused.
  const [[storedPlugins, storedRefusal]] = refused;
  const other = await createAgentConfiguration(context, valid);
  await writePastOcc(context.configurationDriver, other.body.data.id, withPlugins(storedPlugins));
  assertRefused(
    await agentSave(context, agent, other.body.data.id),
    codexPluginRefusal(...storedRefusal),
  );
  await assertRevisionIds(context, agent.agentPath, []);
  // An OpenClaw Configuration does not run the codex plugin, so it saves.
  await createAgentConfiguration(context, { ...runtimeSelected, plugins: { enabled: false } });
  // Settings the entrypoint starts with save and deploy: the codex plugin's overlay turns a
  // disabled codex entry back on, and an allowlist that names codex in another case keeps it.
  const startable = withPlugins({
    allow: [" CODEX ", "slack"],
    deny: ["slack"],
    entries: { codex: { ...valid.plugins.entries.codex, enabled: false } },
  });
  await updateSaved(context, agent.item, startable);
  await deployAccepted(context, agent.agentPath);
});

test("a saved Configuration that overflows the Gateway snapshot cannot replace a dedicated Agent", async () => {
  const storage = new KubernetesConfigurationDriver({ authentication: { mode: "inCluster" } });
  const computeDriver = kubernetesRulesOn(
    "compute-gateway-size",
    { gatewayRuntime: true, privateStatus: true },
    ...configurationRules,
    "resolveHarnessConfiguration",
    "admitRevision",
    "requiresStoppedPredecessors",
  );
  const context = await fixture({
    recordOperations: true,
    configurationDriver: {
      ...createConfigurationBackend(),
      validateSize: (values) => storage.validateSize(values),
      validate: (configuration) => storage.validate(configuration),
    },
    computeDriver: {
      ...computeDriver,
      requiresAgentRuntimeCredentials: true,
      async getAgentRuntimeCredentialStatus() {
        return { transportConfigured: true };
      },
      async provisionAgentRuntimeCredentials() {
        assert.fail("the Agent already has runtime credentials");
      },
    },
  });
  const values = createHarnessConfiguration("codex", "gpt-5");
  const { agentPath, item } = await storedRowAgent(context, values, {
    name: "Gateway size",
    secretName: "gateway-size-key",
    executionMode: "dedicated",
  });
  const { id, agentId, namespaceId } = (await deployAccepted(context, agentPath)).body.data;
  await context.controller.transact((state) =>
    state.agents.compareAndSetActiveRevision(namespaceId, agentId, undefined, id),
  );
  // Leave the revision JSON one byte below the limit after OCC adds its
  // defaults. The Gateway projection alone makes this replacement too large.
  const first = await context.platformState.read((view) =>
    view.revisions.findRevision(namespaceId, agentId, id),
  );
  const baseline = { ...first.configuration, messages: { responsePrefix: "" } };
  const responsePrefix = "x".repeat(1_048_575 - Buffer.byteLength(JSON.stringify(baseline)));
  const large = { ...values, messages: { responsePrefix } };
  await updateSaved(context, item, large);
  const pending = context.controller.pendingOperations();
  assert.ok(
    pending.some(
      (operation) =>
        operation.kind === "agent_revision" &&
        operation.namespaceId === namespaceId &&
        operation.resourceId === id,
    ),
  );
  assertRefused(
    await request(context.app, "POST", `${agentPath}/deploy`, { body: { development: true } }),
    "The rendered Gateway ConfigMap exceeds 1 MiB. Shorten the Agent configuration and redeploy.",
  );
  await assertRevisionIds(context, agentPath, [id]);
  assert.deepEqual(context.controller.pendingOperations(), pending);
  await context.platformState.read(async (view) => {
    assert.equal((await view.agents.findAgent(namespaceId, agentId)).activeRevisionId, id);
    assert.equal(await view.agents.findPredecessorReplacement(namespaceId, agentId), undefined);
  });

  // The corrected deployment must actually start replacement of the same predecessor.
  await updateSaved(context, item, values);
  const next = (await deployAccepted(context, agentPath)).body.data;
  await assertRevisionIds(context, agentPath, [next.id, id]);
  const afterRecovery = context.controller.pendingOperations();
  assert.equal(afterRecovery.length, pending.length + 1);
  assert.ok(
    afterRecovery.some(
      (operation) =>
        operation.kind === "agent_revision" &&
        operation.namespaceId === namespaceId &&
        operation.resourceId === next.id,
    ),
  );
  const replacement = await context.platformState.read((view) =>
    view.agents.findPredecessorReplacement(namespaceId, agentId),
  );
  assert.equal(replacement?.predecessorRevisionId, id);
  assert.equal(replacement.candidateRevisionId, next.id);
  assert.equal(replacement.phase, "pre-stop");
});

test("Configuration save and Kubernetes deployment refuse a Dedicated Codex Configuration without the gateway password its workspace node needs", async () => {
  // Finding 3132. Where Kubernetes Compute reads Gateway private status, a Dedicated Codex Gateway
  // applies its workspace node at runtime and confirms it through OpenClaw's own Gateway client,
  // which signs in with the generated gateway password. Without gateway.auth.password the
  // Configuration saved, passed Create Agent's preflight and deploy admission, and every
  // activation then failed AGENT_GATEWAY_UNAUTHORIZED after the running revision had stopped.
  const context = await fixture({
    configurationDriver: createConfigurationBackend(),
    computeDriver: kubernetesRulesOn(
      "compute-workspace-node-password",
      { gatewayRuntime: true, privateStatus: true },
      ...configurationRules,
    ),
  });
  const valid = createHarnessConfiguration("codex", "gpt-5");
  const agent = await storedRowAgent(context, valid, {
    name: "Workspace node password consumer",
    secretName: "workspace-node-password-key",
    executionMode: "dedicated",
  });
  // The generated password reference saves and deploys.
  const admitted = await deployAccepted(context, agent.agentPath, "generated password");
  const withoutPassword = (auth) => {
    const { auth: _omitted, ...gateway } = valid.gateway;
    return { ...valid, gateway: auth === undefined ? gateway : { ...gateway, auth } };
  };
  // The trusted-proxy shape the finding used, no gateway.auth at all, and an empty one. Each is
  // refused on save naming the setting; a stored row still reads and deployment refuses it with
  // the same 400 before any revision, so the running revision keeps serving.
  const trustedProxyOnly = withoutPassword({
    mode: "trusted-proxy",
    trustedProxy: { userHeader: "x-occ-identity", allowUsers: ["occ-workspace-files"] },
    identityScopes: { "occ-workspace-files": ["operator.admin"] },
  });
  for (const values of [trustedProxyOnly, withoutPassword(undefined), withoutPassword({})]) {
    await refusedAtSaveAndDeploy(
      context,
      agent,
      values,
      KUBERNETES_WORKSPACE_NODE_PASSWORD_REFUSAL,
    );
  }
  // The refusal offers the reference on the Configuration's default env alias.
  await refusedAtSaveAndDeploy(
    context,
    agent,
    { ...withoutPassword(undefined), secrets: { defaults: { env: "custom" } } },
    kubernetesWorkspaceNodePasswordRefusal("custom"),
  );
  // Create Agent's preflight and a Preset save refuse it before anything is stored.
  assertRefused(
    await request(context.app, "POST", `/namespaces/${context.namespace.id}/agents/validate`, {
      body: {
        name: "Workspace node password preflight",
        configuration: { kind: "agent", values: trustedProxyOnly },
        executionMode: "dedicated",
      },
    }),
    KUBERNETES_WORKSPACE_NODE_PASSWORD_REFUSAL,
    { label: "preflight" },
  );
  assertRefused(
    await savePreset(context, { configuration: { values: trustedProxyOnly } }),
    KUBERNETES_WORKSPACE_NODE_PASSWORD_REFUSAL,
    { label: "Preset" },
  );
  // Only the first, accepted deployment admitted a revision.
  await assertRevisionIds(context, agent.agentPath, [admitted.body.data.id]);
  // An OpenClaw Agent never hosts that runtime node check, so it saves and deploys without one.
  const { auth: _openclawAuth, ...openclawGateway } = createHarnessConfiguration(
    "openclaw",
    "gpt-4.1",
  ).gateway;
  const openclaw = await deployableAgent(context, context.namespace, {
    values: { ...createHarnessConfiguration("openclaw", "gpt-4.1"), gateway: openclawGateway },
    name: "Workspace node password OpenClaw",
    secretName: "workspace-node-password-openclaw-key",
  });
  await deployAccepted(context, openclaw.agentPath, "OpenClaw without a password");

  // Without private status the node is in the Gateway's pod spec and nothing signs in, so the same
  // Dedicated Codex Configuration saves and deploys there.
  const podSpecContext = await fixture({
    computeDriver: kubernetesRulesOn(
      "compute-workspace-node-pod-spec",
      { gatewayRuntime: true },
      ...configurationRules,
    ),
  });
  const podSpec = await deployableAgent(podSpecContext, podSpecContext.namespace, {
    values: trustedProxyOnly,
    name: "Workspace node pod spec consumer",
    secretName: "workspace-node-pod-spec-key",
    executionMode: "dedicated",
  });
  await deployAccepted(podSpecContext, podSpec.agentPath, "node in the pod spec");
});

test("Preset save refuses a Codex approval policy every Gateway refuses, as Configuration save does", async (t) => {
  // Finding 1311: Preset save skipped the settings rules Configuration save and Agent
  // provisioning run, so a Preset with a retired or unknown Codex approval policy saved and was
  // refused only when a launch created its Configuration. A policy that waits on an unfilled
  // variable is checked as far as its written text goes, and in full once filled. The rule holds
  // on every Compute, so none of Kubernetes' own rules run here.
  const context = await saveFixture(t);
  const variables = { policy: { type: "string" }, count: { type: "number" } };
  const template = (policy) => ({ variables, configuration: { values: approvalPolicy(policy) } });
  for (const [policy, message] of [
    ["untrusted", policyRetired],
    ["always", policyEnum],
    [{ mode: "never" }, policyEnum],
    // Written text no filling makes an accepted policy, or a number variable.
    ["un{{ vars.policy }}", policyEnum],
    ["{{ vars.policy }}-never", policyEnum],
    ["{{ vars.count }}", policyEnum],
  ]) {
    assertRefused(await savePreset(context, template(policy)), message, {
      label: JSON.stringify(policy),
    });
  }
  await assertNothingStored(context);

  // A policy a filling can still make accepted saves.
  for (const [index, policy] of [
    "never",
    "on-request",
    "on-failure",
    "{{ vars.policy }}",
    "on-{{ vars.policy }}",
    "{{ vars.policy }}ever",
  ].entries()) {
    const saved = await savePreset(context, template(policy), `Accepted-${index}`);
    assert.equal(saved.status, 201, `${policy}: ${JSON.stringify(saved.body)}`);
  }
  // The filled Preset reaches the same rule on the Configuration its launch creates.
  const launched = await launchPreset(context, template("{{ vars.policy }}"), {
    policy: "untrusted",
    count: 1,
  });
  assertRefused(launched, policyRetired);
});

registerConfigurationChannelCredentialCases({
  createConfigurationBackend,
  async fixture(options) {
    const context = await fixture(options);
    return {
      context,
      request: (method, pathname, body) => request(context.app, method, pathname, { body }),
      readyAgent: (agentId, configurationId, secretName) =>
        readyAgent(context, context.namespace, agentId, configurationId, secretName),
    };
  },
  runtimeSelected,
  setting,
  assertRefused,
  unsupportedChannelRefusal,
  unboundReferenceRefusal,
  unreadableSlackReference,
  unreadableSlackTokenRefusal,
  unsubstitutedReferenceRefusal,
  unsubstitutedFallbackRefusal,
});

test("Configuration save refuses a model selection or apiKey off the primary model's provider, naming the setting", async (t) => {
  // Findings 1298 and 1299: these saved and failed only at deployment, which named no setting
  // for a fallback. The rules depend only on the Configuration, so no Agent is consulted.
  const { context, agent } = await storedConfigurationFixture("compute-model-provider-save", {
    name: "Model provider consumer",
    secretName: "model-provider-key",
  });
  const { collection, configurationDriver } = context;
  const { created, configurationId, item, agentPath, valid } = agent;
  const other = "anthropic/claude-opus-4";
  // A default model setting off the openai provider, and the refusal that names it.
  const offDefaults = (path, settings) => [
    withAgents({ defaults: { ...runtimeDefaults, ...settings } }),
    setting(`agents.defaults.${path}`, openaiOnly),
  ];
  const [imageValues, imageRefusal] = offDefaults("imageModel", { imageModel: other });
  const defaultFallback = [
    withModel({ primary: runtimeDefaults.model, fallbacks: [other] }),
    setting("agents.defaults.model.fallbacks", "must use the primary model's provider"),
  ];
  const offProvider = [
    offDefaults("subagents.model", { subagents: { model: other } }),
    [imageValues, imageRefusal],
    offDefaults("pdfModel.primary", { pdfModel: { primary: other } }),
    // Finding 1306: OpenClaw's explicit /model allowlist, on the defaults and on an Agent entry.
    offDefaults("modelPolicy.allow", { modelPolicy: { allow: [runtimeDefaults.model, other] } }),
    [
      withAgents({ entries: { main: { modelPolicy: { allow: ["openai/*", other] } } } }),
      setting("agents.entries.main.modelPolicy.allow", openaiOnly),
    ],
    // Finding 1310: OpenClaw reads openrouter:auto and openrouter:free, which have no slash, as
    // the openrouter provider's models, trimmed and in any case.
    offDefaults("subagents.model", { subagents: { model: "openrouter:auto" } }),
    offDefaults("modelPolicy.allow", { modelPolicy: { allow: [" OpenRouter:Free "] } }),
    // The provider with no model, a root model setting, and fallbacks that are not a list.
    offDefaults("subagents.model", { subagents: { model: "openai/" } }),
    [{ ...valid, tts: { summaryModel: other } }, setting("tts.summaryModel", openaiOnly)],
    [
      {
        agents: {
          defaults: {
            ...runtimeDefaults,
            subagents: { model: { primary: runtimeDefaults.model, fallbacks: other } },
          },
        },
      },
      setting("agents.defaults.subagents.model.fallbacks", "must be provider/model references"),
    ],
    [
      {
        ...valid,
        models: {
          providers: {
            anthropic: { baseUrl: "https://api.anthropic.com", apiKey: "${ANTHROPIC_API_KEY}" },
          },
        },
      },
      setting(
        "models.providers.anthropic.apiKey",
        "must be unset: the Agent's Harness authentication binding serves only openai models",
      ),
    ],
    defaultFallback,
  ];
  // One subtest per refusal, so each stands on its own. The console's Save Configuration sends
  // the PATCH; a Preset save refuses the same text.
  for (const [values, message] of offProvider) {
    await t.test(message, async () => {
      await refusedOnSave(context, values, message, { item, sentinel: "claude-opus-4" });
      const unchanged = await readConfiguration(context, item);
      assert.deepEqual(unchanged, created.body.data, JSON.stringify(values));
    });
  }

  // A row stored before the fallback rule still reads; Agent save and deployment name it.
  await t.test("a stored fallback on another provider", async () => {
    const entryFallback = withAgents({
      entries: { main: { model: { primary: runtimeDefaults.model, fallbacks: [other] } } },
    });
    for (const [label, values, message] of [
      ["default fallback", ...defaultFallback],
      [
        "entry fallback",
        entryFallback,
        setting("agents.entries.main.model.fallbacks", "must use the primary model's provider"),
      ],
    ]) {
      await refusedAtAgentSave(context, agent, values, message, label);
      assertRefused(
        await request(context.app, "POST", `${agentPath}/deploy`, { body: { development: true } }),
        message,
        { label },
      );
      // Refused before a revision exists.
      await assertRevisionIds(context, agentPath, [], label);
      await writePastOcc(configurationDriver, configurationId, valid);
    }
  });

  // Finding 1310: deployment reads an OpenRouter compatibility selector as save does, so a row
  // stored before the rule is refused by name before a revision exists.
  await t.test("a stored OpenRouter compatibility selector", async () => {
    const values = {
      agents: { defaults: { ...runtimeDefaults, heartbeat: { model: "openrouter:auto" } } },
    };
    const message = setting("agents.defaults.heartbeat.model", openaiOnly);
    await writePastOcc(configurationDriver, configurationId, values);
    assertRefused(
      await request(context.app, "POST", `${agentPath}/deploy`, { body: { development: true } }),
      message,
    );
    await assertRevisionIds(context, agentPath, []);
    await writePastOcc(configurationDriver, configurationId, valid);
  });

  // A Configuration whose model policy selects the Codex Harness runs as Dedicated Codex, which
  // takes no provider apiKey at all.
  const codexDefaults = {
    model: "codex/gpt-5",
    models: { "codex/gpt-5": { agentRuntime: { id: "codex" } } },
  };
  const codexItem = async () => {
    const codex = await request(context.app, "POST", collection, {
      body: { kind: "agent", values: { agents: { defaults: codexDefaults } } },
    });
    assert.equal(codex.status, 201, JSON.stringify(codex.body));
    return `${collection}/${codex.body.data.id}`;
  };
  await t.test("a provider apiKey on Dedicated Codex", async () => {
    const codex = await codexItem();
    // A null key is still set: deployment refuses it, so save does too.
    for (const apiKey of ["${OPENAI_API_KEY}", null]) {
      const values = {
        agents: { defaults: codexDefaults },
        models: { providers: { codex: { apiKey } } },
      };
      const message = codexApiKeyRefusal("models.providers.codex.apiKey");
      await refusedOnSave(context, values, message, { item: codex });
    }
  });

  // Finding 1306: Dedicated Codex qualifies each /model allowlist entry as it does a models
  // policy key, so an entry needs its provider, and OpenClaw calls media and voice models
  // directly, which Codex does not serve.
  await t.test("an allowlist entry, media or voice model on Dedicated Codex", async () => {
    const codex = await codexItem();
    const unset =
      "must be unset: Dedicated Codex serves chat models only, not media or voice models";
    for (const [defaults, message] of [
      [
        { modelPolicy: { allow: ["codex/gpt-5", "gpt-5"] } },
        setting(
          "agents.defaults.modelPolicy.allow",
          "must select codex/<model>, the provider of the Agent's Harness authentication binding",
        ),
      ],
      [
        { mediaModels: { image: "codex/gpt-image-1" } },
        setting("agents.defaults.mediaModels.image", unset),
      ],
      [
        { mediaModels: { video: { primary: "codex/sora-2", fallbacks: [] } } },
        setting("agents.defaults.mediaModels.video", unset),
      ],
      [{ voiceModel: "codex/gpt-realtime" }, setting("agents.defaults.voiceModel", unset)],
    ]) {
      const values = { agents: { defaults: { ...codexDefaults, ...defaults } } };
      await refusedOnSave(context, values, message, { item: codex });
    }
    // A qualified entry or wildcard saves.
    const allowed = {
      agents: {
        defaults: { ...codexDefaults, modelPolicy: { allow: ["codex/gpt-5", "codex/*"] } },
      },
    };
    await updateSaved(context, codex, allowed);
  });

  // Oracle: a caller who may update Configurations but not read Agents gets the same answer for
  // the Configuration an Agent uses as for one no Agent uses, and nothing names the Agent.
  await t.test("a caller who cannot read the Agent learns nothing about it", async () => {
    const unused = await request(context.app, "POST", collection, {
      body: { kind: "agent", values: valid },
    });
    assert.equal(unused.status, 201, JSON.stringify(unused.body));
    const role = context.roles.find(({ id }) => id === "role-configuration-integration");
    // The same PATCH to the used and the unused Configuration; a denial may name only the ID
    // its request sent.
    const answers = (values, status) =>
      assertSameAnswer(
        (id) => request(context.app, "PATCH", `${collection}/${id}`, { body: { values } }),
        [item.split("/").at(-1), unused.body.data.id],
        { status, label: JSON.stringify(values) },
      );
    role.permissions = [
      { action: "read", resourceKind: "configuration" },
      { action: "update", resourceKind: "configuration" },
    ];
    const memberAgentRead = await request(context.app, "GET", agentPath);
    assert.equal(memberAgentRead.status, 403, JSON.stringify(memberAgentRead.body));
    const refused = await answers(imageValues, 400);
    assert.equal(refused.message, imageRefusal);
    await answers(valid, 200);
    // A zero-grant member gets the uniform 403, whatever the values.
    role.permissions = [];
    for (const values of [valid, imageValues]) {
      const denied = await answers(values);
      assert.equal(denied.code, "FORBIDDEN");
    }
  });
});

test("Preset save refuses a model selection or apiKey off the primary model's provider, as Configuration save does", async (t) => {
  // Finding 1305: Preset saves skipped the rules of findings 1298 and 1299, so a Preset whose
  // defaults selected another provider saved and was refused only when a launch created its
  // Configuration. A provider that waits on an unfilled variable is checked once filled.
  const context = await saveFixture(
    t,
    kubernetesRules("compute-model-provider-preset", ...configurationRules),
  );
  const other = "anthropic/claude-opus-4";
  const variables = {
    model: { type: "string" },
    provider: { type: "string" },
    key: { type: "string" },
    count: { type: "number" },
  };
  const inputs = { model: "gpt-5", provider: "openai", key: "OPENAI_API_KEY", count: 1 };
  // The primary model's provider is written; its model waits on a variable.
  const templated = {
    model: "openai/{{ vars.model }}",
    models: { "openai/{{ vars.model }}": { agentRuntime: { id: "openclaw" } } },
  };
  const withTemplatedDefaults = (settings) =>
    withAgents({ defaults: { ...templated, ...settings } });
  const variableFallbackDefaults = () => ({
    model: { primary: templated.model, fallbacks: ["{{ vars.provider }}/gpt-5-mini"] },
    models: {
      ...templated.models,
      "{{ vars.provider }}/gpt-5-mini": { agentRuntime: { id: "openclaw" } },
    },
  });
  const refused = [
    [
      { agents: { defaults: { ...runtimeDefaults, imageModel: other } } },
      setting("agents.defaults.imageModel", openaiOnly),
    ],
    [
      withTemplatedDefaults({ subagents: { model: "anthropic/{{ vars.model }}" } }),
      setting("agents.defaults.subagents.model", openaiOnly),
    ],
    [
      withTemplatedDefaults({
        model: { primary: templated.model, fallbacks: ["anthropic/{{ vars.model }}"] },
      }),
      setting("agents.defaults.model.fallbacks", "must use the primary model's provider"),
    ],
    [
      {
        ...runtimeSelected,
        models: { providers: { anthropic: { apiKey: "${ANTHROPIC_API_KEY}" } } },
      },
      setting(
        "models.providers.anthropic.apiKey",
        "must be unset: the Agent's Harness authentication binding serves only openai models",
      ),
    ],
    [
      { agents: { defaults: templated }, models: { providers: { openai: { apiKey: "${KEY}" } } } },
      setting(
        "models.providers.openai.apiKey",
        "must be ${OPENAI_API_KEY} or an env SecretRef to OPENAI_API_KEY, which the Agent's Harness authentication binding supplies",
      ),
    ],
    // A number variable that is the whole selection fills it with no string.
    [
      { agents: { defaults: { ...runtimeDefaults, pdfModel: "{{ vars.count }}" } } },
      setting("agents.defaults.pdfModel", "must be provider/model references"),
    ],
    // Finding 1306: an allowlist entry is checked like a selection, a written provider at save.
    [
      withTemplatedDefaults({ modelPolicy: { allow: ["anthropic/{{ vars.model }}"] } }),
      setting("agents.defaults.modelPolicy.allow", openaiOnly),
    ],
    [
      {
        agents: { defaults: { ...runtimeDefaults, modelPolicy: { allow: ["{{ vars.count }}"] } } },
      },
      setting("agents.defaults.modelPolicy.allow", "must be provider/model references"),
    ],
    // Finding 1310: an OpenRouter compatibility selector names the openrouter provider.
    [
      withTemplatedDefaults({ utilityModel: "openrouter:free" }),
      setting("agents.defaults.utilityModel", openaiOnly),
    ],
    // A fallback and a policy key whose provider waits on a variable leave the rest checked.
    [
      withAgents({ defaults: { ...variableFallbackDefaults(), imageModel: other } }),
      setting("agents.defaults.imageModel", openaiOnly),
    ],
    // So does an Agent entry whose model's provider waits on one.
    [
      {
        agents: {
          defaults: { ...templated, imageModel: other },
          entries: { main: { model: "{{ vars.provider }}/{{ vars.model }}" } },
        },
      },
      setting("agents.defaults.imageModel", openaiOnly),
    ],
    [
      {
        agents: {
          defaults: { ...templated, imageModel: other },
          entries: { main: { model: { primary: "{{ vars.provider }}/{{ vars.model }}" } } },
        },
      },
      setting("agents.defaults.imageModel", openaiOnly),
    ],
    // A variable in another secrets source leaves the apiKey reference checked.
    [
      {
        agents: { defaults: templated },
        secrets: { providers: { other: { source: "env", allowlist: ["{{ vars.key }}"] } } },
        models: {
          providers: { openai: { apiKey: { source: "env", provider: "default", id: "KEY" } } },
        },
      },
      setting(
        "models.providers.openai.apiKey",
        "must be ${OPENAI_API_KEY} or an env SecretRef to OPENAI_API_KEY, which the Agent's Harness authentication binding supplies",
      ),
    ],
    // As the standard Codex Preset, plus an apiKey Dedicated Codex never takes.
    [
      {
        agents: {
          defaults: {
            model: "codex/{{ vars.model }}",
            models: { "codex/{{ vars.model }}": { agentRuntime: { id: "codex" } } },
          },
        },
        models: { providers: { codex: { apiKey: "${OPENAI_API_KEY}" } } },
      },
      codexApiKeyRefusal("models.providers.codex.apiKey"),
    ],
  ];
  const launch = (template) => launchPreset(context, template, inputs);
  for (const [index, [values, message]] of refused.entries()) {
    const label = JSON.stringify(values);
    await t.test(`refuses Preset ${index}: ${message}`, async () => {
      const template = { variables, configuration: { values } };
      assertRefused(await savePreset(context, template), message, {
        label,
        sentinel: "claude-opus-4",
      });
      // The same message as the Configuration a launch would create.
      assertRefused(await launch(template), message, { label });
    });
  }
  await assertNothingStored(context);

  // A selection, fallback, provider key or apiKey whose provider (or key source) waits on a
  // variable saves and is checked once filled; so is a primary whose provider does, which
  // selects no supported provider yet.
  await t.test("accepts a Preset whose provider waits on a variable", async () => {
    const unresolvedPrimary = withAgents({
      defaults: {
        model: "{{ vars.provider }}/{{ vars.model }}",
        models: {
          "{{ vars.provider }}/{{ vars.model }}": { agentRuntime: { id: "openclaw" } },
        },
        imageModel: other,
      },
    });
    const accepted = [
      {
        agents: {
          defaults: {
            ...templated,
            imageModel: "{{ vars.provider }}/gpt-image-1",
            subagents: { model: "{{ vars.model }}" },
            modelPolicy: { allow: ["{{ vars.provider }}/gpt-5", "openai/{{ vars.model }}"] },
          },
        },
        models: {
          providers: {
            "{{ vars.provider }}": { apiKey: "${ANTHROPIC_API_KEY}" },
            openai: { apiKey: { source: "env", provider: "default", id: "{{ vars.key }}" } },
          },
        },
      },
      withAgents({ defaults: variableFallbackDefaults() }),
      unresolvedPrimary,
      // An Agent entry's fallback, and an apiKey SecretRef whose default env alias, secrets source
      // name or source body waits on a variable.
      {
        agents: {
          defaults: templated,
          entries: {
            main: {
              model: { primary: templated.model, fallbacks: ["{{ vars.provider }}/gpt-5-mini"] },
            },
          },
        },
      },
      ...[
        { defaults: { env: "{{ vars.key }}" } },
        { providers: { "{{ vars.key }}": { source: "env" } } },
        { providers: { "vault-env": { source: "{{ vars.key }}" } } },
      ].map((secrets) => ({
        agents: { defaults: templated },
        secrets,
        models: {
          providers: {
            openai: { apiKey: { source: "env", provider: "vault-env", id: "OPENAI_API_KEY" } },
          },
        },
      })),
    ];
    for (const [index, values] of accepted.entries()) {
      const template = { variables, configuration: { values } };
      const saved = await savePreset(context, template, `Templated-${index}`);
      assert.equal(saved.status, 201, `${JSON.stringify(values)}: ${JSON.stringify(saved.body)}`);
    }
    // Filled with another provider, the launch's Configuration is refused by name.
    const launched = await launch({ variables, configuration: { values: unresolvedPrimary } });
    assertRefused(launched, setting("agents.defaults.imageModel", openaiOnly));
  });

  // Every shipped Preset still saves.
  await t.test("accepts every shipped Preset", async () => {
    const files = [
      ...(await readdir(new URL("../../deploy/presets/", import.meta.url)))
        .filter((file) => file.endsWith(".json"))
        .map((file) => new URL(`../../deploy/presets/${file}`, import.meta.url)),
      new URL("../../deploy/examples/slack-team-preset.json", import.meta.url),
    ];
    assert.ok(files.length >= 5);
    for (const file of files) {
      const preset = JSON.parse(await readFile(file, "utf8"));
      const saved = await request(context.app, "POST", context.presets, { body: preset });
      assert.equal(saved.status, 201, `${file}: ${JSON.stringify(saved.body)}`);
      if (file.pathname.endsWith("/slack-team-preset.json")) {
        const modelSourceId = `cs_${randomUUID()}`;
        const slackAppSourceId = `cs_${randomUUID()}`;
        const slackBotSourceId = `cs_${randomUUID()}`;
        // The Console renders model access separately from the Gateway's Slack bindings.
        const preview = renderPresetTemplate(saved.body.data.template, {
          name: "Slack team",
          namespaceId: context.namespace.id,
          model: "gpt-5",
          modelSourceId,
          slackAppSourceId,
          slackBotSourceId,
          slackOwnerId: "U0123456789",
          slackChannelId: "C0123456789",
        });
        assert.deepEqual(preview.agent.harnessAuth, {
          method: "credential_source",
          sourceId: modelSourceId,
        });
        assert.deepEqual(preview.configuration.values.channels.slack.channels.C0123456789.users, [
          "U0123456789",
        ]);
        assert.deepEqual(preview.configuration.secretBindings, {
          SLACK_APP_TOKEN: {
            source: {
              kind: "credential_source",
              namespaceId: context.namespace.id,
              id: slackAppSourceId,
            },
            delivery: { type: "env" },
          },
          SLACK_BOT_TOKEN: {
            source: {
              kind: "credential_source",
              namespaceId: context.namespace.id,
              id: slackBotSourceId,
            },
            delivery: { type: "env" },
          },
        });
        // Preset save still refuses a Source paired with a Secret ID or a foreign Namespace.
        for (const [label, field, value] of [
          ["wrong-id-kind", "id", `sec_${randomUUID()}`],
          ["foreign-namespace", "namespaceId", `ns_${randomUUID()}`],
        ]) {
          const invalid = structuredClone(preset);
          invalid.name = `slack-team-${label}`;
          invalid.template.configuration.secretBindings.SLACK_BOT_TOKEN.source[field] = value;
          const refused = await request(context.app, "POST", context.presets, { body: invalid });
          assert.equal(refused.status, 400, `${label}: ${JSON.stringify(refused.body)}`);
          assert.equal(refused.body.error.code, "INVALID_REQUEST");
        }
      }
    }
  });
});

test("Configuration and Preset saves refuse an OpenRouter compatibility selector as a model primary or fallback, as deployment does", async (t) => {
  // Finding 1320: the fallback rule kept only references with a slash, so a Codex primary with
  // an openrouter:auto fallback saved. Every deployment refuses a model selection without a
  // slash, OpenClaw's openrouter:auto and openrouter:free included, so every save refuses it
  // with deployment's text, which names the setting (finding 1828). Other settings still read
  // the two selectors as the openrouter provider's models (finding 1310).
  const context = await saveFixture(
    t,
    kubernetesRules("compute-openrouter-fallbacks", ...configurationRules),
  );
  const codex = {
    model: "codex/gpt-5",
    models: { "codex/gpt-5": { agentRuntime: { id: "codex" } } },
  };
  const codexModel = (model) => ({ agents: { defaults: { ...codex, model } } });
  const { created, item } = await createSavedConfiguration(context, codexModel(codex.model));
  for (const [values, path] of [
    [codexModel({ primary: codex.model, fallbacks: ["openrouter:auto"] }), "agents.defaults"],
    [codexModel({ primary: codex.model, fallbacks: [" OpenRouter:Free "] }), "agents.defaults"],
    [
      {
        agents: {
          defaults: codex,
          entries: { main: { model: { primary: codex.model, fallbacks: ["openrouter:free"] } } },
        },
      },
      "agents.entries.main",
    ],
    [codexModel({ primary: "openrouter:auto", fallbacks: ["codex/gpt-5"] }), "agents.defaults"],
    [
      codexModel({
        primary: "openrouter:auto",
        fallbacks: ["openrouter:free", "openrouter/meta/m"],
      }),
      "agents.defaults",
    ],
    [
      codexModel({ primary: "openrouter/meta/m", fallbacks: [" OpenRouter:Auto "] }),
      "agents.defaults",
    ],
  ]) {
    await refusedOnSave(context, values, providerModel(path), { item });
  }
  await assertNothingStored(context, [`${created.body.data.id}.json`]);

  // A Preset selector that waits on a variable is checked once filled: a default fills it here.
  const waiting = codexModel({ primary: codex.model, fallbacks: ["openrouter:{{ vars.kind }}"] });
  const filled = await savePreset(context, {
    variables: { kind: { type: "string", default: "auto" } },
    configuration: { values: waiting },
  });
  assertRefused(filled, providerModel("agents.defaults"));
  const deferred = await savePreset(
    context,
    { variables: { kind: { type: "string" } }, configuration: { values: waiting } },
    "OpenRouter-deferred",
  );
  assert.equal(deferred.status, 201, JSON.stringify(deferred.body));

  // Fallbacks on the primary model's provider save, and so do the selectors outside the model
  // selection. Only the two selectors name openrouter there: another bare name is an alias.
  for (const [index, values] of [
    codexModel({ primary: codex.model, fallbacks: ["codex/gpt-5-mini"] }),
    // The codex selectable models would name another provider than this primary's, which save
    // refuses as deployment does (finding 3020).
    {
      agents: {
        defaults: { model: { primary: "openrouter/meta/m", fallbacks: ["openrouter/meta/n"] } },
      },
    },
    {
      agents: {
        defaults: {
          ...codex,
          subagents: { model: "openrouter:auto-1" },
          heartbeat: { model: "my-openrouter:free" },
        },
      },
    },
  ].entries()) {
    const label = JSON.stringify(values);
    await updateSaved(context, item, values, label);
    const preset = await savePreset(context, { configuration: { values } }, `Accepted-${index}`);
    assert.equal(preset.status, 201, `${label}: ${JSON.stringify(preset.body)}`);
  }
});

registerConfigurationOwnershipCases(configurationHttpLifecycleFixtures);

test("Deploy rejects Configuration content that selects no supported Harness runtime with a 400", async () => {
  const computeDriver = createReadyComputeDriver("compute-configuration-integration", {
    implementation: "integration-compute-substrate",
    validateHarnessAuth() {},
  });
  const { namespace, ...context } = await fixture({ computeDriver });
  // An OpenAI model with no agentRuntime policy is valid to store but cannot select a Harness.
  const { agentPath } = await deployableAgent(context, namespace, {
    values: { agents: { defaults: { model: "openai/gpt-4.1" } } },
    name: "Runtime-less consumer",
    secretName: "runtime-less-model-key",
  });

  const deployed = await request(context.app, "POST", `${agentPath}/deploy`, {
    body: { development: true },
  });
  // The Agent exists and is visible, so a Configuration content problem is not a 404.
  assert.equal(deployed.status, 400, JSON.stringify(deployed.body));
  assert.equal(deployed.body.error.code, "INVALID_REQUEST");
  assert.equal(
    deployed.body.error.message,
    runtimeIdRequired('agents.defaults.models["openai/gpt-4.1"]', "openclaw"),
  );
  const unchanged = await request(context.app, "GET", agentPath);
  assert.equal(unchanged.status, 200);
});

test("Configuration operations fail closed when no ConfigurationDriver is selected", async () => {
  const { namespace, ...context } = await fixture({ configurationDriver: null });
  const unavailable = await request(
    context.app,
    "POST",
    `/namespaces/${namespace.id}/configurations`,
    { body: { kind: "agent", values: { model: "gpt-test" } } },
  );
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error.code, "DEPENDENCY_UNAVAILABLE");
});

test("Configuration creation, update and deletion persist when mutation audits fail", async () => {
  class FailingConfigurationAuditSink extends InMemoryAuditSink {
    async append(event) {
      if (event.resource.kind === "configuration" && event.kind === "mutation") {
        throw new Error("The durable mutation audit is unavailable.");
      }
      return super.append(event);
    }
  }

  const configurationDriver = createConfigurationBackend();
  const { app, namespace, collection, controller } = await fixture({
    configurationDriver,
    auditSink: new FailingConfigurationAuditSink(),
  });
  const created = await request(app, "POST", collection, {
    body: { kind: "agent", values: { model: "gpt-original" } },
  });
  assert.equal(created.status, 201);
  const id = created.body.data.id;
  const item = `${collection}/${id}`;
  const persisted = () =>
    controller.transact((state) => state.configurations.findConfiguration(namespace.id, id));
  assert.equal((await persisted()).generation, 1);
  assert.deepEqual(configurationDriver.storedConfigurations(), [created.body.data]);

  // A missing audit row must not trigger compensation of an authorized external update.
  const values = { model: "gpt-updated" };
  const updated = await request(app, "PATCH", item, { body: { values } });
  assert.equal(updated.status, 200);
  assert.equal((await persisted()).generation, 2);
  assert.deepEqual(configurationDriver.storedConfigurations(), [updated.body.data]);
  const current = await request(app, "GET", item);
  assert.equal(current.status, 200);
  assert.deepEqual(current.body.data.values, values);

  assert.equal((await request(app, "DELETE", item)).status, 204);
  assert.equal(await persisted(), undefined);
  assert.deepEqual(configurationDriver.storedConfigurations(), []);
  assert.equal((await request(app, "GET", item)).status, 404);
});

registerFilesystemConfigurationCredentialCase(configurationHttpLifecycleFixtures);

test("Without Kubernetes Compute, Configuration and Preset saves refuse what every Compute refuses", async (t) => {
  // Findings 1189-1191: a Compute without validateConfiguration (Docker) relies on the shared
  // model provider rules and the Configuration Driver alone. Preset saves skipped the shared
  // rules, header names no HTTP client sends were stored, and plausible credential header
  // names (version, dot and new words) took literals.
  const context = await saveFixture(t);
  const { created, item } = await createSavedConfiguration(context, {});
  const sentinel = `synthetic-model-rule-credential-${randomUUID()}`;
  // gateway/m is selected, so a catalog row for it is not refused first (finding 3019).
  const gateway = (settings) => ({
    agents: { defaults: { model: "gateway/m" } },
    models: { providers: { gateway: settings } },
  });
  const field = (path) => `/models/providers/gateway/${path}`;
  // Finding 1218: the refusal names the header up to its first invalid character, never past it.
  const invalidName = (name, path = "models.providers.gateway.headers") =>
    setting(path, `must use valid HTTP header names, not ${JSON.stringify(name)}`);
  // The models list rules are in the models setting test above.
  const refused = [
    [gateway({ headers: { "x-api-key ": sentinel } }), invalidName("x-api-key…")],
    // A name a Preset variable filled is refused here, so the person can find it.
    [gateway({ headers: { "X-Trace": "t", "Bad Header": "v" } }), invalidName("Bad…")],
    // A credential pasted into the name is never echoed.
    [
      gateway({ headers: { [`Authorization: Bearer ${sentinel}`]: "v" } }),
      invalidName("Authorization…"),
    ],
    // Finding 1222: nor whole when pasted alone, before a newline: the echo stops at 23 characters.
    [gateway({ headers: { [`${sentinel}\n`]: "v" } }), invalidName(`${sentinel.slice(0, 23)}…`)],
    [
      gateway({ models: [{ id: "m", request: { headers: { Authorizatioн: sentinel } } }] }),
      invalidName("Authorizatio…", "models.providers.gateway.models.0.request.headers"),
    ],
    [gateway({ baseUrl: "ftp://models.example.test" }), absoluteUrl(field("baseUrl"))],
    // Finding 1243: OpenClaw renders the `$${HOST}` escape as the literal text `${HOST}`, so it is
    // no environment reference and the URL is checked as written.
    [gateway({ baseUrl: "ftp://$${HOST}/v1" }), absoluteUrl(field("baseUrl"))],
    // Finding 1244: a user name or password in a model endpoint is a credential, as in a proxy URL.
    [
      gateway({
        models: [{ id: "m", baseUrl: `https://user:${sentinel}@models.example.test/v1` }],
      }),
      userinfo(field("models/0/baseUrl")),
    ],
    // Finding 1250: an environment reference the runtime fills in the host or port, where the URL
    // does not parse as written, leaves the user name and password a literal.
    [
      gateway({ baseUrl: `https://user:${sentinel}@models.example.test:\${MODEL_PORT}/v1` }),
      userinfo(field("baseUrl")),
    ],
    [
      gateway({
        request: {
          proxy: {
            mode: "explicit-proxy",
            url: `http://u:${sentinel}@\${PROXY_HOST}:\${PROXY_PORT}`,
          },
        },
      }),
      userinfo(field("request/proxy/url")),
    ],
    // The runtime renders a reference's fallback when the variable is unset.
    [
      gateway({ baseUrl: `https://\${MODEL_HOST:-user:${sentinel}@models.example.test}/v1` }),
      userinfo(field("baseUrl")),
    ],
    [
      gateway({
        request: {
          proxy: { mode: "explicit-proxy", url: `\${PROXY_URL:-http://u:${sentinel}@proxy:3128}` },
        },
      }),
      userinfo(field("request/proxy/url")),
    ],
    // One reference set and another unset: https://setu:<password>@models.example.test.
    [
      gateway({ baseUrl: `https://\${A_HOST:-h/}\${B_USER:-u:${sentinel}@models.example.test}` }),
      userinfo(field("baseUrl")),
    ],
    // The URL parser ends the user name at the last `@`, inside brackets too.
    [
      gateway({ baseUrl: `https://[\${MODEL_HOST}user:${sentinel}@models.example.test/]` }),
      userinfo(field("baseUrl")),
    ],
    // Credential header names the widened rule matches take only references.
    ...[
      "Authentication",
      "X-Authentication",
      "X-JWT",
      "X-JWT-Assertion",
      "X-Client-Assertion",
      "X-Hmac",
      "X-Otp",
      "X-Pin",
      "X-Pwd",
      "X-Pass",
      "X-License",
      "X-Api-Key-V2",
      "x-signature-v1",
      "x.authorization",
      "x.token",
    ].map((name) => [
      gateway({ headers: { [name]: sentinel } }),
      literalModelKey(field(`headers/${name}`)),
    ]),
  ];
  for (const [values, message] of refused) {
    await refusedOnSave(context, values, message, { item, sentinel });
  }
  await assertNothingStored(context, [`${created.body.data.id}.json`]);

  // Benign names and a bearer reference under an Authentication header still save.
  await acceptedOnSave(
    context,
    gateway({
      headers: {
        Authentication: "Bearer ${GATEWAY_TOKEN}",
        "X-Partition-Key": "p",
        "X-Shard-Key": "s",
        "X-Sort-Key": "s",
        "X-Dedup-Key": "d",
        "X-Passthrough": "on",
        "X-Pinned-Version": "1",
        "x-api-key-version": "2",
      },
      models: [{ id: "m", request: { headers: { "x.trace.id": "t" } } }],
      // Finding 1250: an environment reference with a fallback that holds no user name.
      baseUrl: "https://${MODEL_HOST:-models.example.test}/v1",
      request: {
        proxy: { mode: "explicit-proxy", url: "${PROXY_URL:-http://proxy.example:3128}" },
      },
    }),
  );
  // A variable without a default is checked when its Configuration is created, not before.
  const variables = {
    url: { type: "string" },
    api: { type: "string" },
    header: { type: "string" },
    port: { type: "string" },
  };
  const templated = await savePreset(
    context,
    {
      variables,
      configuration: {
        values: gateway({
          baseUrl: "{{ vars.url }}",
          api: "{{ vars.api }}",
          models: [
            { id: "m", baseUrl: "https://{{ vars.url }}/v1" },
            { id: "n", baseUrl: "{{ vars.url }}/v1" },
            { id: "o", baseUrl: "http://localhost:{{ vars.port }}/v1" },
            { id: "p", baseUrl: "http://[{{ vars.url }}]:8080/v1" },
            { id: "q", baseUrl: "http{{ vars.port }}://models.example.test" },
            // Finding 1243: a variable may split the scheme, follow an IPv6 address as its port,
            // or sit beside many others.
            { id: "r", baseUrl: "ht{{ vars.port }}://models.example.test" },
            { id: "t", baseUrl: "http://[::1]{{ vars.port }}/v1" },
            {
              id: "s",
              baseUrl:
                "https://{{ vars.url }}.{{ vars.api }}.{{ vars.header }}.{{ vars.port }}.test:{{ vars.port }}/{{ vars.url }}",
            },
            // Finding 1250: an `@` in the path, query or fragment is no user name.
            { id: "u", baseUrl: "https://{{ vars.url }}/models/m@2024?at=a@b#c@d" },
            {
              id: "v",
              request: {
                proxy: { mode: "explicit-proxy", url: "http://{{ vars.url }}:{{ vars.port }}" },
              },
            },
          ],
          headers: {
            "{{ vars.header }}": "v",
            "X-{{ vars.header }}-Trace": "t",
            // A bearer reference under a name a variable completes, as under Authorization.
            "Authorization{{ vars.header }}": "Bearer ${GATEWAY_TOKEN}",
          },
        }),
      },
    },
    "Templated",
  );
  assert.equal(templated.status, 201, JSON.stringify(templated.body));
  // Finding 1214: an escaped token, or a default that reads like one, stays literal text in the
  // launch render, so it is checked as written: these saved and then failed every launch.
  // Finding 1251: a name whose first character is invalid is named by that character's code
  // point, not an empty quote.
  const startsWith = (path = "models.providers.gateway.headers") =>
    setting(path, "must use valid HTTP header names, not one that starts with U+007B");
  for (const [values, message, agent] of [
    [gateway({ headers: { "\\{{ vars.header }}": "v" } }), startsWith()],
    [
      gateway({ headers: { "Authorization\\{{ vars.header }}": "v" } }),
      invalidName("Authorization…"),
    ],
    [gateway({ headers: { "\\{{ vars.undeclared }}": "v" } }), startsWith()],
    [gateway({ headers: { "{{ vars.literal }}": "v" } }), startsWith()],
    // A placeholder outside configuration renders the same text but does not admit it.
    [
      gateway({ headers: { "\\{{ vars.header }}": "v" } }),
      startsWith(),
      { name: "{{ vars.header }}" },
    ],
    [gateway({ baseUrl: "\\{{ vars.url }}" }), absoluteUrl(field("baseUrl"))],
    // Finding 1220: the same text as a placeholder elsewhere is still literal here.
    [
      {
        models: {
          providers: {
            gateway: { headers: { "{{ vars.header }}": "v" } },
            other: { headers: { "\\{{ vars.header }}": "v" } },
          },
        },
      },
      startsWith("models.providers.other.headers"),
    ],
    [
      gateway({
        headers: { "{{ vars.url }}": "v" },
        models: [{ id: "m", baseUrl: "\\{{ vars.url }}" }],
      }),
      absoluteUrl(field("models/0/baseUrl")),
    ],
    [
      gateway({ headers: { "{{ vars.header }}": "v" }, api: "{{ vars.literal }}" }),
      modelApi(field("api")),
    ],
    // Finding 1221: the text around a variable is checked with a stand-in for it. The refusal shows
    // the variable's placeholder up to the first invalid literal character.
    [gateway({ headers: { "{{ vars.header }} ": "v" } }), invalidName("{{ vars.header }}…")],
    [
      gateway({ headers: { "X-{{ vars.header }}\u200b": "v" } }),
      invalidName("X-{{ vars.header }}…"),
    ],
    [gateway({ headers: { "\\{{ vars.url }}-{{ vars.header }}": "v" } }), startsWith()],
    [gateway({ baseUrl: "ftp://{{ vars.url }}" }), absoluteUrl(field("baseUrl"))],
    [
      gateway({ models: [{ id: "m", baseUrl: "https://models {{ vars.url }}.test" }] }),
      absoluteUrl(field("models/0/baseUrl")),
    ],
    // Finding 1243: a literal scheme other than http(s) is refused however many variables follow.
    [
      gateway({
        baseUrl: "ftp://{{ vars.url }}{{ vars.api }}{{ vars.header }}{{ vars.port }}{{ vars.url }}",
      }),
      absoluteUrl(field("baseUrl")),
    ],
    // Finding 1244: the text around a variable names a credential header, which takes no literal,
    // and a variable in a model endpoint's user name or password fills a credential.
    [
      gateway({ headers: { "Authorization{{ vars.header }}": "Bearer synthetic" } }),
      literalModelKey(field("headers/Authorization{{ vars.header }}")),
    ],
    [
      gateway({ baseUrl: "https://user:{{ vars.url }}@models.example.test/v1" }),
      userinfo(field("baseUrl")),
    ],
    // Finding 1250: so is literal userinfo, or a variable that is the whole of it, where a variable
    // fills the host or port and the URL does not parse until filled.
    ...[
      ["baseUrl", `https://user:${sentinel}@{{ vars.url }}/v1`],
      ["baseUrl", "https://{{ vars.header }}@{{ vars.url }}/v1"],
      ["baseUrl", `{{ vars.url }}://user:${sentinel}@{{ vars.api }}/v1`],
      // A baseUrl needs literal slashes after its scheme (finding 1259); a proxy URL does not.
      ["request/proxy/url", `https:{{ vars.url }}//user:${sentinel}@{{ vars.api }}/v1`],
      ["baseUrl", `https://[{{ vars.url }}user:${sentinel}@models.test/]`],
      ["models/0/baseUrl", `https://user:${sentinel}@models.test:{{ vars.port }}/v1`],
      ["request/proxy/url", `http://u:${sentinel}@{{ vars.url }}`],
      // A variable scheme may be socks5, where a backslash stays in the user name.
      ["request/proxy/url", `{{ vars.api }}://u\\x:${sentinel}@{{ vars.url }}:{{ vars.port }}`],
      ["models/0/request/proxy/url", `http://u:${sentinel}@proxy:{{ vars.port }}`],
    ].map(([path, url]) => {
      // A proxy URL sits beside its mode, and a model row has an id.
      const proxy = { request: { proxy: { mode: "explicit-proxy", url } } };
      const settings = path.endsWith("proxy/url") ? proxy : { baseUrl: url };
      const row = path.startsWith("models/") ? { models: [{ id: "m", ...settings }] } : settings;
      return [gateway(row), userinfo(field(path))];
    }),
    // A model row's credential header is matched as the text around its variables too.
    [
      gateway({
        models: [{ id: "m", headers: { "Authorization{{ vars.header }}": "Bearer synthetic" } }],
      }),
      literalModelKey(field("models/0/headers/Authorization{{ vars.header }}")),
    ],
  ]) {
    const escaped = await savePreset(context, {
      variables: { ...variables, literal: { type: "string", default: "{{ vars.header }}" } },
      agent,
      configuration: { values },
    });
    assertRefused(escaped, message, { sentinel });
  }
  // A default that fills a header name is a literal name: a credential name takes no literal.
  const filledCredential = await savePreset(context, {
    variables: { header: { type: "string", default: "x-api-key" } },
    configuration: { values: gateway({ headers: { "{{ vars.header }}": sentinel } }) },
  });
  assertBadRequest(filledCredential, sentinel);
  assert.match(filledCredential.body.error.message, /holds a credential value inline/);
  // A default is checked like any value.
  const defaulted = await savePreset(context, {
    variables: { url: { type: "string", default: "ftp://models.example.test" } },
    configuration: { values: gateway({ baseUrl: "{{ vars.url }}" }) },
  });
  assertRefused(defaulted, absoluteUrl(field("baseUrl")));
});

test("Configuration and Preset saves refuse a user name or password in proxy, channel proxy, MCP server and proxy environment URLs", async (t) => {
  // Finding 1255: #2347 refused URL userinfo only in model baseUrl and request.proxy.url. The
  // Gateway's egress proxy, channel proxies, MCP server URLs and proxy environment variables
  // carry the same credential (a proxy sends it as Proxy-Authorization), and saved.
  const context = await saveFixture(t);
  const sentinel = `synthetic-url-userinfo-${randomUUID()}`;
  const proxy = `http://u:${sentinel}@proxy.example:3128`;
  // A Configuration to update: a refused edit leaves it as it was.
  const { created: original, item } = await createSavedConfiguration(context, {
    env: { vars: { HTTPS_PROXY: "http://proxy.example:3128" } },
  });
  // An MCP server that runs a command passes its environment to it.
  const stdio = (env) => ({ command: "docs-mcp", env });
  for (const [field, value = proxy, values = at(field, value)] of [
    ["/proxy/proxyUrl", proxy, { proxy: { enabled: true, proxyUrl: proxy } }],
    ["/channels/telegram/proxy"],
    ["/channels/discord/proxy", `socks5://u:${sentinel}@proxy:1080`],
    ["/channels/telegram/accounts/ops/proxy"],
    ["/mcp/servers/docs/url", `https://u:${sentinel}@mcp.example.test/mcp`],
    ["/nodeHost/mcp/servers/docs/url", `https://${sentinel}@mcp.example.test`],
    ["/env/vars/HTTPS_PROXY"],
    ["/env/vars/http_proxy"],
    ["/env/ALL_PROXY"],
    ["/env/vars/all_proxy"],
    // curl and git read a proxy without a scheme as http.
    ["/env/vars/HTTPS_PROXY", `${sentinel}@proxy.example:3128`],
    // Read as http, a backslash or a double quote in the user name is still userinfo to curl.
    ["/env/vars/HTTPS_PROXY", `CORP\\ops:${sentinel}@proxy.example:3128`],
    ["/env/vars/HTTPS_PROXY", `ops"${sentinel}@proxy.example:3128`],
    // As in #2347: an environment reference in the port, or a fallback that holds userinfo.
    ["/channels/telegram/proxy", `http://u:${sentinel}@proxy.example:\${PROXY_PORT}`],
    ["/proxy/proxyUrl", `\${EGRESS_PROXY:-${proxy}}`],
    // Finding 1259: an MCP server's environment reaches its stdio process, and plugins read
    // Codex's network proxy and a speech provider's proxy.
    [
      "/mcp/servers/docs/env/HTTPS_PROXY",
      proxy,
      at("/mcp/servers/docs", stdio({ HTTPS_PROXY: proxy })),
    ],
    ["/nodeHost/mcp/servers/docs/env/all_proxy", `${sentinel}@proxy:3128`],
    ["/plugins/entries/codex/config/appServer/networkProxy/proxyUrl"],
    [
      "/plugins/entries/codex/config/appServer/networkProxy/socksUrl",
      `socks5://u:${sentinel}@proxy.example:1080`,
    ],
    ["/tts/providers/microsoft/proxy"],
    ["/channels/discord/voice/tts/providers/microsoft/proxy"],
    ["/plugins/entries/voice-call/config/tts/providers/microsoft/proxy"],
    ["/talk/realtime/providers/microsoft/proxy"],
    ["/agents/entries/main/tts/personas/calm/providers/microsoft/proxy"],
    ["/channels/discord/accounts/ops/voice/tts/providers/microsoft/proxy"],
    ["/talk/providers/microsoft/proxy"],
    [
      "/plugins/entries/acpx/config/mcpServers/docs/env/HTTPS_PROXY",
      proxy,
      at("/plugins/entries/acpx/config/mcpServers/docs", stdio({ HTTPS_PROXY: proxy })),
    ],
    ["/plugins/entries/voice-call/config/numbers/+15550100/tts/providers/edge/proxy"],
  ]) {
    await refusedOnSave(context, values, userinfo(field), { item, sentinel });
  }
  const read = await readConfiguration(context, item);
  assert.deepEqual(read.values, original.body.data.values);
  await assertNothingStored(context, [`${original.body.data.id}.json`]);
  const path = join(context.root, context.namespace.id, `${original.body.data.id}.json`);
  assert.equal((await readFile(path, "utf8")).includes(sentinel), false);

  // A Preset variable as the host, port or the whole URL is checked once filled; literal userinfo
  // beside it, or a variable as the whole user name, is refused at save.
  const variables = { host: { type: "string" }, port: { type: "string" }, url: { type: "string" } };
  for (const [field, value] of [
    ["/proxy/proxyUrl", `http://u:${sentinel}@{{ vars.host }}:3128`],
    ["/channels/discord/proxy", `http://u:${sentinel}@proxy.example:{{ vars.port }}`],
    ["/mcp/servers/docs/url", "https://{{ vars.url }}@{{ vars.host }}/mcp"],
    ["/env/vars/HTTPS_PROXY", `u:${sentinel}@{{ vars.host }}`],
    ["/env/vars/HTTPS_PROXY", `${sentinel}@{{ vars.host }}:3128`],
    // A variable in the name is matched as the text around it.
    ["/env/vars/{{ vars.host }}_PROXY", proxy],
    ["/mcp/servers/docs/env/{{ vars.host }}_PROXY", `u:${sentinel}@proxy:3128`],
  ]) {
    const response = await savePreset(context, {
      variables,
      configuration: { values: at(field, value) },
    });
    assertRefused(response, userinfo(field), { label: field, sentinel });
  }

  // A proxy without userinfo, a whole reference, a fallback without userinfo, NO_PROXY and an
  // `@` in a path still save.
  const accepted = {
    proxy: { enabled: true, proxyUrl: "${EGRESS_PROXY:-http://proxy.example:3128}" },
    channels: {
      telegram: { proxy: "http://10.42.0.15:3128", accounts: { ops: { proxy: "${OPS_PROXY}" } } },
      discord: { proxy: "socks5://proxy.example:1080" },
    },
    mcp: {
      servers: {
        docs: { url: "https://mcp.example.test/v1/@scope/mcp" },
        local: {
          command: "docs-mcp",
          env: { HTTPS_PROXY: "http://proxy.example:3128", TOKEN: "a@b" },
        },
      },
    },
    plugins: {
      entries: {
        codex: { config: { appServer: { networkProxy: { proxyUrl: "http://127.0.0.1:3128" } } } },
      },
    },
    tts: { providers: { microsoft: { proxy: "${SPEECH_PROXY}" } } },
    env: {
      HTTP_PROXY: "proxy.example:3128",
      vars: { HTTPS_PROXY: "${CORP_PROXY}", NO_PROXY: "localhost,.svc,10.0.0.0/8" },
    },
  };
  await acceptedOnSave(context, accepted, {
    variables,
    presetValues: {
      ...accepted,
      proxy: { proxyUrl: "http://{{ vars.host }}:{{ vars.port }}" },
      channels: { telegram: { proxy: "{{ vars.url }}" } },
      env: { vars: { HTTPS_PROXY: "{{ vars.host }}:3128", ALL_PROXY: "{{ vars.url }}" } },
    },
  });

  // A document an older release stored with one still reads, so its operator can edit it.
  const stale = { proxy: { proxyUrl: proxy }, env: { vars: { HTTPS_PROXY: proxy } } };
  await seedAndReadStoredConfiguration(context, path, item, stale);
  const resaved = await request(context.app, "PATCH", item, { body: { values: stale } });
  assertRefused(resaved, userinfo("/proxy/proxyUrl"));
});

test("Configuration and Preset saves refuse a user name or password in a URL in any environment map, whatever the variable's name", async (t) => {
  // Findings 1260-1262: the userinfo rule read only `env`, `env.vars` and MCP server `env`, and
  // only `*_PROXY` names. A skill, hook, local model service, exec secret provider, Docker sandbox
  // or install policy check starts its process with its own `env`, and pip, npm, git and Go send
  // the userinfo in `PIP_INDEX_URL`, `npm_config_registry` or `GOPROXY` as Basic auth.
  const context = await saveFixture(t);
  const { created, item } = await createSavedConfiguration(context, {});
  const sentinel = `synthetic-env-url-userinfo-${randomUUID()}`;
  const index = `https://u:${sentinel}@pypi.example.test/simple`;
  const skill = (name, variable, value) => [`/skills/entries/${name}/env/${variable}`, value];
  const registry = `\${SCHEME}://u:${sentinel}@npm.test`;
  // A process the Gateway starts runs a command, with its environment.
  const command = (path, command, env, settings = {}) => at(path, { ...settings, command, env });
  for (const [field, value = index, values = at(field, value)] of [
    ["/skills/entries/docs/env/HTTPS_PROXY"],
    ["/hooks/internal/entries/audit/env/PIP_INDEX_URL"],
    [
      "/models/providers/local/localService/env/GOPROXY",
      index,
      command("/models/providers/local/localService", "/usr/bin/serve", { GOPROXY: index }),
    ],
    [
      "/secrets/providers/vault/env/VAULT",
      index,
      command("/secrets/providers/vault", "/usr/bin/vault", { VAULT: index }, { source: "exec" }),
    ],
    ["/agents/defaults/sandbox/docker/env/npm_config_registry"],
    ["/agents/entries/main/sandbox/docker/env/HTTP_PROXY"],
    [
      "/security/installPolicy/exec/env/GIT_CONFIG_VALUE_0",
      index,
      command("/security/installPolicy/exec", "/usr/bin/scan", { GIT_CONFIG_VALUE_0: index }),
    ],
    // Any name, in the maps checked before: a URL anywhere in the value, also in a list.
    ["/env/vars/GOPROXY", `https://${sentinel}@proxy.example.test,direct`],
    ["/env/PIP_INDEX_URL"],
    ["/env/vars/PIP_EXTRA_INDEX_URL", `https://pypi.example.test ${index}`],
    [
      "/mcp/servers/docs/env/NPM_REGISTRY",
      registry,
      command("/mcp/servers/docs", "docs-mcp", { NPM_REGISTRY: registry }),
    ],
    ["/env/vars/PIP_INDEX_URL", `\${PIP_URL:-https://u:${sentinel}@pypi.example.test}`],
    // URL parsers drop a tab or newline, a reference may render empty between `:` and `//`, and
    // an http(s) URL reads userinfo with one slash or none.
    skill("tab", "PIP_INDEX_URL", `https:\t//u:${sentinel}@pypi`),
    skill("gap", "INDEX", `https:\${GAP:-}//u:${sentinel}@pypi`),
    skill("slash", "INDEX", `https:/u:${sentinel}@pypi`),
    skill("none", "INDEX", `HTTPS:u:${sentinel}@pypi`),
    // So does every other special scheme.
    ...["http", "wss", "ftp"].map((scheme) => skill(scheme, "INDEX", `${scheme}:u:${sentinel}@h`)),
    // A reference's fallback can end the URL around it and start one of its own.
    skill("fallback", "GOPROXY", `https://h\${P:-/,https://u:${sentinel}@h}`),
    // A reference in the scheme renders it: `https${X:-}:` reads as `https:`.
    skill("ref", "INDEX", `https\${X:-}:u:${sentinel}@pypi`),
    skill("list", "GOPROXY", `ok.example,\${P:-https}:u:${sentinel}@h`),
    // A space in the userinfo still reads as userinfo (WHATWG, Python), `${a/}` is no reference
    // (names are upper case), and a backslash ends a `file` authority.
    skill("space", "INDEX", `https://u:p w${sentinel}@pypi`),
    skill("lower", "INDEX", `https://ok\${a/},https:u:${sentinel}@h`),
    skill("file", "INDEX", `file://h\\https:u:${sentinel}@h`),
    // Python and curl read a backslash in a password as part of the userinfo.
    skill("bs", "INDEX", `https://u:p\\w${sentinel}@pypi`),
    ["/env/vars/HTTPS_PROXY", `http://u:p\\w${sentinel}@proxy.example:3128`],
  ]) {
    await t.test(`refuses ${field}`, async () => {
      await refusedOnSave(context, values, userinfo(field), { item, sentinel });
    });
  }

  // A Preset variable beside the userinfo, in the scheme or between `:` and `//`, is refused at
  // save; a variable that is the whole URL is checked once filled.
  const variables = {
    url: { type: "string" },
    host: { type: "string" },
    scheme: { type: "string" },
  };
  for (const [variable, value] of [
    ["PIP_INDEX_URL", "https://{{ vars.url }}@pypi.example.test"],
    ["GOPROXY", `{{ vars.scheme }}://u:${sentinel}@{{ vars.host }}`],
    ["REGISTRY", `https:{{ vars.scheme }}//u:${sentinel}@npm.test`],
    // A variable scheme may be a special one, which needs no slashes.
    ["NPM_REGISTRY", `{{ vars.scheme }}:u:${sentinel}@npm.test`],
  ]) {
    await t.test(`refuses a Preset ${variable} at save`, async () => {
      const field = `/skills/entries/x/env/${variable}`;
      const response = await savePreset(context, {
        variables,
        configuration: { values: at(field, value) },
      });
      assertRefused(response, userinfo(field), { label: field, sentinel });
    });
  }
  // A value whose URLs would take too long to check is refused rather than block the controller.
  await t.test("refuses a value too costly to check", async () => {
    // Twelve values that each fit the budget exceed it together: it is the document's.
    const env = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`X${index}`, `x://h${"${A:-x}".repeat(170)}`]),
    );
    const one = await createAgentConfiguration(context, {
      skills: { entries: { x: { env: { X0: env.X0 } } } },
    });
    await request(context.app, "DELETE", `${context.collection}/${one.body.data.id}`);
    const response = await request(context.app, "POST", context.collection, {
      body: { kind: "agent", values: { skills: { entries: { x: { env } } } } },
    });
    assertRefused(
      response,
      "Configuration field /skills/entries/x/env/X10, with the URLs and environment values before it, holds too many URLs or ${NAME} references to check for a user name or password. Shorten these values, or make each whole value a ${NAME} reference.",
    );
  });
  await assertNothingStored(context, [`${created.body.data.id}.json`]);

  const saved = await savePreset(
    context,
    {
      variables,
      configuration: {
        values: { skills: { entries: { x: { env: { PIP_INDEX_URL: "{{ vars.url }}" } } } } },
      },
    },
    "Whole variable",
  );
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const launch = (url) =>
    launchPreset(context, saved.body.data.template, { url, host: "", scheme: "" });
  await t.test("refuses a whole Preset variable at launch", async () => {
    const field = "/skills/entries/x/env/PIP_INDEX_URL";
    assertRefused(await launch(index), userinfo(field), { label: field, sentinel });
  });
  const plain = await launch("https://pypi.example.test/simple");
  assert.equal(plain.status, 201, JSON.stringify(plain.body));

  // Ordinary values, URLs without userinfo, an `@` outside a URL's authority, whole references
  // and fallbacks without userinfo still save in every map.
  const env = {
    PIP_INDEX_URL: "https://pypi.example.test/simple",
    GOPROXY: "https://proxy.golang.org,direct",
    NPM_SCOPE_URL: "https://registry.example.test/@scope/pkg",
    GIT_CONFIG_VALUE_0: "${GIT_URL}",
    REGISTRY: "${REGISTRY_URL:-https://registry.example.test}",
    MAINTAINER: "ops@example.test",
    NOTE: "see https://docs.example.test/help or write to ops@example.test",
    ARTIFACT: "s3://bucket/key@v1",
    JDBC: "jdbc:postgresql://db.example.test/app?user=ops@example.test",
    PLAIN: "use https: everywhere, ask ops@example.test",
    NEWS: "news:ops@example.test",
    WINDOWS_ADMIN: "Windows:admin@example.test",
    ARGS: "--proxy=http://proxy.example.test:3128/ --user=ops@example.test",
    JSON: '{"url": "https://api.example.test", "contact": "ops@example.test"}',
    ORIGINS: "http://localhost:3000,http://127.0.0.1:3000",
    WINDOWS_FILE: "file:///C:\\Users\\ops@example.test\\notes.txt",
    WINDOWS_DIRECTORY: "file:///${NOTES_DIR:-C:\\Users\\ops@example.test}\\notes.txt",
    // `$${NAME}` renders literal text.
    ESCAPED: "$${HOME}:ops@example.test",
    NO_PROXY: "localhost,.svc,10.0.0.0/8",
    LOG_LEVEL: "debug",
  };
  const accepted = {
    env: { ...env, vars: env },
    skills: { entries: { docs: { env } } },
    hooks: { internal: { entries: { audit: { env } } } },
    models: { providers: { local: { localService: { command: "/usr/bin/serve", env } } } },
    secrets: { providers: { vault: { source: "exec", command: "/usr/bin/vault", env } } },
    agents: {
      defaults: { sandbox: { docker: { env } } },
      entries: { main: { sandbox: { docker: { env } } } },
    },
    security: { installPolicy: { exec: { command: "/usr/bin/scan", env } } },
    mcp: { servers: { docs: { command: "docs-mcp", env } } },
  };
  await acceptedOnSave(context, accepted, {
    variables,
    presetValues: {
      ...accepted,
      skills: {
        entries: {
          docs: {
            env: {
              ...env,
              PIP_INDEX_URL: "https://{{ vars.host }}/simple",
              GOPROXY: "{{ vars.url }}",
            },
          },
        },
      },
    },
  });
});

test("Configuration and Preset saves check a URL of many ${NAME:-fallback} references in bounded time", async (t) => {
  // Finding 1265: the userinfo rule renders a URL once per `${NAME:-fallback}` reference and reads
  // it whole each time, so a body-sized baseUrl of fallbacks held the controller for seconds.
  // Every URL field now spends the document's work budget, which refuses such a value at once.
  const context = await saveFixture(t);
  const cost = (field) =>
    `Configuration field ${field}, with the URLs and environment values before it, holds too many URLs or \${NAME} references to check for a user name or password. Shorten these values, or make each whole value a \${NAME} reference.`;
  // 60 KB of fallbacks, the most the 64 KiB request body holds, in the path and in the authority.
  const fallbacks = (prefix, suffix) =>
    `${prefix}${"${A:-x}".repeat(Math.floor((60 * 1024 - prefix.length - suffix.length) / 7))}${suffix}`;
  const urls = [fallbacks("https://h.example/", ""), fallbacks("https://", "@h.example/v1")];
  // A refusal of a body-sized value: unbounded, this took 4 to 14 s; bounded, a few milliseconds.
  const refusedAtOnce = async (path, body, field) => {
    const start = performance.now();
    const response = await request(context.app, "POST", path, { body });
    const elapsed = performance.now() - start;
    assertRefused(response, cost(field));
    assert.ok(elapsed < 500, `took ${elapsed} ms`);
  };
  const proxied = (url) => ({ baseUrl: "https://h.example/v1", request: { proxy: { url } } });
  for (const [field, values] of [
    ["/models/providers/p/baseUrl", (url) => at("/models/providers/p/baseUrl", url)],
    ["/models/providers/p/request/proxy/url", (url) => at("/models/providers/p", proxied(url))],
    ["/proxy/proxyUrl", (url) => at("/proxy/proxyUrl", url)],
    ["/channels/telegram/proxy", (url) => at("/channels/telegram/proxy", url)],
    ["/mcp/servers/docs/url", (url) => at("/mcp/servers/docs/url", url)],
  ]) {
    for (const [index, url] of urls.entries()) {
      await t.test(
        `refuses ${field} of fallbacks (${index === 0 ? "path" : "authority"})`,
        async () => {
          await refusedAtOnce(context.collection, { kind: "agent", values: values(url) }, field);
        },
      );
    }
  }
  const costlyPreset = (proxyUrl) => ({
    name: "Costly",
    template: {
      variables: { host: { type: "string" } },
      configuration: { values: { proxy: { proxyUrl } } },
    },
  });
  await t.test("refuses a Preset URL of fallbacks around a variable", async () => {
    await refusedAtOnce(
      context.presets,
      costlyPreset(`${urls[1]}{{ vars.host }}`),
      "/proxy/proxyUrl",
    );
  });
  // Each unfilled Preset variable is charged as a dozen characters in every rendering.
  await t.test("refuses a Preset URL of fallbacks and many variables", async () => {
    const url = `https://h.example/${"${A:-x}".repeat(300)}${"/{{ vars.host }}".repeat(2000)}`;
    await refusedAtOnce(context.presets, costlyPreset(url), "/proxy/proxyUrl");
  });
  // The budget is the document's: seven proxies that each fit it exceed it together.
  await t.test("refuses URL fields that fit the budget alone but not together", async () => {
    const proxy = `x://h${"${A:-x}".repeat(300)}`;
    const accounts = Object.fromEntries(
      Array.from({ length: 7 }, (_, index) => [`a${index}`, { proxy }]),
    );
    await createAgentConfiguration(context, {
      channels: { telegram: { accounts: { a0: { proxy } } } },
    });
    await refusedOnSave(
      context,
      { channels: { telegram: { accounts } } },
      cost("/channels/telegram/accounts/a6/proxy"),
    );
  });
  for (const [name, value] of [
    // A scheme-less proxy is checked as written and as http, and pays for both readings.
    ["HTTPS_PROXY", "${A:-x}".repeat(415)],
    // A git config proxy spends the budget too: unbudgeted, this one took 12 s.
    ["GIT_CONFIG_PARAMETERS", `'http.proxy'='${"${A:-x}".repeat(8500)}'`],
  ]) {
    await t.test(`refuses ${name} of fallbacks`, async () => {
      const body = { kind: "agent", values: { env: { vars: { [name]: value } } } };
      await refusedAtOnce(context.collection, body, `/env/vars/${name}`);
    });
  }
  // A URL with a few fallbacks is still checked whole.
  await t.test("still refuses userinfo in a fallback and accepts a plain one", async () => {
    await refusedOnSave(
      context,
      { proxy: { proxyUrl: "http://${HOST:-u:pw@proxy}:3128" } },
      userinfo("/proxy/proxyUrl"),
    );
    await createAgentConfiguration(context, {
      proxy: { proxyUrl: "http://${HOST:-proxy}:${PORT:-3128}" },
    });
  });
  // An escaped `$${NAME:-fallback}` is literal text, and costs no rendering.
  await t.test("accepts a URL of escaped fallbacks", async () => {
    await createAgentConfiguration(context, {
      proxy: { proxyUrl: `http://proxy:3128/${"$${A:-x}".repeat(800)}` },
    });
  });
});

registerConfigurationSizeAdmissionCases({
  createConfigurationBackend,
  fixture,
  request,
  setting,
  literalKey,
});

test("Configuration and Preset saves read a git config value as a proxy when its key names one", async (t) => {
  // Finding 1276: git reads `GIT_CONFIG_VALUE_<n>` as the value of the key `GIT_CONFIG_KEY_<n>`
  // names, and git and curl send a proxy's userinfo, scheme or not, as Proxy-Authorization. The
  // scheme-less proxy read keyed on the variable name only, so `u:pw@proxy:3128` saved.
  const context = await saveFixture(t);
  const { created, item } = await createSavedConfiguration(context, {});
  const sentinel = `synthetic-git-proxy-userinfo-${randomUUID()}`;
  const proxy = `u:${sentinel}@proxy.example.test:3128`;
  const pair = (key, index = 0) => ({
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: key,
    [`GIT_CONFIG_VALUE_${index}`]: proxy,
  });
  const parameters = (value) => ({ env: { vars: { GIT_CONFIG_PARAMETERS: value } } });
  const refused = [
    [{ env: { vars: pair("http.proxy") } }, "/env/vars/GIT_CONFIG_VALUE_0"],
    [{ env: pair("https.proxy", 2) }, "/env/GIT_CONFIG_VALUE_2"],
    // Section and variable names in any case, with a URL or remote subsection.
    [
      at("/skills/entries/docs/env", pair("HTTP.https://github.com/.Proxy", 3)),
      "/skills/entries/docs/env/GIT_CONFIG_VALUE_3",
    ],
    [
      at("/agents/defaults/sandbox/docker/env", pair("remote.origin.proxy", 1)),
      "/agents/defaults/sandbox/docker/env/GIT_CONFIG_VALUE_1",
    ],
    [
      at("/mcp/servers/docs", { command: "docs-mcp", env: pair("http.proxy") }),
      "/mcp/servers/docs/env/GIT_CONFIG_VALUE_0",
    ],
    // `env` and `env.vars` are one environment; a key's environment reference renders its
    // fallback.
    [
      { env: { GIT_CONFIG_KEY_0: "http.proxy", vars: { GIT_CONFIG_VALUE_0: proxy } } },
      "/env/vars/GIT_CONFIG_VALUE_0",
    ],
    [
      { env: { vars: { GIT_CONFIG_VALUE_0: proxy, GIT_CONFIG_KEY_0: "http.proxy" } } },
      "/env/vars/GIT_CONFIG_VALUE_0",
    ],
    [{ env: { vars: pair("${GIT_KEY:-http.proxy}") } }, "/env/vars/GIT_CONFIG_VALUE_0"],
    // A key that is a whole reference may render any key.
    [at("/skills/entries/x/env", pair("${GIT_KEY}")), "/skills/entries/x/env/GIT_CONFIG_VALUE_0"],
    // Keys pair across the maps OpenClaw merges: the Gateway's environment and every skill's, and
    // the Docker sandbox's defaults and each Agent's.
    [
      {
        env: { vars: { GIT_CONFIG_KEY_0: "http.proxy" } },
        skills: { entries: { x: { env: { GIT_CONFIG_VALUE_0: proxy } } } },
      },
      "/skills/entries/x/env/GIT_CONFIG_VALUE_0",
    ],
    [
      {
        skills: {
          entries: {
            a: { env: { GIT_CONFIG_KEY_0: "http.proxy" } },
            b: { env: { GIT_CONFIG_VALUE_0: proxy } },
          },
        },
      },
      "/skills/entries/b/env/GIT_CONFIG_VALUE_0",
    ],
    [
      {
        agents: {
          defaults: { sandbox: { docker: { env: { GIT_CONFIG_KEY_0: "http.proxy" } } } },
          entries: { main: { sandbox: { docker: { env: { GIT_CONFIG_VALUE_0: proxy } } } } },
        },
      },
      "/agents/entries/main/sandbox/docker/env/GIT_CONFIG_VALUE_0",
    ],
    [
      {
        agents: {
          defaults: { sandbox: { docker: { env: { GIT_CONFIG_VALUE_0: proxy } } } },
          entries: { main: { sandbox: { docker: { env: { GIT_CONFIG_KEY_0: "http.proxy" } } } } },
        },
      },
      "/agents/defaults/sandbox/docker/env/GIT_CONFIG_VALUE_0",
    ],
    // OpenClaw trims a variable's name.
    [
      { env: { vars: { GIT_CONFIG_KEY_0: "http.proxy", "GIT_CONFIG_VALUE_0 ": proxy } } },
      "/env/vars/GIT_CONFIG_VALUE_0 ",
    ],
    [{ env: { vars: { " HTTPS_PROXY": proxy } } }, "/env/vars/ HTTPS_PROXY"],
    // `git -c` pairs in GIT_CONFIG_PARAMETERS, in the current and the older quoting.
    ...[
      `'user.name'='ops' 'http.proxy'='${proxy}'`,
      `'remote.origin.proxy=${proxy}'`,
      // A value is split at the first `=` (a password may end in one), `'\''` quotes a `'`, a key
      // may be a reference, and a proxy without a scheme or a password still names a user.
      `'remote.origin.proxy=u:${sentinel}=@proxy.example.test:3128'`,
      `'user.name'='o'\\''brien' 'http.proxy'='u:it'\\''s${sentinel}@proxy.example.test:3128'`,
      `'\${GIT_PROXY_KEY}'='${proxy}'`,
      `'http.proxy'='${sentinel}@proxy.example.test:3128'`,
    ].map((value) => [parameters(value), "/env/vars/GIT_CONFIG_PARAMETERS"]),
  ];
  for (const [values, field] of refused) {
    await t.test(`refuses ${field}`, async () => {
      await refusedOnSave(context, values, userinfo(field), { item, sentinel });
    });
  }
  // On a Preset save, a key that waits on a variable is matched as the text around it, and a
  // name whose index waits on one pairs with every index.
  const variables = { url: { type: "string" }, n: { type: "string" } };
  for (const [key, variable] of [
    [{ GIT_CONFIG_KEY_0: "{{ vars.url }}" }, "GIT_CONFIG_VALUE_0"],
    [{ GIT_CONFIG_KEY_0: "{{ vars.url }}.proxy" }, "GIT_CONFIG_VALUE_0"],
    [{ GIT_CONFIG_KEY_0: "http.{{ vars.url }}" }, "GIT_CONFIG_VALUE_0"],
    [{ GIT_CONFIG_KEY_0: "http.proxy" }, "GIT_CONFIG_VALUE{{ vars.n }}"],
    [{ GIT_CONFIG_KEY_0: "http.proxy" }, "GIT_CONFIG_{{ vars.n }}_0"],
    [{ GIT_CONFIG_KEY_0: "http.{{ vars.url }}.proxy" }, "GIT_CONFIG_VALUE_0"],
    [{ GIT_CONFIG_KEY_0: "http.https://{{ vars.url }}/.proxy" }, "GIT_CONFIG_VALUE_0"],
    [{ GIT_CONFIG_KEY_0: "http.proxy" }, "GIT_CONFIG_VALUE_{{ vars.n }}"],
    [{ "GIT_CONFIG_KEY_{{ vars.n }}": "http.proxy" }, "GIT_CONFIG_VALUE_4"],
  ]) {
    await t.test(`refuses a Preset ${variable} at save`, async () => {
      const field = `/skills/entries/x/env/${variable}`;
      const env = { ...key, [variable]: proxy };
      const response = await savePreset(context, {
        variables,
        configuration: { values: { skills: { entries: { x: { env } } } } },
      });
      assertRefused(response, userinfo(field), { label: field, sentinel });
    });
  }
  await assertNothingStored(context, [`${created.body.data.id}.json`]);

  // Ordinary git config pairs still save: other keys with an `@` in their value (`core.gitProxy`
  // names a command), a proxy without a user name, or one that is a whole reference, and a proxy
  // key in another process's map.
  const env = {
    GIT_CONFIG_COUNT: "6",
    GIT_CONFIG_KEY_0: "user.email",
    GIT_CONFIG_VALUE_0: "ops@example.test",
    GIT_CONFIG_KEY_1: "http.proxy",
    GIT_CONFIG_VALUE_1: "proxy.example.test:3128",
    GIT_CONFIG_KEY_2: "https.proxy",
    GIT_CONFIG_VALUE_2: "${GIT_PROXY}",
    GIT_CONFIG_KEY_3: "url.git@github.com:.insteadOf",
    GIT_CONFIG_VALUE_3: "gh:",
    GIT_CONFIG_KEY_4: "http.proxyAuthMethod",
    GIT_CONFIG_VALUE_4: "basic",
    GIT_CONFIG_KEY_5: "core.gitProxy",
    GIT_CONFIG_VALUE_5: "ssh ops@jump.example.test nc %h %p",
    GIT_CONFIG_PARAMETERS: "'user.email'='ops@example.test' 'http.proxy'='proxy.example.test:3128'",
  };
  const sandboxEnv = (GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0) => ({
    sandbox: { docker: { env: { GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0 } } },
  });
  const accepted = {
    env: { vars: env },
    skills: { entries: { docs: { env } } },
    hooks: {
      internal: {
        entries: {
          mail: {
            env: { GIT_CONFIG_KEY_1: "user.email", GIT_CONFIG_VALUE_1: "ops@example.test" },
          },
          // `$${NAME}` renders literal text, which names no proxy section.
          jump: {
            env: {
              GIT_CONFIG_KEY_0: "$${GIT_SECTION}.proxy",
              GIT_CONFIG_VALUE_0: "ops@jump.example.test",
            },
          },
        },
      },
    },
    mcp: { servers: { docs: { command: "docs-mcp", env } } },
    // Each Agent's sandbox runs with the defaults' environment and its own, not another Agent's.
    agents: {
      ownership: "explicit",
      entries: {
        a: sandboxEnv("http.proxy", "http://proxy:3128"),
        b: sandboxEnv("url.https://github.com/.insteadOf", "git@github.com:"),
      },
    },
  };
  await acceptedOnSave(context, accepted, {
    variables,
    presetValues: {
      ...accepted,
      skills: { entries: { docs: { env: { ...env, GIT_CONFIG_KEY_0: "user.{{ vars.n }}" } } } },
    },
  });
});

registerConfigurationCredentialSaveCases({
  saveFixture,
  request,
  savePreset,
  assertRefused,
  refusedOnSave,
  acceptedOnSave,
  assertNothingStored,
  referenceFormRefusal,
  at,
  inline,
  literalKey,
  userinfo,
  gatewayPassword,
});

test("Preset and Configuration saves refuse a baseUrl or api that a variable fills with no host or no string", async (t) => {
  // Finding 1256: `https://{{ vars.h }}/v1` filled empty renders `https:///v1`, whose first path
  // segment the URL parser reads as the host. Finding 1257: a number or boolean variable that is
  // the whole baseUrl or api saved, and failed every launch.
  const context = await saveFixture(t);
  const { created, item } = await createSavedConfiguration(context, {});
  // gateway/m is selected, so a catalog row for it is not refused first (finding 3019).
  const gateway = (settings) => ({
    agents: { defaults: { model: "gateway/m" } },
    models: { providers: { gateway: settings } },
  });
  const baseUrl = (field = "baseUrl") => absoluteUrl(`/models/providers/gateway/${field}`);
  // Finding 1285: a scheme followed by one or no slash names the missing `//`.
  const slashes = (field = "baseUrl") =>
    `Configuration field /models/providers/gateway/${field} must start with https:// or http:// (the // after the scheme is missing).`;
  const api = modelApi("/models/providers/gateway/api");
  // Finding 1346: a numeric or 0x last label makes the URL parser read the host as IPv4.
  const numericHost = (field = "baseUrl") =>
    `${baseUrl(field)} A numeric or 0x last label parses as IPv4; use four decimal octets from 0 to 255 without leading zeros.`;

  // An empty written authority, however it is spelled, is refused on every save, and so is one
  // or no slash after the scheme (finding 1259), which the URL parser accepts. Only the latter
  // says the `//` is missing (finding 1285).
  for (const [settings, message] of [
    [{ baseUrl: "https:///v1" }, baseUrl()],
    [{ baseUrl: " HTTP:\\\\\\v1" }, baseUrl()],
    [{ baseUrl: "https:/\t//v1" }, baseUrl()],
    [
      { models: [{ id: "m", baseUrl: "http:////models.example.test/v1" }] },
      baseUrl("models/0/baseUrl"),
    ],
    [{ baseUrl: "https:/models.example.test/v1" }, slashes()],
    [{ baseUrl: "https:v1" }, slashes()],
    [{ baseUrl: "http:/models.example.test" }, slashes()],
    [{ baseUrl: " \tHTTPS:/models.example.test" }, slashes()],
    [{ baseUrl: "https:\\models.example.test" }, slashes()],
    [{ baseUrl: "https:${MODEL_HOST}/v1" }, slashes()],
    [{ models: [{ id: "m", baseUrl: "http:/${MODEL_HOST}" }] }, slashes("models/0/baseUrl")],
    // The runtime renders a fallback when its variable is unset. The value does not start with
    // the scheme, so the general message stays.
    [{ baseUrl: "${MODEL_URL:-https:/models.example.test/v1}" }, baseUrl()],
    [{ baseUrl: "https://${MODEL_HOST:-}/v1" }, baseUrl()],
    // A value that is not a string is refused for its type.
    [{ baseUrl: ["https:/v1"] }, baseUrl()],
    // As the URL parser reads them: tabs dropped, leading spaces trimmed, any scheme case.
    [{ baseUrl: "https://\t/v1" }, baseUrl()],
    [{ baseUrl: "https://\t/${MODEL_HOST}/v1" }, baseUrl()],
    [{ baseUrl: " HTTPS:${MODEL_HOST}/v1" }, slashes()],
    // Each rendering counts: every reference set, every fallback, and the first fallback alone.
    [{ baseUrl: "https:${MODEL_SLASHES:-//}models.example.test/v1" }, slashes()],
    [{ baseUrl: "${MODEL_SCHEME:-https://}${MODEL_SLASH:-/}models.example.test/v1" }, baseUrl()],
    [{ baseUrl: "${MODEL_SCHEME:-https:/}${MODEL_PATH:-/models.example.test}/v1" }, baseUrl()],
    // A host the URL parser reads as IPv4 and refuses names the last label (finding 1346).
    [{ baseUrl: "https://api.123/v1" }, numericHost()],
    [{ baseUrl: "https://api.0x10/v1" }, numericHost()],
    [{ baseUrl: "HTTPS://999.1.2.3:8443" }, numericHost()],
    [{ models: [{ id: "m", baseUrl: "https://1.2.3.4.5/v1" }] }, numericHost("models/0/baseUrl")],
    [{ baseUrl: "https://0.0.0.08./v1" }, numericHost()],
    // The hint finds the host as the URL parser does: any case of 0x and a bare 0x, edge spaces
    // and C0 controls trimmed, backslashes as slashes, and userinfo skipped.
    [{ baseUrl: "https://api.0X10/v1" }, numericHost()],
    [{ baseUrl: "https://api.0x/v1" }, numericHost()],
    [{ baseUrl: " \u0001https://api.123/v1" }, numericHost()],
    [{ baseUrl: "https://api.123 \u0001" }, numericHost()],
    [{ baseUrl: "https:\\\\api.123/v1" }, numericHost()],
    [
      {
        baseUrl: syntheticCredentialUrl({
          username: "user",
          password: "secret",
          host: "api.123",
          pathname: "/v1",
        }),
      },
      numericHost(),
    ],
    // A URL that fails for another reason too keeps the general message, and so does a last
    // label that only starts or ends with digits.
    [{ baseUrl: "https://api.123:99999/v1" }, baseUrl()],
    [{ baseUrl: "https://api.a<1/v1" }, baseUrl()],
    [{ baseUrl: "https://api.1<a/v1" }, baseUrl()],
    // The hint replaces only the last label before re-checking, so a bad earlier label keeps the
    // general message.
    [{ baseUrl: "https://api.a<b.123/v1" }, baseUrl()],
  ]) {
    await refusedOnSave(context, gateway(settings), message, { item });
  }

  const template = (variables, settings) => ({
    variables,
    configuration: { values: gateway(settings) },
  });
  const hostVariable = { baseUrl: "https://{{ vars.h }}/v1" };
  for (const [variables, settings, message] of [
    // An empty default is a literal empty host.
    [{ h: { type: "string", default: "" } }, hostVariable, baseUrl()],
    // A variable cannot supply the slashes (finding 1259).
    [{ h: { type: "string" } }, { baseUrl: "https:{{ vars.h }}" }, slashes()],
    [{ h: { type: "string" } }, { baseUrl: "HTTPS:/{{ vars.h }}/v1" }, slashes()],
    [{ n: { type: "number" } }, { baseUrl: "{{ vars.n }}" }, baseUrl()],
    [{ b: { type: "boolean" } }, { baseUrl: "{{ vars.b }}" }, baseUrl()],
    [{ p: { type: "string" } }, { baseUrl: "https://api.123/{{ vars.p }}" }, numericHost()],
    // The last label can follow the variable: the hint reads the text around it, filled.
    [{ h: { type: "string" } }, { baseUrl: "https://{{ vars.h }}.1.2.3.4/v1" }, numericHost()],
    [
      {},
      { models: [{ id: "m", baseUrl: "https://api.0x10/v1" }] },
      numericHost("models/0/baseUrl"),
    ],
    [{ n: { type: "number" } }, { api: "{{ vars.n }}" }, api],
    [
      { b: { type: "boolean" } },
      { models: [{ id: "m", baseUrl: "{{ vars.b }}" }] },
      baseUrl("models/0/baseUrl"),
    ],
  ]) {
    assertRefused(await savePreset(context, template(variables, settings)), message);
  }
  await assertNothingStored(context, [`${created.body.data.id}.json`]);

  // A host variable without a default saves; filled empty at launch, its Configuration is refused.
  const variables = { h: { type: "string" }, n: { type: "number" }, u: { type: "string" } };
  const values = {
    ...hostVariable,
    models: [{ id: "m", baseUrl: "{{ vars.u }}", contextWindow: "{{ vars.n }}" }],
  };
  const saved = await savePreset(context, template(variables, values), "Filled at launch");
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const launch = (inputs) => launchPreset(context, saved.body.data.template, inputs);
  assertRefused(await launch({ h: "", n: 1000, u: "https://models.example.test/v1" }), baseUrl());
  const oneSlash = await launch({ h: "models.example.test", n: 1000, u: "https:/v1" });
  assertRefused(oneSlash, slashes("models/0/baseUrl"));

  // Two slashes or backslashes after any spelling of the scheme, and references beside them, save.
  for (const value of [
    " HTTPS://models.example.test/v1",
    "https:\\\\models.example.test/v1",
    "http://localhost:${MODEL_PORT}/v1",
    "https://${MODEL_HOST}/v1",
    "https:\\\\${MODEL_HOST}/v1",
    "${MODEL_BASE_URL}/v1",
    "${MODEL_URL:-https://models.example.test}/v1",
  ]) {
    await createAgentConfiguration(context, gateway({ baseUrl: value }), value);
  }
  const filled = await launch({
    h: "models.example.test",
    n: 1000,
    u: "https://models.example.test/v1",
  });
  assert.equal(filled.status, 201, JSON.stringify(filled.body));
});

async function refuseStoredCredentials(context, agent, values, message, options) {
  const resaved = await request(context.app, "PATCH", agent.item, { body: { values } });
  assertRefused(resaved, message, options);
  const deployed = await request(context.app, "POST", `${agent.agentPath}/deploy`, {
    body: { development: true },
  });
  assertRefused(deployed, message, options);
  await assertRevisionIds(context, agent.agentPath, [], options.label);
}

test("A stored Configuration with request credentials an older release accepted reads, is repaired by an edit, and does not deploy", async (t) => {
  // The 2026-10-12 notice: an older release saved model credentials in a provider's request
  // transport settings. After the upgrade the bundled Driver must still read and replace that
  // document so its operator can remove them, while save and deployment refuse it with the
  // Kubernetes Compute rule's message, before any revision or runtime resource exists.
  const root = await temporaryDirectory(t, "occ-upgrade-configuration-");
  const configurationDriver = new FilesystemConfigurationDriver(root);
  const { namespace, ...context } = await fixture({
    configurationDriver,
    computeDriver: kubernetesRules("compute-upgrade-repair", ...configurationRules),
  });
  const valid = runtimeSelected;
  const agent = await deployableAgent(context, namespace, {
    values: valid,
    name: "Upgraded Configuration consumer",
    secretName: "upgrade-key",
  });
  const path = join(root, namespace.id, `${agent.configurationId}.json`);
  const sentinel = `synthetic-request-credential-${randomUUID()}`;
  const binding = "model credentials come from the Agent's Harness authentication binding";
  const requestAuth = setting(
    "models.providers.openai.request.auth",
    `must be unset or {mode: "provider-default"}: ${binding}`,
  );
  const credentialHeader = setting(
    "models.providers.openai.request.headers",
    `must not set the credential header "x-goog-api-key" (its name marks a credential): ${binding}`,
  );

  // The openai provider's request transport settings, as an older release stored them.
  for (const [label, transport, message] of [
    [
      "request.auth authorization-bearer",
      { auth: { mode: "authorization-bearer", token: sentinel } },
      requestAuth,
    ],
    [
      "request.auth header",
      { auth: { mode: "header", headerName: "x-key", value: sentinel } },
      requestAuth,
    ],
    ["request.headers", { headers: { "x-goog-api-key": sentinel } }, credentialHeader],
  ]) {
    const stale = { ...valid, ...at("/models/providers/openai/request", transport) };
    await seedAndReadStoredConfiguration(context, path, agent.item, stale, label);
    const agents = await request(context.app, "GET", `/namespaces/${namespace.id}/agents`);
    assert.equal(agents.status, 200, label);
    assert.deepEqual(
      agents.body.data.map((listed) => listed.configurationId),
      [agent.configurationId],
      label,
    );

    await refuseStoredCredentials(context, agent, stale, message, { label, sentinel });

    // An edit that removes the credential repairs it.
    await updateSaved(context, agent.item, valid, label);
    assert.equal((await readFile(path, "utf8")).includes(sentinel), false, label);
  }
  // The repaired Configuration deploys through the Agent's Harness authentication binding.
  await deployAccepted(context, agent.agentPath);
  assert.equal(JSON.stringify(context.auditSink.events).includes(sentinel), false);
});

test("A stored Configuration with a literal Gateway password an older release accepted reads and does not deploy", async (t) => {
  // Deployment does not run the save rules (validateConfigurationSettings); the Configuration
  // Driver's credential rules refuse the literal there, with the save message, before any
  // revision exists. Without that check, Kubernetes Compute answers with a gateway.auth.mode
  // conflict and other Compute Drivers get further still.
  for (const [label, computeDriver] of [
    [
      "Kubernetes Compute",
      kubernetesRules("compute-stored-gateway-password", ...configurationRules),
    ],
    ["ready Compute", createReadyComputeDriver("compute-stored-gateway-password-ready")],
  ]) {
    const root = await temporaryDirectory(t, "occ-stored-gateway-password-");
    const configurationDriver = new FilesystemConfigurationDriver(root);
    const { namespace, ...context } = await fixture({ configurationDriver, computeDriver });
    const agent = await deployableAgent(context, namespace, {
      values: runtimeSelected,
      name: "Stored Gateway password consumer",
      secretName: "stored-gateway-password-key",
    });
    const path = join(root, namespace.id, `${agent.configurationId}.json`);
    const sentinel = `synthetic-gateway-password-${randomUUID()}`;
    const stale = {
      ...runtimeSelected,
      gateway: { auth: { mode: "password", password: sentinel } },
    };
    await seedAndReadStoredConfiguration(context, path, agent.item, stale, label);
    await refuseStoredCredentials(context, agent, stale, gatewayPassword, { label, sentinel });
  }
});

// Exercise regular Configuration/Agent/deployment routes with real Kubernetes
// admission and OCC Secret authorization; runtime execution is a separate proof.
test("embedded custom provider deploys through a static Credential Source workflow", async () => {
  const { namespace, ...context } = await fixture({
    computeDriver: kubernetesRules("compute-configured-provider", ...configurationRules),
  });
  const model = "router/vendor/model";
  const values = {
    agents: { defaults: { model, models: { [model]: { agentRuntime: { id: "openclaw" } } } } },
    models: {
      providers: {
        router: {
          baseUrl: "https://models.example.test/v1",
          api: "openai-responses",
          apiKey: { source: "env", provider: "default", id: "OCE_MODEL_API_KEY" },
          models: [{ id: "vendor/model", name: "Configured model" }],
        },
      },
    },
  };
  const { item, agentPath } = await deployableAgent(context, namespace, {
    values,
    name: "Configured provider consumer",
    secretName: "configured-provider-key",
  });
  const saved = await readConfiguration(context, item);
  assert.deepEqual(saved.values.models, values.models);
  const admitted = await deployAccepted(context, agentPath);
  const [revision] = await assertRevisionIds(context, agentPath, [admitted.body.data.id]);
  assert.equal(revision.harness.mode, "embedded");
  const bound = await request(context.app, "GET", agentPath);
  assert.equal(bound.status, 200);
  assert.equal(bound.body.data.harnessAuth.method, "credential_source");
  for (const apiKey of [
    "${OPENAI_API_KEY}",
    { source: "env", provider: "default", id: "OTHER_KEY" },
  ]) {
    const invalid = structuredClone(values);
    invalid.models.providers.router.apiKey = apiKey;
    const edited = await request(context.app, "PATCH", item, { body: { values: invalid } });
    assert.equal(edited.status, 400, JSON.stringify(edited.body));
    assert.match(JSON.stringify(edited.body), /OCE_MODEL_API_KEY/);
  }
});

test("Configuration and Preset save refuse utilityModel shapes the pinned OpenClaw Gateway rejects", async (t) => {
  // On every Compute, OpenClaw's AgentModelSchema accepts only a string (including "" to disable
  // utility routing) or a strict { primary?: string, fallbacks?: string[] } object. Save refuses
  // shapes that always exit 78 at startup and hints at "" without echoing submitted values.
  const context = await saveFixture(t);
  const utilityRefusal = (path) =>
    setting(
      path,
      'must be text, or an object with only a text "primary" and a "fallbacks" list of text, or the Gateway does not start: use "" to turn off utility model calls, or remove it',
    );
  const defaultsMessage = utilityRefusal("agents.defaults.utilityModel");
  const entryMessage = utilityRefusal("agents.entries.reviewer.utilityModel");
  const valid = await createAgentConfiguration(context, {
    agents: { defaults: { model: "openai/gpt-5.1" } },
  });
  const item = `${context.collection}/${valid.body.data.id}`;
  const sentinel = `synthetic-utility-sentinel-${randomUUID()}`;

  for (const [values, message] of [
    [{ agents: { defaults: { utilityModel: null } } }, defaultsMessage],
    [{ agents: { defaults: { utilityModel: 42 } } }, defaultsMessage],
    [{ agents: { defaults: { utilityModel: false } } }, defaultsMessage],
    [{ agents: { defaults: { utilityModel: ["openai/gpt-4.1-mini"] } } }, defaultsMessage],
    [{ agents: { defaults: { utilityModel: { kind: sentinel } } } }, defaultsMessage],
    [
      {
        agents: {
          defaults: { utilityModel: { primary: "openai/gpt-4.1-mini", enabled: false } },
        },
      },
      defaultsMessage,
    ],
    [{ agents: { defaults: { utilityModel: { primary: null } } } }, defaultsMessage],
    [
      { agents: { defaults: { utilityModel: { fallbacks: "openai/gpt-4.1-mini" } } } },
      defaultsMessage,
    ],
    [
      { agents: { defaults: { utilityModel: { fallbacks: ["openai/gpt-4.1-mini", 7] } } } },
      defaultsMessage,
    ],
    [{ agents: { entries: { reviewer: { utilityModel: null } } } }, entryMessage],
    [{ agents: { entries: { reviewer: { utilityModel: { kind: sentinel } } } } }, entryMessage],
  ]) {
    await refusedOnSave(context, values, message, { item, sentinel });
  }
  await assertNothingStored(context, [`${valid.body.data.id}.json`]);

  // Long Agent entry IDs (up to 64 chars) shorten the entry prefix, never ".utilityModel".
  const longEntryId = "a".repeat(48);
  const longEntryRefused = await request(context.app, "POST", context.collection, {
    body: {
      kind: "agent",
      values: { agents: { entries: { [longEntryId]: { utilityModel: null } } } },
    },
  });
  assert.equal(longEntryRefused.status, 400, JSON.stringify(longEntryRefused.body));
  assert.ok(longEntryRefused.body.error.message.length <= 256);
  assert.match(longEntryRefused.body.error.message, /\.utilityModel must be text/);

  // Preset variables: a templated object key saves only when a candidate key AND its value are
  // compatible; impossible key/value pairings and number/boolean variables are refused.
  const templatedKey = await savePreset(
    context,
    {
      variables: { key: { type: "string" } },
      configuration: {
        values: {
          agents: { defaults: { utilityModel: { "{{ vars.key }}": "openai/gpt-4.1-mini" } } },
        },
      },
    },
    "Utility-key-variable",
  );
  assert.equal(templatedKey.status, 201, JSON.stringify(templatedKey.body));

  const templatedFallbacksKey = await savePreset(
    context,
    {
      variables: { key: { type: "string" } },
      configuration: {
        values: {
          agents: { defaults: { utilityModel: { "fall{{ vars.key }}": ["openai/gpt-4.1-mini"] } } },
        },
      },
    },
    "Utility-fallbacks-key-variable",
  );
  assert.equal(templatedFallbacksKey.status, 201, JSON.stringify(templatedFallbacksKey.body));

  for (const [label, template] of [
    [
      "Preset default key kind",
      {
        variables: { key: { type: "string", default: "kind" } },
        configuration: {
          values: { agents: { defaults: { utilityModel: { "{{ vars.key }}": "disabled" } } } },
        },
      },
    ],
    [
      "Preset unspellable templated key",
      {
        variables: { k: { type: "string" } },
        configuration: {
          values: {
            agents: { defaults: { utilityModel: { "kind{{ vars.k }}": "openai/gpt-4.1-mini" } } },
          },
        },
      },
    ],
    [
      "Preset templated key with null value",
      {
        variables: { key: { type: "string" } },
        configuration: {
          values: { agents: { defaults: { utilityModel: { "{{ vars.key }}": null } } } },
        },
      },
    ],
    [
      "Preset fallbacks-only templated key with non-array value",
      {
        variables: { key: { type: "string" } },
        configuration: {
          values: { agents: { defaults: { utilityModel: { "fall{{ vars.key }}": "alias" } } } },
        },
      },
    ],
    [
      "Preset boolean utilityModel",
      {
        variables: { utility: { type: "boolean" } },
        configuration: {
          values: { agents: { defaults: { utilityModel: "{{ vars.utility }}" } } },
        },
      },
    ],
    [
      "Preset number primary",
      {
        variables: { n: { type: "number" } },
        configuration: {
          values: { agents: { defaults: { utilityModel: { primary: "{{ vars.n }}" } } } },
        },
      },
    ],
    [
      "Preset number fallback item",
      {
        variables: { n: { type: "number" } },
        configuration: {
          values: { agents: { defaults: { utilityModel: { fallbacks: ["{{ vars.n }}"] } } } },
        },
      },
    ],
  ]) {
    assertRefused(await savePreset(context, template, label), defaultsMessage, { label });
  }

  // Valid shapes save as sent: empty string disables utility routing, bare names remain model
  // aliases by design, and empty or populated strict objects are accepted.
  for (const utilityModel of [
    "",
    "disabled",
    {},
    { primary: "", fallbacks: [] },
    { primary: "openai/gpt-4.1-mini", fallbacks: ["openai/gpt-4.1-nano"] },
  ]) {
    await acceptedOnSave(context, { agents: { defaults: { utilityModel } } });
  }

  // TODO(utility-model-stored-rule): a row stored before this rule still reads and is not yet
  // refused at Agent save or deploy admission (flip this when the stored-rule follow-up lands).
  const stored = await storedConfigurationFixture("compute-utility-model-stored", {
    name: "Stored utilityModel consumer",
    secretName: "stored-utility-model-key",
  });
  const stale = {
    ...runtimeSelected,
    agents: {
      ...runtimeSelected.agents,
      defaults: { ...runtimeSelected.agents.defaults, utilityModel: null },
    },
  };
  await writePastOcc(stored.agent.configurationDriver, stored.agent.configurationId, stale);
  const readBack = await readConfiguration(stored.context, stored.agent.item);
  assert.equal(readBack.values.agents.defaults.utilityModel, null);
  assert.equal((await agentSave(stored.context, stored.agent)).status, 200);
  await deployAccepted(stored.context, stored.agent.agentPath);
});

test("dedicated Pi deployment admits a roster and the gateway keeps its models", async () => {
  const context = await kubernetesRuleFixture("compute-dedicated-pi", "validateHarnessAuth");
  const values = createHarnessConfiguration("pi", "gpt-4.1");
  values.agents.defaults.model = {
    primary: "openai/gpt-4.1",
    fallbacks: ["openai/gpt-4.1-mini"],
  };
  values.agents.defaults.models["openai/gpt-4.1-mini"] = { agentRuntime: { id: "pi" } };
  values.agents.entries = {
    main: {
      model: "openai/gpt-4.1",
      models: { "openai/gpt-4.1": { agentRuntime: { id: "pi" } } },
    },
  };
  values.models.providers.openai.models.push({
    id: "gpt-4.1-mini",
    name: "gpt-4.1-mini",
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  const agent = await deployableAgent(context, context.namespace, {
    values,
    name: "Dedicated Pi",
    secretName: "pi-model-key",
    executionMode: "dedicated",
  });
  const deployed = await deployAccepted(context, agent.agentPath, "Dedicated Pi");
  assert.equal(deployed.body.data.harness.id, "pi");
  assert.equal(deployed.body.data.harness.mode, "dedicated");
  const driver = createTestKubernetesComputeDriver("compute-dedicated-pi-render", {
    gatewayRuntime: true,
  });
  const document = JSON.parse(
    driver.gatewaySnapshot(deployed.body.data, "pi-acp", undefined, false).data["openclaw.json"],
  );
  assert.deepEqual(document.agents.defaults.model, {
    primary: "acp-pi/compatible/gpt-4.1",
    fallbacks: ["acp-pi/compatible/gpt-4.1-mini"],
  });
  assert.equal(document.agents.entries.main.model, "acp-pi/compatible/gpt-4.1");
  assert.equal(
    document.agents.entries.main.models["acp-pi/compatible/gpt-4.1"].agentRuntime.id,
    "acp-pi",
  );
});
