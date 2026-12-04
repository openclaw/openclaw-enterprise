import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext, type TestOptions } from "node:test";

import { OpenClawController } from "../../packages/occ/src/index.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  gatewayStartupSourceDelivery,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { createDedicatedDeployKubernetesFixture } from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { channelEgressOptions } from "../helpers/channel-egress.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import type { FixtureDriver } from "../helpers/kubernetes-workspace-setup.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { openShellSourceBackend } from "../helpers/openshell-token-service.ts";
import { auditEvent } from "./postgres-namespace-iam-fixture.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import type { ControllerWorkerOptions } from "../../apps/controller/src/worker.ts";
import type { Agent, HarnessAuthBinding } from "../../packages/contracts/src/index.ts";
import type { RevisionFixture } from "../helpers/postgres-worker-refused-candidate.ts";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { createWorkerRevisionFixtures } from "../helpers/postgres-worker-revision-fixture.mjs";

export type RuntimeDrivers = NonNullable<ControllerWorkerOptions["drivers"]>;
export type FixtureRevision = Awaited<ReturnType<RevisionFixture["revision"]>>;
export type CredentialSourceAgent = Readonly<Agent> & {
  harnessAuth: Extract<HarnessAuthBinding, { method: "credential_source" }>;
};
export type Identified = { id: string };
export type WithdrawalCall = [revisionId: string, sourceId: string];

export function createCredentialSourceRevisionCases(testFile: string) {
  const { setup, cleanup } = createWorkerRevisionFixtures(testFile);

  function revisionTest(
    name: string,
    run: (fixture: RevisionFixture, context: TestContext) => Promise<void>,
    options?: TestOptions,
  ) {
    test(name, { ...requiresPostgres, ...options }, async (context) =>
      run(await setup(context), context),
    );
  }

  return { setup, cleanup, revisionTest };
}

// Removes the Agent principal's exact grant on one credential source.
export async function removeSourceGrant(
  fixture: RevisionFixture,
  owner: Pick<Agent, "servicePrincipalId">,
  credentialSourceId: string,
) {
  const { rowCount } = await fixture.observerPool.query<never>(
    `DELETE FROM occ.iam_access_bindings
     WHERE identity_subject_id = $1 AND resource_kind = 'credential_source'
       AND resource_id = $2`,
    [owner.servicePrincipalId, credentialSourceId],
  );
  assert.equal(rowCount, 1);
}

