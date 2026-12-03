import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type {
  Agent,
  AgentRevision,
  AuthorizationDecision,
  ComputeDriver,
  SandboxDriver,
  SandboxNetworkGrant,
  SandboxPolicy,
  SandboxPolicyApplication,
} from "@openclaw-enterprise/contracts";
import {
  admitRepositoryNetworkPolicy,
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
} from "../../packages/contracts/src/index.ts";
import {
  InMemoryPlatformState,
  ProtectedExecutionNetworkPolicyError,
  ResourceStateConflictError,
  ScopeViolationError,
  type ClaimedWork,
  type PlatformUnitOfWork,
  type PostgresPlatformState,
} from "../../packages/occ/src/index.ts";
import { createControllerTransactions } from "../../packages/occ/src/controller-transactions.ts";
import { createSandboxPolicyOperations } from "../../packages/occ/src/sandbox-policy.ts";
import { reconcileSandboxPolicy } from "../../apps/controller/src/worker/sandbox-policy.ts";
import { seedSessionRevision } from "./repository-sessions.contract.ts";

test("memory SandboxPolicy keeps pending custody until explicit settlement", async () => {
  const state = new InMemoryPlatformState();
  const { namespace, agent, revision } = await seedSessionRevision(state);
  const read = () => state.read((unit) => unit.sandboxPolicies.find(namespace.id, agent.id));
  const save = (policy: SandboxPolicy, expectedVersion = policy.version) =>
    state.transact((unit) => unit.sandboxPolicies.save(policy, expectedVersion));
  const initial = await read();
  assert.ok(initial);
  const application: SandboxPolicyApplication = {
    id: randomUUID(),
    revisionId: revision.id,
    policyVersion: initial.version,
    snapshot: {
      driverId: "sandbox-persistence",
      implementation: "deterministic-test",
      version: initial.version,
      defaults: {},
      additions: initial.additions,
    },
    state: "pending",
    requestedBy: "principal-policy-test",
    requestedAt: "2030-03-17T17:46:40.000Z",
  };
  const pending = { ...initial, application };
  assert.deepEqual(await save(pending), pending);
  await assert.rejects(save(initial), ScopeViolationError);
  assert.deepEqual(await read(), pending);

  const withProviderCas = {
    ...pending,
    application: { ...application, expectedProviderVersion: "provider-cas-1" },
  };
  assert.deepEqual(await save(withProviderCas), withProviderCas);
  await assert.rejects(save(initial), ScopeViolationError);
  assert.deepEqual(await read(), withProviderCas);
  const failed: SandboxPolicy = {
    ...withProviderCas,
    application: { ...withProviderCas.application, state: "failed", reason: "UNCONFIRMED" },
  };
  assert.deepEqual(await save(failed), failed);
  const next = { ...initial, version: initial.version + 1 };
  assert.deepEqual(await save(next, initial.version), next);

  const nextApplication: SandboxPolicyApplication = {
    ...application,
    id: randomUUID(),
    policyVersion: next.version,
    snapshot: { ...application.snapshot, version: next.version },
  };
  assert.deepEqual(await save({ ...next, application: nextApplication }), {
    ...next,
    application: nextApplication,
  });
  const applied: SandboxPolicy = {
    ...next,
    application: { ...nextApplication, state: "applied", providerVersion: "provider-policy-2" },
    applied: {
      revisionId: revision.id,
      policyVersion: next.version,
      providerVersion: "provider-policy-2",
      appliedAt: "2030-03-17T17:47:00.000Z",
    },
  };
  assert.deepEqual(await save(applied), applied);
  const appliedEvidence = applied.applied;
  assert.ok(appliedEvidence);
  const afterApplied = { ...next, version: next.version + 1, applied: appliedEvidence };
  assert.deepEqual(await save(afterApplied, next.version), afterApplied);
});

