import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { resolveApprovedHarness as resolveApprovedDevelopmentHarness } from "../../apps/controller/src/composition/production-harness.ts";
import type {
  Agent,
  AuthorizationRequest,
  ComputeDriver,
  Driver,
  HarnessAuthBinding,
  OpenClawConfigurationDocument,
  SecretMetadata,
  SecretReference,
} from "../../packages/contracts/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import {
  AuthorizationDeniedError,
  DependencyUnavailableError,
  InMemoryPlatformState,
  NamespaceNotEmptyError,
  NamespaceNotReadyError,
  OpenClawController,
  ResourceConflictError,
  ScopeViolationError,
  HarnessAuthSecretDriverError,
  ProvisioningSecretDriverError,
  SecretDriverOwnershipError,
  SecretStorageDriverError,
  SecretValueError,
} from "../../packages/occ/src/index.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import {
  createDevelopmentComputeDriver,
  registerAndSelectDrivers,
} from "../helpers/development.ts";
import {
  bindRole,
  grantRole,
  principalIAMState,
  type ActionsByKind,
} from "../helpers/iam-grants.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { servedAs } from "../helpers/agent-identity.ts";
import { withGatewaySecurityDefaults } from "../helpers/admitted-configuration.ts";

const administrator = "principal-secret-administrator";
const deployer = "principal-secret-deployer";
const noSecretOperator = "principal-secret-without-operate";
const secretConsumer = "principal-secret-consumer";
const metadataReader = "principal-secret-metadata-reader";
const zeroGrant = "principal-secret-zero-grant";
const installation = Object.freeze({
  id: "installation-secret-occ",
  name: "Secret OCC conformance",
  createdAt: "2026-08-28T00:00:00.000Z",
});
const missingSecretId = "sec_00000000-0000-4000-8000-00000000ffff";
const noConsumers = {
  agents: [],
  credentialSources: [],
  provisioningRequests: [],
  unreadable: 0,
  truncated: false,
};

/** A requested Secret the Namespace does not hold is a scope miss, never a driver 503. */
const scopeMiss = (error: unknown) =>
  error instanceof ScopeViolationError && !(error instanceof DependencyUnavailableError);

/** A refused grant (optionally exactly `authorization`) that answers before any driver check. */
function deniedFirst(authorization?: Pick<AuthorizationRequest, "action" | "resource">) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error instanceof AuthorizationDeniedError, `${error.name}: ${error.message}`);
    assert.ok(!(error instanceof DependencyUnavailableError));
    if (authorization !== undefined) {
      assert.deepEqual(error.authorization, authorization);
    }
    return true;
  };
}

