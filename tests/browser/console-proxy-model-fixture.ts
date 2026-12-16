import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import type { PlatformStateStore } from "../../packages/occ/src/index.ts";
import type { ComputeDriver } from "../../packages/contracts/src/index.ts";
import type { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createReadyConsoleNamespace } from "../helpers/console-ready-namespace.ts";
import { FakeSecretCoreV1Api } from "../helpers/kubernetes-secret-core.ts";
import { workspaceGatewayClient } from "../integration/sandbox-workspace-gateway-fixture.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "../integration/sandbox-driver-installation-fixture.ts";

type LoadedOptions = Parameters<typeof loadSelectedOpenShellAgentInstallation>[1];
type Options = NonNullable<Parameters<typeof createConsoleAppFixture>[1]> & {
  installTokenService?: boolean;
  computeDriver?: ComputeDriver;
  discoverHarnessModels?: ComputeDriver["discoverHarnessModels"];
  sandboxInstallation?: LoadedOptions["installation"];
  gatewayClient?: LoadedOptions["gatewayClient"];
  computeDriverFactory?: (
    runtime: Awaited<ReturnType<typeof loadSelectedOpenShellAgentInstallation>>,
  ) => ComputeDriver;
};

// The Console and Fastify use the selected production Proxy, Sandbox and TokenService
// composition. Kubernetes transport and the Gateway client are fixtures; no workload runs.
export async function createProxyModelFixture(
  t: TestContext,
  label: string,
  options: Options = {},
) {
  const {
    installTokenService = true,
    sandboxInstallation = buildSandboxInstallation(),
    gatewayClient = workspaceGatewayClient(),
    computeDriverFactory,
    discoverHarnessModels,
    ...appOptions
  } = options;
  const core = new FakeSecretCoreV1Api();
  const runtime = await loadSelectedOpenShellAgentInstallation(t, {
    installation: sandboxInstallation,
    computeId: "console-model-proxy-compute",
    tokenServiceId: "occ",
    core,
    gatewayClient,
  });
  assert.ok(runtime.secretDriver);
  assert.ok(Reflect.set(runtime.secretDriver, "client", Promise.resolve(core)));
  let state: PlatformStateStore | undefined;
  const computeDriver = computeDriverFactory?.(runtime) ?? appOptions.computeDriver;
  const { fixture, namespace, installation } = await createReadyConsoleNamespace(t, label, {
    ...installationControllerOptions(runtime),
    ...appOptions,
    ...(computeDriver === undefined ? {} : { computeDriver }),
    backends: runtime.installation.backend,
    credentialSourceDelivery: credentialSourceDeliveryBinding(runtime),
    namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
    secretDriver: runtime.secretDriver,
    wrapState(store: PlatformStateStore) {
      state = store;
      return store;
    },
  });
  const placed = core.addNamespace(namespace.id);
  Object.assign(core.namespaces.get(placed)!, { apiVersion: "v1", kind: "Namespace" });
  assert.ok(state);
  if (computeDriver === undefined) {
    if (discoverHarnessModels) {
      runtime.computeDriver.discoverHarnessModels = discoverHarnessModels;
    }
    fixture.controller.registerDriver(runtime.computeDriver);
    fixture.controller.selectDriver("compute", runtime.computeDriver.id);
  }
  if (installTokenService) {
    await installTokenServiceDriver(fixture.controller, runtime, state);
  }
  installSelectedSandboxDrivers(fixture.controller, runtime);
  return { fixture, namespace, installation, state };
}