const ALLOWED_DECISION: AuthorizationDecision = {
  allowed: true,
  reason: "allowed",
  driverId: "iam-test",
  evidence: { groupIds: [], bindingIds: [], roleIds: [], restrictionIds: [] },
};

function stubComputeDriver(): ComputeDriver {
  return {
    capability: "compute",
    id: "compute-k8s",
    implementation: "kubernetes",
    ensureNamespace: async (ns) => ({ namespaceId: ns.id, namespaceReady: true }),
    deleteNamespace: async (ns) => ({ namespaceId: ns.id, namespaceDeleted: true }),
    prepareRevision: async (rev) => ({
      namespaceId: rev.namespaceId,
      agentId: rev.agentId,
      revisionId: rev.id,
      ready: true,
    }),
    observeRevision: async () => ({ state: "running" }),
    stopRevision: async () => {},
    retireRevision: async () => {},
  };
}

function stubSandboxDriver(): SandboxDriver {
  return {
    capability: "sandbox",
    id: "sandbox-openshell",
    implementation: "openshell",
    supportsHarnessExecutionMode: {
      openclaw: { dedicated: { supported: true }, embedded: { supported: false } },
    },
    facets: ["networking"],
    cleanup: async () => {},
    networkPolicy: { wildcards: true, portRanges: true, live: true },
    admitNetworkPolicy: (additions, version, defaults) => ({
      driverId: "sandbox-openshell",
      implementation: "openshell",
      version,
      defaults: defaults ?? {},
      additions,
    }),
    observeNetworkPolicy: async () => ({
      resourceVersion: "1",
      policyVersion: "1",
      state: "applied",
      matches: true,
    }),
    applyNetworkPolicy: async () => {},
  };
}

function buildPolicyOperations(input: {
  readonly state: InMemoryPlatformState;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly driver: SandboxDriver;
  readonly ceiling: readonly SandboxNetworkGrant[];
  readonly hasCredentialProxy: boolean;
  readonly hasCredentialProxyDelivery: boolean;
  readonly operationsRecorded: unknown[];
  readonly activeRevisionOverride?: AgentRevision;
}) {
  const createdAt = "2030-03-17T17:46:40.000Z";
  const baseTransactions = createControllerTransactions({
    platformState: input.state,
    installation: {
      id: "ins_staged_policy",
      name: "Staged policy test",
      createdAt,
    },
  });
  const override = input.activeRevisionOverride;
  const wrapView = <
    T extends { agents: Record<string, unknown>; revisions: Record<string, unknown> },
  >(
    view: T,
  ): T =>
    override === undefined
      ? view
      : {
          ...view,
          agents: {
            ...view.agents,
            findAgent: async (...args: unknown[]) => {
              const agent = await (
                view.agents.findAgent as (...a: unknown[]) => Promise<Agent | undefined>
              )(...args);
              return agent ? { ...agent, activeRevisionId: override.id } : undefined;
            },
            lockAgent: async (...args: unknown[]) => {
              const agent = await (
                view.agents.lockAgent as (...a: unknown[]) => Promise<Agent | undefined>
              )(...args);
              return agent ? { ...agent, activeRevisionId: override.id } : undefined;
            },
          },
          revisions: {
            ...view.revisions,
            findRevision: async () => override,
          },
        };
  const transactions =
    override === undefined
      ? baseTransactions
      : {
          read: <T>(work: (view: PlatformUnitOfWork) => Promise<T>) =>
            baseTransactions.read((view) => work(wrapView(view as never) as never)),
          transact: <T>(work: (unit: PlatformUnitOfWork) => Promise<T>) =>
            baseTransactions.transact((unit) => work(wrapView(unit as never) as never)),
        };
  const snapshot = {
    request: {
      principalId: "principal",
      action: "read" as const,
      resource: { kind: "agent" as const, id: input.agentId, namespaceId: input.namespaceId },
    },
    decision: ALLOWED_DECISION,
  };
  return createSandboxPolicyOperations({
    qualifyRepositoryEdit: async () => undefined,
    repositoryCeiling: () => [],
    installationId: "ins_staged_policy",
    ceiling: input.ceiling,
    transactions,
    authority: {
      authorize: async () => snapshot,
      authorizationDecision: async () => snapshot,
      holdAuthority: async () => {},
      authorizationAuthority: () => ({
        capability: "iam",
        id: "iam-test",
        implementation: "test",
        lookupIdentity: async () => undefined,
        authorize: async () => ALLOWED_DECISION,
      }),
    },
    hasCredentialProxy: () => input.hasCredentialProxy,
    hasCredentialProxyDelivery: () => input.hasCredentialProxyDelivery,
    record: async (_unit, operation) => {
      input.operationsRecorded.push(operation);
    },
    resolveConfiguration: () => ({
      capability: "sandbox",
      driverId: input.driver.id,
      implementation: input.driver.implementation,
      binding: "sandbox-policy",
      definition: {
        configurationSchema: { type: "object" },
        validateConfiguration: () => [],
      },
      contribution: {
        scope: "agent",
        key: "sandbox-network-policy",
        configurationSchema: { type: "object", properties: { additions: { type: "array" } } },
        validateConfiguration: () => [],
      },
    }),
    hasSandboxSelection: () => true,
    selectSandbox: () => input.driver,
    selectedCompute: () => stubComputeDriver(),
    timestamp: () => "2030-03-17T17:47:00.000Z",
  });
}

