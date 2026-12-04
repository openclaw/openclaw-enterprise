import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { bindRepositoryGitTransport } from "../../apps/controller/src/composition/repository-credentials/transport.ts";
import { takeUnloggedRuntimeFields } from "../helpers/openshell-git-runtime.ts";
import {
  createGitHubRepositoryDeliveryResolver,
  resolveGitHubRepositoryBinding,
  validateGitHubRepositoryRegistry,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { createOpenShellCapabilities } from "../../apps/controller/src/drivers/egress-proxy/openshell-registration.ts";
import type { OpenShellGitRuntime } from "../../apps/controller/src/drivers/egress-proxy/openshell-git-runtime.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { OpenShellLegacyEgressProxyDriver } from "../../apps/controller/src/drivers/egress-proxy/openshell.ts";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  OpenShellSandboxDriver,
  type OpenShellSandboxDriverOptions,
} from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { loadRepositoryPolicy } from "../../apps/controller/src/composition/repository-credentials/policy.ts";
import type { RepositorySelectionMode } from "../helpers/repository-selection-load.ts";
import { fileURLToPath } from "node:url";
import { createServer } from "node:https";
import {
  installedDriverPackage,
  protectedDriverPackage,
} from "../helpers/protected-driver-package.ts";
import { join } from "node:path";
import test, { afterEach, type TestContext } from "node:test";
import type {
  AgentRevision,
  CredentialProxyDriver,
  EgressInstallation,
  Namespace,
  ProtectedRepositoryGitAuthority,
  ProxyRevisionContext,
  RepositoryRevisionState,
  SandboxHarnessStatusContext,
} from "../../packages/contracts/src/index.ts";
import {
  InstalledDriver,
  DriverSelectionError,
  OpenClawController,
  type PostgresPool,
} from "../../packages/occ/src/index.ts";
import {
  installationControllerOptions,
  loadInstallationConfiguration,
  type InstallationRuntimeDrivers,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installEgressAuthority } from "../../apps/controller/src/composition/egress-authority.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { ProtectedExecutionDriver } from "../../apps/controller/src/drivers/compute/protected-execution-driver.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { routedRevision } from "../helpers/kubernetes-routed-scenarios.mjs";
import { createTlsMaterial } from "../fixtures/repository-credentials/process.ts";
import { harnessTlsFixture } from "../helpers/harness-tls.ts";
import { listen } from "../helpers/listen.ts";

// Every field the OpenShell Git runtime emits reaches the worker log (finding 2244).
afterEach(() => assert.deepEqual(takeUnloggedRuntimeFields(), []));

test("incomplete credential delivery Driver registration is refused before selection", () => {
  // An installed package can return a malformed capability despite the static contract.
  const incomplete = {
    id: "delivery",
    implementation: "openshell",
    capability: "credential_proxy_delivery",
    async deployProxy() {
      return {};
    },
    async configureDeployment() {
      return { credentialProjections: [] };
    },
    async removeDeployment() {},
  } as unknown as CredentialProxyDriver;
  assert.throws(
    () =>
      new InstalledDriver(
        { id: incomplete.id, implementation: incomplete.implementation, configuration: {} },
        { capabilities: { credential_proxy_delivery: incomplete } },
      ),
    /exact selected capability contracts/,
  );
  const controller = new OpenClawController({
    id: "installation",
    name: "installation",
    createdAt: "2026-10-01T00:00:00Z",
  });
  assert.throws(() => controller.registerDriver(incomplete), /exact capability contract/);
  assert.throws(
    () => controller.selectDriver("credential_proxy_delivery", incomplete.id),
    /No registered Driver matches/,
  );
});

test("an external raw Sandbox can define its own capabilities field", async (t) => {
  const id = "raw-sandbox-fixture";
  const { directory } = await installedDriverPackage(t, id, "external-sandbox-driver", ["index"]);
  const base = createInstallationDriverConfiguration();
  const path = join(directory, "installation.json");
  const load = async (credentialService: boolean, legacyProxy = false) => {
    await writeFile(
      path,
      JSON.stringify({
        ...base,
        presets: { includeDefaults: false },
        drivers: {
          ...base.drivers,
          sandbox: { id, package: id, configuration: { malformed: { capabilities: {} } } },
          ...(credentialService && { credential_service: { id: "occ", configuration: {} } }),
          ...(legacyProxy && { credential_proxy: { id, configuration: {} } }),
        },
      }),
    );
    return loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
      packageRoot: directory,
    });
  };

  for (const credentialService of [false, true]) {
    await t.test(
      credentialService ? "with CredentialService" : "without CredentialService",
      async () => {
        const runtime = await load(credentialService);
        assert.ok(runtime);
        const sandbox = runtime.sandboxDriver;
        assert.ok(sandbox && "capabilities" in sandbox);
        assert.equal(sandbox.id, id);
        assert.equal(sandbox.capability, "sandbox");
        assert.deepEqual(sandbox.capabilities, {});
        assert.equal(runtime.credentialDeliveryRegistration, undefined);
      },
    );
  }
  await assert.rejects(load(true, true), {
    name: "DriverSelectionError",
    message: "A Driver registration must provide a capability.",
  });
});

