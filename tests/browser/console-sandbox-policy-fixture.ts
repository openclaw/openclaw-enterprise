import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type {
  RepositoryNetworkGrant,
  SandboxNetworkGrant,
} from "../../packages/contracts/src/index.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { createRuntimeLogComputeDriver } from "../helpers/runtime-logs.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { buildSandboxInstallation } from "../integration/sandbox-driver-installation-fixture.ts";
import { createProxyModelFixture } from "./console-proxy-model-fixture.ts";

export async function createPolicyConsole(
  t: TestContext,
  ceiling: SandboxNetworkGrant[] = [],
  defaultBinary = "/usr/bin/python3.11",
  savedRepositoryGrants?: RepositoryNetworkGrant[],
) {
  const installation = buildSandboxInstallation();
  const backend = installation.backend[0];
  assert.ok(backend);
  installation.drivers.sandbox.id = "policy-openshell";
  backend.drivers.sandbox = "policy-openshell";
  const pythonDefault = {
    name: "python-default",
    binaries: [{ path: defaultBinary }],
    endpoints: [{ host: "example.com", ports: [443], tls: "skip" as const }],
  };
  installation.drivers.sandbox.configuration.policy.networkPolicies.push(pythonDefault);
  // The test Compute Driver accepts operator-managed logins so OCC can admit an unprotected
  // revision. OpenShell still validates the policy. Bundled Kubernetes with OpenShell uses
  // protected model delivery and refuses live changes to those revisions.
  const { fixture, namespace, state } = await createProxyModelFixture(t, "Policy rejection", {
    sandboxInstallation: installation,
    computeDriver: createRuntimeLogComputeDriver({ sandboxNamespaceName: kubernetesNamespaceName }),
    sandboxNetworkPolicyCeiling: ceiling,
  });
  const agent = await fixture.createAgent(
    namespace.id,
    "Policy rejection",
    createHarnessConfiguration("codex", "gpt-5.1"),
    { executionMode: "dedicated", harnessAuth: { method: "runtime" } },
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
