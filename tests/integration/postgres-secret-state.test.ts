import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type {
  Agent,
  AgentRevision,
  Namespace,
  Secret,
  SecretBindings,
  StaticCredentialSource,
} from "@openclaw-enterprise/contracts";
import type { Pool } from "pg";
import type { PlatformStateStore, PlatformUnitOfWork } from "../../packages/occ/src/index.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { makeWorkDue } from "../helpers/postgres-worker-revision-queue.ts";
import { SECRET_NAME_CONFLICT } from "../helpers/refusal-text.mjs";

type ConfigurationInput = Parameters<
  PlatformUnitOfWork["configurations"]["createConfiguration"]
>[0];
type AgentInput = Parameters<PlatformUnitOfWork["agents"]["createAgent"]>[0];

function identifier(kind: string) {
  return `${kind}_${randomUUID()}`;
}

function shortName(prefix: string) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

function resources() {
  const namespaceId = identifier("ns");
  const configurationId = identifier("cfg");
  const agentId = identifier("agt");
  const createdAt = new Date().toISOString();
  const namespace: Namespace = {
    id: namespaceId,
    name: `Secret state ${randomUUID()}`,
    status: "ready",
    createdAt,
  };
  const configuration: ConfigurationInput = {
    id: configurationId,
    namespaceId,
    kind: "agent",
    generation: 1,
    createdAt,
  };
  const agent: AgentInput = {
    id: agentId,
    namespaceId,
    name: `Secret owner ${randomUUID()}`,
    configurationId,
    backendId: null,
    harnessAuth: null,
    executionMode: "dedicated",
    desiredRuntimeState: "stopped",
    status: "active",
    servicePrincipalId: `service-agent-${randomUUID()}`,
    createdAt,
  };
  return { namespace, configuration, agent };
}

function secret(namespaceId: string, name = `model-key-${randomUUID()}`): Secret {
  return {
    id: identifier("sec"),
    namespaceId,
    name,
    driverId: "kubernetes-secret",
    backendRef: {
      namespaceName: shortName("ns"),
      name: `${shortName("agent")}.credentials`,
      key: "value",
      uid: randomUUID(),
    },
    createdAt: new Date().toISOString(),
  };
}

function bindingsFor(
  source: StaticCredentialSource,
  destinations: readonly string[],
): SecretBindings {
  const ref = {
    kind: "credential_source",
    namespaceId: source.namespaceId,
    id: source.id,
  } as const;
  return Object.fromEntries(
    destinations.map((name) => [name, { source: ref, delivery: { type: "env" } }]),
  );
}

function tooManyBindings(source: StaticCredentialSource) {
  return bindingsFor(
    source,
    Array.from({ length: 65 }, (_, index) => `MODEL_KEY_${index}`),
  );
}

function acceptedBindings(source: StaticCredentialSource) {
  return bindingsFor(source, ["SERVICE_TOKEN", "EXTERNAL_API_KEY"]);
}

function rejectedDestinationBindings(source: StaticCredentialSource): readonly SecretBindings[] {
  return [
    bindingsFor(source, ["CODEX_TOKEN"]),
    bindingsFor(source, ["OPENAI_API_KEY"]),
    bindingsFor(source, ["PATH"]),
    tooManyBindings(source),
  ];
}

async function assertStateBindingDestinationGrammar(
  state: PlatformUnitOfWork,
  namespaceId: string,
  configuration: ConfigurationInput,
  source: StaticCredentialSource,
) {
  for (const bindings of rejectedDestinationBindings(source)) {
    await assert.rejects(
      state.configurations.advanceConfigurationGeneration(
        namespaceId,
        configuration.id,
        configuration.generation,
        bindings,
      ),
      { name: "ScopeViolationError" },
    );
  }

  const advanced = await state.configurations.advanceConfigurationGeneration(
    namespaceId,
    configuration.id,
    configuration.generation,
    acceptedBindings(source),
  );
  assert.ok(advanced, "the current Configuration generation must advance");
  assert.deepEqual(advanced.secretBindings, acceptedBindings(source));
  assert.equal(advanced.generation, configuration.generation + 1);
}

