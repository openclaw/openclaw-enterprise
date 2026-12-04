import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  importedMcpInstall,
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
import {
  OpenShellSandboxDriver,
  sandboxCommand,
} from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { openShellPolicyBaselineDigest } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import { stagedCredentialPolicies } from "../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts";
import { workspaceNodePathFor } from "../../apps/controller/src/drivers/sandbox/openshell/workspace-node-policy.ts";
import {
  admitRepositoryNetworkPolicy,
  ANY_EXECUTABLE,
  type AgentRevision,
  type ConnectionEndpoint,
  type ConnectionTemplateVersion,
  type DeploymentCredentialBinding,
} from "../../packages/contracts/src/index.ts";
import { SandboxRevisionUnsupportedError } from "../../packages/occ/src/index.ts";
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

type GatewayFixture = ReturnType<typeof workspaceGatewayClient>;
type PolicyDoc = Record<string, unknown> & { network_policies: Record<string, unknown> };

function effectiveSandboxConfig(
  workspace: string,
  policy: Record<string, unknown>,
  version: number,
) {
  const effective = structuredClone(policy) as {
    network_policies: Record<string, { endpoints: Record<string, unknown>[] }>;
  };
  for (const rule of Object.values(effective.network_policies)) {
    for (const endpoint of rule.endpoints) {
      if (endpoint.credential_binding !== undefined) {
        endpoint.provider_credentialed = true;
      }
    }
  }
  return { workspace, policy: effective, version, configuration_admitted: true };
}

function withDirectCredentialBinding(
  base: AgentRevision,
  input: {
    readonly id: string;
    readonly sourceId: string;
    readonly host: string;
    readonly binary: string;
    readonly sandboxPolicy: NonNullable<AgentRevision["sandboxPolicy"]>;
  },
) {
  const binding: DeploymentCredentialBinding = {
    bindingRef: `credential_source:${input.sourceId}`,
    sourceRef: { kind: "credential_source", namespaceId: base.namespaceId, id: input.sourceId },
    consumer: { kind: "credential_source", sourceId: input.sourceId },
    projection: { environment: "DIRECT_TOKEN" },
  };
  const request = {
    binary: input.binary,
    host: input.host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET", path: "/user" },
  };
  const revision: AgentRevision = {
    ...base,
    id: input.id,
    sandboxPolicy: input.sandboxPolicy,
    credentialDeployment: {
      ...base.credentialDeployment!,
      networkAccessPolicy: {
        allowed: [...base.credentialDeployment!.networkAccessPolicy.allowed, request],
      },
      bindings: [...base.credentialDeployment!.bindings, binding],
      injectionPolicies: [
        ...base.credentialDeployment!.injectionPolicies,
        {
          bindingRef: binding.bindingRef,
          allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
        },
      ],
    },
  };
  return { binding, revision };
}

async function withScopedGateway(
  gateway: GatewayFixture,
  run: (harness: {
    mount: (initial: Record<string, unknown>) => {
      get: () => PolicyDoc;
      set: (next: Record<string, unknown>) => void;
      version: () => number;
      stopCalls: () => number;
      deleteCalls: () => number;
    };
  }) => Promise<void>,
): Promise<void> {
  const savedSandboxes = new Map(gateway.sandboxes);
  const saved = {
    createSandbox: gateway.createSandbox,
    getPolicyStatus: gateway.getPolicyStatus,
    updatePolicy: gateway.updatePolicy,
    getSandboxConfig: gateway.getSandboxConfig,
    stopSandbox: gateway.stopSandbox,
    deleteSandbox: gateway.deleteSandbox,
  };
  try {
    await run({
      mount: (initial) => {
        let policy = structuredClone(initial) as PolicyDoc;
        let version = 1;
        let stops = 0;
        let deletes = 0;
        gateway.createSandbox = async (request, signal) => {
          const created = await saved.createSandbox(request, signal);
          policy = structuredClone(request.spec.policy) as PolicyDoc;
          return created;
        };
        gateway.getPolicyStatus = async () => ({
          policy,
          version,
          activeVersion: version,
          state: "POLICY_STATUS_LOADED",
        });
        gateway.updatePolicy = async ({ policy: next }) => {
          policy = structuredClone(next) as PolicyDoc;
          version++;
        };
        gateway.getSandboxConfig = async (workspace) =>
          effectiveSandboxConfig(workspace, policy, version);
        gateway.stopSandbox = async ({ name }) => {
          stops++;
          const stopped = { ...gateway.sandboxes.get(name)!, phase: "SANDBOX_PHASE_STOPPED" };
          gateway.sandboxes.set(name, stopped);
          return stopped;
        };
        gateway.deleteSandbox = async ({ name }) => {
          deletes++;
          gateway.sandboxes.delete(name);
        };
        return {
          get: () => policy,
          set: (next) => {
            policy = structuredClone(next) as PolicyDoc;
          },
          version: () => version,
          stopCalls: () => stops,
          deleteCalls: () => deletes,
        };
      },
    });
  } finally {
    gateway.createSandbox = saved.createSandbox;
    if (saved.getPolicyStatus === undefined) {
      delete gateway.getPolicyStatus;
    } else {
      gateway.getPolicyStatus = saved.getPolicyStatus;
    }
    if (saved.updatePolicy === undefined) {
      delete gateway.updatePolicy;
    } else {
      gateway.updatePolicy = saved.updatePolicy;
    }
    gateway.deleteSandbox = saved.deleteSandbox;
    if (saved.getSandboxConfig === undefined) {
      delete gateway.getSandboxConfig;
    } else {
      gateway.getSandboxConfig = saved.getSandboxConfig;
    }
    if (saved.stopSandbox === undefined) {
      delete gateway.stopSandbox;
    } else {
      gateway.stopSandbox = saved.stopSandbox;
    }
    gateway.sandboxes.clear();
    for (const [k, v] of savedSandboxes) {
      gateway.sandboxes.set(k, v);
    }
  }
}

// Captured from the pre-direct launcher. Pin the serialized command, including its
// wrapper and packed arguments, because the Gateway persists those bytes on creation.
function assertRetainedCommand(command: unknown, expected: string): void {
  assert.ok(Array.isArray(command));
  assert.equal(createHash("sha256").update(JSON.stringify(command)).digest("hex"), expected);
}

