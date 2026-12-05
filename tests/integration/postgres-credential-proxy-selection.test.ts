import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";

import { KubernetesObjectApi } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { ResourceStateConflictError } from "../../packages/occ/src/index.ts";
import { createDedicatedDeployKubernetesFixture } from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { composeProduction } from "../helpers/password-hasher.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";

const authSecret = "credential-proxy-restart-fixture-session-secret";
const originalProxy = "openshell-original-delivery";
const renamedProxy = "openshell-renamed-delivery";
const restoreOwner = /Restore the recorded Credential Proxy selection/;

test(
  "production startup preserves the Proxy selected by outstanding staged Agent work",
  requiresPostgres,
  async (t) => {
    const connectionString = databaseUrl;
    assert.ok(connectionString);
    const fixture = await createPostgresAgentApp(t, {
      label: "credential-proxy-restart",
      authSecret,
    });
    const { controller, inject, pool, principal, state } = fixture;
    const { core, driver: secretDriver } = useInstallationSecretDriver(controller);
    const configurationDriver = controller.selectedDriver("configuration");
    const computeId = controller.selectedDriver("compute").id;
    const grant = {
      id: "openai-model",
      binary: "/usr/local/bin/node",
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
    };
    const namespaceResponse = await inject("POST", "/namespaces", {
      name: "Credential Proxy restart",
    });
    assert.equal(namespaceResponse.statusCode, 201, namespaceResponse.body);
    const namespaceId = namespaceResponse.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const namespace = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(namespace);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });

    const gatewayClient = completeOpenShellGatewayClient({
      async getWorkspace() {
        return {
          id: "credential-proxy-restart-workspace",
          name: namespace,
          labels: {
            "app.kubernetes.io/managed-by": "openclaw-enterprise",
            "openclaw.dev/namespace-id": namespaceId,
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
    const startWorker = async (drivers: Drivers, run: () => Promise<void> = async () => {}) => {
      const worker = createControllerWorker({
        pool: new pg.Pool({ connectionString }),
        mode: "production",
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

    // Keep a separately started API on the omitted selection.
    // It must recheck outstanding work before replacing a Source.
    const staleApi = await startApi(await loadDrivers(null));
    t.after(() => staleApi.close());
    await startWorker(await loadDrivers(null));
    const cleanRenamed = await loadDrivers(renamedProxy);
    await (await startApi(cleanRenamed)).close();
    await startWorker(cleanRenamed);
    const original = await loadDrivers(originalProxy);
    const api = await startApi(original);
    t.after(() => api.close());
    const request = async (
      method: string,
      path: string,
      status: number,
      body?: object,
      selectedApp = api,
    ) => {
      const response = await inject(method, `/namespaces/${namespaceId}${path}`, body, selectedApp);
      assert.equal(response.statusCode, status, response.body);
      return response.json().data;
    };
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
      name: "Queued staged Agent",
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: source.id },
      credentialSources: [{ sourceId: source.id }],
    });
    const agentPath = `/agents/${agent.id}`;
    const policyPath = `${agentPath}/sandbox-policy/networking`;
    await request("PATCH", `${policyPath}/editing`, 200, { enabled: true });
    await request("PUT", policyPath, 200, { expectedVersion: 1, additions: [grant] });
    const deployment = await request("POST", `${agentPath}/deploy`, 202, {});
    const revision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, agent.id, deployment.id),
    );
    assert.equal(revision?.credentialDeployment?.proxyDriverId, originalProxy);
    const reconcileKey = `agent_revision:${deployment.id}:reconcile`;
    assert.equal(
      (await state.read((view) => view.operations.findWork(reconcileKey)))?.state,
      "queued",
    );

    for (const selector of [null, renamedProxy]) {
      const reject = { name: ResourceStateConflictError.name, message: restoreOwner };
      await assert.rejects(
        async () => (await startApi(await loadDrivers(selector))).close(),
        reject,
      );
      await assert.rejects(async () => startWorker(await loadDrivers(selector)), reject);
    }
    const drifted = await loadDrivers(originalProxy, "changed-baseline.example.test");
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

    const restored = await loadDrivers(originalProxy);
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
  },
);