async function insertSqlConfiguration(pool: Pool, namespaceId: string, bindings: unknown) {
  await pool.query<Record<string, unknown>>(
    `INSERT INTO occ.configurations (id, namespace_id, kind, generation, secret_bindings, created_at)
     VALUES ($1, $2, 'agent', 1, $3::jsonb, now())`,
    [identifier("cfg"), namespaceId, JSON.stringify(bindings)],
  );
}

async function queueRevision(
  state: PlatformUnitOfWork,
  agent: Agent,
  configuration: ConfigurationInput,
  model: StaticCredentialSource,
  revisionNumber: number,
) {
  const dedicated = agent.executionMode === "dedicated";
  const harnessId = dedicated ? "codex" : "openclaw";
  const modelSource = {
    sourceId: model.id,
    sourceType: model.type,
    tokenServiceInstanceId: model.tokenServiceInstanceId,
  };
  const revision = await state.revisions.createRevision({
    id: identifier("rev"),
    namespaceId: agent.namespaceId,
    agentId: agent.id,
    development: true,
    revision: revisionNumber,
    configurationId: configuration.id,
    configurationKind: configuration.kind,
    configurationGeneration: configuration.generation,
    ...(configuration.secretBindings && {
      secretBindings: configuration.secretBindings,
      gatewayTokenServiceInstanceId: model.tokenServiceInstanceId,
    }),
    backendId: null,
    gatewayManagedMode: agent.gatewayManagedMode,
    harnessAuth: {
      method: "credential_source",
      ...modelSource,
      ...(dedicated && { startup: { delivery: "direct", loginMode: "api_key" } }),
    },
    credentialSources: [modelSource],
    configuration: {
      ...createHarnessConfiguration(harnessId, "gpt-4.1"),
      ...(configuration.secretBindings && { cron: { webhookToken: "${GW_TOKEN}" } }),
    },
    harness: {
      id: harnessId,
      version: "1.0.0",
      mode: agent.executionMode,
      overrides: {},
      configuration: {},
    },
    compute: { id: "compute-kubernetes-local", implementation: "kubernetes-local" },
    executionAdmission: { version: 2, mode: "unprotected" },
    servicePrincipalId: agent.servicePrincipalId,
    createdAt: new Date().toISOString(),
  } satisfies AgentRevision);
  await state.operations.append({
    kind: "agent_revision",
    action: "reconcile",
    namespaceId: agent.namespaceId,
    resourceId: revision.id,
    actorId: "principal-source-state",
  });
}

async function ensureInstallation(store: PlatformStateStore) {
  const existing = await store.read((state) => state.installations.getInstallation());
  if (existing !== undefined) {
    return existing;
  }
  return store.transact((state) =>
    state.installations.createInstallation({
      id: identifier("ins"),
      name: `Secret state ${randomUUID()}`,
      createdAt: new Date().toISOString(),
    }),
  );
}

async function gatewaySource(
  store: PlatformStateStore,
  namespaceId: string,
  pool?: Pool,
): Promise<StaticCredentialSource> {
  const existing = await pool?.query<{ id: string }>(
    "SELECT id FROM occ.token_service_instances LIMIT 1",
  );
  const instanceId =
    existing?.rows[0]?.id ??
    (
      await store.transact((state) =>
        state.installations.selectTokenServiceInstance({
          id: randomUUID(),
          driverId: "state-test-token-service",
          storeIdentity: "state-test-store",
        }),
      )
    ).id;
  return {
    id: identifier("cs"),
    namespaceId,
    name: `Gateway Source ${randomUUID()}`,
    type: "static",
    config: {},
    ownerCapability: "token_service",
    tokenServiceInstanceId: instanceId,
    state: "ready",
    createdAt: new Date().toISOString(),
  };
}

function gatewayBindingFor(source: StaticCredentialSource): SecretBindings {
  return {
    GW_TOKEN: {
      source: { kind: "credential_source", namespaceId: source.namespaceId, id: source.id },
    },
  };
}

