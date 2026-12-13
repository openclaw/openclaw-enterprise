import { sandboxCommand } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { getCACertificates } from "node:tls";
import {
  openShellProviderName,
  openShellSourceCredentialEnvironment,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  stagedHarnessSupervisor,
  STAGED_HARNESS_ACTIVATE,
  STAGED_HARNESS_PREPARE,
} from "../../apps/controller/src/drivers/sandbox/openshell/staged-harness.ts";
import {
  MANAGED_PLUGIN_CREDENTIAL_HELPER,
  managedCredentialAliasesEnvironment,
} from "../../apps/controller/src/drivers/sandbox/openshell/plugin-runtime.ts";
import { supportsOpenShellCredentialDeployment } from "../../apps/controller/src/composition/openshell-credential-admission.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import {
  narrowOpenShellRepositoryRoutes,
  openShellRepositoryCredentialRequests,
  openShellRepositoryDeploymentPolicy,
} from "../../apps/controller/src/drivers/credential-proxy/openshell/repository-policy.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { managedGoogleInstall } from "../../apps/controller/src/drivers/plugin/google-workspace/install.ts";
import {
  mcpInstall,
  bundledReleases,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellCredentialProviderName,
} from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import {
  NATIVE_WORKER_ENTRYPOINT,
  RUNTIME_WRAPPER_COMMAND,
} from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { encodeReplacementRuntime } from "../../apps/controller/src/drivers/compute/kubernetes/replacement-runtime.ts";
import { openShellPolicyBaselineDigest } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { githubRepositoryMetadataRequest } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { workspaceNodePathFor } from "../../apps/controller/src/drivers/sandbox/openshell/workspace-node-policy.ts";
import {
  ANY_EXECUTABLE,
  admitRepositoryNetworkPolicy,
  intersectCredentialRequests,
  type AgentRevision,
  type DeploymentCredentialBinding,
  type DeploymentPolicy,
  type SandboxNetworkPolicyDefault,
} from "../../packages/contracts/src/index.ts";
import { SandboxRevisionUnsupportedError } from "../../packages/occ/src/index.ts";
import { startGitSmartHttpFixture } from "../fixtures/repository-credentials/git.ts";
import { run } from "../fixtures/repository-credentials/process.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor } from "../helpers/qa-wait.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { backendFor } from "./sandbox-driver-openshell-fixture.ts";
import { openShellWorkspaceHarnessConfiguration } from "./sandbox-driver-installation-fixture.ts";
import { completeSandboxRevision } from "./sandbox-driver-revision-fixture.ts";
import {
  workspaceNodeSetupSecret,
  workspaceNodeSetupSecretData,
} from "./sandbox-driver-workspace-node-setup-fixture.ts";
import {
  harnessService,
  harnessRuntimeCommand,
  runtimeSandboxFixture,
} from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

const SANDBOX_FIXTURE_ID = "11111111-1111-4111-8a11-11111111111a";

// Captured from the pre-direct launcher. Pin the serialized command, including its
// wrapper and packed arguments, because the Gateway persists those bytes on creation.
function assertRetainedCommand(command: unknown, expected: string): void {
  assert.ok(Array.isArray(command));
  assert.equal(createHash("sha256").update(JSON.stringify(command)).digest("hex"), expected);
}

const collection = "/gmail/v1/users/me/messages";
const inbox = "/v1.0/me/mailFolders/inbox/messages";

async function withSkillRead(model: AgentRevision, path: string) {
  const graph = path === inbox;
  const install = graph
    ? bundledReleases.find(({ id }) => id === "occ-plugin:microsoft-graph@1.0.1")
    : managedGoogleInstall;
  assert.ok(install);
  const host = graph ? "graph.microsoft.com" : "gmail.googleapis.com";
  const binary = graph ? ANY_EXECUTABLE : managedGoogleInstall.binaryPath;
  const deployment = model.credentialDeployment!;
  const source = { ...deployment.bindings[0]!.sourceRef, id: graph ? "cs_graph" : "cs_google" };
  const selection = {
    enabled: true,
    driverPolicy: {
      releaseSha256: install.digest,
      credentials: { account: source.id },
    },
  };
  const description = await new OCCPluginDriver().describeDeployment({
    plugin: { catalog: "driver", pluginId: install.id },
    selection,
    connections: { account: { default: source } },
  });
  const account = description.credentials.account?.default;
  assert.ok(account);
  const reviewed = description.networkRequirements
    .filter(({ id }) => account.requests.some((rule) => rule.networkRequirementId === id))
    .map(({ match }) => match);
  const destination = { host, port: 443, path, methods: ["GET"] as const };
  const approved = intersectCredentialRequests(reviewed, [destination]);
  assert.equal(approved.length, 1);
  const [request] = approved;
  assert.ok(request?.binary === binary);
  const discovery = description.networkRequirements
    .filter(({ id }) => !account.requests.some((rule) => rule.networkRequirementId === id))
    .map(({ match }) => match);
  const pluginBinding: DeploymentCredentialBinding = {
    bindingRef: JSON.stringify(["plugin", install.id, "account", "default"]),
    sourceRef: account.sourceRef,
    consumer: {
      kind: "plugin",
      pluginId: install.id,
      requirement: "account",
      connection: "default",
    },
    projection: account.projection,
  };
  const tokenServiceInstanceId = model.credentialSources?.[0]?.tokenServiceInstanceId;
  assert.ok(tokenServiceInstanceId);
  const pluginSource = {
    sourceId: pluginBinding.sourceRef.id,
    sourceType: "oauth2-refresh-token" as const,
    tokenServiceInstanceId,
  };
  const revision: AgentRevision = {
    ...model,
    plugins: {
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      plugins: { [install.id]: selection },
    },
    credentialSources: [...model.credentialSources!, pluginSource],
    credentialDeployment: {
      ...deployment,
      networkAccessPolicy: {
        allowed: [...deployment.networkAccessPolicy.allowed, request, ...discovery],
      },
      bindings: [...deployment.bindings, pluginBinding],
      injectionPolicies: [
        ...deployment.injectionPolicies,
        {
          bindingRef: pluginBinding.bindingRef,
          allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
        },
      ],
    },
  };
  return { revision, destination, request, pluginBinding, pluginSource };
}

