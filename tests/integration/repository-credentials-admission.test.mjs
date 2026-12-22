import { modelAdmission } from "./sandbox-driver-installation-fixture.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { repositoryAccessSelections } from "../../packages/contracts/src/index.ts";
import { fixtureRelease } from "../helpers/inspected-workspace-release.ts";
import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  registerRepositoryAccessUpdateCases,
  registerRepositoryAdmissionCases,
  registerRepositoryOptionCases,
} from "./repository-credentials-agent-access-cases.ts";
import { registerRepositoryCredentialsDeploymentAdmissionCases } from "./repository-credentials-deployment-admission-cases.ts";
import { createFastifyApp } from "../../apps/controller/src/index.ts";
import {
  installationControllerOptions,
  loadInstallationConfiguration,
} from "../../apps/controller/src/composition/installation-config.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { SshComputeDriver } from "../../apps/controller/src/drivers/compute/ssh/index.ts";
import { GiteaRepositoryDriver } from "../../apps/controller/src/drivers/repo/gitea/index.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { reconcileSandboxPolicy } from "../../apps/controller/src/worker/sandbox-policy.ts";
import { validateGitHubRepositoryRegistry } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import { NativeIAMDriver } from "../../packages/iam/src/index.ts";
import {
  InMemoryPlatformState,
  DriverConfigurationRegistry,
  OpenClawController,
  SandboxNetworkPolicyConflictError,
  SandboxRevisionUnsupportedError,
} from "../../packages/occ/src/index.ts";
import {
  createAuthenticatedControllerRequest,
  createTestAuthPrincipal,
} from "../helpers/auth-session.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { ensureStaticTokenService } from "../helpers/static-token-service.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import { grantRole } from "../helpers/iam-grants.ts";
import {
  DEPENDENCY_UNAVAILABLE,
  REPOSITORY_SELECTION_NOT_APPROVED,
} from "../helpers/refusal-text.mjs";

const driverId = "repository-credentials";
const backendId = "repository-provider";
const selection = [{ repositoryRef: "project", profile: "git-write" }];

/**
 * @typedef {ReturnType<typeof createFastifyApp>} AdmissionApp
 * @typedef {(method: string, path: string, payload?: unknown) =>
 *   Promise<{status: number, [field: string]: unknown}>} AdmissionRequest
 */

const sandboxRegistration = (driverId) => ({
  capability: "sandbox",
  driverId,
  implementation: "openshell",
  definition: OpenShellSandboxDriver,
});

function repositorySandbox(registry, id = "repository-admission-openshell", userNamespaces) {
  return new ManagedOpenShellSandbox(
    {
      gateway: {},
      kubernetes: {
        ...(userNamespaces === undefined ? {} : { userNamespaces }),
        serviceAccount: { mode: "gatewayConfigured" },
        sandboxDataMount: {
          subPath: "workspace",
          mountPath: "/sandbox/oce/workspace",
          readOnly: false,
        },
      },
      policy: {
        process: { runAsUser: "1000", runAsGroup: "1000" },
        networkPolicies: [
          {
            name: "model",
            binaries: [{ path: "/usr/bin/codex" }],
            endpoints: [{ host: "api.openai.com", ports: [443] }],
          },
        ],
      },
    },
    {
      id,
      implementation: "openshell",
      backend: {
        id: "openshell",
        drivers: { sandbox: id },
        client: new OpenShellGateway({ serviceName: "openshell-gateway" }),
      },
    },
  );
}

function kubernetesCompute(Driver = KubernetesComputeDriver, selection = {}, inspected = false) {
  const resources = {
    requests: { cpu: "100m", memory: "64Mi" },
    limits: { cpu: "250m", memory: "128Mi" },
  };
  const compute = new Driver(
    {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "controller",
        envoyNamespace: "envoy",
      },
      authentication: { mode: "inCluster" },
      images: inspected
        ? { ...fixtureRelease, requireImmutableDigest: true }
        : { gateway: "gateway:local", agent: "agent:local", requireImmutableDigest: false },
      resources: {
        gateway: resources,
        agent: resources,
        namespace: { quota: { pods: "10" }, containerDefaults: resources },
      },
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        gatewayNodeSelector: { "oce-role": "control" },
      },
      network: {
        ...(inspected && { pluginStatusProxySourceCidrs: ["127.0.0.1/32"] }),
        dns: { namespace: "kube-system", podLabels: { app: "dns" } },
        gatewayPort: 8080,
        gatewayTrustedProxyCidrs: ["127.0.0.1/32"],
        repositoryCredentials: {
          namespace: "controller",
          podLabels: { app: "worker" },
          port: 8443,
        },
      },
      servicePrincipalCredentials: { mode: "disabled" },
    },
    { nodeEnrollment: {}, ...selection },
  );
  // Repository admission has no cluster; its transport credential prerequisite is satisfied.
  compute.getAgentRuntimeCredentialStatus = async () => ({ transportConfigured: true });
  return compute;
}

function sshCompute() {
  return new SshComputeDriver({
    ssh: { identityFile: "/tmp/admission-key", knownHostsFile: "/tmp/admission-hosts" },
    hosts: { repositories: { address: "127.0.0.1", user: "root" } },
    runtime: {
      nodePath: "/usr/bin/node",
      openclawPath: "/opt/openclaw/index.js",
      user: "openclaw",
      root: "/var/lib/admission-runtime",
    },
    network: { gatewayPortRange: { start: 18800, end: 18899 } },
  });
}

/**
 * @param {string} namespaceId
 * @param {readonly string[]} extraRepositories
 * @returns {import("../../apps/controller/src/drivers/repo/github/access/registry.ts").GitHubRepositoryRegistry}
 */
function registryFor(namespaceId, extraRepositories = [], installationAccess = false) {
  return {
    ...(installationAccess && {
      installationAccess: {
        repositoryRef: "installation",
        namespaces: [{ namespaceId, accessMode: "installation" }],
      },
    }),
    version: 1,
    backendId,
    providerInstanceId: "github-admission",
    appId: "123",
    githubInstallationId: "456",
    maximumDurationSeconds: 3600,
    repositories: [
      {
        repositoryRef: "project",
        repositoryId: "789",
        repository: "example/project",
        namespaces: [{ namespaceId, profiles: ["git-read", "git-write", "git-full"] }],
      },
      {
        repositoryRef: "foreign-project",
        repositoryId: "790",
        repository: "example/foreign-project",
        namespaces: [{ namespaceId: `ns_${randomUUID()}`, profiles: ["git-read", "git-write"] }],
      },
      ...extraRepositories.map((repositoryRef, index) => ({
        repositoryRef,
        repositoryId: String(800 + index),
        repository: `example/${repositoryRef}`,
        namespaces: [{ namespaceId, profiles: ["git-read", "git-write", "git-full"] }],
      })),
    ],
  };
}