async function exerciseRepository(store: PlatformStateStore, pool?: Pool) {
  await ensureInstallation(store);
  const { namespace, configuration, agent: initialAgent } = resources();
  const storedSecret = secret(namespace.id);
  const source = await gatewaySource(store, namespace.id, pool);
  const replacement = secret(namespace.id);
  const agent = await store.transact(async (state) => {
    await state.namespaces.createNamespace(namespace);
    assert.equal(await state.namespaces.hasSecrets(namespace.id), false);
    // Namespace-owned Secrets can be registered before any Agent exists.
    assert.deepEqual(await state.secrets.createSecret(storedSecret), storedSecret);
    assert.equal(await state.namespaces.hasSecrets(namespace.id), true);
    assert.deepEqual(await state.secrets.findSecret(namespace.id, storedSecret.id), storedSecret);
    assert.deepEqual(await state.secrets.listSecrets(namespace.id), [storedSecret]);
    assert.deepEqual(await state.secrets.lockSecret(namespace.id, storedSecret.id), storedSecret);
    await state.credentialSources.createCredentialSource(source);
    await state.configurations.createConfiguration(configuration);
    return state.agents.createAgent(initialAgent);
  });

  await store.transact(async (state) => {
    await assertStateBindingDestinationGrammar(state, namespace.id, configuration, source);
    assert.ok(await state.credentialSources.findBlockingReference(namespace.id, source.id));
    const cleared = await state.configurations.advanceConfigurationGeneration(
      namespace.id,
      configuration.id,
      configuration.generation + 1,
      {},
    );
    assert.ok(cleared);
    assert.equal(Object.hasOwn(cleared, "secretBindings"), false);
    assert.equal(
      await state.credentialSources.findBlockingReference(namespace.id, source.id),
      undefined,
    );
  });

  await assert.rejects(
    store.transact((state) =>
      state.secrets.createSecret({
        ...secret(namespace.id, storedSecret.name),
        backendRef: { ...storedSecret.backendRef, uid: randomUUID() },
      }),
    ),
    {
      name: "ResourceStateConflictError",
      message: SECRET_NAME_CONFLICT,
    },
  );

  await store.transact(async (state) => {
    await state.secrets.createSecret(replacement);
  });

  const foreign = resources();
  const foreignSecret = secret(foreign.namespace.id);
  const foreignSource = await gatewaySource(store, foreign.namespace.id, pool);
  await store.transact(async (state) => {
    await state.namespaces.createNamespace(foreign.namespace);
    await state.secrets.createSecret(foreignSecret);
    await state.credentialSources.createCredentialSource(foreignSource);
    assert.deepEqual(
      (await state.secrets.listSecrets(namespace.id))
        .map((item) => item.id)
        .includes(foreignSecret.id),
      false,
    );
  });
  // Secret IDs are unique, so lookups must still be scoped: a foreign ID is not found here.
  await store.transact(async (state) => {
    assert.equal(await state.secrets.findSecret(namespace.id, foreignSecret.id), undefined);
    assert.equal(await state.secrets.lockSecret(namespace.id, foreignSecret.id), undefined);
  });
  // Both the reference and the stored Source must belong to this Namespace.
  const foreignBindings = [
    gatewayBindingFor(foreignSource),
    gatewayBindingFor({ ...foreignSource, namespaceId: namespace.id }),
  ];
  for (const secretBindings of foreignBindings) {
    await assert.rejects(
      store.transact((state) =>
        state.configurations.createConfiguration({
          ...configuration,
          id: identifier("cfg"),
          secretBindings,
        }),
      ),
      { name: "ScopeViolationError" },
    );
  }

  return { namespace, agent, configuration };
}
test("in-memory state persists Secret metadata and binding references without values", async () => {
  const { InMemoryPlatformState } = await import("../../packages/occ/src/state/platform-state.ts");
  await exerciseRepository(new InMemoryPlatformState());
});

