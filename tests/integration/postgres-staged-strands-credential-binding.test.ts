import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";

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
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import { ConfigurationValidationError } from "../../packages/contracts/src/index.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import {
  DependencyUnavailableError,
  OpenClawController,
  PostgresWorkQueue,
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
import { grantAgentSecretOperate } from "../helpers/postgres-harness-auth.ts";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { digest } from "../helpers/kubernetes-routed-scenarios.mjs";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { attachStagedBoxKubernetesHarness } from "./strands-box-staged-fixture.ts";

import {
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
    function selectedController(drivers: InstallationRuntimeDrivers) {
      const selected = new OpenClawController(controller.installation, {
        state,
        ...installationControllerOptions(drivers),
        credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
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
    type StockBoxGrant = {
      profile: "openai-responses";
      agentId: string;
      sourceId: string;
      allowRepositoryAccess?: boolean;
    };
    const stockBoxInstallation = (
      options: {
        arch?: "arm64" | "amd64";
        namespace?: string;
        agentGrants?: StockBoxGrant[];
        stockLauncher?: boolean;
        providerHarness?: "pod-spec" | "private-status";
        sandboxNetworkPolicyCeiling?: typeof installation.sandboxNetworkPolicyCeiling;
        endpoints?: readonly { readonly host: string; readonly ports: readonly number[] }[];
      } = {},
    ) => {
      const {
        arch = "arm64",
        namespace = kubernetesNamespace,
        agentGrants,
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
          credential_proxy: agentGrants?.length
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
                    stockLauncher: { namespace, ...(agentGrants && { agentGrants }) },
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
    ) => {
      const drivers = await loadInstallationFile(context, config, { environment });
      assert.ok(drivers?.sandboxDriver);
      assert.ok(Reflect.set(drivers.computeDriver, "apiClients", admissionClients));
      assert.ok(
        Reflect.set(drivers.configurationDriver, "client", Promise.resolve(configurations)),
      );
      assert.ok(Reflect.set(drivers.secretDriver, "client", Promise.resolve(core)));
      return drivers;
    };
    const mountStockBox = async (
      context: TestContext,
      config: ReturnType<typeof stockBoxInstallation>,
    ) => {
      const drivers = await loadStockBox(context, config);
      const boxed = selectedController(drivers);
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

    // Start the dedicated-key Worker before the staged cases. Even a stopped staged
    // revision requires its selected Credential Proxy to remain installed.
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
          material.push(value);
          core.secretUid = randomUUID();
          const secret = await request(
            "POST",
            `${base}/secrets`,
            { name: `Box key ${change}`, value },
            201,
            box.app,
          );
          core.secretUid = undefined;
          const agent = await request(
            "POST",
            `${base}/agents`,
            {
              name: `Box placement ${change}`,
              configurationId: codexConfiguration.id,
              executionMode: "dedicated",
              harnessAuth: { method: "api_key", source: secret.ref },
            },
            201,
            box.app,
          );
          await grantAgentSecretOperate(pool, agent, secret.ref.id);
          const path = `${base}/agents/${agent.id}`;
          const deployed = await request("POST", `${path}/deploy`, {}, 202, box.app);
          const revision = await state.read((view) =>
            view.revisions.findRevision(namespaceId, agent.id, deployed.id),
          );
          assert.ok(revision);
          assert.equal(
            revision.sandboxDriverId,
            "strands-box-sandbox-stock-model-credential-preview-v1",
          );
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
              const work = await waitFor("the exact placement claim to settle", async () => {
                const current = await queue.findWork(workId);
                return current?.state === "succeeded" || current?.state === "failed_permanent"
                  ? current
                  : undefined;
              });
              assert.deepEqual(preflight, commissioned.metadata);
              assert.deepEqual(observations[0], tenant.metadata);
              const saved = await state.read((view) =>
                view.agents.findAgent(namespaceId, agent.id),
              );
              assert.ok(saved);
              if (change !== "none") {
                assert.equal(work.state, "failed_permanent");
                assert.equal(work.attemptCount, 1);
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
                return;
              }
              assert.equal(work.state, "succeeded", JSON.stringify(failures));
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
          if (change !== "none") {
            assert.deepEqual(harness.writes, []);
            assert.equal(harness.deployments.length, 0);
            assert.equal(secretWrites(), before);
          }
        },
      );
    }

    await t.test(
      "only the approved saved Agent can deploy a whole-Agent Responses Source",
      async (subtest) => {
        // At first install neither ID exists. Enroll through the stock API with an unused
        // launcher namespace, no grant and no repository access.
        const bootstrap = await mountStockBox(
          subtest,
          stockBoxInstallation({ namespace: "stock-bootstrap" }),
        );
        bootstrap.controller.installPluginDrivers([new OCCPluginDriver()]);
        const model = await createStaticSource(
          "First Box model",
          { config: { provider_preset: "openai" } },
          bootstrap.app,
        );
        assert.equal(model.state, "ready");
        const draft = () =>
          createDedicatedAgent(
            `Box Codex ${randomUUID()}`,
            { configurationId: codexConfiguration.id, sourceId: model.id },
            bootstrap.app,
          );
        const approved = await draft();
        const assertStopped = async () => {
          const saved = await state.read((view) => view.agents.findAgent(namespaceId, approved.id));
          assert.equal(saved?.desiredRuntimeState, "stopped");
          assert.equal(saved?.activeRevisionId, undefined);
        };
        const other = await draft();
        await assertStopped();
        const missing = await assertRefusedBoxDeploy(approved, bootstrap.app, model.id);
        assert.equal(
          missing.message,
          "The selected Sandbox and Credential Proxy have no qualified staged credential enforcement.",
        );
        await assertStopped();

        // The real namespace and Agent alone are insufficient if the grant names another Source.
        const wrong = await mountStockBox(
          subtest,
          stockBoxInstallation({
            agentGrants: [
              { profile: "openai-responses", agentId: approved.id, sourceId: nativeSource.id },
            ],
          }),
        );
        const mismatch = await assertRefusedBoxDeploy(approved, wrong.app, model.id);
        assert.match(mismatch.message, /Staged Strands Box requires the configured Agent/);
        await assertStopped();
        const agentGrant: StockBoxGrant = {
          profile: "openai-responses",
          agentId: approved.id,
          sourceId: model.id,
        };
        const stagedConfig = (overrides: Parameters<typeof stockBoxInstallation>[0] = {}) =>
          stockBoxInstallation({ agentGrants: [agentGrant], ...overrides });
        await assert.rejects(
          loadInstallationFile(
            subtest,
            stagedConfig({ sandboxNetworkPolicyCeiling: [codexGrant] }),
          ),
          /no additional network grants/,
        );
        const box = await mountStockBox(subtest, stagedConfig());
        await assertRefusedBoxDeploy(other, box.app, model.id);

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
        const deployed = await request("POST", `${approvedPath}/deploy`, {}, 202, box.app);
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
        agentGrant.sourceId = next.id;
        const changedGrant = await loadInstallationFile(subtest, stagedConfig());
        assert.ok(changedGrant);
        assert.ok(Reflect.set(changedGrant.computeDriver, "apiClients", stopClients));
        for (const [index, drivers] of [box.drivers, changedGrant].entries()) {
          const maintenanceKey = `agent_revision:${revision.id}:maintenance:${index}`;
          await queue.enqueue({
            idempotencyKey: maintenanceKey,
            namespaceId,
            agentId: approved.id,
            revisionId: revision.id,
            actorId: principal.id,
          });
          const prepare = t.mock.method(drivers.computeDriver, "prepareRevision");
          try {
            await withWorker(drivers, async () => {
              await waitFor("maintenance to settle", async () => {
                const work = await queue.findWork(maintenanceKey);
                return work && work.state !== "queued" && work.state !== "claimed"
                  ? work
                  : undefined;
              });
              const call = prepare.mock.calls.find(
                ({ arguments: [saved] }) => saved.id === revision.id,
              );
              if (drivers === changedGrant) {
                assert.equal(
                  call,
                  undefined,
                  "a grant for the draft must not authorize the serving revision",
                );
                return;
              }
              assert.ok(call, "the serving grant must let maintenance reach Compute");
              assert.deepEqual(call.arguments[0].harnessAuth, revision.harnessAuth);
              assert.equal(call.arguments[1]?.existingHarnessOnly, true);
            });
          } finally {
            prepare.mock.restore();
          }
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
        agentGrant.agentId = other.id;
        const replacement = await loadInstallationFile(subtest, stagedConfig());
        assert.ok(replacement?.sandboxDriver);
        assert.throws(
          () => replacement.computeDriver.validateExecutionAdmission!(revision, "stored"),
          DependencyUnavailableError,
        );
        // A rollout that changed the grant too soon can still have immutable
        // workload inputs for the previous Source in its tenant.
        const retained = {
          metadata: { name: "previous-target" },
          data: { "workload.json": JSON.stringify({ stockStaged: { sourceId: model.id } }) },
        };
        Reflect.set(
          replacement.sandboxDriver,
          "observer",
          Promise.resolve({ list: async () => ({ items: [retained] }) }),
        );
        const changed = selectedController(replacement);
        await installTokenServiceDriver(changed, withCustody(replacement), state);
        const changedApp = createApp(changed);
        const rotate = (id: string) =>
          inject("PATCH", `${base}/credential-sources/${id}`, { secret: randomUUID() }, changedApp);
        const stale = await rotate(model.id);
        assert.equal(stale.statusCode, 409, stale.body);
        assert.equal((await box.owner.resolveCredential(ref, t.signal)).version, initial);
        const unrelated = await rotate(agentGrant.sourceId);
        assert.equal(unrelated.statusCode, 200, unrelated.body);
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
            agentGrants: [
              { profile: "openai-responses", agentId: approved.id, sourceId: model.id },
            ],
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
          assert.ok(message === "Stop the approved Agent before replacing this static credential.");
          assert.equal(core.calls.replaceNamespacedSecret, writes);
        };
        if (replacement) {
          material.push(replacement);
          await assertRefusedBoxDeploy(await createCodexAgent(), box.app, model.id);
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
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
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
            agentGrants: [
              {
                profile: "openai-responses",
                agentId: directBoxAgent.id,
                sourceId: nativeSource.id,
              },
            ],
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
            agentGrants: [
              {
                profile: "openai-responses",
                agentId: directBoxAgent.id,
                sourceId: nativeSource.id,
              },
            ],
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
        const box = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            providerHarness: "pod-spec",
            agentGrants: [
              {
                profile: "openai-responses",
                agentId: directBoxAgent.id,
                sourceId: nativeSource.id,
              },
            ],
            endpoints: fullEndpoints,
          }),
        );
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
        const patchAfterDraftEdit = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchAfterDraftEdit.statusCode, 409, patchAfterDraftEdit.body);

        // 5. Re-bind the live API process's renewalAuthorizer onto the shared Proxy driver
        // after the ephemeral Worker stopped and closed its own pool, then exercise real
        // Native IAM grant changes through StrandsBoxCredentialProxyDriver.notifyCredentialUpdated
        // with the Worker offline — while non-model withdrawal keeps POST /chat UNBLOCKED!
        await installTokenServiceDriver(
          selectedController(box.drivers),
          withCustody(box.drivers),
          state,
        );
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
        const readRefreshSecret = () => {
          const secret = harness.getObject<V1Secret>("Secret", `${harness.harnessName}-refresh`);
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
        const pushLinearRenewal = async (version: string) => {
          const credential = randomUUID();
          material.push(credential);
          const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
          let resolveCalls = 0;
          await boxProxy.notifyCredentialUpdated(
            { sourceRef: linearRef, version },
            async () => {
              resolveCalls += 1;
              return { version, credential, expiresAt };
            },
            subtest.signal,
          );
          assert.equal(resolveCalls, 1);
          return { version, value: credential, expiresAt };
        };
        const expectRefusedLinearRenewal = async (version: string) => {
          let resolveCalls = 0;
          await assert.rejects(
            boxProxy.notifyCredentialUpdated(
              { sourceRef: linearRef, version },
              async () => {
                resolveCalls += 1;
                return {
                  version,
                  credential: `lin-refused-${version}-${randomUUID()}`,
                  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                };
              },
              subtest.signal,
            ),
            {
              name: "CredentialWithdrawalRefusedError",
              code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
            },
          );
          assert.equal(resolveCalls, 0);
        };

        const v1 = await pushLinearRenewal("v1");
        assert.deepEqual(readRefreshSecret()?.tokens[linearSource.id], v1);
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

        // (a) Revoking real Native IAM credential_source:operate on the unrelated static Source
        // leaves the rotating Source's renewal allowed and advances the refresh Secret version.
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
        const v2 = await pushLinearRenewal("v2");
        const refreshAfterUnrelatedDenial = readRefreshSecret();
        assert.deepEqual(refreshAfterUnrelatedDenial?.tokens[linearSource.id], v2);
        assert.notEqual(refreshAfterUnrelatedDenial?.resourceVersion, versionAfterV1);

        // (b) Revoking real Native IAM credential_source:operate on the pushed rotating Source
        // refuses renewal through notifyCredentialUpdated and leaves the refresh Secret unchanged.
        await request(
          "DELETE",
          `${base}/iam/access-bindings/${linearOperateBinding.id}`,
          undefined,
          204,
          box.app,
        );
        assert.equal(
          (
            await box.controller.selectedDriver("iam").authorize({
              principalId: revision.servicePrincipalId,
              action: "operate",
              resource: linearRef,
            })
          ).allowed,
          false,
        );
        await expectRefusedLinearRenewal("v3");
        assert.deepEqual(readRefreshSecret(), refreshAfterUnrelatedDenial);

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
        const v3 = await pushLinearRenewal("v3");
        const refreshAfterRestore = readRefreshSecret();
        assert.deepEqual(refreshAfterRestore?.tokens[linearSource.id], v3);
        assert.notEqual(
          refreshAfterRestore?.resourceVersion,
          refreshAfterUnrelatedDenial?.resourceVersion,
        );

        // Withdraw the non-model direct OAuth Source with Worker offline:
        // - records pending withdrawal
        // - immediately blocks direct OAuth renewal through notifyCredentialUpdated
        // - keeps POST /chat (resolveAgentChat) UNBLOCKED because model Source is not withdrawn!
        await request(
          "POST",
          `${base}/agents/${directBoxAgent.id}/credential-sources/${linearSource.id}/withdraw`,
          undefined,
          202,
          box.app,
        );
        await expectRefusedLinearRenewal("v4");
        assert.deepEqual(readRefreshSecret(), refreshAfterRestore);
        assert.equal(
          (await box.controller.resolveAgentChat(principal.id, directBoxAgent.id, namespaceId))
            .revision?.id,
          revision.id,
          "Withdrawing a non-model direct Source must keep POST /chat unblocked",
        );

        // 6. Stop retires the Pod/ConfigMap/Secrets, closes withdrawal as revoked, and unblocks static PATCH (200)!
        await withWorker(
          box.drivers,
          async () => {
            await request("POST", `${directAgentPath}/stop`, undefined, 202, box.app);
            const stopResult = await waitForStopWork(
              directBoxAgent.id,
              "Strands Box direct API Agent to stop",
            );
            assert.equal(stopResult.state, "succeeded", stopResult.reason_code ?? "");
            await waitUntil(
              "Direct Box withdrawal closed as revoked by Stop",
              async () =>
                (
                  await state.read((view) =>
                    view.credentialSources.findCredentialWithdrawal(
                      namespaceId,
                      revision.id,
                      linearSource.id,
                    ),
                  )
                )?.state === "revoked",
            );
          },
          5,
        );
        assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
        assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
        assert.equal(harness.hasObject("Secret", `${harness.harnessName}-refresh`), false);
        const patchAfterStop = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-after-stop-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchAfterStop.statusCode, 200, patchAfterStop.body);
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
