import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import pg from "pg";

import {
  KubernetesObjectApi,
  type V1ConfigMap,
  type V1Deployment,
  type V1Secret,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";

import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { refreshCodexOAuthGrant } from "../../apps/controller/src/drivers/token-service/codex-device-authorization.ts";
import { createDedicatedDeployKubernetesFixture } from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
  type InstallationRuntimeDrivers,
} from "../../apps/controller/src/composition/installation-config.ts";
import {
  gatewayStartupSourceDelivery,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OwnershipFailure } from "../../apps/controller/src/drivers/compute/kubernetes/failures.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import {
  ConfigurationValidationError,
  type AgentRevision,
} from "../../packages/contracts/src/index.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import {
  ActivationPendingError,
  CredentialDeploymentFailedError,
  OpenClawController,
  PostgresWorkQueue,
  repositoryRetirementWorkKey,
} from "../../packages/occ/src/index.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { KubernetesConfigurationDriver } from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import { FakeConfigurationCoreV1Api } from "../helpers/kubernetes-configuration-core.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { composeProduction } from "../helpers/password-hasher.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { selection as boxSelection } from "../fixtures/strands-box.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { fixtureOAuthIssuer } from "../helpers/oauth-issuer.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { digest } from "../helpers/kubernetes-routed-scenarios.mjs";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { attachStagedBoxKubernetesHarness } from "./strands-box-staged-fixture.ts";

import {
  assertCredentialFailureRetirement,
  assertNoStagedCredentialMaterial,
  observeGateway,
  stagedCredentialRequests,
  stagedCredentialWork,
} from "./staged-credential-binding-fixture.ts";

