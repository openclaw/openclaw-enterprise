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
import {
  mcpInstall,
  bundledImages,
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
import { stagedWorkspaceRelease } from "../conformance/kubernetes-managed-release-cases.ts";
import { startGitSmartHttpFixture } from "../fixtures/repository-credentials/git.ts";
import { run } from "../fixtures/repository-credentials/process.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor } from "../helpers/qa-wait.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { backendFor, openShellDriver } from "./sandbox-driver-openshell-fixture.ts";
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

// The parent parses the marker as soon as it appears. Publish only the complete write.
const LAUNCH_MARKER_HELPER = `function publishLaunchMarker(marker, data) {
  const fs = require("node:fs");
  fs.writeFileSync(marker + ".tmp", data);
  fs.renameSync(marker + ".tmp", marker);
}`;

// Captured from the pre-direct launcher. Pin the serialized command, including its
// wrapper and packed arguments, because the Gateway persists those bytes on creation.
function assertRetainedCommand(command: unknown, expected: string): void {
  assert.ok(Array.isArray(command));
  assert.equal(createHash("sha256").update(JSON.stringify(command)).digest("hex"), expected);
}

const inbox = "/v1.0/me/mailFolders/inbox/messages";

async function withMailRead(model: AgentRevision, target: "gmail" | { graphPath: string }) {
  const install =
    target === "gmail"
      ? managedMcpInstalls.find(
          ({ id, slotId }) => id === "occ-plugin:google@2.0.0" && slotId === "gmail",
        )
      : bundledImages.find(({ id }) => id === "occ-plugin:microsoft-graph@1.0.1");
  assert.ok(install);
  const deployment = model.credentialDeployment!;
  const source = {
    ...deployment.bindings[0]!.sourceRef,
    id: target === "gmail" ? "cs_google" : "cs_graph",
  };
  const slot = target === "gmail" ? "gmail" : "account";
  const selection = {
    enabled: true,
    releaseSha256: install.digest,
    driverPolicy: {
      ...(target === "gmail"
        ? { servers: { gmail: { sourceId: source.id, tools: { get_message: {} } } } }
        : { credentials: { account: source.id } }),
    },
  };
  const description = await new OCCPluginDriver().describeDeployment({
    plugin: { catalog: "driver", pluginId: install.id },
    selection,
    connections: { [slot]: { default: source } },
  });
  const account = description.credentials[slot]?.default;
  assert.ok(account);
  const reviewed = description.networkRequirements
    .filter(({ id }) => account.requests.some((rule) => rule.networkRequirementId === id))
    .map(({ match }) => match);
  const approved =
    target === "gmail"
      ? reviewed
      : intersectCredentialRequests(reviewed, [
          { host: "graph.microsoft.com", port: 443, path: target.graphPath, methods: ["GET"] },
        ]);
  const [request] = approved;
  assert.ok(
    request && request.binary === (target === "gmail" ? "/usr/local/bin/node" : ANY_EXECUTABLE),
  );
  const pluginBinding: DeploymentCredentialBinding = {
    bindingRef: JSON.stringify(["plugin", install.id, slot, "default"]),
    sourceRef: account.sourceRef,
    consumer: {
      kind: "plugin",
      pluginId: install.id,
      requirement: slot,
      connection: "default",
    },
    projection: account.projection,
    injectionPolicy: {
      allowedRequests: approved.map((match) => ({
        ...match,
        presentation: { header: "authorization" },
      })),
    },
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
        allowed: [...deployment.networkAccessPolicy.allowed, ...approved],
      },
      bindings: [...deployment.bindings, pluginBinding],
    },
  };
  return { revision, request, pluginBinding, pluginSource };
}