function repositoryDriver(registry, Driver = GitHubRepositoryPolicy) {
  // Admission must complete without contacting the service or obtaining credentials.
  return new Driver(
    {
      driverId,
      backendId,
    },
    validateGitHubRepositoryRegistry(registry, backendId),
    { sessionDurationSeconds: 600 },
  );
}

/** @param {import("node:test").TestContext} t */
async function fixture(
  t,
  {
    inspected = false,
    compute = kubernetesCompute(),
    repositories = true,
    harness = "openclaw",
    configurationDriver = createTestConfigurationDriver(),
    controllerOptions = {},
    extraRepositories = [],
    installationAccess = false,
    repositoryAdmission,
    configureRegistry,
    registeredSourceRegistry,
  } = {},
) {
  const installation = {
    id: `ins_${randomUUID()}`,
    name: "Repository admission",
    createdAt: new Date().toISOString(),
  };
  const auth = await createTestAuthPrincipal({ installationId: installation.id });
  const iamState = {
    identities: [auth.seed.principal],
    groups: [],
    memberships: [],
    roles: [...auth.seed.roles],
    bindings: [...auth.seed.bindings],
    restrictions: [],
  };
  const auditSink = new InMemoryAuditSink();
  const state = new InMemoryPlatformState({ auditSink });
  let remainingIAMReads = Infinity;
  const iam = new NativeIAMDriver({
    async loadNativeIAMState() {
      if (remainingIAMReads === 0) {
        throw new Error("IAM policy storage is unavailable.");
      }
      remainingIAMReads -= 1;
      return iamState;
    },
  });
  const secretDriver = createTestSecretDriver();
  const storeIdentity = randomUUID();
  const backends = repositories
    ? [
        {
          id: backendId,
          type: registeredSourceRegistry ? "gitea" : "github",
          configuration: { registryPath: "/unused/repository-admission/registry.json" },
          drivers: { repo: driverId },
        },
      ]
    : [];

  /**
   * @param {import("../../apps/controller/src/drivers/repo/github/access/registry.ts").GitHubRepositoryRegistry} [registry]
   * @param {typeof GitHubRepositoryPolicy} [Driver]
   */
  async function compose(registry, Driver) {
    const options = {
      gatewayStartupSourceDelivery: (selected, tokens) =>
        selected === compute && tokens.implementation === "occ/token-service",
      state,
      backends,
      ...controllerOptions,
    };
    const repository =
      registry === undefined
        ? undefined
        : registeredSourceRegistry
          ? new GiteaRepositoryDriver({ driverId, backendId }, registeredSourceRegistry(registry), {
              sessionDurationSeconds: 600,
            })
          : repositoryDriver(registry, Driver);
    const controller =
      repositoryAdmission !== undefined && repository !== undefined
        ? OpenClawController.forInstallation(installation, options, {
            policy: repository,
            backendId,
            ...(repositoryAdmission === "built-in" && { policyMode: "built-in" }),
          })
        : new OpenClawController(installation, options);
    await controller.initializeSandboxNetworkPolicyCeiling(auth.seed.principal.id);
    for (const driver of [iam, compute, configurationDriver, secretDriver]) {
      controller.registerDriver(driver);
      controller.selectDriver(driver.capability, driver.id);
    }
    await ensureStaticTokenService(controller, state, storeIdentity);
    if (repository !== undefined && repositoryAdmission !== "built-in") {
      controller.registerDriver(repository);
      controller.selectDriver(repository.capability, repository.id);
    }
    if (registry !== undefined || !repositories) {
      await controller.validateBackendConfiguration();
    }
    const app = createFastifyApp({
      controller,
      backendSummaries: backends,
      iamDriver: iam,
      resolveHarness: resolveApprovedHarness,
      auditSink,
      auth: auth.auth,
      development: {
        enabled: true,
        installationId: installation.id,
        browserOrigin: "https://console.oce.localhost",
      },
    });
    t.after(() => app.close());
    /** @type {AdmissionRequest} */
    const request = await createAuthenticatedControllerRequest(app, auth);
    return { controller, request, app, repository };
  }

  const initial = await compose();
  const namespaceResponse = await initial.request("POST", "/namespaces", { name: "repositories" });
  assert.equal(namespaceResponse.status, 201, JSON.stringify(namespaceResponse));
  const namespace = namespaceResponse.data;
  const native = createHarnessConfiguration(harness, "gpt-5.1");
  if (!inspected) {
    delete native.gateway.auth;
  }
  const configurationResponse = await initial.request(
    "POST",
    `/namespaces/${namespace.id}/configurations`,
    { kind: "agent", values: native },
  );
  assert.equal(configurationResponse.status, 201, JSON.stringify(configurationResponse));
  const configuration = configurationResponse.data;
  const defaultRegistry = registryFor(namespace.id, extraRepositories, installationAccess);
  const registry =
    configureRegistry === undefined ? defaultRegistry : configureRegistry(defaultRegistry);
  const composed = repositories ? await compose(registry) : initial;
  const collection = `/namespaces/${namespace.id}/agents`;

  /** @param {Partial<import("../../packages/contracts/src/index.ts").CreateAgentBody>} fields */
  async function createAgent(fields = {}) {
    const response = await composed.request("POST", collection, {
      name: `Repository Agent ${randomUUID()}`,
      configurationId: configuration.id,
      ...fields,
    });
    assert.equal(response.status, 201, JSON.stringify(response));
    return response.data;
  }

  /** @param {Pick<import("../../packages/contracts/src/index.ts").AgentWire, "id" | "harnessAuth">} agent */
  async function prepareDeployment(agent) {
    // Readiness is a prerequisite here; no Kubernetes/SSH provisioning is claimed.
    await state.transact((unit) =>
      unit.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
    );
    if (agent.harnessAuth?.method === "runtime") {
      return;
    }
    const source = await composed.request(
      "POST",
      `/namespaces/${namespace.id}/credential-sources`,
      {
        name: `model-${agent.id}`,
        type: "static",
        config: { provider_preset: "openai" },
        secret: "synthetic-admission-model-key",
      },
    );
    assert.equal(source.status, 201, JSON.stringify(source));
    const internal = await composed.controller.getAgent(
      auth.seed.principal.id,
      namespace.id,
      agent.id,
    );
    const roleId = `model-${agent.id}`;
    iamState.identities.push({
      kind: "service_principal",
      id: internal.servicePrincipalId,
      namespaceId: namespace.id,
    });
    grantRole(iamState, internal.servicePrincipalId, {
      id: roleId,
      namespaceId: namespace.id,
      permissions: { credential_source: ["operate"] },
      resource: { kind: "credential_source", id: source.data.id },
    });
    const updated = await composed.request("PATCH", `${collection}/${agent.id}`, {
      configurationId: configuration.id,
      harnessAuth: { method: "credential_source", sourceId: source.data.id },
      credentialSources: [{ sourceId: source.data.id }],
    });
    assert.equal(updated.status, 200, JSON.stringify(updated));
  }

  // A signed-in person with no grant at all, for answers that must not depend on existence.
  /**
   * @param {AdmissionApp} app
   * @param {(principalId: string) => void} [grant]
   * @returns {Promise<AdmissionRequest>}
   */
  async function requestWithoutGrants(app, grant) {
    const credentials = {
      email: `outsider-${randomUUID()}@example.com`,
      password: `outsider-password-${randomUUID()}`,
      name: "Outsider",
    };
    const account = await auth.auth.createAccount(credentials);
    const { principal } = auth.auth.principalSeed(account, { grant: "none" });
    iamState.identities.push(principal);
    grant?.(principal.id);
    return createAuthenticatedControllerRequest(app, credentials);
  }

  return {
    ...composed,
    actorId: auth.seed.principal.id,
    requestWithoutGrants,
    iamState,
    /** @param {number} count */
    failIAMAfterReads(count) {
      remainingIAMReads = count;
    },
    state,
    namespace,
    configuration,
    collection,
    registry,
    compose,
    createAgent,
    prepareDeployment,
  };
}