async function stagedModelFixture({
  nativeSourceOwner,
  harnessId,
  agentGrant,
  skill,
  sandboxNetworkPolicyDefaults,
  configuration = openShellWorkspaceHarnessConfiguration(),
}: {
  nativeSourceOwner: boolean;
  harnessId: "openclaw" | "codex";
  agentGrant: boolean;
  skill?: "google" | "graph";
  sandboxNetworkPolicyDefaults?: readonly SandboxNetworkPolicyDefault[];
  configuration?: ReturnType<typeof openShellWorkspaceHarnessConfiguration>;
}) {
  const gateway = workspaceGatewayClient();
  const backend = backendFor(gateway);
  const selection = {
    id: "openshell-sandbox",
    backend: nativeSourceOwner
      ? { ...backend, drivers: { ...backend.drivers, token_service: "openshell-token-service" } }
      : backend,
    ...(sandboxNetworkPolicyDefaults && { sandboxNetworkPolicyDefaults }),
  };
  const driver = new ManagedOpenShellSandbox(configuration, selection);
  const fixture = runtimeSandboxFixture(driver, { harnessId });
  fixture.requirements.workspaceMounts = [];
  fixture.requirements.credentialAttachments = [];
  const grant = {
    id: "model",
    binary: "/app/bin/model-client",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  const request = {
    binary: grant.binary,
    host: grant.host,
    ports: grant.ports,
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const binding = {
    bindingRef: "model",
    sourceRef: {
      kind: "credential_source" as const,
      namespaceId: fixture.revision.namespaceId,
      id: "cs_fixture",
    },
    consumer: { kind: "model" as const, providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
  };
  const model: AgentRevision = {
    ...completeSandboxRevision(fixture.revision, {
      method: "credential_source",
      sourceId: binding.sourceRef.id,
      sourceType: "static",
      tokenServiceInstanceId: "tokens-fixture",
    }),
    credentialSources: [
      {
        sourceId: binding.sourceRef.id,
        sourceType: "static",
        tokenServiceInstanceId: "tokens-fixture",
      },
    ],
    executionAdmission: { version: 8, mode: "standalone" },
    sandboxPolicy: driver.admitNetworkPolicy(agentGrant ? [grant] : [], 1),
    credentialDeployment: {
      driver: {
        id: driver.id,
        implementation: driver.implementation,
        configurationId: "a".repeat(64),
      },
      proxyDriverId: driver.id,
      networkAccessPolicy: {
        allowed: agentGrant
          ? [{ binary: grant.binary, host: grant.host, ports: grant.ports }]
          : [request],
      },
      bindings: [binding],
      injectionPolicies: [
        {
          bindingRef: binding.bindingRef,
          allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
        },
      ],
    },
  };
  const revision = skill
    ? (await withSkillRead(model, skill === "graph" ? inbox : collection)).revision
    : model;
  if (skill === "graph") {
    fixture.requirements.command = harnessRuntimeCommand(`(() => {
require("node:fs").writeFileSync(process.env.MARKER, process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? "");
return;
${NATIVE_WORKER_ENTRYPOINT}
})();`);
  }
  const context = { ...fixture.context, revision, requirements: fixture.requirements };
  const live = { policy: {} as Record<string, unknown>, version: 1 };
  gateway.createSandbox = async (request) => {
    const sandbox = storedSandbox(request, {
      id: SANDBOX_FIXTURE_ID,
      resourceVersion: "1",
      phase: "SANDBOX_PHASE_READY",
    });
    live.policy = structuredClone(request.spec.policy as Record<string, unknown>);
    gateway.sandboxes.set(sandbox.name, sandbox);
    return sandbox;
  };
  gateway.getService = async (_workspace, name) =>
    harnessService(name, "", "http://codex.example.test:8080/");
  gateway.getPolicyStatus = async () => ({
    policy: live.policy,
    version: live.version,
    activeVersion: live.version,
    state: "POLICY_STATUS_LOADED",
  });
  gateway.updatePolicy = async ({ policy }) => {
    live.policy = structuredClone(policy);
    live.version += 1;
  };
  await driver.ensureNamespace(context);
  const modelTarget = await driver.provisionStagedHarness(context);
  const sandbox = [...gateway.sandboxes.values()][0]!;
  return {
    gateway,
    driver,
    fixture,
    grant,
    request,
    binding,
    revision,
    context,
    live,
    modelTarget,
    sandbox,
  };
}

async function managedGoogleWithdrawalFixture() {
  const { gateway, driver, revision, context, live, modelTarget, sandbox } =
    await stagedModelFixture({
      nativeSourceOwner: true,
      harnessId: "openclaw",
      agentGrant: false,
      skill: "google",
    });
  const bindings = revision.credentialDeployment!.bindings;
  const providers = bindings.map(({ sourceRef }) => openShellProviderName(sourceRef.id));
  gateway.sandboxes.set(sandbox.name, {
    ...sandbox,
    spec: { ...sandbox.spec!, providers: [...(sandbox.spec!.providers as string[]), ...providers] },
  });
  const snapshot = revision.sandboxPolicy!;
  const idle = live.policy;
  await driver.applyNetworkPolicy(context, {
    snapshot,
    expectedProviderVersion: sandbox.resourceVersion!,
    operationId: revision.id,
  });
  gateway.getSandboxConfig = async (workspace) => ({
    workspace,
    policy: live.policy,
    version: live.version,
    configuration_admitted: true,
  });
  return { gateway, driver, context, live, modelTarget, sandbox, snapshot, bindings, idle };
}

export async function verifyManagedGoogleWithdrawal(): Promise<void> {
  const { driver, context, live, modelTarget, snapshot, bindings } =
    await managedGoogleWithdrawalFixture();
  const rules = live.policy.network_policies as Record<
    string,
    { endpoints: { path?: string; deny_rules?: unknown }[] }
  >;
  const list = Object.values(rules)
    .flatMap(({ endpoints }) => endpoints)
    .find(({ path }) => path === collection);
  assert.ok(list?.deny_rules);
  const withdraw = () =>
    driver.withdrawStagedCredentialRoute(context, modelTarget.sandboxId, bindings[1]!.bindingRef);
  // Only the earlier list policy can omit the denial. A changed path still blocks withdrawal.
  list.path = "/gmail/v1/users/me/threads";
  await assert.rejects(withdraw(), /differs from the admitted credential routes/);
  list.path = collection;
  delete list.deny_rules;
  await assert.rejects(
    driver.observeNetworkPolicy(context, snapshot),
    /differs from its admitted baseline/,
  );
  await withdraw();
  const next = live.policy.network_policies as typeof rules;
  const paths = Object.values(next).flatMap(({ endpoints }) => endpoints.map(({ path }) => path));
  assert.ok(!paths.includes(collection));
  assert.ok(paths.includes("/v1/responses"));
}

export async function verifyRetainedModelDefaultWithdrawal(): Promise<void> {
  const { gateway, driver, context, live, modelTarget, sandbox, snapshot, bindings, idle } =
    await managedGoogleWithdrawalFixture();
  // Earlier revisions could retain this inspected default alongside the model.
  // Reconstruct the saved snapshot, creation digest and loaded rules without
  // granting the default to the current Installation.
  const retained = {
    name: "retained",
    binaries: [{ path: "/usr/bin/python3" }],
    endpoints: [
      {
        host: "*.openai.com",
        ports: [443],
        protocol: "rest",
        access: "NETWORK_ACCESS_PRESET_READ_ONLY",
      },
    ],
  };
  const withDefault = (policy: Record<string, unknown>) => ({
    ...policy,
    network_policies: { ...(policy.network_policies as Record<string, unknown>), retained },
  });
  const saved = { ...snapshot, defaults: { ...snapshot.defaults, retained } };
  const revision = { ...context.revision, sandboxPolicy: saved };
  const target = { ...context, revision };
  const attached = gateway.sandboxes.get(sandbox.name)!;
  gateway.sandboxes.set(sandbox.name, {
    ...attached,
    annotations: {
      ...attached.annotations,
      "openclaw.dev/managed-policy-baseline-v1": openShellPolicyBaselineDigest(withDefault(idle)),
    },
  });
  live.policy = withDefault(live.policy);
  const conflict = /default network rule covers the model credential host/;
  await assert.rejects(driver.observeNetworkPolicy(target, saved), conflict);
  await assert.rejects(
    driver.applyNetworkPolicy(target, {
      snapshot: saved,
      expectedProviderVersion: sandbox.resourceVersion!,
      operationId: revision.id,
    }),
    conflict,
  );

  const withdraw = (bindingRef: string) =>
    driver.withdrawStagedCredentialRoute(target, modelTarget.sandboxId, bindingRef);
  // The wildcard still covers the model. Only the unrelated Google route can go.
  const before = structuredClone(live.policy);
  await assert.rejects(
    withdraw(bindings[0]!.bindingRef),
    /still permits the selected credential path/,
  );
  assert.deepEqual(live.policy, before);
  const networks = before.network_policies as Record<string, { endpoints: { path?: string }[] }>;
  const selected = Object.keys(networks).filter((name) =>
    networks[name]!.endpoints.some(({ path }) => path === collection),
  );
  assert.equal(selected.length, 1);
  delete networks[selected[0]!];
  // A policy update alone cannot confirm removal. Keep the loaded reduction and
  // retry confirmation only after the effective view loses the selected route.
  const readEffective = gateway.getSandboxConfig!;
  const stale = structuredClone(live.policy);
  gateway.getSandboxConfig = async (workspace) => ({
    workspace,
    policy: stale,
    version: live.version,
    configuration_admitted: true,
  });
  await assert.rejects(
    withdraw(bindings[1]!.bindingRef),
    /effective reduced Sandbox policy is unconfirmed/,
  );
  assert.deepEqual(live.policy, before);
  const reducedVersion = live.version;
  gateway.getSandboxConfig = readEffective;
  await withdraw(bindings[1]!.bindingRef);
  assert.equal(live.version, reducedVersion);
  assert.deepEqual(live.policy, before);
}

export async function verifyManagedCodexModelPolicy(): Promise<void> {
  const configuration = openShellWorkspaceHarnessConfiguration();
  // A fixed Installation rule can share the generated model rules' prefix.
  configuration.policy.networkPolicies.push({
    name: "oce-staged-http-fixed",
    endpoints: [{ host: "example.org", ports: [443] }],
    binaries: [{ path: "/app/bin/model-client" }],
  });
  const { gateway, driver, binding, revision, context, live, modelTarget, sandbox } =
    await stagedModelFixture({
      nativeSourceOwner: true,
      harnessId: "codex",
      agentGrant: false,
      configuration,
    });
  const snapshot = revision.sandboxPolicy!;
  const idle = live.policy;
  // The Proxy has attached the existing Provider. Follow Compute's observe, apply and
  // observe sequence for a model with no Git binding or matching Agent network grant.
  const idleProviders = sandbox.spec!.providers;
  assert.ok(Array.isArray(idleProviders));
  gateway.sandboxes.set(sandbox.name, {
    ...sandbox,
    spec: {
      ...sandbox.spec!,
      providers: [...idleProviders, openShellProviderName(binding.sourceRef.id)],
    },
  });
  const before = await driver.observeNetworkPolicy(context, snapshot);
  assert.equal(before.matches, false);
  const apply = () =>
    driver.applyNetworkPolicy(context, {
      snapshot,
      expectedProviderVersion: before.resourceVersion,
      operationId: revision.id,
    });
  await apply();
  const active = await driver.observeNetworkPolicy(context, snapshot);
  assert.equal(active.state, "applied");
  assert.equal(active.matches, true);

  // A different path under the same generated rule name must fail even on retry.
  const admitted = live.policy;
  const changed = structuredClone(admitted);
  const rules = changed.network_policies as Record<
    string,
    { endpoints: { rules: { allow: { path: string } }[] }[] }
  >;
  const model = Object.entries(rules).find(([, rule]) =>
    rule.endpoints.some((endpoint) => "credential_binding" in endpoint),
  );
  assert.ok(model);
  const request = model[1].endpoints[0]!.rules[0]!.allow;
  assert.equal(request.path, "/v1/responses");
  request.path = "/v1/unadmitted";
  live.policy = changed;
  const version = live.version;
  const conflict = /Live Sandbox policy differs from its admitted baseline/;
  await assert.rejects(driver.observeNetworkPolicy(context, snapshot), conflict);
  await assert.rejects(apply(), conflict);
  assert.equal(live.version, version, "a conflicting policy must never be overwritten");

  live.policy = admitted;
  gateway.getSandboxConfig = async (workspace) => ({
    workspace,
    policy: live.policy,
    version: live.version,
    configuration_admitted: true,
  });
  await driver.withdrawStagedCredentialRoute(context, modelTarget.sandboxId, binding.bindingRef);
  assert.deepEqual(live.policy, idle);
  await driver.withdrawStagedCredentialRoute(context, modelTarget.sandboxId, binding.bindingRef);
  assert.deepEqual(live.policy, idle);
}

export async function verifyStagedModelPolicyObservation(
  t: TestContext,
  modelPolicy: "agent-grant" | "preset-route" = "agent-grant",
  nativeSourceOwner = false,
): Promise<void> {
  const {
    gateway,
    driver,
    fixture,
    grant,
    request,
    binding,
    revision,
    context,
    live,
    modelTarget,
    sandbox,
  } = await stagedModelFixture({
    nativeSourceOwner,
    harnessId: "openclaw",
    agentGrant: modelPolicy === "agent-grant",
    // The captured pre-direct command belongs to a revision without public reads.
    ...(!nativeSourceOwner && { sandboxNetworkPolicyDefaults: [] }),
  });
  {
    if (!nativeSourceOwner) {
      assertRetainedCommand(
        sandbox.spec!.command,
        "75de41052399dd8e92105559b7cb38cab5a183a5c22c9e85543e1b3c4ad9fdc8",
      );
    }
    assert.deepEqual(await driver.provisionStagedHarness(context), modelTarget);
    assert.strictEqual(gateway.sandboxes.get(sandbox.name), sandbox);
  }
  const idle = sandbox.spec!.policy as Record<string, unknown> & {
    network_policies: Record<string, unknown>;
  };
  const provider = openShellProviderName(binding.sourceRef.id);
  gateway.sandboxes.set(sandbox.name, {
    ...sandbox,
    spec: { ...sandbox.spec!, providers: [provider] },
  });

  if (modelPolicy === "preset-route") {
    // With no Agent grant to reuse, activation installs a new exact inference rule.
    const snapshot = revision.sandboxPolicy!;
    assert.equal((await driver.observeNetworkPolicy(context, snapshot)).matches, false);
    await driver.applyNetworkPolicy(context, {
      snapshot,
      expectedProviderVersion: "1",
      operationId: revision.id,
    });
    assert.equal((await driver.observeNetworkPolicy(context, snapshot)).matches, true);
    const networks = live.policy.network_policies as Record<string, unknown>;
    const generated = Object.keys(networks).filter(
      (name) => !Object.hasOwn(idle.network_policies, name),
    );
    assert.equal(generated.length, 1);
    const name = generated[0]!;
    // A changed path under the expected name must not count as an admitted rule.
    const altered = structuredClone(networks[name]) as {
      endpoints: { rules: { allow: { path: string } }[] }[];
    };
    altered.endpoints[0]!.rules[0]!.allow.path = "/v1/unadmitted";
    live.policy = { ...live.policy, network_policies: { ...networks, [name]: altered } };
    await assert.rejects(
      driver.observeNetworkPolicy(context, snapshot),
      /Live Sandbox policy differs from its admitted baseline/,
    );
    live.policy = {
      ...live.policy,
      network_policies: { ...networks, "oce-staged-http-unadmitted": networks[name] },
    };
    await assert.rejects(
      driver.observeNetworkPolicy(context, snapshot),
      /Live Sandbox policy differs from its admitted baseline/,
    );
    return;
  }

  // A serving model Sandbox created by main stores the request path in its REST rule,
  // with no endpoint selector. Recovery must observe that exact policy as already applied.
  const retained = {
    ...idle,
    network_policies: {
      ...idle.network_policies,
      "oce-agent-model": {
        name: "oce-agent-model",
        binaries: [{ path: grant.binary }],
        endpoints: [
          {
            host: grant.host,
            ports: [443],
            protocol: "rest",
            enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
            rules: [{ allow: { method: "POST", path: "/v1/responses" } }],
            credential_binding: { provider },
          },
        ],
      },
    },
  };
  live.policy = retained;
  async function assertBaselineMismatch(
    target: typeof context,
    snapshot: NonNullable<AgentRevision["sandboxPolicy"]>,
  ): Promise<void> {
    await assert.rejects(
      driver.observeNetworkPolicy(target, snapshot),
      /Live Sandbox policy differs from its admitted baseline/,
    );
  }
  assert.equal((await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches, true);
  for (const name of ["oce-proxy-credential-unadmitted", "oce-staged-http-unadmitted"]) {
    live.policy = {
      ...retained,
      network_policies: {
        ...retained.network_policies,
        [name]: retained.network_policies["oce-agent-model"],
      },
    };
    await assertBaselineMismatch(context, revision.sandboxPolicy!);
  }
  live.policy = retained;

  await driver.applyNetworkPolicy(context, {
    snapshot: revision.sandboxPolicy!,
    expectedProviderVersion: "1",
    operationId: revision.id,
  });
  assert.deepEqual(live.policy, retained, "new model-only policy keeps the same canonical shape");
  assert.equal((await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches, true);

  // A new revision combines the model with native Git. The Proxy, rather than the
  // generic Sandbox compiler, owns Git's exact service-query authorization.
  const repositoryGrants = [{ repository: "fixture/repository", access: "read" }] as const;
  const repositoryRequests = openShellRepositoryCredentialRequests(repositoryGrants);
  const repositoryBinding = {
    bindingRef: "repository",
    sourceRef: {
      kind: "credential_source",
      namespaceId: revision.namespaceId,
      id: "cs_repository",
    },
    consumer: { kind: "repository" },
    projection: { environment: "GITHUB_TOKEN" },
  } as const;
  const gatewayDigest = "sha256:" + "a".repeat(64);
  const agentDigest = "sha256:" + "b".repeat(64);
  const gatewayImage = `docker.io/example/gateway@${gatewayDigest}`;
  const agentImage = `docker.io/example/agent@${agentDigest}`;
  const workspaceUrl = `wss://gateway.example.test${workspaceNodePathFor(revision.namespaceId, revision.agentId)}`;
  const repositoryRevision: AgentRevision = {
    ...revision,
    id: "rev_00000000-0000-4000-8000-000000000002",
    gatewayManagedMode: true,
    compute: {
      ...revision.compute,
      runtimeInputs: encodeReplacementRuntime({
        scope: "repository-policy",
        gateway: gatewayImage,
        agent: agentImage,
        compatibility: "a".repeat(64),
        workspace: { url: workspaceUrl, mode: "service" },
      }),
    },
    credentialSources: [
      ...revision.credentialSources!,
      {
        sourceId: repositoryBinding.sourceRef.id,
        sourceType: "github-app-installation",
        tokenServiceInstanceId: "tokens-fixture",
      },
    ],
    repositoryCredentials: {
      authorization: "credential_source",
      driver: { id: "repository", implementation: "github" },
      bindings: [
        {
          repositoryRef: "repository",
          profile: "github-repository",
          backendId: "github-primary",
          grant: { providerInstanceId: "github", repositoryId: "42", grantId: "repository" },
        },
      ],
    },
    sandboxPolicy: {
      ...revision.sandboxPolicy!,
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(repositoryGrants, repositoryGrants)!,
    },
    credentialDeployment: {
      ...revision.credentialDeployment!,
      bindings: [binding, repositoryBinding],
      networkAccessPolicy: {
        allowed: [
          ...revision.credentialDeployment!.networkAccessPolicy.allowed,
          ...repositoryRequests,
          // Also exercise an Installation ceiling that admits the optional public
          // metadata GET. Its generated HTTP rule belongs to the idle policy.
          ...(nativeSourceOwner
            ? [githubRepositoryMetadataRequest(repositoryGrants[0].repository)]
            : []),
        ],
      },
      injectionPolicies: [
        {
          ...revision.credentialDeployment!.injectionPolicies[0]!,
          allowedRequests: [
            { ...request, presentation: { header: "authorization" } },
            {
              presentation: { header: "authorization" },
              ...request,
              requestPolicy: { type: "http", method: "POST", path: "/v1/chat/completions" },
            },
          ],
        },
        {
          bindingRef: repositoryBinding.bindingRef,
          allowedRequests: repositoryRequests.map((request) => ({
            ...request,
            presentation: { header: "authorization" },
          })),
        },
      ],
    },
  };
  const repositoryContext = {
    ...context,
    revision: repositoryRevision,
    requirements: {
      ...context.requirements,
      image: gatewayImage,
      ...{
        command: harnessRuntimeCommand(`(() => {
require("node:fs").writeFileSync(process.env.MARKER, process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? "");
return;
${NATIVE_WORKER_ENTRYPOINT}
})();`),
      },
      environment: [
        ...context.requirements.environment,
        { name: "OCE_INSPECTED_WORKSPACE_NODE_URL", value: workspaceUrl },
      ],
      labels: { ...context.requirements.labels, "openclaw.dev/revision": repositoryRevision.id },
    },
  };
  const readSecret = repositoryContext.kubernetes.read;
  repositoryContext.kubernetes.read = async (request) =>
    request.metadata.name === "workspace-node"
      ? workspaceNodeSetupSecret(
          request.metadata,
          repositoryRevision.namespaceId,
          repositoryRevision.agentId,
          workspaceNodeSetupSecretData({
            url: workspaceUrl,
            bootstrapToken: fixture.nodeSetup.bootstrapToken,
            expiresAtMs: fixture.nodeSetup.expiresAtMs,
          }),
        )
      : readSecret(request);
  // Exercise native Repository composition on a fresh target; the staged recipient must not
  // enter the old prepared Git broker or attach its Provider before Proxy configuration.
  gateway.sandboxes.clear();
  const repositoryTarget = await driver.provisionStagedHarness(repositoryContext);
  const repositorySandboxName = driver.harnessResource(repositoryContext).resourceName;
  const repositorySandbox = gateway.sandboxes.get(repositorySandboxName)!;
  {
    assert.deepEqual(await driver.provisionStagedHarness(repositoryContext), repositoryTarget);
    assert.strictEqual(gateway.sandboxes.get(repositorySandboxName), repositorySandbox);
  }
  const repositoryProvider = nativeSourceOwner
    ? openShellProviderName(repositoryBinding.sourceRef.id)
    : openShellCredentialProviderName(repositoryBinding);
  const idleProviders = repositorySandbox.spec!.providers;
  assert.ok(Array.isArray(idleProviders));
  assert.equal(idleProviders.includes(repositoryProvider), false);
  assert.equal(Object.hasOwn(repositorySandbox.spec!.environment ?? {}, "GITHUB_TOKEN"), false);
  // Use the Sandbox's actual startup settings with stock Git. Its credential lookup must
  // receive only the projected marker for the saved HTTPS repository and no other origin/path.
  const marker = `openshell:resolve:env:s${"a".repeat(64)}_GITHUB_TOKEN`;
  const repositoryEnvironment = repositorySandbox.spec!.environment;
  assert.ok(
    typeof repositoryEnvironment === "object" &&
      repositoryEnvironment !== null &&
      !Array.isArray(repositoryEnvironment),
  );
  const gitEnvironment: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    HOME: "/tmp",
    GITHUB_TOKEN: marker,
  };
  for (const [name, value] of Object.entries(repositoryEnvironment)) {
    if (name.startsWith("GIT_")) {
      assert.ok(typeof value === "string");
      gitEnvironment[name] = value;
    }
  }
  const credential = (host: string, path: string, protocol = "https") =>
    spawnSync("/usr/bin/git", ["credential", "fill"], {
      cwd: "/tmp",
      env: gitEnvironment,
      encoding: "utf8",
      input: `protocol=${protocol}\nhost=${host}\npath=${path}\n\n`,
    });
  const allowedCredential = credential("github.com", `${repositoryGrants[0]!.repository}.git`);
  assert.equal(allowedCredential.status, 0);
  assert.match(allowedCredential.stdout, /^username=x-access-token$/m);
  assert.ok(allowedCredential.stdout.includes(`password=${marker}\n`));
  for (const denied of [
    credential("github.com", "fixture/unapproved.git"),
    credential("github.com", `${repositoryGrants[0]!.repository}.git/unapproved`),
    credential("github.com.evil.test", `${repositoryGrants[0]!.repository}.git`),
    credential("github.com", `${repositoryGrants[0]!.repository}.git`, "http"),
  ]) {
    assert.notEqual(denied.status, 0);
    assert.equal(denied.stdout.includes(marker), false);
  }
  const repositoryIdle = repositorySandbox.spec!.policy as Record<string, unknown>;
  {
    // Landlock must allow reading both image-owned Git configurations
    // and executing the helper without granting write access.
    const filesystem = repositoryIdle.filesystem as { read_only: string[]; read_write: string[] };
    for (const file of [
      "/usr/local/lib/oce/openshell-public-git.gitconfig",
      "/usr/local/lib/oce/openshell-worker.gitconfig",
      "/usr/local/lib/oce/openshell-git-credential.cjs",
    ]) {
      const coversFile = (grant: string) =>
        file === grant || file.startsWith(grant.endsWith("/") ? grant : grant + "/");
      assert.ok(filesystem.read_only.some(coversFile), file);
      assert.equal(filesystem.read_write.some(coversFile), false, file);
    }
  }
  const repositoryRoutes = narrowOpenShellRepositoryRoutes(
    repositoryRevision,
    compileOpenShellCredentialPolicy(
      repositoryRevision.credentialDeployment!,
      repositoryRevision.sandboxPolicy!.defaults,
      nativeSourceOwner,
    ).credentialRoutes,
  );
  const combined = openShellRepositoryDeploymentPolicy(
    repositoryRevision,
    repositoryIdle,
    repositoryRoutes,
    nativeSourceOwner,
  ).combined as Record<string, unknown> & {
    network_policies: Record<string, Record<string, unknown>>;
  };
  gateway.sandboxes.set(repositorySandboxName, {
    ...repositorySandbox,
    spec: {
      ...repositorySandbox.spec!,
      providers: [...idleProviders, provider, repositoryProvider],
      policy: combined,
    },
  });
  live.policy = combined;
  const discoveryEntry = Object.entries(combined.network_policies).find(([, rule]) =>
    (rule.endpoints as Record<string, unknown>[]).some(
      (endpoint) => endpoint.path === "/fixture/repository.git/info/refs",
    ),
  );
  assert.ok(discoveryEntry);
  const discovery = (discoveryEntry[1].endpoints as Record<string, unknown>[])[0]!;
  const allowed = (discovery.rules as { allow: Record<string, unknown> }[])[0]!.allow;
  assert.deepEqual(allowed, {
    method: "GET",
    path: "/fixture/repository.git/info/refs",
    query: { service: { glob: "git-upload-pack" } },
  });
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    true,
  );
  // Feed the Driver's actual preparation into the local supervisor. Managed renewal
  // uses GITHUB_TOKEN directly, while the model may use a Source-specific alias.
  await verifyWorkerGitActivation(
    t,
    repositorySandbox.spec!.command,
    repositoryGrants[0].repository,
    marker,
    nativeSourceOwner
      ? openShellSourceCredentialEnvironment(binding.sourceRef.id)
      : "OPENAI_API_KEY",
    async (run) => {
      gateway.execSandbox = async ({ command, stdin }) => run(command, stdin);
      await driver.prepareStagedHarness(repositoryContext, [
        {
          bindingRef: binding.bindingRef,
          environment: binding.projection.environment,
          placeholder: { kind: "runtime" },
        },
        {
          bindingRef: repositoryBinding.bindingRef,
          environment: repositoryBinding.projection.environment,
          placeholder: { kind: "runtime" },
        },
      ]);
    },
  );

  const stagedEntry = Object.entries(combined.network_policies).find(([name]) =>
    name.startsWith("oce-staged-http-"),
  );
  assert.ok(stagedEntry, "multiple model requests require staged HTTP policy rules");
  const extraStaged = structuredClone(combined);
  extraStaged.network_policies["oce-staged-http-unadmitted"] = structuredClone(stagedEntry[1]);
  live.policy = extraStaged;
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    false,
  );
  const alteredStaged = structuredClone(combined);
  const alteredEndpoint = (
    alteredStaged.network_policies[stagedEntry[0]]!.endpoints as Record<string, unknown>[]
  )[0]!;
  (alteredEndpoint.rules as { allow: Record<string, unknown> }[])[0]!.allow.path = "/v1/unadmitted";
  live.policy = alteredStaged;
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    false,
  );

  // Prefixes partition reconciliation ownership; they do not authorize extra routes.
  const unadmittedRoute = structuredClone(combined);
  unadmittedRoute.network_policies["oce-proxy-credential-unadmitted"] = structuredClone(
    discoveryEntry[1],
  );
  live.policy = unadmittedRoute;
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    false,
  );

  // A disjoint rule passes the Git overlap check. Only the revision's fixed
  // policy digest can reject it on a managed Sandbox.
  const changedBaseline = structuredClone(combined);
  changedBaseline.network_policies["unadmitted-fixed"] = {
    name: "unadmitted-fixed",
    binaries: [{ path: "/usr/bin/curl" }],
    endpoints: [{ host: "unapproved.example.org", ports: [443] }],
  };
  live.policy = changedBaseline;
  await assertBaselineMismatch(repositoryContext, repositoryRevision.sandboxPolicy!);

  // A broad discovery query or a missing Git rule must not be accepted as ready.
  const queryless = structuredClone(combined);
  const querylessEndpoint = (
    queryless.network_policies[discoveryEntry[0]]!.endpoints as Record<string, unknown>[]
  )[0]!;
  delete (querylessEndpoint.rules as { allow: Record<string, unknown> }[])[0]!.allow.query;
  live.policy = queryless;
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    false,
  );
  const missing = structuredClone(combined);
  delete missing.network_policies[discoveryEntry[0]];
  live.policy = missing;
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    false,
  );
}