/** A refusal after a Secret Driver change: still a 503, of `ErrorClass`, naming the fix. */
function namesFix(
  ErrorClass: abstract new (...args: never[]) => SecretDriverOwnershipError,
  remedy: RegExp,
  operation?: string,
) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error instanceof ErrorClass, `${error.name}: ${error.message}`);
    assert.ok(error instanceof DependencyUnavailableError);
    if (operation !== undefined) {
      assert.ok("operation" in error);
      assert.equal(error.operation, operation);
    }
    assert.match(error.message, remedy);
    return true;
  };
}
type FixtureOptions = {
  computeOverrides?: Partial<ComputeDriver>;
  secretDriver?: ReturnType<typeof createTestSecretDriver>;
  namespaceName?: string;
  skipAgent?: boolean;
  ready?: boolean;
};
type AgentUpdate = Partial<Parameters<OpenClawController["updateAgent"]>[1]>;
type AgentCreate = Partial<Parameters<OpenClawController["createAgent"]>[1]>;
/** A ready Namespace (unless `ready: false`) with one Agent (unless `skipAgent`) and helpers. */
async function buildFixture(options: FixtureOptions) {
  const principalIds = [
    administrator,
    deployer,
    noSecretOperator,
    secretConsumer,
    metadataReader,
    zeroGrant,
  ];
  const issuer = "secret-occ-conformance";
  const iamState = principalIAMState(principalIds, issuer);
  const grant = (subjectId: string, name: string, permissions: ActionsByKind, bindingName = name) =>
    grantRole(iamState, subjectId, {
      id: `secret-occ-${name}-role`,
      bindingId: `secret-occ-${bindingName}-binding`,
      permissions,
      namespaceId: undefined,
      resource: undefined,
    });
  grant(administrator, "administrator", {
    namespace: ["create", "read", "delete"],
    configuration: ["create", "read", "update", "delete"],
    secret: ["create", "read", "update", "delete", "operate"],
    agent: ["create", "read", "update", "deploy", "operate"],
    agent_revision: ["read"],
  });
  grant(deployer, "deployer", {
    namespace: ["read"],
    configuration: ["read"],
    agent: ["read", "deploy"],
    secret: ["operate"],
    agent_revision: ["read"],
  });
  grant(noSecretOperator, "no-secret", {
    namespace: ["read"],
    configuration: ["read"],
    agent: ["read", "deploy"],
    agent_revision: ["read"],
  });
  grant(secretConsumer, "agent-secret", { secret: ["operate"] }, "secret-consumer");
  grant(metadataReader, "metadata-reader", {
    namespace: ["read"],
    configuration: ["create", "read", "update"],
    agent: ["create", "read", "update"],
    secret: ["read"],
  });
  const iam = new NativeIAMDriver(
    { loadNativeIAMState: async () => iamState },
    { id: "secret-occ-iam" },
  );
  const controller = new OpenClawController(installation, { state: new InMemoryPlatformState() });
  await controller.initializeSandboxNetworkPolicyCeiling(administrator);
  const compute =
    options.computeOverrides === undefined
      ? createDevelopmentComputeDriver()
      : Object.freeze({ ...createDevelopmentComputeDriver(), ...options.computeOverrides });
  const configurationDriver = createTestConfigurationDriver({ id: "secret-occ-configuration" });
  const secretDriver = options.secretDriver ?? createTestSecretDriver();
  registerAndSelectDrivers(controller, [iam, compute, configurationDriver, secretDriver]);

  const namespace = await controller.createNamespace(administrator, {
    name: options.namespaceName ?? "Secret OCC tenant",
  });
  const namespaceId = namespace.id;
  const createSecret = (name: string, value = `synthetic-${name}`) =>
    controller.createSecret(administrator, { namespaceId, name, value });
  const updateSecret = (secretId: string, value: string, principalId = administrator) =>
    controller.updateSecret(principalId, { namespaceId, secretId, value });
  const configure = (values: OpenClawConfigurationDocument = {}) =>
    controller.createConfiguration(administrator, { namespaceId, kind: "agent", values });
  const createAgent = (
    name: string,
    configurationId: string,
    fields: AgentCreate = {},
    principalId = administrator,
  ) => controller.createAgent(principalId, { namespaceId, name, configurationId, ...fields });
  const baseConfiguration = options.skipAgent ? undefined : await configure();
  const agent =
    baseConfiguration && (await createAgent("Secret owner agent", baseConfiguration.id));
  /** Updates the fixture Agent (or `fields.agentId`), keeping its first Configuration by default. */
  const updateAgent = (principalId: string, fields: AgentUpdate = {}) => {
    assert.ok(agent);
    return controller.updateAgent(principalId, {
      namespaceId,
      agentId: agent.id,
      configurationId: agent.configurationId,
      ...fields,
    });
  };
  const deploy = (principalId = administrator) => {
    assert.ok(agent);
    return controller.deployAgent(
      principalId,
      { namespaceId, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    );
  };
  function select<T extends Driver>(driver: T) {
    controller.registerDriver(driver);
    controller.selectDriver(driver.capability, driver.id);
    return driver;
  }
  /** The Installation re-selects its Secret Driver; Secrets stored so far keep the old one. */
  const replaceSecretDriver = () => select(createTestSecretDriver({ id: "secret-replacement" }));
  const denyOperate = (resourceId: string) =>
    iamState.restrictions.push({
      id: `deny-operate-${resourceId}`,
      namespaceId,
      action: "operate",
      resourceKind: "secret",
      resourceId,
      effect: "deny",
    });

  async function makeReady() {
    await controller.transact((transaction) =>
      transaction.namespaces.transitionNamespaceStatus(namespaceId, "provisioning", "ready"),
    );
    if (agent) {
      const modelSecret = await createSecret("fixture-harness-key", "synthetic-harness-key");
      iamState.identities.push({
        kind: "service_principal",
        id: agent.servicePrincipalId,
        namespaceId,
        agentId: agent.id,
      });
      bindRole(iamState, agent.servicePrincipalId, {
        id: "fixture-harness-consumer",
        roleId: "secret-occ-agent-secret-role",
        namespaceId,
        resource: { kind: "secret", id: modelSecret.id },
      });
      await updateAgent(administrator, {
        harnessAuth: { method: "api_key", source: modelSecret.ref },
      });
    }
  }
  if (options.ready !== false) {
    await makeReady();
  }

  return {
    agent,
    configurationDriver,
    configure,
    controller,
    createAgent,
    createSecret,
    denyOperate,
    deploy,
    iamState,
    makeReady,
    missingRef: { kind: "secret", namespaceId, id: missingSecretId } satisfies SecretReference,
    namespace,
    replaceSecretDriver,
    secretDriver,
    select,
    updateAgent,
    updateSecret,
  };
}

type Fixture = Awaited<ReturnType<typeof buildFixture>>;
function fixture(options: FixtureOptions & { skipAgent: true }): Promise<Fixture>;
function fixture(
  options?: FixtureOptions & { skipAgent?: false },
): Promise<Fixture & { agent: Agent }>;
async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const result = await buildFixture(options);
  if (!options.skipAgent) {
    assert.ok(result.agent);
  }
  return result;
}

