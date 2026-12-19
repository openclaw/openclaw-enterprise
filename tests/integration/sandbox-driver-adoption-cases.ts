import assert from "node:assert/strict";
import {
  OpenShellSandboxAlreadyExistsError,
  type OpenShellSandboxCreateRequest,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import type { ComputeAgentBinding } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { SandboxRevisionUnsupportedError } from "../../packages/occ/src/index.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { verifyNativeExposureCredentialBoundary } from "./sandbox-driver-native-held-failure-cases.ts";
import { openShellDriver } from "./sandbox-driver-openshell-fixture.ts";
import { completeWorkspaceRevision } from "./sandbox-driver-revision-fixture.ts";
import { harnessService, runtimeSandboxFixture } from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

function managedHarnessFixture(harnessId: "codex" | "openclaw" = "codex") {
  const gateway = workspaceGatewayClient();
  const driver = openShellDriver(gateway);
  const fixture = runtimeSandboxFixture(driver, { harnessId });
  const revision = completeWorkspaceRevision(fixture.revision, fixture.requirements);
  return {
    gateway,
    driver,
    context: { ...fixture.context, revision, requirements: fixture.requirements },
  };
}

export async function verifyNativeOpenClawProvisioning(): Promise<void> {
  const { gateway, driver, context } = managedHarnessFixture("openclaw");
  const requests: OpenShellSandboxCreateRequest[] = [];
  gateway.createSandbox = async (request) => {
    requests.push(request);
    const stored = storedSandbox(request, { serviceUrls: {} });
    gateway.sandboxes.set(request.name, stored);
    return stored;
  };
  // Managed provisioning uses the OpenShell API, not a preparer Deployment in the OCE tenant.
  Object.assign(context.kubernetes, {
    create: async () => assert.fail("no OCE workload creation"),
  });
  await driver.ensureNamespace(context);
  const created = await driver.provisionHarness(context);
  assert.deepEqual(await driver.provisionHarness(context), created);
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.deepEqual(request.serviceExposures, []);
  const environment = asRecord(request.spec.environment);
  assert.ok(environment);
  assert.equal(environment.TMPDIR, "/tmp");
  assert.equal(environment.OPENCLAW_WORKSPACE_DIR, "/sandbox/oce/workspace");
  assert.equal(environment.OPENCLAW_NODE_SETUP_CODE, undefined);
  assert.equal(environment.OPENCLAW_NODE_CA_PEM, undefined);
  assert.equal(environment.OPENAI_API_KEY, undefined);
  const provider = [...gateway.providers.values()].find(
    ({ type }) => type === "oce-openclaw-runtime",
  );
  assert.ok(provider);
  assert.ok((request.spec.providers as string[]).includes(provider.name));
  assert.ok(provider.config.node_setup_json);
}

export async function verifyConfirmedSandboxCleanup(): Promise<void> {
  const { gateway, driver, context } = managedHarnessFixture("openclaw");
  const { namespace, revision } = context;
  const cleanup = () => driver.cleanup(context);
  await driver.ensureNamespace(context);
  gateway.createSandbox = async (request) => {
    const record = storedSandbox(request, { phase: "SANDBOX_PHASE_READY", serviceUrls: {} });
    gateway.sandboxes.set(request.name, record);
    return record;
  };
  const { resourceName } = await driver.provisionHarness(context);
  const owned = gateway.sandboxes.get(resourceName);
  assert.ok(owned);
  let stops = 0;
  gateway.stopSandbox = async () => {
    stops++;
    // Acknowledging the RPC does not prove the workload has stopped.
    return owned;
  };
  await assert.rejects(cleanup(), /stop is not yet confirmed/);
  assert.equal(stops, 1);
  assert.equal(gateway.sandboxes.get(resourceName), owned);
  gateway.stopSandbox = async ({ name }) => {
    stops++;
    const stopped = { ...owned, phase: "SANDBOX_PHASE_STOPPED" };
    gateway.sandboxes.set(name, stopped);
    return stopped;
  };
  await cleanup();
  await cleanup();
  assert.equal(stops, 2, "confirmed stop is idempotent");
  assert.equal(gateway.sandboxes.get(resourceName)?.phase, "SANDBOX_PHASE_STOPPED");
  assert.ok(gateway.providers.size > 0, "stop retains runtime material for the next revision");

  // NOT_FOUND can hide a present Sandbox. A visible Workspace still needs the second
  // read; an absent Workspace cannot hold one, so cleanup has converged.
  gateway.sandboxes.clear();
  await cleanup();
  const getWorkspace = gateway.getWorkspace;
  gateway.getWorkspace = async () => undefined;
  await cleanup();
  const denied = Object.assign(new Error("OpenShell refused GetWorkspace"), { code: 7 });
  gateway.getWorkspace = async () => {
    throw denied;
  };
  await assert.rejects(cleanup(), (error) => error === denied);
  gateway.getWorkspace = async () => {
    gateway.sandboxes.set(resourceName, owned);
    return getWorkspace(namespace.name);
  };
  await assert.rejects(cleanup(), /appeared during stop/);
  assert.equal(
    gateway.sandboxes.get(resourceName)?.annotations["openclaw.dev/revision-id"],
    revision.id,
  );
  assert.equal(stops, 2);
}

export async function verifyManagedAgentDeletionWithoutWorkspace(): Promise<void> {
  const { gateway, driver, context } = managedHarnessFixture("openclaw");
  const { namespace, revision } = context;
  // The Workspace was removed out of band. Its Sandbox and runtime Provider cannot
  // outlive it, so Agent deletion has nothing left to remove and must converge.
  gateway.getWorkspace = async () => undefined;
  let deletes = 0;
  gateway.deleteSandbox = async () => {
    deletes += 1;
  };
  gateway.deleteProvider = async () => {
    deletes += 1;
  };
  const binding = {
    namespace,
    agent: { id: revision.agentId, namespaceId: namespace.id },
  } as ComputeAgentBinding;
  await (driver as ManagedOpenShellSandbox).deleteAgent(binding, context.signal);
  assert.equal(deletes, 0, "an absent Workspace leaves no Sandbox or Provider to delete");
}

export async function verifyNativeHeldFailureExposure(): Promise<void> {
  const { gateway, driver, context } = managedHarnessFixture("openclaw");
  const requests: OpenShellSandboxCreateRequest[] = [];
  const { revision, requirements } = context;
  const runtime = { ...context, requirements };
  const exposing = (environment: Readonly<typeof requirements.environment>) => ({
    ...requirements,
    environment: [...requirements.environment, ...environment],
  });
  let targetPort = 8081;
  gateway.createSandbox = async (request) => {
    requests.push(request);
    const record = storedSandbox(request);
    gateway.sandboxes.set(request.name, record);
    return record;
  };
  gateway.getService = async (_workspace, sandbox, name) => ({
    ...harnessService(sandbox, name, "http://native.example.test:9443/")!,
    targetPort,
  });
  await driver.ensureNamespace(context);
  await verifyNativeExposureCredentialBoundary({
    driver,
    context,
    revision,
    exposing,
    requests,
    unsupportedError: SandboxRevisionUnsupportedError,
  });
  const exposed = {
    ...runtime,
    requirements: exposing([
      { name: "APP_SERVER_PORT", value: "18790" },
      { name: "APP_TOKEN_SHA", value: "b".repeat(64) },
    ]),
  };
  await assert.rejects(driver.provisionHarness(exposed), /no exact authenticated Harness service/);
  targetPort = 18790;
  await driver.provisionHarness(exposed);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.serviceExposures, [
    { service: "", targetPort, authorizationMode: "bearer_passthrough" },
  ]);
  assert.equal(asRecord(requests[0]?.spec.environment)?.APP_SERVER_TOKEN, undefined);
  await assert.rejects(driver.harnessEndpoint(exposed), /only for dedicated Codex revisions/);
  // A failed withdrawal must not be reported as success. The managed replacement
  // cases separately prove how this route returns for an unenrolled successor.
  const denied = new Error("OpenShell DeleteService did not confirm deletion.");
  gateway.deleteService = async () => {
    throw denied;
  };
  await assert.rejects(driver.withdrawHarnessExposure(exposed), (error) => error === denied);
}