export async function verifyStagedCodexAccountProjection(t: TestContext): Promise<void> {
  await verifyCodexAccountLaunch(t);
  await verifyCodexAccountLaunch(t, openShellSourceCredentialEnvironment("cs_codex_fixture"));
  // The supervisor used for revisions with direct bindings carries the same account.
  await verifyCodexAccountLaunch(t, openShellSourceCredentialEnvironment("cs_codex_fixture"), true);
}

async function verifyCodexAccountLaunch(
  t: TestContext,
  runtimeEnvironment?: string,
  forwardDirectPlaceholders = false,
): Promise<void> {
  const account = { accountId: "account-fixture", planType: "business", isFedramp: false };
  const home = await temporaryDirectory(t, "staged-codex-account-");
  const marker = join(home, "launch.json");
  const key = runtimeEnvironment ?? "CODEX_ACCESS_TOKEN";
  const handle = `s${"a".repeat(64)}_${key}`;
  // Run the actual Codex JWT prelude. An observer stands in for the final Harness process.
  const launch = sandboxCommand(
    harnessRuntimeCommand(`require("node:fs").writeFileSync(process.env.MARKER, JSON.stringify({
      token: process.env.CODEX_ACCESS_TOKEN,
      account: JSON.parse(process.env.OCE_CODEX_CHATGPT_ACCOUNT),
      workerExecutionPresent: Object.hasOwn(process.env, "OPENCLAW_NODE_WORKER_EXECUTION")
    }));`),
    [],
    false,
    "chatgptAuthTokens",
    undefined,
  );
  const nodeArgs = launch.slice(RUNTIME_WRAPPER_COMMAND.indexOf("node") + 1);
  const launcher = stagedHarnessSupervisor(
    [process.execPath, ...nodeArgs],
    undefined,
    forwardDirectPlaceholders,
  );
  const supervisor = spawn(process.execPath, ["-e", launcher], {
    env: {
      ...process.env,
      HOME: home,
      MARKER: marker,
      OPENCLAW_NODE_WORKER_EXECUTION: "inherited",
    },
    stdio: "ignore",
  });
  t.after(() => supervisor.kill());
  await waitFor(
    "Codex staged supervisor",
    () => existsSync(join(home, ".oce-staged-harness.sock")),
    5000,
  );
  const projection = {
    bindingRef: "model",
    environment: "CODEX_ACCESS_TOKEN",
    placeholder: { kind: "runtime" },
    runtimeEnvironment,
    account,
  };
  const prepare = spawnSync(process.execPath, ["-e", STAGED_HARNESS_PREPARE], {
    env: { ...process.env, HOME: home },
    input: JSON.stringify([projection]),
  });
  assert.equal(prepare.status, 0);
  const activate = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
    env: { ...process.env, HOME: home, [key]: `openshell:resolve:env:${handle}` },
  });
  assert.equal(activate.status, 0);
  await waitFor("Codex staged launch", () => existsSync(marker), 5000);
  const receipt = JSON.parse(readFileSync(marker, "utf8"));
  const [, payload, signature] = receipt.token.split(".");
  assert.equal(signature, "OPENSHELL-RESOLVE-ENV-" + handle);
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))[
    "https://api.openai.com/auth"
  ];
  assert.equal(claims.chatgpt_account_id, account.accountId);
  assert.equal(claims.chatgpt_plan_type, account.planType);
  assert.equal(claims.chatgpt_account_is_fedramp, account.isFedramp);
  assert.equal(receipt.workerExecutionPresent, false);

  // A well-formed handle for a different Source must not become this account's JWT.
  const wrong = spawnSync(process.execPath, nodeArgs, {
    env: {
      ...process.env,
      HOME: home,
      MARKER: join(home, "wrong.json"),
      OCE_CODEX_CHATGPT_ACCOUNT: JSON.stringify(receipt.account),
      CODEX_ACCESS_TOKEN: `openshell:resolve:env:s${"b".repeat(64)}_${openShellSourceCredentialEnvironment("cs_other_fixture")}`,
    },
    encoding: "utf8",
  });
  assert.match(
    wrong.stderr,
    /Codex OAuth requires an OpenShell refresh-managed credential binding/,
  );
  assert.equal(existsSync(join(home, "wrong.json")), false);
}