test("Secret storage requires a ready Namespace and no Agent owner before any gateway deployment", async () => {
  const { controller, createSecret, makeReady, namespace, secretDriver } = await fixture({
    skipAgent: true,
    ready: false,
  });

  // Secret material can be stored only after Compute has made the Namespace ready.
  await assert.rejects(
    createSecret("model-key-before-ready", "sk-test-before-ready"),
    NamespaceNotReadyError,
  );
  assert.equal(secretDriver.calls.length, 0);

  await makeReady();
  const secret = await createSecret("model-key", "sk-test-original");

  assert.deepEqual(Object.keys(secret).sort(), ["id", "name", "namespaceId", "ref"]);
  assert.deepEqual(secret.ref, { kind: "secret", namespaceId: namespace.id, id: secret.id });
  assert.equal(secretDriver.valueFor(secret), "sk-test-original");
  assert.deepEqual(await controller.readSecret(administrator, namespace.id, secret.id), {
    ...secret,
    consumers: noConsumers,
  });
  assert.equal(JSON.stringify(secret).includes("sk-test-original"), false);
  await assert.rejects(
    controller.deleteNamespace(administrator, namespace.id),
    NamespaceNotEmptyError,
  );
});

test("Secret material, metadata, and binding permissions stay separate", async () => {
  const { controller, createAgent, namespace, ...f } = await fixture();
  const secret = await f.createSecret("permission-boundary-key", "sk-test-boundary");

  await assert.rejects(
    f.updateSecret(secret.id, "sk-test-denied-update", secretConsumer),
    AuthorizationDeniedError,
  );
  await assert.rejects(
    controller.deleteSecret(secretConsumer, namespace.id, secret.id),
    AuthorizationDeniedError,
  );
  assert.deepEqual(await controller.readSecret(metadataReader, namespace.id, secret.id), {
    ...secret,
    consumers: noConsumers,
  });

  await assert.rejects(
    createAgent(
      "unauthorized-bound-agent",
      f.agent.configurationId,
      { harnessAuth: { method: "api_key", source: secret.ref } },
      metadataReader,
    ),
    deniedFirst({ action: "operate", resource: secret.ref }),
  );
});

test("listing Secrets requires Namespace read before filtering each Secret", async () => {
  const { controller, createSecret, namespace } = await fixture();
  const secret = await createSecret("listing-boundary-key", "sk-test-listing");
  const missingNamespace = "ns_00000000-0000-4000-8000-000000000000";

  // Without Namespace read, an existing and a missing Namespace are indistinguishable.
  for (const namespaceId of [namespace.id, missingNamespace]) {
    for (const principal of [zeroGrant, secretConsumer]) {
      await assert.rejects(
        controller.listSecrets(principal, namespaceId),
        AuthorizationDeniedError,
      );
    }
  }
  // Namespace read admits the list; each Secret still needs its own read.
  assert.deepEqual(await controller.listSecrets(noSecretOperator, namespace.id), []);
  const listed = await controller.listSecrets(metadataReader, namespace.id);
  assert.ok(listed.some(({ id }) => id === secret.id));
});

