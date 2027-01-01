import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  PRODUCTION_HARNESS_DESCRIPTOR,
  resolveApprovedHarness as resolveApprovedDevelopmentHarness,
} from "../../apps/controller/src/composition/production-harness.ts";
import {
  CodexPluginDriver,
  OCCPluginDriver,
} from "../../apps/controller/src/drivers/plugin/index.ts";
import { NativeIAMDriver, type NativeIAMState } from "../../packages/iam/src/index.ts";
import {
  PERMISSION_ACTIONS,
  isResourceKind,
  type Agent,
  type AuthorizationDecision,
  type ComputeDriver,
  type Driver,
  type IAMDriver,
  type Namespace,
  type NamespaceLifecycleHooks,
  type OpenClawConfigurationDocument,
  type Permission,
  type Role,
  type AccessBinding,
  type SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import {
  AgentPrincipalAuthorizationError,
  AuthorizationDeniedError,
  DedicatedOpenClawSandboxError,
  DependencyUnavailableError,
  DriverSelectionError,
  InMemoryPlatformState,
  NamespaceNotEmptyError,
  NamespaceNotReadyError,
  OpenClawController,
  ScopeViolationError,
  type ControllerOptions,
  type PlatformReadView,
  type PlatformUnitOfWork,
} from "../../packages/occ/src/index.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { registerAndSelectDrivers } from "../helpers/development.ts";
import { AuditEventFactory } from "../../packages/audit/src/index.ts";
import { ensureStaticTokenService } from "../helpers/static-token-service.ts";
import { permissionsFor } from "../helpers/iam-grants.ts";
import { requestFailure } from "../../apps/controller/src/http/errors.ts";
import { agentPrincipalDenied } from "../helpers/refusal-text.mjs";
import { servedAs } from "../helpers/agent-identity.ts";
import { admittedConfiguration } from "../helpers/admitted-configuration.ts";
import { gatewayRouting } from "../helpers/kubernetes-routed-options.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";

const installation = {
  id: "installation-a",
  name: "Enterprise installation",
  createdAt: "2026-08-15T00:00:00.000Z",
};
type MutableIAMState = { [K in keyof NativeIAMState]: NativeIAMState[K][number][] };
const iamStates = new WeakMap<IAMDriver, MutableIAMState>();

function record(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function nested(value: unknown, ...keys: string[]): Record<string, unknown> {
  let result = record(value);
  for (const key of keys) {
    result = record(result[key]);
  }
  return result;
}

function checkedPermissions(value: unknown): Permission[] {
  assert.ok(Array.isArray(value));
  assert.ok(
    value.every((item: unknown): item is Permission => {
      const entry = record(item);
      return (
        isResourceKind(entry.resourceKind) &&
        PERMISSION_ACTIONS.some((action) => action === entry.action)
      );
    }),
  );
  return value;
}

function invokeMalformed(
  method: (...args: never[]) => unknown,
  receiver: object,
  args: unknown[],
): Promise<unknown> {
  const result: unknown = Reflect.apply(method, receiver, args);
  assert.ok(result instanceof Promise);
  return result;
}

function createIAMDriver({
  identities = [],
  roles = [],
  bindings = [],
  restrictions = [],
}: Partial<MutableIAMState> = {}) {
  const state: MutableIAMState = {
    identities: [
      {
        kind: "principal",
        id: "principal-admin",
        issuer: "https://identity.example.com",
        subject: "administrator",
      },
      {
        kind: "principal",
        id: "principal-unbound",
        issuer: "https://identity.example.com",
        subject: "unbound",
      },
      ...identities,
    ],
    groups: [],
    memberships: [],
    roles: [
      {
        id: "role-admin",
        permissions: checkedPermissions(
          permissionsFor({
            namespace: ["create", "read", "delete"],
            configuration: ["create", "read"],
            credential_source: ["create", "operate"],
            agent: ["create", "read", "update", "deploy", "operate"],
          }),
        ),
      },
      ...roles,
    ],
    bindings: [
      {
        id: "binding-admin",
        subjectKind: "identity",
        subjectId: "principal-admin",
        roleId: "role-admin",
      },
      ...bindings,
    ],
    restrictions,
  };
  const iam = new NativeIAMDriver(
    { loadNativeIAMState: async () => state },
    { id: "iam-native-a", implementation: "native" },
  );
  iamStates.set(iam, state);
  return iam;
}

function createDrivers(iam: IAMDriver) {
  const calls = {
    ensureNamespace: 0,
    deleteNamespace: 0,
    prepareRevision: 0,
    stop: 0,
    retire: 0,
  };
  const compute: ComputeDriver = {
    id: "compute-driver-a",
    capability: "compute",
    implementation: "test-only-compute",
    // This passive lifecycle fixture represents a managed-capable Compute Driver.
    supportsGatewayManagedMode: true,
    // The deterministic lifecycle fixture needs no provider login.
    validateHarnessAuth(harness, auth) {
      if (
        auth.method !== "runtime" ||
        !(
          (harness.id === "openclaw" &&
            (harness.mode === "embedded" || harness.mode === "dedicated")) ||
          (harness.id === "codex" && harness.mode === "dedicated")
        )
      ) {
        throw new ScopeViolationError("Unsupported lifecycle fixture authentication.");
      }
    },
    async ensureNamespace(namespace) {
      calls.ensureNamespace += 1;
      return {
        namespaceId: namespace.id,
        namespaceReady: true,
      };
    },
    async deleteNamespace(namespace) {
      calls.deleteNamespace += 1;
      return {
        namespaceId: namespace.id,
        namespaceDeleted: true,
      };
    },
    async prepareRevision(revision) {
      calls.prepareRevision += 1;
      return {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        ready: true,
      };
    },
    async stopRevision() {
      calls.stop += 1;
    },
    async retireRevision() {
      calls.retire += 1;
    },
  };
  const configuration = createTestConfigurationDriver({ id: "configuration-driver-a" });
  return { iam, compute, configuration, calls };
}

type SandboxOptions = {
  id?: string;
  implementation?: string;
  facets?: readonly string[];
  configureAgent?: (...args: Parameters<NonNullable<SandboxDriver["configureAgent"]>>) => unknown;
};

function createSandboxDriver(options: SandboxOptions = {}) {
  return {
    id: options.id ?? "sandbox-driver-a",
    capability: "sandbox" as const,
    implementation: options.implementation ?? "openshell",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: options.facets ?? ["networking", "filesystem", "process"],
    ...(options.configureAgent === undefined ? {} : { configureAgent: options.configureAgent }),
    async provisionHarness(context: Parameters<NonNullable<SandboxDriver["provisionHarness"]>>[0]) {
      return {
        namespaceName: context.namespace.name,
        resourceName: `sandbox-${context.revision.id}`,
        agentId: context.revision.agentId,
        revisionId: context.revision.id,
      };
    },
    async cleanup() {},
  };
}

async function createController(
  iam: IAMDriver = createIAMDriver(),
  options: ControllerOptions = {},
) {
  let nextIdentifier = 0;
  const controller = new OpenClawController(installation, {
    ...options,
    now: () => new Date("2026-08-15T00:00:00.000Z"),
    createId: (kind) =>
      kind === "configuration"
        ? `cfg_${randomUUID()}`
        : kind === "credential_source"
          ? `cs_${randomUUID()}`
          : kind === "namespace"
            ? `ns_00000000-0000-4000-8000-${String(++nextIdentifier).padStart(12, "0")}`
            : `${kind}-${++nextIdentifier}`,
  });
  await controller.initializeSandboxNetworkPolicyCeiling("principal-admin");
  const drivers = createDrivers(iam);
  registerAndSelectDrivers(controller, [
    drivers.iam,
    drivers.compute,
    drivers.configuration,
    createTestSecretDriver(),
  ]);
  return { controller, ...drivers };
}

async function bindHarnessAuth(controller: OpenClawController, agent: Agent) {
  const iamState = iamStates.get(controller.selectedDriver("iam"));
  assert.ok(iamState);
  iamState.identities.push({
    kind: "service_principal",
    id: agent.servicePrincipalId,
    namespaceId: agent.namespaceId,
    agentId: agent.id,
  });
  await controller.updateAgent("principal-admin", {
    namespaceId: agent.namespaceId,
    agentId: agent.id,
    configurationId: agent.configurationId,
    harnessAuth: { method: "runtime" },
  });
}

async function createConfiguration(
  controller: OpenClawController,
  namespaceId: string,
  values: OpenClawConfigurationDocument = {},
  principalId = "principal-admin",
) {
  return controller.createConfiguration(principalId, { namespaceId, kind: "agent", values });
}

test("Agent stop records an authorized Agent-scoped target without deleting its revision", async () => {
  const { controller } = await createController();
  const namespace = await controller.createNamespace("principal-admin", { name: "Stop target" });
  await controller.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  const configuration = await createConfiguration(controller, namespace.id, { model: "gpt-test" });
  const created = await controller.createAgent("principal-admin", {
    namespaceId: namespace.id,
    name: "Stoppable Agent",
    configurationId: configuration.id,
  });
  assert.equal(created.desiredRuntimeState, "stopped");
  await bindHarnessAuth(controller, created);
  const revision = await controller.deployAgent(
    "principal-admin",
    { development: true, namespaceId: namespace.id, agentId: created.id },
    resolveApprovedDevelopmentHarness,
  );
  assert.equal(
    (await controller.getAgent("principal-admin", namespace.id, created.id)).desiredRuntimeState,
    "running",
  );

  const beforeDenial = controller.pendingOperations().length;
  await assert.rejects(
    controller.stopAgent("principal-unbound", namespace.id, created.id),
    AuthorizationDeniedError,
  );
  assert.equal(controller.pendingOperations().length, beforeDenial);

  const stopped = await controller.stopAgent("principal-admin", namespace.id, created.id);
  assert.equal(stopped.desiredRuntimeState, "stopped");
  assert.equal(
    (
      await controller.transact((state) => state.revisions.listRevisions(namespace.id, created.id))
    ).at(-1)?.id,
    revision.id,
  );
  const operation = controller.pendingOperations().at(-1);
  assert.ok(operation);
  assert.equal(operation.kind, "agent");
  assert.equal(operation.resourceId, created.id);
  assert.equal(operation.target, "stopped");
  assert.equal(operation.actorId, "principal-admin");
  assert.match(operation.operationId, /^[0-9a-f-]{36}$/);
});

test("only the controller selects explicitly registered Drivers for each capability", async () => {
  const { controller, iam, compute } = await createController();

  assert.equal(controller.selectedDriver("iam"), iam);
  assert.equal(controller.selectedDriver("compute"), compute);

  assert.throws(() => {
    controller.selectDriver("compute", iam.id);
  }, DriverSelectionError);
  assert.throws(() => {
    controller.selectDriver("compute", "unregistered-compute");
  }, DriverSelectionError);

  assert.equal(controller.selectedDriver("iam"), iam);
  assert.equal(controller.selectedDriver("compute"), compute);

  const iamOnly = new OpenClawController(installation);
  iamOnly.registerDriver(iam);
  iamOnly.selectDriver("iam", iam.id);
  assert.throws(() => {
    iamOnly.selectedDriver("compute");
  }, DriverSelectionError);
});

test("the controller selects explicitly registered Sandbox Drivers with closed facet declarations", async () => {
  const { controller } = await createController();
  const sandbox = createSandboxDriver();
  controller.registerDriver(sandbox);
  controller.selectDriver("sandbox", sandbox.id);
  assert.equal(controller.selectedDriver("sandbox"), sandbox);

  // A containment-only provider needs neither namespace bootstrap nor workload provisioning.
  const containmentOnly = createSandboxDriver({ id: "containment-only" });
  Reflect.deleteProperty(containmentOnly, "provisionHarness");
  controller.registerDriver(containmentOnly);

  // A missing or malformed declaration cannot silently advertise support or fail on a read.
  for (const supportsHarnessExecutionMode of [
    undefined,
    { openclaw: { embedded: { supported: false }, dedicated: { supported: true } } },
    Object.freeze({ openclaw: Object.freeze({ embedded: Object.freeze({ supported: false }) }) }),
    Object.freeze({
      openclaw: Object.freeze({
        embedded: Object.freeze({ supported: false }),
        dedicated: Object.freeze({ supported: true, reason: "Contradictory refusal" }),
      }),
    }),
  ]) {
    assert.throws(
      () =>
        controller.registerDriver(
          Object.assign(createSandboxDriver({ id: "invalid-support" }), {
            supportsHarnessExecutionMode,
          }),
        ),
      DriverSelectionError,
    );
  }

  for (const facets of [
    [],
    ["networking", "networking"],
    ["networking", "exec"],
    ["networking", ""],
  ]) {
    assert.throws(
      () => controller.registerDriver(createSandboxDriver({ id: String(facets), facets })),
      DriverSelectionError,
    );
  }
  assert.throws(
    () => controller.selectDriver("sandbox", "unregistered-sandbox"),
    DriverSelectionError,
  );
  assert.throws(
    () =>
      controller.registerDriver(
        Object.assign(createSandboxDriver({ id: "invalid-configure-agent" }), {
          configureAgent: "invalid",
        }),
      ),
    DriverSelectionError,
  );
  // Compute renders Harness-local paths under a declared Harness HOME.
  controller.registerDriver(
    Object.assign(createSandboxDriver({ id: "declared-home" }), { harnessHome: "/sandbox/home" }),
  );
  for (const harnessHome of ["sandbox/home", "/sandbox//home", "/sandbox/../home", "/", 1]) {
    assert.throws(
      () =>
        controller.registerDriver(
          Object.assign(createSandboxDriver({ id: `invalid-home-${String(harnessHome)}` }), {
            harnessHome,
          }),
        ),
      DriverSelectionError,
    );
  }
  for (const hook of ["validateWorkspaceSetup", "ensureNamespace", "provisionHarness", "cleanup"]) {
    assert.throws(
      () =>
        controller.registerDriver({
          ...createSandboxDriver({ id: `invalid-${hook}` }),
          [hook]: "invalid",
        }),
      DriverSelectionError,
    );
  }
});

function registrationOnlyWorkspaceRestore() {
  const unexpected = () => assert.fail("Driver registration and selection must not run restore.");
  return {
    validate: unexpected,
    reserve: unexpected,
    stage: unexpected,
    recover: unexpected,
    enroll: unexpected,
    activate: unexpected,
    release: unexpected,
  };
}

test("Sandbox workspace restore registration accepts a complete Driver for selection", () => {
  const controller = new OpenClawController(installation);
  const candidate = {
    ...createSandboxDriver(),
    workspaceRestore: registrationOnlyWorkspaceRestore(),
  };
  controller.registerDriver(candidate);
  controller.selectDriver("sandbox", candidate.id);
  assert.equal(controller.selectedDriver("sandbox"), candidate);
});

test("Sandbox workspace restore registration rechecks a Driver before replacing the selection", () => {
  const controller = new OpenClawController(installation);
  const ordinary = createSandboxDriver();
  controller.registerDriver(ordinary);
  controller.selectDriver("sandbox", ordinary.id);
  const candidate = {
    ...createSandboxDriver({ id: "restore-candidate" }),
    workspaceRestore: registrationOnlyWorkspaceRestore(),
  };
  controller.registerDriver(candidate);
  Reflect.deleteProperty(candidate.workspaceRestore, "enroll");
  assert.throws(() => controller.selectDriver("sandbox", candidate.id), {
    name: DriverSelectionError.name,
    message: "Sandbox workspaceRestore.enroll must be a function.",
  });
  assert.equal(controller.selectedDriver("sandbox"), ordinary);
});

for (const method of Object.keys(registrationOnlyWorkspaceRestore())) {
  for (const defect of ["missing", "non-callable"]) {
    test(`Sandbox workspace restore registration rejects ${defect} ${method}`, () => {
      const controller = new OpenClawController(installation);
      const ordinary = createSandboxDriver();
      controller.registerDriver(ordinary);
      controller.selectDriver("sandbox", ordinary.id);

      const workspaceRestore: Record<string, unknown> = registrationOnlyWorkspaceRestore();
      if (defect === "missing") {
        delete workspaceRestore[method];
      } else {
        workspaceRestore[method] = true;
      }
      const candidate = { ...createSandboxDriver({ id: "restore-candidate" }), workspaceRestore };
      assert.throws(
        () => controller.registerDriver(candidate),
        {
          name: DriverSelectionError.name,
          message: `Sandbox workspaceRestore.${method} must be a function.`,
        },
        `workspaceRestore.${method} is ${defect}`,
      );
      assert.throws(() => controller.selectDriver("sandbox", candidate.id), DriverSelectionError);
      assert.equal(controller.selectedDriver("sandbox"), ordinary);
      const corrected = { ...candidate, workspaceRestore: registrationOnlyWorkspaceRestore() };
      controller.registerDriver(corrected);
      controller.selectDriver("sandbox", candidate.id);
      assert.equal(controller.selectedDriver("sandbox"), corrected);
    });
  }
}

test("controller validates selected lifecycle hooks and registered Driver ownership", () => {
  for (const hooks of [
    null,
    [],
    {},
    { beforeWorkloadStart: "invalid" },
    { unsupported: async () => {} },
  ]) {
    const controller = new OpenClawController(installation);
    const configuration = createTestConfigurationDriver({ id: "configuration-invalid-hooks" });
    Object.assign(configuration, { computeLifecycleHooks: hooks });

    assert.throws(() => controller.registerDriver(configuration), DriverSelectionError);
  }

  const controller = new OpenClawController(installation);
  const iam = createIAMDriver();
  const configuration = createTestConfigurationDriver({ id: "configuration-owned-hooks" });
  Object.assign(configuration, { computeLifecycleHooks: { beforeWorkloadStart: async () => {} } });
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);
  controller.registerDriver(configuration);
  controller.selectDriver("configuration", configuration.id);

  assert.throws(
    () =>
      controller.registerDriver({
        ...createTestConfigurationDriver({ id: configuration.id }),
        computeLifecycleHooks: { beforeWorkloadStart: async () => {} },
      }),
    DriverSelectionError,
  );
  assert.equal(controller.selectedDriver("configuration"), configuration);
});

test("selecting one plugin catalog replaces the mixed catalog's Compute lifecycle hooks", () => {
  const controller = new OpenClawController(installation);
  const { compute } = createDrivers(createIAMDriver());
  const codex = new CodexPluginDriver();
  const openclaw = new OCCPluginDriver();
  for (const driver of [codex, openclaw]) {
    Object.assign(driver, { computeLifecycleHooks: { beforeWorkloadStart: async () => {} } });
  }
  let hooks: readonly Driver[] | undefined;
  let refuseSingleton = true;
  compute.setLifecycleDrivers = (drivers) => {
    if (refuseSingleton && drivers.length === 1) {
      throw new Error("Cannot install the requested hooks.");
    }
    hooks = drivers;
  };
  controller.registerDriver(compute);
  controller.selectDriver("compute", compute.id);
  controller.installPluginDrivers([codex, openclaw]);
  assert.throws(() => controller.selectDriver("plugin", codex.id), /Cannot install/);
  assert.throws(() => controller.selectedDriver("plugin"), DriverSelectionError);
  assert.deepEqual(hooks, [codex, openclaw]);

  refuseSingleton = false;
  controller.selectDriver("plugin", codex.id);
  assert.equal(controller.selectedDriver("plugin"), codex);
  assert.deepEqual(hooks, [codex]);
});

test("lifecycle-owner selection fails atomically when compute cannot accept hooks", () => {
  const controller = new OpenClawController(installation);
  const iam = createIAMDriver();
  const { compute } = createDrivers(iam);
  const frozenCompute = Object.freeze(compute);
  const configuration = createTestConfigurationDriver({ id: "configuration-requires-hooks" });
  Object.assign(configuration, { computeLifecycleHooks: { beforeWorkloadStart: async () => {} } });

  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);
  controller.registerDriver(frozenCompute);
  controller.selectDriver("compute", frozenCompute.id);
  controller.registerDriver(configuration);

  // Existing frozen development drivers remain supported until an actual hook owner is selected.
  assert.throws(
    () => controller.selectDriver("configuration", configuration.id),
    DriverSelectionError,
  );
  assert.throws(() => controller.selectedDriver("configuration"), DriverSelectionError);
  assert.equal(controller.selectedDriver("compute"), frozenCompute);
  assert.equal(controller.selectedDriver("iam"), iam);
});