async function createStagedPolicyFixture(options: {
  readonly hasCredentialProxy: boolean;
  readonly hasCredentialProxyDelivery: boolean;
}) {
  const state = new InMemoryPlatformState();
  const createdAt = "2030-03-17T17:46:40.000Z";
  const namespaceId = `ns_${randomUUID()}`;
  const configurationId = `cfg_${randomUUID()}`;
  const agentId = `agt_${randomUUID()}`;
  const modelSourceId = `cs_${randomUUID()}`;
  const servicePrincipalId = `service-agent-${randomUUID()}`;
  const namespace = {
    id: namespaceId,
    name: "staged-policy",
    status: "ready" as const,
    createdAt,
  };
  const grantA: SandboxNetworkGrant = {
    id: "api-a",
    binary: "/usr/bin/curl",
    host: "api-a.example.test",
    ports: [{ from: 443, to: 443 }],
  };
  const grantB: SandboxNetworkGrant = {
    id: "api-b",
    binary: "/usr/bin/curl",
    host: "api-b.example.test",
    ports: [{ from: 443, to: 443 }],
  };
  const ceiling = [grantA, grantB] as const;
  const driver = stubSandboxDriver();
  const tokenServiceInstanceId = randomUUID();
  const repoSourceId = `cs_${randomUUID()}`;
  await state.transact(async (unit) => {
    await unit.installations.createInstallation({
      id: "ins_staged_policy",
      name: "Staged policy test",
      createdAt,
    });
    await unit.installations.selectTokenServiceInstance({
      id: tokenServiceInstanceId,
      driverId: "token-service-test",
      storeIdentity: "staged-policy-test",
    });
    await unit.namespaces.createNamespace(namespace);
    await unit.configurations.createConfiguration({
      id: configurationId,
      namespaceId,
      kind: "agent",
      generation: 1,
      createdAt,
    });
    await unit.credentialSources.createCredentialSource({
      id: modelSourceId,
      namespaceId,
      name: "Staged model source",
      type: "static",
      config: { [SOURCE_PROVIDER_PRESET_CONFIG_KEY]: "openai" },
      ownerCapability: "token_service",
      tokenServiceInstanceId,
      state: "ready",
      createdAt,
    });
    const agent: Agent = {
      id: agentId,
      namespaceId,
      name: "Staged model Agent",
      configurationId,
      backendId: null,
      executionMode: "dedicated",
      gatewayManagedMode: true,
      servicePrincipalId,
      status: "active",
      desiredRuntimeState: "running",
      sandboxPolicyEditing: true,
      harnessAuth: { method: "credential_source", sourceId: modelSourceId },
      credentialSources: [{ sourceId: modelSourceId }],
      createdAt,
    };
    await unit.agents.createAgent(agent);
    await unit.agents.setSandboxPolicyEditing(namespaceId, agentId, true);
    await unit.agents.transitionAgentDesiredRuntimeState(
      namespaceId,
      agentId,
      "stopped",
      "running",
    );
  });
  const operationsRecorded: unknown[] = [];
  const operations = buildPolicyOperations({
    state,
    namespaceId: namespace.id,
    agentId,
    driver,
    ceiling,
    hasCredentialProxy: options.hasCredentialProxy,
    hasCredentialProxyDelivery: options.hasCredentialProxyDelivery,
    operationsRecorded,
  });
  return {
    state,
    namespace,
    configurationId,
    servicePrincipalId,
    agentId,
    modelSourceId,
    repoSourceId,
    tokenServiceInstanceId,
    grantA,
    grantB,
    ceiling,
    driver,
    operations,
    operationsRecorded,
  };
}