export async function gatewaySourceWorkerFixture(
  fixture: RevisionFixture,
  context: TestContext,
  options: {
    channelRuntime?: boolean;
    paired?: "occ" | "openshell";
    workerOperator?: boolean;
  } = {},
) {
  const paired = options.paired && buildSandboxInstallation();
  const installation = paired ?? createInstallationDriverConfiguration();
  installation.drivers.compute.id = fixture.compute.id;
  let workerOperatorDir: string | undefined;
  if (paired) {
    if (options.paired === "openshell") {
      const backend = openShellSourceBackend(paired.drivers.sandbox.id, true);
      if (options.workerOperator) {
        // Match the projected filenames without copying the test private key.
        workerOperatorDir = await temporaryDirectory(context, "worker-operator-");
        const tls = backend.configuration.operatorTls!;
        const certificatePath = join(workerOperatorDir, "tls.crt");
        const privateKeyPath = join(workerOperatorDir, "tls.key");
        await symlink(tls.certificatePath, certificatePath);
        await symlink(tls.privateKeyPath, privateKeyPath);
        backend.configuration.operatorTls = { certificatePath, privateKeyPath };
      }
      Object.assign(paired, { backend: [backend] });
    }
    const { configuration } = installation.drivers.compute;
    Reflect.deleteProperty(configuration.network, "gatewayClients");
    Object.assign(configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    Object.assign(configuration.runtime, { channelEgress: channelEgressOptions });
  }
  const owner = options.paired ?? "occ";
  Object.assign(installation.drivers, {
    token_service: { id: owner, configuration: {} },
  });
  const loaded = await loadInstallationFile(context, installation, {
    environment: { OCC_CHART_OPENSHELL_WORKER_OPERATOR_DIR: workerOperatorDir },
  });
  assert.ok(loaded);
  const compute = paired
    ? loaded.computeDriver
    : createTestKubernetesComputeDriver(fixture.compute.id, {
        gatewayRuntime: true,
        ...(options.channelRuntime === undefined ? {} : { channelRuntime: options.channelRuntime }),
        privateStatus: true,
      });
  const { core, driver: secretDriver } = useInstallationSecretDriver(fixture.controller);
  core.secretUid = randomUUID();
  const runtime = {
    ...loaded,
    computeDriver: compute,
    secretDriver,
    installation: {
      ...loaded.installation,
      ...(paired && {
        sandboxNetworkPolicyCeiling: ["chatgpt.com", "auth.openai.com", "api.openai.com"].map(
          (host, index) => ({
            id: `account-egress-${index}`,
            binary: OPEN_SHELL_CODEX_BINARIES[0],
            host,
            ports: [{ from: 443, to: 443 }],
          }),
        ),
      }),
      drivers: {
        ...loaded.installation.drivers,
        secret: { ...loaded.installation.drivers.secret, id: secretDriver.id },
      },
    },
  };
  // Exercise admission without the Worker key. Helm mounts it in the Worker alone.
  let api = runtime;
  if (workerOperatorDir) {
    const apiDrivers = await loadInstallationFile(context, installation, {
      environment: {
        OCC_CHART_OPENSHELL_WORKER_OPERATOR_DIR: workerOperatorDir,
        OCC_CHART_OPENSHELL_OPERATOR_MOUNTED: "false",
      },
    });
    assert.ok(apiDrivers?.openShellTokenServiceBackend);
    context.after(() => apiDrivers.openShellTokenServiceBackend!.client.close());
    api = { ...apiDrivers, installation: runtime.installation, secretDriver };
  }
  const controller = new OpenClawController(fixture.installation, {
    state: fixture.state,
    ...installationControllerOptions(runtime.installation),
    gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(api),
    ...(paired && {
      nativeWorkerSupport: "custom-image",
      backends: runtime.installation.backend,
      namespaceLifecycleBindings: api.namespaceLifecycleBindings,
    }),
    recordOperations: true,
  });
  for (const capability of ["iam", "configuration"] as const) {
    const driver = fixture.controller.selectedDriver(capability);
    controller.registerDriver(driver);
    controller.selectDriver(capability, driver.id);
  }
  for (const driver of [api.computeDriver, secretDriver]) {
    controller.registerDriver(driver);
    controller.selectDriver(driver.capability, driver.id);
  }
  installSelectedSandboxDrivers(controller, api);
  await installTokenServiceDriver(controller, api, fixture.state);

  const namespaceId = fixture.namespace.id;
  const namespace = core.addNamespace(namespaceId);
  const namespaceObject = core.namespaces.get(namespace);
  assert.ok(namespaceObject);
  const placeholder = { id: "pending" };
  const transport = createDedicatedDeployKubernetesFixture(
    {
      namespace,
      gatewayName: "pending",
      state: { gatewayAppliesBinding: false },
      revision: placeholder,
      sandboxDriver: undefined,
      clock: undefined,
    },
    (save) => {
      save({ apiVersion: "v1", kind: "Namespace", ...namespaceObject });
      for (const policy of (compute as unknown as FixtureDriver).networkPolicies(
        { namespaceId },
        { name: namespace, plane: "control" },
      )) {
        save(policy);
      }
    },
  );
  const stagedWrites: string[] = [];
  const createSecret = transport.clients.core.createNamespacedSecret!;
  Reflect.set(
    compute,
    "apiClients",
    Promise.resolve({
      ...transport.clients,
      core: {
        ...transport.clients.core,
        listNamespace: core.listNamespace.bind(core),
        async createNamespacedSecret(request: Parameters<typeof createSecret>[0]) {
          if (request.body.metadata.name.startsWith("gateway-secrets-")) {
            stagedWrites.push(request.body.metadata.name);
          }
          return createSecret(request);
        },
        async listNamespacedPod() {
          return { items: [] };
        },
      },
      apps: {
        ...transport.clients.apps,
        async listNamespacedDeployment() {
          return { items: [] };
        },
      },
      version: {
        async getCode() {
          return { gitVersion: "v1.35.0" };
        },
      },
    }),
  );

  if (api.computeDriver !== compute) {
    // Both independently composed processes address the same Kubernetes namespace.
    Reflect.set(api.computeDriver, "apiClients", Reflect.get(compute, "apiClients"));
  }
  const beforeEnrollment = new Set(core.secrets.keys());
  const enroll = (
    secret: string = randomUUID(),
    providerPreset: "openai" | "codex-pat" | null = "openai",
  ) =>
    controller.createManagedCredentialSource(
      fixture.actor.id,
      namespaceId,
      {
        type: "static",
        name: `Gateway startup ${randomUUID()}`,
        lifecycleConfig: { settings: {} },
        ...(providerPreset === null ? {} : { providerPreset }),
        secret,
      },
      (ref, phase) => ({
        ...auditEvent(
          fixture.installation.id,
          namespaceId,
          fixture.actor.id,
          "openclaw.credential_sources.create",
          ref,
        ),
        ...(phase ? { details: { phase } } : {}),
      }),
    );
  return {
    compute,
    controller,
    core,
    runtime,
    transport,
    namespaceId,
    namespace,
    placeholder,
    stagedWrites,
    enroll,
    beforeEnrollment,
  };
}