test("deployment admission stamps immutable native logging after sandbox policy", async () => {
  const { agent, configurationDriver, configure, deploy, namespace, select, updateAgent } =
    await fixture();
  const originalValues = {
    logging: {
      level: "debug",
      consoleLevel: "debug",
      consoleStyle: "pretty",
      redactSensitive: "off",
      tenant: "kept",
    },
    diagnostics: { otel: { logs: true, traces: true } },
    app: { mode: "support" },
    agents: { defaults: { model: "codex/gpt-test" } },
    models: { providers: { codex: { agentRuntime: { id: "codex" } } } },
  };
  const configuration = await configure(originalValues);
  await updateAgent(administrator, {
    configurationId: configuration.id,
    executionMode: "dedicated",
  });
  select({
    id: "secret-occ-sandbox",
    capability: "sandbox",
    implementation: "test-sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["filesystem"],
    configureAgent(values: OpenClawConfigurationDocument) {
      const logging = values.logging;
      assert.ok(typeof logging === "object" && logging !== null && !Array.isArray(logging));
      return { ...values, sandboxed: true, logging: { ...logging, level: "error" } };
    },
    async cleanup() {},
  });

  const revision = await deploy();
  const stored = await configurationDriver.read({
    namespaceId: namespace.id,
    id: configuration.id,
  });

  assert.deepEqual(stored.values, originalValues);
  // The omitted roster gains its served main entry, named after the OCC Agent, and admission
  // fills the Gateway security defaults.
  assert.deepEqual(
    revision.configuration,
    withGatewaySecurityDefaults(
      servedAs(
        {
          ...originalValues,
          sandboxed: true,
          logging: {
            level: "info",
            consoleLevel: "info",
            consoleStyle: "json",
            tenant: "kept",
          },
          diagnostics: { otel: { logs: false, traces: true } },
        },
        agent.name,
      ),
    ),
  );
});

test("an Agent's Harness grant does not authorize the caller to deploy", async () => {
  const { agent, controller, deploy, namespace } = await fixture();
  const auth = (await controller.getAgent(administrator, namespace.id, agent.id)).harnessAuth;
  assert.ok(auth?.method === "api_key");
  await assert.rejects(
    deploy(noSecretOperator),
    deniedFirst({ action: "operate", resource: auth.source }),
  );
  assert.equal((await deploy(deployer)).agentId, agent.id);
});

test("Harness admission rejects a changed Secret backend identity", async () => {
  const { agent, controller, deploy, namespace, secretDriver } = await fixture();
  secretDriver.setResolveOverride((stored) => ({ ...stored.backendRef, uid: "uid-foreign" }));
  await assert.rejects(
    deploy(),
    (error) =>
      error instanceof DependencyUnavailableError &&
      error.message === "The Harness Secret backend identity changed.",
  );
  assert.deepEqual(
    (await controller.listRevisions(administrator, namespace.id, agent.id)).revisions,
    [],
  );
});

test("failed Secret updates do not roll back or leak the old value", async () => {
  const secretDriver = createTestSecretDriver({
    updateError: new Error("backend printed sk-test-v2"),
  });
  const { createSecret, updateSecret } = await fixture({ secretDriver });
  const secret = await createSecret("model-key", "sk-test-v1");

  await assert.rejects(
    updateSecret(secret.id, "sk-test-v2"),
    (error) =>
      error instanceof DependencyUnavailableError &&
      !error.message.includes("sk-test-v1") &&
      !error.message.includes("sk-test-v2"),
  );
  assert.equal(secretDriver.valueFor(secret), "sk-test-v1");
  const lastCall = secretDriver.calls.at(-1);
  assert.ok(lastCall && "secret" in lastCall);
  const sent = JSON.stringify(lastCall.secret);
  assert.equal(sent.includes("sk-test-v1"), false);
  assert.equal(sent.includes("sk-test-v2"), false);
});

/**
 * A channel directory lookup on a bare controller. Input that passes the check reaches
 * authorization, which this controller cannot provide.
 */