test("Installation ownership is server-selected, detached, and immutable", () => {
  const suppliedInstallation = { ...installation };
  const controller = new OpenClawController(suppliedInstallation);
  suppliedInstallation.id = "caller-selected-installation";

  assert.equal(controller.installation.id, installation.id);
  assert.equal(Object.isFrozen(controller.installation), true);
  assert.throws(() => {
    Object.assign(controller.installation, { id: "mutated-installation" });
  }, TypeError);
});

// Names the API's Name schema refuses. All but the last two pass a length-and-blankness check:
// a C1 control, line and paragraph separators, edge Unicode whitespace, a lone surrogate, and
// C0 and DEL controls. The empty string and 201 code points cover the length bounds.
const namesOutsideTheNameRule = [
  "name\u0085x",
  "name\u2028x",
  "name\u2029x",
  "name\u00a0",
  "\u3000name",
  "name\ud800x",
  "name\u0007x",
  "name\u007fx",
  "",
  "😀".repeat(201),
];

test("a stored Installation or configured default Preset name follows the API Name rule", () => {
  // 200 code points with an interior NBSP is a valid Name.
  const longest = `name\u00a0${"😀".repeat(195)}`;
  assert.equal(
    new OpenClawController({ ...installation, name: longest }).installation.name,
    longest,
  );
  // The refusal states the whole rule.
  assert.throws(() => new OpenClawController({ ...installation, name: "name\u0007x" }), {
    message:
      "The stored Installation name breaks the Name rule: 1 to 200 characters, with no leading" +
      " or trailing whitespace and no control characters or line or paragraph separators.",
  });
  for (const name of namesOutsideTheNameRule) {
    assert.throws(
      () => new OpenClawController({ ...installation, name }),
      (error) =>
        error instanceof ScopeViolationError &&
        /^The stored Installation name breaks the Name rule: 1 to 200 characters/.test(
          error.message,
        ),
      JSON.stringify(name),
    );
    assert.throws(
      () =>
        new OpenClawController(installation, {
          defaultPresets: [{ name, template: { agent: {} } }],
        }),
      /Default Presets require distinct names that follow the Name rule: 1 to 200 characters/,
      JSON.stringify(name),
    );
  }
});