export async function verifyExistingSandboxAdoption(): Promise<void> {
  const { gateway, driver, context } = managedHarnessFixture();
  const attempts: OpenShellSandboxCreateRequest[] = [];
  gateway.createSandbox = async (request) => {
    attempts.push(request);
    gateway.sandboxes.set(
      request.name,
      storedSandbox(request, {
        annotations: { ...request.annotations, "internal.openshell.ai/runtime-identity": "opaque" },
      }),
    );
    // Another create established the same stable Sandbox while this call was in flight.
    throw new OpenShellSandboxAlreadyExistsError(request.name);
  };
  gateway.getService = async (_workspace, sandbox, name) =>
    harnessService(sandbox, name, "http://codex.example.test:8080/");
  await driver.ensureNamespace(context);
  const first = await driver.provisionHarness(context);
  assert.deepEqual(await driver.provisionHarness(context), first);
  assert.equal(attempts.length, 1);
  const original = gateway.sandboxes.get(first.resourceName);
  assert.ok(original);
  gateway.sandboxes.set(first.resourceName, {
    ...original,
    annotations: { ...original.annotations, "openclaw.dev/agent-id": "foreign-agent" },
  });
  await assert.rejects(driver.provisionHarness(context), /without exact Agent ownership/);
  assert.equal(attempts.length, 1);
}
