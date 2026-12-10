import assert from "node:assert/strict";
import test from "node:test";
import type { OpenShellSandboxDriverOptions } from "../../apps/controller/src/drivers/sandbox/openshell/driver.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import type { OpenShellSandboxResponse } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { backendFor } from "./sandbox-driver-openshell-fixture.ts";
import { completeWorkspaceRevision } from "./sandbox-driver-revision-fixture.ts";
import { buildSandboxInstallation } from "./sandbox-driver-startup-installation-fixture.ts";
import { harnessService, runtimeSandboxFixture } from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

export function registerSandboxFilesystemCases(): void {
  test("OpenShell grants cgroup reads only through the default or explicit filesystem policy", async (t) => {
    const cases: readonly {
      name: string;
      filesystem: OpenShellSandboxDriverOptions["policy"]["filesystem"];
      cgroup: boolean;
    }[] = [
      { name: "omitted", filesystem: undefined, cgroup: true },
      { name: "empty object", filesystem: {}, cgroup: false },
      { name: "empty lists", filesystem: { readOnly: [], readWrite: [] }, cgroup: false },
      { name: "read-only override", filesystem: { readOnly: ["/app"] }, cgroup: false },
      { name: "read-write override", filesystem: { readWrite: ["/var/tmp"] }, cgroup: false },
      { name: "workdir override", filesystem: { includeWorkdir: false }, cgroup: false },
      {
        name: "explicit cgroup access",
        filesystem: { readOnly: ["/sys/fs/cgroup"] },
        cgroup: true,
      },
    ];
    for (const { name, filesystem, cgroup } of cases) {
      await t.test(name, async () => {
        const base = buildSandboxInstallation().drivers.sandbox.configuration;
        const configuration: OpenShellSandboxDriverOptions = {
          ...base,
          kubernetes: {
            ...base.kubernetes,
            sandboxDataMount: {
              ...base.kubernetes.sandboxDataMount,
              mountPath: "/sandbox/oce/workspace",
            },
          },
          policy: {
            ...base.policy,
            ...(filesystem === undefined ? {} : { filesystem }),
          },
        };
        const gateway = workspaceGatewayClient();
        const driver = new ManagedOpenShellSandbox(configuration, {
          id: "openshell-sandbox",
          backend: backendFor(gateway),
        });
        const { context, revision: fixtureRevision, requirements } = runtimeSandboxFixture(driver);
        requirements.workspaceMounts = [];
        const revision = completeWorkspaceRevision(fixtureRevision, requirements);
        let sandbox: OpenShellSandboxResponse | undefined;
        // Observe production provisioning at the Gateway boundary; no Sandbox process runs here.
        gateway.createSandbox = async (request) => {
          sandbox = storedSandbox(structuredClone(request), {
            phase: "SANDBOX_PHASE_PROVISIONING",
          });
          return sandbox;
        };
        gateway.getSandbox = async () => sandbox;
        gateway.getService = async (_workspace, name) =>
          harnessService(name, "", "http://codex.example.test:8080/");
        gateway.getPolicyStatus = async () => ({
          policy: structuredClone(asRecord(sandbox?.spec?.policy) ?? {}),
          version: 1,
          activeVersion: 1,
          state: "POLICY_STATUS_LOADED",
        });
        await driver.ensureNamespace(context);
        await driver.provisionHarness({ ...context, revision, requirements });
        const policy = asRecord(asRecord(sandbox?.spec?.policy)?.filesystem);
        assert.ok(policy);
        const { read_only: readOnly, read_write: readWrite } = policy;
        assert.ok(Array.isArray(readOnly));
        assert.ok(Array.isArray(readWrite));
        assert.equal(readOnly.includes("/sys/fs/cgroup"), cgroup);
        for (const path of ["/", "/sys", "/sys/fs"]) {
          assert.equal(readOnly.includes(path), false, `must not broaden reads to ${path}`);
        }
        for (const path of ["/", "/sys", "/sys/fs", "/sys/fs/cgroup"]) {
          assert.equal(readWrite.includes(path), false, `must not grant writes to ${path}`);
        }
        assert.ok(readWrite.includes("/tmp"));
        assert.ok(readWrite.includes("/sandbox"));
        assert.ok(readWrite.includes("/opt/oce/managed"));
        assert.equal(policy.include_workdir, filesystem?.includeWorkdir ?? true);
        if (filesystem !== undefined) {
          assert.deepEqual(readOnly, [
            ...(filesystem.readOnly ?? []),
            "/opt/oce/runtime/openshell-bootstrap.cjs",
          ]);
          assert.equal(readWrite.includes("/dev/null"), false);
          for (const path of filesystem.readWrite ?? []) {
            assert.ok(readWrite.includes(path));
          }
        }
      });
    }
  });
}