test("an installed delivery-only Driver owns the staged Sandbox without legacy egress", async (t) => {
  const id = "delivery-only-fixture";
  const { directory, entry } = await installedDriverPackage(t, id, "protected-execution-driver", [
    "delivery-only",
  ]);
  const { observations } = (await import(
    join(entry, "delivery-only.mjs")
  )) as typeof import("../fixtures/driver-packages/protected-execution-driver/delivery-only.ts");
  const base = createInstallationDriverConfiguration();
  const path = join(directory, "installation.json");
  const load = async (
    options: {
      credentialService?: boolean;
      legacyProxy?: boolean;
      contract?: "complete" | "missing-method" | "foreign-identity" | "raw-no-cleanup";
    } = {},
  ) => {
    await writeFile(
      path,
      JSON.stringify({
        ...base,
        presets: { includeDefaults: false },
        drivers: {
          ...base.drivers,
          sandbox: { id, package: id, configuration: { contract: options.contract } },
          ...((options.credentialService ?? true) && {
            credential_service: { id: "occ", configuration: {} },
          }),
          ...(options.legacyProxy && { credential_proxy: { id, configuration: {} } }),
        },
      }),
    );
    return (await loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
      packageRoot: directory,
    }))!;
  };

  const api = await load();
  const owner = api.credentialDeliveryRegistration!;
  t.after(() => owner.close());
  assert.equal(api.protectedDriver, undefined);
  assert.equal(api.proxyDriver, undefined);
  const installation = {
    id: "installation",
    name: "installation",
    createdAt: "2026-10-01T00:00:00Z",
  };
  const controller = new OpenClawController(
    installation,
    installationControllerOptions(api.installation),
  );
  installSelectedSandboxDrivers(controller, api);
  const compute = createReadyComputeDriver("namespace-contract-compute");
  controller.registerDriver(compute);
  controller.selectDriver("compute", compute.id);
  await controller.validateBackendConfiguration();
  assert.throws(() => controller.selectedDriver("credential_proxy"), DriverSelectionError);
  assert.equal(
    controller.selectedDriver("credential_proxy_delivery"),
    owner.require("credential_proxy_delivery"),
  );
  // The real controller performs Namespace work through the package registration's owner.
  const namespace: Namespace = {
    id: "staged-namespace",
    name: "staged",
    status: "ready",
    createdAt: installation.createdAt,
  };
  await controller.observeNamespaceLifecycle(namespace, "ready", t.signal, () => {});
  assert.deepEqual(observations.namespaces, [namespace.id]);

  const workerDrivers = await load();
  const endpoint = {
    binary: "/app/bin/model-client",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  // A stored standalone plan carries the API's durable owner, not its process-local object.
  const revision = {
    executionAdmission: { version: 8, mode: "standalone" },
    credentialDeployment: {
      driver: owner.ref,
      proxyDriverId: id,
      networkAccessPolicy: { allowed: [endpoint] },
      bindings: [
        {
          bindingRef: "model",
          sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: "cs_model" },
          consumer: { kind: "model", providerId: "openai" },
          projection: { environment: "OPENAI_API_KEY" },
        },
      ],
      injectionPolicies: [
        {
          bindingRef: "model",
          allowedRequests: [
            {
              presentation: { header: "authorization" },
              ...endpoint,
              requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
            },
          ],
        },
      ],
    },
  } satisfies Pick<AgentRevision, "executionAdmission" | "credentialDeployment">;
  workerDrivers.computeDriver.validateExecutionAdmission!(revision, "stored");
  assert.throws(
    () => workerDrivers.computeDriver.validateExecutionAdmission!(revision, owner),
    /staged credential composition is unavailable/,
  );
  const worker = createControllerWorker({
    mode: "production",
    drivers: workerDrivers,
    pool: {
      async connect() {
        assert.fail("constructing and stopping an unstarted Worker must not open PostgreSQL");
      },
      async query() {
        assert.fail("constructing and stopping an unstarted Worker must not query PostgreSQL");
      },
      async end() {},
    },
    emit: () => {},
  });
  await worker.stop();
  assert.equal(observations.closed, 1, "Worker shutdown closes its selected delivery package");

  await assert.rejects(load({ credentialService: false }), /requires drivers.credential_service/);
  // A requested legacy capability cannot be silently replaced by delivery.
  await assert.rejects(load({ legacyProxy: true }), /no longer supplies the selected capability/);
  await assert.rejects(load({ contract: "missing-method" }), /exact selected capability contracts/);
  await assert.rejects(
    load({ contract: "foreign-identity" }),
    /exact selected capability contracts/,
  );
  assert.equal(observations.closed, 5, "each refused registration closes");
  // Valid nested capabilities cannot rescue a malformed raw Sandbox. Its close also throws.
  await assert.rejects(load({ contract: "raw-no-cleanup" }), {
    message: "drivers.sandbox factory returned an invalid Driver contract.",
  });
  assert.equal(observations.closed, 6);
});

