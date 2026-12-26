import assert from "node:assert/strict";
import type {
  OpenShellGatewayClient,
  OpenShellSandboxCreateRequest,
  OpenShellSandboxResponse,
  OpenShellServiceResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import type { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import {
  completeSandboxRevision,
  type SandboxFixtureRevision,
} from "./sandbox-driver-revision-fixture.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

type HarnessContext = Parameters<OpenShellSandboxDriver["provisionHarness"]>[0];
type NamespaceContext = Parameters<OpenShellSandboxDriver["ensureNamespace"]>[0];
type Requirements = HarnessContext["requirements"];
type SandboxGatewayMethods = Pick<
  OpenShellGatewayClient,
  "createSandbox" | "getSandbox" | "getService"
>;
type GatewayFixture = Omit<ReturnType<typeof workspaceGatewayClient>, keyof SandboxGatewayMethods> &
  SandboxGatewayMethods;
type StoredSandbox = OpenShellSandboxResponse & { spec: OpenShellSandboxCreateRequest["spec"] };
type Fixtures = {
  codexRequirements: (revision: Pick<SandboxFixtureRevision, "id">) => Requirements;
  dedicatedRevision: (
    driver: OpenShellSandboxDriver,
    context: NamespaceContext,
    suffix: string,
  ) => SandboxFixtureRevision;
  harnessService: (
    sandbox: string,
    name: string,
    url: string | undefined,
  ) => OpenShellServiceResponse | undefined;
  namespaceContext: () => NamespaceContext;
  openShellDriver: (gateway: GatewayFixture) => OpenShellSandboxDriver;
  storedSandbox: (
    request: OpenShellSandboxCreateRequest,
    fields?: Partial<OpenShellSandboxResponse>,
  ) => StoredSandbox;
};

export function createSandboxHarnessLifecycleChecks({
  codexRequirements,
  dedicatedRevision,
  harnessService,
  namespaceContext,
  openShellDriver,
  storedSandbox,
}: Fixtures) {
  return {
    async restartsExitedHarnessAndAdoptsLegacySandboxes(): Promise<void> {
      // Finding 1029: with no policy OpenShell persists NEVER, and an exited Harness stays down until
      // the Agent is deployed again. A signalled Harness exits 0, so only ALWAYS restarts it.
      const gatewayClient: GatewayFixture = workspaceGatewayClient();
      const sandboxes = new Map<string, StoredSandbox>();
      const creates: OpenShellSandboxCreateRequest[] = [];
      gatewayClient.getSandbox = async ({ name }) => sandboxes.get(name);
      gatewayClient.getService = async (_workspace, sandbox, service) =>
        harnessService(sandbox, service, sandboxes.get(sandbox)?.serviceUrls[""]);
      gatewayClient.createSandbox = async (request) => {
        creates.push(request);
        const sandbox = storedSandbox(request, { annotations: { ...request.annotations } });
        sandboxes.set(request.name, sandbox);
        return sandbox;
      };
      const driver = openShellDriver(gatewayClient);
      const context = namespaceContext();
      const revision = completeSandboxRevision(dedicatedRevision(driver, context, "000000001029"));
      const provision = () =>
        driver.provisionHarness({
          ...context,
          revision,
          requirements: codexRequirements(revision),
        });

      const first = await provision();
      assert.equal(creates.length, 1);
      assert.equal(creates[0]?.spec.restart_policy, "SANDBOX_RESTART_POLICY_ALWAYS");

      // The gateway reports the stored policy by enum name, or by number from an older decoder.
      // A Sandbox stored before the policy existed (NEVER, or unset) is still this revision's own.
      const stored = sandboxes.get(first.resourceName);
      assert.ok(stored);
      for (const policy of [
        "SANDBOX_RESTART_POLICY_ALWAYS",
        3,
        "SANDBOX_RESTART_POLICY_NEVER",
        1,
        "SANDBOX_RESTART_POLICY_UNSPECIFIED",
        0,
        undefined,
      ]) {
        const { restart_policy: _omitted, ...spec } = stored.spec;
        sandboxes.set(first.resourceName, {
          ...stored,
          spec: policy === undefined ? spec : { ...spec, restart_policy: policy },
        });
        assert.deepEqual(
          await provision(),
          first,
          `adopts a Sandbox stored with ${String(policy)}`,
        );
      }
      // OCC never asks for ON_FAILURE, so a Sandbox stored with it is not this revision's.
      for (const policy of ["SANDBOX_RESTART_POLICY_ON_FAILURE", 2]) {
        sandboxes.set(first.resourceName, {
          ...stored,
          spec: { ...stored.spec, restart_policy: policy },
        });
        await assert.rejects(provision(), /Stop the previous managed workload/);
      }
      assert.equal(creates.length, 1);
    },
  };
}