function directoryLookup() {
  const controller = new OpenClawController(installation, { state: new InMemoryPlatformState() });
  return (input: Partial<Parameters<OpenClawController["lookupChannelDirectory"]>[2]>) =>
    controller.lookupChannelDirectory(administrator, "ns_directory", {
      provider: "slack",
      sourceId: "source_directory",
      kind: "users",
      ...input,
    });
}
const lookupRefused = (error: unknown) =>
  error instanceof ScopeViolationError &&
  error.message === "The channel directory lookup input is invalid.";
const lookupAdmitted = (error: unknown) =>
  error instanceof DependencyUnavailableError &&
  error.message === "The selected authorization Driver is unavailable.";

test("channel directory lookup refuses saved IDs with C0 controls or DEL before authorization", async () => {
  const lookup = directoryLookup();
  // The controller uses the shared @openclaw-enterprise/utils check, swept over every code
  // unit in utils.test.ts; these are its boundaries as seen through the lookup input.
  for (const code of [0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f]) {
    const character = String.fromCharCode(code);
    for (const id of [`${character}U2`, `U${character}2`, `U2${character}`]) {
      await assert.rejects(lookup({ ids: ["U0001", id] }), lookupRefused, code.toString(16));
    }
  }
  // C1 controls, line separators, lone surrogates and other Unicode pass the input check.
  for (const id of [
    "U 2",
    "U~2",
    "U\u00802",
    "U\u00852",
    "U\u009f2",
    "U\u00a02",
    "U\u20282",
    "U\u20292",
    "U\ufeff2",
    "U\ud8002",
    "U\u{1f600}2",
  ]) {
    await assert.rejects(lookup({ ids: ["U0001", id] }), lookupAdmitted, JSON.stringify(id));
  }
});

test("channel directory lookup measures the query and saved IDs in characters, as the contract does", async () => {
  const lookup = directoryLookup();
  // Each emoji is one character (code point) but two UTF-16 code units; the contract allows 200.
  const emoji = (count: number) => "\u{1f600}".repeat(count);
  await assert.rejects(lookup({ query: emoji(200) }), lookupAdmitted, "200-character query");
  await assert.rejects(lookup({ query: emoji(201) }), lookupRefused, "201-character query");
  await assert.rejects(lookup({ ids: ["U0001", emoji(200)] }), lookupAdmitted, "200-character ID");
  await assert.rejects(lookup({ ids: ["U0001", emoji(201)] }), lookupRefused, "201-character ID");
});

test("Secret values are checked before the Secret Driver sees them, on create and update", async () => {
  const { controller, createSecret, namespace, secretDriver, updateSecret } = await fixture({
    skipAgent: true,
  });
  const largest = "x".repeat(65_536);
  const secret = await createSecret("largest-value", largest);
  assert.equal(secretDriver.valueFor(secret), largest);
  const writes = secretDriver.calls.length;

  // Internal callers (device login sessions) reach this check without the HTTP schema.
  for (const [value, code] of [
    ["bad\u0000value", "INVALID_VALUE"],
    ["lone \ud800 surrogate", "INVALID_VALUE"],
    [`${largest}x`, "TOO_LONG"],
    ["\u00e9".repeat(32_769), "TOO_LONG"],
  ] as const) {
    const invalid = (error: unknown) => error instanceof SecretValueError && error.code === code;
    await assert.rejects(createSecret(`rejected-${code}`, value), invalid);
    await assert.rejects(updateSecret(secret.id, value), invalid);
  }
  assert.equal(secretDriver.calls.length, writes);
  assert.equal(secretDriver.valueFor(secret), largest);
  assert.deepEqual(
    (await controller.listSecrets(administrator, namespace.id)).map(({ name }) => name),
    ["largest-value"],
  );
});

test("a Secret whose metadata does not commit leaves no backend copy behind", async () => {
  const { createSecret, secretDriver } = await fixture({ skipAgent: true });
  const kept = await createSecret("model-key", "sk-test-kept");
  // The duplicate name is refused by State after the driver stored the second value.
  await assert.rejects(createSecret("model-key", "sk-test-orphan"), ResourceConflictError);
  const [, orphan] = secretDriver.calls.filter((call) => call.operation === "create");
  assert.ok(orphan);
  assert.equal(orphan.value, "sk-test-orphan");
  assert.equal(secretDriver.has(orphan.identity), false);
  assert.deepEqual(
    secretDriver.calls.filter((call) => call.operation === "delete").map(({ secret }) => secret.id),
    [orphan.identity.id],
  );
  assert.equal(secretDriver.valueFor(kept), "sk-test-kept");
});