test("one installed Driver owns both protected capabilities, lifecycle and verified release", async (t) => {
  const id = "release-fixture";
  const { directory, entry } = await protectedDriverPackage(t, id);
  const { calls, exchangeProbe, createDriver } = (await import(
    join(entry, "index.mjs")
  )) as typeof import("../fixtures/driver-packages/protected-execution-driver/index.ts");

  let installed: EgressInstallation;
  let trusted = true;
  const { cert, key } = await createTlsMaterial(t);
  const ca = cert.toString("utf8");
  const requestedPaths: string[] = [];
  const peer = createServer({ cert, key }, (req, res) => {
    requestedPaths.push(req.url ?? "");
    assert.equal(req.headers.authorization, "Bearer test-supervisor");
    res.writeHead(trusted ? 200 : 401).end(JSON.stringify(installed));
  });
  const endpoint = "https://127.0.0.1:" + (await listen(t, peer));
  const base = createInstallationDriverConfiguration();
  const configuration = {
    ...base,
    presets: { includeDefaults: false },
    drivers: {
      ...base.drivers,
      sandbox: { id, package: id, configuration: { endpoint, ca } },
      credential_proxy: { id, configuration: {} },
    },
  };
  const path = join(directory, "installation.yaml");
  await writeFile(path, JSON.stringify(configuration));
  const load = () =>
    loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
      packageRoot: directory,
    });
  const api = (await load())!;
  const owner = api.protectedDriver!;
  assert.deepEqual(calls, { validate: 1, create: 1, lifecycle: 0, close: 0 });
  const controller = new OpenClawController({
    id: "installation",
    name: "installation",
    createdAt: "2026-10-01T00:00:00Z",
  });
  // Advertising delivery must not select it for a protected-only installation without CredentialService.
  assert.ok(owner.capabilities.includes("credential_proxy_delivery"));
  assert.equal(api.credentialDeliveryRegistration, undefined);
  const legacyOnly = new InstalledDriver(
    {
      id,
      implementation: owner.ref.implementation,
      configuration: configuration.drivers.sandbox.configuration,
    },
    {
      capabilities: {
        sandbox: owner.require("sandbox"),
        credential_proxy: owner.require("credential_proxy"),
      },
    },
  );
  assert.deepEqual(owner.ref, legacyOnly.ref);
  installSelectedSandboxDrivers(controller, api);
  assert.throws(() => controller.selectedDriver("credential_proxy_delivery"), DriverSelectionError);
  const sandbox = controller.selectedDriver("sandbox");
  const proxy = controller.selectedDriver("credential_proxy");
  assert.equal(sandbox, api.sandboxDriver);
  assert.equal(proxy, api.proxyDriver);
  assert.equal(sandbox.id, proxy.id);
  // A package can bind its authenticated exchange to OCC, without acquiring the controller
  // or the private policy/material ports. This deny-only fixture has no repository sender.
  assert.throws(() => owner.requireRepositoryGitTransport(), /repository.*transport/i);
  const boundTransport = await installEgressAuthority(controller, owner);
  assert.deepEqual(exchangeProbe.decisions, [
    { kind: "refused", error: { kind: "denied", code: "identity" } },
  ]);
  assert.equal(exchangeProbe.rejectsSecondOwner?.(), true);
  await boundTransport!.close();
  assert.equal(exchangeProbe.closed, 1);
  await controller.validateBackendConfiguration();
  assert.throws(
    () => controller.installDriver(owner, ["sandbox", "credential_proxy"]),
    /already registered/,
  );

  const scope = {
    installationId: "installation",
    namespaceId: "ns-fixture",
    agentId: "agent",
    revisionId: "revision",
    servicePrincipalId: "principal",
    executionId: "execution",
  };
  const plan = {
    id: "plan",
    generation: 1,
    execution: scope,
    driver: owner.ref,
    sandboxDriverId: id,
    egressDriverId: id,
    routes: [],
  };
  const admission = {
    executionAdmission: { version: 3, mode: "protected" },
    egressPlan: plan,
  } as const;
  api.computeDriver.validateExecutionAdmission!(admission, owner);
  // A worker loads its own instance, but reads the registration bound by the API admission.
  const worker = (await load())!;
  const check = worker.computeDriver.validateExecutionAdmission!.bind(worker.computeDriver);
  check(admission, "stored");
  // Even an otherwise current registered plan cannot revive draft-only protected v2.
  assert.throws(
    () =>
      check(
        {
          ...admission,
          // @ts-expect-error Exercise a persisted value that the public type excludes.
          executionAdmission: { version: 2, mode: "protected" },
        },
        "stored",
      ),
    /Missing or unsupported durable execution admission/,
  );
  assert.throws(() => check(admission, owner), /exact paired Compute release/);
  assert.throws(
    () =>
      check(
        {
          ...admission,
          egressPlan: { ...plan, driver: { ...owner.ref, configurationId: "a".repeat(64) } },
        },
        "stored",
      ),
    /exact paired Compute release/,
  );
  const { driver: _, ...legacyPlan } = plan;
  const legacy = {
    executionAdmission: { version: 3, mode: "protected" },
    egressPlan: legacyPlan,
  } as const;
  assert.throws(() => check(legacy, worker.protectedDriver), /registration in execution admission/);
  assert.throws(() => check(legacy, "stored"), /registration in execution admission/);
  assert.throws(
    () => check({ ...admission, egressPlan: legacyPlan }, "stored"),
    /registration in execution admission/,
  );

  // Drive the same configure, observe, commit, verify, enrollment and release boundary as Kubernetes.
  assert.throws(
    () =>
      new ProtectedExecutionDriver(
        new InstalledDriver({ ...owner.ref, configuration: {} }, { capabilities: { sandbox } }),
      ),
    /no longer supplies the selected capability/,
  );
  // Capability IDs alone cannot authorize a plan without its registered owner.
  const previous = new InstalledDriver(
    { ...owner.ref, configuration: {} },
    { capabilities: { sandbox, credential_proxy: proxy } },
    { sandbox: sandbox.id, credential_proxy: proxy.id },
  );
  const compatibility = new ProtectedExecutionDriver(previous);
  assert.equal(compatibility.admits(legacy, "stored"), false);
  assert.equal(compatibility.admits(legacy, previous), false);

  const release = new ProtectedExecutionDriver(owner);
  const context = {
    plan,
    signal: t.signal,
    revision: {
      ...routedRevision(api.computeDriver),
      backendId: null,
      ...admission,
    } as AgentRevision,
    namespace: { id: scope.namespaceId } as Namespace,
  };
  const wiring = await release.configure(context);
  installed = {
    plan,
    sandboxId: "sandbox",
    sender: proxy.sourceControl.sender,
    installedAt: new Date().toISOString(),
    enforcement: {
      authorityScope: "execution",
      instanceId: "instance",
      configurationId: "policy-install",
      policyHash: "policy-hash",
      peerKeyId: "fixture-key",
    },
  };
  let committed: EgressInstallation | undefined;
  const custody = {
    recordEgressInstallation: async (value: EgressInstallation) => {
      committed = value;
    },
    currentEgressInstallation: async () => {
      if (!same) {
        installed = { ...installed, sandboxId: "replacement" };
      }
      return committed;
    },
  };
  let same = true;
  let releases = 0;
  const enroll = (prepared = wiring) =>
    release.enroll(
      context,
      prepared,
      custody,
      async () => true,
      async () =>
        ({
          revision: context.revision,
          namespace: context.namespace,
        }) as SandboxHarnessStatusContext,
      (startupId, current) => {
        assert.deepEqual(current, installed);
        releases++;
        return { startupId, sandboxId: current.sandboxId };
      },
    );
  assert.equal(await enroll(), true);
  assert.equal(releases, 1);
  same = false;
  await assert.rejects(enroll(), /exact current committed installation/);
  await assert.rejects(
    enroll({ ...wiring, plan: { ...plan, generation: 2 } }),
    /different protected egress plan/,
  );
  await assert.rejects(
    enroll({ ...wiring, configuration: { routes: ["https://other.invalid"] } }),
    /deny-all release profile/,
  );
  trusted = false;
  await assert.rejects(enroll(), /Unauthenticated fixture supervisor/);
  assert.equal(
    releases,
    1,
    "no release on changed runtime, substituted wiring or unauthenticated peer",
  );

  const compute = createReadyComputeDriver("namespace-contract-compute");
  controller.registerDriver(compute);
  controller.selectDriver("compute", compute.id);
  // Both selected capabilities share one registration's Namespace effects.
  await controller.observeNamespaceLifecycle(
    context.namespace,
    "ready",
    new AbortController().signal,
    () => {},
  );
  assert.equal(calls.lifecycle, 1);

  // Two separate registrations cannot establish a protected Backend, even with the same IDs.
  const split = new OpenClawController(controller.installation);
  for (const view of [sandbox, proxy] as const) {
    split.registerDriver(view);
    split.selectDriver(view.capability, view.id);
  }
  await assert.rejects(split.validateBackendConfiguration(), /same registered Driver/);
  await Promise.all([owner.close(), owner.close()]);
  assert.equal(calls.close, 1);
  await Promise.all([worker.protectedDriver!.close(), worker.protectedDriver!.close()]);
  assert.equal(calls.close, 2);

  // Selecting OCC CredentialService enables the advertised delivery role on the same protected owner,
  // while the protected registration identity remains stable for existing revision admissions.
  Object.assign(configuration.drivers, { credential_service: { id: "occ", configuration: {} } });
  await writeFile(path, JSON.stringify(configuration));
  const withCredentialService = (await load())!;
  const deliveryOwner = withCredentialService.credentialDeliveryRegistration!;
  assert.equal(deliveryOwner, withCredentialService.protectedDriver);
  assert.deepEqual(deliveryOwner.ref, owner.ref);
  const mixed = new OpenClawController(controller.installation);
  installSelectedSandboxDrivers(mixed, withCredentialService);
  assert.equal(mixed.selectedDriver("sandbox"), deliveryOwner.require("sandbox"));
  assert.equal(mixed.selectedDriver("credential_proxy"), deliveryOwner.require("credential_proxy"));
  assert.equal(
    mixed.selectedDriver("credential_proxy_delivery"),
    deliveryOwner.require("credential_proxy_delivery"),
  );
  await mixed.validateBackendConfiguration();

  // A different registered delivery owner cannot replace the Sandbox owner's selected role.
  const foreignDelivery = { ...deliveryOwner.require("credential_proxy_delivery"), id: "foreign" };
  const foreignOwner = new InstalledDriver(
    { id: foreignDelivery.id, implementation: foreignDelivery.implementation, configuration: {} },
    { capabilities: { credential_proxy_delivery: foreignDelivery } },
  );
  mixed.registerDriver(foreignOwner);
  mixed.selectDriver("credential_proxy_delivery", foreignDelivery.id);
  await assert.rejects(mixed.validateBackendConfiguration(), /same registered Driver/);
  await deliveryOwner.close();
  Reflect.deleteProperty(configuration.drivers, "credential_service");

  configuration.drivers.credential_proxy.id = "other-owner";
  await writeFile(path, JSON.stringify(configuration));
  await assert.rejects(load(), /same installed Driver as Sandbox/);
  configuration.drivers.credential_proxy.id = id;
  configuration.drivers.sandbox.configuration.endpoint = endpoint.replace("https:", "http:");
  await writeFile(path, JSON.stringify(configuration));
  await assert.rejects(load(), {
    name: "ConfigurationValidationError",
    error: {
      details: [
        {
          path: "",
          code: "INVALID_VALUE",
          message: "Fixture peer requires a valid TLS configuration.",
        },
      ],
    },
  });
  // Direct factory callers retain their object; deferred TLS reads must use the
  // original validated primitives even after mutation or through changing getters.
  trusted = true;
  const boundEndpoint = `${endpoint}/bound-supervisor`;
  const mutable = { endpoint: boundEndpoint, ca };
  let endpointReads = 0;
  let caReads = 0;
  for (const candidate of [
    mutable,
    {
      get endpoint() {
        return ++endpointReads === 1 ? boundEndpoint : `${endpoint}/changed`;
      },
      get ca() {
        return ++caReads === 1 ? ca : "invalid changed CA";
      },
    },
  ]) {
    const before = { ...calls };
    const registration = createDriver({
      id,
      implementation: "release-fixture",
      configuration: candidate,
    });
    assert.deepEqual(calls, { ...before, create: before.create + 1 });
    mutable.endpoint = `${endpoint}/changed`;
    mutable.ca = "invalid changed CA";
    const proxy = registration.capabilities.credential_proxy;
    assert.ok(proxy);
    const requestsBefore = requestedPaths.length;
    try {
      await proxy.sourceControl.assertAvailable(t.signal);
      assert.deepEqual(requestedPaths.slice(requestsBefore), ["/bound-supervisor"]);
    } finally {
      await registration.close?.();
    }
  }
  assert.equal(endpointReads, 1);
  assert.equal(caReads, 1);

  // Direct construction must refuse unsafe targets without waiting for the first request.
  for (const candidate of [
    { endpoint: "https://remote.invalid/supervisor", ca },
    { endpoint: "https://127.1/supervisor", ca },
    { endpoint: "https://127.0.0.1/allow\\changed", ca },
    { endpoint: "https://\\user@127.0.0.1/supervisor", ca },
    { endpoint: "https://127.0.0.1\t@remote.invalid/supervisor", ca },
    { endpoint: "https://127.0.0.1:65536/supervisor", ca },
    { endpoint, ca: null },
  ]) {
    const invalid = candidate as Parameters<typeof createDriver>[0]["configuration"];
    assert.throws(
      () => createDriver({ id, implementation: id, configuration: invalid }),
      /Fixture peer requires a valid TLS configuration\./,
    );
  }
});