export async function verifyStagedNativeSourceProjection(t: TestContext): Promise<void> {
  const home = await temporaryDirectory(t, "staged-native-source-");
  const marker = join(home, "launch.json");
  const modelAlias = openShellSourceCredentialEnvironment("cs_model_fixture");
  const pluginAlias = openShellSourceCredentialEnvironment("cs_plugin_fixture");
  const modelPlaceholder = `openshell:resolve:env:s${"a".repeat(64)}_${modelAlias}`;
  const pluginPlaceholder = `openshell:resolve:env:s${"b".repeat(64)}_${pluginAlias}`;
  const launcher = stagedHarnessSupervisor([
    process.execPath,
    "-e",
    `${MANAGED_PLUGIN_CREDENTIAL_HELPER}
require("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify({
  model: process.env.OPENAI_API_KEY,
  plugin: process.env.GOOGLE_TOKEN,
  inheritedWorkerExecution: Object.hasOwn(process.env, "OPENCLAW_NODE_WORKER_EXECUTION"),
  pluginAccepted: isManagedPluginPlaceholder("GOOGLE_TOKEN", process.env.GOOGLE_TOKEN, { requireAlias: true }),
  wrongSourceAccepted: isManagedPluginPlaceholder("GOOGLE_TOKEN", process.env.OPENAI_API_KEY, { requireAlias: true }),
  modelAliasPresent: Object.hasOwn(process.env, ${JSON.stringify(modelAlias)}),
  pluginAliasPresent: Object.hasOwn(process.env, ${JSON.stringify(pluginAlias)}),
  aliasMapPresent: Object.hasOwn(process.env, ${JSON.stringify(managedCredentialAliasesEnvironment)})
}));`,
  ]);
  const supervisor = spawn(process.execPath, ["-e", launcher], {
    env: {
      ...process.env,
      HOME: home,
      [modelAlias]: "inherited-model-value",
      [pluginAlias]: "inherited-plugin-value",
      OPENCLAW_NODE_WORKER_EXECUTION: JSON.stringify({ pathPrepend: ["/unadmitted"] }),
      [managedCredentialAliasesEnvironment]: JSON.stringify({ GOOGLE_TOKEN: modelAlias }),
    },
    stdio: "ignore",
  });
  t.after(() => supervisor.kill());
  await waitFor(
    "native Source staged supervisor",
    () => existsSync(join(home, ".oce-staged-harness.sock")),
    5000,
  );
  const projections = [
    {
      bindingRef: "model",
      environment: "OPENAI_API_KEY",
      placeholder: { kind: "runtime" },
      runtimeEnvironment: modelAlias,
    },
    {
      bindingRef: "plugin",
      environment: "GOOGLE_TOKEN",
      placeholder: { kind: "runtime" },
      runtimeEnvironment: pluginAlias,
      plugin: true,
    },
  ];
  function prepare(plan: typeof projections) {
    const result = spawnSync(process.execPath, ["-e", STAGED_HARNESS_PREPARE], {
      env: { ...process.env, HOME: home },
      input: JSON.stringify(plan),
    });
    assert.equal(result.status, 0);
  }

  prepare(projections);

  // Activation must refuse a Provider placeholder for the wrong Source, before launching the Harness.
  const wrong = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
    env: {
      ...process.env,
      HOME: home,
      [modelAlias]: modelPlaceholder,
      [pluginAlias]: modelPlaceholder,
    },
  });
  assert.notEqual(wrong.status, 0);
  assert.equal(existsSync(marker), false);
  const activate = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
    env: {
      ...process.env,
      HOME: home,
      [modelAlias]: modelPlaceholder,
      [pluginAlias]: pluginPlaceholder,
    },
  });
  assert.equal(activate.status, 0);
  await waitFor("native Source staged launch", () => existsSync(marker), 5000);

  // Only the requested consumer projections survive; the native aliases and private mapping do not.
  const launch = JSON.parse(readFileSync(marker, "utf8"));
  assert.deepEqual(launch, {
    model: modelPlaceholder,
    plugin: pluginPlaceholder,
    inheritedWorkerExecution: false,
    pluginAccepted: true,
    wrongSourceAccepted: false,
    modelAliasPresent: false,
    pluginAliasPresent: false,
    aliasMapPresent: false,
  });
}

async function verifyPublicWorkerClone(t: TestContext, gitConfigFile: string): Promise<void> {
  const directory = await temporaryDirectory(t, "public-worker-git-");
  const { cert, key, certPath, keyPath } = await selfSigned(directory);
  const origin = await startGitSmartHttpFixture(t, {
    authorize: (header) => header === undefined,
    tls: {
      cert: Buffer.from(cert),
      key: Buffer.from(key),
      ca: Buffer.from(cert),
      keyFile: keyPath,
      certFile: certPath,
    },
  });
  const url = `${origin.origin}/${origin.repository}.git`;
  const config = join(directory, "worker.gitconfig");
  const bundle = join(directory, "ca-bundle.crt");
  // A second permitted origin relies on the system helper and redirects discovery.
  const other = await startGitSmartHttpFixture(t, {
    redirectFrom: "fixture/old",
    basicChallenge: true,
    authorize: (header) => header === `Basic ${Buffer.from("fixture:example").toString("base64")}`,
  });
  const system = join(directory, "system.gitconfig");
  writeFileSync(
    system,
    `[http]\nsslCAInfo = ${other.tls.certFile}\n[credential]\nhelper = store\n`,
  );
  await run("git", ["credential", "approve"], {
    cwd: directory,
    env: { HOME: directory, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: system },
    input: `url=${other.origin}\nusername=fixture\npassword=example\n\n`,
  });
  // The dedicated worker drops GIT_SSL_CAINFO and supplies GIT_CONFIG_SYSTEM.
  // Map the image's GitHub origin and Supervisor bundle to this private TLS fixture.
  const imageConfig = new URL(`../../deploy/runtime/${basename(gitConfigFile)}`, import.meta.url);
  writeFileSync(
    config,
    readFileSync(imageConfig, "utf8")
      .replace("/etc/gitconfig", system)
      .replaceAll("https://github.com", origin.origin)
      .replace("/run/openshell-supervisor-ca/material/ca-bundle.crt", bundle),
  );
  const env = {
    HOME: directory,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: config,
    GIT_TERMINAL_PROMPT: "0",
  };
  // Change only the CA. Disabling verification would now fail the negative control.
  writeFileSync(bundle, getCACertificates("bundled")[0]!);
  const untrusted = await run("git", ["ls-remote", url], {
    cwd: directory,
    env,
    allowFailure: true,
  });
  assert.notEqual(untrusted.code, 0);
  assert.ok(origin.traffic().connections > 0);
  assert.equal(origin.traffic().requests, 0);
  writeFileSync(bundle, cert);
  await run("git", ["clone", url, "public"], { cwd: directory, env });
  const head = await run("git", ["rev-parse", "HEAD"], { cwd: join(directory, "public") });
  assert.equal(head.stdout.trim(), await origin.ref("refs/heads/main"));
  const redirected = await run(
    "git",
    ["ls-remote", `${other.origin}/fixture/old.git`, "refs/heads/main"],
    {
      cwd: directory,
      env,
    },
  );
  assert.equal(redirected.stdout.trim(), `${await other.ref("refs/heads/main")}\trefs/heads/main`);
}

async function prepareLocalWorker(
  t: TestContext,
  command: unknown,
  prepare: (exec: (command: readonly string[], stdin: string) => number) => Promise<void>,
) {
  assert.ok(Array.isArray(command));
  const home = await temporaryDirectory(t, "staged-worker-");
  const receipt = join(home, "launch.json");
  const planPath = join(home, ".oce-staged-harness.json");
  const caPath = join(home, "ca.pem");
  writeFileSync(caPath, getCACertificates("bundled")[0]!);
  const environment = { ...process.env, HOME: home, MARKER: receipt, NODE_EXTRA_CA_CERTS: caPath };
  const localNodeArgs = (command: readonly string[]) => {
    const args = command.slice(RUNTIME_WRAPPER_COMMAND.indexOf("node") + 1);
    // The container already prepared its HOME and /sandbox mounts in this fixture.
    assert.match(
      args[1]!,
      /^require\("\/opt\/oce\/runtime\/openshell-bootstrap\.cjs"\)\.prepareManaged/,
    );
    args[1] = args[1]!.slice(args[1]!.indexOf("\n") + 1);
    return args;
  };
  // Run the production Sandbox supervisor and activation programs locally. Only the
  // unavailable container init binary and the boundary that observes the child differ.
  const supervisor = spawn(process.execPath, localNodeArgs(command), {
    env: environment,
    stdio: "ignore",
  });
  t.after(() => supervisor.kill());
  await waitFor(
    "staged worker socket",
    () => existsSync(join(home, ".oce-staged-harness.sock")),
    5000,
  );
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  writeFileSync(
    planPath,
    JSON.stringify({ ...plan, command: [process.execPath, ...localNodeArgs(plan.command)] }),
  );
  await prepare((command, stdin) => {
    const { status } = spawnSync(process.execPath, command.slice(1), {
      env: environment,
      input: stdin,
    });
    assert.ok(status !== null);
    return status;
  });
  return { home, receipt, environment };
}