test("authenticated Agent discovery and save bind registered repositories while deploy refuses missing protected delivery", async (t) => {
  const f = await fixture(t, {
    repositoryAdmission: "built-in",
    registeredSourceRegistry(registry) {
      return {
        version: 1,
        backendId,
        providerInstanceId: "fixture-forge",
        origin: "https://git.example.test",
        repositories: registry.repositories.map((entry) => ({
          repositoryRef: entry.repositoryRef,
          repositoryId: entry.repositoryId,
          repository: entry.repository,
          namespaces: entry.namespaces.map(({ namespaceId }) => ({
            namespaceId,
            sourceId: "forge-source",
            maximumAccess: "read",
          })),
        })),
      };
    },
  });
  const backends = await f.request("GET", "/backends");
  assert.equal(backends.status, 200, JSON.stringify(backends));
  assert.deepEqual(backends.data, [{ id: backendId, type: "gitea" }]);

  const catalog = await f.request("GET", `${f.collection}/repository-options`);
  assert.equal(catalog.status, 200, JSON.stringify(catalog));
  assert.equal(JSON.stringify(catalog).includes("forge-source"), false);
  assert.deepEqual(
    catalog.data.map(({ repositoryRef, allowedProfiles }) => ({
      repositoryRef,
      allowedProfiles,
    })),
    [{ repositoryRef: "project", allowedProfiles: ["git-read"] }],
  );

  for (const [repositoryRef, defaultProfile] of [
    ["project", "git-write"],
    ["foreign-project", "git-read"],
  ]) {
    const rejected = await f.request("POST", f.collection, {
      name: "Refused repository",
      configurationId: f.configuration.id,
      repositoryAccess: { defaultProfile, repositories: [{ repositoryRef }] },
    });
    assert.equal(rejected.status, 400, JSON.stringify(rejected));
    assert.equal(
      rejected.error.message,
      "Choose one repository and profile approved for this Namespace.",
    );
  }

  const agent = await f.createAgent({
    repositoryAccess: { defaultProfile: "git-read", repositories: [{ repositoryRef: "project" }] },
  });
  assert.deepEqual(agent.repositoryAccess.repositories, [{ repositoryRef: "project" }]);
  await f.prepareDeployment(agent);
  const deployment = await f.request("POST", `${f.collection}/${agent.id}/deploy`, {
    development: true,
  });
  assert.equal(deployment.status, 409, JSON.stringify(deployment));
  assert.match(deployment.error.message, /verified protected Git recipient/);
  // An inactive Agent can still have a queued revision. Verify the refusal left none behind.
  const revisions = await f.request("GET", `${f.collection}/${agent.id}/revisions`);
  assert.equal(revisions.status, 200, JSON.stringify(revisions));
  assert.deepEqual(revisions.data, []);
  const current = await f.controller.getAgent(f.actorId, f.namespace.id, agent.id);
  assert.ok(!current.activeRevisionId);
});

registerRepositoryOptionCases(fixture);