function repositoryDeliveryFixture() {
  const registry = validateGitHubRepositoryRegistry({
    version: 1,
    backendId: "github-primary",
    providerInstanceId: "github-com-primary",
    appId: "12345",
    githubInstallationId: "67890",
    maximumDurationSeconds: 3600,
    allowStandingApprovals: true,
    installationAccess: {
      repositoryRef: "installation",
      namespaces: [
        { namespaceId: "namespace-a", accessMode: "installation", allowStandingApproval: true },
      ],
    },
    repositories: [
      {
        repositoryRef: "application",
        repositoryId: "34567",
        repository: "example/application",
        namespaces: [
          {
            namespaceId: "namespace-a",
            profiles: ["git-write"],
            pushRefAllowlist: ["refs/heads/review/task"],
            transport: "git-and-draft-pr",
            pullRequestBase: "main",
            allowStandingApproval: true,
          },
        ],
      },
    ],
  });
  const binding = resolveGitHubRepositoryBinding(registry, {
    namespaceId: "namespace-a",
    repositoryRef: "application",
    profile: "git-write",
  });
  const repositoryCredentials: RepositoryRevisionState = {
    driver: { id: "repo", implementation: "github" },
    bindings: [binding],
    deadlineWallMs: Date.now() + 600_000,
  };
  const revision = {
    ...routedRevision(
      { id: "compute", implementation: "kubernetes" },
      {
        namespaceId: "namespace-a",
        backendId: null,
        repositoryCredentials,
      },
    ),
    backendId: null,
    repositoryCredentials,
  } satisfies AgentRevision;
  return { registry, revision, binding };
}