function buildStagedModelRevision(input: {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly configurationId: string;
  readonly servicePrincipalId: string;
  readonly modelSourceId: string;
  readonly repoSourceId?: string;
  readonly tokenServiceInstanceId?: string;
  readonly additions: readonly SandboxNetworkGrant[];
  readonly version: number;
  readonly repositoryBinding?: boolean;
  readonly repositoryNetworkPolicy?: boolean;
  readonly repositoryCredentials?: boolean;
}): AgentRevision {
  const revisionId = `rev_${randomUUID()}`;
  const modelRequest = {
    binary: "/usr/bin/codex",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST", path: "/v1/responses" },
  };
  const repoRequest = {
    binary: "/usr/bin/git",
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET", path: "/org/repo.git/info/refs" },
  };
  const repoSourceId = input.repoSourceId ?? `cs_${randomUUID()}`;
  const tokenServiceInstanceId = input.tokenServiceInstanceId ?? "ts_instance_1";
  const repoPolicy = input.repositoryNetworkPolicy
    ? admitRepositoryNetworkPolicy(
        [{ repository: "org/repo", access: "read" }],
        [{ repository: "org/repo", access: "read" }],
      )
    : undefined;
  return {
    id: revisionId,
    namespaceId: input.namespaceId,
    agentId: input.agentId,
    revision: 1,
    configurationId: input.configurationId,
    configurationKind: "agent",
    configurationGeneration: 1,
    gatewayManagedMode: true,
    backendId: null,
    servicePrincipalId: input.servicePrincipalId,
    configuration: { models: { default: "openai/gpt-5" } },
    harness: {
      id: "codex",
      mode: "dedicated",
      version: "1.0.0",
      overrides: {},
      configuration: {},
    },
    compute: { id: "compute-k8s", implementation: "kubernetes" },
    sandboxDriverId: "sandbox-openshell",
    harnessAuth: {
      method: "credential_source",
      sourceId: input.modelSourceId,
      sourceType: "static",
      tokenServiceInstanceId,
    },
    credentialSources: [
      {
        sourceId: input.modelSourceId,
        sourceType: "static",
        tokenServiceInstanceId,
      },
      ...(input.repositoryBinding
        ? [
            {
              sourceId: repoSourceId,
              sourceType: "github-app-installation" as const,
              tokenServiceInstanceId,
            },
          ]
        : []),
    ],
    executionAdmission: { version: 8, mode: "standalone" },
    credentialDeployment: {
      driver: {
        id: "sandbox-openshell",
        implementation: "openshell",
        configurationId: "a".repeat(64),
      },
      proxyDriverId: "sandbox-openshell",
      networkAccessPolicy: {
        allowed: [
          modelRequest,
          ...(input.repositoryBinding ? [repoRequest] : []),
          ...input.additions.map(({ binary, host, ports }) => ({ binary, host, ports })),
        ],
      },
      bindings: [
        {
          bindingRef: "model",
          sourceRef: {
            kind: "credential_source",
            namespaceId: input.namespaceId,
            id: input.modelSourceId,
          },
          consumer: { kind: "model", providerId: "openai" },
          projection: { environment: "OPENAI_API_KEY" },
        },
        ...(input.repositoryBinding
          ? [
              {
                bindingRef: "repository",
                sourceRef: {
                  kind: "credential_source" as const,
                  namespaceId: input.namespaceId,
                  id: repoSourceId,
                },
                consumer: { kind: "repository" as const },
                projection: {
                  environment: "GITHUB_TOKEN",
                },
              },
            ]
          : []),
      ],
      injectionPolicies: [
        {
          bindingRef: "model",
          allowedRequests: [{ ...modelRequest, presentation: { header: "authorization" } }],
        },
        ...(input.repositoryBinding
          ? [
              {
                bindingRef: "repository",
                allowedRequests: [{ ...repoRequest, presentation: { header: "authorization" } }],
              },
            ]
          : []),
      ],
    },
    sandboxPolicy: {
      driverId: "sandbox-openshell",
      implementation: "openshell",
      version: input.version,
      defaults: {},
      additions: input.additions,
      ...(repoPolicy === undefined ? {} : { repositoryNetworkPolicy: repoPolicy }),
    },
    ...(input.repositoryCredentials
      ? {
          repositoryCredentials: {
            authorization: "credential_source" as const,
            driver: { id: "sandbox-openshell", implementation: "openshell" },
            bindings: [
              {
                backendId: "github-backend",
                repositoryRef: "github-repository:org/repo",
                profile: "github-repository" as const,
                grant: {
                  providerInstanceId: "provider-1",
                  repositoryId: "1",
                  grantId: "grant-1",
                },
              },
            ],
          },
        }
      : {}),
    createdAt: "2030-03-17T17:46:50.000Z",
  };
}