test("Repository options preserve the full valid GitHub catalog and refuse overflow", async (t) => {
  const f = await fixture(t);
  const agent = await f.createAgent();
  const foreign = await f.request("POST", "/namespaces", { name: "foreign-repositories" });
  assert.equal(foreign.status, 201, JSON.stringify(foreign));
  const paths = [
    `${f.collection}/repository-options`,
    `${f.collection}/${agent.id}/repository-options`,
  ];
  const ordinaryOptions = Array.from({ length: 1000 }, (_, index) => {
    const repositoryRef = `repository-${String(index + 1).padStart(4, "0")}`;
    return {
      repositoryRef,
      displayName: `example/${repositoryRef}`,
      allowedProfiles: ["git-read"],
    };
  });
  const registry = {
    ...f.registry,
    repositories: ordinaryOptions.map((option, index) => ({
      repositoryRef: option.repositoryRef,
      repositoryId: String(10000 + index),
      repository: option.displayName,
      namespaces: [
        { namespaceId: f.namespace.id, profiles: ["git-read"] },
        ...(index === 0 ? [{ namespaceId: foreign.data.id, profiles: ["git-read"] }] : []),
      ],
    })),
  };
  const installationAccess = {
    repositoryRef: "installation",
    namespaces: [{ namespaceId: f.namespace.id, accessMode: "installation" }],
  };
  // A historical Installation entry counts toward Driver validation but is not offered.
  // Exercise both authorized routes with the real registry validator and policy.
  for (const [count, installation] of [
    [1000, false],
    [999, true],
    [1000, true],
  ]) {
    await t.test(`${count} repositories${installation ? " plus Installation" : ""}`, async () => {
      const configured = {
        ...registry,
        repositories: registry.repositories.slice(0, count),
        ...(installation && { installationAccess }),
      };
      const reconfigured = await f.compose(configured);
      const expected = ordinaryOptions.slice(0, count);
      for (const path of paths) {
        const response = await reconfigured.request("GET", path);
        assert.equal(response.status, 200, JSON.stringify(response));
        assert.deepEqual(response.data, expected, path);
      }
      const filtered = await reconfigured.request(
        "GET",
        `/namespaces/${foreign.data.id}/agents/repository-options`,
      );
      assert.equal(filtered.status, 200, JSON.stringify(filtered));
      assert.deepEqual(filtered.data, [ordinaryOptions[0]]);
    });
  }

  const extraRepository = {
    repositoryRef: "overflow",
    repositoryId: "20000",
    repository: "example/overflow",
    namespaces: [{ namespaceId: f.namespace.id, profiles: ["git-read"] }],
  };
  assert.throws(
    () =>
      repositoryDriver({ ...registry, repositories: [...registry.repositories, extraRepository] }),
    /invalid-repository-registry/,
    "the ordinary registry still refuses more than 1,000 repositories",
  );

  // A third-party Driver may return an oversized result even though GitHub policy cannot.
  // Keep the real maximum-size GitHub catalog and add one otherwise valid, distinct choice.
  class OversizedRepositoryDriver extends GitHubRepositoryPolicy {
    async listOptions(input) {
      const result = await super.listOptions(input);
      return {
        options: [
          ...result.options,
          {
            repositoryRef: "overflow",
            displayName: "example/overflow",
            allowedProfiles: ["git-read"],
          },
        ],
      };
    }
  }
  const oversized = await f.compose({ ...registry, installationAccess }, OversizedRepositoryDriver);
  for (const path of paths) {
    const response = await oversized.request("GET", path);
    assert.equal(response.status, 503, JSON.stringify(response));
    assert.equal(response.error.code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(response.error.message, DEPENDENCY_UNAVAILABLE);
    assert.equal(response.data, undefined, "an oversized catalog must not return partial choices");
  }
});

test("Repository options refuse Driver display text with C0 controls or DEL", async (t) => {
  // The utils conformance suite pins every code unit of the shared helper; this pins its use here.
  let override = {};
  class CraftedRepositoryDriver extends GitHubRepositoryPolicy {
    async listOptions(input) {
      const result = await super.listOptions(input);
      return { ...result, options: result.options.map((option) => ({ ...option, ...override })) };
    }
  }
  const f = await fixture(t);
  const { controller } = await f.compose(f.registry, CraftedRepositoryDriver);
  for (const [code, refused] of [
    [0x1f, true],
    [0x20, false],
    [0x7e, false],
    [0x7f, true],
    [0x80, false],
  ]) {
    const text = `example${String.fromCharCode(code)}project`;
    for (const field of ["displayName", "description"]) {
      const label = `${field} U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
      override = { [field]: text };
      const listing = controller.listRepositoryOptions(f.actorId, f.namespace.id);
      if (refused) {
        await assert.rejects(listing, /returned invalid repository options/, label);
      } else {
        assert.equal((await listing).options[0][field], text, label);
      }
    }
  }
  override = { description: "😀".repeat(512) };
  assert.equal(
    (await controller.listRepositoryOptions(f.actorId, f.namespace.id)).options[0].description,
    override.description,
  );
  override = { description: "😀".repeat(513) };
  await assert.rejects(
    controller.listRepositoryOptions(f.actorId, f.namespace.id),
    /returned invalid repository options/,
  );
});

registerRepositoryAdmissionCases({ fixture, kubernetesCompute, selection, backendId });

test("Repository policy rejects invalid create and PATCH before changing stored Agents", async (t) => {
  const f = await fixture(t);
  const agent = await f.createAgent({
    repositoryAccess: { defaultProfile: "git-write", repositories: selection },
  });
  const path = `${f.collection}/${agent.id}`;
  const before = (await f.request("GET", f.collection)).data;
  const cases = [
    {
      name: "unsupported profile",
      bindings: [{ repositoryRef: "project", profile: "read-write" }],
    },
    {
      name: "duplicate reference",
      bindings: [{ repositoryRef: "project" }, { repositoryRef: "project" }],
    },
    { name: "unknown reference", bindings: [{ repositoryRef: "missing" }] },
    { name: "foreign namespace", bindings: [{ repositoryRef: "foreign-project" }] },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const body = {
        configurationId: f.configuration.id,
        repositoryAccess: { defaultProfile: "git-write", repositories: scenario.bindings },
      };
      // The caller may edit the Agent, so the refusal names the rules instead of a 404 (finding
      // 2536). It reads the same for every cause and names no repository.
      for (const [method, target, fields] of [
        ["POST", f.collection, { ...body, name: "Refused Agent" }],
        ["PATCH", path, body],
      ]) {
        const response = await f.request(method, target, fields);
        assert.equal(response.status, 400, JSON.stringify(response));
        assert.equal(response.error.code, "INVALID_REQUEST");
        assert.equal(response.error.message, REPOSITORY_SELECTION_NOT_APPROVED);
      }
      assert.deepEqual((await f.request("GET", f.collection)).data, before);
    });
  }
});

test("Repository admission refuses retired Installation-wide access at save and deploy", async (t) => {
  const f = await fixture(t, { installationAccess: true });
  const installation = { repositoryRef: "installation", profile: "github-installation" };
  const agent = await f.createAgent({
    repositoryAccess: { defaultProfile: "git-write", repositories: selection },
  });
  const path = `${f.collection}/${agent.id}`;
  const before = (await f.request("GET", f.collection)).data;
  const retired =
    "Installation-wide repository access (profile github-installation) is unavailable. Select the approved repositories individually.";
  const sole = { defaultProfile: "git-write", repositories: [installation] };
  for (const [method, target, fields] of [
    ["POST", f.collection, { name: "Refused Agent" }],
    ["PATCH", path, {}],
  ]) {
    const response = await f.request(method, target, {
      configurationId: f.configuration.id,
      repositoryAccess: sole,
      ...fields,
    });
    assert.equal(response.status, 409, JSON.stringify(response));
    assert.equal(response.error.code, "RESOURCE_CONFLICT");
    assert.equal(response.error.message, retired);
  }
  const message =
    "Installation-wide repository access (profile github-installation) must be the Agent's only repository selection. Remove the other entries from repositoryAccess.repositories, or select each repository with its own profile instead.";
  const mixed = [installation, ...selection];
  const access = {
    defaultProfile: "git-write",
    repositories: [installation, { repositoryRef: "project" }],
  };
  for (const [method, target, fields] of [
    [
      "POST",
      f.collection,
      {
        name: "Refused Agent",
        repositoryAccess: { defaultProfile: "git-write", repositories: mixed },
      },
    ],
    ["PATCH", path, { repositoryAccess: { defaultProfile: "git-write", repositories: mixed } }],
    // In any position.
    [
      "PATCH",
      path,
      {
        repositoryAccess: {
          defaultProfile: "git-write",
          repositories: [...selection, installation],
        },
      },
    ],
    ["POST", f.collection, { name: "Refused Agent", repositoryAccess: access }],
    ["PATCH", path, { repositoryAccess: access }],
  ]) {
    const response = await f.request(method, target, {
      configurationId: f.configuration.id,
      ...fields,
    });
    assert.equal(response.status, 400, JSON.stringify(response));
    assert.equal(response.error.code, "INVALID_REQUEST");
    assert.equal(response.error.message, message);
  }
  assert.deepEqual((await f.request("GET", f.collection)).data, before);
  // Seed the previously supported sole binding directly to verify a retained Agent still refuses deployment.
  await f.prepareDeployment(agent);
  const stored = await f.state.transact((unit) =>
    unit.agents.updateConfiguration(
      f.namespace.id,
      agent.id,
      f.configuration.id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      sole,
    ),
  );
  assert.deepEqual(repositoryAccessSelections(stored.repositoryAccess), [installation]);
  const deployed = await f.request("POST", `${path}/deploy`, { development: true });
  assert.equal(deployed.status, 409, JSON.stringify(deployed));
  assert.equal(deployed.error.message, retired);
  assert.deepEqual((await f.request("GET", `${path}/revisions`)).data, []);
});

registerRepositoryAccessUpdateCases({ fixture });

test("Agent repository access preserves request order when the Driver returns bindings in another order", async (t) => {
  // Driver resolutions are keyed by reference; their order is not part of the contract.
  class ReorderedRepositoryDriver extends GitHubRepositoryPolicy {
    resolve(input) {
      const resolution = super.resolve(input);
      return { ...resolution, bindings: [...resolution.bindings].reverse() };
    }
  }

  const f = await fixture(t);
  const registry = structuredClone(f.registry);
  registry.repositories[1].namespaces.push({
    namespaceId: f.namespace.id,
    profiles: ["git-read", "git-write", "git-full"],
  });
  const { request } = await f.compose(registry, ReorderedRepositoryDriver);
  const access = {
    defaultProfile: "git-read",
    repositories: [
      { repositoryRef: "project" },
      { repositoryRef: "foreign-project", profile: "git-write" },
    ],
  };
  const created = await request("POST", f.collection, {
    name: "Reordered repository access",
    configurationId: f.configuration.id,
    repositoryAccess: access,
  });
  assert.equal(created.status, 201, JSON.stringify(created));
  assert.deepEqual(created.data.repositoryAccess, access);
  assert.deepEqual(repositoryAccessSelections(created.data.repositoryAccess), [
    { repositoryRef: "project", profile: "git-read" },
    { repositoryRef: "foreign-project", profile: "git-write" },
  ]);

  const path = `${f.collection}/${created.data.id}`;
  const updatedAccess = { ...access, defaultProfile: "git-full" };
  const updated = await request("PATCH", path, {
    configurationId: f.configuration.id,
    repositoryAccess: updatedAccess,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated));
  assert.deepEqual(updated.data.repositoryAccess, updatedAccess);
  assert.deepEqual(repositoryAccessSelections(updated.data.repositoryAccess), [
    { repositoryRef: "project", profile: "git-full" },
    { repositoryRef: "foreign-project", profile: "git-write" },
  ]);
  assert.deepEqual((await request("GET", path)).data.repositoryAccess, updatedAccess);

  const legacy = await request("POST", f.collection, {
    name: "Defaulted repository bindings",
    configurationId: f.configuration.id,
    repositoryAccess: {
      defaultProfile: "git-write",
      repositories: [{ repositoryRef: "project" }, { repositoryRef: "foreign-project" }],
    },
  });
  assert.equal(legacy.status, 201, JSON.stringify(legacy));
  assert.deepEqual(repositoryAccessSelections(legacy.data.repositoryAccess), [
    { repositoryRef: "project", profile: "git-write" },
    { repositoryRef: "foreign-project", profile: "git-write" },
  ]);
});

/**
 * @param {string} harness
 * @param {import("../../packages/contracts/src/index.ts").OpenClawConfigurationValue} networkProxy
 */
function codexProxyValues(harness, networkProxy) {
  const values = createHarnessConfiguration(harness, "gpt-5.1");
  delete values.gateway.auth;
  values.plugins ??= {};
  values.plugins.entries ??= {};
  values.plugins.entries.codex ??= { enabled: true, config: {} };
  values.plugins.entries.codex.config.appServer ??= {};
  values.plugins.entries.codex.config.appServer.networkProxy = networkProxy;
  return values;
}

registerRepositoryCredentialsDeploymentAdmissionCases({
  fixture,
  kubernetesCompute,
  sshCompute,
  codexProxyValues,
  selection,
  driverId,
  backendId,
});

// Finding 1145: the provisioning request answers the 409 Agent create gives for repository
// bindings its topology cannot deliver, instead of a 202 the worker's admission then fails.
test("Provisioning refuses repository bindings on a topology Agent create refuses before queueing", async (t) => {
  const configurationDriver = createTestConfigurationDriver();
  // Accepting or refusing the request creates no Configuration; only the worker would.
  configurationDriver.createExact = async () => assert.fail("The request created Configuration");
  configurationDriver.inspectExact = async () => assert.fail("The request inspected Configuration");
  const f = await fixture(t, {
    harness: "codex",
    configurationDriver,
    compute: kubernetesCompute(),
  });
  await f.state.transact((unit) =>
    unit.namespaces.transitionNamespaceStatus(f.namespace.id, "provisioning", "ready"),
  );
  const source = await f.request("POST", `/namespaces/${f.namespace.id}/credential-sources`, {
    name: "Provisioning model",
    type: "static",
    secret: "synthetic-model-key",
  });
  assert.equal(source.status, 201);
  const plan = (name) => ({
    requestId: `req_${randomUUID()}`,
    development: true,
    name,
    executionMode: "dedicated",
    configuration: { kind: "agent", values: f.configuration.values },
    harnessAuth: { method: "credential_source", sourceId: source.data.id },
    repositoryAccess: { defaultProfile: "git-write", repositories: selection },
  });
  // Without a Sandbox the plan passes admission and reaches the provisioning queue, which
  // in-memory state does not provide (the PostgreSQL provisioning tests cover acceptance).
  await assert.rejects(
    f.controller.provisionAgent(f.actorId, {
      ...plan("Plain provisioning"),
      namespaceId: f.namespace.id,
    }),
    /requires durable PostgreSQL state/,
  );
  // Selecting a Sandbox Driver puts every Agent in a Sandbox, where Kubernetes Compute delivers
  // no repository credentials. No Sandbox runtime is invoked.
  const sandbox = {
    id: "repository-provisioning-sandbox",
    capability: "sandbox",
    implementation: "test-sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["networking", "filesystem", "process"],
    async cleanup() {},
  };
  f.controller.registerDriver(sandbox);
  f.controller.selectDriver("sandbox", sandbox.id);
  const created = await f.request("POST", f.collection, {
    name: "Sandboxed repository Agent",
    configurationId: f.configuration.id,
    executionMode: "dedicated",
    repositoryAccess: { defaultProfile: "git-write", repositories: selection },
  });
  assert.equal(created.status, 409, JSON.stringify(created));
  const refused = await f.request("POST", `${f.collection}/provision`, plan("Sandboxed plan"));
  assert.equal(refused.status, 409, JSON.stringify(refused));
  assert.equal(refused.error.code, "RESOURCE_CONFLICT");
  assert.equal(refused.error.message, created.error.message);
  assert.deepEqual((await f.request("GET", f.collection)).data, []);
});

test("the SandboxPolicy read shows only current Namespace repository approvals", async (t) => {
  const repositoryNetworkPolicyCeiling = /** @type {const} */ ([
    { repository: "example/manual", access: "read" },
    { repository: "example/project", access: "write" },
  ]);
  const foreignGrant = /** @type {const} */ ({
    repository: "example/foreign-project",
    access: "write",
  });
  const path = join(await temporaryDirectory(t, "occ-repository-ceiling-"), "installation.yaml");
  await writeFile(
    path,
    JSON.stringify({
      ...createInstallationDriverConfiguration(),
      repositoryNetworkPolicyCeiling: [...repositoryNetworkPolicyCeiling, foreignGrant],
    }),
  );
  const loaded = await loadInstallationConfiguration({
    mode: "production",
    environment: { OCC_CONFIG_PATH: path },
  });
  assert.ok(loaded);
  const model = await modelAdmission(t);
  const f = await fixture(t, {
    harness: "codex",
    repositoryAdmission: "selected",
    extraRepositories: ["manual"],
    compute: kubernetesCompute(KubernetesComputeDriver, model.selection),
    controllerOptions: {
      ...installationControllerOptions(loaded),
      ...model.options,
    },
  });
  const sandbox = model.selection.sandboxDriver;
  model.install(f.controller);
  const agent = await f.createAgent({ executionMode: "dedicated" });
  const policyPath = `${f.collection}/${agent.id}/sandbox-policy/networking`;
  await f.prepareDeployment(agent);
  const initial = await f.request("GET", policyPath);
  assert.equal(initial.status, 200, JSON.stringify(initial));
  assert.deepEqual(initial.data.repositoryNetworkPolicyCeiling, repositoryNetworkPolicyCeiling);
  const repository = f.controller.selectedDriver("repo");

  function installApproval(descriptor) {
    const key = "repositoryNetworkPolicyAllows";
    const original = Object.getOwnPropertyDescriptor(repository, key);
    Object.defineProperty(repository, key, { configurable: true, ...descriptor });
    return () => {
      if (original) {
        Object.defineProperty(repository, key, original);
      } else {
        Reflect.deleteProperty(repository, key);
      }
    };
  }

  await t.test("keeps the approved read fallback within the configured ceiling", async (t) => {
    t.after(
      installApproval({
        value: ({ grant }) => {
          if (grant.repository !== "example/project" || grant.access !== "read") {
            return false;
          }
          // A Driver may approve the read fallback but cannot change what it delegates.
          Reflect.set(grant, "repository", "example/outside");
          Reflect.set(grant, "access", "write");
          return true;
        },
      }),
    );
    const current = await f.request("GET", policyPath);
    assert.equal(current.status, 200, JSON.stringify(current));
    assert.deepEqual(current.data.repositoryNetworkPolicyCeiling, [
      { repository: "example/project", access: "read" },
    ]);
  });

  // The Console's policy readback must omit grants when the Driver violates its synchronous contract.
  const approval = t.mock.fn(() => Promise.resolve(false));
  const restoreApproval = installApproval({ value: (input) => approval(input) });
  try {
    const denied = await f.request("GET", policyPath);
    assert.equal(denied.status, 200, JSON.stringify(denied));
    assert.deepEqual(denied.data.repositoryNetworkPolicyCeiling, [], "async denial");

    approval.mock.mockImplementation(() => Promise.reject(new Error("synthetic approval failure")));
    const rejected = await f.request("GET", policyPath);
    assert.equal(rejected.status, 200, JSON.stringify(rejected));
    assert.deepEqual(rejected.data.repositoryNetworkPolicyCeiling, [], "async rejection");

    approval.mock.mockImplementation(() => {
      throw new Error("synthetic private approval diagnostic");
    });
    const failed = await f.request("GET", policyPath);
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.data.repositoryNetworkPolicyCeiling, [], "synchronous exception");
    assert.equal(JSON.stringify(failed).includes("synthetic private approval diagnostic"), false);

    const sentinel = "synthetic-private-repository-driver-diagnostic";
    approval.mock.mockImplementation(() => {
      throw new SandboxNetworkPolicyConflictError(sentinel);
    });
    const refused = await f.request("GET", policyPath);
    assert.equal(JSON.stringify(refused).includes(sentinel), false);
    assert.equal(refused.status, 200, JSON.stringify(refused));
    assert.deepEqual(refused.data.repositoryNetworkPolicyCeiling, []);

    // Discard approvals if the selected policy replaces the method while filtering the ceiling.
    approval.mock.mockImplementation(() => {
      Object.defineProperty(repository, "repositoryNetworkPolicyAllows", {
        value: () => false,
      });
      return true;
    });
    const replaced = await f.request("GET", policyPath);
    assert.equal(replaced.status, 200, JSON.stringify(replaced));
    assert.deepEqual(replaced.data.repositoryNetworkPolicyCeiling, [], "method replacement");
  } finally {
    restoreApproval();
  }

  await t.test("ignores an approval getter that would replace itself", async (t) => {
    let reads = 0;
    t.after(
      installApproval({
        get() {
          if (++reads === 2) {
            Object.defineProperty(repository, "repositoryNetworkPolicyAllows", {
              value: () => false,
            });
          }
          return () => true;
        },
      }),
    );
    const current = await f.request("GET", policyPath);
    assert.equal(current.status, 200, JSON.stringify(current));
    assert.deepEqual(current.data.repositoryNetworkPolicyCeiling, []);
    assert.deepEqual(current.data.policy, initial.data.policy);
    assert.equal(reads, 0);
  });

  await t.test("an unsupported Sandbox Driver cannot enable policy editing", async () => {
    const unsupported = {
      id: "sandbox-without-network-policy",
      capability: "sandbox",
      implementation: "test-sandbox",
      supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
      facets: ["networking", "filesystem", "process"],
      async cleanup() {},
    };
    f.controller.registerDriver(unsupported);
    f.controller.selectDriver("sandbox", unsupported.id);
    try {
      const refused = await f.request("PATCH", `${policyPath}/editing`, { enabled: true });
      assert.equal(refused.status, 409, JSON.stringify(refused));
      assert.equal((await f.request("GET", policyPath)).data.editingEnabled, false);
    } finally {
      f.controller.selectDriver("sandbox", sandbox.id);
    }
  });
});

test("the SandboxPolicy read hides the ceiling when the built-in repository owner fails", async (t) => {
  const configuredCeiling = /** @type {const} */ ([
    { repository: "example/project", access: "read" },
  ]);
  for (const ceiling of [configuredCeiling, []]) {
    await t.test(ceiling.length ? "configured ceiling" : "empty ceiling", async (t) => {
      const f = await fixture(t, {
        repositoryAdmission: "built-in",
        controllerOptions: { repositoryNetworkPolicyCeiling: ceiling },
      });
      const agent = await f.createAgent();
      const policyPath = `${f.collection}/${agent.id}/sandbox-policy/networking`;
      const initial = await f.request("GET", policyPath);
      assert.equal(initial.status, 200, JSON.stringify(initial));
      assert.deepEqual(initial.data.repositoryNetworkPolicyCeiling, ceiling);

      const privateDiagnostic = "synthetic private repository owner diagnostic";
      const resolve = t.mock.fn(() => {
        throw new Error(privateDiagnostic);
      });
      // Break contract introspection after the actual owner has been bound and validated.
      Object.defineProperty(f.repository, "resolve", { get: resolve });
      const current = await f.request("GET", policyPath);
      assert.equal(current.status, 200, JSON.stringify(current));
      assert.deepEqual(current.data, { ...initial.data, repositoryNetworkPolicyCeiling: [] });
      assert.equal(JSON.stringify(current).includes(privateDiagnostic), false);
      assert.equal(resolve.mock.callCount(), ceiling.length ? 1 : 0);
    });
  }
});

async function policyWorkerPass({
  apply,
  observe,
  heartbeat,
  signal = AbortSignal.timeout(5_000),
}) {
  const grant = {
    id: "git-direct",
    binary: "/usr/bin/git",
    host: "github.com",
    ports: [{ from: 22, to: 22 }],
  };
  const application = {
    id: "application-2144",
    revisionId: "rev-2144",
    policyVersion: 2,
    snapshot: {
      driverId: "sandbox",
      implementation: "openshell",
      version: 2,
      defaults: {},
      additions: [grant],
    },
    expectedProviderVersion: "1",
    state: "pending",
    requestedBy: "principal",
    requestedAt: new Date().toISOString(),
  };
  let policy = {
    id: "sbp-2144",
    namespaceId: "ns-2144",
    agentId: "agt-2144",
    version: 2,
    additions: [grant],
    application,
  };
  // Exercise the actual Installation state ports for the saved ceiling. The remaining
  // controlled provider/queue observations isolate failure classification, not runtime proof.
  const installationId = `ins_${randomUUID()}`;
  const ceilingState = new InMemoryPlatformState();
  const ceilingOwner = new OpenClawController(
    { id: installationId, name: "Driver policy refusal", createdAt: new Date().toISOString() },
    { state: ceilingState, sandboxNetworkPolicyCeiling: [grant] },
  );
  await ceilingOwner.initializeSandboxNetworkPolicyCeiling("principal");
  const outcomes = [];
  const unit = {
    namespaces: { lockNamespace: async () => ({ status: "ready" }) },
    agents: {
      lockAgent: async () => ({
        status: "active",
        desiredRuntimeState: "running",
        activeRevisionId: application.revisionId,
      }),
    },
    sandboxPolicies: {
      find: async () => policy,
      save: async (next) => (policy = next),
    },
    revisions: {
      findRevision: async () => ({
        id: application.revisionId,
        sandboxDriverId: "sandbox",
        compute: { id: "compute", implementation: "kubernetes" },
        repositoryCredentials: {},
      }),
    },
    audit: { append: async () => {} },
  };
  let heartbeats = 0;
  const queue = {
    heartbeat: async (claim) => (heartbeat ? heartbeat(++heartbeats, claim) : claim),
    complete: async () => outcomes.push("complete"),
    fail: async (_claim, { code }) => outcomes.push(`fail ${code}`),
    retry: async (_claim, { code }) => outcomes.push(`retry ${code}`),
  };
  let applied = 0;
  const configurations = new DriverConfigurationRegistry();
  configurations.register(sandboxRegistration("sandbox"));
  // Exercise the registered schema and real admission method before the
  // controlled provider refusal that this worker classification case proves.
  const driver = repositorySandbox(undefined, "sandbox");
  driver.observeNetworkPolicy = async () => observe(applied);
  driver.applyNetworkPolicy = async () => {
    applied++;
    throw apply();
  };
  let failure;
  let completion;
  const outcome = await reconcileSandboxPolicy(
    {
      configurations,
      state: {
        transactWithQueue: (operation) =>
          ceilingState.transact((actual) => operation({ ...actual, ...unit }, queue)),
      },
      driver,
      compute: {
        id: "compute",
        implementation: "kubernetes",
        resolveSandboxNamespace: async (namespace) => namespace,
      },
      iam: { id: "iam", authorize: async () => ({ allowed: true }) },
      installationId,
      signal,
      maxAttempts: 5,
      deadlineMs: 600_000,
      leaseDurationMs: 30_000,
      onComplete(result) {
        completion = result;
      },
    },
    {
      idempotencyKey: `agent:${policy.agentId}:reconcile:sandbox_policy:${application.id}`,
      namespaceId: policy.namespaceId,
      agentId: policy.agentId,
      actorId: "principal",
      attemptCount: 1,
      ageMs: 0,
    },
  ).catch((error) => {
    failure = error;
  });
  return { applied, outcome, outcomes, policy, failure, completion };
}

test("the policy worker fails a Driver's named policy refusal at once", async () => {
  // Finding 2144's live-application backstop: the OpenShell Driver refuses a Git route bypass
  // before updating the policy. A retry cannot change that, so the worker fails the application
  // as unsupported instead of retrying until it reports the outcome unconfirmed.
  const { applied, outcome, outcomes, policy } = await policyWorkerPass({
    apply: () =>
      new SandboxNetworkPolicyConflictError("remove network grant git-direct (github.com)."),
    observe: () => ({ resourceVersion: "1", policyVersion: "1", state: "applied", matches: false }),
  });
  assert.equal(applied, 1);
  assert.equal(outcome, "permanent");
  assert.deepEqual(outcomes, ["fail SANDBOX_POLICY_UNSUPPORTED"]);
  assert.equal(policy.application.state, "failed");
  assert.equal(policy.application.reason, "SANDBOX_POLICY_UNSUPPORTED");
});

test("the policy worker fails a gateway policy rejection permanently without retrying and preserves closed diagnostics", async () => {
  for (const validationCategory of ["POLICY_SAFETY", "POLICY_MIDDLEWARE_VALIDATION"]) {
    const rejection = new SandboxRevisionUnsupportedError(
      "SANDBOX_POLICY_REJECTED",
      `OpenShell UpdateConfig rejected the sandbox policy with gRPC status 3 (${validationCategory}).`,
      {
        method: "UpdateConfig",
        grpcStatus: 3,
        validationCategory,
      },
    );
    const { applied, outcome, outcomes, policy, completion } = await policyWorkerPass({
      apply: () => rejection,
      observe: () => ({
        resourceVersion: "1",
        policyVersion: "1",
        state: "applied",
        matches: false,
      }),
    });
    assert.equal(applied, 1);
    assert.equal(outcome, "permanent");
    assert.deepEqual(outcomes, ["fail SANDBOX_POLICY_PROVIDER_FAILED"]);
    assert.equal(policy.application.state, "failed");
    assert.equal(policy.application.reason, "SANDBOX_POLICY_PROVIDER_FAILED");
    assert.equal(completion?.outcome, "permanent");
    assert.equal(completion?.code, "SANDBOX_POLICY_PROVIDER_FAILED");
    assert.equal(completion?.failure, rejection);
    assert.deepEqual(completion?.failure?.requestDiagnostic, {
      method: "UpdateConfig",
      grpcStatus: 3,
      validationCategory,
    });
  }
});

test("the policy worker does not dispatch a write at a known stale provider version", async () => {
  const { applied, outcome, outcomes, policy } = await policyWorkerPass({
    apply: () => new Error("RESOURCE_VERSION_CONFLICT"),
    observe: () => ({ resourceVersion: "2", policyVersion: "1", state: "applied", matches: false }),
  });
  assert.equal(applied, 0, "a known stale CAS must not consume a provider mutation admission");
  assert.equal(outcome, "permanent");
  assert.deepEqual(outcomes, ["fail SANDBOX_POLICY_PROVIDER_FAILED"]);
  assert.equal(policy.application.reason, "SANDBOX_POLICY_PROVIDER_FAILED");
});

test("the policy worker fails a write when the provider moves after preflight", async () => {
  const { applied, outcome, outcomes, policy } = await policyWorkerPass({
    apply: () => new Error("RESOURCE_VERSION_CONFLICT"),
    observe: (writes) => ({
      resourceVersion: writes === 0 ? "1" : "2",
      policyVersion: "1",
      state: "applied",
      matches: false,
    }),
  });
  assert.equal(applied, 1);
  assert.equal(outcome, "permanent");
  assert.deepEqual(outcomes, ["fail SANDBOX_POLICY_PROVIDER_FAILED"]);
  assert.equal(policy.application.reason, "SANDBOX_POLICY_PROVIDER_FAILED");
});

test("the policy worker retries a refused write while the provider version is unchanged", async () => {
  // A transient refusal at the pinned version may still succeed later, so the worker retries.
  const { applied, outcome, outcomes, policy } = await policyWorkerPass({
    apply: () => new Error("gateway unavailable"),
    observe: () => ({ resourceVersion: "1", policyVersion: "1", state: "applied", matches: false }),
  });
  assert.equal(applied, 1);
  assert.equal(outcome, "retry");
  assert.deepEqual(outcomes, ["retry DEPENDENCY_UNAVAILABLE"]);
  assert.equal(policy.application.state, "pending");
});

test("the policy worker accepts a write that landed although the response failed", async () => {
  // The provider applied the policy but the response was lost. The worker confirms it from the
  // provider's own state, without a second write.
  const { applied, outcome, outcomes, policy } = await policyWorkerPass({
    apply: () => new Error("connection reset"),
    observe: (writes) => ({
      resourceVersion: writes === 0 ? "1" : "2",
      policyVersion: "2",
      state: "applied",
      matches: writes > 0,
    }),
  });
  assert.equal(applied, 1);
  assert.equal(outcome, "success");
  assert.deepEqual(outcomes, ["complete"]);
  assert.equal(policy.application.state, "applied");
});

test("the policy worker rolls back when shutdown interrupts the recovery read", async () => {
  // A replacement worker can still confirm the write, so the pass must not close the application.
  const shutdown = new AbortController();
  const { outcomes, policy, failure } = await policyWorkerPass({
    signal: shutdown.signal,
    apply: () => new Error("connection reset"),
    observe: (writes) => {
      if (writes === 0) {
        return { resourceVersion: "1", policyVersion: "1", state: "applied", matches: false };
      }
      shutdown.abort();
      throw new Error("read aborted");
    },
  });
  assert.equal(failure?.message, "read aborted");
  assert.deepEqual(outcomes, []);
  assert.equal(policy.application.state, "pending");
});

test("the policy worker rolls back when shutdown starts during a successful recovery read", async () => {
  const shutdown = new AbortController();
  const { outcomes, policy, failure } = await policyWorkerPass({
    signal: shutdown.signal,
    apply: () => new Error("connection reset"),
    observe: (writes) => {
      if (writes > 0) {
        shutdown.abort(new Error("worker stopped"));
      }
      return {
        resourceVersion: writes > 0 ? "2" : "1",
        policyVersion: "1",
        state: "applied",
        matches: false,
      };
    },
  });
  assert.equal(failure?.message, "worker stopped");
  assert.deepEqual(outcomes, []);
  assert.equal(policy.application.state, "pending");
});

test("the policy worker rolls back when its lease is lost after the recovery read", async () => {
  let observations = 0;
  const { outcomes, policy, failure } = await policyWorkerPass({
    apply: () => new Error("connection reset"),
    observe: (writes) => {
      observations++;
      return {
        resourceVersion: writes > 0 ? "2" : "1",
        policyVersion: "1",
        state: "applied",
        matches: false,
      };
    },
    heartbeat: (count, claim) => (count === 5 ? undefined : claim),
  });
  assert.equal(observations, 2, "the lease must be checked after the recovery observation");
  assert.ok(failure, "the pass must discard a recovery result when its lease is lost");
  assert.deepEqual(outcomes, []);
  assert.equal(policy.application.state, "pending");
});

test("the policy worker rolls back when shutdown starts during the recovery heartbeat", async () => {
  const shutdown = new AbortController();
  const { outcomes, policy, failure } = await policyWorkerPass({
    signal: shutdown.signal,
    apply: () => new Error("connection reset"),
    observe: (writes) => ({
      resourceVersion: writes > 0 ? "2" : "1",
      policyVersion: "1",
      state: "applied",
      matches: false,
    }),
    heartbeat: (count, claim) => {
      if (count === 5) {
        shutdown.abort(new Error("worker stopped during heartbeat"));
      }
      return claim;
    },
  });
  assert.equal(failure?.message, "worker stopped during heartbeat");
  assert.deepEqual(outcomes, []);
  assert.equal(policy.application.state, "pending");
});