test("protected Git resolves repository and installation grants without granting standing approval", async (t) => {
  const { registry, revision, binding } = repositoryDeliveryFixture();
  const directory = await temporaryDirectory(t, "repository-delivery-");
  const registryPath = join(directory, "registry.json");
  await writeFile(registryPath, JSON.stringify(registry), { mode: 0o600 });
  const compose = (sessionDurationSeconds = 600, selectedRegistryPath = registryPath) =>
    loadRepositoryPolicy({
      backend: {
        id: registry.backendId,
        type: "github",
        configuration: { registryPath: selectedRegistryPath },
        drivers: { repo: "repo" },
      },
      selection: {
        id: "repo",
        implementation: "github",
        configuration: { sessionDurationSeconds },
      },
    });
  const access = await compose();
  const resolve = access.resolveRepositoryDelivery;
  assert.deepEqual(
    (
      await access.repositoryPolicy.resolve({
        namespaceId: revision.namespaceId,
        bindings: [{ repositoryRef: "application", profile: "git-write" }],
      })
    ).bindings,
    [binding],
  );
  assert.deepEqual(resolve(revision), {
    binding,
    delivery: { repository: "example/application" },
    repository: {
      pushRef: "refs/heads/review/task",
      draftPullRequest: true,
      pullRequestBase: "main",
    },
  });
  const standing = {
    ...revision,
    repositoryCredentials: {
      ...revision.repositoryCredentials!,
      standingApprovalId: "approval-one",
    },
  };
  assert.deepEqual(resolve(standing), resolve(revision));
  // Composition from a registry that withdrew standing approval keeps the finite grant's
  // identity and refuses the standing revision itself, so the worker's
  // REPOSITORY_STANDING_POLICY_CHANGED recheck is not the only refusal.
  const { allowStandingApprovals: _standing, ...finiteRegistry } = registry;
  await writeFile(registryPath, JSON.stringify(finiteRegistry));
  const finite = await compose();
  assert.deepEqual(finite.resolveRepositoryDelivery(revision), resolve(revision));
  assert.throws(
    () => finite.resolveRepositoryDelivery(standing),
    /Standing repository policy is unavailable/,
  );
  for (const changed of [
    { ...binding, repositoryRef: "other" },
    { ...binding, grant: { ...binding.grant, repositoryId: "99999" } },
    { ...binding, grant: { ...binding.grant, grantId: "different-grant" } },
  ]) {
    assert.throws(
      () =>
        resolve({
          ...revision,
          repositoryCredentials: { ...revision.repositoryCredentials!, bindings: [changed] },
        }),
      /repository-binding-not-authorized|current exact registry grant/,
    );
  }
  const changedRef = validateGitHubRepositoryRegistry({
    ...registry,
    repositories: registry.repositories.map((r) => ({
      ...r,
      namespaces: r.namespaces.map((p) => ({ ...p, pushRefAllowlist: ["refs/heads/other"] })),
    })),
  });
  await writeFile(registryPath, JSON.stringify(changedRef));
  const replacement = await compose();
  assert.throws(
    () => replacement.resolveRepositoryDelivery(revision),
    /current exact registry grant/,
  );
  assert.equal(resolve(revision).repository!.pushRef, "refs/heads/review/task");
  const installation = resolveGitHubRepositoryBinding(registry, {
    namespaceId: "namespace-a",
    repositoryRef: "installation",
    profile: "github-installation",
  });
  assert.deepEqual(
    resolve({
      ...revision,
      repositoryCredentials: { ...revision.repositoryCredentials!, bindings: [installation] },
    }),
    { binding: installation, delivery: { installationId: "67890" } },
  );
});