for (const hasCredentialProxy of [false, true]) {
  test(`staged-model standalone Agent allows pre-deploy and post-deploy save and live apply (legacyProxy=${hasCredentialProxy})`, async () => {
    const f = await createStagedPolicyFixture({
      hasCredentialProxy,
      hasCredentialProxyDelivery: true,
    });
    const before = await f.operations.getAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
    );
    assert.equal(before.protectedExecution, false);
    assert.equal(before.configuration?.actions.save?.available, true);
    assert.equal(before.configuration?.actions.apply?.available, false);

    const validatedBefore = await f.operations.validateAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
      1,
      [f.grantA],
    );
    assert.deepEqual(validatedBefore, { success: true, data: { additions: [f.grantA] } });

    const savedBefore = await f.operations.updateAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
      1,
      [f.grantA],
    );
    assert.equal(savedBefore.version, 2);
    assert.deepEqual(savedBefore.additions, [f.grantA]);

    const revision = buildStagedModelRevision({
      namespaceId: f.namespace.id,
      agentId: f.agentId,
      configurationId: f.configurationId,
      servicePrincipalId: f.servicePrincipalId,
      modelSourceId: f.modelSourceId,
      tokenServiceInstanceId: f.tokenServiceInstanceId,
      additions: [f.grantA],
      version: 2,
    });
    await f.state.transact(async (unit) => {
      await unit.revisions.createRevision(revision);
      await unit.agents.compareAndSetActiveRevision(
        f.namespace.id,
        f.agentId,
        undefined,
        revision.id,
      );
    });

    const after = await f.operations.getAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
    );
    assert.equal(after.protectedExecution, false);
    assert.equal(after.configuration?.actions.save?.available, true);
    assert.equal(after.configuration?.actions.apply?.available, true);

    const validatedAfter = await f.operations.validateAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
      2,
      [f.grantA, f.grantB],
    );
    assert.deepEqual(validatedAfter, {
      success: true,
      data: { additions: [f.grantA, f.grantB] },
    });

    const savedAfter = await f.operations.updateAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
      2,
      [f.grantA, f.grantB],
    );
    assert.equal(savedAfter.version, 3);
    assert.deepEqual(savedAfter.additions, [f.grantA, f.grantB]);

    const applied = await f.operations.applyAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
      3,
      revision.id,
    );
    assert.equal(applied.application?.state, "pending");
    assert.equal(applied.application?.revisionId, revision.id);
    assert.deepEqual(applied.application?.snapshot.additions, [f.grantA, f.grantB]);
    assert.equal(f.operationsRecorded.length, 1);

    // Save-and-apply also succeeds once the pending application settles.
    await f.state.transact(async (unit) => {
      const current = await unit.sandboxPolicies.find(f.namespace.id, f.agentId);
      assert.ok(current?.application);
      await unit.sandboxPolicies.save(
        {
          ...current,
          application: { ...current.application, state: "applied", providerVersion: "2" },
        },
        current.version,
      );
    });
    const saveAndApplied = await f.operations.applyAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
      3,
      revision.id,
      [f.grantB],
    );
    assert.equal(saveAndApplied.version, 4);
    assert.deepEqual(saveAndApplied.additions, [f.grantB]);
    assert.equal(saveAndApplied.application?.state, "pending");
    assert.equal(f.operationsRecorded.length, 2);
  });
}