// Keep the network and injection grants consistent so only the release can reject the change.
function credentialRoutes(policy: DeploymentPolicy, host: string) {
  const routes = [
    ...policy.networkAccessPolicy.allowed,
    ...policy.injectionPolicies.flatMap(({ allowedRequests }) => allowedRequests),
  ].filter((request) => request.host === host);
  assert.ok(routes.length);
  return routes;
}

export async function verifyPluginDirectReader(t: TestContext) {
  const { gateway, driver, revision, context, sandbox } = await stagedModelFixture({
    nativeSourceOwner: true,
    harnessId: "openclaw",
    agentGrant: false,
    skill: "graph",
  });
  const deployment = revision.credentialDeployment!;
  const { bindings } = deployment;
  // The Template narrows the release to one inbox GET. No calendar route is admitted.
  const { credentialRoutes: admitted } = compileOpenShellCredentialPolicy(deployment);
  const graphRoutes = admitted.filter(({ host }) => host === "graph.microsoft.com");
  assert.equal(graphRoutes.length, 1);
  assert.deepEqual(graphRoutes[0]?.rules, [{ allow: { method: "GET", path: inbox } }]);
  const wrongHost = structuredClone(deployment);
  for (const request of credentialRoutes(wrongHost, "graph.microsoft.com")) {
    Object.assign(request, { host: "untrusted.example" });
  }
  assert.throws(() => compileOpenShellCredentialPolicy(wrongHost), /unsupported/);
  const wrongMethod = structuredClone(deployment);
  for (const request of credentialRoutes(wrongMethod, "graph.microsoft.com")) {
    Object.assign(request.requestPolicy!, { method: "OPTIONS" });
  }
  assert.throws(() => compileOpenShellCredentialPolicy(wrongMethod), /unsupported/);

  // Replacing the declared wildcard would also change how the worker gets the placeholder.
  const substituted = structuredClone(deployment);
  for (const request of credentialRoutes(substituted, "graph.microsoft.com")) {
    Object.assign(request, { binary: "/usr/bin/curl" });
  }
  assert.throws(() => compileOpenShellCredentialPolicy(substituted), /unsupported/);
  const wrongSlot = structuredClone(deployment);
  Object.assign(wrongSlot.bindings[1]!.consumer, { requirement: "other" });
  assert.throws(() => compileOpenShellCredentialPolicy(wrongSlot), /unsupported/);
  const wrongEnv = structuredClone(deployment);
  Object.assign(wrongEnv.bindings[1]!.projection, { environment: "OTHER_TOKEN" });
  assert.throws(() => compileOpenShellCredentialPolicy(wrongEnv), /unsupported/);

  const providers = bindings.map(({ sourceRef }) => openShellProviderName(sourceRef.id));
  gateway.sandboxes.set(sandbox.name, {
    ...sandbox,
    spec: { ...sandbox.spec!, providers: [...(sandbox.spec!.providers as string[]), ...providers] },
  });
  const { receipt, environment } = await prepareLocalWorker(
    t,
    sandbox.spec!.command,
    async (run) => {
      gateway.execSandbox = async ({ command, stdin }) => run(command, stdin);
      await driver.prepareStagedHarness(
        context,
        bindings.map(({ bindingRef, projection }) => ({
          bindingRef,
          environment: projection.environment,
          placeholder: { kind: "runtime" },
        })),
      );
    },
  );
  // An explicitly shared account can use the reader without a separate direct Source.
  const modelKey = openShellSourceCredentialEnvironment("cs_fixture");
  const graphKey = openShellSourceCredentialEnvironment("cs_graph");
  const graphPlaceholder = "openshell:resolve:env:s" + "b".repeat(64) + "_" + graphKey;
  const activation = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
    env: {
      ...environment,
      [modelKey]: "openshell:resolve:env:s" + "a".repeat(64) + "_" + modelKey,
      [graphKey]: graphPlaceholder,
    },
  });
  assert.equal(activation.status, 0);
  await waitFor("Microsoft Graph worker launch", () => existsSync(receipt), 5000);
  const { toolData } = JSON.parse(readFileSync(receipt, "utf8"));
  assert.deepEqual(JSON.parse(toolData.directCredentialPlaceholders), {
    MICROSOFT_GRAPH_TOKEN: graphPlaceholder,
  });
}

async function verifyWorkerGitActivation(
  t: TestContext,
  command: unknown,
  repository: string,
  gitPlaceholder: string,
  modelEnvironment: string,
  prepare: (exec: (command: readonly string[], stdin: string) => number) => Promise<void>,
): Promise<void> {
  const { home, receipt, environment } = await prepareLocalWorker(t, command, prepare);
  const activateEnvironment = {
    ...environment,
    [modelEnvironment]: `openshell:resolve:env:s${"b".repeat(64)}_${modelEnvironment}`,
  };
  const wrong = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
    env: { ...activateEnvironment, GITHUB_TOKEN: "openshell:resolve:env:v2_GITHUB_TOKEN" },
  });
  assert.notEqual(wrong.status, 0);
  assert.equal(existsSync(receipt), false);
  const activate = spawnSync(process.execPath, ["-e", STAGED_HARNESS_ACTIVATE], {
    env: { ...activateEnvironment, GITHUB_TOKEN: gitPlaceholder },
  });
  assert.equal(activate.status, 0);
  await waitFor("staged worker launch", () => existsSync(receipt), 5000);
  const launch = JSON.parse(readFileSync(receipt, "utf8"));
  assert.deepEqual(launch, {
    gitConfigFile: "/usr/local/lib/oce/openshell-worker.gitconfig",
    toolData: { gitRepositories: repository, gitPlaceholder },
  });

  // Run the Runner configuration with stock Git. Only the immutable helper's
  // install location changes for this checkout; the issued marker comes from activation.
  const runtimeFiles = new URL("../../deploy/runtime/", import.meta.url);
  const config = join(home, "worker.gitconfig");
  writeFileSync(
    config,
    readFileSync(new URL("openshell-worker.gitconfig", runtimeFiles), "utf8").replace(
      "/usr/local/lib/oce/openshell-git-credential.cjs",
      '!exec \\"$RUNNER_NODE\\" \\"$RUNNER_GIT_HELPER\\"',
    ),
  );
  for (const [host, path, allowed] of [
    ["github.com", `${repository}.git`, true],
    ["github.com", "fixture/omitted.git", false],
    ["example.invalid", `${repository}.git`, false],
  ] as const) {
    const result: SpawnSyncReturns<string> = spawnSync("/usr/bin/git", ["credential", "fill"], {
      cwd: home,
      env: {
        HOME: home,
        GIT_CONFIG_SYSTEM: config,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        RUNNER_NODE: process.execPath,
        RUNNER_GIT_HELPER: fileURLToPath(new URL("openshell-git-credential.cjs", runtimeFiles)),
        OPENCLAW_WORKER_TOOL_DATA: JSON.stringify(launch.toolData),
      },
      encoding: "utf8",
      input: `protocol=https\nhost=${host}\npath=${path}\n\n`,
    });
    assert.equal(result.status === 0, allowed);
    assert.equal(result.stdout.includes(`password=${gitPlaceholder}\n`), allowed);
  }
}

