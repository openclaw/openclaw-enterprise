import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import test, { type TestContext } from "node:test";
import pg from "pg";
import { NATIVE_WORKER_ENTRYPOINT } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import { OpenShellTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/openshell/driver.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { reconcileNamespaceLifecycle } from "../../packages/occ/src/namespace-lifecycle.ts";
import { InMemoryPlatformState } from "../../packages/occ/src/state/platform-state.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  OpenShellSandboxDriver,
  type OpenShellSandboxDriverOptions,
} from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import type {
  AgentRevision,
  ConfigurationValidationError,
  OpenShellBackendConfiguration,
  NamespaceLifecycleHooks,
} from "../../packages/contracts/src/index.ts";
import { ConfigurationHarnessError, OpenClawController } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { reservedPortArgs } from "../helpers/available-port.ts";
import { createCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
import { unconfiguredGateway } from "../helpers/openshell-gateway-client.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { conformanceKubernetesOptions } from "../helpers/kubernetes-compute.ts";
import { createSandboxCodexHarnessChecks } from "./sandbox-driver-codex-harness-cases.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { createSandboxHarnessLifecycleChecks } from "./sandbox-driver-harness-lifecycle-cases.ts";
import { openShellDriver } from "./sandbox-driver-openshell-fixture.ts";
import { verifyDedicatedHarnessSelection } from "./sandbox-driver-startup-composition-cases.ts";
import { createSandboxStartupGuardChecks } from "./sandbox-driver-startup-guard-cases.ts";
import {
  buildSandboxInstallation as sandboxInstallation,
  rejectsAtStartup,
} from "./sandbox-driver-startup-installation-fixture.ts";
import {
  codexRequirements,
  dedicatedRevision,
  harnessRuntimeCommand,
  harnessService,
  kubernetesObjectClient,
  namespaceContext,
  ownedWorkspace,
  runtimeSandboxFixture,
  sandboxRecord,
  structuralRefusal,
} from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

type Installation = ReturnType<typeof sandboxInstallation>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type HarnessOptions = {
  gateway: Mutable<OpenShellSandboxDriverOptions["gateway"]>;
  kubernetes: Mutable<OpenShellSandboxDriverOptions["kubernetes"]>;
};
type RefusalDetail = ConfigurationValidationError["error"]["details"][number];
type Harness = AgentRevision["harness"];
function dedicatedHarness(id: string, mode: Harness["mode"] = "dedicated"): Harness {
  return { id, version: "1.0.0", mode, overrides: {}, configuration: {} };
}

function firstBackend(configuration: Installation) {
  const [backend] = configuration.backend;
  assert.ok(backend);
  return backend;
}

export function sandboxOf(configuration: Installation) {
  return configuration.drivers.sandbox.configuration;
}

export const controllerRequire = createRequire(
  new URL("../../apps/controller/package.json", import.meta.url),
);

// The gateway refuses these in CreateSandbox, which runs only after a dedicated deploy has
// stopped its predecessors, so startup applies the same rules (findings 2331-2333).
function invalidValue(path: string, message: string): RefusalDetail[] {
  return [{ path, code: "INVALID_VALUE", message }];
}

export function sandboxStartupGuardChecks() {
  return createSandboxStartupGuardChecks({
    conformanceKubernetesOptions,
    controllerRequire,
    invalidValue,
    kubernetesObjectClient,
    namespaceContext,
    openShellDriver,
    ownedWorkspace,
    rejectsAtStartup,
    runtimeSandboxFixture,
    sandboxOf,
    sandboxRecord,
  });
}

export const harnessLifecycleChecks = createSandboxHarnessLifecycleChecks({
  chmod,
  mkdtemp,
  nativeWorkerEntrypoint: NATIVE_WORKER_ENTRYPOINT,
  reservedPortArgs,
  rm,
  stat,
  tmpdir,
  codexRequirements,
  dedicatedRevision,
  harnessRuntimeCommand,
  harnessService,
  namespaceContext,
  openShellDriver,
  runtimeSandboxFixture,
  storedSandbox,
});
export const codexHarnessChecks = createSandboxCodexHarnessChecks({
  codexRequirements,
  dedicatedRevision,
  namespaceContext,
  runtimeSandboxFixture,
  workspaceGatewayClient,
});

function openShellLifecycleFixture(t: TestContext) {
  const base = createCredentialProxyInstallationConfiguration();
  const gateway = { store: crypto.randomUUID(), refusal: undefined as Error | undefined };
  const gatewayClient = {
    ...unconfiguredGateway,
    async getWorkspace(name: string) {
      assert.equal(name, "default");
      return { name, id: gateway.store, labels: {}, phase: "WORKSPACE_PHASE_ACTIVE" };
    },
    async getGatewayInfo() {
      if (gateway.refusal) {
        throw gateway.refusal;
      }
      return {
        extensions: [
          {
            kind: "EXTENSION_KIND_CREDENTIAL_DRIVER",
            configured_name: "openshell-driver-db-credstore",
            implementation_name: "openshell/openshell-driver-db-credstore",
          },
        ],
      };
    },
  };
  const backend = (id: string, keyPath: string) => ({
    ...base.backend[0],
    id,
    drivers: { sandbox: "openshell", token_service: "openshell" },
    configuration: {
      ...base.backend[0].configuration,
      auth: { mode: "mtls" as const, certificatePath: "/tls/cert", privateKeyPath: keyPath },
    },
  });
  const load = async (id: string, keyPath: string) => {
    const runtime = await loadInstallationFile(
      t,
      {
        ...base,
        drivers: {
          ...base.drivers,
          sandbox: { ...base.drivers.sandbox, id: "openshell" },
          token_service: { id: "openshell", configuration: {} },
        },
        backend: [backend(id, keyPath)],
      },
      {
        createOpenShellBackend: (definition) =>
          createOpenShellBackend(definition, { gatewayClient }),
      },
    );
    assert.ok(runtime);
    Reflect.set(
      runtime.computeDriver,
      "apiClients",
      Promise.resolve({ objects: kubernetesObjectClient([]) }),
    );
    const hooks = runtime.namespaceLifecycleBindings?.[0]?.hooks;
    assert.ok(hooks);
    return hooks;
  };
  const standalone = new OpenShellTokenServiceDriver({
    driverId: "openshell",
    tokenServiceInstanceId: crypto.randomUUID(),
    backend: createOpenShellBackend(
      {
        ...backend("original", "/tls/key"),
        drivers: { token_service: "openshell" },
      },
      { gatewayClient },
    ),
    storeIdentity: gateway.store,
    state: new InMemoryPlatformState(),
    resolveNamespace: async (namespace) => ({ ...namespace, name: "tenant" }),
  });
  assert.ok(standalone.namespaceLifecycleHooks);
  return { gateway, load, standalone: standalone.namespaceLifecycleHooks };
}

export function registerSandboxDriverStartupWiringCases() {
  test("startup constructs the bundled OpenShell SandboxDriver before constructing Kubernetes Compute", async (t) => {
    const createdDriver = await loadInstallationFile(t, sandboxInstallation());

    assert.ok(createdDriver?.installation.drivers.sandbox);
    assert.equal(createdDriver.installation.drivers.sandbox.id, "openshell-sandbox");
    assert.equal(createdDriver.installation.drivers.sandbox.implementation, "openshell");
    assert.ok(createdDriver.sandboxDriver instanceof OpenShellSandboxDriver);
    assert.equal(createdDriver.installation.drivers.compute.implementation, "occ/kubernetes");
    assert.equal(createdDriver.computeDriver.constructor, KubernetesComputeDriver);
    assert.equal(createdDriver.sandboxDriver.id, "openshell-sandbox");
    assert.deepEqual(createdDriver.sandboxDriver.facets, ["networking", "filesystem", "process"]);

    const pool = new pg.Pool({ connectionString: "postgresql://127.0.0.1:1/occ" });
    t.after(async () => pool.end());
    assert.doesNotThrow(() =>
      createControllerWorker({ pool, mode: "production", drivers: createdDriver, emit: () => {} }),
    );
  });

  test("startup selects the configured native Credential Proxy with TokenService", async (t) => {
    const configuration = sandboxInstallation();
    Object.assign(configuration.drivers, {
      credential_proxy: { id: configuration.drivers.sandbox.id, implementation: "openshell" },
      token_service: { id: "occ", configuration: {} },
    });
    const runtime = await loadInstallationFile(t, configuration);
    assert.ok(runtime);
    assert.equal(runtime.installation.drivers.token_service?.id, "occ");
    const owner = runtime.credentialDeliveryRegistration!;
    const proxy = owner.require("credential_proxy");

    assert.ok(proxy instanceof OpenShellCredentialProxyDriver);
    assert.equal(owner.require("sandbox"), runtime.sandboxDriver);
    const controller = new OpenClawController(
      { id: "ins_native", name: "Native", createdAt: "2026-11-20T00:00:00Z" },
      {
        ...installationControllerOptions(runtime),
        namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
        backends: runtime.installation.backend,
      },
    );
    installSelectedSandboxDrivers(controller, runtime);
    await controller.validateBackendConfiguration();
    assert.equal(controller.selectedDriver("credential_proxy"), proxy);
  });

  test("OpenShell cleanup follows the store and Compute placement across credential rotation", async (t) => {
    const { gateway, load, standalone } = openShellLifecycleFixture(t);
    const identify = (hooks: NamespaceLifecycleHooks, placement = "tenant") => {
      assert.ok(hooks.cleanupIdentity);
      return hooks.cleanupIdentity({
        namespace: { ...namespaceContext().namespace, existingNamespace: placement },
        signal: t.signal,
      });
    };
    const current = await load("original", "/tls/key");
    const owner = await identify(current);
    assert.equal(typeof owner, "string");
    assert.equal(await identify(await load("original", "/tls/replacement")), owner);
    assert.notEqual(await identify(current, "other-tenant"), owner);
    assert.notEqual(await identify(await load("other", "/tls/key")), owner);

    // Both registrations can be named "openshell". A TokenService on its own
    // cannot complete the original Sandbox's runtime cleanup.
    assert.notEqual(await identify(standalone), owner);

    // Even with an unchanged endpoint and Backend ID, a new Gateway database cannot
    // confirm deletion of a Workspace that may still exist in the original store.
    gateway.store = crypto.randomUUID();
    assert.notEqual(await identify(current), owner);
  });

  test("OpenShell cleanup identity reads distinguish management refusals from outages", async (t) => {
    const { gateway, load, standalone } = openShellLifecycleFixture(t);
    const namespace = { ...namespaceContext().namespace, existingNamespace: "tenant" };
    for (const hooks of [await load("original", "/tls/key"), standalone]) {
      // The management identity worked at startup. Only the subsequent Gateway reads fail.
      gateway.refusal = undefined;
      assert.equal(
        typeof (await hooks.cleanupIdentity?.({ namespace, signal: t.signal })),
        "string",
      );
      const run = () =>
        reconcileNamespaceLifecycle(
          createReadyComputeDriver("compute"),
          [{ id: "openshell", hooks }],
          namespace,
          "ready",
          t.signal,
          () => {},
        );
      const failure = { namespaceId: namespace.id, namespaceReady: false };
      for (const [code, status] of [
        [7, "PERMISSION_DENIED"],
        [16, "UNAUTHENTICATED"],
      ] as const) {
        gateway.refusal = Object.assign(new Error("private"), { code, details: "private" });
        assert.deepEqual(await run(), {
          ...failure,
          failure: "permanent",
          reason: `OpenShell refused the controller gateway identity with gRPC ${status}.`,
        });
      }
      gateway.refusal = new Error("Gateway temporarily unavailable");
      assert.deepEqual(await run(), { ...failure, failure: "retryable" });
    }
  });

  test("an adopted placement too long for an OpenShell Workspace can still be released", async (t) => {
    const runtime = await loadInstallationFile(t, sandboxInstallation(), {
      createOpenShellBackend: (definition) =>
        createOpenShellBackend(definition, { gatewayClient: unconfiguredGateway }),
    });
    assert.ok(runtime);
    Reflect.set(
      runtime.computeDriver,
      "apiClients",
      Promise.resolve({ objects: kubernetesObjectClient([]) }),
    );
    const hooks = runtime.namespaceLifecycleBindings?.[0]?.hooks;
    assert.ok(hooks?.cleanupIdentity && hooks.deleteNamespace);
    const namespace = {
      ...namespaceContext().namespace,
      existingNamespace: "long-adopted-namespace",
    };
    const context = { namespace, signal: t.signal };
    // Save placement before setup refuses the name. No Workspace could exist under this name.
    assert.ok(await hooks.cleanupIdentity(context));
    const result = await hooks.ensureNamespace(context);
    assert.equal(result.failure, "permanent");
    assert.match(result.reason ?? "", /19 characters/);
    assert.equal((await hooks.deleteNamespace(context)).namespaceDeleted, true);
  });

  test("startup refuses retired credential driver selections", async (t) => {
    for (const [key, message] of [
      [
        "credential_gateway",
        /drivers\.credential_gateway is retired\. Select TokenService, Sandbox, and a compatible Credential Proxy/,
      ],
      [
        "credential_refresh",
        /drivers\.credential_refresh is retired\. Select TokenService, Sandbox, and a compatible Credential Proxy/,
      ],
      [
        "credential_proxy",
        /legacy drivers\.credential_proxy startup setting is retired\. Set drivers\.credential_proxy\.implementation/,
      ],
    ] as const) {
      await rejectsAtStartup(
        t,
        (configuration) => {
          Object.assign(configuration.drivers, { [key]: { id: "retired", configuration: {} } });
        },
        message,
      );
      await rejectsAtStartup(
        t,
        (configuration) => {
          Object.assign(firstBackend(configuration).drivers, { [key]: "retired" });
        },
        new RegExp(`drivers\\.${key}`),
      );
    }
  });

  test("startup rejects an OpenShell Backend whose Sandbox is not selected", async (t) => {
    await rejectsAtStartup(
      t,
      (c) => (firstBackend(c).drivers.sandbox = "another-sandbox"),
      /drivers\.sandbox must match the selected bundled OpenShell drivers\.sandbox\.id/,
    );
    // Connection settings belong to the Backend; the Sandbox rejects them instead of ignoring them.
    await rejectsAtStartup(
      t,
      (c) => Object.assign(sandboxOf(c).gateway, { endpoint: "http://127.0.0.1:1" }),
      structuralRefusal("/gateway", "additionalProperties", "UNKNOWN_FIELD"),
    );
  });

  test("startup requires protected OpenShell transport or an explicit NetworkPolicy boundary", async (t) => {
    const installation = sandboxInstallation();
    const backend = firstBackend(installation);
    const load = (configuration: unknown) =>
      loadInstallationFile(t, { ...installation, backend: [{ ...backend, configuration }] });
    const serviceTransport: Mutable<OpenShellBackendConfiguration> = { ...backend.configuration };
    // Credential registration sends resolved values, so plain or unauthenticated transport
    // must be declared rather than accepted by default.
    const undeclared = { ...serviceTransport };
    delete undeclared.insecureTransport;
    await assert.rejects(
      load(undeclared),
      /requires TLS with bearerTokenFile or mtls authentication, or insecureTransport: network-policy/,
    );
    // TLS alone is not enough; the gateway must also authenticate OCC.
    const tlsOnly = { endpoint: "https://openshell-gateway.openshell.svc:8080" };
    await assert.rejects(load(tlsOnly), /requires TLS with bearerTokenFile or mtls authentication/);

    const protectedTransport: Mutable<OpenShellBackendConfiguration> = {
      ...tlsOnly,
      auth: { mode: "bearerTokenFile", path: "/etc/openclaw/openshell/token" },
    };
    await load(protectedTransport);

    // Export credentials use a separate operator identity; they cannot make an
    // otherwise unauthenticated ordinary RPC connection count as protected.
    const operatorTls = {
      certificatePath: "/etc/openclaw/openshell/operator.crt",
      privateKeyPath: "/etc/openclaw/openshell/operator.key",
    };
    // URI schemes are case-insensitive; both gateway transports parse the protocol before
    // choosing TLS. Startup must admit the same protected connection, including operator TLS.
    for (const scheme of ["https", "HTTPS", "hTtPs"]) {
      protectedTransport.endpoint = `${scheme}://openshell-gateway.openshell.svc:8080`;
      await load(protectedTransport);
      await load({ ...protectedTransport, operatorTls });
    }
    await assert.rejects(
      load({ ...tlsOnly, operatorTls }),
      /requires TLS with bearerTokenFile or mtls authentication/,
    );

    for (const invalid of [
      { certificatePath: operatorTls.certificatePath },
      { ...operatorTls, privateKeyPath: "operator.key" },
    ]) {
      await assert.rejects(
        load({ ...protectedTransport, operatorTls: invalid }),
        /operatorTls requires absolute/,
      );
    }
    await assert.rejects(
      load({ ...serviceTransport, operatorTls }),
      /operatorTls requires a direct HTTPS/,
    );

    // The declaration is only for unprotected transport, so it cannot mask a protected setup.
    await assert.rejects(
      load({ ...protectedTransport, operatorTls, insecureTransport: "network-policy" }),
      /insecureTransport is only for unprotected/,
    );

    const mtls = {
      ...tlsOnly,
      auth: {
        mode: "mtls",
        certificatePath: "/etc/openclaw/openshell/tls.crt",
        privateKeyPath: "/etc/openclaw/openshell/tls.key",
      },
    } satisfies OpenShellBackendConfiguration;
    await load(mtls);
    for (const change of [
      { privateKeyPath: undefined },
      { certificatePath: "relative.crt" },
      { path: "/unexpected" },
    ]) {
      await assert.rejects(
        load({ ...mtls, auth: { ...mtls.auth, ...change } }),
        /configuration.auth/,
      );
    }
    await assert.rejects(
      load({
        ...mtls,
        endpoint: "http://openshell-gateway.openshell.svc:8080",
        insecureTransport: "network-policy",
      }),
      /mtls requires HTTPS/,
    );

    // Every gateway call's deadline stays within the registration fence.
    await assert.rejects(
      load({ ...serviceTransport, requestTimeoutMs: 60_000 }),
      /requestTimeoutMs must be between 1000 and 30000 ms/,
    );
  });

  test("OpenShell configures only the selected dedicated Harness runtime", () => {
    const driver = openShellDriver(workspaceGatewayClient());
    verifyDedicatedHarnessSelection({
      configureAgent: (configuration, id, mode) =>
        driver.configureAgent(configuration, dedicatedHarness(id, mode)),
    });
  });

  // Native OpenClaw's private workspace preparation needs userNamespaces: false and at most one
  // operator-mode ServiceAccount, and it runs only after a dedicated deploy has stopped its
  // predecessors. Agent save and deploy admission call configureAgent, so they refuse those
  // settings first (findings 2334, 2346).
  test("OpenShell refuses dedicated OpenClaw on settings its workspace preparation refuses", () => {
    const configuration = { agents: { defaults: { model: "openai/gpt-5" } } };
    const userNamespaces =
      "Dedicated OpenClaw needs kubernetes.userNamespaces: false in the OpenShell Sandbox Driver configuration. Select Codex, or ask an operator to set it.";
    const accounts =
      "Dedicated OpenClaw needs at most one ServiceAccount in gateway.operatorWorkspaceResources of the OpenShell Sandbox Driver configuration. Select Codex, or ask an operator to remove the others.";
    const serviceAccount = (name: string) => ({
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: { name },
    });
    const role = {
      apiVersion: "rbac.authorization.k8s.io/v1",
      kind: "Role",
      metadata: { name: "r" },
    };
    for (const [settings, message] of [
      [(options) => delete options.kubernetes.userNamespaces, userNamespaces],
      [(options) => (options.kubernetes.userNamespaces = true), userNamespaces],
      [
        (options) =>
          (options.gateway.operatorWorkspaceResources = [serviceAccount("a"), serviceAccount("b")]),
        accounts,
      ],
      // Control: one ServiceAccount beside other resources still prepares.
      [(options) => (options.gateway.operatorWorkspaceResources = [serviceAccount("a"), role])],
    ] satisfies [settings: (options: HarnessOptions) => void, message?: string][]) {
      const options = sandboxOf(sandboxInstallation());
      settings(options);
      const driver = openShellDriver(workspaceGatewayClient(), options);
      assert.deepEqual(driver.supportsHarnessExecutionMode.openclaw, {
        embedded: { supported: false },
        dedicated:
          message === undefined ? { supported: true } : { supported: false, reason: message },
      });
      assert.throws(() => {
        Object.assign(driver.supportsHarnessExecutionMode.openclaw.dedicated, { supported: false });
      }, TypeError);
      // A caller's later mutation cannot change the constructed Driver's support decision.
      options.kubernetes.userNamespaces = !options.kubernetes.userNamespaces;
      if (message === undefined) {
        assert.ok(driver.configureAgent(configuration, dedicatedHarness("openclaw")));
      } else {
        assert.throws(
          () => driver.configureAgent(configuration, dedicatedHarness("openclaw")),
          (error) => {
            // workspace-setup-api.test.mjs proves the API's 400 with these messages.
            assert.ok(error instanceof ConfigurationHarnessError);
            assert.equal(error.message, message);
            return true;
          },
        );
      }
      // Codex never runs the preparation, so it is still admitted.
      const configured = driver.configureAgent(configuration, dedicatedHarness("codex"));
      assert.ok(asRecord(asRecord(configured.plugins)?.entries)?.codex);
    }
  });
}