test(
  "PostgreSQL Source deletion waits for a published replacement to retire its predecessor",
  requiresPostgres,
  async (context) => {
    const [{ Pool }, { PostgresPlatformState }, { PostgresWorkQueue }] = await Promise.all([
      import("pg"),
      import("../../packages/occ/src/state/postgres-state.ts"),
      import("../../packages/occ/src/index.ts"),
    ]);
    const pool = new Pool({ connectionString: databaseUrl });
    context.after(() => pool.end());
    const store = new PostgresPlatformState(pool);
    await ensureInstallation(store);
    const { namespace, configuration, agent: draft } = resources();
    const gateway = await gatewaySource(store, namespace.id, pool);
    const modelSource = (name: string) => ({ ...gateway, id: identifier("cs"), name });
    const codex = modelSource("Dedicated model");
    const embedded = modelSource("Embedded model");
    const replacement = modelSource("Replacement model");
    const queue = new PostgresWorkQueue(pool);
    async function claimAndPublish(previous?: string) {
      const claim = await queue.claim();
      assert.ok(claim?.revisionId);
      const revisionId = claim.revisionId;
      assert.ok(
        await store.transact((state) =>
          state.agents.compareAndSetActiveRevision(namespace.id, draft.id, previous, revisionId),
        ),
      );
      return claim;
    }

    await store.transact(async (state) => {
      await state.namespaces.createNamespace(namespace);
      for (const source of [gateway, codex, embedded, replacement]) {
        await state.credentialSources.createCredentialSource(source);
      }
      const initial = await state.configurations.createConfiguration({
        ...configuration,
        secretBindings: gatewayBindingFor(gateway),
      });
      const agent = await state.agents.createAgent({
        ...draft,
        harnessAuth: { method: "credential_source", sourceId: codex.id },
        credentialSources: [{ sourceId: codex.id }],
      });
      await state.agents.transitionAgentDesiredRuntimeState(
        namespace.id,
        agent.id,
        "stopped",
        "running",
      );
      await queueRevision(state, agent, initial, codex, 1);
    });
    const first = await claimAndPublish();
    await queue.complete(first, { code: "REVISION_ACTIVATED" });

    async function replaceModel(
      state: PlatformUnitOfWork,
      model: StaticCredentialSource,
      number: number,
    ) {
      const current = await state.configurations.findConfiguration(namespace.id, configuration.id);
      assert.ok(current);
      const agent = await state.agents.updateConfiguration(
        namespace.id,
        draft.id,
        configuration.id,
        "embedded",
        { method: "credential_source", sourceId: model.id },
        undefined,
        undefined,
        undefined,
        undefined,
        [{ sourceId: model.id }],
      );
      assert.ok(agent);
      await queueRevision(state, agent, current, model, number);
    }

    // An Embedded successor can publish before Compute removes the Dedicated Harness.
    // Its draft references neither the old Harness model nor the separate Gateway binding.
    await store.transact(async (state) => {
      await state.configurations.advanceConfigurationGeneration(
        namespace.id,
        configuration.id,
        1,
        {},
      );
      await replaceModel(state, embedded, 2);
    });
    const second = await claimAndPublish(first.revisionId);
    await store.transact(async (state) => {
      for (const source of [gateway, codex]) {
        assert.equal(
          await state.credentialSources.findBlockingReference(namespace.id, source.id),
          "reference",
          source.name,
        );
      }
      await replaceModel(state, replacement, 3);
    });

    // Each claim owns the Agent exclusively. Both revisions can publish while
    // retirement is pending, but the second becomes superseded only after the third publishes.
    await queue.defer(second, { code: "REVISION_INCOMPLETE" }, { delayMs: 60_000 });
    const third = await claimAndPublish(second.revisionId);
    await queue.defer(third, { code: "REVISION_INCOMPLETE" }, { delayMs: 60_000 });

    async function resume(key: string) {
      await makeWorkDue(pool, key);
      const claim = await queue.claim();
      assert.ok(claim && claim.idempotencyKey === key);
      return claim;
    }

    // Supersession alone does not confirm that Compute removed the copies.
    await queue.complete(await resume(second.idempotencyKey), { code: "REVISION_SUPERSEDED" });
    const retired = [gateway, codex, embedded];
    await store.transact(async (state) => {
      for (const source of retired) {
        await assert.rejects(
          state.credentialSources.deleteCredentialSource(namespace.id, source.id),
          { name: "ScopeViolationError" },
          source.name,
        );
      }
    });

    // State releases the references on activation. The Worker records it after Compute cleanup.
    await queue.complete(await resume(third.idempotencyKey), { code: "REVISION_ALREADY_ACTIVE" });
    await store.transact(async (state) => {
      for (const source of retired) {
        assert.equal(
          await state.credentialSources.deleteCredentialSource(namespace.id, source.id),
          true,
        );
      }
    });
  },
);

