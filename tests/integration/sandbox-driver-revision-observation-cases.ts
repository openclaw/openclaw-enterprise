import assert from "node:assert/strict";
import type {
  OpenShellGatewayClient,
  OpenShellSandboxCreateRequest,
  OpenShellSandboxResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import type { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { storedSandbox as sandboxResponse } from "./sandbox-driver-gateway-response-fixture.ts";
import { harnessService } from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

type GatewayMethods = Pick<OpenShellGatewayClient, "createSandbox" | "getSandbox">;
type RevisionGateway = Omit<ReturnType<typeof workspaceGatewayClient>, keyof GatewayMethods> &
  GatewayMethods;
type ProvisionDependencies = {
  openShellDriver: (gatewayClient: RevisionGateway) => OpenShellSandboxDriver;
  prepareProvision: (
    driver: OpenShellSandboxDriver,
  ) => () => ReturnType<OpenShellSandboxDriver["provisionHarness"]>;
};

export async function verifyRevisionProviderRetention({
  openShellDriver,
  prepareProvision,
  storedSandbox,
  callCount,
}: ProvisionDependencies & {
  storedSandbox: (
    request: OpenShellSandboxCreateRequest,
    fields: Pick<OpenShellSandboxResponse, "serviceUrls">,
  ) => OpenShellSandboxResponse;
  callCount: (
    gatewayClient: Pick<RevisionGateway, "calls">,
    operation: "createProvider" | "updateProviderCredentials",
  ) => number;
}) {
  const requestIds: string[] = [];
  const gatewayClient = workspaceGatewayClient();
  gatewayClient.getService = async (_workspace, sandbox, name) =>
    harnessService(sandbox, name, "http://codex.example.test:8080/");
  gatewayClient.createSandbox = async (request) => {
    requestIds.push(request.requestId);
    if (requestIds.length === 1) {
      throw new Error("CreateSandbox deadline exceeded");
    }
    const record = storedSandbox(request, { serviceUrls: { "": "http://codex.example.test" } });
    gatewayClient.sandboxes.set(request.name, record);
    return record;
  };
  const provision = prepareProvision(openShellDriver(gatewayClient));

  await assert.rejects(provision(), /deadline exceeded/);
  const [runtimeProvider] = [...gatewayClient.providers.keys()];
  assert.ok(runtimeProvider);
  assert.match(runtimeProvider, /^oce-runtime-/);

  await provision();

  assert.equal(requestIds.length, 2);
  assert.notEqual(requestIds[0], requestIds[1], "retry must use a fresh OpenShell request ID");
  assert.equal(callCount(gatewayClient, "createProvider"), 1);
  assert.equal(callCount(gatewayClient, "updateProviderCredentials"), 0);
  assert.equal(gatewayClient.providers.has(runtimeProvider), true);
}

export async function verifyForeignSandboxAnnotations({
  openShellDriver,
  prepareProvision,
}: ProvisionDependencies) {
  const gatewayClient = workspaceGatewayClient();
  gatewayClient.getService = async (_workspace, sandbox, name) =>
    harnessService(sandbox, name, "http://codex.example.test:8080/");
  gatewayClient.createSandbox = async (request) => {
    const record = sandboxResponse(request);
    gatewayClient.sandboxes.set(request.name, record);
    return record;
  };
  const provision = prepareProvision(openShellDriver(gatewayClient));
  const { resourceName } = await provision();
  const stored = gatewayClient.sandboxes.get(resourceName);
  assert.ok(stored);
  const foreign = {
    ...stored,
    annotations: { ...stored.annotations, "example.test/foreign-owner": "foreign" },
  };
  gatewayClient.sandboxes.set(resourceName, foreign);
  await assert.rejects(
    provision(),
    /Stop the previous managed workload before updating its Sandbox/,
  );
  assert.equal(gatewayClient.sandboxes.get(resourceName), foreign);
}

export async function verifyPreparedGitCleanupRefusals({
  providerNames,
  gateway,
  cleanupRevision,
}: {
  providerNames: readonly string[];
  gateway: Pick<RevisionGateway, "providers" | "profiles">;
  cleanupRevision: () => ReturnType<OpenShellSandboxDriver["cleanup"]>;
}) {
  const gitProvider = providerNames.find((name) => name.startsWith("oce-git-"));
  assert.ok(gitProvider);
  const provider = gateway.providers.get(gitProvider);
  const profile = gateway.profiles.get(gitProvider);
  assert.ok(provider && profile);
  const leftBehind = {
    provider: structuredClone(provider),
    profile: structuredClone(profile),
  };

  // A same-name provider without the revision's owner fingerprint is refused, not deleted.
  Object.assign(provider, {
    labels: { "openclaw.dev/prepared-git-binding": "0".repeat(48) },
  });
  await assert.rejects(cleanupRevision(), { name: "OpenShellPreparedGitProviderError" });
  assert.ok(gateway.providers.has(gitProvider) && gateway.profiles.has(gitProvider));
  gateway.providers.set(gitProvider, structuredClone(leftBehind.provider));

  // The same for its profile: the provider goes, the profile stays.
  const liveProfile = gateway.profiles.get(gitProvider);
  assert.ok(liveProfile);
  liveProfile.annotations = { "openclaw.dev/prepared-git-binding": "0".repeat(48) };
  await assert.rejects(cleanupRevision(), { name: "OpenShellPreparedGitProviderError" });
  assert.ok(!gateway.providers.has(gitProvider) && gateway.profiles.has(gitProvider));
  gateway.profiles.set(gitProvider, structuredClone(leftBehind.profile));

  return { gitProvider, leftBehind };
}