test(
  "Strands Box admitted credentials preserve exact Agent and Source authority",
  {
    skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture.",
  },
  async (t) => {
    const logs: unknown[] = [];
    const configurations = new FakeConfigurationCoreV1Api();
    const configurationDriver = new KubernetesConfigurationDriver({
      authentication: { mode: "inCluster" },
    });
    Object.assign(configurationDriver, { client: Promise.resolve(configurations) });
    const authSecret = "staged-strands-agent-credential-binding-session-secret";
    const { adminAccount, controller, createApp, inject, pool, principal, state } =
      await createPostgresAgentApp(t, {
        label: "staged-strands-agent-credential-binding",
        authSecret,
        configurationDriver,
        requestAudit: true,
        appOptions: {
          logger: createOccLogger({
            component: "strands-source-binding-test",
            destination: jsonLineDestination(logs),
          }),
        },
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
          recordOperations: true,
        },
      });
    await controller.applyIAMConfiguration();
    const { core, driver } = useInstallationSecretDriver(controller);
    configurations.namespaces = core.namespaces;
    const storeIdentity = randomUUID();
    const tokenServiceId = "occ";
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
    const namespaceResponse = await inject("POST", "/namespaces", { name: "Strands fixture" });
    assert.equal(namespaceResponse.statusCode, 201, namespaceResponse.body);
    const namespaceId: string = namespaceResponse.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const kubernetesNamespace = core.addNamespace(namespaceId);
    const placedNamespace = {
      id: namespaceId,
      name: kubernetesNamespace,
      status: "ready" as const,
      createdAt: namespaceResponse.json().data.createdAt,
    };
    const namespaceObject = core.namespaces.get(kubernetesNamespace);
    assert.ok(namespaceObject);
    const tenantUid = randomUUID();
    // Simulate an already commissioned tenant under Restricted. Keep its identity
    // and all six pinned labels across the deployments, changing only enforcement.
    const psa = "pod-security.kubernetes.io";
    Object.assign(namespaceObject.metadata, {
      uid: tenantUid,
      labels: {
        ...namespaceObject.metadata.labels,
        "kubernetes.io/metadata.name": kubernetesNamespace,
        "openclaw-enterprise.io/gateway": sha256Hex("occ-system/gateways", 12),
        [`${psa}/enforce`]: "restricted",
        [`${psa}/audit`]: "restricted",
        [`${psa}/warn`]: "restricted",
        [`${psa}/enforce-version`]: "v1.36",
        [`${psa}/audit-version`]: "v1.36",
        [`${psa}/warn-version`]: "v1.36",
      },
    });
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });
    const version = { getCode: async () => ({ gitVersion: "v1.36.0" }) };
    const admissionClients = Promise.resolve({
      core,
      apps: {
        async listNamespacedDeployment() {
          return { items: [] };
        },
      },
      version,
    });
    const baseline = buildSandboxInstallation();
    baseline.drivers.secret.id = driver.id;
    baseline.drivers.compute.id = controller.selectedDriver("compute").id;
    baseline.drivers.configuration.id = controller.selectedDriver("configuration").id;
    Reflect.deleteProperty(baseline.drivers.compute.configuration.network, "gatewayClients");
    Object.assign(baseline.drivers.compute.configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const codexGrant = {
      id: "codex-model-egress",
      binary: OPEN_SHELL_CODEX_BINARIES[0],
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
    };
    const installation = {
      ...baseline,
      runtime: { nativeWorkerSupport: "custom-image" },
      sandboxNetworkPolicyCeiling: [codexGrant],
      drivers: { ...baseline.drivers, token_service: { id: "occ", configuration: {} } },
    };
    const nativeApp = createApp();
    const material: string[] = [];
    const publicResponses: string[] = [];
    const remember = <T extends { body: string }>(response: T): T => {
      publicResponses.push(response.body);
      return response;
    };
    function selectedController(
      drivers: InstallationRuntimeDrivers,
      oauthIssuer?: ReturnType<typeof fixtureOAuthIssuer>,
    ) {
      const selected = new OpenClawController(controller.installation, {
        state,
        ...installationControllerOptions(drivers),
        ...(oauthIssuer && { oauthIssuer }),
        credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
        gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(withCustody(drivers)),
        namespaceLifecycleBindings: drivers.namespaceLifecycleBindings,
        backends: drivers.installation.backend,
        recordOperations: true,
      });
      for (const capability of ["iam", "configuration", "secret"] as const) {
        const driver = controller.selectedDriver(capability);
        selected.registerDriver(driver);
        selected.selectDriver(capability, driver.id);
      }
      selected.registerDriver(drivers.computeDriver);
      selected.selectDriver("compute", drivers.computeDriver.id);
      installSelectedSandboxDrivers(selected, drivers);
      return selected;
    }
    const { request, expectChat, createStaticSource, createDedicatedAgent } =
      stagedCredentialRequests({
        namespaceId,
        inject,
        app: nativeApp,
        remember,
        material,
        defaults: () => ({ configurationId, sourceId: nativeSource.id }),
      });
    const deploymentEffects = async (
      selectedSourceId: string,
      selectedAgent: { id: string; servicePrincipalId: string },
      selectedNamespaceId = namespaceId,
    ) =>
      (
        await pool.query(
          `SELECT
          (SELECT count(*)::int FROM occ.iam_roles WHERE namespace_id=$1 AND id=$5) AS roles,
          (SELECT count(*)::int FROM occ.iam_access_bindings WHERE namespace_id=$1 AND identity_subject_id=$4 AND resource_kind='credential_source' AND resource_id=$3) AS bindings,
          (SELECT count(*)::int FROM occ.audit_events WHERE namespace_id=$1 AND resource_kind='credential_source' AND resource_id=$3 AND action='openclaw.iam.access_bindings.create' AND details->>'reason'='agent_deploy' AND details->>'agentId'=$2) AS grant_audits,
          (SELECT count(*)::int FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2) AS revisions,
          (SELECT count(*)::int FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND revision_id IS NOT NULL) AS work`,
          [
            selectedNamespaceId,
            selectedAgent.id,
            selectedSourceId,
            selectedAgent.servicePrincipalId,
            `role_${selectedNamespaceId}_agent_credential_source_operate`,
          ],
        )
      ).rows[0];
    const {
      deferReconcileWork,
      activateRevisionDirectly,
      withCustody,
      withWorker,
      withSelectedWorker,
      waitForStopWork,
      waitForReconcileWork,
    } = stagedCredentialWork({
      namespaceId,
      pool,
      state,
      secretDriver: driver,
      tokenServiceId: owner.id,
    });

    const configurationId = (
      await request(
        "POST",
        `${base}/configurations`,
        { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-4.1") },
        201,
      )
    ).id;
    const codexConfiguration = await request(
      "POST",
      `${base}/configurations`,
      { kind: "agent", values: createHarnessConfiguration("codex", "gpt-4.1") },
      201,
    );
    const nativeSource = await createStaticSource("Strands admission source", {
      config: { provider_preset: "openai" },
    });
    const withdrawalPath = (id: string, sourceId = nativeSource.id) =>
      `${base}/agents/${id}/credential-sources/${sourceId}`;
    const stockBoxInstallation = (
      options: {
        arch?: "arm64" | "amd64";
        namespace?: string;
        managed?: boolean;
        stockLauncher?: boolean;
        providerHarness?: "pod-spec" | "private-status";
        sandboxNetworkPolicyCeiling?: typeof installation.sandboxNetworkPolicyCeiling;
        endpoints?: readonly { readonly host: string; readonly ports: readonly number[] }[];
      } = {},
    ) => {
      const {
        arch = "arm64",
        namespace = kubernetesNamespace,
        managed,
        stockLauncher = true,
        providerHarness,
        sandboxNetworkPolicyCeiling = [],
        endpoints,
      } = options;
      const box = boxSelection(stockLauncher ? namespace : undefined, arch);
      return {
        ...installation,
        backend: [],
        sandboxNetworkPolicyCeiling,
        drivers: {
          ...installation.drivers,
          credential_proxy: managed
            ? { id: "strands-box-sandbox", implementation: "strands-box" }
            : undefined,
          ...(providerHarness && {
            compute: {
              ...installation.drivers.compute,
              configuration: {
                ...installation.drivers.compute.configuration,
                network: {
                  ...installation.drivers.compute.configuration.network,
                  providerHarness: { mode: "namespace" as const, port: 18790 },
                  ...(providerHarness === "private-status" && {
                    pluginStatusProxySourceCidrs: ["10.42.0.1/32"],
                  }),
                },
              },
            },
          }),
          sandbox: {
            id: "strands-box-sandbox",
            configuration: stockLauncher
              ? {
                  ...box,
                  kubernetes: {
                    ...box.kubernetes,
                    stockLauncher: { namespace },
                  },
                  ...(endpoints ? { policy: { network: { endpoints } } } : {}),
                }
              : box,
          },
        },
      };
    };
    const loadStockBox = async (
      context: TestContext,
      config: ReturnType<typeof stockBoxInstallation>,
      environment: NodeJS.ProcessEnv = {},
      clients: unknown = admissionClients,
    ) => {
      const drivers = await loadInstallationFile(context, config, { environment });
      assert.ok(drivers?.sandboxDriver);
      assert.ok(drivers.secretDriver);
      assert.ok(Reflect.set(drivers.computeDriver, "apiClients", clients));
      assert.ok(
        Reflect.set(drivers.configurationDriver, "client", Promise.resolve(configurations)),
      );
      assert.ok(Reflect.set(drivers.secretDriver, "client", Promise.resolve(core)));
      return drivers;
    };
    const mountStockBox = async (
      context: TestContext,
      config: ReturnType<typeof stockBoxInstallation>,
      clients: unknown = admissionClients,
      oauthIssuer?: ReturnType<typeof fixtureOAuthIssuer>,
    ) => {
      const drivers = await loadStockBox(context, config, {}, clients);
      const boxed = selectedController(drivers, oauthIssuer);
      const boxOwner = await installTokenServiceDriver(boxed, withCustody(drivers), state);
      assert.ok(boxOwner);
      return { drivers, controller: boxed, owner: boxOwner, app: createApp(boxed) };
    };
    const assertRefusedBoxDeploy = async (
      targetAgent: { id: string; servicePrincipalId: string },
      selectedApp: typeof nativeApp,
      sourceId = nativeSource.id,
    ) => {
      const before = await deploymentEffects(sourceId, targetAgent);
      const refused = await inject(
        "POST",
        `${base}/agents/${targetAgent.id}/deploy`,
        {},
        selectedApp,
      );
      assert.equal(refused.statusCode, 409, refused.body);
      assert.deepEqual(await deploymentEffects(sourceId, targetAgent), before);
      return refused.json().error;
    };

    const bindTenant = (context: TestContext) => {
      const labels: Record<string, string> = {
        ...namespaceObject.metadata.labels,
        [`${psa}/enforce`]: "baseline",
      };
      const tenant = {
        ...namespaceObject,
        metadata: {
          ...namespaceObject.metadata,
          uid: tenantUid,
          labels,
        },
      };
      core.namespaces.set(kubernetesNamespace, tenant);
      context.after(() => {
        core.secretUid = undefined;
        core.namespaces.set(kubernetesNamespace, namespaceObject);
      });
      const stockTenantAdmission = {
        namespaceId,
        namespaceName: kubernetesNamespace,
        namespaceUid: tenant.metadata.uid,
        policyVersion: "v1.36",
      };
      return {
        tenant,
        stockTenantAdmission,
      };
    };

    // Start without a Proxy. After the first staged deployment below, even a stopped
    // revision requires this Installation to keep the recorded Proxy selected.
    for (const stockLauncher of [false, true]) {
      const recipient = stockLauncher ? "stock interceptor" : "ARM64 receiver";
      const scenario = stockLauncher
        ? "the stock interceptor receives the selected model with development off"
        : "the ARM64 receiver delivers the selected model only with development enabled";
      await t.test(scenario, async (subtest) => {
        const config = stockBoxInstallation({ stockLauncher, providerHarness: "pod-spec" });
        const box = await mountStockBox(subtest, config);
        const secret = randomUUID();
        const model = await createStaticSource(`${recipient} model`, { secret }, box.app);
        const target = await createDedicatedAgent(
          `${recipient} Codex`,
          { configurationId: codexConfiguration.id, sourceId: model.id },
          box.app,
        );
        if (!stockLauncher) {
          const refusal = await assertRefusedBoxDeploy(target, box.app, model.id);
          assert.match(refusal.message, /development/);
        }
        const path = `${base}/agents/${target.id}`;
        const replacement = randomUUID();
        const replace = (status: number, app = box.app) =>
          request(
            "PATCH",
            `${base}/credential-sources/${model.id}`,
            { secret: replacement },
            status,
            app,
          );
        const deployAndStop = async (expected: string, heldStartup = false) => {
          const deployed = await request(
            "POST",
            `${path}/deploy`,
            stockLauncher ? {} : { development: true },
            202,
            box.app,
          );
          const revision = await state.read((view) =>
            view.revisions.findRevision(namespaceId, target.id, deployed.id),
          );
          assert.ok(revision);
          const harness = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: target.id,
            revision,
            heldStartup,
            core,
          });
          await withWorker(
            box.drivers,
            async () => {
              const deployment = await waitFor("the Box Deployment", () =>
                harness.getObject<V1Deployment>("Deployment", harness.harnessName),
              );
              const pod = deployment.spec?.template.spec;
              let copyName: string | undefined;
              let key = "OPENAI_API_KEY";
              if (stockLauncher) {
                const projection = pod?.containers
                  .find(({ name }) => name === "box-workload")
                  ?.env?.find(({ name }) => name === "OCE_STRANDS_OPENAI_KEY")
                  ?.valueFrom?.secretKeyRef;
                assert.ok(projection);
                copyName = projection.name;
                key = projection.key;
              } else {
                copyName = pod?.volumes?.find(({ secret }) =>
                  secret?.items?.some((item) => item.key === key),
                )?.secret?.secretName;
              }
              assert.ok(copyName);
              const copy = harness.getObject<V1Secret>("Secret", copyName);
              assert.ok(
                copy?.data?.[key] === Buffer.from(expected).toString("base64"),
                `the ${recipient} must get the selected Source value`,
              );
              if (heldStartup) {
                // A failed, unpublished candidate can retain the protected copy for diagnosis.
                const queue = new PostgresWorkQueue(pool);
                const failure = await waitFor("the held startup failure", async () => {
                  const work = await queue.findWork(`agent_revision:${revision.id}:reconcile`);
                  return work?.state === "failed_permanent" ? work : undefined;
                });
                assert.equal(failure.reasonCode, "RUNTIME_STATE_LOCK_UNVERIFIED");
                assert.equal(harness.hasObject("Secret", copyName), true);
              } else if (stockLauncher) {
                await waitForReconcileWork(target.id, revision.id, "the interceptor to activate");
              }
              await replace(stockLauncher ? 409 : 200);
              assert.ok(
                harness.getObject<V1Secret>("Secret", copyName)?.data?.[key] === copy?.data?.[key],
              );

              // A terminating Pod can lose its labels. Keep the startup copy protected
              // until the listener's exact Pod UID disappears, even without an active revision.
              const held = heldStartup ? harness.holdPodOnDelete() : undefined;
              try {
                await request("POST", `${path}/stop`, undefined, 202, box.app);
                if (held) {
                  await waitUntil(
                    "Stop to check the held Pod",
                    () => held.listedUid() || !harness.hasObject("Secret", copyName),
                  );
                  assert.equal(held.listedUid(), harness.podUid);
                  assert.equal(harness.hasObject("Secret", copyName), true);
                  await replace(409);
                }
              } finally {
                held?.release();
              }
              const stopped = await waitForStopWork(target.id);
              assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
              assert.equal(harness.hasObject("Secret", copyName), false);
            },
            5,
          );
        };

        await deployAndStop(secret);
        if (!stockLauncher) {
          // The running receiver kept its readable copy. The next deployment gets the update.
          await deployAndStop(replacement);
          return;
        }

        await deployAndStop(secret, true);
        await replace(200);

        // The operator changes placement after admission. A queued interceptor
        // revision cannot give its key to the receiver without a new deployment.
        const queued = await request("POST", `${path}/deploy`, {}, 202, box.app);
        const receiver = await mountStockBox(
          subtest,
          stockBoxInstallation({ stockLauncher: false, providerHarness: "pod-spec" }),
        );
        // A change of launcher must not remove the queued revision's protection.
        await replace(409, receiver.app);
        const creates = core.calls.createNamespacedSecret;
        const queue = new PostgresWorkQueue(pool);
        const workId = `agent_revision:${queued.id}:reconcile`;
        await withWorker(receiver.drivers, async () => {
          const attempt = await waitFor("the queued deployment refusal", () =>
            queue.findWorkAttempt(workId),
          );
          assert.equal(attempt.refusal, "DEVELOPMENT_MODE_REQUIRED");
          assert.equal(core.calls.createNamespacedSecret, creates);
        });
        // Only the original owner can confirm cleanup and settle the refusal.
        await withWorker(box.drivers, async () => {
          const failed = await waitFor("the original owner to finish cleanup", async () => {
            const work = await queue.findWork(workId);
            return work?.state === "failed_permanent" ? work : undefined;
          });
          assert.equal(failed.reasonCode, "DEVELOPMENT_MODE_REQUIRED");
        });
      });
    }

    for (const change of ["none", "uid", "audit-version"] as const) {
      await t.test(
        `stock Box Worker checks the commissioned tenant at placement (drift: ${change})`,
        async (subtest) => {
          const { tenant, stockTenantAdmission } = bindTenant(subtest);
          const commissioned = structuredClone(tenant);
          const config = stockBoxInstallation({ providerHarness: "pod-spec" });
          Object.assign(config.drivers.compute.configuration, { stockTenantAdmission });
          const box = await mountStockBox(subtest, config);
          box.controller.installPluginDrivers([new OCCPluginDriver()]);
          const value = randomUUID();
          const model = await createStaticSource(`Box key ${change}`, { secret: value }, box.app);
          const agent = await createDedicatedAgent(
            `Box placement ${change}`,
            { configurationId: codexConfiguration.id, sourceId: model.id },
            box.app,
          );
          const path = `${base}/agents/${agent.id}`;
          const intent = {
            key: "stock",
            expectedConfigurationId: codexConfiguration.id,
            expectedGeneration: 1,
          };
          const first = await request("POST", `${path}/deploy-first`, intent, 202, box.app);
          const revision = await state.read((view) =>
            view.revisions.findRevision(namespaceId, agent.id, first.revisionId),
          );
          assert.ok(revision);
          assert.equal(
            revision.development,
            false,
            "the isolated stock interceptor needs no opt-in",
          );
          if (change === "none") {
            // Only the effective choice identifies a retry. An explicit false is the default.
            const replay = await request(
              "POST",
              `${path}/deploy-first`,
              { ...intent, development: false },
              202,
              box.app,
            );
            assert.equal(replay.revisionId, first.revisionId);
            await request(
              "POST",
              `${path}/deploy-first`,
              { ...intent, development: true },
              409,
              box.app,
            );
          }
          const published = await request(
            "GET",
            `${path}/revisions/${first.revisionId}`,
            undefined,
            200,
            box.app,
          );
          assert.equal(
            published.sandboxDriverId,
            "strands-box-sandbox-stock-model-credential-preview-v1",
          );
          assert.deepEqual(published.harnessAuth, {
            method: "credential_source",
            sourceId: model.id,
          });
          assert.equal(revision.executionAdmission.mode, "unprotected");

          const observations: (typeof namespaceObject.metadata)[] = [];
          const harness = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject: tenant,
            placedNamespace,
            agentId: agent.id,
            revision,
            core,
            placement: {
              version,
              async readNamespace(req) {
                const observed = await core.readNamespace(req);
                if (req.name === kubernetesNamespace) {
                  observations.push(observed.metadata);
                }
                return observed;
              },
            },
          });
          const secretWrites = () =>
            core.calls.createNamespacedSecret +
            core.calls.replaceNamespacedSecret +
            core.calls.deleteNamespacedSecret;
          const before = secretWrites();
          const queue = new PostgresWorkQueue(pool);
          const workId = `agent_revision:${revision.id}:reconcile`;
          const failures: Readonly<Record<string, unknown>>[] = [];
          let preflight: (typeof observations)[number] | undefined;
          await withWorker(
            box.drivers,
            async () => {
              // An exhausted startup can leave a credential copy. Keep the refusal
              // pending until Compute can inspect the original tenant for cleanup.
              if (change !== "none") {
                await waitFor("ownership refusal waiting for cleanup", () =>
                  queue.findWorkAttempt(workId, "REFUSED_CANDIDATE_STOP_PENDING"),
                );
              } else {
                await waitFor("the exact placement claim to succeed", async () =>
                  (await queue.findWork(workId))?.state === "succeeded" ? true : undefined,
                );
              }
              assert.deepEqual(preflight, commissioned.metadata);
              assert.deepEqual(observations[0], tenant.metadata);
              const saved = await state.read((view) =>
                view.agents.findAgent(namespaceId, agent.id),
              );
              assert.ok(saved);
              if (change !== "none") {
                assert.deepEqual(harness.writes, []);
                assert.equal(harness.deployments.length, 0);
                assert.equal(secretWrites(), before);
                assert.equal(saved.activeRevisionId, undefined);
                assert.equal(failures.length, 1);
                assert.partialDeepStrictEqual(failures[0], {
                  namespaceId,
                  agentId: agent.id,
                  revisionId: revision.id,
                  attempt: 1,
                  candidatePreparationReached: true,
                  code: "KUBERNETES_OWNERSHIP_CONFLICT",
                  message:
                    "Stock tenant identity, lifecycle, Gateway membership or Pod Security does not match the Installation.",
                });
                if (change === "audit-version") {
                  tenant.metadata.labels[`${psa}/audit-version`] = "v1.36";
                  const failed = await waitFor("cleanup after restoring the policy", async () => {
                    const work = await queue.findWork(workId);
                    return work?.state === "failed_permanent" ? work : undefined;
                  });
                  assert.equal(failed.attemptCount, 1);
                }
                return;
              }
              assert.equal(saved.activeRevisionId, revision.id);
              assert.deepEqual(tenant, commissioned);
              assert.equal(harness.deployments.length, 1);
              const [deployment] = harness.deployments;
              assert.ok(harness.writes.includes("create"));
              assert.ok(harness.writes.some((name) => name.endsWith("NamespacedSecret")));
              const labels = {
                "openclaw.dev/namespace": namespaceId,
                "openclaw.dev/agent": agent.id,
                "openclaw.dev/revision": revision.id,
              };
              assert.partialDeepStrictEqual(deployment?.metadata, {
                name: harness.harnessName,
                namespace: kubernetesNamespace,
                labels,
              });
              assert.partialDeepStrictEqual(deployment?.spec?.template.metadata?.labels, labels);
              assert.equal(deployment?.spec?.template.spec?.runtimeClassName, "oce-strands-box");
              const launcher = deployment?.spec?.template.spec?.containers.find(
                ({ name }) => name === "box-workload",
              );
              assert.ok(launcher);
              assert.ok(launcher.command?.includes("/opt/oce/strands-box/stock-launch.mjs"));
              const ref = launcher.env?.find(({ name }) => name === "OCE_STRANDS_OPENAI_KEY")
                ?.valueFrom?.secretKeyRef;
              assert.ok(ref?.name);
              const copy = harness.getObject<V1Secret>("Secret", ref.name);
              assert.partialDeepStrictEqual(copy?.metadata?.labels, labels);
              assert.equal(copy?.data?.[ref.key], Buffer.from(value).toString("base64"));
              await request("POST", `${path}/stop`, undefined, 202, box.app);
              assert.equal((await waitForStopWork(agent.id)).state, "succeeded");
            },
            1,
            (event) => {
              if (event.event === "worker.started") {
                preflight = observations.at(-1);
                observations.length = 0;
                if (change === "uid") {
                  tenant.metadata.uid = randomUUID();
                } else if (change === "audit-version") {
                  tenant.metadata.labels[`${psa}/audit-version`] = "v1.35";
                }
              }
              if (event.event === "worker.compute-prepare-failed" && event.workId === workId) {
                failures.push(event);
              }
            },
          );
          assert.deepEqual(harness.misplacedSecretWrites, []);
          if (change === "uid") {
            // A replacement Namespace cannot recover the original UID. Leave this
            // claim pending and keep it out of the later independent Worker cases.
            await deferReconcileWork(revision);
          }
        },
      );
    }

    await t.test(
      "two Agents share a protected Source and retain independent deployment and withdrawal",
      async (subtest) => {
        const stagedConfig = (overrides: Parameters<typeof stockBoxInstallation>[0] = {}) =>
          stockBoxInstallation({ managed: true, ...overrides });
        const box = await mountStockBox(subtest, stagedConfig());
        box.controller.installPluginDrivers([new OCCPluginDriver()]);
        const model = await createStaticSource(
          "First Box model",
          { config: { provider_preset: "openai" } },
          box.app,
        );
        assert.equal(model.state, "ready");
        const draft = () =>
          createDedicatedAgent(
            `Box Codex ${randomUUID()}`,
            { configurationId: codexConfiguration.id, sourceId: model.id },
            box.app,
          );
        const approved = await draft();
        const other = await draft();
        await assert.rejects(
          loadInstallationFile(
            subtest,
            stagedConfig({ sandboxNetworkPolicyCeiling: [codexGrant] }),
          ),
          /no additional network grants/,
        );
        const approvedPath = `${base}/agents/${approved.id}`;
        // A previous installation can leave a saved selection without a Source client.
        // It could use standing approval, so Box must refuse it until explicitly removed.
        const empty = { defaultProfile: "github-repository", repositories: [] };
        await pool.query(
          "UPDATE occ.agents SET repository_access=$3::jsonb WHERE namespace_id=$1 AND id=$2",
          [
            namespaceId,
            approved.id,
            JSON.stringify({ ...empty, repositories: [{ repositoryRef: "previous-repository" }] }),
          ],
        );
        const selected = await inject("POST", `${approvedPath}/deploy`, {}, box.app);
        assert.equal(selected.statusCode, 409, selected.body);
        const cleared = await request(
          "PATCH",
          approvedPath,
          { configurationId: approved.configurationId, repositoryAccess: empty },
          200,
          box.app,
        );
        assert.deepEqual(cleared.repositoryAccess, empty);
        // Deploy both Agents with the same Source while neither revision is serving.
        const otherPath = `${base}/agents/${other.id}`;
        const [deployed, second] = await Promise.all([
          request("POST", `${approvedPath}/deploy`, {}, 202, box.app),
          request("POST", `${otherPath}/deploy`, {}, 202, box.app),
        ]);
        const revision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, approved.id, deployed.id),
        );
        assert.ok(revision);
        assert.deepEqual(revision.executionAdmission, { version: 8, mode: "standalone" });
        assert.equal(revision.repositoryCredentials, undefined);
        assert.deepEqual(
          revision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model"],
        );
        const allowed = [
          {
            subject: "agent",
            host: "api.openai.com",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ];
        assert.deepEqual(revision.credentialDeployment?.networkAccessPolicy.allowed, allowed);
        assert.deepEqual(revision.credentialDeployment?.injectionPolicies, [
          {
            bindingRef: "model",
            allowedRequests: allowed.map((request) => ({
              ...request,
              presentation: { header: "authorization" },
            })),
          },
        ]);
        const ref = {
          sourceRef: revision.credentialDeployment!.bindings[0]!.sourceRef,
          tokenServiceInstanceId: instanceId,
        };
        assert.deepEqual(ref.sourceRef, { kind: "credential_source", namespaceId, id: model.id });
        const otherRevision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, other.id, second.id),
        );
        assert.ok(otherRevision);
        assert.notEqual(otherRevision.id, revision.id);
        assert.deepEqual(otherRevision.credentialDeployment?.bindings[0]?.sourceRef, ref.sourceRef);
        // Queued work alone must hold replacement, even before either Pod exists.
        const initial = (await box.owner.resolveCredential(ref, t.signal)).version;
        assert.ok(initial);
        const rotation = await inject(
          "PATCH",
          `${base}/credential-sources/${model.id}`,
          { secret: randomUUID() },
          box.app,
        );
        assert.equal(rotation.statusCode, 409, rotation.body);
        assert.equal((await box.owner.resolveCredential(ref, t.signal)).version, initial);
        await deferReconcileWork(otherRevision);
        await activateRevisionDirectly(otherRevision);
        // Simulate loss of the retained target after activation. Withdrawal
        // alone cannot prove that this execution retired. The real Stop path
        // must inspect the exact scope and close the pending row once.
        await deferReconcileWork(revision);
        await activateRevisionDirectly(revision);
        const stopTransport = createDedicatedDeployKubernetesFixture(
          {
            namespace: kubernetesNamespace,
            gatewayName: `gateway-${digest(revision.agentId)}`,
            state: { gatewayAppliesBinding: false },
            revision,
            sandboxDriver: box.drivers.sandboxDriver,
            clock: undefined,
          },
          (save) => save({ ...namespaceObject, apiVersion: "v1", kind: "Namespace" }),
        );
        // The transport models an existing Namespace with no recorded target.
        // Real Compute and the selected Proxy still decide if withdrawal is confirmed.
        const stopClients = Promise.resolve({
          ...stopTransport.clients,
          core: {
            ...stopTransport.clients.core,
            async listNamespacedPod() {
              return { items: [] };
            },
          },
          objects: Object.assign(
            Object.create(KubernetesObjectApi.prototype),
            stopTransport.clients.objects,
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
        });
        assert.ok(Reflect.set(box.drivers.computeDriver, "apiClients", stopClients));
        assert.ok(box.drivers.sandboxDriver);
        Reflect.set(
          box.drivers.sandboxDriver,
          "observer",
          stopClients.then(({ objects }) => objects),
        );
        const next = await createStaticSource(
          "Replacement model",
          { config: { provider_preset: "openai" } },
          box.app,
        );
        // A saved draft selects the next deployment. Maintenance still authorizes the
        // active revision before asking Compute to inspect its (here, missing) target.
        await request(
          "PATCH",
          approvedPath,
          {
            configurationId: approved.configurationId,
            harnessAuth: { method: "credential_source", sourceId: next.id },
            credentialSources: [{ sourceId: next.id }],
          },
          200,
          box.app,
        );
        const refusedDraft = await inject("POST", `${approvedPath}/deploy`, {}, box.app);
        assert.equal(refusedDraft.statusCode, 409, refusedDraft.body);
        const queue = new PostgresWorkQueue(pool);
        const maintenanceKey = `agent_revision:${revision.id}:maintenance:0`;
        await queue.enqueue({
          idempotencyKey: maintenanceKey,
          namespaceId,
          agentId: approved.id,
          revisionId: revision.id,
          actorId: principal.id,
        });
        const prepare = t.mock.method(box.drivers.computeDriver, "prepareRevision");
        try {
          await withWorker(box.drivers, async () => {
            await waitFor("maintenance to settle", async () => {
              const work = await queue.findWork(maintenanceKey);
              return work && work.state !== "queued" && work.state !== "claimed" ? work : undefined;
            });
            const call = prepare.mock.calls.find(
              ({ arguments: [saved] }) => saved.id === revision.id,
            );
            assert.ok(call, "the serving grant must let maintenance reach Compute");
            assert.deepEqual(call.arguments[0].harnessAuth, revision.harnessAuth);
            assert.equal(call.arguments[1]?.existingHarnessOnly, true);
          });
        } finally {
          prepare.mock.restore();
        }
        const selectChat = () =>
          box.controller.resolveAgentChat(principal.id, approved.id, namespaceId);
        assert.equal((await selectChat()).revision?.id, revision.id);
        const gateway = await observeGateway(subtest, box.drivers.computeDriver);
        await expectChat(box.app, revision, gateway.arrivals);
        const beforeWithdrawal = [...gateway.arrivals];
        const withdrawal = await request(
          "POST",
          `${withdrawalPath(approved.id, model.id)}/withdraw`,
          undefined,
          202,
          box.app,
        );
        assert.equal(withdrawal.state, "pending");
        // The Worker is offline. OCC must already deny a new model turn
        // before routing any bytes to the still-running Gateway.
        assert.equal((await selectChat()).revision, undefined);
        const denied = await inject(
          "POST",
          `/agents/${approved.id}/chat`,
          { messages: [{ role: "user", content: "Hello" }] },
          box.app,
        );
        assert.equal(denied.statusCode, 503, denied.body);
        assert.equal(denied.json().error.code, "DEPENDENCY_UNAVAILABLE");
        assert.deepEqual(gateway.arrivals, beforeWithdrawal);
        gateway.restore();
        await withWorker(box.drivers, async () => {
          const row = () =>
            state.read((view) =>
              view.credentialSources.findCredentialWithdrawal(namespaceId, revision.id, model.id),
            );
          const pending = await waitFor("a retirement refusal", async () => {
            const status = await row();
            return status?.lastReason ? status : undefined;
          });
          assert.equal(pending.state, "pending");
          assert.equal(pending.lastReason, "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT");
          assert.equal(pending.completedAt, undefined);
          await request("POST", `${approvedPath}/stop`, undefined, 202, box.app);
          await waitUntil(
            "Box withdrawal closed by confirmed Stop",
            async () => (await row())?.state === "revoked",
          );
          assert.equal((await row())?.lastReason, "WITHDRAWAL_REVISION_RETIRED");
          // Revocation follows a confirmed Stop, so no chat endpoint returns.
          assert.equal((await selectChat()).revision, undefined);
        });
        const rotate = (id: string) =>
          inject("PATCH", `${base}/credential-sources/${id}`, { secret: randomUUID() }, box.app);
        const blocked = await rotate(model.id);
        assert.equal(blocked.statusCode, 409, blocked.body);
        assert.equal((await box.owner.resolveCredential(ref, t.signal)).version, initial);
        const unrelated = await rotate(next.id);
        assert.equal(unrelated.statusCode, 200, unrelated.body);
        await withWorker(box.drivers, async () => {
          await request("POST", `${otherPath}/stop`, undefined, 202, box.app);
          await waitUntil(
            "second Box stopped",
            async () =>
              !(await state.read((view) => view.agents.findAgent(namespaceId, other.id)))
                ?.activeRevisionId,
          );
        });
        const replaced = await rotate(model.id);
        assert.equal(replaced.statusCode, 200, replaced.body);
      },
    );

    await t.test(
      "AMD64 rejects a Strands Box installation without the stock launcher",
      async (subtest) => {
        await assert.rejects(
          loadInstallationFile(
            subtest,
            stockBoxInstallation({ arch: "amd64", stockLauncher: false }),
          ),
          (error: unknown) => {
            assert.ok(error instanceof ConfigurationValidationError);
            assert.ok(
              error.error.details.some(
                ({ path, code, message }) =>
                  path === "/kubernetes/nodeSelector" &&
                  code === "INVALID_VALUE" &&
                  message ===
                    "Select explicitly qualified ARM64 nodes, or AMD64 nodes with the stock launcher.",
              ),
            );
            return true;
          },
        );
      },
    );

    for (const { mode, name } of [
      {
        mode: "pod-spec",
        name: "stock AMD64 Strands Box starts and recovers a saved model Agent across guarded admission",
      },
      {
        mode: "private-status",
        name: "stock AMD64 Strands Box binds the saved node before the routed replacement Gateway starts",
      },
    ] as const) {
      await t.test(name, async (subtest) => {
        // Rotate only this case's Source. Other Agents still use nativeSource.
        const model =
          mode === "pod-spec"
            ? await createStaticSource("Box AMD64 model", { config: { provider_preset: "openai" } })
            : nativeSource;
        const createCodexAgent = () =>
          createDedicatedAgent(`Box AMD64 Codex ${randomUUID()}`, {
            configurationId: codexConfiguration.id,
            sourceId: model.id,
          });
        const approved = await createCodexAgent();
        const stock = { arch: "amd64", providerHarness: mode } as const;
        const original = {
          ...stockBoxInstallation({
            ...stock,
            managed: true,
          }),
          iam: defaultUsersIAM(),
        };
        // Keep an explicit provider selection in both approved files without
        // changing the shared Installation used by the other cases.
        const compute = original.drivers.compute.configuration;
        Object.assign(compute, {
          runtime: {
            ...compute.runtime,
            modelProvider: {
              protocol: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              supportsStandaloneWebSearch: false,
            },
          },
        });
        let commissioned: ReturnType<typeof bindTenant> | undefined;
        const box = await mountStockBox(subtest, original);
        const replacement = mode === "pod-spec" ? randomUUID() : undefined;
        const updateModel = async (secret: string) =>
          remember(
            await inject("PATCH", `${base}/credential-sources/${model.id}`, { secret }, box.app),
          );
        const assertUpdateRefused = async (secret: string) => {
          const writes = core.calls.replaceNamespacedSecret;
          const refused = await updateModel(secret);
          assert.equal(refused.statusCode, 409);
          const { code, message } = refused.json().error;
          assert.ok(code === "RESOURCE_CONFLICT");
          assert.ok(
            message === "Stop all Agents using this static credential before replacing it.",
          );
          assert.equal(core.calls.replaceNamespacedSecret, writes);
        };
        if (replacement) {
          material.push(replacement);
        }

        type Harness = Awaited<ReturnType<typeof attachStagedBoxKubernetesHarness>>;
        type Guarded = {
          recover: (revisionId: string) => Promise<void>;
          drivers: InstallationRuntimeDrivers;
          send: (
            method: "GET" | "POST",
            path: string,
            body: object | undefined,
            status: number,
          ) => ReturnType<typeof request>;
          gateway: Awaited<ReturnType<typeof observeGateway>>;
        };
        const deployAndStop = async (previous?: Harness, guarded?: Guarded) => {
          const send: Guarded["send"] =
            guarded?.send ??
            ((method, path, body, status) => request(method, path, body, status, box.app));
          const drivers = guarded?.drivers ?? box.drivers;
          const path = `${base}/agents/${approved.id}`;
          const deployed = await send("POST", `${path}/deploy`, {}, 202);
          const revision = await state.read((view) =>
            view.revisions.findRevision(namespaceId, approved.id, deployed.id),
          );
          assert.ok(revision);
          assert.deepEqual(revision.executionAdmission, { version: 8, mode: "standalone" });

          const harness = await attachStagedBoxKubernetesHarness(subtest, {
            box: drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject: commissioned?.tenant ?? namespaceObject,
            placedNamespace,
            agentId: approved.id,
            revision,
            core,
            ...(guarded &&
              commissioned && {
                placement: {
                  version,
                  readNamespace: core.readNamespace.bind(core),
                },
              }),
            ...(previous && { retainedObjects: previous.retainedObjects }),
          });

          const runWorker = guarded ? withSelectedWorker : withWorker;
          await runWorker(
            drivers,
            async () => {
              await waitForReconcileWork(
                approved.id,
                revision.id,
                "AMD64 Strands Box Agent to activate",
              );
              assert.equal((await send("GET", path, undefined, 200)).activeRevisionId, revision.id);
              if (guarded) {
                await send(
                  "POST",
                  `/agents/${approved.id}/chat`,
                  {
                    messages: [{ role: "user", content: "Hello" }],
                  },
                  200,
                );
                assert.deepEqual(guarded.gateway.arrivals, [
                  `POST /http-chat/namespaces/${namespaceId}/agents/${approved.id}/revisions/${revision.id}/v1/chat/completions`,
                ]);
              } else {
                assert.equal(
                  (await box.controller.resolveAgentChat(principal.id, approved.id, namespaceId))
                    .revision?.id,
                  revision.id,
                );
              }

              if (mode === "private-status") {
                // The first pairing applies on a running Gateway. Its replacement must
                // start with the saved device already bound to the new revision.
                const expected = { revisionId: revision.id, deviceId: "node-1" };
                assert.deepEqual(harness.firstGatewayStart(), {
                  atStart: previous ? expected : undefined,
                  current: expected,
                });
              } else {
                assert.equal(harness.firstGatewayStart(), "pod-spec");
              }

              const deployment = harness.getObject<V1Deployment>("Deployment", harness.harnessName);
              assert.ok(deployment);
              assert.equal(
                deployment.spec?.template?.spec?.nodeSelector?.["kubernetes.io/arch"],
                "amd64",
              );
              const boxContainer = deployment.spec?.template?.spec?.containers?.find(
                ({ name }) => name === "box-workload",
              );
              assert.deepEqual(boxContainer?.securityContext?.seccompProfile, {
                type: "Localhost",
                localhostProfile: "oce-strands-box-v0.3.1.json",
              });

              const config = harness.getObject<V1ConfigMap>("ConfigMap", harness.harnessName);
              assert.equal(config?.immutable, true);
              const boxToml = config?.data?.["box.toml"] ?? "";
              assert.ok(
                boxToml.includes(
                  'exec = ["/usr/bin/tini", "/usr/bin/env", "/usr/local/bin/node", "/usr/lib/x86_64-linux-gnu", "/app/node_modules", "/opt/oce/runtime"]\n',
                ),
              );
              assert.doesNotMatch(boxToml, /aarch64|lib64/u);

              const release = harness.getObject<V1ConfigMap>(
                "ConfigMap",
                `${harness.harnessName}-release`,
              );
              assert.equal(release?.immutable, true);
              const releaseData = JSON.parse(release?.data?.release ?? "{}") as {
                sandboxId: string;
                podUid: string;
                configurationId: string;
                configHash: string;
                policyHash: string;
              };
              assert.equal(releaseData.sandboxId, deployment.metadata?.uid);
              assert.equal(releaseData.podUid, harness.podUid);
              assert.equal(releaseData.configurationId, revision.configurationId);
              assert.equal(releaseData.configHash, sha256Hex(boxToml));
              assert.equal(releaseData.policyHash, sha256Hex(config?.data?.["policy.dw"] ?? ""));

              const held = mode === "pod-spec" && !previous ? harness.holdPodOnDelete() : undefined;
              const material = `${harness.harnessName}-material`;
              const staged = harness.getObject<V1Secret>("Secret", material);
              const materialUid = staged?.metadata?.uid;
              let firstStopId: string | undefined;
              try {
                if (replacement && !previous) {
                  await assertUpdateRefused(replacement);
                }
                if (replacement && previous) {
                  // Trace the new Pod's two read-only projections to the actual material
                  // and release objects. Static model delivery has no refresh or key path.
                  const pod = deployment.spec?.template.spec;
                  assert.ok(pod && boxContainer);
                  for (const suffix of ["material", "release"]) {
                    const volume = pod.volumes?.find(
                      (entry) =>
                        (entry.secret?.secretName ?? entry.configMap?.name) ===
                        `${harness.harnessName}-${suffix}`,
                    );
                    assert.ok(volume);
                    const mounts = [...pod.containers, ...(pod.initContainers ?? [])].flatMap(
                      (container) =>
                        (container.volumeMounts ?? [])
                          .filter((mount) => mount.name === volume.name)
                          .map((mount) => [
                            container.name,
                            mount.mountPath,
                            mount.readOnly,
                            mount.subPath,
                          ]),
                    );
                    assert.deepEqual(mounts, [
                      ["box-workload", `/run/strands-${suffix}`, true, undefined],
                    ]);
                  }
                  assert.equal(
                    harness.hasObject("Secret", `${harness.harnessName}-refresh`),
                    false,
                  );
                  assert.ok(
                    !pod.volumes?.some(
                      (volume) => volume.secret?.secretName === `${harness.harnessName}-refresh`,
                    ),
                  );
                  assert.ok(
                    !boxContainer.env?.some(({ name }) => name === "OCE_STRANDS_OPENAI_KEY"),
                  );
                  // Read the new Pod's staged delivery independently of the owner's current value.
                  assert.equal(staged?.immutable, true);
                  assert.equal(staged?.metadata?.ownerReferences?.[0]?.uid, harness.podUid);
                  const encoded = staged?.data?.["material.json"];
                  assert.ok(encoded);
                  let deliveries: Array<{ sourceId: string; value: string }>;
                  try {
                    ({ deliveries } = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
                  } catch {
                    assert.fail("Invalid staged material (contents withheld)");
                  }
                  assert.equal(deliveries.length, 1);
                  assert.ok(
                    deliveries[0]?.sourceId === model.id,
                    "expected the selected model Source",
                  );
                  assert.ok(
                    deliveries[0]?.value === replacement,
                    "expected the replacement model credential",
                  );
                }
                const stop = held
                  ? `${path}/stop?expectedActiveRevisionId=${revision.id}`
                  : `${path}/stop`;
                await send("POST", stop, undefined, 202);
                if (held) {
                  // Only the saved UID identifies the Pod. Queued work alone cannot prove refusal.
                  type Attempt = { id: string; outcome: string; reason: string };
                  const first = await waitFor("first Stop attempt", async () => {
                    const { rows } = await pool.query<Attempt>(
                      `SELECT w.idempotency_key AS id, a.outcome, a.details->>'reasonCode' AS reason
                       FROM occ.controller_work w JOIN occ.audit_events a ON a.details->>'workId'=w.idempotency_key
                       WHERE w.namespace_id=$1 AND w.agent_id=$2 AND w.agent_target='stopped'
                       AND a.action='reconcile' AND a.details->>'attemptCount'='1'`,
                      [namespaceId, approved.id],
                    );
                    return rows[0];
                  });
                  assert.equal(first.outcome, "failure");
                  assert.equal(first.reason, "DEPENDENCY_UNAVAILABLE");
                  firstStopId = first.id;
                  assert.equal(held.listedUid(), harness.podUid);
                  assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
                  assert.ok(materialUid);
                  assert.equal(harness.getObject("Secret", material)?.metadata?.uid, materialUid);
                  // Stop was accepted, but the old Pod and its credential copy still exist.
                  assert.ok(replacement);
                  await assertUpdateRefused(replacement);
                  const error = await assertRefusedBoxDeploy(approved, box.app, model.id);
                  assert.equal(error.code, "RESOURCE_CONFLICT");
                  assert.equal(
                    error.message,
                    "Replacing an active staged managed-credential revision is not supported. Complete Stop before deploying again.",
                  );
                  const agent = await request("GET", path, undefined, 200, box.app);
                  assert.equal(agent.activeRevisionId, revision.id);
                  assert.equal(agent.desiredRuntimeState, "stopped");
                }
              } finally {
                held?.release();
              }
              const stopResult = await waitForStopWork(
                approved.id,
                "AMD64 Strands Box Agent to stop",
              );
              assert.equal(stopResult.state, "succeeded", stopResult.reason_code ?? "");
              if (firstStopId) {
                assert.equal(stopResult.id, firstStopId);
              }
              assert.equal(
                harness.hasObject("Deployment", `gateway-${digest(approved.id)}`),
                false,
              );
              assert.equal(
                harness.hasObject("ConfigMap", `${harness.harnessName}-listener`),
                false,
              );
              assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
              assert.equal(harness.hasObject("ConfigMap", harness.harnessName), false);
              assert.equal(harness.hasObject("ConfigMap", `${harness.harnessName}-release`), false);
              assert.equal(harness.hasObject("Secret", material), false);
            },
            5,
          );
          return { revision, harness };
        };

        const first = await deployAndStop();
        let guarded: Guarded | undefined;
        if (replacement) {
          // Stop removes the workload, but the retained model revision still pins
          // the Proxy. Returning to dedicated-key configuration must fail at startup.
          const stopped = await state.read((view) =>
            view.agents.findAgent(namespaceId, approved.id),
          );
          assert.equal(stopped?.desiredRuntimeState, "stopped");
          assert.equal(stopped?.activeRevisionId, undefined);
          assert.deepEqual(
            first.revision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
            ["model"],
          );
          const pilot = { ...stockBoxInstallation(stock), iam: defaultUsersIAM() };
          const startApi = async (drivers: InstallationRuntimeDrivers) => {
            assert.ok(databaseUrl);
            // Reopen the same Configuration store and Secret custody as the first deployment.
            return composeProduction({
              mode: "production",
              host: "127.0.0.1",
              databaseUrl,
              authSecret,
              controlPlaneAuditEnabled: true,
              authBaseURL: "https://console.oce.localhost",
              nativeAdmin: { enabled: false, domain: "agents.oce.localhost" },
              drivers,
            });
          };
          const conflict = /Restore the recorded Credential Proxy selection/;
          await assert.rejects(
            async () => (await startApi(await loadStockBox(subtest, pilot))).close(),
            conflict,
          );
          await assert.rejects(
            withSelectedWorker(await loadStockBox(subtest, pilot), async () => {}),
            conflict,
          );

          // Once the old Pod and its material are gone, the same update can succeed.
          const updated = await updateModel(replacement);
          assert.equal(updated.statusCode, 200);
          assert.ok(updated.json().data.id === model.id, "expected the same model Source");

          // Keep the recorded Sandbox and Proxy. Only Compute gains the commissioned
          // tenant binding. API and Worker independently load the approved file.
          commissioned = bindTenant(subtest);
          const { tenant } = commissioned;
          const target = structuredClone(original);
          Object.assign(target.drivers.compute.configuration, {
            stockTenantAdmission: commissioned.stockTenantAdmission,
          });
          const environment = { OCC_STOCK_MODEL_CONFIG_SHA256: sha256Hex(JSON.stringify(target)) };
          const loadTarget = () => loadStockBox(subtest, target, environment);
          const apiDrivers = await loadTarget();
          const api = await startApi(apiDrivers);
          let closed = false;
          subtest.after(async () => {
            if (!closed) {
              await api.close();
            }
          });
          const session = await signInToControllerApp(api, adminAccount);
          const restart = async (load: typeof loadTarget, revisionId: string) => {
            const restarted = await startApi(await load());
            try {
              await withSelectedWorker(await load(), async () => {
                await state.read(async (view) => {
                  const agent = await view.agents.findAgent(namespaceId, approved.id);
                  assert.equal(agent?.desiredRuntimeState, "stopped");
                  assert.equal(agent?.activeRevisionId, undefined);
                  for (const id of [first.revision.id, revisionId]) {
                    const retained = await view.revisions.findRevision(
                      namespaceId,
                      approved.id,
                      id,
                    );
                    assert.deepEqual(
                      retained?.credentialDeployment?.driver,
                      first.revision.credentialDeployment?.driver,
                    );
                  }
                });
              });
            } finally {
              await restarted.close();
            }
          };
          guarded = {
            async recover(revisionId) {
              await api.close();
              closed = true;
              // Both processes must restart with both retired revisions. Only then
              // restore Restricted on the same tenant and try the managed predecessor.
              await restart(loadTarget, revisionId);
              assert.equal(core.namespaces.get(kubernetesNamespace), tenant);
              assert.equal(tenant.metadata.uid, tenantUid);
              tenant.metadata.labels[`${psa}/enforce`] = "restricted";
              await restart(() => loadStockBox(subtest, original), revisionId);
            },
            drivers: await loadTarget(),
            gateway: await observeGateway(subtest, apiDrivers.computeDriver),
            async send(method, url, body, status) {
              const response = remember(
                await api.inject({
                  method,
                  url,
                  headers: authenticatedHeaders(session, { host: new URL(session.origin).host }),
                  remoteAddress: "127.0.0.1",
                  ...(body === undefined ? {} : { payload: body }),
                }),
              );
              assert.equal(response.statusCode, status, response.body);
              return response.json().data;
            },
          };
        }
        // Keep the saved Agent and the tenant objects left by Stop across revisions.
        const next = await deployAndStop(first.harness, guarded);
        await guarded?.recover(next.revision.id);
        assert.notEqual(next.revision.id, first.revision.id);
        assert.equal(next.revision.sandboxDriverId, first.revision.sandboxDriverId);
        assert.deepEqual(
          next.revision.credentialDeployment?.driver,
          first.revision.credentialDeployment?.driver,
        );
        assert.notEqual(next.harness.podUid, first.harness.podUid);
        assert.equal(next.harness.hasObject("Deployment", first.harness.harnessName), false);
      });
    }

    await t.test(
      "two authorized Agents share a guarded stock Box Namespace under one startup digest",
      async (subtest) => {
        const { stockTenantAdmission } = bindTenant(subtest);
        const model = await createStaticSource("Guarded shared model", {
          config: { provider_preset: "openai" },
        });
        const extraTemplate = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Guarded extra direct",
            mode: "static",
            destinations: [
              { host: "api.openai.com", port: 443, path: "/v1/models", method: "GET" },
            ],
          },
          201,
        );
        const extraSource = await createStaticSource("Guarded extra direct", {
          connectionTemplateId: extraTemplate.id,
        });
        const agentA = await createDedicatedAgent(`Guarded Agent A ${randomUUID()}`, {
          configurationId: codexConfiguration.id,
          sourceId: model.id,
        });
        const agentB = await createDedicatedAgent(`Guarded Agent B ${randomUUID()}`, {
          configurationId: codexConfiguration.id,
          sourceId: model.id,
        });
        const extraAgent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Guarded extra Agent ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: model.id },
            credentialSources: [
              { sourceId: model.id },
              { sourceId: extraSource.id, environment: "EXTRA_API_KEY" },
            ],
          },
          201,
        );

        const stock = { arch: "amd64", providerHarness: "pod-spec", managed: true } as const;
        const target = {
          ...stockBoxInstallation(stock),
          iam: defaultUsersIAM(),
        };
        const compute = target.drivers.compute.configuration;
        Object.assign(compute, {
          stockTenantAdmission,
          runtime: {
            ...compute.runtime,
            modelProvider: {
              protocol: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              supportsStandaloneWebSearch: false,
            },
          },
        });
        const approvedDigest = sha256Hex(JSON.stringify(target));
        const environment = { OCC_STOCK_MODEL_CONFIG_SHA256: approvedDigest };
        const loadTarget = () => loadStockBox(subtest, target, environment);
        const startApi = async (drivers: InstallationRuntimeDrivers) => {
          assert.ok(databaseUrl);
          return composeProduction({
            mode: "production",
            host: "127.0.0.1",
            databaseUrl,
            authSecret,
            controlPlaneAuditEnabled: true,
            authBaseURL: "https://console.oce.localhost",
            nativeAdmin: { enabled: false, domain: "agents.oce.localhost" },
            drivers,
          });
        };

        const apiDrivers = await loadTarget();
        const api = await startApi(apiDrivers);
        let closed = false;
        subtest.after(async () => {
          if (!closed) {
            await api.close();
          }
        });
        const session = await signInToControllerApp(api, adminAccount);
        const gateway = await observeGateway(subtest, apiDrivers.computeDriver);
        const send = async (
          method: "GET" | "POST" | "PATCH" | "PUT",
          url: string,
          body: object | undefined,
          status: number,
        ) => {
          const response = remember(
            await api.inject({
              method,
              url,
              headers: authenticatedHeaders(session, { host: new URL(session.origin).host }),
              remoteAddress: "127.0.0.1",
              ...(body === undefined ? {} : { payload: body }),
            }),
          );
          assert.equal(response.statusCode, status, response.body);
          return response.json().data;
        };

        // Guarded inference refuses extra direct Sources beyond the single static OpenAI Source.
        const refusedExtra = remember(
          await api.inject({
            method: "POST",
            url: `${base}/agents/${extraAgent.id}/deploy`,
            headers: authenticatedHeaders(session, { host: new URL(session.origin).host }),
            remoteAddress: "127.0.0.1",
            payload: {},
          }),
        );
        assert.equal(refusedExtra.statusCode, 409, refusedExtra.body);
        assert.match(refusedExtra.json().error.message, /without unapproved consumers/);

        // Guarded inference also refuses sandbox policy network additions, non-preset Sources,
        // and other unsupported consumers.
        await send(
          "PATCH",
          `${base}/agents/${agentA.id}/sandbox-policy/networking/editing`,
          { enabled: true },
          200,
        );
        const refusedPolicy = remember(
          await api.inject({
            method: "PUT",
            url: `${base}/agents/${agentA.id}/sandbox-policy/networking`,
            headers: authenticatedHeaders(session, { host: new URL(session.origin).host }),
            remoteAddress: "127.0.0.1",
            payload: {
              expectedVersion: 1,
              additions: [
                {
                  id: "extra-https",
                  binary: "/usr/bin/curl",
                  host: "example.com",
                  ports: [{ from: 443, to: 443 }],
                },
              ],
            },
          }),
        );
        assert.equal(refusedPolicy.statusCode, 409, refusedPolicy.body);
        await send(
          "PATCH",
          `${base}/agents/${agentA.id}/sandbox-policy/networking/editing`,
          { enabled: false },
          200,
        );

        const nonStaticModelAgent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Guarded non-preset Agent ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: extraSource.id },
            credentialSources: [{ sourceId: extraSource.id }],
          },
          201,
        );
        const refusedNonPreset = remember(
          await api.inject({
            method: "POST",
            url: `${base}/agents/${nonStaticModelAgent.id}/deploy`,
            headers: authenticatedHeaders(session, { host: new URL(session.origin).host }),
            remoteAddress: "127.0.0.1",
            payload: {},
          }),
        );
        assert.equal(refusedNonPreset.statusCode, 409, refusedNonPreset.body);
        assert.match(refusedNonPreset.json().error.message, /without unapproved consumers/);

        const workerDrivers = await loadTarget();
        const placement = { version, readNamespace: core.readNamespace.bind(core) };
        const tenant = core.namespaces.get(kubernetesNamespace);
        assert.ok(tenant);

        // Deploy and activate Agent B first under the guarded startup digest.
        const deployedB = await send("POST", `${base}/agents/${agentB.id}/deploy`, {}, 202);
        const revisionB = await state.read((view) =>
          view.revisions.findRevision(namespaceId, agentB.id, deployedB.id),
        );
        assert.ok(revisionB);
        const harnessB = await attachStagedBoxKubernetesHarness(subtest, {
          box: workerDrivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject: tenant,
          placedNamespace,
          agentId: agentB.id,
          revision: revisionB,
          core,
          placement,
        });
        await withSelectedWorker(
          workerDrivers,
          async () => {
            await waitForReconcileWork(agentB.id, revisionB.id, "guarded Agent B to activate");
          },
          5,
        );
        assert.equal(
          (await send("GET", `${base}/agents/${agentB.id}`, undefined, 200)).activeRevisionId,
          revisionB.id,
        );
        await send(
          "POST",
          `/agents/${agentB.id}/chat`,
          { messages: [{ role: "user", content: "Hello B" }] },
          200,
        );
        assert.deepEqual(gateway.arrivals, [
          `POST /http-chat/namespaces/${namespaceId}/agents/${agentB.id}/revisions/${revisionB.id}/v1/chat/completions`,
        ]);
        const releaseB = harnessB.getObject<V1ConfigMap>(
          "ConfigMap",
          `${harnessB.harnessName}-release`,
        );
        assert.ok(releaseB?.immutable && releaseB.data?.release);

        // Deploy Agent A in the same guarded Namespace using the exact same running API,
        // Worker configuration, and startup digest — no startup edit or restart.
        const deployedA = await send("POST", `${base}/agents/${agentA.id}/deploy`, {}, 202);
        const revisionA = await state.read((view) =>
          view.revisions.findRevision(namespaceId, agentA.id, deployedA.id),
        );
        assert.ok(revisionA);
        const harnessA = await attachStagedBoxKubernetesHarness(subtest, {
          box: workerDrivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject: tenant,
          placedNamespace,
          agentId: agentA.id,
          revision: revisionA,
          core,
          placement,
          retainedObjects: harnessB.retainedObjects,
          retainedPods: harnessB.pods,
        });
        assert.ok(apiDrivers.sandboxDriver && workerDrivers.sandboxDriver);
        Object.assign(apiDrivers.sandboxDriver, {
          observer: Reflect.get(workerDrivers.sandboxDriver, "observer"),
        });

        // Prove Agent B's release cannot release Agent A: even with Agent B's -release present
        // in the Namespace, replaying Agent B's release onto Agent A is refused until Agent A
        // receives its own release.
        const computeDriver = workerDrivers.computeDriver as KubernetesComputeDriver;
        const realActivate = computeDriver.activateRevision.bind(computeDriver);
        let checkedReplay = false;
        const verifyOwnRelease = subtest.mock.method(
          computeDriver,
          "activateRevision",
          async (...args: Parameters<typeof realActivate>) => {
            if (!checkedReplay && args[0].id === revisionA.id) {
              checkedReplay = true;
              assert.equal(
                harnessA.hasObject("ConfigMap", `${harnessB.harnessName}-release`),
                true,
              );
              assert.equal(
                harnessA.hasObject("ConfigMap", `${harnessA.harnessName}-release`),
                false,
              );
              const configA = harnessA.getObject<V1ConfigMap>("ConfigMap", harnessA.harnessName);
              assert.ok(configA?.metadata?.labels);
              const forgedKey = `${kubernetesNamespace}/ConfigMap/${harnessA.harnessName}-release`;
              harnessA.retainedObjects.set(forgedKey, {
                apiVersion: "v1",
                kind: "ConfigMap",
                immutable: true,
                metadata: {
                  name: `${harnessA.harnessName}-release`,
                  namespace: kubernetesNamespace,
                  labels: structuredClone(configA.metadata.labels),
                  ownerReferences: [
                    {
                      apiVersion: "v1",
                      kind: "Pod",
                      name: `${harnessA.harnessName}-pod`,
                      uid: harnessA.podUid,
                    },
                  ],
                },
                data: structuredClone(releaseB.data),
              });
              try {
                await assert.rejects(
                  () => realActivate(...args),
                  /Strands Box release differs from the retained execution/,
                );
              } finally {
                harnessA.retainedObjects.delete(forgedKey);
              }
            }
            return realActivate(...args);
          },
        );
        try {
          await withSelectedWorker(
            workerDrivers,
            async () => {
              await waitForReconcileWork(
                agentA.id,
                revisionA.id,
                "guarded Agent A to activate with its own release",
              );
            },
            5,
          );
        } finally {
          verifyOwnRelease.mock.restore();
        }
        assert.equal(checkedReplay, true);
        assert.equal(
          (await send("GET", `${base}/agents/${agentA.id}`, undefined, 200)).activeRevisionId,
          revisionA.id,
        );
        const releaseA = harnessA.getObject<V1ConfigMap>(
          "ConfigMap",
          `${harnessA.harnessName}-release`,
        );
        assert.ok(releaseA?.immutable && releaseA.data?.release);
        assert.notEqual(releaseA.data.release, releaseB.data.release);

        // Both Agents are serving concurrently under the same guarded digest.
        await send(
          "POST",
          `/agents/${agentA.id}/chat`,
          { messages: [{ role: "user", content: "Hello A" }] },
          200,
        );
        assert.equal(
          gateway.arrivals.at(-1),
          `POST /http-chat/namespaces/${namespaceId}/agents/${agentA.id}/revisions/${revisionA.id}/v1/chat/completions`,
        );

        // Withdrawing the shared static OpenAI Source from Agent A blocks Agent A chat immediately,
        // requires Agent A Stop to settle, and leaves Agent B serving on the same shared Source.
        const withdrawnA = await send(
          "POST",
          `${withdrawalPath(agentA.id, model.id)}/withdraw`,
          undefined,
          202,
        );
        assert.equal(withdrawnA.state, "pending");
        const deniedChatA = remember(
          await api.inject({
            method: "POST",
            url: `/agents/${agentA.id}/chat`,
            headers: authenticatedHeaders(session, { host: new URL(session.origin).host }),
            remoteAddress: "127.0.0.1",
            payload: { messages: [{ role: "user", content: "Blocked A" }] },
          }),
        );
        assert.equal(deniedChatA.statusCode, 503, deniedChatA.body);
        await send(
          "POST",
          `/agents/${agentB.id}/chat`,
          { messages: [{ role: "user", content: "Still serving B during A withdraw" }] },
          200,
        );
        assert.equal(
          gateway.arrivals.at(-1),
          `POST /http-chat/namespaces/${namespaceId}/agents/${agentB.id}/revisions/${revisionB.id}/v1/chat/completions`,
        );

        // Stopping Agent A tears down only Agent A, settles its withdrawal, and leaves Agent B serving.
        await send("POST", `${base}/agents/${agentA.id}/stop`, undefined, 202);
        await withSelectedWorker(
          workerDrivers,
          async () => {
            const stoppedA = await waitForStopWork(agentA.id, "guarded Agent A to stop");
            assert.equal(stoppedA.state, "succeeded", stoppedA.reason_code ?? "");
            await waitUntil(
              "guarded Agent A withdrawal settled",
              async () =>
                (
                  await state.read((view) =>
                    view.credentialSources.findCredentialWithdrawal(
                      namespaceId,
                      revisionA.id,
                      model.id,
                    ),
                  )
                )?.state === "revoked",
            );
          },
          5,
        );
        assert.equal(
          (await send("GET", `${base}/agents/${agentA.id}`, undefined, 200)).activeRevisionId,
          undefined,
        );
        assert.equal(harnessA.hasObject("Deployment", harnessA.harnessName), false);
        assert.equal(harnessA.hasObject("ConfigMap", `${harnessA.harnessName}-release`), false);
        assert.equal(harnessA.hasObject("Secret", `${harnessA.harnessName}-material`), false);

        assert.equal(
          (await send("GET", `${base}/agents/${agentB.id}`, undefined, 200)).activeRevisionId,
          revisionB.id,
        );
        assert.equal(harnessA.hasObject("Deployment", harnessB.harnessName), true);
        assert.equal(harnessA.hasObject("ConfigMap", `${harnessB.harnessName}-release`), true);
        assert.equal(harnessA.hasObject("Secret", `${harnessB.harnessName}-material`), true);
        assert.equal(harnessA.hasObject("Secret", `${harnessB.harnessName}-refresh`), false);
        assert.equal(harnessB.hasPod(), true);

        // While Agent B still serves on the shared static Source, PATCH returns 409,
        // credentials/push ("all") skips static Sources, and explicit credentials/push fails
        // closed without writing any -refresh Secret.
        const blockedRotate = remember(
          await api.inject({
            method: "PATCH",
            url: `${base}/credential-sources/${model.id}`,
            headers: authenticatedHeaders(session, { host: new URL(session.origin).host }),
            remoteAddress: "127.0.0.1",
            payload: { secret: `sk-${randomUUID()}` },
          }),
        );
        assert.equal(blockedRotate.statusCode, 409, blockedRotate.body);
        const pushAll = await send(
          "POST",
          `${base}/agents/${agentB.id}/credentials/push`,
          { sources: "all" },
          200,
        );
        assert.deepEqual(pushAll.results, []);
        const pushExplicit = await send(
          "POST",
          `${base}/agents/${agentB.id}/credentials/push`,
          { sources: [model.id] },
          200,
        );
        assert.deepEqual(pushExplicit.results, [
          { sourceId: model.id, outcome: "delivery_failed" },
        ]);
        assert.equal(harnessA.hasObject("Secret", `${harnessB.harnessName}-refresh`), false);

        await send(
          "POST",
          `/agents/${agentB.id}/chat`,
          { messages: [{ role: "user", content: "Still serving B" }] },
          200,
        );
        assert.equal(
          gateway.arrivals.at(-1),
          `POST /http-chat/namespaces/${namespaceId}/agents/${agentB.id}/revisions/${revisionB.id}/v1/chat/completions`,
        );

        // Stop Agent B cleanly, confirm static Source rotation is now permitted, then verify
        // restart/recovery under the same digest and fail-closed rejection of pilot replay,
        // altered settings, and another Namespace.
        await send("POST", `${base}/agents/${agentB.id}/stop`, undefined, 202);
        await withSelectedWorker(
          workerDrivers,
          async () => {
            const stoppedB = await waitForStopWork(agentB.id, "guarded Agent B to stop");
            assert.equal(stoppedB.state, "succeeded", stoppedB.reason_code ?? "");
          },
          5,
        );
        assert.equal(harnessA.hasObject("Deployment", harnessB.harnessName), false);
        assert.equal(harnessA.hasObject("Secret", `${harnessB.harnessName}-material`), false);
        await send(
          "PATCH",
          `${base}/credential-sources/${model.id}`,
          { secret: `sk-${randomUUID()}` },
          200,
        );

        await api.close();
        closed = true;

        const restartedApi = await startApi(await loadTarget());
        try {
          await withSelectedWorker(await loadTarget(), async () => {
            await state.read(async (view) => {
              for (const [agentId, revisionId] of [
                [agentA.id, revisionA.id],
                [agentB.id, revisionB.id],
              ] as const) {
                const retained = await view.revisions.findRevision(
                  namespaceId,
                  agentId,
                  revisionId,
                );
                assert.equal(retained?.credentialDeployment?.driver.implementation, "strands-box");
              }
            });
          });
        } finally {
          await restartedApi.close();
        }

        // Pilot replay, altered settings, and another Namespace all fail closed.
        const pilotReplay = structuredClone(target);
        Reflect.deleteProperty(pilotReplay.drivers, "credential_proxy");
        await assert.rejects(
          loadStockBox(subtest, pilotReplay, environment),
          /Startup YAML does not match OCC_STOCK_MODEL_CONFIG_SHA256; recompute sha256sum on the approved startup file and update controlPlane\.stockModelConfigSHA256\./,
        );
        await assert.rejects(
          loadStockBox(subtest, pilotReplay, {
            OCC_STOCK_MODEL_CONFIG_SHA256: sha256Hex(JSON.stringify(pilotReplay)),
          }),
          /requires stockTenantAdmission with the Strands Box Credential Proxy/,
        );
        await assert.rejects(
          async () => (await startApi(await loadStockBox(subtest, pilotReplay))).close(),
          /Restore the recorded Credential Proxy selection/,
        );

        const alteredSettings = structuredClone(target);
        Object.assign(alteredSettings.drivers.compute.configuration, {
          stockTenantAdmission: {
            ...stockTenantAdmission,
            namespaceUid: randomUUID(),
          },
        });
        await assert.rejects(
          loadStockBox(subtest, alteredSettings, environment),
          /Startup YAML does not match OCC_STOCK_MODEL_CONFIG_SHA256; recompute sha256sum on the approved startup file and update controlPlane\.stockModelConfigSHA256\./,
        );

        const otherNamespaceId = `ns_${randomUUID()}`;
        const otherNamespaceName = kubernetesNamespaceName(otherNamespaceId);
        const otherNamespace = {
          ...stockBoxInstallation({ ...stock, namespace: otherNamespaceName }),
          iam: defaultUsersIAM(),
        };
        Object.assign(otherNamespace.drivers.compute.configuration, {
          stockTenantAdmission: {
            namespaceId: otherNamespaceId,
            namespaceName: otherNamespaceName,
            namespaceUid: randomUUID(),
            policyVersion: "v1.36",
          },
          runtime: {
            ...otherNamespace.drivers.compute.configuration.runtime,
            modelProvider: {
              protocol: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
              supportsStandaloneWebSearch: false,
            },
          },
        });
        await assert.rejects(
          loadStockBox(subtest, otherNamespace, environment),
          /Startup YAML does not match OCC_STOCK_MODEL_CONFIG_SHA256; recompute sha256sum on the approved startup file and update controlPlane\.stockModelConfigSHA256\./,
        );
      },
    );

    const settlementPool = (workerName: string) =>
      new pg.Pool({
        connectionString: databaseUrl,
        max: 1,
        application_name: workerName,
        options: "-c default_transaction_isolation=repeatable\\ read",
      });

    // Queue the real withdrawal behind the first scan. Hold its Source FK check until
    // the same Worker attempt waits for the Namespace held by that admission.
    const withdrawBehindRetirementScan = async ({
      pid,
      releaseScan,
      revision,
      sourceId,
      app,
      harness,
      workerPool,
      workKey,
      whileBlocked,
    }: {
      pid: number;
      releaseScan: () => Promise<unknown>;
      revision: Readonly<AgentRevision>;
      sourceId: string;
      app: typeof nativeApp;
      harness: Awaited<ReturnType<typeof attachStagedBoxKubernetesHarness>>;
      workerPool: pg.Pool;
      workKey: string;
      whileBlocked?: () => Promise<void>;
    }) => {
      const queue = new PostgresWorkQueue(pool);
      const latePath = withdrawalPath(revision.agentId, sourceId);
      let blockedAttemptId: string | undefined;
      let submitted;
      let scanHeld = true;
      try {
        const scan = await waitForLockWaiter(pool, pid, "retirement recording withdrawal", {
          queryLike: "%UPDATE occ.credential_withdrawals SET last_reason%",
        });
        const scanning = await queue.findWork(workKey);
        assert.equal(scanning?.state, "claimed");
        assert.equal(scanning.leaseActive, true);
        assert.ok(scanning.auditAttemptId);
        assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
        assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
        const sourceLock = await pool.connect();
        try {
          await sourceLock.query("BEGIN");
          const held = await sourceLock.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid FROM occ.credential_sources WHERE namespace_id=$1 AND id=$2 FOR UPDATE",
            [namespaceId, sourceId],
          );
          assert.equal(held.rowCount, 1);
          submitted = Promise.resolve(inject("POST", `${latePath}/withdraw`, undefined, app));
          const admission = await waitForLockWaiter(
            pool,
            scan,
            "late withdrawal waiting for the Namespace",
            { queryLike: "%FROM occ.namespaces%FOR UPDATE%" },
          );
          // A queued row lock does not reserve the Namespace. The Worker can reacquire
          // it before admission wakes up. Borrow its only connection after the scan
          // commits, then let settlement start once admission holds the Namespace.
          const nextConnection = workerPool.connect();
          try {
            await releaseScan();
            scanHeld = false;
            const inserting = await waitForLockWaiter(
              pool,
              held.rows[0]!.pid,
              "admission checking the Source foreign key",
              { queryLike: "%INSERT INTO occ.credential_withdrawals%" },
            );
            assert.equal(inserting, admission);
          } finally {
            (await nextConnection).release();
          }
          const settlement = await waitForLockWaiter(
            pool,
            admission,
            "settlement waiting for the Namespace held by admission",
            { queryLike: "%FROM occ.namespaces%FOR UPDATE%" },
          );
          const { rows } = await pool.query(
            "SELECT application_name FROM pg_stat_activity WHERE pid=$1",
            [settlement],
          );
          assert.equal(rows[0].application_name, workerPool.options.application_name);
          // A new claim after a lost lease would already see the committed withdrawal.
          const blocked = await queue.findWork(workKey);
          assert.equal(blocked?.state, "claimed");
          assert.equal(blocked.leaseActive, true);
          assert.equal(blocked.auditAttemptId, scanning.auditAttemptId);
          blockedAttemptId = blocked.auditAttemptId;
          await whileBlocked?.();
        } finally {
          await sourceLock.query("ROLLBACK").finally(() => sourceLock.release(true));
        }
      } finally {
        try {
          if (scanHeld) {
            await releaseScan();
          }
        } finally {
          await Promise.allSettled([submitted]);
        }
      }
      assert.ok(submitted);
      const response = remember(await submitted);
      assert.equal(response.statusCode, 202, response.body);
      const admitted = response.json().data;
      assert.equal(admitted.revisionId, revision.id);
      assert.equal(admitted.credentialSourceId, sourceId);
      assert.equal(admitted.state, "pending");
      assert.equal(admitted.withdrawalInProgress, true);
      assert.ok(blockedAttemptId);
      return blockedAttemptId;
    };

    await t.test(
      "Strands Box direct static + rotating OAuth Sources enforce AC-3 admission, PATCH 409, renewal guards, chat continuity, and Stop retirement",
      async (subtest) => {
        const stripeTemplate = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Box Stripe Direct API",
            mode: "static",
            destinations: [
              { host: "api.stripe.com", port: 443, path: "/v1/charges/**", method: "GET" },
              { host: "api.stripe.com", port: 443, path: "/v1/charges", method: "POST" },
            ],
          },
          201,
        );
        const stripeSource = await createStaticSource("Box Stripe Direct Static", {
          connectionTemplateId: stripeTemplate.id,
        });
        const overlapTemplate = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Box OpenAI Overlap API",
            mode: "static",
            destinations: [{ host: "api.openai.com", port: 443, path: "/v1/**", method: "GET" }],
          },
          201,
        );
        const overlapSource = await createStaticSource("Box OpenAI Overlap Static", {
          connectionTemplateId: overlapTemplate.id,
        });

        // Verified manual OAuth Template + OAuth Source for rotating credsd:// direct delivery.
        const linearIssuer = "https://oauth.linear.example";
        const linearTokenUrl = `${linearIssuer}/oauth/token`;
        const linearTemplateId = `ctp_${randomUUID()}`;
        const linearOAuthClient = await request(
          "POST",
          "/credential-clients",
          {
            namespaceId,
            kind: "oauth2",
            displayName: "Box Linear OAuth Client",
            issuer: linearIssuer,
            allowedTokenUrls: [linearTokenUrl],
            clientId: `linear-client-${randomUUID()}`,
            tokenEndpointAuthMethod: "client_secret_post",
            clientSecret: randomUUID(),
          },
          201,
        );
        await state.transact(async (unit) => {
          await unit.connectionTemplates.createConnectionTemplate({
            id: linearTemplateId,
            namespaceId,
            displayName: "Box Linear Manual OAuth",
            createdAt: new Date().toISOString(),
            current: {
              templateId: linearTemplateId,
              version: 1,
              mode: "manual",
              issuer: linearIssuer,
              authorizationUrl: `${linearIssuer}/authorize`,
              tokenUrl: linearTokenUrl,
              scopes: ["read"],
              authorizationParameters: {},
              destinations: [
                { host: "api.linear.app", port: 443, path: "/graphql", methods: ["POST"] },
              ],
              configured: true,
              useSharedCallback: false,
              createdAt: new Date().toISOString(),
            },
          });
        });
        const seedExpiresAt = Date.now() + 3_600_000;
        const linearSource = await owner.createSource(
          {
            type: "oauth2-refresh-token",
            namespaceId,
            name: "Box Linear Direct OAuth",
            connectionTemplateId: linearTemplateId,
            credentialClientId: linearOAuthClient.id,
            consent: {
              kind: "connection_template",
              version: 1,
              ownerPrincipalId: principal.id,
            },
            grant: {
              accessToken: `lin-initial-${randomUUID()}`,
              refreshToken: randomUUID(),
              expiresAt: new Date(seedExpiresAt).toISOString(),
              requestedScopes: ["read"],
              grantedScopes: ["read"],
            },
          },
          subtest.signal,
        );

        const directBoxAgent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Box Direct API Agent ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
              { sourceId: linearSource.id, environment: "LINEAR_TOKEN" },
            ],
          },
          201,
        );
        const directAgentPath = `${base}/agents/${directBoxAgent.id}`;

        // 1. Refused when only api.openai.com:443 is listed in policy.network.endpoints.
        const defaultEndpointBox = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            managed: true,
          }),
        );
        const refusedDefaultEndpoints = await inject(
          "POST",
          `${directAgentPath}/deploy`,
          {},
          defaultEndpointBox.app,
        );
        assert.equal(refusedDefaultEndpoints.statusCode, 409, refusedDefaultEndpoints.body);

        // 2. Refused when an admitted direct endpoint host is missing from policy.network.endpoints.
        const missingEndpointBox = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            managed: true,
            endpoints: [
              { host: "api.openai.com", ports: [443] },
              { host: "api.stripe.com", ports: [443] },
            ],
          }),
        );
        const refusedMissingEndpoint = await inject(
          "POST",
          `${directAgentPath}/deploy`,
          {},
          missingEndpointBox.app,
        );
        assert.equal(refusedMissingEndpoint.statusCode, 409, refusedMissingEndpoint.body);

        // 3. Refused when a direct binding overlaps the model destination prefix on api.openai.com.
        const fullEndpoints = [
          { host: "api.openai.com", ports: [443] },
          { host: "api.stripe.com", ports: [443] },
          { host: "api.linear.app", ports: [443] },
        ] as const;
        const rotatedLifetimeSec = 7200;
        let issued = 0;
        const issuer = fixtureOAuthIssuer(
          {
            issuer: linearIssuer,
            authorizationUrl: `${linearIssuer}/authorize`,
            tokenUrl: linearTokenUrl,
          },
          ["client_secret_post"],
          async () => {
            issued++;
            const accessToken = `lin-rotated-${randomUUID()}`;
            material.push(accessToken);
            return Response.json({
              access_token: accessToken,
              refresh_token: randomUUID(),
              token_type: "Bearer",
              expires_in: rotatedLifetimeSec,
              scope: "read",
            });
          },
        );
        const sharedConfig = stockBoxInstallation({
          arch: "amd64",
          providerHarness: "pod-spec",
          managed: true,
          endpoints: fullEndpoints,
        });
        const box = await mountStockBox(subtest, sharedConfig, admissionClients, issuer);
        const boxProxy = box.controller.selectedDriver("credential_proxy");
        assert.ok(boxProxy instanceof StrandsBoxCredentialProxyDriver);
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: overlapSource.id, environment: "OVERLAP_API_KEY" },
            ],
          },
          200,
          box.app,
        );
        const refusedOverlap = await inject("POST", `${directAgentPath}/deploy`, {}, box.app);
        assert.equal(refusedOverlap.statusCode, 409, refusedOverlap.body);

        // Restore valid static + rotating OAuth direct Sources and deploy end-to-end!
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
              { sourceId: linearSource.id, environment: "LINEAR_TOKEN" },
            ],
          },
          200,
          box.app,
        );
        // Deploy the direct Agent's next revision and attach its Box fixture.
        const deployDirectBox = async () => {
          const deployed = await request("POST", `${directAgentPath}/deploy`, {}, 202, box.app);
          const revision = await box.controller.transact((unit) =>
            unit.revisions.findRevision(namespaceId, directBoxAgent.id, deployed.id),
          );
          assert.ok(revision);
          const harness = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: directBoxAgent.id,
            revision,
            core,
          });
          return { revision, harness };
        };
        // A pending withdrawal keeps a first activation without Repository access waiting, so the
        // deployment ends at its convergence deadline. It must name the withdrawal and retire the
        // published Box in the same commit instead of leaving the Pod for a Stop.
        {
          const { revision: held, harness: target } = await deployDirectBox();
          assert.equal(held.repositoryCredentials, undefined);
          const compute = box.drivers.computeDriver as KubernetesComputeDriver;
          const queue = new PostgresWorkQueue(pool);
          const reconcileKey = `agent_revision:${held.id}:reconcile`;
          const waiting = subtest.mock.method(compute, "activateRevision", async () => {
            throw new ActivationPendingError(
              "CREDENTIAL_ACTIVATION_PENDING",
              "Awaiting the Box execution.",
            );
          });
          try {
            await withWorker(
              box.drivers,
              () =>
                waitUntil(
                  "the published activation to wait for the Box execution",
                  async () =>
                    (await queue.findWorkAttempt(reconcileKey, "CREDENTIAL_ACTIVATION_PENDING")) !==
                      undefined &&
                    (await request("GET", directAgentPath, undefined, 200, box.app))
                      .activeRevisionId === held.id,
                ),
              5,
            );
          } finally {
            waiting.mock.restore();
          }
          await request(
            "POST",
            `${withdrawalPath(directBoxAgent.id, stripeSource.id)}/withdraw`,
            undefined,
            202,
            box.app,
          );
          await pool.query(
            "UPDATE occ.controller_work SET available_at=clock_timestamp() WHERE idempotency_key=$1 AND state='queued'",
            [reconcileKey],
          );
          // This Worker's deadline has already passed for the waiting deployment.
          await withWorker(
            box.drivers,
            async () => {
              const failed = await waitFor("the withdrawn activation to end", async () => {
                const work = await queue.findWork(reconcileKey);
                return work?.state === "failed_permanent" || work?.state === "succeeded"
                  ? work
                  : undefined;
              });
              assert.equal(failed.state, "failed_permanent");
              assert.equal(failed.reasonCode, "CREDENTIAL_WITHDRAWN");
              await waitUntil(
                "the withdrawal-stopped Box to retire",
                async () =>
                  (await queue.findWork(repositoryRetirementWorkKey(held.id)))?.state ===
                  "succeeded",
              );
            },
            5,
            undefined,
            undefined,
            1,
          );
          const agent = await request("GET", directAgentPath, undefined, 200, box.app);
          assert.equal(agent.activeRevisionId ?? undefined, undefined);
          assert.equal(target.hasPod(), false);
          const withdrawal = await state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(namespaceId, held.id, stripeSource.id),
          );
          assert.equal(withdrawal?.state, "revoked");
          assert.equal(withdrawal.lastReason, "WITHDRAWAL_REVISION_RETIRED");
          // These rules follow the Proxy recorded on the revision. A Worker without that
          // selection refuses to start, so it never processes the revision without them.
          const unselected = await loadInstallationFile(
            subtest,
            stockBoxInstallation({ namespace: "stock-bootstrap" }),
          );
          assert.ok(unselected);
          assert.equal(unselected.credentialDeliveryRegistration, undefined);
          await assert.rejects(
            withWorker(unselected, async () => {}),
            {
              name: "ResourceStateConflictError",
              message: /Restore the recorded Credential Proxy selection/,
            },
          );
        }
        // Rotate while held. The first revision still has the original OAuth seed, so test its
        // deadline first. On a fresh revision, change only the static credential after rotation.
        // Both failures must register retirement before the Worker reports terminal failure.
        for (const failure of ["OAuth seed expiry", "static credential drift"]) {
          const { revision: held, harness: target } = await deployDirectBox();
          assert.equal(held.repositoryCredentials, undefined);
          const compute = box.drivers.computeDriver as KubernetesComputeDriver;
          const activate = compute.activateRevision.bind(compute);
          const queue = new PostgresWorkQueue(pool);
          const reconcileKey = `agent_revision:${held.id}:reconcile`;
          const retirementKey = repositoryRetirementWorkKey(held.id);
          const present = (suffix: string) =>
            target.hasObject("Secret", target.harnessName + suffix);
          const activationTime = new AsyncLocalStorage<number>();
          const now = Date.now;
          const clock = subtest.mock.method(Date, "now", () => activationTime.getStore() ?? now());
          let rotated = false;
          let rotationError: unknown;
          const hook = subtest.mock.method(
            compute,
            "activateRevision",
            async (...args: Parameters<typeof activate>) => {
              if (args[0].id !== held.id) {
                return activate(...args);
              }
              if (!rotated) {
                try {
                  const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                  assert.equal(agent.activeRevisionId, held.id);
                  assert.equal(target.hasPod(), true);
                  assert.equal(target.releaseCreates(), 0);
                  assert.equal(present("-material"), true);
                  const renewed = await request(
                    "POST",
                    `${base}/credential-sources/${linearSource.id}/rotate`,
                    undefined,
                    200,
                    box.app,
                  );
                  assert.equal(present("-refresh"), true);
                  const fresh = await compute.observeCredentialDeployment(held, subtest.signal);
                  assert.deepEqual(fresh, { state: "ready" });
                  assert.equal(target.releaseCreates(), 0);
                  if (failure === "OAuth seed expiry") {
                    const seed = target.getObject<V1Secret>(
                      "Secret",
                      `${target.harnessName}-material`,
                    );
                    assert.equal(seed?.immutable, true);
                    const encoded = seed?.data?.["material.json"];
                    assert.ok(encoded);
                    let deliveries: Array<{ sourceId: string; expiresAt?: string }>;
                    try {
                      ({ deliveries } = JSON.parse(
                        Buffer.from(encoded, "base64").toString("utf8"),
                      ));
                    } catch {
                      assert.fail("Invalid staged material (contents withheld)");
                    }
                    const token = deliveries.find(({ sourceId }) => sourceId === linearSource.id);
                    assert.equal(token?.expiresAt, new Date(seedExpiresAt).toISOString());
                    assert.ok(Date.now() < seedExpiresAt);
                    assert.ok(Date.parse(renewed.status.refresh.expiresAt) > seedExpiresAt);
                  } else {
                    const driftedStripe = `sk-stripe-drift-${randomUUID()}`;
                    material.push(driftedStripe);
                    await owner.updateSource(
                      {
                        sourceRef: {
                          kind: "credential_source",
                          namespaceId,
                          id: stripeSource.id,
                        },
                        tokenServiceInstanceId: instanceId,
                      },
                      { secret: driftedStripe },
                      subtest.signal,
                    );
                  }
                  rotated = true;
                } catch (error) {
                  rotationError = error;
                  throw error;
                }
              }
              // Only this activation sees the deadline. The queue and other revisions use wall time.
              return failure === "OAuth seed expiry"
                ? activationTime.run(seedExpiresAt, () => activate(...args))
                : activate(...args);
            },
          );
          try {
            await withWorker(
              box.drivers,
              async () => {
                const failed = await waitFor(
                  `terminal first activation after ${failure}`,
                  async () => {
                    if (rotationError) {
                      throw rotationError;
                    }
                    const work = await queue.findWork(reconcileKey);
                    return work?.state === "failed_permanent" || work?.state === "succeeded"
                      ? work
                      : undefined;
                  },
                );
                assert.equal(rotated, true);
                assert.equal(target.releaseCreates(), 0);
                assert.equal(failed.state, "failed_permanent");
                assert.equal(failed.reasonCode, "CREDENTIAL_SOURCE_VERSION_CHANGED");
                const retirement = await queue.findWork(retirementKey);
                if (!retirement) {
                  const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                  assert.fail(
                    `Missing ${retirementKey} after terminal activation failure: active=${agent.activeRevisionId === held.id}, pod=${target.hasPod()}, material=${present("-material")}, refresh=${present("-refresh")}`,
                  );
                }
                await waitUntil(
                  "published Box with a failed seed to retire",
                  async () => (await queue.findWork(retirementKey))?.state === "succeeded",
                );
                const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                assert.equal(agent.activeRevisionId ?? undefined, undefined);
                assert.equal(target.hasPod(), false);
                assert.equal(target.hasObject("Deployment", target.harnessName), false);
                assert.equal(present("-material"), false);
                assert.equal(present("-refresh"), false);
              },
              5,
            );
          } finally {
            hook.mock.restore();
            clock.mock.restore();
          }
        }

        const deployed = await request("POST", `${directAgentPath}/deploy`, {}, 202, box.app);
        const revision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, directBoxAgent.id, deployed.id),
        );
        assert.ok(revision);
        assert.deepEqual(
          revision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model", "credential_source", "credential_source"],
        );

        const harness = await attachStagedBoxKubernetesHarness(subtest, {
          box: box.drivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject,
          placedNamespace,
          agentId: directBoxAgent.id,
          revision,
          core,
        });

        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              revision.id,
              "Strands Box direct API Agent to activate",
            );
            assert.equal(
              (await request("GET", directAgentPath, undefined, 200, box.app)).activeRevisionId,
              revision.id,
            );
            const config = harness.getObject<V1ConfigMap>("ConfigMap", harness.harnessName);
            const boxToml = config?.data?.["box.toml"] ?? "";
            const policyDw = config?.data?.["policy.dw"] ?? "";
            assert.ok(boxToml.includes("[experimental-features]\nsecret-sources = true\n"));
            assert.ok(boxToml.includes("[egress.api_0]"));
            assert.ok(boxToml.includes('secret.ref = "credsd://api_0"'));
            assert.ok(boxToml.includes('secret.type = "token"'));
            assert.ok(boxToml.includes('secret.env = "STRIPE_API_KEY"'));
            assert.ok(boxToml.includes("[egress.api_1]"));
            assert.ok(boxToml.includes('secret.ref = "credsd://api_1"'));
            assert.ok(boxToml.includes('secret.env = "LINEAR_TOKEN"'));
            assert.ok(boxToml.includes('"/usr/bin/curl"'));
            assert.ok(policyDw.includes('context.input.program_path == "/usr/bin/curl"'));
          },
          5,
        );

        // 4. Static direct Source PATCH returns 409 while active (even after removing from draft!).
        const patchWhileActive = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchWhileActive.statusCode, 409, patchWhileActive.body);
        const modelOnlyDraft = {
          configurationId: codexConfiguration.id,
          credentialSources: [{ sourceId: nativeSource.id }],
        };
        await request("PATCH", directAgentPath, modelOnlyDraft, 200, box.app);
        const patchAfterDraftEdit = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchAfterDraftEdit.statusCode, 409, patchAfterDraftEdit.body);

        // Restore API ownership after the temporary Worker closed its pool.
        const startOwner = async (drivers = box.drivers) => {
          const service = await installTokenServiceDriver(
            selectedController(drivers, issuer),
            withCustody(drivers),
            state,
          );
          assert.ok(service instanceof OCCTokenServiceDriver);
          return service;
        };
        const service = await startOwner();
        const linearRef = {
          kind: "credential_source" as const,
          namespaceId,
          id: linearSource.id,
        };
        const stripeRef = {
          kind: "credential_source" as const,
          namespaceId,
          id: stripeSource.id,
        };
        const readRefreshSecret = (cluster = harness, name = cluster.harnessName) => {
          const secret = cluster.getObject<V1Secret>("Secret", `${name}-refresh`);
          const encoded = secret?.data?.["tokens.json"];
          if (!secret || !encoded) {
            return undefined;
          }
          const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as {
            tokens: Record<string, { version: string; value: string; expiresAt: string }>;
          };
          return {
            resourceVersion: secret.metadata?.resourceVersion,
            tokens: payload.tokens,
          };
        };
        const source = { sourceRef: linearRef, tokenServiceInstanceId: instanceId };
        const schedule = () =>
          state.read((view) =>
            view.oauthCredentials.findTokenCustody(namespaceId, linearSource.id),
          );
        const rotate = () => service.forceRefresh(source, subtest.signal);
        const currentVersion = () => service.currentSourceVersion(source, subtest.signal);
        // Expire the committed token just as the Proxy resolves its copy. The
        // sender must release maintenance instead of waiting on its own renewal.
        const send = boxProxy.notifyCredentialUpdated.bind(boxProxy);
        const expire = subtest.mock.method(
          boxProxy,
          "notifyCredentialUpdated",
          (...[notification, resolve, signal]: Parameters<typeof send>) =>
            send(
              notification,
              async () => {
                const now = Date.now() + rotatedLifetimeSec * 1_000 + 1;
                const clock = subtest.mock.method(Date, "now", () => now);
                try {
                  return await resolve();
                } finally {
                  clock.mock.restore();
                }
              },
              signal,
            ),
          { times: 1 },
        );
        try {
          await assert.rejects(rotate(), { name: "CredentialDeliveryFailedError" });
        } finally {
          expire.mock.restore();
        }
        assert.equal(readRefreshSecret(), undefined);
        // Only the failed lookup saw the advanced clock. The next pass can
        // still deliver the committed version without exchanging the grant.
        const priorIssues = issued;
        assert.equal((await service.maintainOAuthSources(10)).deliveryFailed, false);
        assert.equal(issued, priorIssues);
        assert.equal(readRefreshSecret()?.tokens[linearSource.id]?.version, await currentVersion());
        const versionAfterV1 = readRefreshSecret()?.resourceVersion;
        assert.ok(versionAfterV1);

        // Locate the actual Native IAM operate bindings for this deployed Agent's ServicePrincipal.
        const initialBindings = await state.read((view) =>
          view.iamPolicy.listAccessBindings(namespaceId),
        );
        const stripeOperateBinding = initialBindings.find(
          (binding) =>
            binding.subjectKind === "identity" &&
            binding.subjectId === revision.servicePrincipalId &&
            binding.resourceKind === "credential_source" &&
            binding.resourceId === stripeSource.id,
        );
        const linearOperateBinding = initialBindings.find(
          (binding) =>
            binding.subjectKind === "identity" &&
            binding.subjectId === revision.servicePrincipalId &&
            binding.resourceKind === "credential_source" &&
            binding.resourceId === linearSource.id,
        );
        assert.ok(stripeOperateBinding, "expected Native IAM binding on static direct Source");
        assert.ok(linearOperateBinding, "expected Native IAM binding on rotating direct Source");

        // Losing access to a different Source does not block this renewal.
        await request(
          "DELETE",
          `${base}/iam/access-bindings/${stripeOperateBinding.id}`,
          undefined,
          204,
          box.app,
        );
        assert.equal(
          (
            await box.controller.selectedDriver("iam").authorize({
              principalId: revision.servicePrincipalId,
              action: "operate",
              resource: stripeRef,
            })
          ).allowed,
          false,
        );
        await rotate();
        const refreshAfterUnrelatedDenial = readRefreshSecret();
        assert.equal(
          refreshAfterUnrelatedDenial?.tokens[linearSource.id]?.version,
          await currentVersion(),
        );
        assert.notEqual(refreshAfterUnrelatedDenial?.resourceVersion, versionAfterV1);

        // Deploy a second Agent with the same Installation and Source. Its
        // Kubernetes transport includes the first Box and its pinned Pod.
        const peer = await mountStockBox(subtest, sharedConfig, admissionClients, issuer);
        const peerAgent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Shared OAuth peer ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: linearSource.id, environment: "LINEAR_TOKEN" },
            ],
          },
          201,
          peer.app,
        );
        const peerPath = `${base}/agents/${peerAgent.id}`;
        const peerDeploy = await request("POST", `${peerPath}/deploy`, {}, 202, peer.app);
        const peerRevision = await state.read((view) =>
          view.revisions.findRevision(namespaceId, peerAgent.id, peerDeploy.id),
        );
        assert.ok(peerRevision);
        const both = await attachStagedBoxKubernetesHarness(subtest, {
          box: peer.drivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject,
          placedNamespace,
          agentId: peerAgent.id,
          revision: peerRevision,
          core,
          retainedObjects: harness.retainedObjects,
          retainedPods: harness.pods,
        });
        await withWorker(
          peer.drivers,
          async () => {
            await waitForReconcileWork(peerAgent.id, peerRevision.id, "the second Box to activate");
            assert.equal(
              (await request("GET", peerPath, undefined, 200, peer.app)).activeRevisionId,
              peerRevision.id,
            );
          },
          5,
        );
        const sender = await startOwner(peer.drivers);
        const peerProxy = peer.controller.selectedDriver("credential_proxy");
        assert.ok(peerProxy instanceof StrandsBoxCredentialProxyDriver);
        await request(
          "DELETE",
          `${base}/iam/access-bindings/${linearOperateBinding.id}`,
          undefined,
          204,
          box.app,
        );
        // Hold the partial failure before the sender can record it. A fresh
        // TokenService must already see work due, check the lost grant, and
        // leave the peer's successful delivery alone without another exchange.
        assert.equal((await schedule())?.due, false);
        const before = issued;
        const notify = peerProxy.notifyCredentialUpdated.bind(peerProxy);
        const paused = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const hold = subtest.mock.method(
          peerProxy,
          "notifyCredentialUpdated",
          async (...args: Parameters<typeof notify>) => {
            try {
              await notify(...args);
            } finally {
              paused.resolve();
              await resume.promise;
            }
          },
          { times: 1 },
        );
        const interrupted = assert.rejects(sender.forceRefresh(source, subtest.signal), {
          name: "CredentialDeliveryFailedError",
        });
        try {
          await Promise.race([
            paused.promise,
            interrupted.then(() => assert.fail("delivery did not start")),
          ]);
          const delivered = readRefreshSecret(both);
          assert.equal(delivered?.tokens[linearSource.id]?.version, await currentVersion());
          const retry = await startOwner(peer.drivers);
          assert.equal((await retry.maintainOAuthSources(10)).deliveryFailed, true);
          assert.equal(issued, before + 1);
          assert.deepEqual(readRefreshSecret(both), delivered);
          assert.deepEqual(
            readRefreshSecret(both, harness.harnessName),
            refreshAfterUnrelatedDenial,
          );
        } finally {
          resume.resolve();
          hold.mock.restore();
          await interrupted;
        }
        // Bind a fresh API controller as the active owner for peerProxy and exercise
        // POST /credentials/push while sibling directBoxAgent has its linearSource grant revoked.
        const peerPushController = selectedController(peer.drivers, issuer);
        await installTokenServiceDriver(peerPushController, withCustody(peer.drivers), state);
        const peerPushApp = createApp(peerPushController);
        const pushNotifications: Parameters<
          StrandsBoxCredentialProxyDriver["notifyCredentialUpdated"]
        >[0][] = [];
        const peerNotify = peerProxy.notifyCredentialUpdated.bind(peerProxy);
        const recordPush = subtest.mock.method(
          peerProxy,
          "notifyCredentialUpdated",
          async (...args: Parameters<typeof peerNotify>) => {
            pushNotifications.push(args[0]);
            return peerNotify(...args);
          },
        );
        try {
          // sources: "all" skips static nativeSource on Strands Box and scopes linearSource
          // delivery to peerAgent's active revision without failing on sibling directBoxAgent.
          const pushAll = await request(
            "POST",
            `${peerPath}/credentials/push`,
            { sources: "all" },
            200,
            peerPushApp,
          );
          assert.deepEqual(pushAll, {
            results: [{ sourceId: linearSource.id, outcome: "succeeded" }],
          });
          assert.deepEqual(pushNotifications.at(-1)?.recipient, {
            agentId: peerAgent.id,
            revisionId: peerRevision.id,
          });
          assert.deepEqual(
            readRefreshSecret(both, harness.harnessName),
            refreshAfterUnrelatedDenial,
          );
          // Explicit static Source push still reports delivery_failed on Strands Box.
          const pushStatic = await request(
            "POST",
            `${peerPath}/credentials/push`,
            { sources: [nativeSource.id] },
            200,
            peerPushApp,
          );
          assert.deepEqual(pushStatic, {
            results: [{ sourceId: nativeSource.id, outcome: "delivery_failed" }],
          });
        } finally {
          recordPush.mock.restore();
        }
        // Stop only the peer. Its fixture contains a snapshot of the original
        // Box, whose copy was unchanged throughout both delivery attempts.
        await withWorker(peer.drivers, async () => {
          await request("POST", `${peerPath}/stop`, undefined, 202, peer.app);
          assert.equal((await waitForStopWork(peerAgent.id)).state, "succeeded");
        });
        assert.equal(readRefreshSecret(both), undefined);
        assert.deepEqual(readRefreshSecret(both, harness.harnessName), refreshAfterUnrelatedDenial);
        const recovered = await startOwner();
        // Restoring the Native IAM grant on the pushed Source allows renewal to advance again.
        await request(
          "POST",
          `${base}/iam/access-bindings`,
          {
            subjectKind: "identity",
            subjectId: revision.servicePrincipalId,
            roleId: linearOperateBinding.roleId,
            resourceKind: "credential_source",
            resourceId: linearSource.id,
          },
          201,
          box.app,
        );
        assert.equal((await recovered.maintainOAuthSources(10)).deliveryFailed, false);
        assert.equal(issued, before + 1);
        assert.equal((await schedule())?.due, false);
        const refreshAfterRestore = readRefreshSecret();
        assert.equal(refreshAfterRestore?.tokens[linearSource.id]?.version, await currentVersion());
        assert.notEqual(
          refreshAfterRestore?.resourceVersion,
          refreshAfterUnrelatedDenial?.resourceVersion,
        );

        // Withdrawal blocks delivery to this Box even with the Worker offline.
        // The model is still authorized, so chat remains available.
        await request(
          "POST",
          `${base}/agents/${directBoxAgent.id}/credential-sources/${linearSource.id}/withdraw`,
          undefined,
          202,
          box.app,
        );
        await assert.rejects(rotate(), { name: "CredentialDeliveryFailedError" });
        // Even with delivery still pending, renew at the normal ten-minute
        // lead. Otherwise a healthy peer would have to wait until expiry.
        const beforeDue = issued;
        const due = Date.now() + (rotatedLifetimeSec - 9 * 60) * 1_000;
        const clock = subtest.mock.method(Date, "now", () => due);
        try {
          assert.equal((await recovered.maintainOAuthSources(10)).deliveryFailed, true);
          assert.equal(issued, beforeDue + 1);
        } finally {
          clock.mock.restore();
        }
        assert.deepEqual(readRefreshSecret(), refreshAfterRestore);
        assert.equal(
          (await box.controller.resolveAgentChat(principal.id, directBoxAgent.id, namespaceId))
            .revision?.id,
          revision.id,
          "Withdrawing a non-model direct Source must keep POST /chat unblocked",
        );

        // Restore the unrelated static Source's operate grant removed in 5(a) so active
        // maintenance below exercises the pending linearSource withdrawal rather than an IAM denial.
        await request(
          "POST",
          `${base}/iam/access-bindings`,
          {
            subjectKind: "identity",
            subjectId: revision.servicePrincipalId,
            roleId: stripeOperateBinding.roleId,
            resourceKind: "credential_source",
            resourceId: stripeSource.id,
          },
          201,
          box.app,
        );

        // 5b. While the withdrawal waits for Stop, active maintenance only reads the retained
        // deployment's status. A still-valid OAuth token or an unavailable read keeps the pending
        // withdrawal's outcome; an expired OAuth token fails the revision as the unblocked pass does.
        const maintenanceQueue = new PostgresWorkQueue(pool);
        const boxCompute = box.drivers.computeDriver as KubernetesComputeDriver;
        // Custody advanced during withdrawal. The Pod still has its previous,
        // unexpired token, so the real status read must report pending.
        assert.deepEqual(
          await withWorker(box.drivers, () =>
            boxCompute.observeCredentialDeployment(revision, subtest.signal),
          ),
          { state: "pending" },
        );
        // Numbered maintenance keys, as the Worker chains them, spaced so that a continued
        // bucket never collides with the next case.
        let maintenanceBucket = 1000;
        const enqueueMaintenance = async (maintained: Readonly<AgentRevision>) => {
          maintenanceBucket += 10;
          const key = `agent_revision:${maintained.id}:maintenance:${maintenanceBucket}`;
          await maintenanceQueue.enqueue({
            idempotencyKey: key,
            namespaceId,
            agentId: directBoxAgent.id,
            revisionId: maintained.id,
            actorId: principal.id,
          });
          return key;
        };
        const maintainBehindWithdrawal = async (
          name: string,
          observe: KubernetesComputeDriver["observeCredentialDeployment"] | undefined,
          settledCode: string | undefined,
          maintained: Readonly<AgentRevision> = revision,
          reads = true,
        ) => {
          const key = await enqueueMaintenance(maintained);
          // Without a stub the real status read runs and is only counted.
          const observed = observe
            ? subtest.mock.method(boxCompute, "observeCredentialDeployment", observe)
            : subtest.mock.method(boxCompute, "observeCredentialDeployment");
          const prepare = subtest.mock.method(boxCompute, "prepareRevision");
          try {
            const attempt = await withWorker(box.drivers, () =>
              waitFor(`maintenance ${name} behind the pending withdrawal`, async () =>
                !reads || observed.mock.callCount() > 0
                  ? maintenanceQueue.findWorkAttempt(key, settledCode)
                  : undefined,
              ),
            );
            if (settledCode !== undefined) {
              assert.equal(attempt.code, settledCode);
            }
            assert.equal(observed.mock.callCount() > 0, reads, `${name}: status read`);
            assert.ok(
              observed.mock.calls.every(({ arguments: [read] }) => read.id === maintained.id),
            );
            assert.equal(
              prepare.mock.calls.filter(({ arguments: [read] }) => read.id === maintained.id)
                .length,
              0,
              "a pending withdrawal must keep maintenance from preparing or delivering",
            );
            return {
              work: await maintenanceQueue.findWork(key),
              // Only the real read's answers; a stub that throws leaves a rejected result.
              statuses: observe
                ? []
                : await Promise.all(observed.mock.calls.map(({ result }) => result)),
            };
          } finally {
            observed.mock.restore();
            prepare.mock.restore();
            // A deferred pass would otherwise be claimed again by the next Worker.
            await pool.query(
              "UPDATE occ.controller_work SET state='succeeded', completed_at=clock_timestamp(), reason_code=$2 WHERE idempotency_key=$1 AND state NOT IN ('succeeded','failed_permanent')",
              [key, settledCode],
            );
          }
        };
        // The terminal-runtime cleanup that a failed revision registers stops its Pod and clears
        // the active pointer.
        const waitForFailedRevisionRetired = async (
          retired: Readonly<AgentRevision>,
          retiredHarness: typeof harness,
          settled: () => Promise<boolean> = async () => true,
          runWorker = withWorker,
        ) => {
          await runWorker(
            box.drivers,
            () =>
              waitUntil(`the failed Box revision ${retired.id} to retire`, async () => {
                const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                return (
                  (agent.activeRevisionId ?? undefined) === undefined &&
                  !retiredHarness.hasObject("Deployment", retiredHarness.harnessName) &&
                  (await settled())
                );
              }),
            5,
          );
          assert.equal(
            (await maintenanceQueue.findWork(repositoryRetirementWorkKey(retired.id)))?.state,
            "succeeded",
          );
        };
        // A Driver that ignores cancellation: its status stays unresolved until the test releases
        // it, so only a Worker that stops waiting at the 5-second limit can record an outcome.
        let releaseLateStatus = () => {};
        let lateStatusReleased = false;
        const lateStatus = new Promise<{ state: "failed"; code: string }>((resolve) => {
          releaseLateStatus = () => {
            lateStatusReleased = true;
            resolve({ state: "failed", code: "CREDENTIAL_SOURCE_VERSION_CHANGED" });
          };
        });
        subtest.after(releaseLateStatus);
        for (const [name, observe] of [
          ["valid-token", async () => ({ state: "pending" as const })],
          [
            "status-unavailable",
            async () => {
              throw new Error("status unavailable");
            },
          ],
          ["deadline-timeout-discards-late-failure", () => lateStatus],
        ] as const) {
          const { work } = await maintainBehindWithdrawal(
            name,
            observe,
            "CREDENTIAL_WITHDRAWAL_PENDING",
          );
          // A numbered maintenance bucket records a pending pass as failed and continues the chain.
          assert.equal(work?.reasonCode, "CREDENTIAL_WITHDRAWAL_PENDING", name);
          if (name === "deadline-timeout-discards-late-failure") {
            assert.equal(lateStatusReleased, false, "the Worker settled while the Driver waited");
            // The late failed status must leave the revision active (checked below).
            releaseLateStatus();
            await lateStatus;
          }
          assert.equal(
            (await request("GET", directAgentPath, undefined, 200, box.app)).activeRevisionId,
            revision.id,
            `${name}: the revision must stay active`,
          );
        }
        // OwnershipFailure from observeCredentialDeployment is rethrown (not swallowed into
        // CREDENTIAL_WITHDRAWAL_PENDING) while keeping the active revision running.
        {
          const { work } = await maintainBehindWithdrawal(
            "ownership-failure",
            async () => {
              throw new OwnershipFailure("Refusing unowned namespace.");
            },
            "DEPENDENCY_UNAVAILABLE",
          );
          assert.equal(work?.reasonCode, "DEPENDENCY_UNAVAILABLE");
          assert.equal(
            (await request("GET", directAgentPath, undefined, 200, box.app)).activeRevisionId,
            revision.id,
          );
        }
        // Save the draft while maintenance reports an expired credential. Hold the Agent so
        // the real PATCH owns the Namespace when failure publication reaches its locks.
        // A Repeatable Read snapshot from the heartbeat would lose the failure on that update.
        const retirementWorkerName = `retirement-${randomUUID()}`;
        const retirementKey = repositoryRetirementWorkKey(revision.id);
        const failedKey = await enqueueMaintenance(revision);
        const failurePool = settlementPool(retirementWorkerName);
        await assertCredentialFailureRetirement(subtest, {
          pool,
          compute: boxCompute,
          key: failedKey,
          revisionId: revision.id,
          makeWorker: (emit) =>
            createControllerWorker({
              pool: failurePool,
              drivers: withCustody(box.drivers),
              maxAttempts: 1,
              pollIntervalMs: 15,
              emit,
            }),
          duringRead: async (reportFailure) => {
            const isolation = await failurePool.query("SHOW default_transaction_isolation");
            assert.equal(isolation.rows[0].default_transaction_isolation, "repeatable read");
            const holder = await pool.connect();
            let saving: Promise<Awaited<ReturnType<typeof inject>>> | undefined;
            try {
              await holder.query("BEGIN");
              const held = await holder.query<{ pid: number }>(
                "SELECT pg_backend_pid() AS pid FROM occ.agents WHERE namespace_id=$1 AND id=$2 FOR UPDATE",
                [namespaceId, directBoxAgent.id],
              );
              saving = Promise.resolve(
                inject(
                  "PATCH",
                  directAgentPath,
                  {
                    configurationId: codexConfiguration.id,
                    credentialSources: [
                      { sourceId: nativeSource.id },
                      { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
                    ],
                  },
                  box.app,
                ),
              );
              void saving.catch(() => {});
              const draft = await waitForLockWaiter(
                pool,
                held.rows[0]!.pid,
                "draft holding the Namespace",
                {
                  queryLike: "%FROM occ.agents%FOR UPDATE%",
                },
              );
              reportFailure();
              const waiter = await waitForLockWaiter(
                pool,
                draft,
                "failure transaction behind the draft",
                {
                  queryLike: "%FROM occ.namespaces%FOR UPDATE%",
                },
              );
              const heartbeat = await pool.query(
                `SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid=a.pid
               WHERE a.pid=$1 AND a.application_name=$2 AND l.granted
                 AND l.relation='occ.controller_work'::regclass AND l.mode='RowExclusiveLock'`,
                [waiter, retirementWorkerName],
              );
              assert.equal(heartbeat.rowCount, 1);
            } finally {
              await holder.query("ROLLBACK").finally(() => holder.release(true));
              await Promise.allSettled([saving]);
            }
            const saved = await saving;
            assert.ok(saved);
            assert.equal(saved.statusCode, 200, saved.body);
            const agent = await state.read((view) =>
              view.agents.findAgent(namespaceId, directBoxAgent.id),
            );
            assert.equal(agent?.activeRevisionId, revision.id);
            assert.ok(
              agent.credentialSources?.some(({ sourceId }) => sourceId === stripeSource.id),
            );
          },
        });
        assert.equal(harness.hasPod(), true);

        // Restore the model-only draft before cleanup. The final scan must settle the
        // late Stripe withdrawal using the active revision even when the draft omits Stripe.
        await request("PATCH", directAgentPath, modelOnlyDraft, 200, box.app);
        const restored = await state.read((view) =>
          view.agents.findAgent(namespaceId, directBoxAgent.id),
        );
        assert.equal(restored?.activeRevisionId, revision.id);
        assert.deepEqual(
          restored.credentialSources?.map(({ sourceId }) => sourceId),
          [nativeSource.id],
        );

        const workerPool = settlementPool(retirementWorkerName);
        const withRepeatableReadWorker = async <T>(
          drivers: InstallationRuntimeDrivers,
          run: () => Promise<T>,
          maxAttempts = 1,
        ) => {
          return withWorker(
            drivers,
            async () => {
              const { rows } = await workerPool.query("SHOW default_transaction_isolation");
              assert.equal(rows[0].default_transaction_isolation, "repeatable read");
              return run();
            },
            maxAttempts,
            undefined,
            workerPool,
          );
        };
        const retire = async () => {
          // 6. Without Repository access, too, the failed revision is retired without a Stop: its Pod
          // goes, the pending withdrawal closes as retired, the active pointer is cleared, and the
          // static Source can be edited again.
          const retiredWithdrawal = () =>
            state.read((view) =>
              view.credentialSources.findCredentialWithdrawal(
                namespaceId,
                revision.id,
                linearSource.id,
              ),
            );
          await waitForFailedRevisionRetired(
            revision,
            harness,
            async () => {
              const withdrawal = await retiredWithdrawal();
              return withdrawal?.state === "revoked";
            },
            withRepeatableReadWorker,
          );
          assert.equal((await retiredWithdrawal())?.lastReason, "WITHDRAWAL_REVISION_RETIRED");
          assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
          assert.equal(harness.hasObject("Secret", `${harness.harnessName}-refresh`), false);
        };

        // Queue the real withdrawal behind the retirement scan, ahead of the pointer clear.
        // Hold its Source FK check until the settlement is waiting on admission. That puts
        // the pending row's commit after settlement takes its first snapshot.
        let blockedAttemptId: string | undefined;
        const blocker = await pool.connect();
        try {
          await blocker.query("BEGIN");
          const held = await blocker.query<{ pid: number }>(
            `SELECT pg_backend_pid() AS pid FROM occ.credential_withdrawals
             WHERE namespace_id=$1 AND revision_id=$2 AND credential_source_id=$3
               AND state='pending' FOR UPDATE`,
            [namespaceId, revision.id, linearSource.id],
          );
          assert.equal(held.rowCount, 1);
          const results = await Promise.allSettled([
            withdrawBehindRetirementScan({
              pid: held.rows[0]!.pid,
              releaseScan: () => blocker.query("ROLLBACK"),
              revision,
              sourceId: stripeSource.id,
              app: box.app,
              harness,
              workerPool,
              workKey: retirementKey,
            }).then((attemptId) => {
              blockedAttemptId = attemptId;
            }),
            retire(),
          ]);
          for (const result of results) {
            if (result.status === "rejected") {
              throw result.reason;
            }
          }
        } finally {
          blocker.release(true);
        }

        const completed = await maintenanceQueue.findWork(retirementKey);
        assert.equal(completed?.state, "succeeded");
        assert.ok(blockedAttemptId);
        assert.equal(completed.auditAttemptId, blockedAttemptId);

        const readLate = () =>
          state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(
              namespaceId,
              revision.id,
              stripeSource.id,
            ),
          );
        assert.equal(
          (await readLate())?.state,
          "revoked",
          "the blocked retirement claim must settle the withdrawal before clearing the pointer",
        );

        // Drain the late work, then check its final state and audit.
        await withWorker(box.drivers, () =>
          waitUntil("no outstanding withdrawal for the retired revision", () =>
            state.read(async (view) => {
              return !(await view.operations.hasOutstandingCredentialWithdrawalWork(
                namespaceId,
                revision.id,
              ));
            }),
          ),
        );
        const late = await readLate();
        assert.ok(late);
        const latest = await pool.query<{ id: string; state: string; reason_code: string | null }>(
          `SELECT idempotency_key AS id, state, reason_code FROM occ.controller_work
           WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3
             AND agent_target='credentials_withdrawn' ORDER BY created_at DESC LIMIT 1`,
          [namespaceId, directBoxAgent.id, revision.id],
        );
        const audit = await pool.query<{ outcome: string; reason: string }>(
          `SELECT outcome, details->>'reasonCode' AS reason FROM occ.audit_events
           WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw'
             AND details->>'revisionId'=$3 AND details->'credentialSourceIds' ? $4`,
          [namespaceId, directBoxAgent.id, revision.id, stripeSource.id],
        );
        assert.deepEqual(
          {
            state: late.state,
            reason: late.lastReason,
            completed: late.completedAt !== undefined,
            work: latest.rows[0]?.state,
            workReason: latest.rows[0]?.reason_code,
            audit: audit.rows,
          },
          {
            state: "revoked",
            reason: "WITHDRAWAL_REVISION_RETIRED",
            completed: true,
            work: "succeeded",
            workReason: "RECONCILE_SUCCEEDED",
            audit: [{ outcome: "success", reason: "WITHDRAWAL_REVISION_RETIRED" }],
          },
          "confirmed retirement must close a withdrawal admitted after the first scan",
        );
        const patchAfterRetirement = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-after-retirement-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchAfterRetirement.statusCode, 200, patchAfterRetirement.body);

        // 6b. The unblocked pass, no withdrawal involved: a retained Box credential that failed
        // (as Compute reports an expired OAuth token) retires the revision the same way, and the
        // Agent deploys again without a Stop.
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
            ],
          },
          200,
          box.app,
        );
        const { revision: unblockedRevision, harness: unblockedHarness } = await deployDirectBox();
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              unblockedRevision.id,
              "Strands Box unblocked Agent to activate",
            );
          },
          5,
        );
        const unblockedKey = await enqueueMaintenance(unblockedRevision);
        const failedPreparation = subtest.mock.method(boxCompute, "prepareRevision", async () => {
          throw new CredentialDeploymentFailedError("CREDENTIAL_SOURCE_VERSION_CHANGED");
        });
        try {
          await withWorker(box.drivers, () =>
            waitFor("the unblocked maintenance pass to fail", () =>
              maintenanceQueue.findWorkAttempt(unblockedKey, "CREDENTIAL_SOURCE_VERSION_CHANGED"),
            ),
          );
        } finally {
          failedPreparation.mock.restore();
        }
        assert.equal((await maintenanceQueue.findWork(unblockedKey))?.state, "failed_permanent");
        await waitForFailedRevisionRetired(unblockedRevision, unblockedHarness);

        // 7. A static-only revision behind a pending withdrawal: the real status read answers
        // without an expiry, and the pass keeps the pending withdrawal's outcome.
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
            ],
          },
          200,
          box.app,
        );
        const { revision: staticRevision, harness: staticHarness } = await deployDirectBox();
        assert.deepEqual(
          staticRevision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model", "credential_source"],
        );
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              staticRevision.id,
              "Strands Box static-only Agent to activate",
            );
          },
          5,
        );
        await request(
          "POST",
          `${base}/agents/${directBoxAgent.id}/credential-sources/${stripeSource.id}/withdraw`,
          undefined,
          202,
          box.app,
        );
        const staticOnly = await maintainBehindWithdrawal(
          "static-only",
          undefined,
          "CREDENTIAL_WITHDRAWAL_PENDING",
          staticRevision,
        );
        assert.ok(
          staticOnly.statuses.every((status) => status !== undefined && status.state !== "failed"),
        );
        assert.equal(staticOnly.work?.reasonCode, "CREDENTIAL_WITHDRAWAL_PENDING");
        assert.equal(
          (await request("GET", directAgentPath, undefined, 200, box.app)).activeRevisionId,
          staticRevision.id,
          "a static-only revision must stay active behind its pending withdrawal",
        );
        await withWorker(
          box.drivers,
          async () => {
            await request("POST", `${directAgentPath}/stop`, undefined, 202, box.app);
            const stopped = await waitForStopWork(
              directBoxAgent.id,
              "Strands Box static-only Agent to stop",
            );
            assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
          },
          5,
        );
        assert.equal(staticHarness.hasObject("Deployment", staticHarness.harnessName), false);

        // 8. A revision whose only staged Source is the model never reads the status, even one
        // that would report an expiry: its withdrawal keeps its own path.
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [{ sourceId: nativeSource.id }],
          },
          200,
          box.app,
        );
        const { revision: modelRevision, harness: modelHarness } = await deployDirectBox();
        assert.deepEqual(
          modelRevision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model"],
        );
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              modelRevision.id,
              "Strands Box model-only Agent to activate",
            );
          },
          5,
        );
        await request(
          "POST",
          `${base}/agents/${directBoxAgent.id}/credential-sources/${nativeSource.id}/withdraw`,
          undefined,
          202,
          box.app,
        );
        const modelOnly = await maintainBehindWithdrawal(
          "model-only",
          async () => ({ state: "failed" as const, code: "CREDENTIAL_SOURCE_VERSION_CHANGED" }),
          undefined,
          modelRevision,
          false,
        );
        assert.notEqual(modelOnly.work?.reasonCode, "CREDENTIAL_SOURCE_VERSION_CHANGED");
        await withWorker(
          box.drivers,
          async () => {
            await request("POST", `${directAgentPath}/stop`, undefined, 202, box.app);
            const stopped = await waitForStopWork(
              directBoxAgent.id,
              "Strands Box model-only Agent to stop",
            );
            assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
          },
          5,
        );
        assert.equal(modelHarness.hasObject("Deployment", modelHarness.harnessName), false);
      },
    );

    await t.test(
      "explicit Stop settles a withdrawal admitted after the first Box scan",
      async (subtest) => {
        // A single revision leaves no predecessor teardown between this scan and Stop's finalizer.
        const model = await createStaticSource("Stop model", {
          config: { provider_preset: "openai" },
        });
        const template = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Stop direct source",
            mode: "static",
            destinations: [
              { host: "api.stripe.com", port: 443, path: "/v1/charges", method: "POST" },
            ],
          },
          201,
        );
        const direct = await createStaticSource("Stop direct", {
          connectionTemplateId: template.id,
        });
        const agent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Box explicit Stop ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: model.id },
            credentialSources: [
              { sourceId: model.id },
              { sourceId: direct.id, environment: "STRIPE_API_KEY" },
            ],
          },
          201,
        );
        const path = `${base}/agents/${agent.id}`;
        const box = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            providerHarness: "pod-spec",
            managed: true,
            endpoints: [
              { host: "api.openai.com", ports: [443] },
              { host: "api.stripe.com", ports: [443] },
            ],
          }),
        );
        const deployed = await request("POST", `${path}/deploy`, {}, 202, box.app);
        const revision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, agent.id, deployed.id),
        );
        assert.ok(revision);
        assert.equal(revision.egressPlan, undefined);
        const harness = await attachStagedBoxKubernetesHarness(subtest, {
          box: box.drivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject,
          placedNamespace,
          agentId: agent.id,
          revision,
          core,
        });
        const read = (id: string) =>
          state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(namespaceId, revision.id, id),
          );
        const drained = () =>
          state.read(
            async (view) =>
              !(await view.operations.hasOutstandingCredentialWithdrawalWork(
                namespaceId,
                revision.id,
              )),
          );
        const queue = new PostgresWorkQueue(pool);
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(agent.id, revision.id, "explicit Stop fixture to activate");
          },
          5,
        );
        await withWorker(box.drivers, async () => {
          await request(
            "POST",
            `${withdrawalPath(agent.id, direct.id)}/withdraw`,
            undefined,
            202,
            box.app,
          );
          await waitUntil("the first withdrawal to settle pending", drained);
          assert.equal(
            (await read(direct.id))?.lastReason,
            "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
          );
        });
        await request(
          "POST",
          `${path}/stop?expectedActiveRevisionId=${revision.id}`,
          undefined,
          202,
          box.app,
        );
        const stop = await pool.query<{ id: string }>(
          "SELECT idempotency_key AS id FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped'",
          [namespaceId, agent.id],
        );
        assert.equal(stop.rowCount, 1);
        const key = stop.rows[0]!.id;
        const workerPool = settlementPool(`explicit-stop-${randomUUID()}`);
        const blocker = await pool.connect();
        try {
          await blocker.query("BEGIN");
          const locked = await blocker.query<{ pid: number }>(
            `SELECT pg_backend_pid() AS pid FROM occ.credential_withdrawals
           WHERE namespace_id=$1 AND revision_id=$2 AND credential_source_id=$3 AND state='pending' FOR UPDATE`,
            [namespaceId, revision.id, direct.id],
          );
          assert.equal(locked.rowCount, 1);
          const scanPid = locked.rows[0]!.pid;
          await withWorker(
            box.drivers,
            async () => {
              try {
                const { rows } = await workerPool.query("SHOW default_transaction_isolation");
                assert.equal(rows[0].default_transaction_isolation, "repeatable read");
                const blockedAttemptId = await withdrawBehindRetirementScan({
                  pid: scanPid,
                  releaseScan: () => blocker.query("ROLLBACK"),
                  revision,
                  sourceId: model.id,
                  app: box.app,
                  harness,
                  workerPool,
                  workKey: key,
                  whileBlocked: async () => {
                    assert.equal((await read(direct.id))?.state, "revoked");
                    assert.equal(await read(model.id), undefined);
                    const before = await state.read((view) =>
                      view.agents.findAgent(namespaceId, agent.id),
                    );
                    assert.equal(before?.status, "active");
                    assert.equal(before.desiredRuntimeState, "stopped");
                    assert.equal(before.activeRevisionId, revision.id);
                  },
                });
                const stopped = await waitForStopWork(agent.id);
                assert.equal(stopped.id, key);
                assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
                assert.equal((await queue.findWork(key))?.auditAttemptId, blockedAttemptId);
                const after = await request("GET", path, undefined, 200, box.app);
                assert.equal(after.activeRevisionId ?? undefined, undefined);
                const late = await read(model.id);
                assert.equal(
                  late?.state,
                  "revoked",
                  "explicit Stop must close the late withdrawal before clearing the active pointer",
                );
                assert.equal(late.lastReason, "WITHDRAWAL_REVISION_RETIRED");
                assert.ok(late.completedAt);
                await waitUntil("late withdrawal work to finish", drained);
                const audit = await pool.query(
                  `SELECT outcome, details->>'reasonCode' AS reason FROM occ.audit_events
           WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw'
             AND details->>'revisionId'=$3 AND details->'credentialSourceIds' ? $4`,
                  [namespaceId, agent.id, revision.id, model.id],
                );
                assert.deepEqual(audit.rows, [
                  { outcome: "success", reason: "WITHDRAWAL_REVISION_RETIRED" },
                ]);
                const latest = await pool.query(
                  `SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2
           AND revision_id=$3 AND agent_target='credentials_withdrawn' ORDER BY created_at DESC LIMIT 1`,
                  [namespaceId, agent.id, revision.id],
                );
                assert.deepEqual(latest.rows[0], {
                  state: "succeeded",
                  reason_code: "RECONCILE_SUCCEEDED",
                });
              } finally {
                await blocker.query("ROLLBACK");
              }
            },
            1,
            undefined,
            workerPool,
          );
        } finally {
          blocker.release(true);
        }
      },
    );

    await t.test(
      "Strands Box recovery retires immediately on configureDeployment drift",
      async (subtest) => {
        const model = await createStaticSource("Recovery drift model", {
          config: { provider_preset: "openai" },
        });
        const template = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Recovery drift direct source",
            mode: "static",
            destinations: [
              { host: "api.stripe.com", port: 443, path: "/v1/charges", method: "POST" },
            ],
          },
          201,
        );
        const direct = await createStaticSource("Recovery drift direct", {
          connectionTemplateId: template.id,
        });
        const agent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Box recovery drift ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: model.id },
            credentialSources: [
              { sourceId: model.id },
              { sourceId: direct.id, environment: "STRIPE_API_KEY" },
            ],
          },
          201,
        );
        const path = `${base}/agents/${agent.id}`;
        const box = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            providerHarness: "pod-spec",
            managed: true,
            endpoints: [
              { host: "api.openai.com", ports: [443] },
              { host: "api.stripe.com", ports: [443] },
            ],
          }),
        );
        const deployed = await request("POST", `${path}/deploy`, {}, 202, box.app);
        const revision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, agent.id, deployed.id),
        );
        assert.ok(revision);
        const harness = await attachStagedBoxKubernetesHarness(subtest, {
          box: box.drivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject,
          placedNamespace,
          agentId: agent.id,
          revision,
          core,
        });
        const compute = box.drivers.computeDriver as KubernetesComputeDriver;
        const queue = new PostgresWorkQueue(pool);
        const reconcileKey = `agent_revision:${revision.id}:reconcile`;
        const retirementKey = repositoryRetirementWorkKey(revision.id);
        // Pause activation after publication so the next reconcile pass enters
        // repairActiveRevision(existingHarnessOnly=false) -> prepareRevision -> configureDeployment.
        const waiting = subtest.mock.method(compute, "activateRevision", async () => {
          throw new ActivationPendingError(
            "CREDENTIAL_ACTIVATION_PENDING",
            "Awaiting Box release.",
          );
        });
        try {
          await withWorker(
            box.drivers,
            () =>
              waitUntil(
                "published revision to defer activation",
                async () =>
                  (await queue.findWorkAttempt(reconcileKey, "CREDENTIAL_ACTIVATION_PENDING")) !==
                    undefined &&
                  (await request("GET", path, undefined, 200, box.app)).activeRevisionId ===
                    revision.id,
              ),
            5,
          );
        } finally {
          waiting.mock.restore();
        }
        const driftedSecret = `sk-recovery-drift-${randomUUID()}`;
        material.push(driftedSecret);
        await owner.updateSource(
          {
            sourceRef: { kind: "credential_source", namespaceId, id: direct.id },
            tokenServiceInstanceId: instanceId,
          },
          { secret: driftedSecret },
          subtest.signal,
        );
        await pool.query(
          "UPDATE occ.controller_work SET available_at=clock_timestamp() WHERE idempotency_key=$1 AND state='queued'",
          [reconcileKey],
        );
        // Normal convergence timeout: configureDeployment must throw CredentialDeploymentFailedError
        // so repairActiveRevision retires immediately instead of looping until convergence deadline.
        await withWorker(
          box.drivers,
          async () => {
            const failed = await waitFor("immediate recovery credential failure", async () => {
              const work = await queue.findWork(reconcileKey);
              return work?.state === "failed_permanent" || work?.state === "succeeded"
                ? work
                : undefined;
            });
            assert.equal(failed.state, "failed_permanent");
            assert.equal(failed.reasonCode, "CREDENTIAL_SOURCE_VERSION_CHANGED");
            assert.equal(harness.releaseCreates(), 0);
            await waitUntil(
              "recovery-failed Box to retire",
              async () => (await queue.findWork(retirementKey))?.state === "succeeded",
            );
          },
          5,
        );
        const after = await request("GET", path, undefined, 200, box.app);
        assert.equal(after.activeRevisionId ?? undefined, undefined);
        assert.equal(harness.hasPod(), false);
        assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
        assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
      },
    );

    await t.test(
      "unpublished companion candidate withdrawal retires held Pod and settles withdrawal before and at deadline without disturbing active R1",
      async (subtest) => {
        const model = await createStaticSource("Companion model", {
          config: { provider_preset: "openai" },
        });
        const template = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Companion direct source",
            mode: "static",
            destinations: [
              { host: "api.stripe.com", port: 443, path: "/v1/charges", method: "POST" },
            ],
          },
          201,
        );
        const direct = await createStaticSource("Companion direct", {
          connectionTemplateId: template.id,
        });
        const queue = new PostgresWorkQueue(pool);

        const setupCompanionCandidate = async (label: string) => {
          const agent = await request(
            "POST",
            `${base}/agents`,
            {
              name: `Box companion candidate ${label} ${randomUUID()}`,
              configurationId: codexConfiguration.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: model.id },
              credentialSources: [
                { sourceId: model.id },
                { sourceId: direct.id, environment: "STRIPE_API_KEY" },
              ],
            },
            201,
          );
          const path = `${base}/agents/${agent.id}`;
          const box = await mountStockBox(
            subtest,
            stockBoxInstallation({
              arch: "amd64",
              providerHarness: "pod-spec",
              managed: true,
              endpoints: [
                { host: "api.openai.com", ports: [443] },
                { host: "api.stripe.com", ports: [443] },
              ],
            }),
          );
          // Admit R1 and successor candidate R2 before activation, then mark R1 active so R2
          // runs as an unpublished companion candidate alongside active R1.
          const deployedR1 = await request("POST", `${path}/deploy`, {}, 202, box.app);
          const deployedR2 = await request("POST", `${path}/deploy`, {}, 202, box.app);
          const [r1, r2] = await box.controller.transact(async (unit) => [
            await unit.revisions.findRevision(namespaceId, agent.id, deployedR1.id),
            await unit.revisions.findRevision(namespaceId, agent.id, deployedR2.id),
          ]);
          assert.ok(r1 && r2);
          await deferReconcileWork(r1);
          await activateRevisionDirectly(r1);
          const harness = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: agent.id,
            revision: r2,
            core,
          });
          const compute = box.drivers.computeDriver as KubernetesComputeDriver;
          const reconcileKey = `agent_revision:${r2.id}:reconcile`;
          const prepare = compute.prepareRevision.bind(compute);
          const hold = subtest.mock.method(
            compute,
            "prepareRevision",
            async (...args: Parameters<typeof prepare>) => {
              const observation = await prepare(...args);
              if (args[0].id === r2.id) {
                return {
                  ...observation,
                  ready: false,
                  preparedForCredentialActivation: undefined,
                  pendingReason: "CREDENTIAL_ACTIVATION_PENDING",
                };
              }
              return observation;
            },
          );
          try {
            await withWorker(
              box.drivers,
              () =>
                waitUntil(
                  `unpublished candidate (${label}) to stage held Pod and material Secret`,
                  async () =>
                    harness.hasPod() &&
                    harness.hasObject("Secret", `${harness.harnessName}-material`) &&
                    (await queue.findWorkAttempt(reconcileKey, "CREDENTIAL_ACTIVATION_PENDING")) !==
                      undefined,
                ),
              5,
            );
          } finally {
            hold.mock.restore();
          }
          assert.equal(
            (await request("GET", path, undefined, 200, box.app)).activeRevisionId,
            r1.id,
          );
          return { agent, path, box, compute, r1, r2, harness, reconcileKey };
        };

        // Case A: Withdrawal pending on unpublished companion candidate R2 before deadline.
        {
          const { agent, path, box, r1, r2, harness, reconcileKey } =
            await setupCompanionCandidate("before-deadline");
          await request(
            "POST",
            `${withdrawalPath(agent.id, direct.id)}/withdraw`,
            undefined,
            202,
            box.app,
          );
          await pool.query(
            "UPDATE occ.controller_work SET available_at=clock_timestamp() WHERE idempotency_key=$1 AND state='queued'",
            [reconcileKey],
          );
          await withWorker(
            box.drivers,
            async () => {
              const failed = await waitFor("unpublished candidate to fail withdrawn", async () => {
                const work = await queue.findWork(reconcileKey);
                return work?.state === "failed_permanent" || work?.state === "succeeded"
                  ? work
                  : undefined;
              });
              assert.equal(failed.state, "failed_permanent");
              assert.equal(failed.reasonCode, "CREDENTIAL_WITHDRAWN");
            },
            5,
          );
          assert.equal(
            (await request("GET", path, undefined, 200, box.app)).activeRevisionId,
            r1.id,
          );
          assert.equal(harness.hasPod(), false);
          assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
          assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
          const settled = await state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(namespaceId, r2.id, direct.id),
          );
          assert.equal(settled?.state, "revoked");
          assert.equal(settled.lastReason, "WITHDRAWAL_REVISION_RETIRED");
        }

        // Case B: Withdrawal commits concurrently on unpublished companion candidate R2's
        // convergence-deadline pass (expired === true).
        {
          const { agent, path, box, compute, r1, r2, harness, reconcileKey } =
            await setupCompanionCandidate("at-deadline");
          const retirementKey = repositoryRetirementWorkKey(r2.id);
          const prepare = compute.prepareRevision.bind(compute);
          let withdrewDuringPass = false;
          const raceHook = subtest.mock.method(
            compute,
            "prepareRevision",
            async (...args: Parameters<typeof prepare>) => {
              if (args[0].id === r2.id && !withdrewDuringPass) {
                await request(
                  "POST",
                  `${withdrawalPath(agent.id, direct.id)}/withdraw`,
                  undefined,
                  202,
                  box.app,
                );
                withdrewDuringPass = true;
                return {
                  namespaceId,
                  agentId: agent.id,
                  revisionId: r2.id,
                  ready: false,
                  pendingReason: "CREDENTIAL_ACTIVATION_PENDING",
                };
              }
              return prepare(...args);
            },
          );
          try {
            await pool.query(
              "UPDATE occ.controller_work SET available_at=clock_timestamp() WHERE idempotency_key=$1 AND state='queued'",
              [reconcileKey],
            );
            // convergenceTimeoutMs = 1 triggers expired === true on R2's pass.
            await withWorker(
              box.drivers,
              async () => {
                const failed = await waitFor(
                  "unpublished candidate to fail withdrawn at deadline",
                  async () => {
                    const work = await queue.findWork(reconcileKey);
                    return work?.state === "failed_permanent" || work?.state === "succeeded"
                      ? work
                      : undefined;
                  },
                );
                assert.equal(withdrewDuringPass, true);
                assert.equal(failed.state, "failed_permanent");
                assert.equal(failed.reasonCode, "CREDENTIAL_WITHDRAWN");
                await waitUntil(
                  "deadline-withdrawn unpublished candidate to retire",
                  async () => (await queue.findWork(retirementKey))?.state === "succeeded",
                );
              },
              5,
              undefined,
              undefined,
              1,
            );
          } finally {
            raceHook.mock.restore();
          }
          assert.equal(
            (await request("GET", path, undefined, 200, box.app)).activeRevisionId,
            r1.id,
          );
          assert.equal(harness.hasPod(), false);
          assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
          assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
          const settled = await state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(namespaceId, r2.id, direct.id),
          );
          assert.equal(settled?.state, "revoked");
          assert.equal(settled.lastReason, "WITHDRAWAL_REVISION_RETIRED");
        }
      },
    );

    await t.test(
      "explicit Stop settles late withdrawals on companion revisions and successor activation settles late withdrawals on retired predecessors",
      async (subtest) => {
        const makeDirectTemplate = async (displayName: string) =>
          request(
            "POST",
            "/connection-templates",
            {
              namespaceId,
              displayName,
              mode: "static",
              destinations: [
                { host: "api.stripe.com", port: 443, path: "/v1/charges", method: "POST" },
              ],
            },
            201,
          );

        // Part A: Explicit Stop settles late withdrawal on BOTH active R2 and companion R1.
        {
          const model = await createStaticSource("Stop companion model", {
            config: { provider_preset: "openai" },
          });
          const template = await makeDirectTemplate("Stop companion direct");
          const direct = await createStaticSource("Stop companion direct", {
            connectionTemplateId: template.id,
          });
          const agent = await request(
            "POST",
            `${base}/agents`,
            {
              name: `Box stop companion ${randomUUID()}`,
              configurationId: codexConfiguration.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: model.id },
              credentialSources: [
                { sourceId: model.id },
                { sourceId: direct.id, environment: "STRIPE_API_KEY" },
              ],
            },
            201,
          );
          const path = `${base}/agents/${agent.id}`;
          const box = await mountStockBox(
            subtest,
            stockBoxInstallation({
              arch: "amd64",
              providerHarness: "pod-spec",
              managed: true,
              endpoints: [
                { host: "api.openai.com", ports: [443] },
                { host: "api.stripe.com", ports: [443] },
              ],
            }),
          );
          const deployedR1 = await request("POST", `${path}/deploy`, {}, 202, box.app);
          const deployedR2 = await request("POST", `${path}/deploy`, {}, 202, box.app);
          const [r1, r2] = await box.controller.transact(async (unit) => [
            await unit.revisions.findRevision(namespaceId, agent.id, deployedR1.id),
            await unit.revisions.findRevision(namespaceId, agent.id, deployedR2.id),
          ]);
          assert.ok(r1 && r2);
          const harnessR1 = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: agent.id,
            revision: r1,
            core,
          });
          await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: agent.id,
            revision: r2,
            core,
          });
          const compute = box.drivers.computeDriver as KubernetesComputeDriver;
          const queue = new PostgresWorkQueue(pool);
          const r2Key = `agent_revision:${r2.id}:reconcile`;
          const holdActivate = subtest.mock.method(compute, "activateRevision", async () => {
            throw new ActivationPendingError(
              "CREDENTIAL_ACTIVATION_PENDING",
              "Hold R2 after publication.",
            );
          });
          try {
            await withWorker(
              box.drivers,
              () =>
                waitUntil(
                  "R2 to publish while keeping R1 as companion",
                  async () =>
                    (await queue.findWorkAttempt(r2Key, "CREDENTIAL_ACTIVATION_PENDING")) !==
                      undefined &&
                    (await request("GET", path, undefined, 200, box.app)).activeRevisionId ===
                      r2.id,
                ),
              5,
            );
          } finally {
            holdActivate.mock.restore();
          }
          // Withdraw direct via API: records pending rows on BOTH active R2 and companion R1.
          await withWorker(box.drivers, async () => {
            await request(
              "POST",
              `${withdrawalPath(agent.id, direct.id)}/withdraw`,
              undefined,
              202,
              box.app,
            );
            await waitUntil(
              "companion direct withdrawals to settle pending",
              async () =>
                !(await state.read((view) =>
                  view.operations.hasOutstandingCredentialWithdrawalWork(namespaceId, r1.id),
                )) &&
                !(await state.read((view) =>
                  view.operations.hasOutstandingCredentialWithdrawalWork(namespaceId, r2.id),
                )),
            );
          });
          const read = (revisionId: string, sourceId: string) =>
            state.read((view) =>
              view.credentialSources.findCredentialWithdrawal(namespaceId, revisionId, sourceId),
            );
          assert.equal((await read(r1.id, direct.id))?.state, "pending");
          assert.equal((await read(r2.id, direct.id))?.state, "pending");
          // Hold R2's reconcile work so Stop runs cleanly as the active claim.
          await pool.query(
            "UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour' WHERE idempotency_key=$1 AND state='queued'",
            [r2Key],
          );
          await request("POST", `${path}/stop`, undefined, 202, box.app);
          const stop = await pool.query<{ id: string }>(
            "SELECT idempotency_key AS id FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped'",
            [namespaceId, agent.id],
          );
          assert.equal(stop.rowCount, 1);
          const stopKey = stop.rows[0]!.id;
          const workerPool = settlementPool(`stop-companion-${randomUUID()}`);
          const blocker = await pool.connect();
          try {
            await blocker.query("BEGIN");
            // Stop processes cleanup in [active R2, companion R1] order; blocking R1's scan
            // holds right before finalizeAgentStop acquires the Namespace lock.
            const locked = await blocker.query<{ pid: number }>(
              `SELECT pg_backend_pid() AS pid FROM occ.credential_withdrawals
               WHERE namespace_id=$1 AND revision_id=$2 AND credential_source_id=$3 AND state='pending' FOR UPDATE`,
              [namespaceId, r1.id, direct.id],
            );
            assert.equal(locked.rowCount, 1);
            await withWorker(
              box.drivers,
              async () => {
                try {
                  await withdrawBehindRetirementScan({
                    pid: locked.rows[0]!.pid,
                    releaseScan: () => blocker.query("ROLLBACK"),
                    revision: r2,
                    sourceId: model.id,
                    app: box.app,
                    harness: harnessR1,
                    workerPool,
                    workKey: stopKey,
                  });
                  const stopped = await waitForStopWork(agent.id);
                  assert.equal(stopped.id, stopKey);
                  assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
                  const after = await request("GET", path, undefined, 200, box.app);
                  assert.equal(after.activeRevisionId ?? undefined, undefined);
                  for (const rev of [r1, r2]) {
                    const late = await read(rev.id, model.id);
                    assert.equal(
                      late?.state,
                      "revoked",
                      `explicit Stop must settle late withdrawal on revision ${rev.id}`,
                    );
                    assert.equal(late.lastReason, "WITHDRAWAL_REVISION_RETIRED");
                  }
                } finally {
                  await blocker.query("ROLLBACK");
                }
              },
              1,
              undefined,
              workerPool,
            );
          } finally {
            blocker.release(true);
          }
        }

        // Part B: completeActivatedRevision settles a late withdrawal recorded on retired predecessor R1.
        {
          const model = await createStaticSource("Predecessor settle model", {
            config: { provider_preset: "openai" },
          });
          const template = await makeDirectTemplate("Predecessor settle direct");
          const direct = await createStaticSource("Predecessor settle direct", {
            connectionTemplateId: template.id,
          });
          const agent = await request(
            "POST",
            `${base}/agents`,
            {
              name: `Box predecessor settle ${randomUUID()}`,
              configurationId: codexConfiguration.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: model.id },
              credentialSources: [
                { sourceId: model.id },
                { sourceId: direct.id, environment: "STRIPE_API_KEY" },
              ],
            },
            201,
          );
          const path = `${base}/agents/${agent.id}`;
          const box = await mountStockBox(
            subtest,
            stockBoxInstallation({
              arch: "amd64",
              providerHarness: "pod-spec",
              managed: true,
              endpoints: [
                { host: "api.openai.com", ports: [443] },
                { host: "api.stripe.com", ports: [443] },
              ],
            }),
          );
          // Admit R1 (model + direct), keep unpublished, then update draft to model-only and admit R2.
          const deployedR1 = await request("POST", `${path}/deploy`, {}, 202, box.app);
          await request(
            "PATCH",
            path,
            {
              configurationId: codexConfiguration.id,
              harnessAuth: { method: "credential_source", sourceId: model.id },
              credentialSources: [{ sourceId: model.id }],
            },
            200,
            box.app,
          );
          const deployedR2 = await request("POST", `${path}/deploy`, {}, 202, box.app);
          const [r1, r2] = await box.controller.transact(async (unit) => [
            await unit.revisions.findRevision(namespaceId, agent.id, deployedR1.id),
            await unit.revisions.findRevision(namespaceId, agent.id, deployedR2.id),
          ]);
          assert.ok(r1 && r2);
          const harnessR1 = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: agent.id,
            revision: r1,
            core,
          });
          await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: agent.id,
            revision: r2,
            core,
          });
          // Mark R1 delayed so only R2 runs; seed and lock R1's pending withdrawal inside
          // compute.retireRevision(R1) (called only by retireEarlierRevisions right before
          // completeActivatedRevision, after stopPredecessors and activateRevision have finished).
          await pool.query(
            "UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour' WHERE idempotency_key=$1 AND state='queued'",
            [`agent_revision:${r1.id}:reconcile`],
          );
          const compute = box.drivers.computeDriver as KubernetesComputeDriver;
          const r2Key = `agent_revision:${r2.id}:reconcile`;
          const workerPool = settlementPool(`activate-predecessor-${randomUUID()}`);
          const blocker = await pool.connect();
          const scanReady = Promise.withResolvers<number>();
          const retireOriginal = compute.retireRevision.bind(compute);
          const retireHook = subtest.mock.method(
            compute,
            "retireRevision",
            async (...args: Parameters<typeof retireOriginal>) => {
              await retireOriginal(...args);
              if (args[0].id === r1.id) {
                await state.transact((unit) =>
                  unit.credentialSources.requestCredentialWithdrawal({
                    namespaceId,
                    agentId: agent.id,
                    revisionId: r1.id,
                    credentialSourceId: direct.id,
                    state: "pending",
                    requestedBy: principal.id,
                    requestedAt: new Date().toISOString(),
                  }),
                );
                await blocker.query("BEGIN");
                const locked = await blocker.query<{ pid: number }>(
                  `SELECT pg_backend_pid() AS pid FROM occ.credential_withdrawals
                   WHERE namespace_id=$1 AND revision_id=$2 AND credential_source_id=$3 AND state='pending' FOR UPDATE`,
                  [namespaceId, r1.id, direct.id],
                );
                assert.equal(locked.rowCount, 1);
                scanReady.resolve(locked.rows[0]!.pid);
              }
            },
          );
          try {
            await withWorker(
              box.drivers,
              async () => {
                try {
                  const scanPid = await scanReady.promise;
                  // While R2 is active and its reconcile work is still claimed, POST /withdraw
                  // for model records pending rows on BOTH R2 and retired predecessor R1.
                  await withdrawBehindRetirementScan({
                    pid: scanPid,
                    releaseScan: () => blocker.query("ROLLBACK"),
                    revision: r2,
                    sourceId: model.id,
                    app: box.app,
                    harness: harnessR1,
                    workerPool,
                    workKey: r2Key,
                  });
                  await waitForReconcileWork(agent.id, r2.id, "R2 activation to complete");
                  assert.equal(
                    (await request("GET", path, undefined, 200, box.app)).activeRevisionId,
                    r2.id,
                  );
                  const r1Late = await state.read((view) =>
                    view.credentialSources.findCredentialWithdrawal(namespaceId, r1.id, model.id),
                  );
                  assert.equal(
                    r1Late?.state,
                    "revoked",
                    "completeActivatedRevision must settle late withdrawal on retired predecessor R1",
                  );
                  assert.equal(r1Late.lastReason, "WITHDRAWAL_REVISION_RETIRED");
                  const r2Own = await state.read((view) =>
                    view.credentialSources.findCredentialWithdrawal(namespaceId, r2.id, model.id),
                  );
                  assert.equal(
                    r2Own?.state,
                    "pending",
                    "newly activated R2 keeps its own model withdrawal pending",
                  );
                } finally {
                  await blocker.query("ROLLBACK");
                }
              },
              1,
              undefined,
              workerPool,
            );
          } finally {
            retireHook.mock.restore();
            blocker.release(true);
          }
        }
      },
    );

    await assertNoStagedCredentialMaterial({
      pool,
      namespaceIds: [namespaceId],
      publicResponses,
      material,
      logs,
    });
  },
);
