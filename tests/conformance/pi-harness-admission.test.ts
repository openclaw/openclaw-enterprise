import assert from "node:assert/strict";
import test from "node:test";
import type {
  AgentRevision,
  HarnessAuthSnapshot,
  OpenClawConfigurationDocument,
  SandboxDriver,
} from "@openclaw-enterprise/contracts";
import { startupModelSourceAuth } from "../../packages/contracts/src/harness-auth.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { DockerComputeDriver } from "../../apps/controller/src/drivers/compute/docker/index.ts";
import { SshComputeDriver } from "../../apps/controller/src/drivers/compute/ssh/index.ts";
import { requirePiWithoutSandbox } from "../../packages/occ/src/agent-harness-topology.ts";
import { resolveConfiguredHarnessId } from "../../packages/occ/src/configured-harness.ts";
import { ConfigurationHarnessError } from "../../packages/occ/src/errors.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";

const listenerRefusal = (compute: string) =>
  `${compute} Compute cannot start the dedicated Pi listener.`;

const piHarness = { id: "pi", version: "1.0.0", mode: "dedicated" } as const;

test("dedicated pi is an approved harness and embedded pi is not", () => {
  assert.deepEqual(resolveApprovedHarness("pi", "dedicated"), { id: "pi", version: "1.0.0" });
  assert.equal(resolveApprovedHarness("pi", "embedded"), undefined);
  assert.equal(
    resolveConfiguredHarnessId({
      agents: {
        defaults: {
          model: "openai/gpt-4.1",
          models: { "openai/gpt-4.1": { agentRuntime: { id: "pi" } } },
        },
      },
    }),
    "pi",
  );
});

test("pi refuses a sandbox driver", () => {
  assert.throws(
    () => requirePiWithoutSandbox({ id: "pi" }, {} as SandboxDriver),
    (error: unknown) =>
      error instanceof ConfigurationHarnessError &&
      error.message ===
        "Dedicated Pi does not use a Sandbox Driver. Remove the Sandbox Driver and deploy again.",
  );
  requirePiWithoutSandbox({ id: "pi" }, undefined);
  requirePiWithoutSandbox({ id: "codex" }, {} as SandboxDriver);
});

test("dedicated pi startup auth stays on the Pi workload", () => {
  const auth = {
    method: "credential_source" as const,
    sourceId: "cs_pi",
    startup: { delivery: "direct" as const, loginMode: "api_key" as const },
  };
  assert.equal(startupModelSourceAuth(piHarness, auth), auth);
  assert.equal(
    startupModelSourceAuth(piHarness, { method: "credential_source", sourceId: "cs_pi" }),
    undefined,
  );
});

test("dedicated pi refuses a separate execution cluster", () => {
  const kubernetes = createTestKubernetesComputeDriver("compute-pi-two-cluster", {
    gatewayRuntime: true,
    executionCluster: true,
  });
  assert.throws(
    () =>
      kubernetes.validateHarnessAuth(
        piHarness,
        { method: "credential_source" } as HarnessAuthSnapshot,
        {} as OpenClawConfigurationDocument,
      ),
    (error: unknown) =>
      error instanceof ConfigurationHarnessError &&
      error.message.includes("Remove executionCluster"),
  );
});

test("kubernetes admits dedicated pi and docker and ssh still refuse the listener", async () => {
  const kubernetes = createTestKubernetesComputeDriver("compute-pi");
  assert.throws(
    () =>
      kubernetes.validateHarnessAuth(
        piHarness,
        { method: "credential_source" } as HarnessAuthSnapshot,
        {} as OpenClawConfigurationDocument,
      ),
    (error: unknown) =>
      error instanceof Error &&
      error.message ===
        "TokenService Harness authentication requires the staged Sandbox and Credential Proxy operations." &&
      !error.message.includes(listenerRefusal("Kubernetes")),
  );

  const docker = new DockerComputeDriver({
    images: { gateway: "fixture:local", agent: "fixture:local" },
  });
  await assert.rejects(
    () => docker.prepareRevision({ harness: piHarness } as AgentRevision),
    (error: unknown) =>
      error instanceof ConfigurationHarnessError && error.message === listenerRefusal("Docker"),
  );

  const ssh = new SshComputeDriver({
    ssh: { identityFile: "/tmp/owned-test-key", knownHostsFile: "/tmp/owned-test-hosts" },
    hosts: { fixture: { address: "127.0.0.1", user: "root" } },
    runtime: {
      nodePath: "/usr/bin/node",
      openclawPath: "/opt/openclaw/openclaw.mjs",
      user: "openclaw",
      root: "/var/lib/owned-native-http",
    },
    network: { gatewayPortRange: { start: 18800, end: 18899 } },
  });
  assert.throws(
    () =>
      ssh.validateHarnessAuth(
        piHarness,
        { method: "runtime" } as HarnessAuthSnapshot,
        {} as OpenClawConfigurationDocument,
      ),
    (error: unknown) =>
      error instanceof Error && error.message === "SSH Compute supports only embedded OpenClaw.",
  );
});