test("direct controller creates and renames apply the API Name rule", async () => {
  const { controller } = await createController(createIAMDriver());
  const namespaceId = "ns_00000000-0000-4000-8000-000000000999";
  for (const name of namesOutsideTheNameRule) {
    const label = JSON.stringify(name);
    await assert.rejects(
      controller.createNamespace("principal-admin", { name }),
      {
        message: "The Namespace name is invalid.",
      },
      label,
    );
    await assert.rejects(
      controller.createAgent("principal-admin", { namespaceId, name, configurationId: "cfg_a" }),
      { message: "The Agent name is invalid." },
      label,
    );
    await assert.rejects(
      invokeMalformed(controller.provisionAgent, controller, [
        "principal-admin",
        { namespaceId, requestId: "request-a", name, configuration: {} },
      ]),
      { message: "The Agent name is invalid." },
      label,
    );
    await assert.rejects(
      controller.createPreset("principal-admin", { namespaceId, name, template: { agent: {} } }),
      { message: "The Preset name is invalid." },
      label,
    );
    await assert.rejects(
      controller.updatePreset("principal-admin", { namespaceId, presetId: "preset-a", name }),
      { message: "The Preset name is invalid." },
      label,
    );
    await assert.rejects(
      controller.createServiceAccount("principal-admin", { namespaceId, name }),
      { message: "The ServiceAccount name is invalid." },
      label,
    );
    await assert.rejects(
      controller.createIAMRole("principal-admin", {
        namespaceId,
        name,
        permissions: [{ action: "read", resourceKind: "agent" }],
      }),
      { message: "The IAM Role name is invalid." },
      label,
    );
  }
});

test("authorized resources retain exact Namespace ownership without metadata-only work", async () => {
  const { controller, calls } = await createController();
  const namespace = await controller.createNamespace("principal-admin", {
    name: "Support namespace",
  });
  assert.equal(Object.hasOwn(namespace, "installationId"), false);
  assert.equal(namespace.status, "provisioning");

  const mutableConfiguration = { model: "gpt-test", tool: "lookup" };
  const configuration = await createConfiguration(controller, namespace.id, mutableConfiguration);
  const agent = await controller.createAgent("principal-admin", {
    namespaceId: namespace.id,
    name: "Support agent",
    configurationId: configuration.id,
  });
  assert.equal(Object.hasOwn(agent, "installationId"), false);
  assert.equal(agent.namespaceId, namespace.id);
  assert.equal(agent.servicePrincipalId, `service-agent-${agent.id}`);
  assert.equal(Object.hasOwn(agent, "workloadIdentityId"), false);
  assert.deepEqual(
    controller.pendingOperations().map((operation) => operation.kind),
    ["namespace"],
    "Agent metadata creation does not require an infrastructure effect",
  );

  await controller.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  await bindHarnessAuth(controller, agent);
  const firstRevision = await controller.deployAgent(
    "principal-admin",
    { development: true, namespaceId: namespace.id, agentId: agent.id },
    resolveApprovedDevelopmentHarness,
  );
  assert.equal(Object.hasOwn(firstRevision, "installationId"), false);
  assert.equal(firstRevision.namespaceId, namespace.id);
  assert.equal(firstRevision.agentId, agent.id);
  assert.equal(firstRevision.revision, 1);
  assert.equal(firstRevision.configurationId, configuration.id);
  assert.equal(firstRevision.configurationKind, "agent");
  assert.equal(firstRevision.configurationGeneration, 1);
  assert.equal(firstRevision.servicePrincipalId, agent.servicePrincipalId);
  assert.equal(Object.hasOwn(firstRevision, "workloadIdentityId"), false);
  assert.equal(Object.isFrozen(firstRevision), true);
  assert.equal(Object.isFrozen(firstRevision.configuration), true);
  assert.deepEqual(
    firstRevision.configuration,
    admittedConfiguration(servedAs({ model: "gpt-test", tool: "lookup" }, agent.name)),
  );

  const nextConfiguration = await createConfiguration(controller, namespace.id, {
    model: "gpt-next",
  });
  await controller.updateAgent("principal-admin", {
    namespaceId: namespace.id,
    agentId: agent.id,
    configurationId: nextConfiguration.id,
  });
  const nextRevision = await controller.deployAgent(
    "principal-admin",
    { development: true, namespaceId: namespace.id, agentId: agent.id },
    resolveApprovedDevelopmentHarness,
  );
  assert.equal(nextRevision.revision, 2);
  assert.equal(nextRevision.configurationId, nextConfiguration.id);
  assert.equal(nextRevision.configurationKind, "agent");
  assert.equal(nextRevision.configurationGeneration, 1);
  assert.equal(nextRevision.servicePrincipalId, firstRevision.servicePrincipalId);
  assert.notEqual(nextRevision.id, firstRevision.id);

  const operations = controller.pendingOperations();
  assert.deepEqual(
    operations.map((operation) => operation.kind),
    ["namespace", "agent_revision", "agent_revision"],
  );
  for (const operation of operations) {
    assert.equal(operation.action, "reconcile");
    assert.equal(Object.hasOwn(operation, "installationId"), false);
    assert.equal(operation.actorId, "principal-admin");
    assert.equal(Object.isFrozen(operation), true);
  }

  assert.deepEqual(calls, {
    ensureNamespace: 0,
    deleteNamespace: 0,
    prepareRevision: 0,
    stop: 0,
    retire: 0,
  });
});

/**
 * In-memory state whose strict revision reads fail for chosen ids, the way PostgreSQL
 * reports a stored snapshot the current contract no longer decodes (a DependencyUnavailableError).
 * Metadata reads still list those revisions.
 */
class UnreadableRevisionState extends InMemoryPlatformState {
  unreadable = new Set<string>();

  wrap<T extends PlatformReadView>(unit: T): T {
    const revisions = unit.revisions;
    const refuse = () => {
      throw new DependencyUnavailableError("Persisted saved configuration is invalid.");
    };
    return {
      ...unit,
      revisions: {
        ...revisions,
        findRevision: async (namespaceId: string, agentId: string, revisionId: string) => {
          if (this.unreadable.has(revisionId)) {
            refuse();
          }
          return revisions.findRevision(namespaceId, agentId, revisionId);
        },
        listRevisions: async (namespaceId: string, agentId: string) => {
          const listed = await revisions.listRevisions(namespaceId, agentId);
          if (listed.some(({ id }) => this.unreadable.has(id))) {
            refuse();
          }
          return listed;
        },
      },
    };
  }

  override read<T>(work: (state: PlatformReadView) => Promise<T>): Promise<T> {
    return super.read((view) => work(this.wrap(view)));
  }

  override transact<T>(work: (state: PlatformUnitOfWork) => Promise<T>): Promise<T> {
    return super.transact((unit) => work(this.wrap(unit)));
  }
}

test("deployment refuses with 503 and creates nothing when an earlier revision is unreadable (finding 1338)", async () => {
  const state = new UnreadableRevisionState();
  const { controller } = await createController(createIAMDriver(), { state });
  const namespace = await controller.createNamespace("principal-admin", {
    name: "Unreadable history",
  });
  await controller.transact((unit) =>
    unit.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  const configuration = await createConfiguration(controller, namespace.id, { model: "gpt-test" });
  const agent = await controller.createAgent("principal-admin", {
    namespaceId: namespace.id,
    name: "Agent with unreadable history",
    configurationId: configuration.id,
  });
  await bindHarnessAuth(controller, agent);
  const deploy = () =>
    controller.deployAgent(
      "principal-admin",
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    );
  const first = await deploy();
  const second = await deploy();
  state.unreadable.add(first.id);
  const metadata = () =>
    controller.transact((unit) => unit.revisions.listRevisionMetadata(namespace.id, agent.id));
  const before = { revisions: await metadata(), work: controller.pendingOperations().length };
  assert.deepEqual(
    before.revisions.map(({ id }) => id),
    [first.id, second.id],
  );

  // The worker decodes every earlier revision to stop or retire it, so admission must too.
  const refusal = await deploy().then(
    () => assert.fail("deployment was admitted"),
    (error: unknown) => error,
  );
  assert.ok(refusal instanceof DependencyUnavailableError);
  assert.equal(refusal.message, "Persisted saved configuration is invalid.");
  assert.equal(requestFailure(refusal).status, 503);
  assert.deepEqual(
    { revisions: await metadata(), work: controller.pendingOperations().length },
    before,
  );

  // Once the revision reads again, the next deployment is numbered after it.
  state.unreadable.clear();
  assert.equal((await deploy()).revision, 3);
});

test("deployment fails closed when no Compute Driver is selected", async () => {
  const iam = createIAMDriver();
  const controller = new OpenClawController(installation);
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);
  const configurationDriver = createTestConfigurationDriver();
  controller.registerDriver(configurationDriver);
  controller.selectDriver("configuration", configurationDriver.id);

  const namespace = await controller.createNamespace("principal-admin", {
    name: "Namespace without Compute",
  });
  const configuration = await createConfiguration(controller, namespace.id, {
    model: "local-codex",
  });
  const agent = await controller.createAgent("principal-admin", {
    namespaceId: namespace.id,
    name: "Agent without Compute",
    configurationId: configuration.id,
  });
  await controller.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );

  await assert.rejects(
    controller.deployAgent(
      "principal-admin",
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    ),
    DependencyUnavailableError,
  );
  assert.equal(controller.pendingOperations().length, 1);
  assert.deepEqual(
    await controller.transact((state) => state.revisions.listRevisions(namespace.id, agent.id)),
    [],
  );
});

