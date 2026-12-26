import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

import { KubernetesObjectApi } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { installationSettingFailureCode } from "../../apps/controller/src/startup-failure.ts";
import { ResourceStateConflictError } from "../../packages/occ/src/index.ts";
import { createDedicatedDeployKubernetesFixture } from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { composePostgresDevelopment, composeProduction } from "../helpers/password-hasher.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";

const authSecret = "credential-proxy-restart-fixture-session-secret";
const originalProxy = "openshell-original-delivery";
const renamedProxy = "openshell-renamed-delivery";
const restoreOwner = /Restore the recorded Credential Proxy selection/;

test(
  "PostgreSQL pins the Credential Proxy while staged revisions remain",
  requiresPostgres,
  async (t) => {
    const connectionString = databaseUrl;
    assert.ok(connectionString);
    const fixture = await createPostgresAgentApp(t, {
      label: "credential-proxy-restart",
      authSecret,
    });
    const { adminAccount, controller, inject, pool, principal, state } = fixture;
    const { core, driver: secretDriver } = useInstallationSecretDriver(controller);
    const configurationDriver = controller.selectedDriver("configuration");
    const computeId = controller.selectedDriver("compute").id;
    const grant = {
      id: "openai-model",
      binary: "/usr/local/bin/node",
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
    };
    // Startup seeds cannot replace the fixture's saved ceiling. Delegate explicitly
    // before the competing API replicas admit their Proxy-backed revisions.
    const ceiling = await controller.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await controller.updateInstallationSandboxNetworkPolicyCeiling(principal.id, ceiling.version, [
      grant,
    ]);
    const namespaceIds = new Map<string, string>();
    const createNamespace = async (name: string) => {
      const response = await inject("POST", "/namespaces", { name });
      assert.equal(response.statusCode, 201, response.body);
      const id: string = response.json().data.id;
      await controller.handleNamespaceLifecycle(principal.id, id, "ready");
      const namespace = core.addNamespace(id);
      const object = core.namespaces.get(namespace);
      assert.ok(object);
      Object.assign(object, { apiVersion: "v1", kind: "Namespace" });
      namespaceIds.set(namespace, id);
      return { id, namespace, object };
    };
    const firstNamespace = await createNamespace("Original Proxy Agent");
    const secondNamespace = await createNamespace("Competing Proxy Agent");

    const gatewayClient = completeOpenShellGatewayClient({
      async getWorkspace(name) {
        const id = namespaceIds.get(name);
        return id === undefined
          ? undefined
          : {
              id: "credential-proxy-restart-workspace",
              name,
              // Stop can confirm an absent Sandbox only in an active, owned Workspace.
              phase: "WORKSPACE_PHASE_ACTIVE",
              labels: {
                "app.kubernetes.io/managed-by": "openclaw-enterprise",
                "openclaw.dev/namespace-id": id,
              },
            };
      },
      async getSandbox() {
        return undefined;
      },
      async getProvider() {
        return undefined;
      },
    });
    const loadDrivers = async (proxyId: string | null, baselineHost = "baseline.example.test") => {
      const installation = {
        ...buildSandboxInstallation(),
        sandboxNetworkPolicyCeiling: [grant],
        runtime: { nativeWorkerSupport: "custom-image" },
      };
      installation.drivers.sandbox.configuration.policy.networkPolicies[0]!.name = "baseline";
      installation.drivers.sandbox.configuration.policy.networkPolicies[0]!.endpoints[0]!.host =
        baselineHost;
      const loaded = await loadSelectedOpenShellAgentInstallation(t, {
        installation,
        computeId,
        tokenServiceId: "occ",
        proxyId,
        core,
        gatewayClient,
      });
      assert.ok(loaded.installation.drivers.secret);
      return {
        ...loaded,
        configurationDriver,
        secretDriver,
        installation: {
          ...loaded.installation,
          drivers: {
            ...loaded.installation.drivers,
            configuration: {
              ...loaded.installation.drivers.configuration,
              id: configurationDriver.id,
            },
            secret: { ...loaded.installation.drivers.secret, id: secretDriver.id },
          },
        },
      };
    };
    type Drivers = Awaited<ReturnType<typeof loadDrivers>>;
    const startApi = (drivers: Drivers) =>
      composeProduction({
        mode: "production",
        host: "127.0.0.1",
        databaseUrl: connectionString,
        authSecret,
        authBaseURL: "https://console.oce.localhost",
        nativeAdmin: { enabled: false, domain: "agents.oce.localhost" },
        drivers,
      });
    const startDevelopmentApi = (drivers: Drivers) =>
      composePostgresDevelopment(
        {
          mode: "development",
          host: "127.0.0.1",
          databaseUrl: connectionString,
          authSecret,
          authBaseURL: "https://console.oce.localhost",
          nativeAdmin: { enabled: false, domain: "agents.oce.localhost" },
          controlPlaneAuditEnabled: false,
        },
        drivers,
      );
    const startWorker = async (
      drivers: Drivers,
      run: () => Promise<void> = async () => {},
      mode: "production" | "development" = "production",
    ) => {
      const worker = createControllerWorker({
        pool: new pg.Pool({ connectionString }),
        mode,
        drivers,
        pollIntervalMs: 15,
        maxAttempts: 1,
        emit: () => {},
      });
      try {
        await worker.start();
        await run();
      } finally {
        await worker.stop();
      }
    };

    // Both APIs start before the Installation has saved a Proxy-backed revision.
    const staleApi = await startApi(await loadDrivers(null));
    t.after(() => staleApi.close());
    await startWorker(await loadDrivers(null));
    await startWorker(await loadDrivers(renamedProxy));
    const originalApi = await startApi(await loadDrivers(originalProxy));
    t.after(() => originalApi.close());
    const renamedApi = await startDevelopmentApi(await loadDrivers(renamedProxy));
    t.after(() => renamedApi.close());

    type TestApi = Awaited<ReturnType<typeof startApi>>;
    type Session = Awaited<ReturnType<typeof signInToControllerApp>>;
    const [originalSession, renamedSession] = await Promise.all([
      signInToControllerApp(originalApi, adminAccount),
      signInToControllerApp(renamedApi, adminAccount),
    ]);
    const requestHeaders = (session: Session) => ({
      host: new URL(session.origin).host,
      ...authenticatedHeaders(session),
    });
    function requestFor(id: string, api: TestApi, session: Session) {
      return async (
        method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
        path: string,
        status: number,
        body?: object,
        selectedApp = api,
      ) => {
        const response = await selectedApp.inject({
          method,
          url: `/namespaces/${id}${path}`,
          headers: requestHeaders(session),
          remoteAddress: "127.0.0.1",
          ...(body === undefined ? {} : { payload: body }),
        });
        assert.equal(response.statusCode, status, response.body);
        return response.json().data;
      };
    }
    const draftAgent = async (
      placed: Awaited<ReturnType<typeof createNamespace>>,
      proxyId: string,
      api: TestApi,
      session: Session,
    ) => {
      const request = requestFor(placed.id, api, session);
      const configuration = await request("POST", "/configurations", 201, {
        kind: "agent",
        values: createHarnessConfiguration("openclaw", "gpt-4.1"),
      });
      const source = await request("POST", "/credential-sources", 201, {
        name: "OpenAI model",
        type: "static",
        config: { provider_preset: "openai" },
        secret: randomUUID(),
      });
      const agent = await request("POST", "/agents", 201, {
        name: "Staged Agent",
        configurationId: configuration.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: source.id },
        credentialSources: [{ sourceId: source.id }],
      });
      const path = `/agents/${agent.id}`;
      const policyPath = `${path}/sandbox-policy/networking`;
      await request("PATCH", `${policyPath}/editing`, 200, { enabled: true });
      await request("PUT", policyPath, 200, { expectedVersion: 1, additions: [grant] });
      return { placed, proxyId, api, request, agent, path, source, session };
    };
    const candidates = [
      await draftAgent(firstNamespace, originalProxy, originalApi, originalSession),
      await draftAgent(secondNamespace, renamedProxy, renamedApi, renamedSession),
    ];
    // Each request needs its own session so it reaches the staged admission lock
    // without first blocking on the other request's authentication session.
    const barrier = await pool.connect();
    const submitted = [];
    try {
      await barrier.query("BEGIN");
      await barrier.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `occ:credential-proxy-admission:${controller.installation.id}`,
      ]);
      // Let both requests reach the commit boundary while each owns a different Namespace.
      for (const { placed, path, api, session } of candidates) {
        submitted.push(
          api.inject({
            method: "POST",
            url: `/namespaces/${placed.id}${path}/deploy`,
            headers: requestHeaders(session),
            remoteAddress: "127.0.0.1",
            payload: {},
          }),
        );
      }
      await waitUntil("both staged admissions to wait for the same Installation lock", async () => {
        const { rows } = await barrier.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting
           FROM pg_locks AS waiter
           JOIN pg_locks AS held USING (locktype, database, classid, objid, objsubid)
           WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory'
             AND held.granted AND NOT waiter.granted`,
        );
        return rows[0]?.waiting === 2;
      });
    } finally {
      await barrier.query("ROLLBACK");
      barrier.release();
    }
    const responses = await Promise.all(submitted);
    assert.deepEqual(responses.map(({ statusCode }) => statusCode).sort(), [202, 409]);
    const winningIndex = responses.findIndex(({ statusCode }) => statusCode === 202);
    const winning = candidates[winningIndex]!;
    const losing = candidates[1 - winningIndex]!;
    const rejected = responses[1 - winningIndex]!.json();
    assert.match(rejected.error.message, restoreOwner);
    assert.deepEqual(
      await state.read((view) => view.revisions.listRevisions(losing.placed.id, losing.agent.id)),
      [],
    );
    const { request, agent, path: agentPath, source, proxyId: recordedProxy } = winning;
    const { id: namespaceId, namespace, object: namespaceObject } = winning.placed;
    const deployment = responses[winningIndex]!.json().data;
    const revision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, agent.id, deployment.id),
    );
    assert.equal(revision?.credentialDeployment?.proxyDriverId, recordedProxy);
    const reconcileKey = `agent_revision:${deployment.id}:reconcile`;
    assert.equal(
      (await state.read((view) => view.operations.findWork(reconcileKey)))?.state,
      "queued",
    );

    const refuseOtherSelectors = async () => {
      for (const selector of [null, losing.proxyId]) {
        // The API and Worker start-up logs name this refusal by its code.
        const reject = (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.name, ResourceStateConflictError.name);
          assert.match(error.message, restoreOwner);
          assert.equal(
            installationSettingFailureCode(error.message),
            "CREDENTIAL_PROXY_SELECTION_CONFLICT",
          );
          return true;
        };
        await assert.rejects(
          async () => (await startApi(await loadDrivers(selector))).close(),
          reject,
        );
        await assert.rejects(async () => startWorker(await loadDrivers(selector)), reject);
        await assert.rejects(
          async () => (await startDevelopmentApi(await loadDrivers(selector))).close(),
          reject,
        );
        await assert.rejects(
          async () => startWorker(await loadDrivers(selector), undefined, "development"),
          reject,
        );
      }
    };
    await refuseOtherSelectors();
    const drifted = await loadDrivers(recordedProxy, "changed-baseline.example.test");
    assert.notEqual(
      drifted.credentialDeliveryRegistration?.ref.configurationId,
      revision?.credentialDeployment?.driver.configurationId,
    );
    const sameOwnerApi = await startApi(drifted);
    await sameOwnerApi.close();
    const beforePatch = [...core.secrets];
    const patch = await inject(
      "PATCH",
      `/namespaces/${namespaceId}/credential-sources/${source.id}`,
      { secret: randomUUID() },
      staleApi,
    );
    assert.equal(patch.statusCode, 409, patch.body);
    assert.equal(patch.json().error.code, "RESOURCE_CONFLICT");
    assert.match(patch.json().error.message, restoreOwner);
    assert.deepEqual(
      [...core.secrets],
      beforePatch,
      "an overlapping API must preserve OCC custody",
    );
    const unbound = await request("POST", "/credential-sources", 201, {
      name: "Unbound static Source",
      type: "static",
      config: { provider_preset: "openai" },
      secret: randomUUID(),
    });
    await request(
      "PATCH",
      `/credential-sources/${unbound.id}`,
      200,
      { secret: randomUUID() },
      staleApi,
    );

    const restored = await loadDrivers(recordedProxy);
    const transport = createDedicatedDeployKubernetesFixture(
      {
        namespace,
        gatewayName: "unused-gateway",
        state: { gatewayAppliesBinding: false },
        revision: { id: deployment.id },
        sandboxDriver: restored.sandboxDriver,
        clock: undefined,
      },
      (save) => save({ ...namespaceObject, apiVersion: "v1", kind: "Namespace" }),
    );
    assert.ok(
      Reflect.set(
        restored.computeDriver,
        "apiClients",
        Promise.resolve({
          ...transport.clients,
          core: {
            ...transport.clients.core,
            listNamespace: core.listNamespace.bind(core),
            async listNamespacedPod() {
              return { items: [] };
            },
          },
          objects: Object.assign(
            Object.create(KubernetesObjectApi.prototype),
            transport.clients.objects,
            {
              async list() {
                return { items: [] };
              },
            },
          ),
          version: {
            async getCode() {
              return { gitVersion: "v1.35.0" };
            },
          },
        }),
      ),
    );
    // The revision is admitted but no Worker has staged it. The restored Worker
    // must process the normal Stop against the empty Gateway and Sandbox.
    await request("POST", `${agentPath}/stop`, 202);
    await startWorker(restored, async () => {
      await waitFor(
        "the restored Worker to settle the Agent Stop and admitted revision",
        async () => {
          const { rows } = await pool.query<{ state: string; reason_code: string | null }>(
            `SELECT state, reason_code FROM occ.controller_work
           WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped'`,
            [namespaceId, agent.id],
          );
          const work = rows[0];
          assert.notEqual(work?.state, "failed_permanent", work?.reason_code ?? "");
          const reconcile = await state.read((view) => view.operations.findWork(reconcileKey));
          return work?.state === "succeeded" && reconcile?.state === "succeeded" ? work : undefined;
        },
      );
    });
    const stopped = await request("GET", agentPath, 200);
    assert.equal(stopped.desiredRuntimeState, "stopped");
    assert.equal(stopped.activeRevisionId, undefined);
    assert.ok(
      await state.read((view) => view.revisions.findRevision(namespaceId, agent.id, deployment.id)),
    );
    await refuseOtherSelectors();

    await request("DELETE", agentPath, 202);
    await startWorker(restored, async () => {
      await waitUntil("the original Proxy Worker to finish Agent deletion", async () => {
        const { rows } = await pool.query<{ done: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM occ.audit_events
             WHERE resource_id = $1 AND namespace_id = $2 AND outcome = 'success'
               AND details->>'reasonCode' = 'AGENT_DELETED'
           ) AS done`,
          [agent.id, namespaceId],
        );
        return rows[0]?.done;
      });
    });
    await request("GET", agentPath, 404);
    assert.equal(
      await state.read((view) => view.revisions.findRevision(namespaceId, agent.id, deployment.id)),
      undefined,
    );

    // The replacement now starts and admits a staged revision on the same Installation.
    await (await startApi(await loadDrivers(null))).close();
    await (await startDevelopmentApi(await loadDrivers(null))).close();
    await startWorker(await loadDrivers(losing.proxyId));
    const replacementApi = await startApi(await loadDrivers(losing.proxyId));
    try {
      const replacement = await losing.request(
        "POST",
        `${losing.path}/deploy`,
        202,
        {},
        replacementApi,
      );
      const admitted = await state.read((view) =>
        view.revisions.findRevision(losing.placed.id, losing.agent.id, replacement.id),
      );
      assert.equal(admitted?.credentialDeployment?.proxyDriverId, losing.proxyId);
    } finally {
      await replacementApi.close();
    }
  },
);
