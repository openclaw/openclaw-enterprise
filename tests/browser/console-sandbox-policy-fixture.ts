import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { openShellWorkspaceProtocol } from "../helpers/openshell-workspace-protocol.ts";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type {
  RepositoryNetworkGrant,
  SandboxNetworkGrant,
} from "../../packages/contracts/src/index.ts";
import type { PlatformStateStore } from "../../packages/occ/src/index.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import { OpenShellSandboxDriver } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";

export async function createPolicyConsole(
  t: TestContext,
  ceiling: SandboxNetworkGrant[] = [],
  defaultBinary = "/usr/bin/python3.11",
  savedRepositoryGrants?: RepositoryNetworkGrant[],
) {
  const sandboxDriver = new ManagedOpenShellSandbox(
    {
      gateway: {},
      kubernetes: {
        serviceAccount: { mode: "gatewayConfigured" },
        sandboxDataMount: {
          subPath: "workspace",
          mountPath: "/sandbox/oce/workspace",
          readOnly: false,
        },
      },
      policy: {
        process: { runAsUser: "1000", runAsGroup: "1000" },
        networkPolicies: [
          {
            name: "python-default",
            binaries: [{ path: defaultBinary }],
            endpoints: [{ host: "example.com", ports: [443], tls: "skip" }],
          },
        ],
      },
    },
    {
      id: "policy-openshell",
      implementation: "openshell",
      backend: {
        id: "openshell",
        drivers: { sandbox: "policy-openshell" },
        client: new OpenShellGateway(
          { serviceName: "openshell-gateway" },
          { gatewayClient: completeOpenShellGatewayClient(openShellWorkspaceProtocol()) },
        ),
      },
    },
  );
  let state: PlatformStateStore | undefined;
  const fixture = await createConsoleAppFixture(t, {
    sandboxDriver,
    sandboxNetworkPolicyCeiling: ceiling,
    wrapState: (current: PlatformStateStore) => {
      state = current;
      return current;
    },
    driverConfigurations: [
      {
        capability: "sandbox",
        driverId: sandboxDriver.id,
        implementation: sandboxDriver.implementation,
        definition: OpenShellSandboxDriver,
      },
    ],
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Policy rejection", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Policy rejection",
    createHarnessConfiguration("codex", "gpt-5.1"),
    { executionMode: "dedicated" },
  );
  const base = `/namespaces/${namespace.id}/agents/${agent.id}/sandbox-policy/networking`;
  if (savedRepositoryGrants !== undefined) {
    assert.ok(state);
    // The current API no longer admits these grants, so seed the version that an older
    // controller saved before upgrade. All subsequent policy actions use real routes.
    await state.transact(async ({ sandboxPolicies }) => {
      const policy = await sandboxPolicies.find(namespace.id, agent.id);
      assert.ok(policy);
      assert.ok(
        await sandboxPolicies.save(
          {
            ...policy,
            version: policy.version + 1,
            repositoryNetworkPolicy: savedRepositoryGrants,
          },
          policy.version,
        ),
      );
    });
  }
  assert.equal(
    (await fixture.request("PATCH", `${base}/editing`, { body: { enabled: true } })).status,
    200,
  );
  return { fixture, namespace, agent, base };
}