test("Agent configuration references stay mutable while deployment admits deeply immutable OpenClaw documents", async () => {
  const { controller, calls } = await createController();
  const harness = { id: "openclaw", version: "1.0.0" };
  const namespace = await controller.createNamespace("principal-admin", {
    name: "Draft isolation namespace",
  });
  const initialValues = {
    models: {
      providers: {
        openai: {
          baseUrl: "https://initial.example/v1",
          apiKey: { source: "store", provider: "teamstore", id: "INITIAL_API_KEY" },
        },
      },
    },
  };
  const initialConfiguration = await createConfiguration(controller, namespace.id, initialValues);
  const agent = await controller.createAgent("principal-admin", {
    namespaceId: namespace.id,
    name: "Editable agent",
    configurationId: initialConfiguration.id,
  });
  assert.equal(agent.configurationId, initialConfiguration.id);
  assert.equal(controller.pendingOperations().length, 1);

  await assert.rejects(
    controller.deployAgent(
      "principal-admin",
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    ),
    NamespaceNotReadyError,
  );
  assert.equal(controller.pendingOperations().length, 1);

  const savedValues = {
    models: {
      providers: {
        openai: {
          baseUrl: "https://saved.example/v1",
          apiKey: { source: "store", provider: "teamstore", id: "SAVED_API_KEY" },
        },
      },
    },
    plugins: {
      entries: { knowledge: { enabled: true, config: { labels: ["lookup", "search"] } } },
    },
  };
  const savedConfiguration = await createConfiguration(controller, namespace.id, savedValues);
  const updated = await controller.updateAgent("principal-admin", {
    namespaceId: namespace.id,
    agentId: agent.id,
    configurationId: savedConfiguration.id,
  });
  assert.equal(updated.configurationId, savedConfiguration.id);
  assert.equal(
    controller.pendingOperations().length,
    1,
    "configuration reference changes never enqueue Compute work",
  );

  await controller.handleNamespaceLifecycle("principal-admin", namespace.id, "ready");
  await bindHarnessAuth(controller, updated);
  await assert.rejects(
    controller.deployAgent(
      "principal-admin",
      { namespaceId: namespace.id, agentId: agent.id },
      () => undefined,
    ),
    DependencyUnavailableError,
  );
  assert.equal(controller.pendingOperations().length, 1);
  const first = await controller.deployAgent(
    "principal-admin",
    { development: true, namespaceId: namespace.id, agentId: agent.id },
    resolveApprovedDevelopmentHarness,
  );
  assert.equal(first.revision, 1);
  assert.equal(first.configurationId, savedConfiguration.id);
  assert.equal(first.configurationKind, "agent");
  assert.equal(first.configurationGeneration, 1);
  assert.equal(first.servicePrincipalId, agent.servicePrincipalId);
  assert.deepEqual(first.configuration, admittedConfiguration(servedAs(savedValues, agent.name)));
  assert.deepEqual(first.harness, {
    ...harness,
    mode: "embedded",
    overrides: {},
    configuration: {},
  });
  assert.deepEqual(first.compute, {
    id: "compute-driver-a",
    implementation: "test-only-compute",
  });
  assert.equal(Object.isFrozen(first.configuration.models), true);
  assert.equal(
    Object.isFrozen(nested(first.configuration, "models", "providers", "openai").apiKey),
    true,
  );
  assert.equal(
    Object.isFrozen(
      nested(first.configuration, "plugins", "entries", "knowledge", "config").labels,
    ),
    true,
  );

  // Mutating caller-owned nested objects and arrays cannot rewrite the admitted workload identity.
  savedValues.models.providers.openai.apiKey.id = "MUTATED_AFTER_ADMISSION";
  savedValues.plugins.entries.knowledge.config.labels.push("unexpected");
  const expectedFirstConfiguration = {
    models: {
      providers: {
        openai: {
          baseUrl: "https://saved.example/v1",
          apiKey: { source: "store", provider: "teamstore", id: "SAVED_API_KEY" },
        },
      },
    },
    plugins: {
      entries: { knowledge: { enabled: true, config: { labels: ["lookup", "search"] } } },
    },
  };
  assert.deepEqual(
    first.configuration,
    admittedConfiguration(servedAs(expectedFirstConfiguration, agent.name)),
  );

  const replacementValues = {
    models: {
      providers: {
        openai: {
          baseUrl: "https://replacement.example/v1",
          apiKey: { source: "file", provider: "teamfile", id: "/backends/openai/apiKey" },
        },
      },
    },
    agents: { defaults: { sandbox: { mode: "off" } } },
  };
  const replacementConfiguration = await createConfiguration(
    controller,
    namespace.id,
    replacementValues,
  );
  await controller.updateAgent("principal-admin", {
    namespaceId: namespace.id,
    agentId: agent.id,
    configurationId: replacementConfiguration.id,
  });
  const second = await controller.deployAgent(
    "principal-admin",
    { development: true, namespaceId: namespace.id, agentId: agent.id },
    resolveApprovedDevelopmentHarness,
  );
  assert.equal(second.revision, 2);
  assert.equal(second.configurationId, replacementConfiguration.id);
  assert.equal(second.configurationKind, "agent");
  assert.equal(second.configurationGeneration, 1);
  assert.notEqual(second.id, first.id);
  assert.equal(second.servicePrincipalId, first.servicePrincipalId);
  assert.deepEqual(
    second.configuration,
    admittedConfiguration(servedAs(replacementValues, agent.name)),
  );
  assert.deepEqual(
    first.configuration,
    admittedConfiguration(servedAs(expectedFirstConfiguration, agent.name)),
  );
  assert.deepEqual(
    controller.pendingOperations().map(({ kind }) => kind),
    ["namespace", "agent_revision", "agent_revision"],
  );
  assert.deepEqual(calls, {
    ensureNamespace: 1,
    deleteNamespace: 0,
    prepareRevision: 0,
    stop: 0,
    retire: 0,
  });
});

function codexSandboxConfiguration() {
  return {
    agents: {
      defaults: {
        model: "codex/gpt-5.6-sol",
        models: { "codex/gpt-5.6-sol": { agentRuntime: { id: "codex" } } },
      },
    },
  };
}

async function createDedicatedAgentForSandboxAdmission(
  controller: OpenClawController,
  namespaceName: string,
  name: string,
  values: OpenClawConfigurationDocument,
) {
  const { id: namespaceId } = await controller.createNamespace("principal-admin", {
    name: namespaceName,
  });
  await controller.handleNamespaceLifecycle("principal-admin", namespaceId, "ready");
  const configuration = await createConfiguration(controller, namespaceId, values);
  const agent = await controller.createAgent("principal-admin", {
    namespaceId,
    name,
    configurationId: configuration.id,
    executionMode: "dedicated",
  });
  await bindHarnessAuth(controller, agent);
  return { namespaceId, agentId: agent.id };
}

test("Strands admission binds Dedicated Codex to the revision listener", async () => {
  const sandbox = new StrandsBoxSandboxDriver(
    {
      kubernetes: {
        seccompProfile: "strands.json",
        nodeSelector: { "kubernetes.io/arch": "arm64" },
        controlPlanePeer: { namespace: "controller", podLabels: { app: "controller" } },
      },
      policy: { networkPolicies: [] },
    },
    {
      id: "strands",
      excludedCidrs: ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"],
      authentication: { mode: "inCluster" },
      dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
      routing: gatewayRouting,
    },
  );
  const { controller } = await createController(undefined, {
    driverConfigurations: [
      {
        capability: sandbox.capability,
        driverId: sandbox.id,
        implementation: sandbox.implementation,
        definition: StrandsBoxSandboxDriver,
      },
    ],
  });
  controller.registerDriver(sandbox);
  controller.selectDriver("sandbox", sandbox.id);

  // Test a missing preset, a custom app server, an openai/<model> configuration,
  // and a disabled codex entry. The saved Configuration belongs to the caller.
  // Only the revision gets the listener credentials by reference.
  const custom = {
    transport: "stdio",
    url: "wss://other.example.test",
    authToken: "${APP_SERVER_URL}",
    headers: { Host: "other.example.test" },
    networkProxy: { enabled: true },
    sandbox: "workspace-write",
    approvalsReviewer: "auto_review",
    mode: "yolo",
    approvalPolicy: "on-request",
  };
  const implicitMode = {
    transport: "websocket",
    url: "${APP_SERVER_URL}",
    authToken: "${APP_SERVER_TOKEN}",
  };
  const openaiModelValues: OpenClawConfigurationDocument = {
    agents: {
      defaults: {
        model: "openai/gpt-5.1",
        models: { "openai/gpt-5.1": { agentRuntime: { id: "codex" } } },
      },
    },
    plugins: {
      entries: {
        codex: {
          enabled: true,
          config: {
            appServer: {
              transport: "websocket",
              url: "wss://other.example.test",
              headers: { Host: "other.example.test" },
              sandbox: "workspace-write",
              approvalsReviewer: "auto_review",
            },
          },
        },
      },
    },
  };
  const disabledPluginValues: OpenClawConfigurationDocument = {
    ...codexSandboxConfiguration(),
    plugins: {
      entries: {
        codex: {
          enabled: false,
          config: {
            appServer: {
              sandbox: "workspace-write",
              approvalPolicy: "on-request",
            },
          },
        },
      },
    },
  };
  for (const [name, values, expectedMode, expectedApprovalPolicy] of [
    ["No preset", codexSandboxConfiguration(), "guardian", undefined],
    [
      "Custom transport",
      {
        ...codexSandboxConfiguration(),
        plugins: { entries: { codex: { config: { appServer: custom } } } },
      },
      custom.mode,
      custom.approvalPolicy,
    ],
    [
      "Implicit mode",
      {
        ...codexSandboxConfiguration(),
        plugins: { entries: { codex: { config: { appServer: implicitMode } } } },
      },
      "guardian",
      undefined,
    ],
    ["OpenAI model", openaiModelValues, "guardian", undefined],
    ["Disabled plugin", disabledPluginValues, "guardian", "on-request"],
    // The runtime reads this variable only when appServer.mode is unset, so the
    // generated mode takes precedence over it on the next deployment.
    [
      "Environment mode",
      { ...codexSandboxConfiguration(), env: { vars: { OPENCLAW_CODEX_APP_SERVER_MODE: "yolo" } } },
      "guardian",
      undefined,
    ],
  ] as const) {
    const target = await createDedicatedAgentForSandboxAdmission(
      controller,
      name,
      "Dedicated Codex",
      values,
    );
    const revision = await controller.deployAgent(
      "principal-admin",
      { ...target, development: true },
      resolveApprovedDevelopmentHarness,
    );
    const codexEntry = nested(revision.configuration, "plugins", "entries", "codex");
    assert.equal(codexEntry.enabled, true);
    const config = nested(codexEntry, "config");
    const server = nested(config, "appServer");
    assert.equal(server.transport, "websocket");
    assert.equal(server.url, "${APP_SERVER_URL}");
    assert.equal(server.authToken, "${APP_SERVER_TOKEN}");
    assert.equal(server.tlsPeerCertificate, "${OPENCLAW_HARNESS_TLS_PEER_CERTIFICATE}");
    assert.equal(server.sandbox, "danger-full-access");
    assert.equal(server.approvalsReviewer, "user");
    assert.equal(Object.hasOwn(server, "headers"), false);
    assert.equal(Object.hasOwn(server, "networkProxy"), false);
    assert.equal(server.mode, expectedMode);
    assert.equal(server.approvalPolicy, expectedApprovalPolicy);
    assert.deepEqual(revision.configuration.env, "env" in values ? values.env : undefined);
    const saved = await controller.getConfiguration(
      "principal-admin",
      target.namespaceId,
      revision.configurationId,
    );
    assert.deepEqual(saved.values, values);
  }

  const dedicatedCodex = {
    id: "codex",
    version: "1.0.0",
    mode: "dedicated" as const,
  };
  const explicitUndefinedMode = sandbox.configureAgent(
    {
      ...codexSandboxConfiguration(),
      plugins: {
        entries: {
          codex: {
            config: {
              appServer: { mode: undefined },
            },
          },
        },
      },
    } as unknown as OpenClawConfigurationDocument,
    dedicatedCodex,
  );
  assert.equal(
    nested(explicitUndefinedMode, "plugins", "entries", "codex", "config", "appServer").mode,
    "guardian",
  );
  for (const appServer of [null, "websocket", []]) {
    assert.throws(
      () =>
        sandbox.configureAgent(
          {
            ...codexSandboxConfiguration(),
            plugins: { entries: { codex: { config: { appServer } } } },
          } as unknown as OpenClawConfigurationDocument,
          dedicatedCodex,
        ),
      { code: "SANDBOX_HARNESS_UNSUPPORTED" },
    );
  }
});