export async function stagedManagedMcpPolicy(imported = false): Promise<void> {
  const gateway = workspaceGatewayClient();
  const configuration = openShellWorkspaceHarnessConfiguration();
  const occBackend = backendFor(gateway);
  const driver = new ManagedOpenShellSandbox(configuration, {
    id: "openshell-sandbox",
    implementation: "openshell",
    backend: occBackend,
  });
  const fixture = runtimeSandboxFixture(driver, { harnessId: "openclaw" });
  fixture.requirements.credentialAttachments = [];
  const modelGrant = {
    id: "model",
    binary: "/usr/local/bin/node",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  const { binary, host, ports } = modelGrant;
  const modelRequest = {
    binary,
    host,
    ports,
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const model: DeploymentCredentialBinding = {
    bindingRef: "model",
    sourceRef: {
      kind: "credential_source",
      namespaceId: fixture.revision.namespaceId,
      id: "cs_model",
    },
    consumer: { kind: "model", providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
  };
  const server = { name: "inventory", url: "https://inventory.example.test:8443/api/mcp" };
  const release = {
    id: "occ-plugin:Inventory@unversioned",
    name: "Inventory",
    skills: [],
    digest: "a".repeat(64),
    mcpServers: [server],
  };
  const install = imported
    ? mcpInstall(release, server)
    : managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1");
  assert.ok(install);
  const pluginId = install.id;
  const slot = install.slotId;
  const pluginSource = { ...model.sourceRef, id: "cs_plugin" };
  const tool = imported ? "inventory_read" : "slack_search_messages";
  const selection = {
    enabled: true,
    driverPolicy: {
      releaseSha256: install.digest,
      servers: { [slot]: { sourceId: pluginSource.id, toolNames: [tool] } },
    },
  };
  const description = await new OCCPluginDriver().describeDeployment({
    plugin: { catalog: "driver", pluginId },
    ...(imported && { release }),
    selection,
    connections: { [slot]: { default: pluginSource } },
  });
  const account = description.credentials[slot]?.default;
  assert.ok(account);
  // Feed the qualifier the session and invocation requirements from the selected Plugin release.
  const requests = description.networkRequirements
    .filter(({ id }) => account.requests.some((rule) => rule.networkRequirementId === id))
    .map(({ match }) => match);
  const pluginBinding: DeploymentCredentialBinding = {
    bindingRef: JSON.stringify(["plugin", pluginId, slot, "default"]),
    sourceRef: account.sourceRef,
    consumer: {
      kind: "plugin",
      pluginId,
      requirement: slot,
      connection: "default",
    },
    projection: account.projection,
  };
  const credentialDeployment: NonNullable<AgentRevision["credentialDeployment"]> = {
    driver: {
      id: driver.id,
      implementation: driver.implementation,
      configurationId: "a".repeat(64),
    },
    proxyDriverId: driver.id,
    networkAccessPolicy: { allowed: [{ binary, host, ports }, ...requests] },
    bindings: [model, pluginBinding],
    injectionPolicies: [
      {
        bindingRef: model.bindingRef,
        allowedRequests: [{ ...modelRequest, presentation: { header: "authorization" } }],
      },
      {
        bindingRef: pluginBinding.bindingRef,
        allowedRequests: requests.map((request) => ({
          ...request,
          presentation: { header: "authorization" },
        })),
      },
    ],
  };
  const revision: AgentRevision = {
    ...completeSandboxRevision(fixture.revision, {
      method: "credential_source",
      sourceId: model.sourceRef.id,
      sourceType: "static",
      tokenServiceInstanceId: "tokens",
    }),
    credentialSources: [model, pluginBinding].map(({ sourceRef }) => ({
      sourceId: sourceRef.id,
      sourceType: "static",
      tokenServiceInstanceId: "tokens",
    })),
    plugins: {
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      plugins: { [pluginId]: selection },
      ...(imported && { importedReleases: { [pluginId]: release } }),
    },
    sandboxPolicy: driver.admitNetworkPolicy([modelGrant], 1),
    executionAdmission: { version: 8, mode: "standalone" },
    credentialDeployment,
  };
  const proxy = new OpenShellCredentialProxyDriver({
    id: driver.id,
    implementation: driver.implementation,
    tokenServiceImplementation: "occ/token-service",
    backend: occBackend,
    sandbox: driver,
  });
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: credentialDeployment,
    }),
    true,
  );
  const nativeBackend = {
    ...occBackend,
    drivers: { sandbox: driver.id, token_service: "openshell-token-service" },
  };
  const nativeDriver = new ManagedOpenShellSandbox(configuration, {
    id: driver.id,
    implementation: driver.implementation,
    backend: nativeBackend,
  });
  const nativeProxy = new OpenShellCredentialProxyDriver({
    id: driver.id,
    implementation: driver.implementation,
    tokenServiceImplementation: "openshell/token-service",
    backend: nativeBackend,
    sandbox: nativeDriver,
  });
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: nativeDriver,
      proxy: nativeProxy,
      policy: credentialDeployment,
    }),
    true,
  );
  // Structural Driver-contract backstop: a Plugin Driver can describe two static credential
  // consumers whose Template permits both routes. The bundled catalog cannot currently
  // produce this pairing, so this does not claim a reachable bundled Plugin scenario.
  const sharedPluginSource = { ...pluginBinding.sourceRef, id: "cs_shared_plugin" };
  const pluginRequests = ["one", "two"].map((name) => ({
    binary: "/usr/local/bin/node",
    host: `${name}.example.test`,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET", path: "/api" },
  }));
  const pluginBindings = ["one", "two"].map((name): DeploymentCredentialBinding => ({
    bindingRef: JSON.stringify(["plugin", `fixture-plugin:${name}`, "token", "default"]),
    sourceRef: sharedPluginSource,
    consumer: {
      kind: "plugin",
      pluginId: `fixture-plugin:${name}`,
      requirement: "token",
      connection: "default",
    },
    projection: { environment: `PLUGIN_${name.toUpperCase()}_TOKEN` },
  }));
  const duplicateSource = {
    ...credentialDeployment,
    networkAccessPolicy: { allowed: pluginRequests },
    bindings: pluginBindings,
    injectionPolicies: pluginBindings.map(({ bindingRef }, index) => ({
      bindingRef,
      allowedRequests: [{ ...pluginRequests[index]!, presentation: { header: "authorization" } }],
    })),
  };
  assert.equal(gateway.sandboxes.size, 0);
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: nativeDriver,
      proxy: nativeProxy,
      policy: duplicateSource,
    }),
    false,
  );
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: duplicateSource,
    }),
    true,
  );
  const conflictingHeaders = {
    ...duplicateSource,
    injectionPolicies: duplicateSource.injectionPolicies.map((policy, index) =>
      index === 0
        ? policy
        : {
            ...policy,
            allowedRequests: policy.allowedRequests.map((rule) => ({
              ...rule,
              presentation: { header: "x-api-key" },
            })),
          },
    ),
  };
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: nativeDriver,
      proxy: nativeProxy,
      policy: conflictingHeaders,
    }),
    false,
  );
  assert.equal(
    supportsOpenShellCredentialDeployment({ sandbox: driver, proxy, policy: conflictingHeaders }),
    false,
  );
  assert.equal(gateway.sandboxes.size, 0);

  // Matching network and injection rules cannot move a managed credential off its reviewed endpoint.
  const movedRequests = requests.map((request) => ({ ...request, host: "mcp.example.test" }));
  const movedPolicy = {
    ...credentialDeployment,
    networkAccessPolicy: { allowed: [{ binary, host, ports }, ...movedRequests] },
    injectionPolicies: [
      credentialDeployment.injectionPolicies[0]!,
      {
        bindingRef: pluginBinding.bindingRef,
        allowedRequests: movedRequests.map((request) => ({
          ...request,
          presentation: { header: "authorization" },
        })),
      },
    ],
  };
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: movedPolicy,
    }),
    false,
  );

  const context = { ...fixture.context, revision, requirements: fixture.requirements };
  gateway.createSandbox = async (request) => {
    const sandbox = storedSandbox(request, {
      id: SANDBOX_FIXTURE_ID,
      resourceVersion: "1",
      serviceUrls: {},
    });
    gateway.sandboxes.set(sandbox.name, sandbox);
    return sandbox;
  };
  await driver.ensureNamespace(context);
  const target = await driver.provisionStagedHarness(context);
  const sandbox = [...gateway.sandboxes.values()].find(({ id }) => id === target.sandboxId);
  assert.ok(sandbox);
  // The controlled Gateway represents attachments made by the Proxy before policy apply.
  const modelProvider = openShellCredentialProviderName(model);
  const pluginProvider = openShellCredentialProviderName(pluginBinding);
  const attach = (providers: string[]) =>
    gateway.sandboxes.set(sandbox.name, {
      ...sandbox,
      spec: { ...sandbox.spec!, providers },
      resourceVersion: "2",
    });
  gateway.updatePolicy = async ({ policy, expectedResourceVersion }) => {
    const current = gateway.sandboxes.get(sandbox.name)!;
    assert.equal(expectedResourceVersion, current.resourceVersion);
    gateway.sandboxes.set(sandbox.name, { ...current, spec: { ...current.spec!, policy } });
  };
  const snapshot = revision.sandboxPolicy!;
  const application = { snapshot, expectedProviderVersion: "2", operationId: revision.id };
  // Native custody attaches Sources directly to the idle Sandbox before staging routes.
  attach([model, pluginBinding].map(({ sourceRef }) => openShellProviderName(sourceRef.id)));
  await nativeDriver.applyNetworkPolicy(context, application);
  assert.equal((await nativeDriver.observeNetworkPolicy(context, snapshot)).matches, true);
  attach([modelProvider, pluginProvider]);
  await driver.applyNetworkPolicy(context, application);
  assert.equal((await driver.observeNetworkPolicy(context, snapshot)).matches, true);
  const loaded = gateway.sandboxes.get(sandbox.name)!.spec!.policy as {
    network_policies: Record<string, { endpoints: Record<string, unknown>[] }>;
  };
  const pluginRule = Object.entries(loaded.network_policies).find(([, { endpoints }]) =>
    endpoints.some(({ host }) => host === install.endpoint.host),
  );
  assert.ok(pluginRule);
  const [ruleName, { endpoints }] = pluginRule;
  assert.match(ruleName, /^oce-staged-http-/);
  const endpoint = endpoints.find(({ host }) => host === install.endpoint.host);
  // The native policy permits the session methods and exactly the selected tool.
  assert.deepEqual(endpoint, {
    host: imported ? "inventory.example.test" : "mcp.slack.com",
    ports: [imported ? 8443 : 443],
    path: imported ? "/api/mcp" : "/mcp",
    protocol: "mcp",
    mcp: { strict_tool_names: true, versions: ["2025-03-26", "2025-06-18", "2025-11-25"] },
    enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
    rules: [
      { allow: { method: "ping" } },
      { allow: { method: "initialize" } },
      { allow: { method: "notifications/initialized" } },
      { allow: { method: "tools/list" } },
      { allow: { method: "tools/call", params: { name: { glob: tool } } } },
    ],
    credential_binding: { provider: pluginProvider },
  });
  // A known generated name is not authority for a changed route.
  assert.ok(endpoint);
  endpoint.path = "/unexpected";
  await assert.rejects(
    driver.observeNetworkPolicy(context, snapshot),
    /Live Sandbox policy differs from its admitted baseline/,
  );
}

