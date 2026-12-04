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

const CREATED_AT = "2030-03-17T17:46:40.000Z";
const GRANT_A: SandboxNetworkGrant = {
  id: "api-a",
  binary: "/usr/bin/curl",
  host: "api-a.example.test",
  ports: [{ from: 443, to: 443 }],
};
const GRANT_B: SandboxNetworkGrant = {
  id: "api-b",
  binary: "/usr/bin/curl",
  host: "api-b.example.test",
  ports: [{ from: 443, to: 443 }],
};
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
    admitNetworkPolicy: (additions, version, defaults = {}) => ({
      driverId: "sandbox-openshell",
      implementation: "openshell",
      version,
      defaults,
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

function bindPolicyOperations(input: {
  readonly state: InMemoryPlatformState;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly driver: SandboxDriver;
  readonly hasCredentialProxy: boolean;
  readonly activeRevisionOverride?: AgentRevision;
}) {
  const baseTransactions = createControllerTransactions({
    platformState: input.state,
    installation: { id: "ins_staged_policy", name: "Staged policy test", createdAt: CREATED_AT },
  });
  const override = input.activeRevisionOverride;
  const wrapView = <
    T extends {
      agents: Record<string, (...a: unknown[]) => Promise<unknown>>;
      revisions: Record<string, unknown>;
    },
  >(
    view: T,
  ): T =>
    override === undefined
      ? view
      : {
          ...view,
          agents: {
            ...view.agents,
            findAgent: async (...args) => {
              const agent = (await view.agents.findAgent!(...args)) as Agent | undefined;
              return agent ? { ...agent, activeRevisionId: override.id } : undefined;
            },
            lockAgent: async (...args) => {
              const agent = (await view.agents.lockAgent!(...args)) as Agent | undefined;
              return agent ? { ...agent, activeRevisionId: override.id } : undefined;
            },
          },
          revisions: { ...view.revisions, findRevision: async () => override },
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
  const operationsRecorded: unknown[] = [];
  const authSnapshot = {
    request: {
      principalId: "principal",
      action: "read" as const,
      resource: { kind: "agent" as const, id: input.agentId, namespaceId: input.namespaceId },
    },
    decision: ALLOWED_DECISION,
  };
  const ops = createSandboxPolicyOperations({
    qualifyRepositoryEdit: async () => undefined,
    repositoryCeiling: () => [],
    installationId: "ins_staged_policy",
    ceiling: [GRANT_A, GRANT_B],
    transactions,
    authority: {
      authorize: async () => authSnapshot,
      authorizationDecision: async () => authSnapshot,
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
    hasCredentialProxyDelivery: () => true,
    record: async (_unit, operation) => {
      operationsRecorded.push(operation);
    },
    resolveConfiguration: () => ({
      capability: "sandbox",
      driverId: input.driver.id,
      implementation: input.driver.implementation,
      binding: "sandbox-policy",
      definition: { configurationSchema: { type: "object" }, validateConfiguration: () => [] },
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
  return {
    operationsRecorded,
    get: () =>
      ops.getAgentSandboxPolicy("principal", input.namespaceId, input.agentId, "networking"),
    validate: (version: number, additions: readonly SandboxNetworkGrant[]) =>
      ops.validateAgentSandboxPolicy(
        "principal",
        input.namespaceId,
        input.agentId,
        "networking",
        version,
        additions,
      ),
    save: (version: number, additions: readonly SandboxNetworkGrant[]) =>
      ops.updateAgentSandboxPolicy(
        "principal",
        input.namespaceId,
        input.agentId,
        "networking",
        version,
        additions,
      ),
    apply: (version: number, revisionId: string, additions?: readonly SandboxNetworkGrant[]) =>
      ops.applyAgentSandboxPolicy(
        "principal",
        input.namespaceId,
        input.agentId,
        "networking",
        version,
        revisionId,
        additions,
      ),
  };
}

async function createStagedPolicyFixture(hasCredentialProxy = false) {
  const state = new InMemoryPlatformState();
  const namespaceId = `ns_${randomUUID()}`;
  const configurationId = `cfg_${randomUUID()}`;
  const agentId = `agt_${randomUUID()}`;
  const modelSourceId = `cs_${randomUUID()}`;
  const servicePrincipalId = `service-agent-${randomUUID()}`;
  const tokenServiceInstanceId = randomUUID();
  const driver = stubSandboxDriver();
  await state.transact(async (unit) => {
    await unit.installations.createInstallation({
      id: "ins_staged_policy",
      name: "Staged policy test",
      createdAt: CREATED_AT,
    });
    await unit.installations.selectTokenServiceInstance({
      id: tokenServiceInstanceId,
      driverId: "token-service-test",
      storeIdentity: "staged-policy-test",
    });
    await unit.namespaces.createNamespace({
      id: namespaceId,
      name: "staged-policy",
      status: "ready",
      createdAt: CREATED_AT,
    });
    await unit.configurations.createConfiguration({
      id: configurationId,
      namespaceId,
      kind: "agent",
      generation: 1,
      createdAt: CREATED_AT,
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
      createdAt: CREATED_AT,
    });
    await unit.agents.createAgent({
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
      createdAt: CREATED_AT,
    });
    await unit.agents.setSandboxPolicyEditing(namespaceId, agentId, true);
    await unit.agents.transitionAgentDesiredRuntimeState(
      namespaceId,
      agentId,
      "stopped",
      "running",
    );
  });
  const makeRevision = (
    options: {
      readonly additions?: readonly SandboxNetworkGrant[];
      readonly version?: number;
      readonly repositoryBinding?: boolean;
      readonly repositoryNetworkPolicy?: boolean;
      readonly repositoryCredentials?: boolean;
    } = {},
  ): AgentRevision => {
    const additions = options.additions ?? [];
    const repoSourceId = `cs_${randomUUID()}`;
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
    const repoPolicy = options.repositoryNetworkPolicy
      ? admitRepositoryNetworkPolicy(
          [{ repository: "org/repo", access: "read" }],
          [{ repository: "org/repo", access: "read" }],
        )
      : undefined;
    return {
      id: `rev_${randomUUID()}`,
      namespaceId,
      agentId,
      revision: 1,
      configurationId,
      configurationKind: "agent",
      configurationGeneration: 1,
      gatewayManagedMode: true,
      backendId: null,
      servicePrincipalId,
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
        sourceId: modelSourceId,
        sourceType: "static",
        tokenServiceInstanceId,
      },
      credentialSources: [
        { sourceId: modelSourceId, sourceType: "static", tokenServiceInstanceId },
        ...(options.repositoryBinding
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
            ...(options.repositoryBinding ? [repoRequest] : []),
            ...additions.map(({ binary, host, ports }) => ({ binary, host, ports })),
          ],
        },
        bindings: [
          {
            bindingRef: "model",
            sourceRef: { kind: "credential_source", namespaceId, id: modelSourceId },
            consumer: { kind: "model", providerId: "openai" },
            projection: { environment: "OPENAI_API_KEY" },
          },
          ...(options.repositoryBinding
            ? [
                {
                  bindingRef: "repository",
                  sourceRef: { kind: "credential_source" as const, namespaceId, id: repoSourceId },
                  consumer: { kind: "repository" as const },
                  projection: { environment: "GITHUB_TOKEN" },
                },
              ]
            : []),
        ],
        injectionPolicies: [
          {
            bindingRef: "model",
            allowedRequests: [{ ...modelRequest, presentation: { header: "authorization" } }],
          },
          ...(options.repositoryBinding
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
        version: options.version ?? 1,
        defaults: {},
        additions,
        ...(repoPolicy === undefined ? {} : { repositoryNetworkPolicy: repoPolicy }),
      },
      ...(options.repositoryCredentials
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
  };
  const ops = bindPolicyOperations({ state, namespaceId, agentId, driver, hasCredentialProxy });
  return {
    state,
    namespaceId,
    agentId,
    modelSourceId,
    servicePrincipalId,
    driver,
    ops,
    makeRevision,
    withOverride: (activeRevisionOverride: AgentRevision) =>
      bindPolicyOperations({
        state,
        namespaceId,
        agentId,
        driver,
        hasCredentialProxy,
        activeRevisionOverride,
      }),
  };
}

for (const hasCredentialProxy of [false, true]) {
  test(`staged-model standalone Agent allows pre-deploy and post-deploy save and live apply (legacyProxy=${hasCredentialProxy})`, async () => {
    const f = await createStagedPolicyFixture(hasCredentialProxy);
    const before = await f.ops.get();
    assert.equal(before.protectedExecution, false);
    assert.equal(before.configuration?.actions.save?.available, true);
    assert.equal(before.configuration?.actions.apply?.available, false);
    assert.deepEqual(await f.ops.validate(1, [GRANT_A]), {
      success: true,
      data: { additions: [GRANT_A] },
    });
    const savedBefore = await f.ops.save(1, [GRANT_A]);
    assert.equal(savedBefore.version, 2);
    assert.deepEqual(savedBefore.additions, [GRANT_A]);

    const revision = f.makeRevision({ additions: [GRANT_A], version: 2 });
    await f.state.transact(async (unit) => {
      await unit.revisions.createRevision(revision);
      await unit.agents.compareAndSetActiveRevision(
        f.namespaceId,
        f.agentId,
        undefined,
        revision.id,
      );
    });

    const after = await f.ops.get();
    assert.equal(after.protectedExecution, false);
    assert.equal(after.configuration?.actions.save?.available, true);
    assert.equal(after.configuration?.actions.apply?.available, true);
    assert.deepEqual(await f.ops.validate(2, [GRANT_A, GRANT_B]), {
      success: true,
      data: { additions: [GRANT_A, GRANT_B] },
    });
    const savedAfter = await f.ops.save(2, [GRANT_A, GRANT_B]);
    assert.equal(savedAfter.version, 3);
    assert.deepEqual(savedAfter.additions, [GRANT_A, GRANT_B]);

    const applied = await f.ops.apply(3, revision.id);
    assert.equal(applied.application?.state, "pending");
    assert.equal(applied.application?.revisionId, revision.id);
    assert.deepEqual(applied.application?.snapshot.additions, [GRANT_A, GRANT_B]);
    assert.equal(f.ops.operationsRecorded.length, 1);

    // Save-and-apply also succeeds once the pending application settles.
    await f.state.transact(async (unit) => {
      const current = await unit.sandboxPolicies.find(f.namespaceId, f.agentId);
      assert.ok(current?.application);
      await unit.sandboxPolicies.save(
        {
          ...current,
          application: { ...current.application, state: "applied", providerVersion: "2" },
        },
        current.version,
      );
    });
    const saveAndApplied = await f.ops.apply(3, revision.id, [GRANT_B]);
    assert.equal(saveAndApplied.version, 4);
    assert.deepEqual(saveAndApplied.additions, [GRANT_B]);
    assert.equal(saveAndApplied.application?.state, "pending");
    assert.equal(f.ops.operationsRecorded.length, 2);
  });
}

test("repository-bound standalone and protected revisions stay locked against additions and live apply", async () => {
  type Fixture = Awaited<ReturnType<typeof createStagedPolicyFixture>>;
  const lockedCases: readonly {
    readonly name: string;
    readonly hasCredentialProxy?: boolean;
    readonly applyError:
      typeof ResourceStateConflictError | typeof ProtectedExecutionNetworkPolicyError;
    readonly build: (f: Fixture) => AgentRevision;
  }[] = [
    {
      name: "full native staged repository",
      applyError: ResourceStateConflictError,
      build: (f) =>
        f.makeRevision({
          repositoryBinding: true,
          repositoryNetworkPolicy: true,
          repositoryCredentials: true,
        }),
    },
    {
      name: "repository binding only",
      applyError: ResourceStateConflictError,
      build: (f) => f.makeRevision({ repositoryBinding: true }),
    },
    {
      name: "repositoryNetworkPolicy only",
      applyError: ResourceStateConflictError,
      build: (f) => f.makeRevision({ repositoryNetworkPolicy: true }),
    },
    {
      name: "repositoryCredentials only",
      applyError: ResourceStateConflictError,
      build: (f) => f.makeRevision({ repositoryCredentials: true }),
    },
    {
      name: "protected execution (mode=protected)",
      hasCredentialProxy: true,
      applyError: ProtectedExecutionNetworkPolicyError,
      build: (f) => {
        const {
          credentialDeployment: _c,
          credentialSources: _s,
          sandboxPolicy: _p,
          ...base
        } = f.makeRevision();
        return {
          ...base,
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
              namespaceId: f.namespaceId,
              agentId: f.agentId,
              revisionId: base.id,
              servicePrincipalId: f.servicePrincipalId,
              executionId: randomUUID(),
            },
            routes: [],
          },
        };
      },
    },
  ];

  for (const scenario of lockedCases) {
    const f = await createStagedPolicyFixture(scenario.hasCredentialProxy ?? false);
    const revision = scenario.build(f);
    const ops = f.withOverride(revision);
    const view = await ops.get();
    assert.equal(view.protectedExecution, true, scenario.name);
    assert.equal(view.configuration?.actions.apply?.available, false, scenario.name);
    await assert.rejects(
      () => ops.validate(1, [GRANT_A]),
      ProtectedExecutionNetworkPolicyError,
      scenario.name,
    );
    await assert.rejects(
      () => ops.save(1, [GRANT_A]),
      ProtectedExecutionNetworkPolicyError,
      scenario.name,
    );
    const cleared = await ops.save(1, []);
    assert.equal(cleared.version, 2, scenario.name);
    await assert.rejects(() => ops.apply(2, revision.id), scenario.applyError, scenario.name);
  }
});

test("sandbox policy worker fails permanently before touching the provider for repository-bound standalone revisions", async () => {
  const f = await createStagedPolicyFixture();
  const revision = f.makeRevision({ repositoryBinding: true });
  const application: SandboxPolicyApplication = {
    id: randomUUID(),
    revisionId: revision.id,
    policyVersion: 2,
    snapshot: {
      driverId: "sandbox-openshell",
      implementation: "openshell",
      version: 2,
      defaults: {},
      additions: [GRANT_A],
    },
    expectedProviderVersion: "1",
    state: "pending",
    requestedBy: "principal",
    requestedAt: "2030-03-17T17:47:00.000Z",
  };
  let policy: SandboxPolicy = {
    id: `sbp_${f.agentId.slice(4)}`,
    namespaceId: f.namespaceId,
    agentId: f.agentId,
    version: 2,
    additions: [GRANT_A],
    application,
  };
  const outcomes: string[] = [];
  let providerCalls = 0;
  const unit = {
    namespaces: { lockNamespace: async () => ({ id: f.namespaceId, status: "ready" }) },
    agents: {
      lockAgent: async () => ({
        id: f.agentId,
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
        ...f.driver,
        async observeNetworkPolicy() {
          providerCalls++;
          return { resourceVersion: "1", policyVersion: "1", state: "applied", matches: false };
        },
        async applyNetworkPolicy() {
          providerCalls++;
        },
      },
      compute: { ...stubComputeDriver(), resolveSandboxNamespace: async (ns) => ns },
      iam: {
        capability: "iam",
        id: "iam",
        implementation: "test",
        lookupIdentity: async () => undefined,
        authorize: async () => ALLOWED_DECISION,
      },
      installationId: "ins_test",
      ceiling: [GRANT_A],
      signal: AbortSignal.timeout(5_000),
      maxAttempts: 5,
      deadlineMs: 600_000,
      leaseDurationMs: 30_000,
    },
    {
      idempotencyKey: `agent:${f.agentId}:reconcile:sandbox_policy:${application.id}`,
      namespaceId: f.namespaceId,
      agentId: f.agentId,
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