test("after a Secret Driver change a Secret still reads, but update and delete name the fix", async () => {
  const { controller, createSecret, namespace, secretDriver, ...f } = await fixture({
    skipAgent: true,
  });
  const secret = await createSecret("model-key", "sk-test-original");
  const bound = await createSecret("bound-key", "sk-test-bound");
  await f.createAgent("bound-key-agent", (await f.configure()).id, {
    harnessAuth: { method: "api_key", source: bound.ref },
  });
  // A reconfigured Installation selects a new driver; it must not write the old driver's Secret.
  const replacement = f.replaceSecretDriver();
  const update = (principalId: string, secretId = secret.id) =>
    f.updateSecret(secretId, "sk-test-rotated", principalId);
  const remove = (principalId: string, secretId = secret.id) =>
    controller.deleteSecret(principalId, namespace.id, secretId);

  // Reads return OCC metadata and never call a driver.
  assert.equal((await controller.readSecret(administrator, namespace.id, secret.id)).id, secret.id);

  await assert.rejects(
    update(administrator),
    namesFix(SecretStorageDriverError, /Create a new Secret/, "update"),
  );
  await assert.rejects(
    remove(administrator),
    namesFix(
      SecretStorageDriverError,
      /once the Installation again selects the Secret Driver that stored it/,
      "delete",
    ),
  );

  // Grants, the lookup and the reference check still answer first, unchanged.
  for (const attempt of [update, remove]) {
    await assert.rejects(attempt(metadataReader), deniedFirst());
    await assert.rejects(attempt(administrator, missingSecretId), scopeMiss);
  }
  await assert.rejects(remove(administrator, bound.id), (error) => {
    assert.ok(error instanceof ResourceConflictError);
    assert.equal(error.name, "SecretReferencedError");
    return true;
  });

  // No usable selected driver is an outage, not an ownership problem: the generic text stays.
  const implementation = replacement.implementation;
  replacement.implementation = "test-changed-after-selection";
  for (const attempt of [update, remove]) {
    await assert.rejects(attempt(administrator), (error) => {
      assert.ok(error instanceof DependencyUnavailableError);
      assert.ok(!(error instanceof SecretDriverOwnershipError), error.name);
      assert.equal(
        error.message,
        "The selected Secret Driver is unavailable or does not own this Secret.",
      );
      return true;
    });
  }
  replacement.implementation = implementation;

  assert.deepEqual(replacement.calls, []);
  assert.equal(secretDriver.valueFor(secret), "sk-test-original");
  assert.equal(secretDriver.has(secret), true);

  // With its driver selected again, the Secret updates and deletes as usual.
  controller.selectDriver("secret", secretDriver.id);
  await update(administrator);
  assert.equal(secretDriver.valueFor(secret), "sk-test-rotated");
  await remove(administrator);
  assert.equal(secretDriver.has(secret), false);
});