test("OpenShell registration pairs its capabilities using only a Repo delivery resolver", async (t) => {
  const { registry, revision: seed, binding } = repositoryDeliveryFixture();
  const configuration: OpenShellSandboxDriverOptions = {
    integrationMode: "legacy",
    gateway: {},
    kubernetes: {
      userNamespaces: false,
      serviceAccount: { mode: "gatewayConfigured" },
      sandboxDataMount: { subPath: "workspace", mountPath: "/sandbox/enterprise", readOnly: false },
    },
    policy: {
      process: { runAsUser: "1000", runAsGroup: "1000" },
      networkPolicies: [
        {
          name: "model",
          endpoints: [{ host: "model.example.test", ports: [443] }],
          binaries: [{ path: "/usr/bin/codex" }],
        },
      ],
    },
  };
  const tls = await createTlsMaterial(t);
  const directory = await temporaryDirectory(t, "oce-worker-binding-");
  const certificatePath = join(directory, "listener.pem");
  const issuerPublicKeyPath = join(directory, "issuer.pem");
  const { publicKey } = generateKeyPairSync("ed25519");
  await writeFile(issuerPublicKeyPath, publicKey.export({ type: "spki", format: "pem" }));
  let runtime: OpenShellGitRuntime | undefined;
  const input = {
    sandbox: {
      id: "openshell-sandbox",
      implementation: "openshell",
      configuration: { ...configuration },
    },
    backend: {
      id: "openshell",
      drivers: { sandbox: "openshell-sandbox" },
      client: new OpenShellGateway({ serviceName: "openshell-gateway" }),
    },
    operatorOwnedKubernetesResources: true,
    createSandbox(options, selection) {
      runtime = selection.openShellGit;
      return new OpenShellSandboxDriver(
        options as unknown as OpenShellSandboxDriverOptions,
        selection,
      );
    },
    proxy: {
      id: "openshell-sandbox",
      configuration: {
        middlewareName: "oce-prepared-git",
        repositoryMiddlewareName: "oce-prepared-git",
        authorityScope: "execution",
      },
    },
    repository: {
      resolveDelivery: createGitHubRepositoryDeliveryResolver(registry),
      configuration: {
        registrationName: "oce-prepared-git",
        authority: {
          host: "127.0.0.1",
          port: 0,
          certificatePath,
          privateKeyPath: tls.keyFile,
          issuerPublicKeyPath,
          issuer: "registration-fixture",
          audience: "registration-fixture",
          keyId: "fixture",
        },
      },
    },
  } satisfies Parameters<typeof createOpenShellCapabilities>[0];
  const capabilities = createOpenShellCapabilities(input);
  t.after(() => capabilities.close());
  assert.ok(runtime);
  assert.ok(capabilities.sandbox.repositoryAccess);
  assert.ok(capabilities.proxy?.bindRepositoryGit);
  assert.ok(capabilities.repositoryTransport);
  const authority = { online: {} } as ProtectedRepositoryGitAuthority;
  await assert.rejects(runtime.bindRepositoryGit(authority), /requires its selected route store/);
  const registration = {
    capabilities: { sandbox: capabilities.sandbox, credential_proxy: capabilities.proxy },
  };
  const selected = new InstalledDriver(input.sandbox, registration);
  const drivers = {
    protectedDriver: selected,
    repositoryGitDriver: selected,
    repositoryTransport: capabilities.repositoryTransport,
  } as InstallationRuntimeDrivers;
  const saved = (
    signal: AbortSignal,
    owner: InstalledDriver,
    version: 5 | 6,
    repositoryGit: RepositoryRevisionState,
    authorization: "online-request" | "request-hook-observed",
  ): ProxyRevisionContext => {
    const plan = {
      id: "saved-repository-plan",
      generation: 1,
      driver: owner.ref,
      sandboxDriverId: input.sandbox.id,
      egressDriverId: input.proxy.id,
      execution: {
        installationId: "installation",
        namespaceId: seed.namespaceId,
        agentId: seed.agentId,
        revisionId: seed.id,
        servicePrincipalId: seed.servicePrincipalId,
        executionId: "a".repeat(32),
      },
      routes: [],
      repositoryGit,
      repositoryGitAuthorization: authorization,
    };
    const revision: AgentRevision = {
      ...seed,
      repositoryCredentials: repositoryGit,
      executionAdmission: { version, mode: "protected" },
      egressPlan: plan,
    };
    return {
      revision,
      plan,
      namespace: { id: seed.namespaceId } as Namespace,
      signal,
    };
  };
  const emptyPool = () =>
    ({
      connect: t.mock.fn(async () => ({
        query: async () => ({ rows: [], rowCount: 0 }),
        release() {},
      })),
      end: async () => {},
    }) satisfies PostgresPool;
  const pool = emptyPool();
  const { repositoryGitDriver: _repositoryGitDriver, ...withoutDriver } = drivers;
  for (const [selection, availableAuthority] of [
    [{ ...drivers, protectedDriver: new InstalledDriver(input.sandbox, registration) }, authority],
    [withoutDriver, authority],
    [drivers, undefined],
  ] as const) {
    await assert.rejects(
      bindRepositoryGitTransport(selection, availableAuthority, pool),
      /selected Driver/,
    );
  }
  await assert.rejects(
    // @ts-expect-error Deliberately exercise a malformed runtime call.
    capabilities.repositoryTransport.bind(undefined, pool),
    /selected Driver/,
  );
  // Both callers use the same dependencies. Only the first reads the pending listener config.
  const first = bindRepositoryGitTransport(drivers, authority, pool);
  const second = bindRepositoryGitTransport(drivers, authority, pool);
  await Promise.all([
    assert.rejects(first, { code: "ENOENT" }),
    assert.rejects(second, /already started or stopped/),
  ]);

  // Finishing setup allows a retry on this instance. Closing its binding is terminal.
  await writeFile(certificatePath, tls.cert);
  const firstEmit = t.mock.fn();
  const secondEmit = t.mock.fn();
  const secondPool = emptyPool();
  const active = await bindRepositoryGitTransport(drivers, authority, pool, firstEmit);
  assert.ok(active);
  await assert.rejects(
    bindRepositoryGitTransport(drivers, authority, secondPool, secondEmit),
    /already started or stopped/,
  );

  // An unknown route still reports its denial to the worker that started the listener.
  const identity = {
    sandboxId: "fixture-sandbox",
    bindingId: "fixture-binding",
    requestId: "fixture-request",
    workspace: "fixture-workspace",
  };
  assert.equal(await runtime.lookup(identity, t.signal), undefined);
  assert.equal(firstEmit.mock.callCount(), 1);
  assert.deepEqual(firstEmit.mock.calls[0]!.arguments[0], {
    event: "worker.openshell-git-denied",
    reason: "no_binding",
    sandboxId: identity.sandboxId,
    requestId: identity.requestId,
  });
  assert.equal(secondEmit.mock.callCount(), 0);

  // With no persisted evidence, the original pool answers the standing restart check.
  const standing = saved(
    t.signal,
    selected,
    5,
    {
      ...seed.repositoryCredentials!,
      standingApprovalId: "fixture-approval",
    },
    "online-request",
  );
  assert.equal(pool.connect.mock.callCount(), 0);
  assert.equal(
    await capabilities.sandbox.repositoryAccess.repositoryWorkerRestartDisposition!({
      ...standing,
      kubernetes: undefined,
    }),
    "unknown",
  );
  assert.equal(pool.connect.mock.callCount(), 1);
  assert.equal(secondPool.connect.mock.callCount(), 0);
  await active.close();
  await assert.rejects(
    bindRepositoryGitTransport(drivers, authority, pool),
    /already started or stopped/,
  );

  // Reject the unsupported helper path before constructing any Sandbox or Git runtime.
  const construct = t.mock.fn(input.createSandbox);
  const { proxy: _proxy, repository, ...bareInput } = input;
  assert.throws(
    () => createOpenShellCapabilities({ ...bareInput, repository, createSandbox: construct }),
    /protected.*proxy/i,
  );
  assert.equal(construct.mock.callCount(), 0);
  const bare = createOpenShellCapabilities(bareInput);
  t.after(() => bare.close());
  assert.equal(bare.sandbox.id, input.sandbox.id);
  assert.equal(bare.repositoryTransport, undefined);
  assert.equal(bare.sandbox.repositoryAccess, undefined);

  await t.test(
    "bundled saved-plan startup/retry rechecks installation authorization before preparation",
    async (t) => {
      const installation = resolveGitHubRepositoryBinding(registry, {
        namespaceId: seed.namespaceId,
        repositoryRef: "installation",
        profile: "github-installation",
      });
      for (const optIn of [false, true]) {
        await t.test(optIn ? "observed-hook opt-in" : "no preview opt-in", async (t) => {
          const calls = { discovery: 0 };
          const gatewayClient = new (class extends GrpcOpenShellGatewayClient {
            override async getGatewayInfo() {
              calls.discovery++;
              return {
                gateway_version: "0.1.7",
                extensions: [
                  {
                    configured_name: "oce-prepared-git",
                    kind: 4,
                    protocol_major: 1,
                  },
                ],
              };
            }
          })({ endpoint: "http://127.0.0.1:1" });
          const bundled = createOpenShellCapabilities({
            ...input,
            backend: {
              ...input.backend,
              client: new OpenShellGateway({ serviceName: "openshell-gateway" }, { gatewayClient }),
            },
            createSandbox: (_options, selection) =>
              new OpenShellSandboxDriver(configuration, selection),
            proxy: {
              ...input.proxy,
              configuration: {
                ...input.proxy.configuration,
                ...(optIn ? { observedHookPreviewWorkspace: "preview-1" } : {}),
              },
            },
          });
          t.after(() => bundled.close());
          assert.ok(bundled.proxy instanceof OpenShellLegacyEgressProxyDriver);
          const owner = new InstalledDriver(input.sandbox, {
            capabilities: { sandbox: bundled.sandbox, credential_proxy: bundled.proxy },
          });
          const release = new ProtectedExecutionDriver(owner);
          // No replacement implementation: this spy calls the actual bundled preparer.
          const prepare = t.mock.method(bundled.proxy, "configureRevision");
          const legacy = saved(
            t.signal,
            owner,
            5,
            { ...seed.repositoryCredentials!, bindings: [installation] },
            "online-request",
          );
          assert.equal(release.admits(legacy.revision, "stored"), true);
          // Kubernetes uses this same call for saved-plan startup and subsequent retries.
          // Repeating it does not model Worker persistence or migrate the saved revision.
          for (let attempt = 0; attempt < 2; attempt++) {
            const before = calls.discovery;
            await assert.rejects(
              release.configure(legacy),
              optIn
                ? {
                    name: "DependencyUnavailableError",
                    message:
                      "The protected Driver no longer supports GitHub installation access or its admitted sender guarantee.",
                  }
                : {
                    name: "CredentialProxyAdmissionError",
                  },
            );
            assert.equal(calls.discovery - before, optIn ? 1 : 0);
            assert.equal(prepare.mock.callCount(), 0);
            assert.equal(legacy.revision.executionAdmission.version, 5);
            assert.equal(legacy.plan.repositoryGitAuthorization, "online-request");
          }
          const controls = [
            saved(
              t.signal,
              owner,
              5,
              { ...seed.repositoryCredentials!, bindings: [binding] },
              "online-request",
            ),
          ];
          if (optIn) {
            const current = saved(
              t.signal,
              owner,
              6,
              { ...seed.repositoryCredentials!, bindings: [installation] },
              "request-hook-observed",
            );
            assert.deepEqual(current.plan.repositoryGit, legacy.plan.repositoryGit);
            assert.deepEqual(current.plan.execution, legacy.plan.execution);
            controls.push(current);
          }
          for (const context of controls) {
            assert.equal(release.admits(context.revision, "stored"), true);
            const before = calls.discovery;
            const preparedBefore = prepare.mock.callCount();
            const wiring = await release.configure(context);
            assert.deepEqual(wiring.plan, context.plan);
            assert.equal(prepare.mock.callCount(), preparedBefore + 1);
            assert.equal(calls.discovery - before, 2);
          }
        });
      }
    },
  );
});