test("repository-bound standalone revisions stay locked against additions and live apply", async () => {
  for (const variant of [
    {
      name: "full native staged repository",
      repositoryBinding: true,
      repositoryNetworkPolicy: true,
      repositoryCredentials: true,
    },
    { name: "repository binding only", repositoryBinding: true },
    { name: "repositoryNetworkPolicy only", repositoryNetworkPolicy: true },
    { name: "repositoryCredentials only", repositoryCredentials: true },
  ]) {
    const f = await createStagedPolicyFixture({
      hasCredentialProxy: false,
      hasCredentialProxyDelivery: true,
    });
    const syntheticRevision = buildStagedModelRevision({
      namespaceId: f.namespace.id,
      agentId: f.agentId,
      configurationId: f.configurationId,
      servicePrincipalId: f.servicePrincipalId,
      modelSourceId: f.modelSourceId,
      repoSourceId: f.repoSourceId,
      tokenServiceInstanceId: f.tokenServiceInstanceId,
      additions: [],
      version: 1,
      ...variant,
    });
    const syntheticOps = buildPolicyOperations({
      state: f.state,
      namespaceId: f.namespace.id,
      agentId: f.agentId,
      driver: f.driver,
      ceiling: f.ceiling,
      hasCredentialProxy: false,
      hasCredentialProxyDelivery: true,
      operationsRecorded: [],
      activeRevisionOverride: syntheticRevision,
    });

    const view = await syntheticOps.getAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
    );
    assert.equal(view.protectedExecution, true, variant.name);
    assert.equal(view.configuration?.actions.apply?.available, false, variant.name);
    await assert.rejects(
      () =>
        syntheticOps.validateAgentSandboxPolicy(
          "principal",
          f.namespace.id,
          f.agentId,
          "networking",
          1,
          [f.grantA],
        ),
      ProtectedExecutionNetworkPolicyError,
      variant.name,
    );
    await assert.rejects(
      () =>
        syntheticOps.updateAgentSandboxPolicy(
          "principal",
          f.namespace.id,
          f.agentId,
          "networking",
          1,
          [f.grantA],
        ),
      ProtectedExecutionNetworkPolicyError,
      variant.name,
    );
    const cleared = await syntheticOps.updateAgentSandboxPolicy(
      "principal",
      f.namespace.id,
      f.agentId,
      "networking",
      1,
      [],
    );
    assert.equal(cleared.version, 2, variant.name);
    await assert.rejects(
      () =>
        syntheticOps.applyAgentSandboxPolicy(
          "principal",
          f.namespace.id,
          f.agentId,
          "networking",
          2,
          syntheticRevision.id,
        ),
      ResourceStateConflictError,
      variant.name,
    );
  }
});

