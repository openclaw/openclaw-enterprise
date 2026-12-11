import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  gatewayStartupSourceDelivery,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import { refreshCodexOAuthGrant } from "../../apps/controller/src/drivers/token-service/codex-device-authorization.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import type {
  Agent,
  AgentRevision,
  CredentialSource,
  CredentialSourceReference,
} from "../../packages/contracts/src/index.ts";
import {
  DependencyUnavailableError,
  OpenClawController,
  PostgresWorkQueue,
  type ClaimedWork,
} from "../../packages/occ/src/index.ts";
import { selection as boxSelection } from "../fixtures/strands-box.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import {
  stagedCredentialRequests,
  stagedCredentialWork,
} from "./staged-credential-binding-fixture.ts";

interface WorkerAuthorizationInternals {
  authorizeRevision(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    operation: "reconcile" | "withdraw",
  ): Promise<{ readonly outcome: string; readonly code: string } | undefined>;
  authorizeDeliverySource(
    claim: ClaimedWork,
    agent: Readonly<Agent>,
    revision: Readonly<AgentRevision>,
    source: CredentialSourceReference,
  ): Promise<{ readonly outcome: string; readonly code: string } | undefined>;
  authorizedCredentialDeployment(
    claim: ClaimedWork,
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
    verifyMembership?: boolean,
  ): Promise<{ readonly sources: ReadonlyMap<string, Readonly<CredentialSource>> }>;
}