test("after a Secret Driver change an Agent update can replace the old Harness Secret but not keep it", async () => {
  const { agent, controller, createAgent, iamState, namespace, updateAgent, ...f } =
    await fixture();
  const stored = async () =>
    (await controller.getAgent(administrator, namespace.id, agent.id)).harnessAuth;
  const oldHarnessAuth = await stored();
  assert.ok(oldHarnessAuth?.method === "api_key");

  // The Installation re-selects its Secret Driver; the old Harness Secret stays stored.
  f.replaceSecretDriver();

  // Keeping the old Secret is still refused, as is creating an Agent with it: deploy could not
  // deliver it. The message names the fix.
  const harnessFix = namesFix(HarnessAuthSecretDriverError, /set harnessAuth to another Secret/);
  await assert.rejects(updateAgent(administrator, { harnessAuth: oldHarnessAuth }), harnessFix);
  await assert.rejects(f.deploy(), harnessFix);
  await assert.rejects(
    createAgent("Second old-key agent", agent.configurationId, { harnessAuth: oldHarnessAuth }),
    harnessFix,
  );
  assert.deepEqual(await stored(), oldHarnessAuth);

  // Any update still needs operate on the bound Secret, denied before any lookup, including
  // the lookup of a requested Secret that does not exist.
  f.denyOperate(oldHarnessAuth.source.id);
  const missing = { method: "api_key", source: f.missingRef } satisfies HarnessAuthBinding;
  for (const fields of [{}, { harnessAuth: null }, { harnessAuth: missing }]) {
    await assert.rejects(
      updateAgent(administrator, fields),
      deniedFirst({ action: "operate", resource: oldHarnessAuth.source }),
    );
  }
  // A requested Harness Secret is denied before its lookup too: without operate, the old-driver
  // Secret gets the same 403 as a missing one, never this 503 or a 404.
  f.denyOperate(missing.source.id);
  for (const harnessAuth of [oldHarnessAuth, missing]) {
    await assert.rejects(
      createAgent("Denied old-key agent", agent.configurationId, { harnessAuth }),
      deniedFirst({ action: "operate", resource: harnessAuth.source }),
    );
  }
  iamState.restrictions.length = 0;
  // A requested Secret the Namespace does not hold stays a scope miss, not this 503.
  await assert.rejects(updateAgent(administrator, { harnessAuth: missing }), scopeMiss);
  assert.deepEqual(await stored(), oldHarnessAuth);

  // An update that binds nothing new succeeds, and so does one that clears the old Secret.
  assert.deepEqual((await updateAgent(administrator)).harnessAuth, oldHarnessAuth);
  assert.equal((await updateAgent(administrator, { harnessAuth: null })).harnessAuth, null);

  // A Secret stored through the new driver binds as usual.
  const current = await f.createSecret("replacement-harness-key");
  const harnessAuth = { method: "api_key", source: current.ref } satisfies HarnessAuthBinding;
  assert.deepEqual((await updateAgent(administrator, { harnessAuth })).harnessAuth, harnessAuth);
});

test("after a Secret Driver change Agent provisioning names the fix for its old-driver Harness Secret", async () => {
  const { configurationDriver, controller, createSecret, iamState, namespace, ...f } =
    await fixture({
      skipAgent: true,
      computeOverrides: {
        agentProvisioning: { executionModes: ["dedicated"] },
        validateAgentProvisioning() {},
        async provisionAgentRuntimeCredentials() {
          assert.fail("Provisioning admission must not provision runtime credentials.");
        },
        async getAgentRuntimeCredentialStatus() {
          return { transportConfigured: false };
        },
      },
    });
  grantRole(iamState, administrator, {
    id: "secret-occ-installation-administrator-role",
    permissions: { installation: ["administer"] },
    namespaceId: undefined,
    resource: undefined,
  });
  Object.assign(configurationDriver, {
    async createExact() {
      assert.fail("Provisioning admission must not create a Configuration.");
    },
    async inspectExact() {
      assert.fail("Provisioning admission must not inspect a Configuration.");
    },
  });
  const oldKey = await createSecret("old-model-key");
  f.replaceSecretDriver();
  const currentKey = await createSecret("current-model-key");

  let request = 0;
  const provision = (key: Pick<SecretMetadata, "ref">) =>
    controller.provisionAgent(administrator, {
      namespaceId: namespace.id,
      requestId: `req_secret_occ_${(request += 1)}`,
      name: "Provisioned agent",
      executionMode: "dedicated",
      configuration: {
        kind: "agent",
        values: {
          agents: { defaults: { model: "codex/gpt-test" } },
          models: { providers: { codex: { agentRuntime: { id: "codex" } } } },
        },
      },
      harnessAuth: { method: "api_key", source: key.ref },
    });
  const provisioningFix = namesFix(
    ProvisioningSecretDriverError,
    /submit a new provisioning request/,
  );

  await assert.rejects(provision(oldKey), provisioningFix);

  // Grants and the lookup still answer first.
  f.denyOperate(oldKey.id);
  await assert.rejects(provision(oldKey), deniedFirst({ action: "operate", resource: oldKey.ref }));
  iamState.restrictions.length = 0;
  await assert.rejects(provision({ ref: f.missingRef }), scopeMiss);

  // Secrets stored through the selected driver pass, reaching the PostgreSQL-only work store.
  await assert.rejects(provision(currentKey), (error) => {
    assert.ok(error instanceof DependencyUnavailableError);
    assert.ok(!(error instanceof SecretDriverOwnershipError), error.message);
    assert.match(error.message, /requires durable PostgreSQL state/);
    return true;
  });
});