test("protected execution revisions remain locked against additions and live apply", async () => {
  const f = await createStagedPolicyFixture({
    hasCredentialProxy: true,
    hasCredentialProxyDelivery: true,
  });
  const baseRevision = buildStagedModelRevision({
    namespaceId: f.namespace.id,
    agentId: f.agentId,
    configurationId: f.configurationId,
    servicePrincipalId: f.servicePrincipalId,
    modelSourceId: f.modelSourceId,
    tokenServiceInstanceId: f.tokenServiceInstanceId,
    additions: [],
    version: 1,
  });
  const {
    credentialDeployment: _credentialDeployment,
    credentialSources: _credentialSources,
    sandboxPolicy: _sandboxPolicy,
    ...baseWithoutStaged
  } = baseRevision;
  const protectedRevision: AgentRevision = {
    ...baseWithoutStaged,
    executionAdmission: { version: 3, mode: "protected" },
    harnessAuth: {
      method: "credential_source",
      sourceId: f.modelSourceId,
      sourceType: "static",
      credentialGatewayId: "proxy-legacy",
      loginMode: "api_key",
    },
    egressPlan: {
      id: `egp_${randomUUID()}`,
      generation: 1,
      driver: {
        id: "proxy-legacy",
        implementation: "openshell",
        configurationId: "a".repeat(64),
      },
      egressDriverId: "proxy-legacy",
      sandboxDriverId: "sandbox-openshell",
      execution: {
        installationId: "ins_staged_policy",
        namespaceId: f.namespace.id,
        agentId: f.agentId,
        revisionId: baseRevision.id,
        servicePrincipalId: f.servicePrincipalId,
        executionId: randomUUID(),
      },
      routes: [],
    },
  };
  const protectedOps = buildPolicyOperations({
    state: f.state,
    namespaceId: f.namespace.id,
    agentId: f.agentId,
    driver: f.driver,
    ceiling: f.ceiling,
    hasCredentialProxy: true,
    hasCredentialProxyDelivery: true,
    operationsRecorded: [],
    activeRevisionOverride: protectedRevision,
  });

  const view = await protectedOps.getAgentSandboxPolicy(
    "principal",
    f.namespace.id,
    f.agentId,
    "networking",
  );
  assert.equal(view.protectedExecution, true);
  assert.equal(view.configuration?.actions.apply?.available, false);
  await assert.rejects(
    () =>
      protectedOps.updateAgentSandboxPolicy(
        "principal",
        f.namespace.id,
        f.agentId,
        "networking",
        1,
        [f.grantA],
      ),
    ProtectedExecutionNetworkPolicyError,
  );
  await assert.rejects(
    () =>
      protectedOps.applyAgentSandboxPolicy(
        "principal",
        f.namespace.id,
        f.agentId,
        "networking",
        1,
        protectedRevision.id,
      ),
    ProtectedExecutionNetworkPolicyError,
  );
});