export async function verifyStagedModelPolicyObservation(
  t: TestContext,
  mode: "service" | "legacy",
  nativeSourceOwner = false,
): Promise<void> {
  const gateway = workspaceGatewayClient();
  const configuration = openShellWorkspaceHarnessConfiguration();
  configuration.integrationMode = mode;
  if (mode === "service") {
    configuration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
  }
  const backend = backendFor(gateway);
  const selection = {
    id: "openshell-sandbox",
    backend: nativeSourceOwner
      ? { ...backend, drivers: { ...backend.drivers, token_service: "openshell-token-service" } }
      : backend,
    stagedRepositoryPolicy: true,
  };
  const driver =
    mode === "service"
      ? new ManagedOpenShellSandbox(configuration, selection)
      : new OpenShellSandboxDriver(configuration, selection);
  const fixture = runtimeSandboxFixture(driver, {
    harnessId: mode === "service" ? "openclaw" : "codex",
  });
  if (mode === "service") {
    fixture.requirements.workspaceMounts = [];
  }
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
  const revision: AgentRevision = {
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
  };
  const context = { ...fixture.context, revision, requirements: fixture.requirements };
  let loaded: Record<string, unknown> = {};
  gateway.createSandbox = async (request) => {
    const sandbox = storedSandbox(request, {
      id: SANDBOX_FIXTURE_ID,
      resourceVersion: "1",
      phase: "SANDBOX_PHASE_READY",
    });
    loaded = structuredClone(request.spec.policy as Record<string, unknown>);
    gateway.sandboxes.set(sandbox.name, sandbox);
    return sandbox;
  };
  gateway.getService = async (_workspace, name) =>
    harnessService(name, "", "http://codex.example.test:8080/");
  await driver.ensureNamespace(context);
  const modelTarget = await driver.provisionStagedHarness(context);
  const sandbox = [...gateway.sandboxes.values()][0]!;
  if (mode === "service") {
    assertRetainedCommand(
      sandbox.spec!.command,
      "75de41052399dd8e92105559b7cb38cab5a183a5c22c9e85543e1b3c4ad9fdc8",
    );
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
  loaded = retained;
  gateway.getPolicyStatus = async () => ({
    policy: loaded,
    version: 1,
    activeVersion: 1,
    state: "POLICY_STATUS_LOADED",
  });
  async function assertBaselineMismatch(
    target: typeof context,
    snapshot: NonNullable<AgentRevision["sandboxPolicy"]>,
  ): Promise<void> {
    if (mode === "service") {
      await assert.rejects(
        driver.observeNetworkPolicy(target, snapshot),
        /Live Sandbox policy differs from its admitted baseline/,
      );
    } else {
      assert.equal((await driver.observeNetworkPolicy(target, snapshot)).matches, false);
    }
  }
  assert.equal((await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches, true);
  for (const name of ["oce-proxy-credential-unadmitted", "oce-staged-http-unadmitted"]) {
    loaded = {
      ...retained,
      network_policies: {
        ...retained.network_policies,
        [name]: retained.network_policies["oce-agent-model"],
      },
    };
    await assertBaselineMismatch(context, revision.sandboxPolicy!);
  }
  loaded = retained;

  gateway.updatePolicy = async ({ policy }) => {
    loaded = structuredClone(policy);
  };
  await driver.applyNetworkPolicy(context, {
    snapshot: revision.sandboxPolicy!,
    expectedProviderVersion: "1",
    operationId: revision.id,
  });
  assert.deepEqual(loaded, retained, "new model-only policy keeps the same canonical shape");
  assert.equal((await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches, true);

  // Live policy application preserves staged model credential routes while merging disjoint
  // Agent additions, and refuses overlapping additions before UpdateConfig.
  const defaults = revision.sandboxPolicy!.defaults;
  const admit = (
    additions: NonNullable<AgentRevision["sandboxPolicy"]>["additions"],
    version: number,
  ) => driver.admitNetworkPolicy(additions, version, defaults);
  const applySnap = (
    target: typeof context,
    snapshot: NonNullable<AgentRevision["sandboxPolicy"]>,
    operationId: string = randomUUID(),
  ) => driver.applyNetworkPolicy(target, { snapshot, expectedProviderVersion: "1", operationId });
  const observes = async (
    target: typeof context,
    snapshot: NonNullable<AgentRevision["sandboxPolicy"]>,
  ) => (await driver.observeNetworkPolicy(target, snapshot)).matches;
  const ruleForProvider = (policy: Record<string, unknown>, targetProvider: string) =>
    Object.entries(policy.network_policies as Record<string, Record<string, unknown>>).find(
      ([, rule]) =>
        (rule.endpoints as { credential_binding?: { provider?: string } }[])?.some(
          (endpoint) => endpoint.credential_binding?.provider === targetProvider,
        ),
    );
  const providerFor = (b: DeploymentCredentialBinding) =>
    nativeSourceOwner ? openShellProviderName(b.sourceRef.id) : openShellCredentialProviderName(b);

  const extraGrant = {
    id: "extra-api",
    binary: "/usr/bin/curl",
    host: "extra.example.test",
    ports: [{ from: 443, to: 443 }],
  };
  const updatedSnapshot = admit([grant, extraGrant], 2);
  await applySnap(context, updatedSnapshot);
  const updatedNetworks = (loaded as PolicyDoc).network_policies;
  assert.deepEqual(
    updatedNetworks["oce-agent-model"],
    retained.network_policies["oce-agent-model"],
  );
  assert.ok(updatedNetworks["oce-agent-extra-api"]);
  assert.equal(await observes(context, updatedSnapshot), true);

  let updateCallsDuringRefusal = 0;
  const baseUpdatePolicy = gateway.updatePolicy;
  gateway.updatePolicy = async (input, signal) => {
    updateCallsDuringRefusal++;
    await baseUpdatePolicy(input, signal);
  };
  for (const overlapping of [
    {
      id: "wildcard-model",
      binary: "/usr/bin/curl",
      host: "*.openai.com",
      ports: [{ from: 443, to: 443 }],
    },
    {
      id: "other-binary-model",
      binary: "/usr/bin/curl",
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
    },
  ]) {
    await assert.rejects(
      applySnap(context, admit([grant, overlapping], 3)),
      /overlap a staged credential route/,
    );
  }
  assert.equal(updateCallsDuringRefusal, 0);
  gateway.updatePolicy = baseUpdatePolicy;

  const clearedSnapshot = admit([], 3);
  await applySnap(context, clearedSnapshot);
  const clearedNetworks = (loaded as PolicyDoc).network_policies;
  assert.ok(Object.keys(clearedNetworks).some((name) => name.startsWith("oce-staged-http-")));
  assert.equal(clearedNetworks["oce-agent-extra-api"], undefined);
  assert.equal(await observes(context, clearedSnapshot), true);

  // Multi-port model grants emit an oce-staged-extra-* L4 fragment; managed baseline verification
  // accepts adding/removing it while rejecting tampered oce-staged-extra-* rules.
  const multiPortGrant = {
    ...grant,
    ports: [
      { from: 443, to: 443 },
      { from: 8443, to: 8443 },
    ],
  };
  const multiPortSnapshot = admit([multiPortGrant], 4);
  await applySnap(context, multiPortSnapshot);
  const extraFragment = Object.keys((loaded as PolicyDoc).network_policies).find((name) =>
    name.startsWith("oce-staged-extra-"),
  );
  assert.ok(extraFragment, "multi-port model grant must emit an oce-staged-extra-* L4 fragment");
  assert.equal(await observes(context, multiPortSnapshot), true);
  if (mode === "service") {
    const savedLoaded = loaded;
    const tampered = structuredClone(loaded as PolicyDoc);
    tampered.network_policies[extraFragment] = {
      name: extraFragment,
      binaries: [{ path: grant.binary }],
      endpoints: [
        { host: grant.host, ports: [8443], credential_binding: { provider: "tampered" } },
      ],
    };
    loaded = tampered;
    await assert.rejects(
      driver.observeNetworkPolicy(context, multiPortSnapshot),
      /Live Sandbox policy differs from its admitted baseline/,
    );
    loaded = savedLoaded;
  }
  await applySnap(context, clearedSnapshot);
  assert.equal(await observes(context, clearedSnapshot), true);
  await applySnap(context, revision.sandboxPolicy!, revision.id);
  assert.deepEqual(loaded, retained);

  // Managed service mode: multi-port creation, legacy pre-upgrade baseline compatibility,
  // grant-ID reuse, renamed direct credential withdrawal, and any-executable direct replacement.
  if (mode === "service") {
    await withScopedGateway(gateway, async ({ mount }) => {
      const multiPortRevision: AgentRevision = {
        ...revision,
        id: "rev_00000000-0000-4000-8000-000000000099",
        sandboxPolicy: admit([multiPortGrant], 1),
      };
      const multiPortContext = { ...context, revision: multiPortRevision };
      gateway.sandboxes.clear();
      await driver.provisionStagedHarness(multiPortContext);
      const created = [...gateway.sandboxes.values()][0]!;
      const createdIdle = created.spec!.policy as PolicyDoc;
      const live = mount(createdIdle);
      gateway.sandboxes.set(created.name, {
        ...created,
        spec: { ...created.spec!, providers: [provider] },
        resourceVersion: "1",
      });
      await applySnap(multiPortContext, multiPortRevision.sandboxPolicy!, multiPortRevision.id);
      const activatedMultiPort = structuredClone(live.get());
      assert.equal(await observes(multiPortContext, multiPortRevision.sandboxPolicy!), true);
      await applySnap(multiPortContext, clearedSnapshot);
      assert.equal(await observes(multiPortContext, clearedSnapshot), true);

      // Pre-upgrade managed-policy-baseline-v1 (digest computed over creation idle with
      // oce-staged-extra-*) must be adopted, observed, live-edited, tamper-checked, and withdrawn.
      const legacyDigest = openShellPolicyBaselineDigest(createdIdle);
      assert.notEqual(legacyDigest, created.annotations["openclaw.dev/managed-policy-baseline-v1"]);
      const legacyExtra = Object.keys(createdIdle.network_policies).find((n) =>
        n.startsWith("oce-staged-extra-"),
      )!;
      assert.ok(legacyExtra);
      const legacyIdleSandbox = {
        ...created,
        annotations: {
          ...created.annotations,
          "openclaw.dev/managed-policy-baseline-v1": legacyDigest,
        },
      };
      gateway.sandboxes.set(created.name, legacyIdleSandbox);
      live.set(createdIdle);
      assert.equal((await driver.provisionStagedHarness(multiPortContext)).sandboxId, created.id!);

      const legacyActive = {
        ...legacyIdleSandbox,
        spec: { ...legacyIdleSandbox.spec!, providers: [provider] },
        resourceVersion: "1",
      };
      gateway.sandboxes.set(created.name, legacyActive);
      live.set(activatedMultiPort);
      assert.equal(await observes(multiPortContext, multiPortRevision.sandboxPolicy!), true);

      const expandedSnap = admit([multiPortGrant, extraGrant], 2);
      await applySnap(multiPortContext, expandedSnap);
      assert.equal(await observes(multiPortContext, expandedSnap), true);
      assert.ok(live.get().network_policies["oce-agent-extra-api"]);
      assert.ok(live.get().network_policies[legacyExtra]);

      await applySnap(multiPortContext, clearedSnapshot);
      assert.equal(await observes(multiPortContext, clearedSnapshot), true);
      assert.equal(live.get().network_policies[legacyExtra], undefined);

      const postClearSnap = admit([extraGrant], 4);
      await applySnap(multiPortContext, postClearSnap);
      assert.equal(await observes(multiPortContext, postClearSnap), true);

      // Tampered oce-staged-extra-*, unadmitted oce-staged-http-*, and tampered baseline fail closed.
      const savedLegacy = structuredClone(live.get());
      for (const endpoint of [
        { host: multiPortGrant.host, ports: [8443], credential_binding: { provider: "tampered" } },
        { host: multiPortGrant.host, ports: [8443], tls: "NETWORK_TLS_MODE_TERMINATE" },
      ]) {
        live.set({
          ...savedLegacy,
          network_policies: {
            ...savedLegacy.network_policies,
            [legacyExtra]: {
              name: legacyExtra,
              binaries: [{ path: multiPortGrant.binary }],
              endpoints: [endpoint],
            },
          },
        });
        await assert.rejects(
          driver.observeNetworkPolicy(multiPortContext, postClearSnap),
          /Live Sandbox policy differs from its admitted baseline/,
        );
        await assert.rejects(
          applySnap(multiPortContext, clearedSnapshot),
          /Live Sandbox policy differs from its admitted baseline/,
        );
        await assert.rejects(
          driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef),
          /Live Sandbox policy differs from its admitted baseline/,
        );
      }
      live.set({
        ...savedLegacy,
        network_policies: {
          ...savedLegacy.network_policies,
          "oce-staged-http-unadmitted": {
            name: "oce-staged-http-unadmitted",
            binaries: [{ path: multiPortGrant.binary }],
            endpoints: [{ host: multiPortGrant.host, ports: [443] }],
          },
        },
      });
      await assert.rejects(
        driver.observeNetworkPolicy(multiPortContext, postClearSnap),
        /Live Sandbox policy differs from its admitted baseline/,
      );
      live.set(savedLegacy);
      gateway.sandboxes.set(created.name, {
        ...legacyActive,
        annotations: {
          ...legacyActive.annotations,
          "openclaw.dev/managed-policy-baseline-v1": "0".repeat(64),
        },
      });
      await assert.rejects(
        driver.observeNetworkPolicy(multiPortContext, postClearSnap),
        /Live Sandbox policy differs from its admitted baseline/,
      );
      await assert.rejects(
        driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef),
        /Live Sandbox policy differs from its admitted baseline/,
      );
      gateway.sandboxes.set(created.name, legacyActive);

      // Withdrawal on pre-upgrade Sandbox: with oce-staged-extra-* intact, and after clearing to [].
      live.set(activatedMultiPort);
      const v0 = live.version();
      await driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef);
      assert.equal(live.version(), v0 + 1);
      assert.equal(live.get().network_policies["oce-agent-model"], undefined);
      assert.ok(live.get().network_policies[legacyExtra]);

      live.set(activatedMultiPort);
      await applySnap(multiPortContext, clearedSnapshot);
      const v1 = live.version();
      await driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef);
      assert.equal(live.version(), v1 + 1);
      assert.equal(
        Object.keys(live.get().network_policies).some((n) => n.startsWith("oce-staged-http-")),
        false,
      );
      await driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef);
      assert.equal(live.version(), v1 + 1, "replaying withdrawal must be idempotent");

      // Reusing grant ID `model` for a disjoint host moves credential route to oce-staged-http-*.
      live.set(activatedMultiPort);
      const reusedSnap = admit(
        [
          {
            id: "model",
            binary: "/usr/bin/curl",
            host: "extra.example.test",
            ports: [{ from: 443, to: 443 }],
          },
        ],
        6,
      );
      await applySnap(multiPortContext, reusedSnap);
      const reusedNet = live.get().network_policies as Record<
        string,
        {
          endpoints: {
            host: string;
            ports: number[];
            credential_binding?: unknown;
            tls?: string;
          }[];
        }
      >;
      assert.equal(reusedNet["oce-agent-model"]?.endpoints[0]?.host, "extra.example.test");
      assert.equal(reusedNet["oce-agent-model"]?.endpoints[0]?.tls, "NETWORK_TLS_MODE_SKIP");
      assert.equal(reusedNet["oce-agent-model"]?.endpoints[0]?.credential_binding, undefined);
      const movedRule = Object.keys(reusedNet).find((n) => n.startsWith("oce-staged-http-"))!;
      assert.ok(movedRule);
      assert.equal(await observes(multiPortContext, reusedSnap), true);

      const savedReused = structuredClone(live.get());
      live.set({
        ...savedReused,
        network_policies: {
          ...savedReused.network_policies,
          "oce-agent-model": {
            name: "oce-agent-model",
            binaries: [{ path: "/usr/bin/curl" }],
            endpoints: [
              {
                host: multiPortGrant.host,
                ports: [443],
                tls: "NETWORK_TLS_MODE_SKIP",
                enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
              },
            ],
          },
        },
      });
      const vOverlap = live.version();
      await assert.rejects(
        driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef),
        /differs from the admitted credential routes/,
      );
      assert.equal(live.version(), vOverlap);
      live.set(savedReused);

      const vReused = live.version();
      await driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef);
      assert.equal(live.version(), vReused + 1);
      assert.equal(live.get().network_policies[movedRule], undefined);
      assert.equal(
        (live.get().network_policies["oce-agent-model"] as { endpoints: { host: string }[] })
          ?.endpoints[0]?.host,
        "extra.example.test",
      );
      await driver.withdrawStagedCredentialRoute(multiPortContext, created.id!, binding.bindingRef);
      assert.equal(live.version(), vReused + 1);

      // Single-executable and any-executable (`/**`) direct credential_source routes:
      // live rename, multi-grant port stripping, and verified withdrawal preserving model route.
      const directHost = "api.direct.example.test";
      const onDirectHost = (id: string, binary: string, from = 443, to = from) => ({
        id,
        binary,
        host: directHost,
        ports: [{ from, to }],
      });
      const provisionDirect = async (
        revId: string,
        binary: string,
        additions: NonNullable<AgentRevision["sandboxPolicy"]>["additions"],
      ) => {
        const { binding: directBinding, revision: directRev } = withDirectCredentialBinding(
          multiPortRevision,
          {
            id: revId,
            sourceId: "cs_direct",
            host: directHost,
            binary,
            sandboxPolicy: admit(additions, 1),
          },
        );
        const directCtx = { ...context, revision: directRev };
        const directProvider = providerFor(directBinding);
        gateway.sandboxes.clear();
        await driver.provisionStagedHarness(directCtx);
        const sb = [...gateway.sandboxes.values()][0]!;
        gateway.sandboxes.set(sb.name, {
          ...sb,
          spec: { ...sb.spec!, providers: [provider, directProvider] },
          resourceVersion: "1",
        });
        live.set(sb.spec!.policy as Record<string, unknown>);
        await applySnap(directCtx, directRev.sandboxPolicy!, directRev.id);
        return { directBinding, directCtx, directProvider, sandboxId: sb.id! };
      };

      const single = await provisionDirect(
        "rev_00000000-0000-4000-8000-000000000098",
        "/usr/bin/curl",
        [multiPortGrant, onDirectHost("direct", "/usr/bin/curl")],
      );
      assert.equal(ruleForProvider(live.get(), single.directProvider)?.[0], "oce-agent-direct");
      await applySnap(single.directCtx, admit([multiPortGrant], 2));
      assert.match(
        ruleForProvider(live.get(), single.directProvider)?.[0] ?? "",
        /^oce-staged-http-/,
      );
      const modelBeforeSingleWithdraw = ruleForProvider(live.get(), provider)!;
      assert.ok(modelBeforeSingleWithdraw);
      await driver.withdrawStagedCredentialRoute(
        single.directCtx,
        single.sandboxId,
        single.directBinding.bindingRef,
      );
      assert.equal(ruleForProvider(live.get(), single.directProvider), undefined);
      assert.deepEqual(
        live.get().network_policies[modelBeforeSingleWithdraw[0]],
        modelBeforeSingleWithdraw[1],
      );

      const anySaved = [
        multiPortGrant,
        onDirectHost("direct-wget", "/usr/bin/wget"),
        onDirectHost("direct-curl", "/usr/bin/curl", 443, 444),
      ];
      const any = await provisionDirect(
        "rev_00000000-0000-4000-8000-000000000097",
        ANY_EXECUTABLE,
        anySaved,
      );
      const directHostRules = () =>
        Object.values(live.get().network_policies as Record<string, Record<string, unknown>>)
          .flatMap((rule) =>
            (rule.endpoints as { host: string; ports: number[]; credential_binding?: unknown }[])
              .filter((endpoint) => endpoint.host === directHost)
              .map((endpoint) => [
                (rule.binaries as { path: string }[])[0]!.path,
                endpoint.ports,
                endpoint.credential_binding !== undefined,
              ]),
          )
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      assert.deepEqual(directHostRules(), [
        [ANY_EXECUTABLE, [443], true],
        ["/usr/bin/curl", [444], false],
      ]);
      await applySnap(
        any.directCtx,
        admit([...anySaved, onDirectHost("direct-python", "/usr/bin/python3", 443, 445)], 2),
      );
      assert.deepEqual(directHostRules(), [
        [ANY_EXECUTABLE, [443], true],
        ["/usr/bin/curl", [444], false],
        ["/usr/bin/python3", [444, 445], false],
      ]);
      const modelBeforeAnyWithdraw = ruleForProvider(live.get(), provider)!;
      assert.ok(modelBeforeAnyWithdraw);
      await driver.withdrawStagedCredentialRoute(
        any.directCtx,
        any.sandboxId,
        any.directBinding.bindingRef,
      );
      assert.deepEqual(directHostRules(), [
        ["/usr/bin/curl", [444], false],
        ["/usr/bin/python3", [444, 445], false],
      ]);
      assert.deepEqual(
        live.get().network_policies[modelBeforeAnyWithdraw[0]],
        modelBeforeAnyWithdraw[1],
      );
    });
  }

  // Retained pre-upgrade compatibility (both legacy and service modes): overlapping saved
  // additions fail closed on fresh provisioning and live apply, while preserving observation,
  // live remediation, verified withdrawal (fail-closed on tamper), and retirement.
  await withScopedGateway(gateway, async ({ mount }) => {
    const live = mount({});
    const setupRetained = async (
      targetRevision: AgentRevision,
      sandboxId: string,
      providers: readonly string[],
    ) => {
      const targetContext = { ...context, revision: targetRevision };
      gateway.sandboxes.clear();
      await assert.rejects(
        driver.provisionStagedHarness(targetContext),
        /overlap a staged credential route/,
      );
      assert.equal(gateway.sandboxes.size, 0);
      const pre = stagedCredentialPolicies(
        idle,
        targetRevision,
        targetRevision.sandboxPolicy!,
        undefined,
        nativeSourceOwner,
        { allowRetainedOverlap: true },
      );
      const preIdle = pre.idle as PolicyDoc;
      const preAdmitted = pre.admitted as PolicyDoc;
      const stored = storedSandbox(
        {
          name: driver.harnessResource(targetContext).resourceName,
          workspace: sandbox.workspace!,
          labels: sandbox.labels,
          annotations: {
            ...sandbox.annotations,
            "openclaw.dev/revision-id": targetRevision.id,
            ...(mode === "service"
              ? {
                  "openclaw.dev/managed-policy-baseline-v1": openShellPolicyBaselineDigest(preIdle),
                }
              : {}),
          },
          spec: { ...sandbox.spec!, policy: structuredClone(preIdle), providers: [...providers] },
        },
        { id: sandboxId, resourceVersion: "1", phase: "SANDBOX_PHASE_READY" },
      );
      gateway.sandboxes.set(stored.name, stored);
      live.set(preAdmitted);
      return { targetContext, preIdle, preAdmitted, storedName: stored.name };
    };
    const assertRetired = async (
      targetRevision: AgentRevision,
      storedName: string,
      count: number,
    ) => {
      await driver.cleanup({ ...context, revision: targetRevision });
      if (mode === "service") {
        assert.equal(live.stopCalls(), count);
        assert.equal(gateway.sandboxes.get(storedName)?.phase, "SANDBOX_PHASE_STOPPED");
      } else {
        assert.equal(live.deleteCalls(), count);
        assert.equal(gateway.sandboxes.size, 0);
      }
    };

    // Case 1: Alternate-binary grant on model host (ports 443 + 8443).
    const altRevision: AgentRevision = {
      ...revision,
      id: "rev_00000000-0000-4000-8000-000000000097",
      sandboxPolicy: admit(
        [
          {
            id: "curl-model",
            binary: "/usr/bin/curl",
            host: grant.host,
            ports: [
              { from: 443, to: 443 },
              { from: 8443, to: 8443 },
            ],
          },
        ],
        1,
      ),
    };
    const altId = "11111111-1111-4111-8a11-111111111097";
    const alt = await setupRetained(altRevision, altId, [provider]);
    const preExtra = Object.keys(alt.preIdle.network_policies).find((n) =>
      n.startsWith("oce-staged-extra-"),
    )!;
    assert.ok(preExtra);
    assert.equal(await observes(alt.targetContext, altRevision.sandboxPolicy!), true);
    const newWildSnap = admit(
      [
        {
          id: "new-wild",
          binary: "/usr/bin/curl",
          host: "*.openai.com",
          ports: [{ from: 443, to: 443 }],
        },
      ],
      2,
    );
    await assert.rejects(
      driver.observeNetworkPolicy(alt.targetContext, newWildSnap),
      /overlap a staged credential route/,
    );
    await assert.rejects(
      applySnap(alt.targetContext, altRevision.sandboxPolicy!),
      /overlap a staged credential route/,
    );
    await assert.rejects(
      applySnap(alt.targetContext, newWildSnap),
      /overlap a staged credential route/,
    );

    // Live remediation to a disjoint snapshot succeeds.
    await applySnap(alt.targetContext, clearedSnapshot);
    assert.equal(await observes(alt.targetContext, clearedSnapshot), true);
    assert.equal(await observes(alt.targetContext, altRevision.sandboxPolicy!), false);

    // Verified withdrawal preserves the non-overlapping 8443 fragment and is idempotent.
    live.set(alt.preAdmitted);
    const altV = live.version();
    await driver.withdrawStagedCredentialRoute(alt.targetContext, altId, binding.bindingRef);
    assert.equal(live.version(), altV + 1);
    assert.ok(live.get().network_policies[preExtra]);
    assert.equal(
      Object.keys(live.get().network_policies).some((n) => n.startsWith("oce-staged-http-")),
      false,
    );
    await driver.withdrawStagedCredentialRoute(alt.targetContext, altId, binding.bindingRef);
    assert.equal(live.version(), altV + 1);
    await assertRetired(altRevision, alt.storedName, 1);

    // Case 2: Wildcard host addition (*.openai.com) beside model + independent direct binding.
    const { binding: wildDirect, revision: wildRevision } = withDirectCredentialBinding(revision, {
      id: "rev_00000000-0000-4000-8000-000000000096",
      sourceId: "cs_wild_direct",
      host: "api.direct.example.test",
      binary: "/usr/bin/curl",
      sandboxPolicy: admit(
        [
          {
            id: "wild-model",
            binary: "/usr/bin/curl",
            host: "*.openai.com",
            ports: [{ from: 443, to: 443 }],
          },
        ],
        1,
      ),
    });
    const wildId = "11111111-1111-4111-8a11-111111111096";
    const wild = await setupRetained(wildRevision, wildId, [provider, providerFor(wildDirect)]);
    assert.ok(wild.preAdmitted.network_policies["oce-agent-wild-model"]);
    assert.equal(await observes(wild.targetContext, wildRevision.sandboxPolicy!), true);
    await assert.rejects(
      applySnap(wild.targetContext, wildRevision.sandboxPolicy!),
      /overlap a staged credential route/,
    );

    // Tampered wildcard or injected overlapping rule fails closed on withdrawal.
    const savedWild = structuredClone(live.get());
    for (const [ruleName, host] of [
      ["oce-agent-wild-model", "*"],
      ["oce-agent-injected", "*.openai.com"],
    ] as const) {
      live.set({
        ...savedWild,
        network_policies: {
          ...savedWild.network_policies,
          [ruleName]: {
            name: ruleName,
            binaries: [{ path: "/usr/bin/curl" }],
            endpoints: [
              {
                host,
                ports: [443],
                tls: "NETWORK_TLS_MODE_SKIP",
                enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
              },
            ],
          },
        },
      });
      await assert.rejects(
        driver.withdrawStagedCredentialRoute(wild.targetContext, wildId, binding.bindingRef),
        /differs from the admitted credential routes/,
      );
    }
    live.set(savedWild);

    // Disjoint direct withdrawal preserves model + untouched wildcard; model withdrawal strips both.
    const vDirect = live.version();
    await driver.withdrawStagedCredentialRoute(wild.targetContext, wildId, wildDirect.bindingRef);
    assert.equal(live.version(), vDirect + 1);
    assert.ok(live.get().network_policies["oce-agent-wild-model"]);

    const vModel = live.version();
    await driver.withdrawStagedCredentialRoute(wild.targetContext, wildId, binding.bindingRef);
    assert.equal(live.version(), vModel + 1);
    assert.equal(live.get().network_policies["oce-agent-wild-model"], undefined);
    assert.equal(
      Object.keys(live.get().network_policies).some((n) => n.startsWith("oce-staged-http-")),
      false,
    );
    await driver.withdrawStagedCredentialRoute(wild.targetContext, wildId, binding.bindingRef);
    assert.equal(live.version(), vModel + 1);
    await assertRetired(wildRevision, wild.storedName, 2);
  });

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
        workspace: { url: workspaceUrl, mode },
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
      image: mode === "service" ? gatewayImage : agentImage,
      ...(mode === "service" && {
        command: harnessRuntimeCommand(`(() => {
require("node:fs").writeFileSync(process.env.MARKER, process.env.OPENCLAW_NODE_WORKER_EXECUTION ?? "");
return;
${NATIVE_WORKER_ENTRYPOINT}
})();`),
      }),
      environment: [
        ...context.requirements.environment,
        { name: "OCE_INSPECTED_WORKSPACE_NODE_URL", value: workspaceUrl },
      ],
      labels: { ...context.requirements.labels, "openclaw.dev/revision": repositoryRevision.id },
    },
  };
  // A repository binding alone, without a repository network policy, still refuses live
  // application before any Gateway call.
  const policyBeforeRepositoryRefusal = structuredClone(loaded);
  await assert.rejects(
    driver.applyNetworkPolicy(
      {
        ...repositoryContext,
        revision: { ...repositoryRevision, sandboxPolicy: revision.sandboxPolicy! },
      },
      {
        snapshot: revision.sandboxPolicy!,
        expectedProviderVersion: "1",
        operationId: randomUUID(),
      },
    ),
    /Deploy a new revision to change repository network policy/,
  );
  assert.deepEqual(loaded, policyBeforeRepositoryRefusal);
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
  if (mode === "service") {
    assertRetainedCommand(
      repositorySandbox.spec!.command,
      "d322f829d40f33ca45deb35414a23f1ff19139d5ee0475ed5713a9db1b0ed6e6",
    );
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
  if (mode === "service") {
    // Both image-owned worker Git files live here. Landlock must allow reading
    // the configuration and executing the helper without granting write access.
    const filesystem = repositoryIdle.filesystem as { read_only: string[]; read_write: string[] };
    for (const file of [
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
  loaded = combined;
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
  if (mode === "service") {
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
  }

  const stagedEntry = Object.entries(combined.network_policies).find(([name]) =>
    name.startsWith("oce-staged-http-"),
  );
  assert.ok(stagedEntry, "multiple model requests require staged HTTP policy rules");
  const extraStaged = structuredClone(combined);
  extraStaged.network_policies["oce-staged-http-unadmitted"] = structuredClone(stagedEntry[1]);
  loaded = extraStaged;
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
  loaded = alteredStaged;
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
  loaded = unadmittedRoute;
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    false,
  );

  // The creation annotation still binds fixed Sandbox policy independently of dynamic rules.
  const changedBaseline = structuredClone(combined);
  changedBaseline.network_policies["unadmitted-fixed"] = structuredClone(discoveryEntry[1]);
  loaded = changedBaseline;
  await assertBaselineMismatch(repositoryContext, repositoryRevision.sandboxPolicy!);

  // A broad discovery query or a missing Git rule must not be accepted as ready.
  const queryless = structuredClone(combined);
  const querylessEndpoint = (
    queryless.network_policies[discoveryEntry[0]]!.endpoints as Record<string, unknown>[]
  )[0]!;
  delete (querylessEndpoint.rules as { allow: Record<string, unknown> }[])[0]!.allow.query;
  loaded = queryless;
  assert.equal(
    (await driver.observeNetworkPolicy(repositoryContext, repositoryRevision.sandboxPolicy!))
      .matches,
    false,
  );
  const missing = structuredClone(combined);
  delete missing.network_policies[discoveryEntry[0]];
  loaded = missing;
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
  pluginAccepted: isManagedPluginPlaceholder("GOOGLE_TOKEN", process.env.GOOGLE_TOKEN, "cli"),
  wrongSourceAccepted: isManagedPluginPlaceholder("GOOGLE_TOKEN", process.env.OPENAI_API_KEY, "cli"),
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

async function verifyWorkerGitActivation(
  t: TestContext,
  command: unknown,
  repository: string,
  gitPlaceholder: string,
  modelEnvironment: string,
  prepare: (exec: (command: readonly string[], stdin: string) => number) => Promise<void>,
): Promise<void> {
  assert.ok(Array.isArray(command));
  const home = await temporaryDirectory(t, "staged-worker-git-");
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

export async function stagedManagedMcpPolicy(imported = false): Promise<Record<string, unknown>> {
  const gateway = workspaceGatewayClient();
  const configuration = openShellWorkspaceHarnessConfiguration();
  const occBackend = backendFor(gateway);
  const driver = new OpenShellSandboxDriver(configuration, {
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
  const release = { name: "Inventory", digest: "a".repeat(64), mcpServers: [server] };
  const install = imported
    ? importedMcpInstall(release, server)
    : managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.0");
  assert.ok(install);
  const pluginId = imported ? `occ-import:${release.digest}` : install.id;
  const slot = install.slotId;
  const pluginSource = { ...model.sourceRef, id: "cs_plugin" };
  const tool = imported ? "inventory_read" : "slack_search_messages";
  const selection = {
    enabled: true,
    driverPolicy: {
      releaseSha256: install.releaseSha256,
      ...(imported
        ? { servers: { [slot]: { sourceId: pluginSource.id, toolNames: [tool] } } }
        : { credentials: { [slot]: pluginSource.id }, toolNames: [tool] }),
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
  const nativeDriver = new OpenShellSandboxDriver(configuration, {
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
  const sharedGetOnlyTemplates = new Map<string, ConnectionTemplateVersion>([
    [
      sharedPluginSource.id,
      {
        mode: "static",
        templateId: "ctp_shared",
        version: 1,
        createdAt: "2026-01-01T00:00:00Z",
        destinations: pluginRequests.map(({ host }) => ({
          host,
          port: 443,
          path: "/api",
          method: "GET",
        })),
      },
    ],
  ]);
  const sharedTemplates = new Map<string, ConnectionTemplateVersion>([
    [
      sharedPluginSource.id,
      {
        mode: "static",
        templateId: "ctp_shared",
        version: 1,
        createdAt: "2026-01-01T00:00:00Z",
        destinations: pluginRequests.flatMap(({ host }) => [
          { host, port: 443, path: "/api", method: "GET" },
          { host, port: 443, path: "/api", method: "HEAD" },
        ]),
      },
    ],
  ]);
  assert.equal(gateway.sandboxes.size, 0);
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: duplicateSource,
      templates: sharedGetOnlyTemplates,
    }),
    false,
    "static GET-only templates must not implicitly admit HEAD on OpenShell",
  );
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: nativeDriver,
      proxy: nativeProxy,
      policy: duplicateSource,
      templates: sharedTemplates,
    }),
    false,
  );
  assert.equal(
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: duplicateSource,
      templates: sharedTemplates,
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
  gateway.sandboxes.set(sandbox.name, {
    ...sandbox,
    spec: { ...sandbox.spec!, providers: [modelProvider, pluginProvider] },
    resourceVersion: "2",
  });
  gateway.updatePolicy = async ({ policy, expectedResourceVersion }) => {
    const current = gateway.sandboxes.get(sandbox.name)!;
    assert.equal(expectedResourceVersion, current.resourceVersion);
    gateway.sandboxes.set(sandbox.name, { ...current, spec: { ...current.spec!, policy } });
  };
  const snapshot = revision.sandboxPolicy!;
  await driver.applyNetworkPolicy(context, {
    snapshot,
    expectedProviderVersion: "2",
    operationId: revision.id,
  });
  assert.equal((await driver.observeNetworkPolicy(context, snapshot)).matches, true);
  const loaded = gateway.sandboxes.get(sandbox.name)!.spec!.policy as {
    network_policies: Record<string, { endpoints: Record<string, unknown>[] }>;
  };
  const endpoint = Object.values(loaded.network_policies)
    .flatMap(({ endpoints }) => endpoints)
    .find(({ host }) => host === install.endpoint.host);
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
  return loaded;
}

export async function verifyStagedHarnessActivation(t: TestContext): Promise<void> {
  const directory = await temporaryDirectory(t, "staged-harness-");
  const marker = join(directory, "harness.json");
  const fresh = "openshell:resolve:env:v2_OPENAI_API_KEY";
  const freshPlugin = "openshell:resolve:env:v2_GOG_ACCESS_TOKEN";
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
  const driver = openShellDriver(gateway, driverConfiguration);
  const fixture = runtimeSandboxFixture(driver, { harnessId: "openclaw" });
  fixture.requirements.credentialAttachments = [];
  fixture.requirements.environment.push({ name: "MARKER", value: marker });
  // Keep the real native worker program in the rendered launch command. The controlled
  // entrypoint records activation first, instead of requiring a complete OpenClaw runtime.
  fixture.requirements.command = harnessRuntimeCommand(`(() => {
require("node:fs").writeFileSync(process.env.MARKER, JSON.stringify({ credential: process.env.OPENAI_API_KEY, pluginCredential: process.env.GOG_ACCESS_TOKEN }));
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
  const google = managedGoogleInstall;
  const googleSource = { ...binding.sourceRef, id: "cs_google" };
  const selection = {
    enabled: true,
    driverPolicy: {
      releaseSha256: google.releaseSha256,
      credentials: { account: googleSource.id },
    },
  };
  const description = await new OCCPluginDriver().describeDeployment({
    plugin: { catalog: "driver", pluginId: google.id },
    selection,
    connections: { account: { default: googleSource } },
  });
  const account = description.credentials.account?.default;
  assert.ok(account);
  // Use an exact reviewed request permitted by the account's Template, as frozen by admission.
  const googleRequest = description.networkRequirements.find(
    ({ id, match }) =>
      account.requests.some((rule) => rule.networkRequirementId === id) &&
      match.host === "www.googleapis.com" &&
      match.requestPolicy?.type === "http" &&
      match.requestPolicy.method === "GET" &&
      match.requestPolicy.path === "/calendar/v3/colors",
  )?.match;
  assert.ok(googleRequest?.binary === google.binaryPath);
  const discovery = description.networkRequirements
    .filter(({ id }) => !account.requests.some((rule) => rule.networkRequirementId === id))
    .map(({ match }) => match);
  const pluginBinding: DeploymentCredentialBinding = {
    bindingRef: JSON.stringify(["plugin", google.id, "account", "default"]),
    sourceRef: account.sourceRef,
    consumer: {
      kind: "plugin",
      pluginId: google.id,
      requirement: "account",
      connection: "default",
    },
    projection: account.projection,
  };
  const pluginSource = {
    sourceId: pluginBinding.sourceRef.id,
    sourceType: "oauth2-refresh-token" as const,
    tokenServiceInstanceId: "tokens",
  };
  const revision: AgentRevision = {
    ...base,
    plugins: {
      driver: { id: "occ-plugin", implementation: "occ/openclaw-plugin" },
      plugins: { [google.id]: selection },
    },
    credentialSources: [
      { sourceId: modelSourceId, sourceType: "static", tokenServiceInstanceId: "tokens" },
      pluginSource,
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
        allowed: [
          { binary: grant.binary, host: grant.host, ports: grant.ports },
          googleRequest,
          ...discovery,
        ],
      },
      bindings: [binding, pluginBinding],
      injectionPolicies: [
        {
          bindingRef: binding.bindingRef,
          allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
        },
        {
          bindingRef: pluginBinding.bindingRef,
          allowedRequests: [{ ...googleRequest, presentation: { header: "authorization" } }],
        },
      ],
    },
  };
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
  const localNodeCommand = (command: readonly string[]) => [
    process.execPath,
    ...command.slice(nodeIndex + 1),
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
        HOME: directory,
        OPENCLAW_WORKSPACE_DIR: directory,
      },
      stdio: "ignore",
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
      () => existsSync(join(directory, ".oce-staged-harness.sock")),
      5000,
      {
        interval: 10,
      },
    );
    const planPath = join(directory, ".oce-staged-harness.json");
    const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
      state: string;
      command: string[];
    };
    assert.equal(plan.state, "idle");
    assert.ok(Buffer.byteLength(JSON.stringify(plan.command)) > 8192);
    // Adapt only the container's unavailable tini binary for the local Harness child.
    writeFileSync(planPath, JSON.stringify({ ...plan, command: localNodeCommand(plan.command) }));
    return record;
  };
  gateway.execSandbox = async (request) => {
    if (request.environment.OPENCLAW_EXECUTABLE !== undefined) {
      assert.deepEqual(JSON.parse(request.stdin), setup);
      // The controlled setup Exec receipt stands in for the container's native setup output.
      writeFileSync(join(directory, ".oce-workspace-setup.json"), "{}");
      events.push("workspace-setup");
      return 0;
    }
    const result = spawnSync(process.execPath, request.command.slice(1), {
      env: {
        ...process.env,
        ...request.environment,
        HOME: directory,
        OPENAI_API_KEY: fresh,
        GOG_ACCESS_TOKEN: freshPlugin,
      },
      input: request.stdin,
      stdio: ["pipe", "ignore", "ignore"],
    });
    return result.status ?? 1;
  };
  gateway.deleteSandbox = async ({ name }) => {
    supervisor?.kill("SIGTERM");
    await exited;
    gateway.sandboxes.delete(name);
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
    tokenServiceImplementation: "occ/token-service",
    backend: backendFor(gateway),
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
  const calendar = { host: googleRequest.host, port: 443, path: "/calendar/v3/colors" };
  const googleTemplates = (destinations: readonly ConnectionEndpoint[]) =>
    new Map<string, ConnectionTemplateVersion>([
      [
        googleSource.id,
        {
          mode: "manual",
          templateId: "ctp_google",
          version: 1,
          createdAt: "2026-01-01T00:00:00Z",
          issuer: "https://accounts.google.com",
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenUrl: "https://oauth2.googleapis.com/token",
          scopes: [],
          authorizationParameters: {},
          destinations,
          useSharedCallback: false,
          configured: true,
        },
      ],
    ]);
  const templates = googleTemplates([calendar]);
  for (const unsafe of unsafeRevisions) {
    assert.equal(
      supportsOpenShellCredentialDeployment({
        sandbox: driver,
        proxy,
        policy: unsafe.revision.credentialDeployment!,
        templates,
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
  // The delivery pair qualifies policies independently of the launcher's Secret support.
  const pluginOnly = {
    ...revision.credentialDeployment!,
    networkAccessPolicy: { allowed: [googleRequest] },
    bindings: [pluginBinding],
    injectionPolicies: [
      {
        bindingRef: pluginBinding.bindingRef,
        allowedRequests: [{ ...googleRequest, presentation: { header: "authorization" } }],
      },
    ],
  };
  const qualifies = (destinations: readonly ConnectionEndpoint[]) =>
    supportsOpenShellCredentialDeployment({
      sandbox: driver,
      proxy,
      policy: pluginOnly,
      templates: googleTemplates(destinations),
    });
  const get: ConnectionEndpoint = { ...calendar, methods: ["GET"] };
  const head: ConnectionEndpoint = { ...calendar, methods: ["HEAD"] };
  assert.equal(
    supportsOpenShellCredentialDeployment({ sandbox: driver, proxy, policy: pluginOnly }),
    false,
    "a GET cannot be qualified without its Source Template",
  );
  assert.equal(qualifies([calendar]), true);
  assert.equal(qualifies([get]), false, "a native GET also admits HEAD");
  assert.equal(qualifies([{ ...calendar, methods: ["GET", "HEAD"] }]), true);
  assert.equal(qualifies([get, { ...head, path: "/calendar/**" }]), true);
  assert.equal(qualifies([get, { ...head, path: "/calendar/v3/colors/child" }]), false);
  assert.equal(qualifies([get, { ...head, host: "other.googleapis.com" }]), false);
  assert.equal(qualifies([get, { ...head, port: 8443 }]), false);
  await assert.rejects(
    driver.provisionStagedHarness({
      ...context,
      revision: {
        ...revision,
        harnessAuth: {
          method: "api_key",
          source: { kind: "secret", namespaceId: revision.namespaceId, id: "sec_model" },
          secretDriverId: "secrets",
        },
        credentialSources: [pluginSource],
        credentialDeployment: pluginOnly,
      },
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
      templates,
    }),
    true,
  );
  const target = await driver.provisionStagedHarness(context);
  assert.equal(target.sandboxId, SANDBOX_FIXTURE_ID);
  // The next worker may find the idle Sandbox if creation succeeded before Compute
  // recorded its identity. It must adopt that exact Sandbox before any Provider attachment.
  const retained = [...gateway.sandboxes.values()][0]!;
  const retainedCommand = retained.spec!.command;
  assert.ok(Array.isArray(retainedCommand));
  assertRetainedCommand(
    retainedCommand,
    "901d7aa193da1648c2c1455c04ccf61e50e46a0c7b0a69b8723d71657fa98013",
  );
  gateway.sandboxes.set(retained.name, {
    ...retained,
    spec: { ...retained.spec!, command: [...retainedCommand, "foreign-argument"] },
  });
  await assert.rejects(driver.provisionStagedHarness(context), {
    diagnosticCode: "OPENSHELL_SANDBOX_OWNERSHIP_MISMATCH",
  });
  gateway.sandboxes.set(retained.name, retained);
  const recovered = await driver.provisionStagedHarness(context);
  assert.deepEqual(recovered, target);
  assert.deepEqual(events, ["create-idle"]);
  // Maintenance never provisions the retained target again (audit turned on again, a replaced
  // Gateway grant), so audit binds that exact live Sandbox and nothing else.
  const audited: string[] = [];
  const auditing = openShellDriver(gateway, driverConfiguration, {
    bind: async (bound, sandboxId) => {
      assert.equal(bound.id, revision.id);
      audited.push(sandboxId);
    },
    unbind: async () => assert.fail("enrollment never unbinds"),
  });
  await auditing.enrollStagedHarnessAudit(context, target.sandboxId);
  assert.deepEqual(audited, [target.sandboxId]);
  await assert.rejects(
    auditing.enrollStagedHarnessAudit(context, "sandbox-replaced"),
    /staged Sandbox target is unavailable/,
  );
  await driver.enrollStagedHarnessAudit(context, "sandbox-replaced");
  assert.deepEqual(audited, [target.sandboxId], "audit off or a replaced target binds nothing");
  // Non-UUID live.id values (including uppercase UUIDs) must be refused before bind().
  const savedSandbox = [...gateway.sandboxes.values()][0]!;
  try {
    for (const invalidId of ["sandbox-fixture", SANDBOX_FIXTURE_ID.toUpperCase()]) {
      gateway.sandboxes.set(savedSandbox.name, { ...savedSandbox, id: invalidId });
      await assert.rejects(
        auditing.enrollStagedHarnessAudit(context, invalidId),
        /OpenShell returned no revision-owned Sandbox ID for audit\./,
      );
    }
  } finally {
    gateway.sandboxes.set(savedSandbox.name, savedSandbox);
  }
  assert.deepEqual(audited, [target.sandboxId], "invalid Sandbox IDs must never bind");
  // gRPC PERMISSION_DENIED during enrollment maps through gatewayIdentityRefusal.
  const originalGetSandbox = gateway.getSandbox;
  gateway.getSandbox = async () => {
    throw Object.assign(new Error("7 PERMISSION_DENIED: denied"), {
      code: 7,
      details: "denied",
    });
  };
  try {
    await assert.rejects(
      auditing.enrollStagedHarnessAudit(context, target.sandboxId),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.name, "SandboxGatewayUnauthorizedError");
        assert.equal((error as { transient?: unknown }).transient, false);
        assert.match(
          error.message,
          /OpenShell refused the controller gateway identity in Workspace .*, so Sandbox .* cannot be enrolled for audit\./,
        );
        return true;
      },
    );
  } finally {
    gateway.getSandbox = originalGetSandbox;
  }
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
    // OpenShell marks retained credentialed endpoints when composing effective withdrawal evidence.
    for (const rule of Object.values(effective.network_policies)) {
      for (const endpoint of rule.endpoints) {
        if (endpoint.credential_binding !== undefined) {
          endpoint.provider_credentialed = true;
        }
      }
    }
    return { workspace, policy: effective, version: policyVersion, configuration_admitted: true };
  };
  assert.equal(
    (await driver.observeNetworkPolicy(context, revision.sandboxPolicy!)).matches,
    false,
  );

  // The separate Credential Proxy owner creates and attaches the Provider before UpdateConfig.
  const provider = openShellProviderName(binding.sourceRef.id);
  gateway.providers.set(provider, {
    name: provider,
    type: "openai",
    labels: {},
    config: {},
    resourceVersion: "1",
  });
  const pluginProvider = openShellCredentialProviderName(pluginBinding);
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
    spec: { ...sandbox.spec!, providers: [provider, pluginProvider] },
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
  const compiledEndpoints = Object.values(policyRevision.network_policies).flatMap(
    ({ endpoints }) => endpoints,
  );
  assert.deepEqual(
    compiledEndpoints.find((endpoint) => endpoint.path === "/calendar/v3/colors"),
    {
      host: googleRequest.host,
      ports: [443],
      path: "/calendar/v3/colors",
      protocol: "rest",
      enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
      rules: [{ allow: { method: "GET", path: "/calendar/v3/colors" } }],
      credential_binding: { provider: pluginProvider },
    },
  );
  assert.deepEqual(
    compiledEndpoints.find((endpoint) => endpoint.path === "/discovery/v1/apis/calendar/v3/rest"),
    {
      host: "www.googleapis.com",
      ports: [443],
      path: "/discovery/v1/apis/calendar/v3/rest",
      protocol: "rest",
      enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
      rules: [{ allow: { method: "GET", path: "/discovery/v1/apis/calendar/v3/rest" } }],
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
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), {
    credential: fresh,
    pluginCredential: freshPlugin,
  });
  delete fixture.requirements.workspaceSetup;
  await driver.prepareStagedHarness(context, projections);
  await driver.activateStagedHarness(context);

  // Live-applied disjoint Agent additions coexist with staged credential withdrawal.
  const extraGrant = {
    id: "live-extra",
    binary: "/usr/bin/curl",
    host: "live-extra.example.test",
    ports: [{ from: 443, to: 443 }],
  };
  const liveSnapshot = driver.admitNetworkPolicy(
    [...revision.sandboxPolicy!.additions, extraGrant],
    2,
    revision.sandboxPolicy!.defaults,
  );
  await driver.applyNetworkPolicy(context, {
    snapshot: liveSnapshot,
    expectedProviderVersion: gateway.sandboxes.get(sandbox.name)!.resourceVersion!,
    operationId: randomUUID(),
  });
  assert.ok(policyRevision.network_policies["oce-agent-live-extra"]);

  // Revocation leaves the model, live-applied Agent rule, and credential-free discovery routes
  // active. Replay must avoid another UpdateConfig.
  const activePolicy = structuredClone(policyRevision);
  const retainedNetworks = Object.fromEntries(
    Object.entries(activePolicy.network_policies).filter(([, { endpoints }]) =>
      endpoints.every(({ path }) => path !== "/calendar/v3/colors"),
    ),
  );
  const activeVersion = policyVersion;
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef);
  assert.deepEqual(policyRevision, { ...activePolicy, network_policies: retainedNetworks });
  assert.equal(policyVersion, activeVersion + 1);
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, pluginBinding.bindingRef);
  assert.equal(policyVersion, activeVersion + 1, "a retry must observe the already reduced policy");

  // Restore the revision's original additions before checking recovery against revision.sandboxPolicy.
  const baseRetainedNetworks = Object.fromEntries(
    Object.entries(retainedNetworks).filter(([name]) => name !== "oce-agent-live-extra"),
  );
  // The selected Proxy removes the withdrawn Provider. Recovery must keep the model and
  // independent public discovery without recreating the Plugin's injection or exclusive route.
  gateway.sandboxes.set(sandbox.name, {
    ...gateway.sandboxes.get(sandbox.name)!,
    spec: { ...gateway.sandboxes.get(sandbox.name)!.spec!, providers: [provider] },
    resourceVersion: "3",
  });
  assert.equal((await driver.observeNetworkPolicy(context, liveSnapshot)).matches, true);
  await driver.applyNetworkPolicy(context, {
    snapshot: revision.sandboxPolicy!,
    expectedProviderVersion: "3",
    operationId: revision.id,
  });
  assert.deepEqual(policyRevision.network_policies, baseRetainedNetworks);
  await driver.prepareStagedHarness(context, [projections[0]!]);

  // Reusing the original `model` grant ID for a disjoint destination keeps the new credential-free
  // L4 rule under `oce-agent-model` and moves the preserved model credential rule to
  // `oce-staged-http-*`. Model credential withdrawal must match by current content, remove the
  // renamed credential rule, and preserve the disjoint `oce-agent-model` L4 rule so Provider
  // detachment is not blocked by a permitted live policy edit.
  const reusedModelGrantAfterPlugin = driver.admitNetworkPolicy(
    [
      {
        id: "model",
        binary: "/usr/bin/curl",
        host: "extra.example.test",
        ports: [{ from: 443, to: 443 }],
      },
    ],
    3,
    revision.sandboxPolicy!.defaults,
  );
  await driver.applyNetworkPolicy(context, {
    snapshot: reusedModelGrantAfterPlugin,
    expectedProviderVersion: "3",
    operationId: randomUUID(),
  });
  assert.equal(
    policyRevision.network_policies["oce-agent-model"]?.endpoints[0]?.host,
    "extra.example.test",
  );
  const renamedModelEntry = Object.entries(policyRevision.network_policies).find(
    ([name, value]) =>
      name.startsWith("oce-staged-http-") &&
      value.endpoints.some((endpoint) => endpoint.host === grant.host),
  );
  assert.ok(
    renamedModelEntry,
    "reusing grant id `model` must move the model credential route to oce-staged-http-*",
  );
  const versionBeforeModelWithdraw = policyVersion;
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, binding.bindingRef);
  assert.equal(policyVersion, versionBeforeModelWithdraw + 1);
  assert.equal(policyRevision.network_policies[renamedModelEntry[0]], undefined);
  assert.equal(
    policyRevision.network_policies["oce-agent-model"]?.endpoints[0]?.host,
    "extra.example.test",
    "model withdrawal must preserve the disjoint reused oce-agent-model L4 rule",
  );
  assert.equal(
    Object.values(policyRevision.network_policies).some(({ endpoints }) =>
      endpoints.some(
        (endpoint) =>
          endpoint.host === grant.host &&
          (endpoint.credential_binding !== undefined ||
            (Array.isArray(endpoint.ports) && endpoint.ports.includes(443))),
      ),
    ),
    false,
    "model withdrawal must remove the renamed credential rule",
  );
  // Replaying withdrawal after the renamed rule is already absent must be idempotent.
  await driver.withdrawStagedCredentialRoute(context, target.sandboxId, binding.bindingRef);
  assert.equal(policyVersion, versionBeforeModelWithdraw + 1);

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
  assert.equal(gateway.sandboxes.size, 0);
  assert.equal(
    supervisor?.exitCode,
    0,
    "Sandbox stop must stop its canonical supervisor and Harness child",
  );
}