test("Sandbox admission applies provider-owned Agent configuration before freezing its revision", async () => {
  const iam = createIAMDriver({
    roles: [
      {
        id: "installation-reader",
        permissions: [{ action: "read", resourceKind: "installation" }],
      },
    ],
    bindings: [
      {
        id: "installation-reader-binding",
        subjectKind: "identity",
        subjectId: "principal-admin",
        roleId: "installation-reader",
      },
    ],
  });
  const { controller } = await createController(iam);
  let transformations = 0;
  const sandbox = createSandboxDriver({
    implementation: "custom-containment",
    configureAgent(configuration, harness) {
      transformations += 1;
      assert.equal(Object.isFrozen(configuration), true);
      assert.equal(
        Object.isFrozen(nested(configuration, "plugins", "entries", "codex", "config").appServer),
        true,
      );
      assert.deepEqual(harness, {
        ...PRODUCTION_HARNESS_DESCRIPTOR,
        mode: "dedicated",
        overrides: {},
        configuration: {},
      });
      assert.equal(Object.isFrozen(harness), true);
      const configured = structuredClone(configuration);
      nested(configured, "plugins", "entries", "codex").enabled = true;
      nested(configured, "plugins", "entries", "codex", "config", "appServer").sandbox =
        "danger-full-access";
      return configured;
    },
  });
  controller.registerDriver(sandbox);
  controller.selectDriver("sandbox", sandbox.id);

  // This transform requires real Codex Configuration content. Installation discovery must
  // still succeed and use the Driver's OpenClaw support declaration without invoking it.
  assert.deepEqual((await controller.getInstallation("principal-admin")).capabilities?.openclaw, {
    executionModes: ["dedicated"],
  });
  assert.equal(transformations, 0);

  const values = {
    ...codexSandboxConfiguration(),
    plugins: {
      entries: {
        codex: {
          enabled: false,
          config: {
            appServer: { bind: "0.0.0.0", sandbox: "read-only" },
            preserved: true,
          },
        },
        search: { enabled: true, config: { regions: ["west"] } },
      },
    },
  };
  const target = await createDedicatedAgentForSandboxAdmission(
    controller,
    "OpenShell sandbox namespace",
    "Dedicated OpenShell agent",
    values,
  );

  const revision = await controller.deployAgent(
    "principal-admin",
    { ...target, development: true },
    resolveApprovedDevelopmentHarness,
  );

  assert.equal(revision.sandboxDriverId, sandbox.id);
  assert.deepEqual(
    nested(revision.configuration, "plugins", "entries").search,
    values.plugins.entries.search,
  );
  assert.deepEqual(nested(revision.configuration, "plugins", "entries").codex, {
    enabled: true,
    config: {
      appServer: { bind: "0.0.0.0", sandbox: "danger-full-access" },
      preserved: true,
    },
  });
  assert.equal(Object.isFrozen(revision), true);
  assert.equal(
    Object.isFrozen(
      nested(revision.configuration, "plugins", "entries", "codex", "config").appServer,
    ),
    true,
  );
  assert.ok(transformations > 0);
  const saved = await controller.getConfiguration(
    "principal-admin",
    target.namespaceId,
    revision.configurationId,
  );
  assert.deepEqual(saved.values, values);
  assert.equal(values.plugins.entries.codex.enabled, false);
  assert.equal(values.plugins.entries.codex.config.appServer.sandbox, "read-only");
});

test("deployment refuses stored OpenClaw after the Installation selects unsupported Sandbox settings", async () => {
  const { controller } = await createController();
  const supported = createSandboxDriver();
  controller.registerDriver(supported);
  controller.selectDriver("sandbox", supported.id);
  const target = await createDedicatedAgentForSandboxAdmission(
    controller,
    "OpenClaw support change",
    "Stored OpenClaw Agent",
    {
      agents: {
        defaults: {
          model: "openai/gpt-5",
          models: { "openai/gpt-5": { agentRuntime: { id: "openclaw" } } },
        },
      },
    },
  );
  const reason = "Ask an operator to enable OpenClaw in the Sandbox settings.";
  const refused = {
    ...createSandboxDriver({ id: "unsupported-openclaw" }),
    supportsHarnessExecutionMode: Object.freeze({
      openclaw: Object.freeze({
        embedded: Object.freeze({ supported: false }),
        dedicated: Object.freeze({ supported: false, reason }),
      }),
    }),
    configureAgent() {
      assert.fail("an unsupported mode must not reach real Configuration transformation");
    },
  };
  // A newly constructed selected Driver replaces the Installation's former support decision.
  controller.registerDriver(refused);
  controller.selectDriver("sandbox", refused.id);
  await assert.rejects(
    controller.deployAgent(
      "principal-admin",
      { ...target, development: true },
      resolveApprovedDevelopmentHarness,
    ),
    { name: "ConfigurationHarnessError", message: reason },
  );
  assert.deepEqual(
    await controller.transact((state) =>
      state.revisions.listRevisions(target.namespaceId, target.agentId),
    ),
    [],
  );
});

test("Sandbox Drivers without an Agent configuration hook preserve the admitted configuration", async () => {
  const { controller } = await createController();
  const sandbox = createSandboxDriver();
  controller.registerDriver(sandbox);
  controller.selectDriver("sandbox", sandbox.id);

  const values = {
    ...codexSandboxConfiguration(),
    plugins: {
      entries: {
        codex: { enabled: true, config: { appServer: { sandbox: "read-only" } } },
      },
    },
  };
  const target = await createDedicatedAgentForSandboxAdmission(
    controller,
    "Sandbox without configuration overrides",
    "Unmodified dedicated Agent",
    values,
  );

  const revision = await controller.deployAgent(
    "principal-admin",
    { ...target, development: true },
    resolveApprovedDevelopmentHarness,
  );

  assert.deepEqual(
    revision.configuration,
    admittedConfiguration(servedAs(values, "Unmodified dedicated Agent")),
  );
  assert.equal(
    nested(revision.configuration, "plugins", "entries", "codex", "config", "appServer").sandbox,
    "read-only",
  );
});

for (const { title, implementation, namespaceName, agentName, configureAgent, message } of [
  {
    title: "malformed provider configuration",
    implementation: "malformed-containment",
    namespaceName: "Malformed Sandbox configuration",
    agentName: "Rejected dedicated Agent",
    configureAgent: () => null,
    message: "Configuration values must be a JSON object.",
  },
  {
    // Deployment admits the Harness the stored Configuration selects; a Driver view that
    // moves the model to another Harness runtime is refused.
    title: "a provider configuration that changes the Harness runtime",
    implementation: "runtime-changing-containment",
    namespaceName: "Runtime-changing Sandbox configuration",
    agentName: "Dedicated Agent on a moved runtime",
    configureAgent: (configuration: Readonly<OpenClawConfigurationDocument>) => ({
      ...configuration,
      agents: {
        ...nested(configuration, "agents"),
        defaults: {
          ...nested(configuration, "agents", "defaults"),
          model: "openai/gpt-5",
          models: { "openai/gpt-5": { agentRuntime: { id: "openclaw" } } },
        },
      },
    }),
    message: "A Sandbox Driver cannot change the selected Harness runtime.",
  },
]) {
  test(`Sandbox admission rejects ${title} before creating a revision`, async () => {
    const { controller } = await createController();
    const sandbox = createSandboxDriver({ implementation, configureAgent });
    controller.registerDriver(sandbox);
    controller.selectDriver("sandbox", sandbox.id);

    const target = await createDedicatedAgentForSandboxAdmission(
      controller,
      namespaceName,
      agentName,
      codexSandboxConfiguration(),
    );

    await assert.rejects(
      controller.deployAgent(
        "principal-admin",
        { ...target, development: true },
        resolveApprovedDevelopmentHarness,
      ),
      { name: "ScopeViolationError", message },
    );
    assert.deepEqual(
      await controller.transact((state) =>
        state.revisions.listRevisions(target.namespaceId, target.agentId),
      ),
      [],
    );
  });
}

for (const facets of [["networking"], ["filesystem"], ["process"], ["networking", "filesystem"]]) {
  test(`Sandbox admission accepts a dedicated Agent with facets ${facets.join(", ")}`, async () => {
    const { controller } = await createController();
    const sandbox = createSandboxDriver({ facets });
    controller.registerDriver(sandbox);
    controller.selectDriver("sandbox", sandbox.id);
    const target = await createDedicatedAgentForSandboxAdmission(
      controller,
      `Sandbox facets ${facets.join(", ")}`,
      "Dedicated Agent with optional containment facets",
      codexSandboxConfiguration(),
    );

    // A provider's declared subset is sufficient to admit and persist a revision.
    const revision = await controller.deployAgent(
      "principal-admin",
      { ...target, development: true },
      resolveApprovedDevelopmentHarness,
    );
    assert.equal(revision.sandboxDriverId, sandbox.id);
    assert.deepEqual(
      await controller.transact((state) =>
        state.revisions.listRevisions(target.namespaceId, target.agentId),
      ),
      [revision],
    );
  });
}