test("sandbox policy worker fails permanently before touching the provider for repository-bound standalone revisions", async () => {
  const namespaceId = `ns_${randomUUID()}`;
  const agentId = `agt_${randomUUID()}`;
  const grant: SandboxNetworkGrant = {
    id: "api-a",
    binary: "/usr/bin/curl",
    host: "api-a.example.test",
    ports: [{ from: 443, to: 443 }],
  };
  const revision = buildStagedModelRevision({
    namespaceId,
    agentId,
    configurationId: `cfg_${randomUUID()}`,
    servicePrincipalId: `service-agent-${randomUUID()}`,
    modelSourceId: `cs_${randomUUID()}`,
    additions: [],
    version: 1,
    repositoryBinding: true,
  });
  const application: SandboxPolicyApplication = {
    id: randomUUID(),
    revisionId: revision.id,
    policyVersion: 2,
    snapshot: {
      driverId: "sandbox-openshell",
      implementation: "openshell",
      version: 2,
      defaults: {},
      additions: [grant],
    },
    expectedProviderVersion: "1",
    state: "pending",
    requestedBy: "principal",
    requestedAt: "2030-03-17T17:47:00.000Z",
  };
  let policy: SandboxPolicy = {
    id: `sbp_${agentId.slice(4)}`,
    namespaceId,
    agentId,
    version: 2,
    additions: [grant],
    application,
  };
  const outcomes: string[] = [];
  let providerCalls = 0;
  const unit = {
    namespaces: { lockNamespace: async () => ({ id: namespaceId, status: "ready" }) },
    agents: {
      lockAgent: async () => ({
        id: agentId,
        status: "active",
        desiredRuntimeState: "running",
        activeRevisionId: revision.id,
      }),
    },
    sandboxPolicies: {
      find: async () => policy,
      save: async (next: SandboxPolicy) => (policy = next),
    },
    revisions: { findRevision: async () => revision },
    audit: { append: async () => {} },
  } as unknown as PlatformUnitOfWork;
  const queue = {
    heartbeat: async (claim: ClaimedWork) => claim,
    complete: async () => outcomes.push("complete"),
    fail: async (_claim: ClaimedWork, { code }: { code: string }) => outcomes.push(`fail ${code}`),
    retry: async (_claim: ClaimedWork, { code }: { code: string }) =>
      outcomes.push(`retry ${code}`),
  };
  const outcome = await reconcileSandboxPolicy(
    {
      configurations: {
        resolve: () => ({
          capability: "sandbox",
          driverId: "sandbox-openshell",
          implementation: "openshell",
          binding: {
            driverId: "sandbox-openshell",
            implementation: "openshell",
            configurationHash: "a".repeat(64),
          },
          contribution: {
            scope: "agent",
            key: "sandbox-network-policy",
            configurationSchema: { type: "object" },
            validateConfiguration: () => [],
          },
        }),
      } as never,
      state: {
        transactWithQueue: (
          operation: (u: PlatformUnitOfWork, q: typeof queue) => Promise<unknown>,
        ) => operation(unit, queue),
      } as unknown as PostgresPlatformState,
      queueOptions: {} as never,
      driver: {
        ...stubSandboxDriver(),
        async observeNetworkPolicy() {
          providerCalls++;
          return { resourceVersion: "1", policyVersion: "1", state: "applied", matches: false };
        },
        async applyNetworkPolicy() {
          providerCalls++;
        },
      },
      compute: {
        ...stubComputeDriver(),
        resolveSandboxNamespace: async (ns) => ns,
      },
      iam: {
        capability: "iam",
        id: "iam",
        implementation: "test",
        lookupIdentity: async () => undefined,
        authorize: async () => ALLOWED_DECISION,
      },
      installationId: "ins_test",
      ceiling: [grant],
      signal: AbortSignal.timeout(5_000),
      maxAttempts: 5,
      deadlineMs: 600_000,
      leaseDurationMs: 30_000,
    },
    {
      idempotencyKey: `agent:${agentId}:reconcile:sandbox_policy:${application.id}`,
      namespaceId,
      agentId,
      actorId: "principal",
      attemptCount: 1,
      ageMs: 0,
    } as ClaimedWork,
  );
  assert.equal(outcome, "permanent");
  assert.equal(providerCalls, 0);
  assert.deepEqual(outcomes, ["fail SANDBOX_POLICY_UNSUPPORTED"]);
  assert.equal(policy.application?.state, "failed");
  assert.equal(policy.application?.reason, "SANDBOX_POLICY_UNSUPPORTED");
});