/** A protected repository Installation whose Sandbox and Credential Proxy select the package `id`. */
async function repositoryDeliveryInstallation(t: TestContext, directory: string, id: string) {
  const { cert } = await harnessTlsFixture(t);
  const certFile = join(directory, "peer.pem");
  await writeFile(certFile, cert);
  const registryPath = join(directory, "registry.json");
  const { registry } = repositoryDeliveryFixture();
  await writeFile(registryPath, JSON.stringify(registry), { mode: 0o600 });
  const base = createInstallationDriverConfiguration();
  const configuration = {
    ...base,
    presets: { includeDefaults: false },
    backend: [
      {
        id: registry.backendId,
        type: "github",
        configuration: { registryPath },
        drivers: { repo: "repo" },
      },
    ],
    repository: {
      id: "repo",
      configuration: { sessionDurationSeconds: 600 },
      preparedGitHub: {
        custodyKeyPath: join(directory, "custody"),
        privateKeyPath: join(directory, "signer"),
      },
    },
    drivers: {
      ...base.drivers,
      sandbox: {
        id,
        package: id,
        configuration: {
          origin: "https://127.0.0.1:41001",
          peerOrigin: "https://127.0.0.1:41002",
          capabilityOrigin: "https://127.0.0.1:41003",
          certFile,
          releaseKey: "fixture-release-key",
        },
      },
      credential_proxy: { id, configuration: {} },
    },
  };
  return { base, certFile, configuration, registry, registryPath };
}

test("repository scope changes invalidate the external Driver identity while a reload preserves it", async (t) => {
  const id = "repository-delivery-fixture";
  const { directory } = await protectedDriverPackage(t, id, "repository-git");
  const { base, certFile, configuration, registry, registryPath } =
    await repositoryDeliveryInstallation(t, directory, id);
  const path = join(directory, "installation.json");
  await writeFile(path, JSON.stringify(configuration));
  const load = async () => {
    const runtime = (await loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
      packageRoot: directory,
    }))!;
    t.after(() => runtime.protectedDriver!.close());
    return runtime;
  };
  const original = await load();
  const reloaded = await load();
  assert.deepEqual(reloaded.protectedDriver!.ref, original.protectedDriver!.ref);
  // A fresh process observes resolution before the installation loader can warm its module cache.
  const modes: Record<RepositorySelectionMode, object> = {
    none: base,
    protected: configuration,
    native: {
      ...configuration,
      repository: {
        ...configuration.repository,
        nativeSender: { controlSocket: "/unselected/control.sock", publicCaPath: certFile },
      },
      drivers: {
        ...base.drivers,
        compute: {
          ...base.drivers.compute,
          configuration: {
            ...base.drivers.compute.configuration,
            network: {
              ...base.drivers.compute.configuration.network,
              repositoryCredentials: {
                namespace: "occ-system",
                podLabels: { app: "repository" },
                port: 8443,
              },
            },
          },
        },
      },
    },
  };
  for (const mode of ["protected", "native"] as const) {
    await t.test(`${mode} validates policy at the production installation entry`, async () => {
      const selectedPath = join(directory, `${mode}-policy.json`);
      const loadPolicy = async (
        policyConfiguration: object,
        selectedRegistryPath = registryPath,
        ownerId = "repo",
        controlSocket = "/unselected/control.sock",
      ) => {
        await writeFile(
          selectedPath,
          JSON.stringify({
            ...modes[mode],
            repository: {
              ...configuration.repository,
              ...(mode === "native"
                ? {
                    nativeSender: {
                      controlSocket,
                      publicCaPath: certFile,
                    },
                  }
                : {}),
              configuration: policyConfiguration,
            },
            backend: [
              {
                ...configuration.backend[0],
                configuration: { registryPath: selectedRegistryPath },
                drivers: { repo: ownerId },
              },
            ],
          }),
        );
        return loadInstallationConfiguration({
          mode: "production",
          environment: { OCC_CONFIG_PATH: selectedPath },
          packageRoot: directory,
        });
      };
      const inaccessible = join(registryPath, "inaccessible");
      // The same inaccessible registry distinguishes policy refusal from a read failure.
      for (const sessionDurationSeconds of [
        undefined,
        "600",
        null,
        0,
        1.5,
        Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1,
      ]) {
        await assert.rejects(loadPolicy({ sessionDurationSeconds }, inaccessible), {
          name: "ConfigurationValidationError",
        });
      }
      await assert.rejects(loadPolicy({ sessionDurationSeconds: 601 }, inaccessible), {
        code: "ENOTDIR",
      });
      await assert.rejects(
        loadPolicy({ sessionDurationSeconds: 601 }, inaccessible, "other-repo"),
        /must match the selected repository.id/,
      );
      await assert.rejects(
        loadPolicy({ sessionDurationSeconds: registry.maximumDurationSeconds + 1 }),
        /Repository credential session duration exceeds the registry policy/,
      );
      if (mode === "native") {
        // The native transport rejects overlong socket bytes before it reads the registry.
        await assert.rejects(
          loadPolicy({ sessionDurationSeconds: 601 }, inaccessible, "repo", `/${"é".repeat(60)}`),
          { name: "ConfigurationValidationError" },
        );
      }
      const runtime = (await loadPolicy({ sessionDurationSeconds: 601 }))!;
      t.after(() => runtime.protectedDriver?.close());
      const admission = runtime.repositoryAdmission;
      assert.ok(admission);
      assert.equal(admission.policyMode, "built-in");
      assert.equal(admission.backendId, registry.backendId);
      assert.equal(admission.policy.id, "repo");
      assert.equal(Object.hasOwn(runtime, "repositoryPolicy"), false);
      const binding = admission.policy.resolveBindings({
        namespaceId: "namespace-a",
        bindings: [{ repositoryRef: "application", profile: "git-write" }],
      });
      assert.equal(binding.sessionDurationSeconds, 601);
      assert.equal(runtime.repositoryOwner!.driverId, "repo");
      assert.equal(runtime.repositoryOwner!.backendId, registry.backendId);
      if (mode === "native") {
        assert.equal(runtime.repositoryOwner!.controlSocket, "/unselected/control.sock");
        assert.ok(runtime.nativeRepositorySender);
      }
    });
  }
  const helper = fileURLToPath(new URL("../helpers/repository-selection-load.ts", import.meta.url));
  for (const [mode, value] of Object.entries(modes)) {
    const selectedPath = join(directory, `${mode}.json`);
    await writeFile(selectedPath, JSON.stringify(value));
    const child = spawnSync(process.execPath, [helper, mode, selectedPath, directory], {
      encoding: "utf8",
      timeout: 30_000,
      env: { NODE_ENV: "production" },
    });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  }
  const binding = original.repositoryAdmission!.policy.resolveBindings({
    namespaceId: "namespace-a",
    bindings: [{ repositoryRef: "application", profile: "git-write" }],
  });
  const seed = repositoryDeliveryFixture().revision;
  const plan: AgentRevision = {
    ...seed,
    executionAdmission: { version: 4, mode: "protected" },
    egressPlan: {
      id: "repository-plan",
      generation: 1,
      execution: {
        installationId: "installation",
        namespaceId: seed.namespaceId,
        agentId: seed.agentId,
        servicePrincipalId: seed.servicePrincipalId,
        revisionId: seed.id,
        executionId: "a".repeat(32),
      },
      driver: original.protectedDriver!.ref,
      sandboxDriverId: id,
      egressDriverId: id,
      repositoryGit: seed.repositoryCredentials!,
      routes: [],
    },
  };
  const admits = (runtime: typeof original) =>
    new ProtectedExecutionDriver(runtime.protectedDriver!).admits(plan, "stored");
  assert.equal(admits(reloaded), true);
  // Every variant changes authority while retaining the same configured paths and package.
  const variants = [
    { ...registry, maximumDurationSeconds: 7200 },
    { ...registry, allowStandingApprovals: undefined },
    { ...registry, githubInstallationId: "67891" },
    {
      ...registry,
      repositories: registry.repositories.map((repo) => ({
        ...repo,
        namespaces: repo.namespaces.map((policy) => ({
          ...policy,
          pushRefAllowlist: ["refs/heads/other"],
        })),
      })),
    },
    {
      ...registry,
      repositories: registry.repositories.map((repo) => ({ ...repo, repository: "example/other" })),
    },
    {
      ...registry,
      installationAccess: {
        ...registry.installationAccess!,
        namespaces: [{ namespaceId: "other-namespace", accessMode: "installation" }],
      },
    },
  ];
  for (const changed of variants) {
    await writeFile(registryPath, JSON.stringify(changed));
    const replacement = await load();
    assert.notDeepEqual(replacement.protectedDriver!.ref, original.protectedDriver!.ref);
    assert.equal(admits(replacement), false, "changed authority cannot claim an earlier admission");
  }
  await writeFile(
    registryPath,
    JSON.stringify(Object.fromEntries(Object.entries(registry).reverse())),
  );
  const reordered = await load();
  assert.deepEqual(reordered.protectedDriver!.ref, original.protectedDriver!.ref);
  assert.deepEqual(
    reordered.repositoryAdmission!.policy.resolveBindings({
      namespaceId: "namespace-a",
      bindings: [{ repositoryRef: "application", profile: "git-write" }],
    }),
    binding,
  );
});

