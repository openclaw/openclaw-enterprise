import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import test from "node:test";
import pg from "pg";
import { NATIVE_WORKER_ENTRYPOINT } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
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
} from "../../packages/contracts/src/index.ts";
import {
  ConfigurationHarnessError,
  DriverSelectionError,
  InMemoryPlatformState,
  InstalledDriver,
  OpenClawController,
  driverRegistrationMatchesRef,
} from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { reservedPortArgs } from "../helpers/available-port.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { createCredentialProxyInstallationConfiguration } from "../helpers/installation-driver-configuration.ts";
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

  test("startup selects native credential delivery without a legacy Credential Gateway", async (t) => {
    const configuration = sandboxInstallation();
    // A Gateway service remains configured, without any legacy CredentialGatewayDriver selection.
    Object.assign(configuration.drivers, { token_service: { id: "occ", configuration: {} } });
    const runtime = await loadInstallationFile(t, configuration);
    const owner = runtime!.credentialDeliveryRegistration!;
    const proxy = owner.require("credential_proxy_delivery");

    assert.ok(proxy instanceof OpenShellCredentialProxyDriver);
    assert.equal(owner.require("sandbox"), runtime!.sandboxDriver);
    const controller = new OpenClawController(
      { id: "ins_native", name: "Native", createdAt: "2026-11-20T00:00:00Z" },
      {
        ...installationControllerOptions(runtime!.installation),
        namespaceLifecycleBindings: runtime!.namespaceLifecycleBindings,
        backends: runtime!.installation.backend,
      },
    );
    installSelectedSandboxDrivers(controller, runtime!);
    await controller.validateBackendConfiguration();
    assert.equal(controller.selectedDriver("credential_proxy_delivery"), proxy);
    assert.throws(() => controller.selectedDriver("credential_gateway"), DriverSelectionError);
  });

  test("startup keeps the protected OpenShell owner when native delivery is selected", async (t) => {
    const configuration = createCredentialProxyInstallationConfiguration();
    const protectedOnly = (await loadInstallationFile(t, configuration))!;
    const mixed = (await loadInstallationFile(t, {
      ...configuration,
      drivers: { ...configuration.drivers, token_service: { id: "occ", configuration: {} } },
    }))!;
    const owner = mixed.credentialDeliveryRegistration!;
    assert.equal(owner, mixed.protectedDriver);
    // Selecting native delivery leaves the protected registration identity stable.
    assert.deepEqual(owner.ref, protectedOnly.protectedDriver!.ref);
    const controller = new OpenClawController(
      { id: "ins_mixed", name: "Mixed", createdAt: "2026-11-20T00:00:00Z" },
      {
        ...installationControllerOptions(mixed.installation),
        namespaceLifecycleBindings: mixed.namespaceLifecycleBindings,
      },
    );
    installSelectedSandboxDrivers(controller, mixed);
    assert.equal(controller.selectedDriver("sandbox"), owner.require("sandbox"));
    assert.equal(controller.selectedDriver("credential_proxy"), owner.require("credential_proxy"));
    assert.equal(
      controller.selectedDriver("credential_proxy_delivery"),
      owner.require("credential_proxy_delivery"),
    );
  });

  test("editing OpenShell policy and resource defaults preserves staged registration identity while backend and placement changes invalidate it", async (t) => {
    const standalone = (
      backendConfiguration: OpenShellBackendConfiguration = {
        endpoint: "https://openshell-a.example.test:8080",
        auth: { mode: "bearerTokenFile", path: "/etc/openclaw/openshell/token" },
      },
    ) => {
      const configuration = sandboxInstallation();
      Object.assign(configuration.drivers, { token_service: { id: "occ", configuration: {} } });
      return {
        ...configuration,
        backend: [{ ...configuration.backend[0]!, configuration: backendConfiguration }],
      };
    };

    const initialConfig = standalone();
    const initial = (await loadInstallationFile(t, initialConfig))!;
    const initialOwner = initial.credentialDeliveryRegistration!;

    // Routine operational edits to policy defaults, Agent resources, startup tuning, and RPC
    // timeout must keep the staged registration identity stable.
    const operational = standalone({
      endpoint: "https://openshell-a.example.test:8080",
      auth: { mode: "bearerTokenFile", path: "/etc/openclaw/openshell/token" },
      requestTimeoutMs: 15_000,
    });
    const operationalSandbox = operational.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    operationalSandbox.policy = {
      ...operationalSandbox.policy,
      filesystem: { includeWorkdir: true, readOnly: ["/etc"] },
      networkPolicies: [
        ...operationalSandbox.policy.networkPolicies,
        {
          name: "docs-egress",
          endpoints: [{ host: "docs.example.test", ports: [443] }],
          binaries: [{ path: "/usr/bin/curl" }],
        },
      ],
    };
    operationalSandbox.kubernetes = {
      ...operationalSandbox.kubernetes,
      agentResources: {
        requests: { cpu: "250m", memory: "512Mi" },
        limits: { cpu: "1", memory: "1Gi" },
      },
      agentResourceOverrides: [
        {
          namespaceId: "ns_00000000-0000-4000-8000-000000000001",
          agentId: "agt_00000000-0000-4000-8000-000000000001",
          requests: { cpu: "500m" },
          limits: { cpu: "2" },
        },
      ],
    };
    operationalSandbox.startupDelayMs = 1500;
    operationalSandbox.logLevel = "debug";
    const updated = (await loadInstallationFile(t, operational))!;
    assert.deepEqual(updated.credentialDeliveryRegistration!.ref, initialOwner.ref);
    assert.equal(
      driverRegistrationMatchesRef(updated.credentialDeliveryRegistration, initialOwner.ref),
      true,
    );

    // Mixed legacy Credential Proxy + TokenService installations also keep their shared owner
    // identity stable across policy.networkPolicies edits.
    const mixedBase = createCredentialProxyInstallationConfiguration();
    Object.assign(mixedBase.drivers, { token_service: { id: "occ", configuration: {} } });
    const mixedInitial = (await loadInstallationFile(t, mixedBase))!;
    const mixedUpdatedConfig = structuredClone(mixedBase);
    const mixedSandbox = mixedUpdatedConfig.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    mixedSandbox.policy = {
      ...mixedSandbox.policy,
      networkPolicies: [
        ...mixedSandbox.policy.networkPolicies,
        {
          name: "extra-egress",
          endpoints: [{ host: "extra.example.test", ports: [443] }],
          binaries: [{ path: "/usr/bin/curl" }],
        },
      ],
    };
    const mixedUpdated = (await loadInstallationFile(t, mixedUpdatedConfig))!;
    assert.deepEqual(
      mixedUpdated.credentialDeliveryRegistration!.ref,
      mixedInitial.credentialDeliveryRegistration!.ref,
    );

    // Pre-normalization legacy full-config hashes remain recognized on upgrade for the exact
    // same Installation config, AND survive subsequent operational edits once startup records
    // the verified cutover alias in platform state, while failing closed on identity changes.
    const legacyRef = new InstalledDriver(
      {
        id: initialOwner.ref.id,
        implementation: initialOwner.ref.implementation,
        configuration: {
          sandbox: initial.installation.drivers.sandbox!.configuration,
          backend: initial.installation.backend[0],
        },
      },
      {
        capabilities: {
          sandbox: initialOwner.require("sandbox"),
          credential_proxy_delivery: initialOwner.require("credential_proxy_delivery"),
        },
      },
    ).ref;
    assert.notEqual(legacyRef.configurationId, initialOwner.ref.configurationId);
    assert.equal(driverRegistrationMatchesRef(initialOwner, legacyRef), true);
    assert.equal(
      driverRegistrationMatchesRef(updated.credentialDeliveryRegistration, legacyRef),
      false,
      "without a prior cutover on Config A, Config B alone cannot verify hash(A)",
    );

    const state = new InMemoryPlatformState();
    await state.syncDriverRegistrationAliases([initialOwner]);
    await state.syncDriverRegistrationAliases([updated.credentialDeliveryRegistration]);
    assert.equal(
      driverRegistrationMatchesRef(updated.credentialDeliveryRegistration, legacyRef),
      true,
      "after upgrading on Config A, later operational edits preserve legacy registration matches",
    );

    // Mixed protected execution (ProxyPlan) also preserves legacy matches after cutover + edit.
    const mixedLegacyConfigurationId =
      mixedInitial.protectedDriver!.localCompatibleConfigurationIds()[0];
    assert.ok(mixedLegacyConfigurationId);
    const mixedLegacyPlan = {
      id: "plan-legacy-1",
      generation: 1,
      execution: {
        installationId: "ins_00000000-0000-4000-8000-000000000001",
        namespaceId: "ns_00000000-0000-4000-8000-000000000001",
        agentId: "agt_00000000-0000-4000-8000-000000000001",
        servicePrincipalId: "sp_00000000-0000-4000-8000-000000000001",
        revisionId: "rev_00000000-0000-4000-8000-000000000001",
        executionId: "exe_00000000-0000-4000-8000-000000000001",
      },
      sandboxDriverId: mixedInitial.protectedDriver!.require("sandbox").id,
      egressDriverId: mixedInitial.protectedDriver!.require("credential_proxy").id,
      driver: {
        ...mixedInitial.protectedDriver!.ref,
        configurationId: mixedLegacyConfigurationId,
      },
      routes: [],
    };
    assert.equal(mixedInitial.protectedDriver!.ownsProxyPlan(mixedLegacyPlan), true);
    assert.equal(mixedUpdated.protectedDriver!.ownsProxyPlan(mixedLegacyPlan), false);
    await state.syncDriverRegistrationAliases([mixedInitial.protectedDriver]);
    await state.syncDriverRegistrationAliases([mixedUpdated.protectedDriver]);
    assert.equal(mixedUpdated.protectedDriver!.ownsProxyPlan(mixedLegacyPlan), true);

    // Genuine transport, placement, and security-boundary changes must invalidate the registration,
    // even after a verified legacy cutover is persisted in platform state.
    const changedEndpointConfig = standalone({
      endpoint: "https://openshell-b.example.test:8080",
      auth: { mode: "bearerTokenFile", path: "/etc/openclaw/openshell/token" },
    });
    const changedEndpoint = (await loadInstallationFile(t, changedEndpointConfig))!;
    await state.syncDriverRegistrationAliases([changedEndpoint.credentialDeliveryRegistration]);
    assert.notDeepEqual(changedEndpoint.credentialDeliveryRegistration!.ref, initialOwner.ref);
    assert.equal(
      driverRegistrationMatchesRef(changedEndpoint.credentialDeliveryRegistration, legacyRef),
      false,
    );

    const changedAuthConfig = standalone({
      endpoint: "https://openshell-a.example.test:8080",
      auth: { mode: "bearerTokenFile", path: "/etc/openclaw/openshell/other-token" },
    });
    const changedAuth = (await loadInstallationFile(t, changedAuthConfig))!;
    assert.notDeepEqual(changedAuth.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedBackendIdConfig = standalone();
    changedBackendIdConfig.backend[0]!.id = "openshell-secondary";
    const changedBackendId = (await loadInstallationFile(t, changedBackendIdConfig))!;
    assert.notDeepEqual(changedBackendId.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedDriverIdConfig = standalone();
    changedDriverIdConfig.drivers.sandbox.id = "openshell-other";
    changedDriverIdConfig.backend[0]!.drivers.sandbox = "openshell-other";
    const changedDriverId = (await loadInstallationFile(t, changedDriverIdConfig))!;
    assert.notDeepEqual(changedDriverId.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedPrefixConfig = standalone();
    (
      changedPrefixConfig.drivers.sandbox.configuration as Mutable<OpenShellSandboxDriverOptions>
    ).sandboxNamePrefix = "s2";
    const changedPrefix = (await loadInstallationFile(t, changedPrefixConfig))!;
    assert.notDeepEqual(changedPrefix.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedMountPathConfig = standalone();
    const mountPathSandbox = changedMountPathConfig.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    mountPathSandbox.kubernetes = {
      ...mountPathSandbox.kubernetes,
      sandboxDataMount: {
        ...mountPathSandbox.kubernetes.sandboxDataMount,
        mountPath: "/sandbox/data-b",
      },
    };
    const changedMountPath = (await loadInstallationFile(t, changedMountPathConfig))!;
    await state.syncDriverRegistrationAliases([changedMountPath.credentialDeliveryRegistration]);
    assert.notDeepEqual(changedMountPath.credentialDeliveryRegistration!.ref, initialOwner.ref);
    assert.equal(
      driverRegistrationMatchesRef(changedMountPath.credentialDeliveryRegistration, legacyRef),
      false,
    );

    const changedMountSubPathConfig = standalone();
    const mountSubPathSandbox = changedMountSubPathConfig.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    mountSubPathSandbox.kubernetes = {
      ...mountSubPathSandbox.kubernetes,
      sandboxDataMount: {
        ...mountSubPathSandbox.kubernetes.sandboxDataMount,
        subPath: "workspace-b",
      },
    };
    const changedMountSubPath = (await loadInstallationFile(t, changedMountSubPathConfig))!;
    assert.notDeepEqual(changedMountSubPath.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedMountClaimConfig = standalone();
    const mountClaimSandbox = changedMountClaimConfig.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    mountClaimSandbox.kubernetes = {
      ...mountClaimSandbox.kubernetes,
      sandboxDataMount: {
        ...mountClaimSandbox.kubernetes.sandboxDataMount,
        claimName: "workspace-b",
      },
    };
    const changedMountClaim = (await loadInstallationFile(t, changedMountClaimConfig))!;
    assert.notDeepEqual(changedMountClaim.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedMountReadOnlyConfig = standalone();
    const mountReadOnlySandbox = changedMountReadOnlyConfig.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    mountReadOnlySandbox.kubernetes = {
      ...mountReadOnlySandbox.kubernetes,
      sandboxDataMount: {
        ...mountReadOnlySandbox.kubernetes.sandboxDataMount,
        readOnly: true,
      },
    };
    const changedMountReadOnly = (await loadInstallationFile(t, changedMountReadOnlyConfig))!;
    assert.notDeepEqual(changedMountReadOnly.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedMiddlewareConfig = standalone();
    const middlewareSandbox = changedMiddlewareConfig.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    middlewareSandbox.gateway = {
      ...middlewareSandbox.gateway,
      managedPluginMiddleware: "https://guard.example.test",
    };
    const changedMiddleware = (await loadInstallationFile(t, changedMiddlewareConfig))!;
    assert.notDeepEqual(changedMiddleware.credentialDeliveryRegistration!.ref, initialOwner.ref);

    const changedIntegrationModeConfig = standalone();
    const serviceSandbox = changedIntegrationModeConfig.drivers.sandbox
      .configuration as Mutable<OpenShellSandboxDriverOptions>;
    serviceSandbox.integrationMode = "service";
    serviceSandbox.kubernetes = {
      ...serviceSandbox.kubernetes,
      sandboxDataMount: {
        subPath: "workspace",
        mountPath: "/sandbox/oce/workspace",
        readOnly: false,
      },
    };
    const changedIntegrationMode = (await loadInstallationFile(t, changedIntegrationModeConfig))!;
    assert.notDeepEqual(
      changedIntegrationMode.credentialDeliveryRegistration!.ref,
      initialOwner.ref,
    );
  });

  test("startup refuses retired Gateway and Refresh selections", async (t) => {
    for (const key of ["credential_gateway", "credential_refresh"]) {
      await rejectsAtStartup(
        t,
        (configuration) => {
          Object.assign(configuration.drivers, { [key]: { id: "retired", configuration: {} } });
        },
        new RegExp(`drivers\\.${key} is retired\\. Select TokenService and Credential Proxy`),
      );
    }
    await rejectsAtStartup(
      t,
      (configuration) => {
        Object.assign(firstBackend(configuration).drivers, { credential_gateway: "retired" });
      },
      /selects retired credential Drivers/,
    );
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
