import assert from "node:assert/strict";
import test from "node:test";
import { openShellDriver } from "./sandbox-driver-openshell-fixture.ts";
import { completeWorkspaceRevision } from "./sandbox-driver-revision-fixture.ts";
import { runtimeSandboxFixture } from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

export function registerSandboxDriverScratchStorageCase(): void {
  test("managed OpenShell refuses operator scratch PVC mounts before creating a Sandbox", async () => {
    const gateway = workspaceGatewayClient();
    gateway.createSandbox = async () => assert.fail("invalid storage must not reach CreateSandbox");
    const driver = openShellDriver(gateway);
    const { context, revision, requirements } = runtimeSandboxFixture(driver);
    const admitted = completeWorkspaceRevision(revision, requirements);
    // The managed Harness cannot mount a claim from the separate OCE tenant.
    requirements.workspaceMounts = [
      {
        claimName: "operator-scratch",
        subPath: "scratch",
        mountPath: "/sandbox/scratch",
        readOnly: false,
      },
    ];
    await assert.rejects(
      driver.provisionHarness({ ...context, revision: admitted, requirements }),
      /requires logical retained directories without PVC mounts/,
    );
  });
}