test("the loader closes an installed registration that later composition refuses", async (t) => {
  const id = "refused-repository-fixture";
  const { directory, entry } = await protectedDriverPackage(t, id, "repository-git");
  // Each case drops one method from the complete sender and observes the registration's close.
  await writeFile(
    join(entry, "refusing.mjs"),
    [
      'import { createDriver as createRepositoryDriver } from "./repository-git.mjs";',
      'export * from "./repository-git.mjs";',
      'export const probe = { omit: "", failClose: false, closes: 0 };',
      "export function createDriver(options) {",
      "  const { sandbox, credential_proxy } = createRepositoryDriver(options).capabilities;",
      "  const { [probe.omit]: _sandbox, ...kept } = sandbox;",
      "  const { [probe.omit]: _proxy, ...proxy } = credential_proxy;",
      "  return {",
      "    capabilities: { sandbox: kept, credential_proxy: proxy },",
      "    close() {",
      "      probe.closes++;",
      '      if (probe.failClose) throw new Error("close failed");',
      "    },",
      "  };",
      "}",
    ].join("\n"),
  );
  await writeFile(
    join(entry, "package.json"),
    JSON.stringify({ name: id, version: "1.0.0", exports: "./refusing.mjs" }),
  );
  const { probe } = (await import(join(entry, "refusing.mjs"))) as {
    probe: { omit: string; failClose: boolean; closes: number };
  };
  const { configuration } = await repositoryDeliveryInstallation(t, directory, id);
  const path = join(directory, "installation.json");
  await writeFile(path, JSON.stringify(configuration));
  const load = () =>
    loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
      packageRoot: directory,
    });
  const enrollment = {
    name: "DependencyUnavailableError",
    message: "Protected execution requires the Sandbox enrollment contract.",
  };
  // The package passes the factory; Kubernetes Compute then refuses a Sandbox without enrollment.
  probe.omit = "enrollHarness";
  await assert.rejects(load(), enrollment);
  assert.equal(probe.closes, 1, "the refused registration is closed once");
  probe.failClose = true;
  await assert.rejects(load(), enrollment, "a failing close keeps the original refusal");
  assert.equal(probe.closes, 2);
  probe.failClose = false;
  // The repository Git transport check after the factory closes it too.
  probe.omit = "repositoryAccess";
  await assert.rejects(load(), {
    name: "DriverSelectionError",
    message:
      "Protected repository Git requires the selected Driver's Sandbox access and Credential Proxy transport.",
  });
  assert.equal(probe.closes, 3);
  // A complete registration stays open for its caller, which closes it once.
  probe.omit = "";
  const runtime = (await load())!;
  assert.equal(probe.closes, 3);
  await Promise.all([runtime.protectedDriver!.close(), runtime.protectedDriver!.close()]);
  assert.equal(probe.closes, 4);
});