test("dedicated native OpenClaw with the pinned runtime requires a full-facet provisioning Sandbox", async () => {
  for (const [name, sandbox, refusal] of [
    ["complete", createSandboxDriver(), undefined],
    ["missing", undefined, DedicatedOpenClawSandboxError],
    [
      "partial",
      createSandboxDriver({ facets: ["networking", "filesystem"] }),
      DedicatedOpenClawSandboxError,
    ],
  ] as const) {
    const { controller } = await createController();
    if (sandbox !== undefined) {
      controller.registerDriver(sandbox);
      controller.selectDriver("sandbox", sandbox.id);
    }
    const values = {
      agents: {
        defaults: {
          model: "openai/gpt-5",
          models: { "openai/gpt-5": { agentRuntime: { id: "openclaw" } } },
        },
      },
    };
    const target = await createDedicatedAgentForSandboxAdmission(
      controller,
      `Native sandbox ${name}`,
      `Dedicated native ${name}`,
      values,
    );

    const deployment = controller.deployAgent(
      "principal-admin",
      { ...target, development: true },
      resolveApprovedDevelopmentHarness,
    );
    if (refusal === undefined) {
      const revision = await deployment;
      assert.equal(revision.harness.id, "openclaw");
      assert.equal(revision.sandboxDriverId, sandbox.id);
    } else {
      await assert.rejects(deployment, refusal, name);
      assert.deepEqual(
        await controller.transact((state) =>
          state.revisions.listRevisions(target.namespaceId, target.agentId),
        ),
        [],
      );
    }
  }
});

test("deploy refuses for the Agent service principal's missing grant without naming the principal", async () => {
  const state = new InMemoryPlatformState();
  const { controller } = await createController(undefined, {
    state,
    gatewayStartupSourceDelivery: () => true,
  });
  const admin = "principal-admin";
  await ensureStaticTokenService(controller, state);
  const namespace = await controller.createNamespace(admin, { name: "Ungranted Agent principal" });
  await controller.handleNamespaceLifecycle(admin, namespace.id, "ready");
  const audit = new AuditEventFactory();
  const source = await controller.createManagedCredentialSource(
    admin,
    namespace.id,
    {
      name: "Key",
      type: "static",
      lifecycleConfig: { settings: {} },
      secret: "synthetic-lifecycle-key",
    },
    (resource, phase) =>
      audit.create({
        installationId: installation.id,
        namespaceId: namespace.id,
        actorId: admin,
        action: "openclaw.credential_sources.create",
        resource,
        ...(phase === undefined ? {} : { details: { phase } }),
      }),
  );
  const configuration = await controller.createConfiguration(admin, {
    namespaceId: namespace.id,
    kind: "agent",
    values: { hooks: { token: "${GW_HOOK_TOKEN}" } },
    secretBindings: { GW_HOOK_TOKEN: { source: source.ref } },
  });
  const agent = await controller.createAgent(admin, {
    namespaceId: namespace.id,
    name: "Ungranted",
    configurationId: configuration.id,
    harnessAuth: { method: "runtime" },
  });

  let refusal: unknown;
  await assert.rejects(
    controller.deployAgent(
      "principal-admin",
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    ),
    (error) => {
      refusal = error;
      return error instanceof AgentPrincipalAuthorizationError;
    },
  );
  assert.ok(refusal instanceof AuthorizationDeniedError);
  assert.ok(refusal instanceof AgentPrincipalAuthorizationError);
  assert.equal(refusal.principalId, agent.servicePrincipalId);
  assert.deepEqual(refusal.authorization, {
    action: "operate",
    resource: source.ref,
  });
  // This caller holds Source operate but lacks read, so the answer omits the Source ID; without
  // the request's Agent ID it names no Agent, and it never names the principal (finding 2592).
  assert.equal(refusal.agentId, agent.id);
  assert.equal(refusal.callerMayReadResource, false);
  const failure = requestFailure(refusal);
  assert.equal(failure.status, 403);
  assert.equal(failure.code, "FORBIDDEN");
  assert.equal(
    failure.message,
    agentPrincipalDenied(
      "This Agent",
      "one of its bound CredentialSources",
      "CredentialSource operate",
    ),
  );
  // The refused deploy records no revision.
  assert.deepEqual(
    await controller.transact((state) => state.revisions.listRevisions(namespace.id, agent.id)),
    [],
  );
});

test("selected Sandbox Drivers fail closed for embedded Agents regardless of declared facets", async () => {
  // Agent save refuses the pair every deployment refuses (finding 1117), with deployment's
  // message; an Agent stored before the Sandbox Driver was selected still reads and deployment
  // still refuses it.
  const message =
    "The selected Sandbox Driver supports only dedicated Harness execution; this Agent uses embedded execution. Set executionMode to dedicated.";
  for (const sandbox of [
    createSandboxDriver(),
    createSandboxDriver({ id: "partial-sandbox", facets: ["networking"] }),
  ]) {
    const { controller } = await createController();
    const namespace = await controller.createNamespace("principal-admin", {
      name: `Sandbox rejection ${sandbox.id}`,
    });
    await controller.handleNamespaceLifecycle("principal-admin", namespace.id, "ready");
    const configuration = await createConfiguration(controller, namespace.id, {
      agents: { defaults: { model: "openclaw/local" } },
    });
    const agent = await controller.createAgent("principal-admin", {
      namespaceId: namespace.id,
      name: `Rejected ${sandbox.id}`,
      configurationId: configuration.id,
      executionMode: "embedded",
    });
    controller.registerDriver(sandbox);
    controller.selectDriver("sandbox", sandbox.id);

    // An omitted executionMode is embedded.
    for (const mode of [{ executionMode: "embedded" }, {}] as const) {
      await assert.rejects(
        controller.createAgent("principal-admin", {
          namespaceId: namespace.id,
          name: `Refused ${sandbox.id}`,
          configurationId: configuration.id,
          ...mode,
        }),
        { name: "ConfigurationHarnessError", message },
      );
    }
    await assert.rejects(
      controller.updateAgent("principal-admin", {
        namespaceId: namespace.id,
        agentId: agent.id,
        configurationId: configuration.id,
      }),
      { name: "ConfigurationHarnessError", message },
    );
    const stored = await controller.getAgent("principal-admin", namespace.id, agent.id);
    assert.equal(stored.executionMode, "embedded");
    await assert.rejects(
      controller.deployAgent(
        "principal-admin",
        { development: true, namespaceId: namespace.id, agentId: agent.id },
        resolveApprovedDevelopmentHarness,
      ),
      { name: "ConfigurationHarnessError", message },
    );
    assert.deepEqual(
      await controller.transact((state) => state.revisions.listRevisions(namespace.id, agent.id)),
      [],
    );
    // The update that fixes the pair saves.
    const fixed = await controller.updateAgent("principal-admin", {
      namespaceId: namespace.id,
      agentId: agent.id,
      configurationId: configuration.id,
      executionMode: "dedicated",
    });
    assert.equal(fixed.executionMode, "dedicated");
  }
});

test("configuration updates and admission reject unauthorized or foreign exact Agents without side effects", async () => {
  const { controller } = await createController();
  const namespace = await controller.createNamespace("principal-admin", {
    name: "Protected configurations",
  });
  const configuration = await createConfiguration(controller, namespace.id, { model: "original" });
  const agent = await controller.createAgent("principal-admin", {
    namespaceId: namespace.id,
    name: "Protected agent",
    configurationId: configuration.id,
  });
  const operationCount = controller.pendingOperations().length;

  await assert.rejects(
    controller.updateAgent("principal-unbound", {
      namespaceId: namespace.id,
      agentId: agent.id,
      configurationId: configuration.id,
    }),
    AuthorizationDeniedError,
  );
  await assert.rejects(
    controller.updateAgent("principal-admin", {
      namespaceId: "namespace-foreign",
      agentId: agent.id,
      configurationId: configuration.id,
    }),
    ScopeViolationError,
  );
  await assert.rejects(
    controller.deployAgent(
      "principal-unbound",
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    ),
    AuthorizationDeniedError,
  );

  const persisted = await controller.transact((state) =>
    state.agents.findAgent(namespace.id, agent.id),
  );
  assert.ok(persisted);
  assert.equal(persisted.configurationId, configuration.id);
  assert.equal(controller.pendingOperations().length, operationCount);
});

test("the one-shot lifecycle harness gates deployment and tombstones an empty Namespace", async () => {
  const { controller, calls } = await createController();
  const namespace = await controller.createNamespace("principal-admin", { name: "Tenant A" });
  const configuration = await createConfiguration(controller, namespace.id);
  const agent = await controller.createAgent("principal-admin", {
    namespaceId: namespace.id,
    name: "Tenant A agent",
    configurationId: configuration.id,
  });

  await assert.rejects(
    controller.deployAgent(
      "principal-admin",
      { development: true, namespaceId: namespace.id, agentId: agent.id },
      resolveApprovedDevelopmentHarness,
    ),
    NamespaceNotReadyError,
  );
  const ready = await controller.handleNamespaceLifecycle("principal-admin", namespace.id, "ready");
  assert.equal(ready?.status, "ready");
  await bindHarnessAuth(controller, agent);
  assert.equal(
    (
      await controller.deployAgent(
        "principal-admin",
        { development: true, namespaceId: namespace.id, agentId: agent.id },
        resolveApprovedDevelopmentHarness,
      )
    ).agentId,
    agent.id,
  );
  assert.equal(calls.ensureNamespace, 1);

  const alreadyReady = await controller.handleNamespaceLifecycle(
    "principal-admin",
    namespace.id,
    "ready",
  );
  assert.equal(alreadyReady?.status, "ready");
  assert.equal(calls.ensureNamespace, 1, "a terminal target must not invoke Compute twice");

  await assert.rejects(
    controller.deleteNamespace("principal-admin", namespace.id),
    NamespaceNotEmptyError,
  );

  const empty = await controller.createNamespace("principal-admin", { name: "Empty tenant" });
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", empty.id, "ready"))?.status,
    "ready",
  );
  const deleting = await controller.deleteNamespace("principal-admin", empty.id);
  assert.equal(deleting.status, "deleting");
  assert.equal((await controller.getNamespace("principal-admin", empty.id)).status, "deleting");
  assert.equal(
    controller
      .pendingOperations()
      .find((operation) => operation.resourceId === empty.id && operation.target === "deleted")
      ?.target,
    "deleted",
  );

  const staleEnsure = await controller.handleNamespaceLifecycle(
    "principal-admin",
    empty.id,
    "ready",
  );
  assert.equal(staleEnsure?.status, "deleting");
  assert.equal(calls.deleteNamespace, 0, "stale ensure work must never become teardown work");

  const deleted = await controller.handleNamespaceLifecycle("principal-admin", empty.id, "deleted");
  assert.equal(deleted?.status, "deleting");
  assert.equal(calls.deleteNamespace, 1);
  await assert.rejects(controller.getNamespace("principal-admin", empty.id), ScopeViolationError);
  assert.deepEqual(
    (await controller.listNamespaces("principal-admin")).map(({ id }) => id),
    [namespace.id],
  );

  const lifecycleAudits = await controller.transact((state) => state.audit.list());
  assert.ok(
    lifecycleAudits.some(
      (event) =>
        event.action === "openclaw.namespaces.lifecycle.ensure" &&
        event.actorId === "principal-admin" &&
        event.iamDriverId === "iam-native-a" &&
        event.details?.computeDriverId === "compute-driver-a",
    ),
  );
});