test(
  "PostgreSQL provisioning plans retain their Gateway Source until cancellation",
  requiresPostgres,
  async (context) => {
    const [{ Pool }, { PostgresPlatformState }, { parseProvisioningPlan }, { PostgresWorkQueue }] =
      await Promise.all([
        import("pg"),
        import("../../packages/occ/src/state/postgres-state.ts"),
        import("../../packages/occ/src/agent-provisioning.ts"),
        import("../../packages/occ/src/index.ts"),
      ]);
    const pool = new Pool({ connectionString: databaseUrl });
    context.after(() => pool.end());
    const store = new PostgresPlatformState(pool);
    await ensureInstallation(store);
    const { namespace } = resources();
    const source = await gatewaySource(store, namespace.id, pool);
    const workId = `agent-provisioning:${randomUUID().replaceAll("-", "")}`;
    const record = await store.transact(async (state) => {
      await state.namespaces.createNamespace(namespace);
      await state.credentialSources.createCredentialSource(source);
      assert.equal(
        await state.credentialSources.findBlockingReference(namespace.id, source.id),
        undefined,
      );
      // Only the Gateway binding in the queued plan references this Source.
      const created = await state.provisioning.create({
        workId,
        namespaceId: namespace.id,
        actorId: "principal-source-state",
        requestId: `req_${randomUUID()}`,
        requestFingerprint: "0".repeat(64),
        plan: {
          name: `Provisioned Gateway ${randomUUID()}`,
          executionMode: "dedicated",
          configuration: {
            kind: "agent",
            values: createHarnessConfiguration("codex", "gpt-4.1"),
            secretBindings: gatewayBindingFor(source),
          },
          harnessAuth: { method: "runtime" },
          drivers: {
            compute: "compute-test",
            configuration: "configuration-test",
            iam: "native-iam",
          },
        },
      });
      return created.record;
    });
    parseProvisioningPlan(record);
    assert.equal(record.status, "queued");
    await assert.rejects(
      store.transact((state) =>
        state.credentialSources.deleteCredentialSource(namespace.id, source.id),
      ),
      { name: "ScopeViolationError" },
    );
    const claim = await new PostgresWorkQueue(pool).claim();
    assert.ok(claim);
    assert.equal(claim.idempotencyKey, workId);
    await store.transact(async (state) => {
      const running = await state.provisioning.checkpoint(claim, {
        completedPhase: "admitted",
        status: "running",
      });
      assert.equal(running.status, "running");
      assert.equal(
        await state.credentialSources.findBlockingReference(namespace.id, source.id),
        "reference",
      );
      const cancelled = await state.provisioning.cancel(claim, {
        code: "PROVISIONING_CANCELLED",
        message: "Provisioning was cancelled before creating an Agent.",
      });
      assert.equal(cancelled.status, "cancelled");
      assert.equal(
        await state.credentialSources.findBlockingReference(namespace.id, source.id),
        undefined,
      );
      assert.equal(
        await state.credentialSources.deleteCredentialSource(namespace.id, source.id),
        true,
      );
    });
  },
);