export async function verifyStagedHarnessActivation(
  t: TestContext,
  nativeSourceOwner: boolean,
): Promise<void> {
  const directory = await temporaryDirectory(t, "staged-harness-");
  const marker = join(directory, "harness.json");
  const retained = join(directory, "retained");
  const privateRoot = join(directory, "private");
  const home = join(privateRoot, "home");
  const bootstrap = join(import.meta.dirname, "../../deploy/runtime/openshell-bootstrap.cjs");
  mkdirSync(retained);
  const gateway = workspaceGatewayClient();
  const configuration = openShellWorkspaceHarnessConfiguration();
  const driverConfiguration = {
    ...configuration,
    policy: {
      ...configuration.policy,
      networkPolicies: [
        ...configuration.policy.networkPolicies.map((rule) => ({
          ...rule,
          binaries: [{ path: "/usr/local/bin/node" }],
          endpoints: [
            { host: "api.openai.com", ports: [443, 9443] },
            { host: "status.example.test", ports: [443] },
          ],
        })),
        {
          name: "docs-egress",
          endpoints: [{ host: "docs.example.test", ports: [443] }],
          binaries: [{ path: "/usr/bin/curl" }],
        },
      ],
    },
  };
  const backend = backendFor(gateway);
  const selectedBackend = nativeSourceOwner
    ? {
        ...backend,
        drivers: { sandbox: "openshell-sandbox", token_service: "openshell-token-service" },
      }
    : backend;
  const driver = new ManagedOpenShellSandbox(driverConfiguration, {
    id: "openshell-sandbox",
    implementation: "openshell",
    backend: selectedBackend,
  });
  const fixture = runtimeSandboxFixture(driver, { harnessId: "openclaw" });
  fixture.requirements.credentialAttachments = [];
  fixture.requirements.environment.push({ name: "MARKER", value: marker });
  // Keep the real native worker program in the rendered launch command. The controlled
  // entrypoint records activation first, instead of requiring a complete OpenClaw runtime.
  fixture.requirements.command = harnessRuntimeCommand(`(() => {
require("node:fs").writeFileSync(process.env.MARKER, JSON.stringify({
  credential: process.env.OPENAI_API_KEY,
  pluginCredential: process.env.GOG_ACCESS_TOKEN,
  workerExecution: JSON.parse(process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? "null"),
  hasGitToken: Object.hasOwn(process.env, "GITHUB_TOKEN"),
  aliases: JSON.parse(process.env[${JSON.stringify(managedCredentialAliasesEnvironment)}]),
}));
setInterval(() => {}, 1000);
return;
${NATIVE_WORKER_ENTRYPOINT}
})();`);
  const modelSourceId = "cs_fixture";
  const base = completeSandboxRevision(fixture.revision, {
    method: "credential_source",
    sourceId: modelSourceId,
    sourceType: "static",
    tokenServiceInstanceId: "tokens",
  });
  const grant = {
    id: "model",
    binary: "/usr/local/bin/node",
    host: "api.openai.com",
    ports: [
      { from: 443, to: 443 },
      { from: 8443, to: 8443 },
    ],
  };
  const request = {
    binary: grant.binary,
    host: grant.host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const binding = {
    bindingRef: "model",
    sourceRef: {
      kind: "credential_source" as const,
      namespaceId: base.namespaceId,
      id: modelSourceId,
    },
    consumer: { kind: "model" as const, providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
  };
  const {
    revision,
    destination: gmail,
    request: googleRequest,
    pluginBinding,
    pluginSource,
  } = await withSkillRead(
    {
      ...base,
      credentialSources: [
        { sourceId: modelSourceId, sourceType: "static", tokenServiceInstanceId: "tokens" },
      ],
      executionAdmission: { version: 8, mode: "standalone" },
      sandboxPolicy: driver.admitNetworkPolicy([grant], 1),
      credentialDeployment: {
        driver: {
          id: driver.id,
          implementation: driver.implementation,
          configurationId: "a".repeat(64),
        },
        proxyDriverId: driver.id,
        networkAccessPolicy: {
          allowed: [{ binary: grant.binary, host: grant.host, ports: grant.ports }],
        },
        bindings: [binding],
        injectionPolicies: [
          {
            bindingRef: binding.bindingRef,
            allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
          },
        ],
      },
    },
    collection + "/**",
  );
  // ExecSandbox supplies the installed Provider keys. Only the admitted aliases may reach launch.
  const modelKey = nativeSourceOwner
    ? openShellSourceCredentialEnvironment(modelSourceId)
    : "OPENAI_API_KEY";
  const pluginKey = nativeSourceOwner
    ? openShellSourceCredentialEnvironment(pluginSource.sourceId)
    : "GOG_ACCESS_TOKEN";
  const fresh = "openshell:resolve:env:s" + "a".repeat(64) + "_" + modelKey;
  const freshPlugin = "openshell:resolve:env:s" + "b".repeat(64) + "_" + pluginKey;
  const context = { ...fixture.context, revision, requirements: fixture.requirements };
  const setup = {
    id: "staged-initial-workspace",
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
    defaultsId: "staged-defaults",
    completed: false,
    files: { "AGENTS.md": "Initial workspace" },
  };
  fixture.requirements.workspaceSetup = {
    id: setup.id,
    defaultsId: setup.defaultsId,
    secretKeyRef: { name: "workspace-setup", key: "setup.json" },
  };
  const readSecret = context.kubernetes.read;
  context.kubernetes.read = async (request) =>
    request.metadata.name === "workspace-setup"
      ? workspaceNodeSetupSecret(request.metadata, revision.namespaceId, revision.agentId, {
          "setup.json": Buffer.from(JSON.stringify(setup)).toString("base64"),
        })
      : readSecret(request);
  let supervisor: ChildProcess | undefined;
  let exited: Promise<unknown[]> | undefined;
  const nodeIndex = RUNTIME_WRAPPER_COMMAND.indexOf("node");
  // Keep the actual programs, adapting tini and image paths to the host fixture.
  const localNodeCommand = (command: readonly string[]) => [
    process.execPath,
    ...command
      .slice(nodeIndex + 1)
      .map((argument) =>
        argument
          .replaceAll("/opt/oce/runtime/openshell-bootstrap.cjs", bootstrap)
          .replaceAll("/opt/oce/managed/private", privateRoot)
          .replaceAll("/sandbox", retained),
      ),
  ];
  const events: string[] = [];
  const validateBindings = (policy: unknown, providers: readonly string[]) => {
    const networks =
      (
        policy as {
          network_policies?: Record<
            string,
            { endpoints?: { credential_binding?: { provider?: string } }[] }
          >;
        }
      )?.network_policies ?? {};
    for (const rule of Object.values(networks)) {
      for (const endpoint of rule.endpoints ?? []) {
        const provider = endpoint.credential_binding?.provider;
        if (provider && (!providers.includes(provider) || !gateway.providers.has(provider))) {
          throw new Error("FAILED_PRECONDITION: credential policy names an unattached Provider");
        }
      }
    }
  };

  // The controlled gateway runs the exact rendered programs as local subprocesses. It adapts
  // the unavailable container init binary and Sandbox HOME; it does not emulate their logic.
  gateway.createSandbox = async (request) => {
    const command = request.spec.command as readonly string[];
    const environment = request.spec.environment as Record<string, string>;
    // The pinned OpenShell server validates these limits before it creates a Sandbox.
    assert.ok(Object.values(environment).every((value) => Buffer.byteLength(value) <= 8192));
    assert.ok(command.length <= 256 && command[0] !== "");
    assert.ok(
      command.every((argument) => Buffer.byteLength(argument) <= 32768 && !argument.includes("\0")),
    );
    assert.ok(command.reduce((size, argument) => size + Buffer.byteLength(argument), 0) <= 262144);
    validateBindings(request.spec.policy, (request.spec.providers ?? []) as string[]);
    events.push("create-idle");
    const local = localNodeCommand(command);
    supervisor = spawn(local[0]!, local.slice(1), {
      env: {
        ...process.env,
        ...environment,
        HOME: home,
        OPENCLAW_WORKSPACE_DIR: join(retained, "oce/workspace"),
      },
      stdio: ["ignore", "ignore", "inherit"],
    });
    exited = once(supervisor, "exit");
    const record = storedSandbox(request, {
      id: SANDBOX_FIXTURE_ID,
      resourceVersion: "1",
      phase: "SANDBOX_PHASE_PROVISIONING",
      serviceUrls: {},
    });
    gateway.sandboxes.set(request.name, record);
    await waitFor(
      "staged supervisor socket",
      () => existsSync(join(home, ".oce-staged-harness.sock")),
      5000,
      {
        interval: 10,
      },
    );
    const planPath = join(home, ".oce-staged-harness.json");
    const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
      state: string;
      command: string[];
    };
    assert.equal(plan.state, "idle");
    assert.ok(Buffer.byteLength(JSON.stringify(plan.command)) > 8192);
    // The child was packed inside the supervisor command; adapt its decoded paths too.
    writeFileSync(planPath, JSON.stringify({ ...plan, command: localNodeCommand(plan.command) }));
    return record;
  };
  gateway.execSandbox = async (request) => {
    if (request.environment.OPENCLAW_EXECUTABLE !== undefined) {
      assert.deepEqual(JSON.parse(request.stdin), setup);
      // The controlled setup Exec receipt stands in for the container's native setup output.
      writeFileSync(join(retained, "oce/workspace/.oce-workspace-setup.json"), "{}");
      events.push("workspace-setup");
      return 0;
    }
    const result = spawnSync(process.execPath, request.command.slice(1), {
      env: {
        ...process.env,
        ...request.environment,
        HOME: home,
        [modelKey]: fresh,
        [pluginKey]: freshPlugin,
      },
      input: request.stdin,
      stdio: ["pipe", "ignore", "ignore"],
    });
    return result.status ?? 1;
  };
  gateway.stopSandbox = async ({ name }) => {
    const current = gateway.sandboxes.get(name);
    assert.ok(current);
    supervisor?.kill("SIGTERM");
    await exited;
    const stopped = { ...current, phase: "SANDBOX_PHASE_STOPPED" };
    gateway.sandboxes.set(name, stopped);
    return stopped;
  };
  t.after(async () => {
    if (supervisor?.exitCode === null && supervisor.signalCode === null) {
      supervisor.kill("SIGTERM");
      await exited;
    }
  });

  await driver.ensureNamespace(context);
  const proxy = new OpenShellCredentialProxyDriver({
    id: driver.id,
    implementation: driver.implementation,
    tokenServiceImplementation: nativeSourceOwner ? "openshell/token-service" : "occ/token-service",
    backend: selectedBackend,
    sandbox: driver,
  });
  const broadPluginGrant = {
    id: "plugin-broad",
    binary: googleRequest.binary,
    host: googleRequest.host,
    ports: googleRequest.ports,
  };
  const sameTuplePluginRequest = { ...googleRequest, binary: grant.binary, host: grant.host };
  const conflictingRequest = {
    ...googleRequest,
    host: grant.host,
    requestPolicy: { type: "http" as const, method: "GET", path: "/v1/responses" },
  };
  const installedDefaultPluginRequest = { ...googleRequest, host: "docs.example.test" };
  const duplicateModelGrant = { ...grant, id: "model-duplicate" };
  const agentRequest = {
    subject: "agent" as const,
    host: request.host,
    ports: request.ports,
    requestPolicy: request.requestPolicy,
  };
  const mixedSubject = structuredClone(revision);
  Object.assign(mixedSubject.credentialDeployment!.injectionPolicies[0]!.allowedRequests[0]!, {
    subject: "agent",
  });
  const widenedPlugin = structuredClone(revision);
  for (const route of credentialRoutes(widenedPlugin.credentialDeployment!, googleRequest.host)) {
    Object.assign(route, { binary: ANY_EXECUTABLE });
  }
  const unsafeRevisions: readonly { readonly reason: string; readonly revision: AgentRevision }[] =
    [
      {
        reason:
          "OpenShell refuses a model policy with matching Agent-wide network and injection grants",
        revision: {
          ...base,
          credentialSources: [revision.credentialSources![0]!],
          executionAdmission: revision.executionAdmission,
          sandboxPolicy: driver.admitNetworkPolicy([], 1),
          credentialDeployment: {
            ...revision.credentialDeployment!,
            bindings: [binding],
            networkAccessPolicy: { allowed: [agentRequest] },
            injectionPolicies: [
              {
                bindingRef: binding.bindingRef,
                allowedRequests: [{ ...agentRequest, presentation: { header: "authorization" } }],
              },
            ],
          },
        },
      },
      {
        reason: "An executable-restricted Google account cannot be shared with every process",
        revision: widenedPlugin,
      },
      {
        reason: "a persisted injection cannot combine Agent and executable subjects",
        revision: mixedSubject,
      },
      {
        reason: "OpenShell cannot enforce an Agent-wide grant even without a request selector",
        revision: {
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment!,
            networkAccessPolicy: {
              allowed: [
                ...revision.credentialDeployment!.networkAccessPolicy.allowed,
                { subject: "agent", host: "other.example.test", ports: grant.ports },
              ],
            },
          },
        },
      },
      {
        reason: "two consumers cannot share one credential environment",
        revision: {
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment!,
            bindings: [binding, { ...pluginBinding, projection: binding.projection }],
          },
        },
      },
      {
        reason: "the native Source resolver cannot separate HTTP methods on the same path",
        revision: {
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment!,
            networkAccessPolicy: { allowed: [request, conflictingRequest] },
            injectionPolicies: [
              revision.credentialDeployment!.injectionPolicies[0]!,
              {
                bindingRef: pluginBinding.bindingRef,
                allowedRequests: [
                  { ...conflictingRequest, presentation: { header: "authorization" } },
                ],
              },
            ],
          },
        },
      },
      {
        reason: "a Plugin route cannot narrow installed network access for another executable",
        revision: {
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment!,
            networkAccessPolicy: {
              allowed: [
                { binary: grant.binary, host: grant.host, ports: grant.ports },
                installedDefaultPluginRequest,
              ],
            },
            injectionPolicies: [
              revision.credentialDeployment!.injectionPolicies[0]!,
              {
                bindingRef: pluginBinding.bindingRef,
                allowedRequests: [
                  { ...installedDefaultPluginRequest, presentation: { header: "authorization" } },
                ],
              },
            ],
          },
        },
      },
      {
        reason:
          "a broad credential-free Plugin grant cannot be silently replaced by narrow injection routes",
        revision: {
          ...revision,
          sandboxPolicy: driver.admitNetworkPolicy([grant, broadPluginGrant], 1),
          credentialDeployment: {
            ...revision.credentialDeployment!,
            networkAccessPolicy: {
              allowed: [
                ...revision.credentialDeployment!.networkAccessPolicy.allowed,
                broadPluginGrant,
              ],
            },
          },
        },
      },
      {
        reason:
          "the model grant exemption must not narrow a Plugin route on the same executable and destination",
        revision: {
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment!,
            networkAccessPolicy: {
              allowed: [
                { binary: grant.binary, host: grant.host, ports: grant.ports },
                sameTuplePluginRequest,
              ],
            },
            injectionPolicies: [
              revision.credentialDeployment!.injectionPolicies[0]!,
              {
                bindingRef: pluginBinding.bindingRef,
                allowedRequests: [
                  { ...sameTuplePluginRequest, presentation: { header: "authorization" } },
                ],
              },
            ],
          },
        },
      },
      {
        reason:
          "only the canonical broad model grant may cover the model executable and destination",
        revision: {
          ...revision,
          sandboxPolicy: driver.admitNetworkPolicy([grant, duplicateModelGrant], 1),
          credentialDeployment: {
            ...revision.credentialDeployment!,
            networkAccessPolicy: {
              allowed: [
                ...revision.credentialDeployment!.networkAccessPolicy.allowed,
                duplicateModelGrant,
              ],
            },
          },
        },
      },
    ];
  for (const unsafe of unsafeRevisions) {
    assert.equal(
      supportsOpenShellCredentialDeployment({
        sandbox: driver,
        proxy,
        policy: unsafe.revision.credentialDeployment!,
      }),
      false,
      unsafe.reason,
    );
    await assert.rejects(
      driver.provisionStagedHarness({ ...context, revision: unsafe.revision }),
      /staged native credential policy is unsupported/,
      unsafe.reason,
    );
    assert.equal(
      gateway.sandboxes.size,
      0,
      "unsupported policy must fail before native Sandbox creation",
    );
    assert.deepEqual(events, [], "unsupported policy must not mutate the native runtime");
  }
  // Even a properly admitted model must not project a raw key into OpenShell.
  await assert.rejects(
    driver.provisionStagedHarness({
      ...context,
      requirements: {
        ...context.requirements,
        environment: [
          ...context.requirements.environment,
          {
            name: "OPENAI_API_KEY",
            valueFrom: { secretKeyRef: { name: "model-key", key: "value" } },
          },
        ],
      },
    }),
    (error) => {
      assert.ok(error instanceof SandboxRevisionUnsupportedError);
      assert.equal(error.code, "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED");
      return true;
    },
  );
  assert.equal(gateway.sandboxes.size, 0, "unsupported model Secret must not create a Sandbox");
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: revision.credentialDeployment!,
    }),
    true,
  );
  const target = await driver.provisionStagedHarness(context);
  assert.equal(target.sandboxId, SANDBOX_FIXTURE_ID);
  // The next worker may find the idle Sandbox if creation succeeded before Compute
  // recorded its identity. It must adopt that exact Sandbox before any Provider attachment.
  const idleSandbox = [...gateway.sandboxes.values()][0]!;
  const retainedCommand = idleSandbox.spec!.command;
  assert.ok(Array.isArray(retainedCommand));
  gateway.sandboxes.set(idleSandbox.name, {
    ...idleSandbox,
    spec: { ...idleSandbox.spec!, command: [...retainedCommand, "foreign-argument"] },
  });
  await assert.rejects(
    driver.provisionStagedHarness(context),
    /Stop the previous managed workload before updating its Sandbox/,
  );
  gateway.sandboxes.set(idleSandbox.name, idleSandbox);
  const recovered = await driver.provisionStagedHarness(context);
  assert.deepEqual(recovered, target);
  assert.deepEqual(events, ["create-idle"]);
  assert.equal(
    [...gateway.sandboxes.values()][0]!.annotations["openclaw.dev/configuration-id"],
    revision.configurationId,
    "the native Credential Proxy must be able to verify the staged target's configuration",
  );
  const sourcePolicy = [...gateway.sandboxes.values()][0]!.spec!.policy as {
    network_policies: Record<string, { endpoints: Record<string, unknown>[] }>;
    network_middlewares?: Record<string, unknown>;
  };
  assert.deepEqual(sourcePolicy.network_middlewares ?? {}, {});
  assert.equal(sourcePolicy.network_policies["oce-agent-model"], undefined);
  assert.deepEqual(
    sourcePolicy.network_policies["model-egress"]!.endpoints.map(({ host, ports }) => ({
      host,
      ports,
    })),
    [
      { host: "api.openai.com", ports: [9443] },
      { host: "status.example.test", ports: [443] },
    ],
    "staged policy must preserve unaffected endpoints and ports in an overlapping default",
  );
  assert.ok(
    Object.entries(sourcePolicy.network_policies).some(
      ([name, rule]) =>
        name.startsWith("oce-staged-extra-") &&
        rule.endpoints.some(
          ({ host, ports }) =>
            host === grant.host && Array.isArray(ports) && ports.length === 1 && ports[0] === 8443,
        ),
    ),
    "staged policy must preserve the Agent grant's other port",
  );
  assert.ok(
    sourcePolicy.network_policies["docs-egress"],
    "staged policy must retain unrelated default network grants",
  );
  let policyRevision = structuredClone(sourcePolicy);
  let policyVersion = 1;
  gateway.getPolicyStatus = async () => ({
    policy: policyRevision,
    version: policyVersion,
    activeVersion: policyVersion,
    state: "POLICY_STATUS_LOADED",
  });
  gateway.getSandboxConfig = async (workspace) => {
    const effective = structuredClone(policyRevision);
    // OpenShell marks the retained model endpoint when composing effective withdrawal evidence.
    effective.network_policies["oce-agent-model"]!.endpoints[0]!.provider_credentialed = true;
    return { workspace, policy: effective, version: policyVersion, configuration_admitted: true };
  };
  assert.equal(
    (await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches,
    false,
  );

  // Stand in for the Proxy attachment. OpenShell custody reuses the Source Provider.
  const provider = openShellProviderName(binding.sourceRef.id);
  gateway.providers.set(provider, {
    name: provider,
    type: "openai",
    labels: {},
    config: {},
    resourceVersion: "1",
  });
  const pluginProvider = nativeSourceOwner
    ? openShellProviderName(pluginSource.sourceId)
    : openShellCredentialProviderName(pluginBinding);
  assert.notEqual(pluginProvider, provider);
  gateway.providers.set(pluginProvider, {
    name: pluginProvider,
    type: "openai",
    labels: {},
    config: {},
    resourceVersion: "1",
  });
  const sandbox = [...gateway.sandboxes.values()][0]!;
  gateway.sandboxes.set(sandbox.name, {
    ...sandbox,
    spec: {
      ...sandbox.spec!,
      providers: [...(sandbox.spec!.providers as string[]), provider, pluginProvider],
    },
    resourceVersion: "2",
  });
  events.push("attach-provider");
  const policyRequestIds: string[] = [];
  gateway.updatePolicy = async (request) => {
    policyRequestIds.push(request.requestId);
    // Capture the outgoing receipt for an observation made before Provider attachment.
    if (request.expectedResourceVersion === "1") {
      throw new Error("RESOURCE_VERSION_CONFLICT");
    }
    // Native UpdateConfig admits only a nonzero, hyphenated UUID for replay.
    assert.match(request.requestId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
    assert.notEqual(request.requestId, "00000000-0000-0000-0000-000000000000");
    const current = gateway.sandboxes.get(request.sandbox)!;
    validateBindings(request.policy, current.spec!.providers as string[]);
    assert.equal(request.expectedResourceVersion, current.resourceVersion);
    policyRevision = structuredClone(request.policy) as typeof sourcePolicy;
    policyVersion++;
    events.push("update-policy");
  };
  const staleApplication = {
    snapshot: revision.sandboxPolicy!,
    expectedProviderVersion: "1",
    operationId: revision.id,
  };
  await assert.rejects(
    driver.applyNetworkPolicy(context, staleApplication),
    /RESOURCE_VERSION_CONFLICT/,
  );
  await assert.rejects(
    driver.applyNetworkPolicy(context, staleApplication),
    /RESOURCE_VERSION_CONFLICT/,
  );
  await driver.applyNetworkPolicy(context, {
    snapshot: revision.sandboxPolicy!,
    expectedProviderVersion: "2",
    operationId: revision.id,
  });
  // OpenShell replay requires the same ID for an identical retry and a new ID for a new CAS version.
  assert.equal(policyRequestIds[1], policyRequestIds[0]);
  assert.notEqual(policyRequestIds[2], policyRequestIds[0]);
  assert.deepEqual(policyRevision.network_policies["oce-agent-model"]!.endpoints[0], {
    host: grant.host,
    ports: [443],
    path: "/v1/responses",
    protocol: "rest",
    enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
    rules: [{ allow: { method: "POST", path: "/v1/responses" } }],
    credential_binding: { provider },
  });
  const gmailEndpoints = Object.values(policyRevision.network_policies)
    .flatMap(({ endpoints }) => endpoints)
    .filter(({ host }) => host === googleRequest.host);
  assert.equal(gmailEndpoints.length, 2, "only the messages grant and public discovery");
  const gmailEndpoint = gmailEndpoints.find((endpoint) => endpoint.path === gmail.path);
  assert.ok(gmailEndpoint);
  const reads = [collection, gmail.path].map((path) => ({
    method: "GET",
    path,
  }));
  assert.deepEqual(gmailEndpoint, {
    host: googleRequest.host,
    ports: [443],
    path: gmail.path,
    protocol: "rest",
    enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
    rules: reads.map((allow) => ({ allow })),
    deny_rules: reads.map(({ path }) => ({ method: "HEAD", path })),
    credential_binding: { provider: pluginProvider },
  });
  assert.deepEqual(
    gmailEndpoints.find((endpoint) => endpoint.path === "/$discovery/rest"),
    {
      host: googleRequest.host,
      ports: [443],
      path: "/$discovery/rest",
      protocol: "rest",
      enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
      rules: [{ allow: { method: "GET", path: "/$discovery/rest" } }],
    },
    "public discovery must not receive a Source binding",
  );
  assert.deepEqual(events, ["create-idle", "attach-provider", "update-policy"]);
  assert.deepEqual(await driver.observeNetworkPolicy(context, revision.sandboxPolicy!), {
    resourceVersion: "2",
    policyVersion: "2",
    state: "applied",
    matches: true,
  });
  assert.equal(existsSync(marker), false, "provisioning must not run the Harness");
  const projections = [
    {
      bindingRef: "model",
      environment: "OPENAI_API_KEY",
      placeholder: { kind: "runtime" as const },
    },
    {
      bindingRef: pluginBinding.bindingRef,
      environment: pluginBinding.projection.environment,
      placeholder: { kind: "runtime" as const },
    },
  ];
  await assert.rejects(driver.prepareStagedHarness(context, projections), {
    name: "ActivationPendingError",
    code: "CREDENTIAL_ACTIVATION_PENDING",
  });
  assert.equal(events.includes("workspace-setup"), false);
  gateway.sandboxes.set(sandbox.name, {
    ...gateway.sandboxes.get(sandbox.name)!,
    phase: "SANDBOX_PHASE_READY",
  });
  await driver.prepareStagedHarness(context, projections);
  assert.equal(events.at(-1), "workspace-setup");
  assert.equal(existsSync(marker), false, "preparation must not run the Harness");
  await driver.activateStagedHarness(context);
  await waitFor("Harness marker", () => existsSync(marker), 5000, { interval: 10 });
  const launch = JSON.parse(readFileSync(marker, "utf8"));
  if (nativeSourceOwner) {
    await verifyPublicWorkerClone(t, launch.workerExecution.gitConfigFile);
  }
  assert.deepEqual(launch, {
    credential: fresh,
    pluginCredential: freshPlugin,
    workerExecution: { gitConfigFile: "/usr/local/lib/oce/openshell-public-git.gitconfig" },
    hasGitToken: false,
    aliases: { GOG_ACCESS_TOKEN: pluginKey },
  });
  delete fixture.requirements.workspaceSetup;
  await driver.prepareStagedHarness(context, projections);
  await driver.activateStagedHarness(context);

  // Revocation leaves the model and credential-free discovery routes active. Replay
  // must avoid another UpdateConfig.
  const activePolicy = structuredClone(policyRevision);
  const retainedNetworks = Object.fromEntries(
    Object.entries(activePolicy.network_policies).filter(([, { endpoints }]) =>
      endpoints.every(({ path }) => path !== gmail.path),
    ),
  );
  const activeVersion = policyVersion;
  // A subtree without the HEAD denial has drifted. Refuse to overwrite it.
  const originalDenials = gmailEndpoint.deny_rules;
  Reflect.deleteProperty(gmailEndpoint, "deny_rules");
  await assert.rejects(
    driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef),
    /differs from the admitted credential routes/,
  );
  assert.equal(policyVersion, activeVersion);
  gmailEndpoint.deny_rules = originalDenials;
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef);
  assert.deepEqual(policyRevision, { ...activePolicy, network_policies: retainedNetworks });
  assert.equal(policyVersion, activeVersion + 1);
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef);
  assert.equal(policyVersion, activeVersion + 1, "a retry must observe the already reduced policy");

  // The selected Proxy removes the withdrawn Provider. Recovery must keep the model and
  // independent public discovery without recreating the Plugin's injection or exclusive route.
  gateway.sandboxes.set(sandbox.name, {
    ...gateway.sandboxes.get(sandbox.name)!,
    spec: {
      ...gateway.sandboxes.get(sandbox.name)!.spec!,
      providers: [...(sandbox.spec!.providers as string[]), provider],
    },
    resourceVersion: "3",
  });
  assert.equal((await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches, true);
  await driver.applyNetworkPolicy(context, {
    snapshot: revision.sandboxPolicy!,
    expectedProviderVersion: "3",
    operationId: revision.id,
  });
  assert.deepEqual(policyRevision.network_policies, retainedNetworks);
  await driver.prepareStagedHarness(context, [projections[0]!]);

  // An absent required model blocks policy application even when optional Plugins were removed.
  gateway.sandboxes.set(sandbox.name, {
    ...gateway.sandboxes.get(sandbox.name)!,
    spec: { ...gateway.sandboxes.get(sandbox.name)!.spec!, providers: [] },
  });
  assert.equal(
    (await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches,
    false,
  );
  await assert.rejects(
    driver.applyNetworkPolicy(context, {
      snapshot: revision.sandboxPolicy!,
      expectedProviderVersion: "3",
      operationId: revision.id,
    }),
    /required staged model Provider is absent/,
  );

  await driver.cleanup({ ...fixture.context, revision });
  assert.equal(gateway.sandboxes.get(sandbox.name)?.phase, "SANDBOX_PHASE_STOPPED");
  assert.equal(
    supervisor?.exitCode,
    0,
    "Sandbox stop must stop its canonical supervisor and Harness child",
  );
}