test("Namespace cleanup waits for the original store and Compute claim after partial setup", async () => {
  const { controller, compute, calls } = await createController();
  let store = "original";
  let claimed = true;
  const removed: string[] = [];
  compute.checkNamespaceDeletion = async (target) => ({
    namespaceId: target.id,
    deletionAllowed: true,
    ...(!claimed && { skipParticipantCleanup: true as const }),
  });
  const hooks: NamespaceLifecycleHooks = {
    async cleanupIdentity() {
      return store;
    },
    async ensureNamespace({ namespace }) {
      // A write may have landed before the participant reported success.
      return { namespaceId: namespace.id, namespaceReady: false };
    },
    async deleteNamespace({ namespace }) {
      assert.equal(Object.hasOwn(namespace, "cleanupOwner"), false);
      removed.push(store);
      return { namespaceId: namespace.id, namespaceDeleted: true };
    },
  };
  const sandbox = Object.assign(createSandboxDriver(), { namespaceLifecycleHooks: hooks });
  controller.registerDriver(sandbox);
  controller.selectDriver("sandbox", sandbox.id);
  const { id } = await controller.createNamespace("principal-admin", { name: "Interrupted setup" });
  await controller.handleNamespaceLifecycle("principal-admin", id, "ready");
  await controller.deleteNamespace("principal-admin", id);
  const cleanup = () => controller.handleNamespaceLifecycle("principal-admin", id, "deleted");

  store = "replacement";
  await cleanup();
  store = "original";
  claimed = false;
  await cleanup();
  assert.deepEqual(removed, []);
  assert.equal(calls.deleteNamespace, 0);

  claimed = true;
  await cleanup();
  assert.deepEqual(removed, ["original"]);
  assert.equal(calls.deleteNamespace, 1);
});

test("the one-shot lifecycle harness skips participant cleanup only for a never-ready Namespace it owns", async () => {
  const { controller, compute, calls } = await createController();
  // Compute reports a claimed, eligible backing namespace so OCC alone decides to skip.
  compute.checkNamespaceDeletion = async (target) => ({
    namespaceId: target.id,
    deletionAllowed: true,
  });
  const effects: string[] = [];
  let participantEnsureFails = false;
  // Driver-visible contexts must carry only the public Namespace shape, never persistence facts.
  const assertPublicNamespace = (target: Readonly<Namespace>) => {
    assert.equal(Object.hasOwn(target, "participantsRan"), false);
    assert.equal(Object.hasOwn(target, "deletedAt"), false);
  };
  const hooks: NamespaceLifecycleHooks = {
    async ensureNamespace({ namespace: target }) {
      return participantEnsureFails
        ? { namespaceId: target.id, namespaceReady: false, failure: "retryable" }
        : { namespaceId: target.id, namespaceReady: true };
    },
    async deleteNamespace({ namespace: target }) {
      assertPublicNamespace(target);
      effects.push("sandbox");
      return { namespaceId: target.id, namespaceDeleted: true };
    },
  };
  const sandbox = Object.assign(createSandboxDriver(), { namespaceLifecycleHooks: hooks });
  controller.registerDriver(sandbox);
  controller.selectDriver("sandbox", sandbox.id);

  // A Namespace deleted while still provisioning never reached ready, so it owns no tenant
  // resources a participant could clean up. The one-shot path must derive that from its row.
  const neverReady = await controller.createNamespace("principal-admin", {
    name: "Never ready tenant",
  });
  assert.equal(
    (await controller.deleteNamespace("principal-admin", neverReady.id)).status,
    "deleting",
  );
  const tombstoned = await controller.handleNamespaceLifecycle(
    "principal-admin",
    neverReady.id,
    "deleted",
  );
  assert.equal(tombstoned?.status, "deleting");
  assert.deepEqual(effects, [], "participant cleanup must not run for a never-ready Namespace");
  assert.equal(calls.deleteNamespace, 1);
  await assert.rejects(
    controller.getNamespace("principal-admin", neverReady.id),
    ScopeViolationError,
  );

  // Compute completed its ensure but the participant ensure then failed: the Namespace never
  // reached ready, yet participant effects may exist, so deletion keeps participant cleanup.
  participantEnsureFails = true;
  const computeCompleted = await controller.createNamespace("principal-admin", {
    name: "Compute completed tenant",
  });
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", computeCompleted.id, "ready"))
      ?.status,
    "provisioning",
  );
  participantEnsureFails = false;
  assert.equal(
    (await controller.deleteNamespace("principal-admin", computeCompleted.id)).status,
    "deleting",
  );
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", computeCompleted.id, "deleted"))
      ?.status,
    "deleting",
  );
  assert.deepEqual(
    effects,
    ["sandbox"],
    "a Namespace whose participants ran keeps participant cleanup even without reaching ready",
  );
  assert.equal(calls.deleteNamespace, 2);

  // The same one-shot path keeps the cleanup-before-teardown ordering once a Namespace was ready.
  const ready = await controller.createNamespace("principal-admin", { name: "Ready tenant" });
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", ready.id, "ready"))?.status,
    "ready",
  );
  assert.equal((await controller.deleteNamespace("principal-admin", ready.id)).status, "deleting");
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", ready.id, "deleted"))?.status,
    "deleting",
  );
  assert.deepEqual(effects, ["sandbox", "sandbox"], "a ready Namespace keeps participant cleanup");
  assert.equal(calls.deleteNamespace, 3);

  const audits = await controller.transact((state) => state.audit.list());
  // Both entry points write the same audit field for the skip, so one query covers them.
  const skipped = (namespaceId: string) =>
    audits
      .filter(
        (event) =>
          event.namespaceId === namespaceId &&
          event.action === "openclaw.namespaces.lifecycle.delete" &&
          event.details?.participantCleanupSkipped !== undefined,
      )
      .map((event) => event.details?.participantCleanupSkipped);
  assert.deepEqual(skipped(neverReady.id), ["never-ready"]);
  assert.deepEqual(skipped(computeCompleted.id), []);
  assert.deepEqual(skipped(ready.id), []);
});

test("a concurrent delete between Compute ensure and participants stops one-shot setup", async () => {
  const { controller, compute, calls } = await createController();
  compute.checkNamespaceDeletion = async (target) => ({
    namespaceId: target.id,
    deletionAllowed: true,
  });
  const effects: string[] = [];
  let participantEnsureCalls = 0;
  const hooks: NamespaceLifecycleHooks = {
    async ensureNamespace({ namespace: target }) {
      participantEnsureCalls += 1;
      effects.push("sandbox-ensure");
      return { namespaceId: target.id, namespaceReady: true };
    },
    async deleteNamespace({ namespace: target }) {
      effects.push("sandbox");
      return { namespaceId: target.id, namespaceDeleted: true };
    },
  };
  const sandbox = Object.assign(createSandboxDriver(), { namespaceLifecycleHooks: hooks });
  controller.registerDriver(sandbox);
  controller.selectDriver("sandbox", sandbox.id);
  const namespace = await controller.createNamespace("principal-admin", { name: "Racing tenant" });
  // The DELETE lands after Compute's ensure completes but before participants observe.
  compute.ensureNamespace = async (target) => {
    await controller.deleteNamespace("principal-admin", target.id);
    return { namespaceId: target.id, namespaceReady: true };
  };
  await assert.rejects(
    controller.handleNamespaceLifecycle("principal-admin", namespace.id, "ready"),
    { name: "NamespaceSetupSupersededError" },
  );
  assert.equal(
    participantEnsureCalls,
    0,
    "participants must not provision into a deleting Namespace",
  );
  const record = await controller.transact((state) =>
    state.namespaces.findNamespaceRecord(namespace.id),
  );
  assert.equal(record?.status, "deleting");
  // Participants never ran, so teardown skips their cleanup and goes straight to Compute.
  assert.equal(record?.participantsRan, false);
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", namespace.id, "deleted"))?.status,
    "deleting",
  );
  assert.deepEqual(effects, []);
  assert.equal(calls.deleteNamespace, 1);
});

test("the one-shot delete audit keeps only a bounded printable Driver reason", async () => {
  const { controller, compute } = await createController();
  compute.checkNamespaceDeletion = async (target) => ({
    namespaceId: target.id,
    deletionAllowed: true,
  });
  const cases = [
    { reason: "Namespace cleanup failed.", kept: true },
    // An unpaired code point such as NUL serializes to a jsonb-invalid escape; the one-shot
    // path must drop the whole reason so the audit insert cannot fail the delete transaction.
    { reason: `bad${String.fromCharCode(0)}reason`, kept: false },
    { reason: "x".repeat(257), kept: false },
  ];
  for (const { reason, kept } of cases) {
    const namespace = await controller.createNamespace("principal-admin", {
      name: `Reason ${randomUUID()}`,
    });
    await controller.deleteNamespace("principal-admin", namespace.id);
    compute.deleteNamespace = async (target) => ({
      namespaceId: target.id,
      namespaceDeleted: false,
      failure: "permanent",
      reason,
    });
    await controller.handleNamespaceLifecycle("principal-admin", namespace.id, "deleted");
    const audit = (await controller.transact((state) => state.audit.list())).find(
      (event) =>
        event.namespaceId === namespace.id &&
        event.action === "openclaw.namespaces.lifecycle.delete" &&
        event.details?.namespaceDeleted !== undefined,
    );
    assert.ok(audit);
    assert.equal(audit.details?.reason, kept ? reason : undefined);
  }
});

