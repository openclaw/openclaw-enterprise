import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import { readyServiceEndpointSliceList } from "../conformance/kubernetes-gateway-readiness-fixture.ts";
import { channelEgressOptions } from "../helpers/channel-egress.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { FakeSecretCoreV1Api } from "../helpers/kubernetes-secret-core.ts";
import type { FixtureDriver } from "../helpers/kubernetes-workspace-setup.ts";
import { openShellSourceBackend } from "../helpers/openshell-token-service.ts";
import { auditEvent } from "./postgres-namespace-iam-fixture.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import type { ControllerWorkerOptions } from "../../apps/controller/src/worker.ts";
import type {
  Agent,
  BackendDefinition,
  HarnessAuthBinding,
  SourceProviderPresetId,
} from "../../packages/contracts/src/index.ts";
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

interface SourceInstallationOptions {
  compute?: ReturnType<typeof createTestKubernetesComputeDriver>;
  backends?: readonly BackendDefinition[];
  channelRuntime?: boolean;
  sandbox?: boolean;
  tokenService?: "occ" | "openshell";
  operatorTls?: boolean;
  channelEgress?: typeof channelEgressOptions;
}

export async function sourceWorkerInstallation(
  fixture: RevisionFixture,
  context: TestContext,
  options: SourceInstallationOptions = {},
) {
  const paired = options.sandbox ? buildSandboxInstallation() : undefined;
  const installation = paired ?? createInstallationDriverConfiguration();
  installation.drivers.compute.id = options.compute?.id ?? fixture.compute.id;
  if (paired) {
    Object.assign(paired.drivers, {
      credential_proxy: { id: paired.drivers.sandbox.id, implementation: "openshell" },
    });
  }
  const owner = options.tokenService ?? "occ";
  const usesOpenShell = paired !== undefined || owner === "openshell";
  if (owner === "openshell") {
    Reflect.deleteProperty(installation.drivers, "secret");
    const backend = openShellSourceBackend(
      paired?.drivers.sandbox.id,
      options.operatorTls === true,
    );
    Object.assign(installation, { backend: [backend] });
  }
  if (usesOpenShell) {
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
    if (paired) {
      Object.assign(configuration.runtime, {
        channelEgress: options.channelEgress ?? channelEgressOptions,
      });
    }
  }
  Object.assign(installation.drivers, {
    token_service: { id: owner, configuration: {} },
  });
  const loaded = await loadInstallationFile(context, installation, {
    environment:
      owner === "openshell" && !paired ? { OCC_CHART_OPENSHELL_OPERATOR_MOUNTED: "false" } : {},
  });
  assert.ok(loaded);
  const compute = usesOpenShell
    ? loaded.computeDriver
    : (options.compute ??
      createTestKubernetesComputeDriver(fixture.compute.id, {
        gatewayRuntime: true,
        ...(options.channelRuntime === undefined ? {} : { channelRuntime: options.channelRuntime }),
        privateStatus: true,
      }));
  // Compute still stages revision Secrets even when OpenShell owns all Source values.
  const core = new FakeSecretCoreV1Api();
  if (loaded.secretDriver) {
    Reflect.set(loaded.secretDriver, "client", Promise.resolve(core));
  }
  core.secretUid = randomUUID();
  const runtime = {
    ...loaded,
    computeDriver: compute,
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
    },
  };
  const controller = new OpenClawController(fixture.installation, {
    state: fixture.state,
    ...installationControllerOptions(runtime),
    gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(runtime),
    backends: options.backends ?? runtime.installation.backend,
    ...(usesOpenShell && {
      nativeWorkerSupport: "custom-image",
      namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
    }),
    recordOperations: true,
  });
  for (const capability of ["iam", "configuration"] as const) {
    const driver = fixture.controller.selectedDriver(capability);
    controller.registerDriver(driver);
    controller.selectDriver(capability, driver.id);
  }
  controller.registerDriver(compute);
  controller.selectDriver("compute", compute.id);
  if (runtime.secretDriver) {
    controller.registerDriver(runtime.secretDriver);
    controller.selectDriver("secret", runtime.secretDriver.id);
  }
  installSelectedSandboxDrivers(controller, runtime);
  await installTokenServiceDriver(controller, runtime, fixture.state);

  // Let the selected lifecycle participant provision the real OpenShell Workspace.
  const namespaceId =
    owner === "openshell"
      ? (await controller.createNamespace(fixture.actor.id, { name: `OpenShell ${randomUUID()}` }))
          .id
      : fixture.namespace.id;
  const namespace = core.addNamespace(namespaceId);
  const beforeEnrollment = new Set(core.secrets.keys());
  const enroll = (
    secret: string = randomUUID(),
    providerPreset: SourceProviderPresetId | null = "openai",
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
    namespaceId,
    namespace,
    enroll,
    beforeEnrollment,
    installation,
  };
}

export async function gatewaySourceWorkerFixture(
  fixture: RevisionFixture,
  context: TestContext,
  options: SourceInstallationOptions = {},
) {
  const setup = await sourceWorkerInstallation(fixture, context, options);
  const { compute, core, namespaceId, namespace } = setup;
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
  const harnessWrites: string[] = [];
  const createSecret = transport.clients.core.createNamespacedSecret!;
  Reflect.set(
    compute,
    "apiClients",
    Promise.resolve({
      ...transport.clients,
      core: {
        ...transport.clients.core,
        listNamespace: core.listNamespace.bind(core),
        async patchNamespace({ body }: { body: Parameters<typeof transport.save>[0] }) {
          transport.save({
            ...body,
            kind: "Namespace",
            metadata: { ...body.metadata, name: namespace, uid: "namespace-uid" },
            status: { phase: "Active" },
          });
        },
        async deleteNamespace({ name }: { name: string }) {
          transport.objects.delete(transport.key("Namespace", name));
          core.namespaces.delete(name);
        },
        async createNamespacedSecret(request: Parameters<typeof createSecret>[0]) {
          if (request.body.metadata.name.startsWith("gateway-secrets-")) {
            stagedWrites.push(request.body.metadata.name);
          } else if (request.body.metadata.name.startsWith("harness-secrets-")) {
            harnessWrites.push(request.body.metadata.name);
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

  return {
    ...setup,
    transport,
    placeholder,
    stagedWrites,
    harnessWrites,
  };
}

// The Kubernetes fixture controls availability. Compute and Worker perform real staging and activation.
export async function reportGatewayReady(
  compute: RuntimeDrivers["computeDriver"],
  transport: ReturnType<typeof createDedicatedDeployKubernetesFixture>,
) {
  const clients = (await Reflect.get(compute, "apiClients")) as typeof transport.clients;
  for (const method of ["createNamespacedDeployment", "patchNamespacedDeployment"] as const) {
    const write = clients.apps[method]!;
    clients.apps[method] = async (input) => {
      const deployment = await write(input);
      transport.markReady(input.body.metadata.name);
      return deployment;
    };
  }
  clients.discovery.listNamespacedEndpointSlice = async (query?: { labelSelector?: string }) => {
    assert.ok(query?.labelSelector);
    return readyServiceEndpointSliceList(query.labelSelector.split("=")[1]!);
  };
  return clients;
}