test(
  "PostgreSQL state persists Secret metadata and enforces binding dependencies",
  requiresPostgres,
  async (context) => {
    const [{ Pool }, { PostgresPlatformState }] = await Promise.all([
      import("pg"),
      import("../../packages/occ/src/state/postgres-state.ts"),
    ]);
    const pool = new Pool({ connectionString: databaseUrl });
    context.after(() => pool.end());
    const store = new PostgresPlatformState(pool);

    const { namespace, agent, configuration } = await exerciseRepository(store, pool);
    const sqlSecret = secret(namespace.id, `sql-key-${randomUUID()}`);

    await store.transact((state) => state.secrets.createSecret(sqlSecret));
    const sqlSource = await gatewaySource(store, namespace.id, pool);
    await store.transact((state) => state.credentialSources.createCredentialSource(sqlSource));
    for (const bindings of rejectedDestinationBindings(sqlSource)) {
      await assert.rejects(insertSqlConfiguration(pool, namespace.id, bindings), { code: "23514" });
    }

    await insertSqlConfiguration(pool, namespace.id, acceptedBindings(sqlSource));

    await assert.rejects(
      insertSqlConfiguration(pool, namespace.id, {
        INVALID: {
          source: { kind: "credential_source", namespaceId: namespace.id, id: sqlSource.id },
          unexpected: true,
        },
      }),
      { code: "23514" },
    );

    await assert.rejects(
      pool.query(
        `INSERT INTO occ.secrets
       (id, namespace_id, name, driver_id, backend_namespace_name, backend_name,
        backend_key, backend_uid, created_at)
       VALUES ($1, $2, $3, 'kubernetes-secret', 'valid-ns', 'valid.secret',
        'value', $4, now())`,
        [identifier("sec"), identifier("ns"), `bad-namespace-${randomUUID()}`, randomUUID()],
      ),
      { code: "23503" },
    );

    const principalId = `principal-${randomUUID()}`;
    const roleId = `role-${randomUUID()}`;
    await pool.query(
      `INSERT INTO occ.iam_identities (id, namespace_id, agent_id, kind, issuer, subject)
     VALUES ($1, NULL, NULL, 'principal', 'postgres-secret-test', $2)`,
      [principalId, `subject-${randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO occ.iam_roles (id, namespace_id, name, permissions)
     VALUES ($1, $2, $3, $4::jsonb)`,
      [
        roleId,
        namespace.id,
        `Secret operator ${randomUUID()}`,
        JSON.stringify([{ action: "operate", resourceKind: "secret" }]),
      ],
    );
    await pool.query(
      `INSERT INTO occ.iam_access_bindings
       (id, namespace_id, identity_subject_id, group_subject_id, role_id, resource_kind, resource_id)
     VALUES ($1, $2, $3, NULL, $4, 'secret', $5)`,
      [`binding-${randomUUID()}`, namespace.id, principalId, roleId, sqlSecret.id],
    );

    const other = resources();
    await store.transact(async (state) => {
      await state.namespaces.createNamespace(other.namespace);
      await state.configurations.createConfiguration(other.configuration);
      await state.agents.createAgent(other.agent);
    });
    await assert.rejects(
      pool.query(
        `INSERT INTO occ.iam_restrictions
         (id, namespace_id, action, resource_kind, resource_id, effect)
       VALUES ($1, $2, 'operate', 'secret', $3, 'deny')`,
        [`restriction-${randomUUID()}`, other.namespace.id, sqlSecret.id],
      ),
      { code: "23514" },
    );

    await assert.rejects(
      pool.query(
        `INSERT INTO occ.agent_revisions
         (id, namespace_id, agent_id, revision_number, admitted_spec, admitted_at)
       VALUES ($1, $2, $3, 99, $4::jsonb, now())`,
        [
          identifier("rev"),
          namespace.id,
          agent.id,
          JSON.stringify({
            configuration_id: configuration.id,
            configuration_kind: "agent",
            configuration_generation: 1,
            draft_spec: {},
            harness: {
              id: "openclaw",
              version: "1.0.0",
              mode: "embedded",
              overrides: {},
              configuration: {},
            },
            compute: { id: "compute-test", implementation: "deterministic-test" },
            harness_auth: { method: "runtime" },
            execution_admission: { version: 2, mode: "unprotected" },
            unexpected: true,
          }),
        ],
      ),
      { code: "23514", constraint: "agent_revisions_admitted_snapshot" },
    );
    const columns = await pool.query<Record<string, unknown>>(
      `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'occ' AND table_name = 'secrets'
     ORDER BY column_name`,
    );
    assert.ok(columns.rows.length > 0, "the Secret column inventory must exist");
    for (const { column_name: columnName } of columns.rows) {
      assert.ok(typeof columnName === "string", "the Secret column name must be a string");
      assert.notEqual(columnName, "agent_id");
      assert.doesNotMatch(columnName, /value|bytes|material/i);
    }
  },
);