test("incomplete and permanent lifecycle results preserve fail-closed Namespace status", async () => {
  const { controller, compute } = await createController();
  const retrying = await controller.createNamespace("principal-admin", { name: "Retrying" });
  compute.ensureNamespace = async (namespace) => ({
    namespaceId: namespace.id,
    namespaceReady: false,
    failure: "retryable",
  });
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", retrying.id, "ready"))?.status,
    "provisioning",
  );

  compute.ensureNamespace = async (namespace) => ({
    namespaceId: namespace.id,
    namespaceReady: false,
    failure: "permanent",
  });
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", retrying.id, "ready"))?.status,
    "failed",
  );

  const invalid = await controller.createNamespace("principal-admin", { name: "Invalid result" });
  compute.ensureNamespace = async (_namespace) => ({
    namespaceId: "namespace-foreign",
    namespaceReady: true,
  });
  // A foreign-scope observation is a permanent contract failure. Neither readiness nor
  // the provider's foreign identifier can become the Namespace's persisted outcome.
  assert.equal(
    (await controller.handleNamespaceLifecycle("principal-admin", invalid.id, "ready"))?.status,
    "failed",
  );
  assert.equal((await controller.getNamespace("principal-admin", invalid.id)).status, "failed");
});

test("a missing selected Compute Driver fails closed with attributable lifecycle audit", async () => {
  const iam = createIAMDriver();
  const controller = new OpenClawController(installation);
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);
  const namespace = await controller.createNamespace("principal-admin", { name: "No compute" });

  await assert.rejects(
    controller.handleNamespaceLifecycle("principal-admin", namespace.id, "ready"),
    DependencyUnavailableError,
  );
  assert.equal(
    (await controller.getNamespace("principal-admin", namespace.id)).status,
    "provisioning",
  );
  const audit = (await controller.transact((state) => state.audit.list())).at(-1);
  assert.ok(audit);
  assert.equal(audit.actorId, "principal-admin");
  assert.equal(audit.iamDriverId, iam.id);
  assert.equal(audit.outcome, "failure");
  assert.equal(audit.details?.failure, "compute_driver_unavailable");
});

test("denied or cross-Namespace mutations never write resources or queue Driver work", async () => {
  const { controller, calls } = await createController();

  await assert.rejects(
    controller.createNamespace("principal-unknown", { name: "Unknown tenant" }),
    AuthorizationDeniedError,
  );
  await assert.rejects(
    controller.createNamespace("principal-unbound", { name: "Ungranted tenant" }),
    AuthorizationDeniedError,
  );
  assert.deepEqual(controller.pendingOperations(), []);

  const namespace = await controller.createNamespace("principal-admin", { name: "Tenant A" });
  const configuration = await createConfiguration(controller, namespace.id);
  const expectedOperationCount = controller.pendingOperations().length;

  await assert.rejects(
    controller.createAgent("principal-admin", {
      namespaceId: "namespace-foreign",
      name: "Cross-namespace agent",
      configurationId: configuration.id,
    }),
    ScopeViolationError,
  );
  await assert.rejects(
    controller.createAgent("principal-unbound", {
      namespaceId: namespace.id,
      name: "Ungranted agent",
      configurationId: configuration.id,
    }),
    AuthorizationDeniedError,
  );

  assert.equal(controller.pendingOperations().length, expectedOperationCount);
  assert.deepEqual(calls, {
    ensureNamespace: 0,
    deleteNamespace: 0,
    prepareRevision: 0,
    stop: 0,
    retire: 0,
  });
});

test("the controller fails closed until an authoritative IAM Driver is selected", async () => {
  const controller = new OpenClawController(installation);
  await assert.rejects(
    controller.createNamespace("principal-admin", { name: "Unconfigured authority" }),
    AuthorizationDeniedError,
  );
  assert.deepEqual(controller.pendingOperations(), []);
});

test("an authorization callback cannot bypass the selected IAM Driver", async () => {
  const controller = new OpenClawController(installation, {
    // Well-formed apart from naming another Driver, so only the Driver check refuses it.
    authorize: async () => ({
      allowed: true,
      reason: "An untrusted callback attempted to grant access.",
      driverId: "unregistered-iam",
      evidence: { groupIds: [], bindingIds: [], roleIds: [], restrictionIds: [] },
    }),
  });

  await assert.rejects(
    controller.createNamespace("principal-unknown", { name: "Unauthorized namespace" }),
    AuthorizationDeniedError,
  );
  assert.deepEqual(controller.pendingOperations(), []);

  const iam = createIAMDriver();
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);

  await assert.rejects(controller.createNamespace("principal-admin", { name: "Wrong authority" }), {
    name: "DependencyUnavailableError",
    message: /belongs to another Driver/,
  });
  assert.deepEqual(controller.pendingOperations(), []);
});

test("IAM decision reasons must be strings before returning Installation data", async (t) => {
  const native = createIAMDriver({
    roles: [
      {
        id: "installation-reader",
        permissions: [{ action: "read", resourceKind: "installation" }],
      },
    ],
    bindings: [
      {
        id: "installation-reader-binding",
        subjectKind: "identity",
        subjectId: "principal-admin",
        roleId: "installation-reader",
      },
    ],
  });
  let transform: (decision: AuthorizationDecision) => unknown = (decision) => decision;
  const iam = {
    id: native.id,
    capability: native.capability,
    implementation: native.implementation,
    lookupIdentity: (input: Parameters<NativeIAMDriver["lookupIdentity"]>[0]) =>
      native.lookupIdentity(input),
    // Inject malformed output at the selected Driver boundary, retaining OCC's real receiver.
    authorize: async (request: Parameters<NativeIAMDriver["authorize"]>[0]) =>
      transform(await native.authorize(request)),
  };
  const controller = new OpenClawController(installation);
  controller.registerDriver(iam);
  controller.selectDriver("iam", iam.id);

  for (const [name, reason] of [
    ["omitted", undefined],
    ["null", null],
    ["number", 42],
    ["object", {}],
  ] as const) {
    await t.test(name, async () => {
      transform = (decision) => {
        const result = { ...decision, reason };
        if (reason === undefined) {
          Reflect.deleteProperty(result, "reason");
        }
        return result;
      };
      await assert.rejects(
        controller.getInstallation("principal-admin"),
        DependencyUnavailableError,
      );
      assert.deepEqual(controller.pendingOperations(), []);
    });
  }
  for (const reason of ["Allowed by the selected IAM Driver.", ""]) {
    await t.test(reason === "" ? "empty string remains valid" : "valid string", async () => {
      transform = (decision) => ({ ...decision, reason });
      // No Sandbox Driver is selected: Embedded OpenClaw is the one mode admission accepts (#2670).
      assert.deepEqual(await controller.getInstallation("principal-admin"), {
        ...installation,
        capabilities: { openclaw: { executionModes: ["embedded"] } },
      });
    });
  }
  await t.test("wrong Driver remains unavailable", async () => {
    transform = (decision) => ({ ...decision, driverId: "another-driver" });
    await assert.rejects(controller.getInstallation("principal-admin"), DependencyUnavailableError);
  });
  await t.test("malformed evidence remains unavailable", async () => {
    transform = (decision) => ({
      ...decision,
      evidence: { ...decision.evidence, roleIds: null },
    });
    await assert.rejects(controller.getInstallation("principal-admin"), DependencyUnavailableError);
  });
  await t.test("a genuine denial remains forbidden", async () => {
    transform = (decision) => decision;
    await assert.rejects(controller.getInstallation("principal-unbound"), AuthorizationDeniedError);
  });
});

test("two Namespace tenants cannot create or deploy each other's Agents", async () => {
  const tenantRole = {
    id: "role-tenant-b",
    namespaceId: "ns_00000000-0000-4000-8000-000000000002",
    permissions: [
      { action: "create", resourceKind: "configuration" },
      { action: "read", resourceKind: "configuration" },
      { action: "create", resourceKind: "agent" },
      { action: "deploy", resourceKind: "agent" },
    ],
  } satisfies Role;
  const tenantBinding: AccessBinding = {
    id: "binding-tenant-b",
    namespaceId: tenantRole.namespaceId,
    subjectKind: "identity",
    subjectId: "principal-tenant-b",
    roleId: tenantRole.id,
  };
  const iam = createIAMDriver({
    identities: [
      {
        kind: "principal",
        id: "principal-tenant-b",
        issuer: "https://identity.example.com",
        subject: "tenant-b",
      },
    ],
    roles: [tenantRole],
    bindings: [tenantBinding],
  });
  const { controller, calls } = await createController(iam);
  const namespaceA = await controller.createNamespace("principal-admin", { name: "Tenant A" });
  const namespaceB = await controller.createNamespace("principal-admin", { name: "Tenant B" });
  assert.equal(namespaceB.id, tenantRole.namespaceId);

  const configurationA = await createConfiguration(controller, namespaceA.id);
  const configurationB = await createConfiguration(
    controller,
    namespaceB.id,
    { model: "tenant-b-model" },
    "principal-tenant-b",
  );
  const agentA = await controller.createAgent("principal-admin", {
    namespaceId: namespaceA.id,
    name: "Tenant A agent",
    configurationId: configurationA.id,
  });
  const beforeDeniedMutation = controller.pendingOperations().length;
  await assert.rejects(
    controller.createAgent("principal-tenant-b", {
      namespaceId: namespaceA.id,
      name: "Unauthorized tenant A agent",
      configurationId: configurationA.id,
    }),
    AuthorizationDeniedError,
  );
  assert.equal(controller.pendingOperations().length, beforeDeniedMutation);

  const agentB = await controller.createAgent("principal-tenant-b", {
    namespaceId: namespaceB.id,
    name: "Tenant B agent",
    configurationId: configurationB.id,
  });
  assert.notEqual(
    agentA.servicePrincipalId,
    agentB.servicePrincipalId,
    "Agents in different Namespaces must never share a platform principal",
  );
  await controller.transact((state) =>
    state.namespaces.transitionNamespaceStatus(namespaceB.id, "provisioning", "ready"),
  );
  await bindHarnessAuth(controller, agentB);
  const revisionB = await controller.deployAgent(
    "principal-tenant-b",
    { development: true, namespaceId: namespaceB.id, agentId: agentB.id },
    resolveApprovedDevelopmentHarness,
  );
  assert.equal(revisionB.namespaceId, namespaceB.id);
  assert.equal(revisionB.servicePrincipalId, agentB.servicePrincipalId);

  const beforeCrossTenantDeploy = controller.pendingOperations().length;
  await assert.rejects(
    controller.deployAgent(
      "principal-tenant-b",
      { development: true, namespaceId: namespaceB.id, agentId: agentA.id },
      resolveApprovedDevelopmentHarness,
    ),
    ScopeViolationError,
  );
  assert.equal(controller.pendingOperations().length, beforeCrossTenantDeploy);
  assert.deepEqual(calls, {
    ensureNamespace: 0,
    deleteNamespace: 0,
    prepareRevision: 0,
    stop: 0,
    retire: 0,
  });
});