test(
  "worker revision authorization and staged credential deployment share one IAM read snapshot",
  { ...requiresPostgres, timeout: 60_000 },
  async (t) => {
    const { controller, createApp, inject, pool, principal, state } = await createPostgresAgentApp(
      t,
      {
        label: "worker-iam-read-snapshot",
        authSecret: "synthetic-worker-iam-read-snapshot-auth-secret",
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
          recordOperations: true,
        },
      },
    );
    await controller.applyIAMConfiguration();
    const { core, driver } = useInstallationSecretDriver(controller);
    const storeIdentity = randomUUID();
    const tokenServiceId = "selected-owner";
    const instanceId = await controller.activateTokenServiceInstance(tokenServiceId, storeIdentity);
    const owner = new OCCTokenServiceDriver(
      tokenServiceId,
      controller.installation.id,
      driver,
      instanceId,
      state,
      undefined,
      new OAuthAccountTokens(
        state,
        driver,
        controller.resolveConnectionClient.bind(controller),
        refreshCodexOAuthGrant,
      ),
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);
    await driver.create(
      {
        installationId: controller.installation.id,
        id: `token-service-store-identity:${driver.id}`,
      },
      storeIdentity,
    );

    const namespaceResponse = await inject("POST", "/namespaces", {
      name: "Worker IAM snapshot fixture",
    });
    assert.equal(namespaceResponse.statusCode, 201, namespaceResponse.body);
    const namespaceId: string = namespaceResponse.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const kubernetesNamespace = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(kubernetesNamespace);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });

    const baseline = buildSandboxInstallation();
    baseline.drivers.compute.id = controller.selectedDriver("compute").id;
    Reflect.deleteProperty(baseline.drivers.compute.configuration.network, "gatewayClients");
    Object.assign(baseline.drivers.compute.configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const box = boxSelection(kubernetesNamespace, "amd64");
    const installation = {
      ...baseline,
      backend: [],
      runtime: { nativeWorkerSupport: "custom-image" },
      sandboxNetworkPolicyCeiling: [],
      drivers: {
        ...baseline.drivers,
        token_service: { id: "occ", configuration: {} },
        credential_proxy: { id: "strands-box-sandbox", implementation: "strands-box" },
        sandbox: {
          id: "strands-box-sandbox",
          configuration: {
            ...box,
            kubernetes: {
              ...box.kubernetes,
              stockLauncher: { namespace: kubernetesNamespace },
            },
            policy: {
              network: {
                endpoints: [
                  { host: "api.openai.com", ports: [443] },
                  { host: "api.stripe.example", ports: [443] },
                  { host: "api.linear.example", ports: [443] },
                ],
              },
            },
          },
        },
      },
    };
    const drivers = await loadInstallationFile(t, installation);
    assert.ok(drivers?.sandboxDriver);
    const admissionClients = Promise.resolve({
      core,
      apps: {
        async listNamespacedDeployment() {
          return { items: [] };
        },
      },
      version: {
        async getCode() {
          return { gitVersion: "v1.35.0" };
        },
      },
    });
    assert.ok(Reflect.set(drivers.computeDriver, "apiClients", admissionClients));
    const { withCustody } = stagedCredentialWork({
      namespaceId,
      pool,
      state,
      secretDriver: driver,
      tokenServiceId: owner.id,
    });
    const boxController = new OpenClawController(controller.installation, {
      state,
      ...installationControllerOptions(drivers),
      credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
      gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(withCustody(drivers)),
      namespaceLifecycleBindings: drivers.namespaceLifecycleBindings,
      backends: drivers.installation.backend,
      recordOperations: true,
    });
    for (const capability of ["iam", "configuration", "secret"] as const) {
      const selected = controller.selectedDriver(capability);
      boxController.registerDriver(selected);
      boxController.selectDriver(capability, selected.id);
    }
    boxController.registerDriver(drivers.computeDriver);
    boxController.selectDriver("compute", drivers.computeDriver.id);
    installSelectedSandboxDrivers(boxController, drivers);
    const boxOwner = await installTokenServiceDriver(boxController, withCustody(drivers), state);
    assert.ok(boxOwner);
    const boxApp = createApp(boxController);

    const { request, createStaticSource } = stagedCredentialRequests({
      namespaceId,
      inject,
      app: boxApp,
      remember: (response) => response,
      material: [],
      defaults: () => ({ configurationId: codexConfiguration.id, sourceId: modelSource.id }),
    });
    const codexConfiguration = await request(
      "POST",
      `${base}/configurations`,
      { kind: "agent", values: createHarnessConfiguration("codex", "gpt-4.1") },
      201,
    );
    const modelSource = await createStaticSource("Snapshot model source", {
      config: { provider_preset: "openai" },
    });
    const stripeTemplate = await request(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Snapshot Stripe API",
        mode: "static",
        destinations: [{ host: "api.stripe.example", port: 443, path: "/v1/**", method: "GET" }],
      },
      201,
    );
    const linearTemplate = await request(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Snapshot Linear API",
        mode: "static",
        destinations: [{ host: "api.linear.example", port: 443, path: "/graphql", method: "POST" }],
      },
      201,
    );
    const stripeSource = await createStaticSource("Snapshot Stripe source", {
      connectionTemplateId: stripeTemplate.id,
    });
    const linearSource = await createStaticSource("Snapshot Linear source", {
      connectionTemplateId: linearTemplate.id,
    });

    const createdAgent = await request(
      "POST",
      `${base}/agents`,
      {
        name: `Snapshot Agent ${randomUUID()}`,
        configurationId: codexConfiguration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: modelSource.id },
        credentialSources: [
          { sourceId: modelSource.id },
          { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
          { sourceId: linearSource.id, environment: "LINEAR_TOKEN" },
        ],
      },
      201,
    );
    const deployed = await request("POST", `${base}/agents/${createdAgent.id}/deploy`, {}, 202);
    const revisionId: string = deployed.id;
    const { agent, revision } = await state.read(async (view) => ({
      agent: await view.agents.findAgent(namespaceId, createdAgent.id),
      revision: await view.revisions.findRevision(namespaceId, createdAgent.id, revisionId),
    }));
    assert.ok(agent);
    assert.ok(revision);
    assert.equal(revision.credentialDeployment?.bindings.length, 3);

    // Claim the reconcile work item before starting the worker so the worker's own poll loop
    // goes idle while we exercise its authorization methods on a max=1 pool.
    const queue = new PostgresWorkQueue(pool, { leaseDurationMs: 60_000 });
    let claim: ClaimedWork | undefined;
    for (let next = await queue.claim(); next !== undefined; next = await queue.claim()) {
      if (next.revisionId === revision.id) {
        claim = next;
        break;
      }
      await queue.complete(next);
    }
    assert.ok(claim);
    assert.equal(claim.revisionId, revision.id);

    // Single-connection pool proves none of the wrapped methods open a nested read transaction.
    // `worker.stop()` closes `workerPool`.
    const workerPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const recordedStatements: string[] = [];
    let recording = false;
    workerPool.on("connect", (client) => {
      const original = client.query.bind(client) as (...args: unknown[]) => unknown;
      client.query = ((...args: unknown[]) => {
        if (recording) {
          const [first] = args;
          const text =
            typeof first === "string"
              ? first
              : typeof first === "object" && first !== null && "text" in first
                ? String((first as { text?: unknown }).text)
                : "";
          recordedStatements.push(text);
        }
        return original(...args);
      }) as typeof client.query;
    });

    const ready = Promise.withResolvers<void>();
    const worker = createControllerWorker({
      pool: workerPool,
      drivers: withCustody(drivers),
      pollIntervalMs: 60_000,
      emit: (event) => {
        if (event.event === "worker.health") {
          ready.resolve();
        }
      },
    });
    t.after(async () => {
      await worker.stop();
    });
    await worker.start();
    await ready.promise;

    const internals = worker as unknown as WorkerAuthorizationInternals;
    const measure = async <T>(work: () => Promise<T>) => {
      recordedStatements.length = 0;
      recording = true;
      let hung: NodeJS.Timeout | undefined;
      try {
        const value = await Promise.race([
          work(),
          new Promise<never>((_, reject) => {
            hung = setTimeout(
              () =>
                reject(new Error("worker authorization deadlocked on a single-connection pool")),
              10_000,
            );
          }),
        ]);
        const iamLoads = recordedStatements.filter((sql) =>
          sql.includes("occ.iam_identities"),
        ).length;
        const readTransactions = recordedStatements.filter((sql) =>
          sql.includes("REPEATABLE READ READ ONLY"),
        ).length;
        return { value, iamLoads, readTransactions };
      } finally {
        clearTimeout(hung);
        recording = false;
      }
    };
    const measureRejection = async (work: () => Promise<unknown>) => {
      recordedStatements.length = 0;
      recording = true;
      let hung: NodeJS.Timeout | undefined;
      try {
        let caught: unknown;
        try {
          await Promise.race([
            work(),
            new Promise<never>((_, reject) => {
              hung = setTimeout(
                () =>
                  reject(new Error("worker authorization deadlocked on a single-connection pool")),
                10_000,
              );
            }),
          ]);
        } catch (error) {
          caught = error;
        }
        const iamLoads = recordedStatements.filter((sql) =>
          sql.includes("occ.iam_identities"),
        ).length;
        const readTransactions = recordedStatements.filter((sql) =>
          sql.includes("REPEATABLE READ READ ONLY"),
        ).length;
        return { error: caught, iamLoads, readTransactions };
      } finally {
        clearTimeout(hung);
        recording = false;
      }
    };

    // 1. authorizeRevision: 3 credential sources -> 9 IAM decisions + withdrawals in 1 snapshot.
    const revisionAuth = await measure(() =>
      internals.authorizeRevision(claim, agent, revision, "reconcile"),
    );
    assert.equal(revisionAuth.value, undefined);
    assert.equal(revisionAuth.iamLoads, 1);
    assert.equal(revisionAuth.readTransactions, 1);

    // 2. authorizeDeliverySource: actor + configuration + 2 source operate grants in 1 snapshot.
    const stripeRef: CredentialSourceReference = {
      kind: "credential_source",
      namespaceId,
      id: stripeSource.id,
    };
    const deliveryAuth = await measure(() =>
      internals.authorizeDeliverySource(claim, agent, revision, stripeRef),
    );
    assert.equal(deliveryAuth.value, undefined);
    assert.equal(deliveryAuth.iamLoads, 1);
    assert.equal(deliveryAuth.readTransactions, 1);

    // 3. authorizedCredentialDeployment: currency + authorizeRevision + 3 source resolutions in 1 snapshot.
    const stagedAuth = await measure(() =>
      internals.authorizedCredentialDeployment(claim, revision, AbortSignal.timeout(10_000)),
    );
    assert.deepEqual(
      [...stagedAuth.value.sources.keys()].sort(),
      [modelSource.id, stripeSource.id, linearSource.id].sort(),
    );
    assert.equal(stagedAuth.iamLoads, 1);
    assert.equal(stagedAuth.readTransactions, 1);

    // 4. Revoking the Agent principal's grant on one bound source still denies every path in 1 snapshot.
    const deletedGrant = await pool.query(
      `DELETE FROM occ.iam_access_bindings
       WHERE namespace_id = $1 AND identity_subject_id = $2
         AND resource_kind = 'credential_source' AND resource_id = $3`,
      [namespaceId, agent.servicePrincipalId, stripeSource.id],
    );
    assert.equal(deletedGrant.rowCount, 1);

    const deniedRevision = await measure(() =>
      internals.authorizeRevision(claim, agent, revision, "reconcile"),
    );
    assert.equal(deniedRevision.value?.outcome, "permanent");
    assert.equal(deniedRevision.value?.code, "AUTHORIZATION_DENIED");
    assert.equal(deniedRevision.iamLoads, 1);
    assert.equal(deniedRevision.readTransactions, 1);

    const deniedDelivery = await measure(() =>
      internals.authorizeDeliverySource(claim, agent, revision, stripeRef),
    );
    assert.equal(deniedDelivery.value?.outcome, "permanent");
    assert.equal(deniedDelivery.value?.code, "AUTHORIZATION_DENIED");
    assert.equal(deniedDelivery.iamLoads, 1);
    assert.equal(deniedDelivery.readTransactions, 1);

    const deniedStaged = await measureRejection(() =>
      internals.authorizedCredentialDeployment(claim, revision, AbortSignal.timeout(10_000)),
    );
    assert.ok(deniedStaged.error instanceof Error);
    assert.equal(
      (deniedStaged.error as { denial?: { code?: string } }).denial?.code,
      "AUTHORIZATION_DENIED",
    );
    assert.equal(deniedStaged.iamLoads, 1);
    assert.equal(deniedStaged.readTransactions, 1);

    // 5. A revoked withdrawal skips the detached source in authorizeRevision and authorizedCredentialDeployment.
    const now = new Date().toISOString();
    await state.transact((unit) =>
      unit.credentialSources.requestCredentialWithdrawal({
        namespaceId,
        agentId: agent.id,
        revisionId: revision.id,
        credentialSourceId: stripeSource.id,
        state: "revoked",
        requestedBy: principal.id,
        requestedAt: now,
        completedAt: now,
      }),
    );
    const afterRevokedWithdrawal = await measure(() =>
      internals.authorizeRevision(claim, agent, revision, "reconcile"),
    );
    assert.equal(afterRevokedWithdrawal.value, undefined);
    assert.equal(afterRevokedWithdrawal.iamLoads, 1);
    assert.equal(afterRevokedWithdrawal.readTransactions, 1);

    const stagedAfterRevoked = await measure(() =>
      internals.authorizedCredentialDeployment(claim, revision, AbortSignal.timeout(10_000)),
    );
    assert.deepEqual(
      [...stagedAfterRevoked.value.sources.keys()].sort(),
      [modelSource.id, linearSource.id].sort(),
    );
    assert.equal(stagedAfterRevoked.iamLoads, 1);
    assert.equal(stagedAfterRevoked.readTransactions, 1);

    // 6. A pending withdrawal on a ready source still fails staged deployment cleanly in 1 snapshot.
    await state.transact((unit) =>
      unit.credentialSources.requestCredentialWithdrawal({
        namespaceId,
        agentId: agent.id,
        revisionId: revision.id,
        credentialSourceId: linearSource.id,
        state: "pending",
        requestedBy: principal.id,
        requestedAt: now,
      }),
    );
    const pendingWithdrawal = await measureRejection(() =>
      internals.authorizedCredentialDeployment(claim, revision, AbortSignal.timeout(10_000)),
    );
    assert.ok(pendingWithdrawal.error instanceof DependencyUnavailableError);
    assert.match(pendingWithdrawal.error.message, /unavailable or withdrawn/);
    assert.equal(pendingWithdrawal.iamLoads, 1);
    assert.equal(pendingWithdrawal.readTransactions, 1);

    // 7. After revoking that withdrawal, marking the remaining model source deleting still fails in 1 snapshot.
    await state.transact((unit) =>
      unit.credentialSources.markCredentialWithdrawalRevoked(
        namespaceId,
        revision.id,
        linearSource.id,
        now,
      ),
    );
    const modelOnly = await measure(() =>
      internals.authorizedCredentialDeployment(claim, revision, AbortSignal.timeout(10_000)),
    );
    assert.deepEqual([...modelOnly.value.sources.keys()], [modelSource.id]);
    assert.equal(modelOnly.iamLoads, 1);
    assert.equal(modelOnly.readTransactions, 1);

    const markedDeleting = await pool.query(
      `UPDATE occ.credential_sources SET state = 'deleting' WHERE namespace_id = $1 AND id = $2`,
      [namespaceId, modelSource.id],
    );
    assert.equal(markedDeleting.rowCount, 1);

    const unavailableSource = await measureRejection(() =>
      internals.authorizedCredentialDeployment(claim, revision, AbortSignal.timeout(10_000)),
    );
    assert.ok(unavailableSource.error instanceof DependencyUnavailableError);
    assert.match(unavailableSource.error.message, /unavailable or withdrawn/);
    assert.equal(unavailableSource.iamLoads, 1);
    assert.equal(unavailableSource.readTransactions, 1);
  },
);