async function stagedModelFixture({
  nativeSourceOwner,
  harnessId,
  agentGrant,
  graphPath,
  sandboxNetworkPolicyDefaults,
  configuration = openShellWorkspaceHarnessConfiguration(),
}: {
  nativeSourceOwner: boolean;
  harnessId: "openclaw" | "codex";
  agentGrant: boolean;
  graphPath?: string;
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
    }),
    credentialSources: [
      {
        sourceId: binding.sourceRef.id,
        sourceType: "static",
        tokenServiceInstanceId: "tokens-fixture",
      },
    ],
    sandboxPolicy: driver.admitNetworkPolicy(agentGrant ? [grant] : [], 1),
    credentialDeployment: {
      driver: {
        id: driver.id,
        implementation: driver.implementation,
        configurationId: "a".repeat(64),
      },
      proxyDriverId: driver.id,
      networkAccessPolicy: { allowed: [request] },
      bindings: [
        {
          ...binding,
          injectionPolicy: {
            allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
          },
        },
      ],
    },
  };
  const revision = graphPath ? (await withMailRead(model, { graphPath })).revision : model;
  if (graphPath) {
    fixture.requirements.command = harnessRuntimeCommand(`(() => {
${LAUNCH_MARKER_HELPER}
publishLaunchMarker(process.env.MARKER, process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? "");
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

export async function verifyManagedGraphWithdrawal(): Promise<void> {
  // Only a literal HTTP grant can be withdrawn from an older policy that lacks HEAD denial.
  for (const graphPath of [inbox, inbox + "/**"]) {
    const { gateway, driver, revision, context, live, modelTarget, sandbox } =
      await stagedModelFixture({
        nativeSourceOwner: true,
        harnessId: "openclaw",
        agentGrant: false,
        graphPath,
      });
    const bindings = revision.credentialDeployment!.bindings;
    const providers = bindings.map(({ sourceRef }) => openShellProviderName(sourceRef.id));
    gateway.sandboxes.set(sandbox.name, {
      ...sandbox,
      spec: {
        ...sandbox.spec!,
        providers: [...(sandbox.spec!.providers as string[]), ...providers],
      },
    });
    const snapshot = revision.sandboxPolicy!;
    await driver.applyNetworkPolicy(context, {
      snapshot,
      expectedProviderVersion: sandbox.resourceVersion!,
      operationId: revision.id,
    });
    const rules = live.policy.network_policies as Record<
      string,
      { endpoints: { path?: string; rules?: unknown; deny_rules?: unknown }[] }
    >;
    const list = Object.values(rules)
      .flatMap(({ endpoints }) => endpoints)
      .find(({ path }) => path === graphPath);
    assert.ok(list);
    const protectedPaths = graphPath === inbox ? [inbox] : [inbox, graphPath];
    assert.deepEqual(
      list.rules,
      protectedPaths.map((path) => ({ allow: { method: "GET", path } })),
    );
    assert.deepEqual(
      list.deny_rules,
      protectedPaths.map((path) => ({ method: "HEAD", path })),
    );
    gateway.getSandboxConfig = async (workspace) => ({
      workspace,
      policy: live.policy,
      version: live.version,
      configuration_admitted: true,
    });
    const withdraw = () =>
      driver.withdrawStagedCredentialRoute(context, modelTarget.sandboxId, bindings[1]!.bindingRef);
    list.path = "/v1.0/me/events";
    await assert.rejects(withdraw(), /differs from the admitted credential routes/);
    list.path = graphPath;
    const denials = list.deny_rules;
    delete list.deny_rules;
    await assert.rejects(
      driver.observeNetworkPolicy(context, snapshot),
      /differs from its admitted baseline/,
    );
    if (graphPath !== inbox) {
      await assert.rejects(withdraw(), /differs from the admitted credential routes/);
      list.deny_rules = denials;
    }
    await withdraw();
    const next = live.policy.network_policies as typeof rules;
    const paths = Object.values(next).flatMap(({ endpoints }) => endpoints.map(({ path }) => path));
    assert.ok(!paths.includes(graphPath));
    assert.ok(paths.includes("/v1/responses"));
  }
}

export async function verifyManagedCodexModelPolicy(): Promise<void> {
  const configuration = { ...openShellWorkspaceHarnessConfiguration(), providers: ["files-only"] };
  // A fixed Installation rule can share the generated model rules' prefix.
  configuration.policy.networkPolicies.push({
    name: "oce-staged-http-fixed",
    endpoints: [{ host: "example.org", ports: [443] }],
    binaries: [{ path: "/app/bin/model-client" }],
  });
  const { gateway, driver, binding, revision, context, live, modelTarget, sandbox, grant } =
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
    {
      endpoints: {
        ports: number[];
        provider_credentialed?: boolean;
        rules: { allow: { path: string } }[];
      }[];
    }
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
  // A live edit must leave port 443 bound to the model, not the ordinary grant.
  const ports = [...grant.ports, { from: 8443, to: 8443 }];
  const edit = {
    snapshot: {
      ...snapshot,
      version: snapshot.version + 1,
      additions: [{ ...grant, ports }],
      publicOnlyAdditions: [{ id: grant.id, ports }],
    },
    expectedProviderVersion: active.resourceVersion,
    operationId: crypto.randomUUID(),
  };
  await driver.applyNetworkPolicy(context, edit);
  const networks = live.policy.network_policies as typeof rules;
  assert.deepEqual(networks[model[0]], (admitted.network_policies as typeof rules)[model[0]]);
  const ordinary = Object.entries(networks).find(([name]) => name.startsWith("oce-staged-extra-"));
  assert.ok(ordinary);
  assert.ok(ordinary[0].endsWith(".public"));
  assert.deepEqual(
    ordinary[1].endpoints.map(({ ports }) => ports),
    [[8443]],
  );
  const runtime = driver.gitRuntimeProviderName(revision);
  assert.ok(idleProviders.includes(runtime));
  assert.ok(idleProviders.includes("files-only"));
  const inert = Object.fromEntries(
    idleProviders.map((provider) => {
      const name = "_provider_" + provider.replaceAll("-", "_");
      return [name, { name }];
    }),
  );
  let marked = false;
  gateway.getSandboxConfig = async (workspace) => {
    const effective = structuredClone(live.policy.network_policies as typeof rules);
    if (marked && effective[model[0]]) {
      effective[model[0]]!.endpoints[0]!.provider_credentialed = true;
    }
    return {
      workspace,
      policy: { ...live.policy, network_policies: { ...effective, ...inert } },
      version: live.version,
      policy_source: 1,
      policy_validation_failure_mode: "fail_closed",
      configuration_admitted: true,
    };
  };
  await assert.rejects(
    driver.observeNetworkPolicy(context, edit.snapshot),
    /effective Sandbox policy differs/,
  );
  marked = true;
  assert.equal((await driver.observeNetworkPolicy(context, edit.snapshot)).matches, true);

  // Simulate loss of the confirmation before OCC commits it. Withdraw using the
  // original revision and never reinstall the route while the Provider detaches.
  await driver.withdrawStagedCredentialRoute(context, modelTarget.sandboxId, binding.bindingRef);
  const reduced = {
    ...idle,
    network_policies: {
      ...(idle.network_policies as Record<string, unknown>),
      [ordinary[0]]: ordinary[1],
    },
  };
  assert.deepEqual(live.policy, reduced);
  await assert.rejects(
    driver.applyNetworkPolicy(context, edit),
    /running credential routes have changed/,
  );
  await driver.withdrawStagedCredentialRoute(context, modelTarget.sandboxId, binding.bindingRef);
  assert.deepEqual(live.policy, reduced);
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
  const chatRequest = {
    ...request,
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/chat/completions" },
  };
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
      bindings: [
        {
          ...binding,
          injectionPolicy: {
            allowedRequests: [
              { ...request, presentation: { header: "authorization" } },
              {
                presentation: { header: "authorization" },
                ...request,
                requestPolicy: { type: "http", method: "POST", path: "/v1/chat/completions" },
              },
            ],
          },
        },
        {
          ...repositoryBinding,
          injectionPolicy: {
            allowedRequests: repositoryRequests.map((request) => ({
              ...request,
              presentation: { header: "authorization" },
            })),
          },
        },
      ],
      networkAccessPolicy: {
        allowed: [
          ...revision.credentialDeployment!.networkAccessPolicy.allowed,
          chatRequest,
          ...repositoryRequests,
          // The repository grant includes a credential-free metadata GET even while idle.
          githubRepositoryMetadataRequest(repositoryGrants[0].repository),
        ],
      },
    },
  };
  const repositoryContext = {
    ...context,
    resolveGitCommitIdentity: async () => ({
      name: "reviewer[bot]",
      email: "123+reviewer[bot]@users.noreply.github.com",
    }),
    revision: repositoryRevision,
    requirements: {
      ...context.requirements,
      image: gatewayImage,
      ...{
        command: harnessRuntimeCommand(`(() => {
${LAUNCH_MARKER_HELPER}
publishLaunchMarker(process.env.MARKER, process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? "");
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
    : openShellCredentialProviderName(
        repositoryContext.revision.credentialDeployment!.bindings[1]!,
      );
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
      const projections = [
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
      ] as const;
      await driver.prepareStagedHarness(repositoryContext, projections);
      await driver.prepareStagedHarness(
        {
          ...repositoryContext,
          resolveGitCommitIdentity: async () =>
            assert.fail("Retry must keep the prepared identity"),
        },
        projections,
      );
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
    harnessRuntimeCommand(`${LAUNCH_MARKER_HELPER}
    publishLaunchMarker(process.env.MARKER, JSON.stringify({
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
${LAUNCH_MARKER_HELPER}
publishLaunchMarker(${JSON.stringify(marker)}, JSON.stringify({
  model: process.env.OPENAI_API_KEY,
  plugin: process.env.GMAIL_MCP_TOKEN,
  inheritedWorkerExecution: Object.hasOwn(process.env, "OPENCLAW_NODE_WORKER_EXECUTION"),
  pluginAccepted: isManagedPluginPlaceholder("GMAIL_MCP_TOKEN", process.env.GMAIL_MCP_TOKEN),
  wrongSourceAccepted: isManagedPluginPlaceholder("GMAIL_MCP_TOKEN", process.env.OPENAI_API_KEY),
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
      [managedCredentialAliasesEnvironment]: JSON.stringify({ GMAIL_MCP_TOKEN: modelAlias }),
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
      environment: "GMAIL_MCP_TOKEN",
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

// Run the image's command against the fixture HOME. macOS can run the Node
// programs directly; the production lock and its contention case run on Linux.
function localStagedCommand(command: readonly string[], home: string) {
  const node = command.indexOf("/usr/local/bin/node");
  assert.ok(node >= 0);
  const prefix = process.platform === "linux" ? command.slice(0, node) : [];
  if (prefix.length) {
    prefix[prefix.length - 1] = home;
  }
  return [...prefix, process.execPath, ...command.slice(node + 1)];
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
  // The image bootstrap creates this private directory before the supervisor runs.
  mkdirSync(join(home, "tmp"), { mode: 0o700 });
  const environment = { ...process.env, HOME: home, MARKER: receipt, NODE_EXTRA_CA_CERTS: caPath };
  const localNodeArgs = (command: readonly string[]) => {
    const args = command.slice(RUNTIME_WRAPPER_COMMAND.indexOf("node") + 1);
    // The container already prepared its HOME and /sandbox mounts in this fixture.
    const bootstrap =
      /^require\("\/opt\/oce\/runtime\/openshell-bootstrap\.cjs"\)\.prepareManaged.*\n/m;
    assert.match(args[1]!, bootstrap);
    args[1] = args[1]!.replace(bootstrap, "");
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
  await prepare((command, stdin) => {
    const local = localStagedCommand(command, home);
    if (
      process.platform === "linux" &&
      command.at(-2) === STAGED_HARNESS_PREPARE &&
      command.at(-1) !== "resolve"
    ) {
      // Overlap an identity-free retry with a successful preparation. Run the
      // second process inside the first command's critical section and bound
      // its lock wait to zero so neither process has to race a timer.
      const retry = local.slice(0, -1);
      const wait = retry.indexOf("--timeout");
      if (wait >= 0) {
        retry.splice(wait, 2, "--nonblock", "--conflict-exit-code", "76");
      }
      const probe = `
        const retry = require("node:child_process").spawnSync(
          ${JSON.stringify(retry[0])}, ${JSON.stringify(retry.slice(1))},
          { input: ${JSON.stringify(stdin)} },
        );
        require("node:assert/strict").equal(retry.status, 76, "overlapping retry must not publish an empty identity");
      `;
      local[local.length - 2] = probe + STAGED_HARNESS_PREPARE;
    }
    const { status, stderr } = spawnSync(local[0]!, local.slice(1), {
      env: environment,
      input: stdin,
    });
    assert.ok(status !== null, stderr.toString());
    if (status === 1) {
      assert.fail(stderr.toString());
    }
    return status;
  });
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  writeFileSync(
    planPath,
    JSON.stringify({ ...plan, command: [process.execPath, ...localNodeArgs(plan.command)] }),
  );
  return { home, receipt, environment };
}

// Keep the network and injection grants consistent so only the release can reject the change.
function credentialRoutes(policy: DeploymentPolicy, host: string) {
  const routes = [
    ...policy.networkAccessPolicy.allowed,
    ...policy.bindings.flatMap(({ injectionPolicy }) => injectionPolicy.allowedRequests),
  ].filter((request) => request.host === host);
  assert.ok(routes.length);
  return routes;
}

export async function verifyPluginDirectReader(t: TestContext) {
  const { gateway, driver, revision, context, sandbox } = await stagedModelFixture({
    nativeSourceOwner: true,
    harnessId: "openclaw",
    agentGrant: false,
    graphPath: inbox,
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
    gitConfigFile: launch.gitConfigFile,
    toolData: { gitRepositories: repository, gitPlaceholder },
  });
  const identity = readFileSync(launch.gitConfigFile, "utf8");
  const imageConfig = "/usr/local/lib/oce/openshell-worker.gitconfig";
  assert.ok(identity.includes(imageConfig));

  // Run the Runner configuration with stock Git. Only the immutable helper's
  // install location changes for this checkout; the issued marker comes from activation.
  const runtimeFiles = new URL("../../deploy/runtime/", import.meta.url);
  const config = join(home, "worker.gitconfig");
  const system = join(home, "system.gitconfig");
  writeFileSync(system, identity.replace(imageConfig, config));
  for (const field of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
    const result = spawnSync("/usr/bin/git", ["var", field], {
      cwd: home,
      env: { HOME: home, GIT_CONFIG_SYSTEM: system, GIT_CONFIG_GLOBAL: "/dev/null" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /^reviewer\[bot\] <123\+reviewer\[bot\]@users\.noreply\.github\.com> /,
    );
  }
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
        GIT_CONFIG_SYSTEM: system,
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

function conflictingMcpHeaders(deployment: DeploymentPolicy): DeploymentPolicy {
  return {
    ...deployment,
    bindings: deployment.bindings.map((binding, index) =>
      index === 0
        ? binding
        : {
            ...binding,
            injectionPolicy: {
              allowedRequests: binding.injectionPolicy.allowedRequests.map((rule) => ({
                ...rule,
                presentation: { header: "x-api-key" },
              })),
            },
          },
    ),
  };
}

export async function verifyWorkspaceMcpRoutes(): Promise<void> {
  // Compile the selected tools independently of the installed transport's qualification.
  const gateway = workspaceGatewayClient();
  const driver = openShellDriver(gateway, openShellWorkspaceHarnessConfiguration());
  const { staged } = await stagedWorkspaceRelease(driver);
  const duplicateSource = staged.revision.credentialDeployment!;
  const { credentialRoutes } = compileOpenShellCredentialPolicy(duplicateSource);
  const googleRoutes = credentialRoutes.filter((route) => route.protocol === "mcp");
  assert.equal(googleRoutes.length, 3);
  assert.equal(new Set(googleRoutes.map(({ provider }) => provider)).size, 3);
  assert.deepEqual(
    Object.fromEntries(
      googleRoutes.map(({ host, rules }) => [
        host,
        rules.flatMap(({ allow }) => (allow.params ? [allow.params.name.glob] : [])),
      ]),
    ),
    {
      "gmailmcp.googleapis.com": ["get_message", "send_message"],
      "drivemcp.googleapis.com": ["search_files"],
      "calendarmcp.googleapis.com": ["list_events"],
    },
  );
  // A native Provider has just one placeholder and cannot isolate the three bindings.
  assert.throws(
    () => compileOpenShellCredentialPolicy(duplicateSource, undefined, true),
    /same native credential Source cannot be bound twice/,
  );
  const conflictingHeaders = conflictingMcpHeaders(duplicateSource);
  assert.throws(() => compileOpenShellCredentialPolicy(conflictingHeaders), /unsupported/);
  assert.throws(
    () => compileOpenShellCredentialPolicy(conflictingHeaders, undefined, true),
    /same native credential Source cannot be bound twice/,
  );
  assert.equal(gateway.sandboxes.size, 0);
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
    injectionPolicy: {
      allowedRequests: [{ ...modelRequest, presentation: { header: "authorization" } }],
    },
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
    releaseSha256: install.digest,
    driverPolicy: { servers: { [slot]: { sourceId: pluginSource.id, tools: { [tool]: {} } } } },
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
    injectionPolicy: {
      allowedRequests: requests.map((match) => ({
        ...match,
        presentation: { header: "authorization" },
      })),
    },
  };
  const credentialDeployment: NonNullable<AgentRevision["credentialDeployment"]> = {
    driver: {
      id: driver.id,
      implementation: driver.implementation,
      configurationId: "a".repeat(64),
    },
    proxyDriverId: driver.id,
    networkAccessPolicy: { allowed: [modelRequest, ...requests] },
    bindings: [model, pluginBinding],
  };
  const revision: AgentRevision = {
    ...completeSandboxRevision(fixture.revision, {
      method: "credential_source",
      sourceId: model.sourceRef.id,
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
    credentialDeployment,
  };
  const proxy = new OpenShellCredentialProxyDriver({
    id: driver.id,
    implementation: driver.implementation,
    tokenServiceImplementation: "occ/token-service",
    backend: occBackend,
    sandbox: driver,
  });
  let refusal: string | undefined;
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: credentialDeployment,
      explain: (reason) => {
        refusal = reason;
      },
    }),
    true,
    refusal,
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
  // OCC can project one Google account to each selected server. The native TokenService
  // has a single placeholder per Source and cannot safely share it across bindings.
  const { staged } = await stagedWorkspaceRelease(driver);
  const duplicateSource = staged.revision.credentialDeployment!;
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
  const conflictingHeaders = conflictingMcpHeaders(duplicateSource);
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
    networkAccessPolicy: { allowed: [modelRequest, ...movedRequests] },
    bindings: [
      credentialDeployment.bindings[0]!,
      {
        ...credentialDeployment.bindings[1]!,
        injectionPolicy: {
          allowedRequests: movedRequests.map((request) => ({
            ...request,
            presentation: { header: "authorization" },
          })),
        },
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
${LAUNCH_MARKER_HELPER}
publishLaunchMarker(process.env.MARKER, JSON.stringify({
  credential: process.env.OPENAI_API_KEY,
  pluginCredential: process.env.GMAIL_MCP_TOKEN,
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
    request: googleRequest,
    pluginBinding,
    pluginSource,
  } = await withMailRead(
    {
      ...base,
      // The connected model account uses the same placeholder as a static key,
      // without the ChatGPT account metadata required for Codex device login.
      harness: {
        ...base.harness,
        modelProviderId: "mpr_00000000-0000-4000-8000-000000000001",
        configuration: {
          modelProvider: {
            protocol: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            supportsStandaloneWebSearch: false,
          },
        },
      },
      credentialSources: [
        {
          sourceId: modelSourceId,
          sourceType: nativeSourceOwner ? "static" : "oauth2-refresh-token",
          tokenServiceInstanceId: "tokens",
          connectionTemplate: { id: "ctp_00000000-0000-4000-8000-000000000002", version: 1 },
        },
      ],
      sandboxPolicy: driver.admitNetworkPolicy([grant], 1),
      credentialDeployment: {
        driver: {
          id: driver.id,
          implementation: driver.implementation,
          configurationId: "a".repeat(64),
        },
        proxyDriverId: driver.id,
        networkAccessPolicy: {
          allowed: [
            { binary: grant.binary, host: grant.host, ports: [{ from: 8443, to: 8443 }] },
            request,
          ],
        },
        bindings: [
          {
            ...binding,
            injectionPolicy: {
              allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
            },
          },
        ],
      },
    },
    "gmail",
  );
  // ExecSandbox supplies the installed Provider keys. Only the admitted aliases may reach launch.
  const modelKey = nativeSourceOwner
    ? openShellSourceCredentialEnvironment(modelSourceId)
    : "OPENAI_API_KEY";
  const pluginKey = nativeSourceOwner
    ? openShellSourceCredentialEnvironment(pluginSource.sourceId)
    : "GMAIL_MCP_TOKEN";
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
    const local = localStagedCommand(request.command, home);
    const result = spawnSync(local[0]!, local.slice(1), {
      env: {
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
  // Simulate an old stored policy. Neither a retired selector nor a missing one
  // may be interpreted as permission for every process during recovery.
  const retiredSelector = structuredClone(revision);
  for (const route of credentialRoutes(retiredSelector.credentialDeployment!, request.host)) {
    Reflect.deleteProperty(route, "binary");
    Object.assign(route, { subject: "agent" });
  }
  const missingSelector = structuredClone(revision);
  Reflect.deleteProperty(
    missingSelector.credentialDeployment!.networkAccessPolicy.allowed[0]!,
    "binary",
  );
  const mixedSubject = structuredClone(revision);
  Object.assign(
    mixedSubject.credentialDeployment!.bindings[0]!.injectionPolicy.allowedRequests[0]!,
    {
      subject: "agent",
    },
  );
  const widenedPlugin = structuredClone(revision);
  for (const route of credentialRoutes(widenedPlugin.credentialDeployment!, googleRequest.host)) {
    Object.assign(route, { binary: ANY_EXECUTABLE });
  }
  // Even matching network and injection grants cannot bypass tool checks by
  // converting this managed MCP connection to ordinary HTTP on the same host.
  const downgraded = structuredClone(revision);
  for (const route of credentialRoutes(downgraded.credentialDeployment!, googleRequest.host)) {
    Object.assign(route, { requestPolicy: { type: "http", method: "POST", path: "/mcp/v1" } });
  }
  const unsafeRevisions: readonly { readonly reason: string; readonly revision: AgentRevision }[] =
    [
      {
        reason: "OpenShell refuses a retired selector in network and injection grants",
        revision: retiredSelector,
      },
      {
        reason: "An executable-restricted Google account cannot be shared with every process",
        revision: widenedPlugin,
      },
      {
        reason: "A managed Google MCP account cannot authorize an unrestricted HTTP request",
        revision: downgraded,
      },
      {
        reason: "a persisted injection cannot combine Agent and executable subjects",
        revision: mixedSubject,
      },
      {
        reason: "a missing stored binary cannot authorize whole-Agent access",
        revision: missingSelector,
      },
      {
        reason: "two consumers cannot share one credential environment",
        revision: {
          ...revision,
          credentialDeployment: {
            ...revision.credentialDeployment!,
            bindings: [
              revision.credentialDeployment!.bindings[0]!,
              { ...pluginBinding, projection: binding.projection },
            ],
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
            bindings: [
              revision.credentialDeployment!.bindings[0]!,
              {
                ...revision.credentialDeployment!.bindings[1]!,
                injectionPolicy: {
                  allowedRequests: [
                    { ...conflictingRequest, presentation: { header: "authorization" } },
                  ],
                },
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
            bindings: [
              revision.credentialDeployment!.bindings[0]!,
              {
                ...revision.credentialDeployment!.bindings[1]!,
                injectionPolicy: {
                  allowedRequests: [
                    { ...installedDefaultPluginRequest, presentation: { header: "authorization" } },
                  ],
                },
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
            bindings: [
              revision.credentialDeployment!.bindings[0]!,
              {
                ...revision.credentialDeployment!.bindings[1]!,
                injectionPolicy: {
                  allowedRequests: [
                    { ...sameTuplePluginRequest, presentation: { header: "authorization" } },
                  ],
                },
              },
            ],
          },
        },
      },
      {
        reason: "no unrestricted grant may cover the model executable and protected port",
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
  let modelReady = true;
  gateway.getSandboxConfig = async (workspace) => {
    const effective = structuredClone(policyRevision);
    // OpenShell marks the retained model endpoint when composing effective withdrawal evidence.
    const model = effective.network_policies["oce-agent-model"];
    if (model && modelReady) {
      model.endpoints[0]!.provider_credentialed = true;
    }
    return {
      workspace,
      policy: effective,
      version: policyVersion,
      configuration_admitted: true,
      policy_source: 1,
      policy_validation_failure_mode: "fail_closed",
    };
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
    .filter(({ host }) => host === "gmailmcp.googleapis.com");
  assert.equal(gmailEndpoints.length, 1);
  const gmailEndpoint = gmailEndpoints[0]!;
  assert.equal(gmailEndpoint.path, "/mcp/v1");
  assert.equal(gmailEndpoint.protocol, "mcp");
  assert.deepEqual(gmailEndpoint.credential_binding, { provider: pluginProvider });
  const rules = gmailEndpoint.rules;
  assert.ok(Array.isArray(rules));
  assert.deepEqual(
    rules.filter(({ allow }) => allow.method === "tools/call"),
    [{ allow: { method: "tools/call", params: { name: { glob: "get_message" } } } }],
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
    aliases: { GMAIL_MCP_TOKEN: pluginKey },
  });
  delete fixture.requirements.workspaceSetup;
  await driver.prepareStagedHarness(context, projections);
  await driver.activateStagedHarness(context);

  // Revocation leaves the model and unrelated network grants active. Replay
  // must avoid another UpdateConfig.
  const activePolicy = structuredClone(policyRevision);
  const retainedNetworks = Object.fromEntries(
    Object.entries(activePolicy.network_policies).filter(([, { endpoints }]) =>
      endpoints.every(({ host }) => host !== "gmailmcp.googleapis.com"),
    ),
  );
  const activeVersion = policyVersion;
  // A different tool on the same server is still a change to the admitted policy.
  gmailEndpoint.rules = [
    ...rules,
    { allow: { method: "tools/call", params: { name: { glob: "send_message" } } } },
  ];
  await assert.rejects(
    driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef),
    /differs from the admitted credential routes/,
  );
  assert.equal(policyVersion, activeVersion);
  gmailEndpoint.rules = rules;
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef);
  assert.deepEqual(policyRevision, { ...activePolicy, network_policies: retainedNetworks });
  assert.equal(policyVersion, activeVersion + 1);
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef);
  assert.equal(policyVersion, activeVersion + 1, "a retry must observe the already reduced policy");

  // After the Proxy removes the Provider, recovery must keep the model available
  // without recreating the Gmail route.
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

  const deployed = revision.sandboxPolicy!;
  async function applyEdit(snapshot: typeof deployed) {
    await driver.applyNetworkPolicy(context, {
      snapshot,
      expectedProviderVersion: "3",
      operationId: crypto.randomUUID(),
    });
    assert.equal((await driver.observeNetworkPolicy(context, snapshot)).matches, true);
    assert.deepEqual(
      policyRevision.network_policies["oce-agent-model"],
      retainedNetworks["oce-agent-model"],
    );
  }

  // A changed ceiling can narrow a saved grant on reapply without a version bump.
  await applyEdit({ ...deployed, publicOnlyAdditions: [{ id: grant.id, ports: grant.ports }] });
  assert.ok(
    Object.keys(policyRevision.network_policies).some(
      (name) => name.startsWith("oce-staged-extra-") && name.endsWith(".public"),
    ),
  );

  // Restoring exact ceiling coverage returns to the original version and scope.
  // The Worker must still wait for the effective policy's credential marker.
  await applyEdit({ ...deployed });
  modelReady = false;
  await assert.rejects(
    driver.observeNetworkPolicy(context, { ...deployed }),
    /effective Sandbox policy differs/,
  );
  modelReady = true;

  // Removing the grant must drop its residual port without changing the model.
  await applyEdit({ ...deployed, version: deployed.version + 1, additions: [] });
  assert.equal(
    Object.values(policyRevision.network_policies).some(({ endpoints }) =>
      endpoints.some(({ ports }) => Array.isArray(ports) && ports.includes(8443)),
    ),
    false,
  );

  // Reusing the ID must not overwrite the model or strand it on withdrawal.
  await applyEdit({
    ...deployed,
    version: deployed.version + 2,
    additions: [{ ...grant, ports: [{ from: 8444, to: 8444 }] }],
  });
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, binding.bindingRef);
  assert.equal(policyRevision.network_policies["oce-agent-model"], undefined);
  assert.ok(
    Object.values(policyRevision.network_policies).some(({ endpoints }) =>
      endpoints.some(({ ports }) => Array.isArray(ports) && ports.includes(8444)),
    ),
  );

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
