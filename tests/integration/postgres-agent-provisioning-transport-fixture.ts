import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { openShellNamespaceObjects } from "../helpers/openshell-workspace-protocol.ts";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { ComputeDriver } from "../../packages/contracts/src/index.ts";
import type { ProvisioningEffectReceipt } from "../../packages/occ/src/ports/agent-provisioning.ts";
import type { AgentProvisioningRecord } from "../../packages/occ/src/ports/agent-provisioning.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";

type ProvisionRuntimeCredentials = NonNullable<ComputeDriver["provisionAgentRuntimeCredentials"]>;
type RuntimeCredentialBinding = Parameters<ProvisionRuntimeCredentials>[0];
type RuntimeCredentialInput = Parameters<ProvisionRuntimeCredentials>[1];
type RuntimeCredentialStatus = Awaited<ReturnType<ProvisionRuntimeCredentials>>;

type RuntimeComputeCall =
  | { operation: "prepareRevision"; revisionId: string; agentId: string }
  | {
      operation: "provisionAgentRuntimeCredentials";
      agentId: string;
      input: RuntimeCredentialInput;
    }
  | {
      operation: "deleteAgentRuntimeCredentials" | "getAgentRuntimeCredentialStatus";
      agentId: string;
    };

interface RuntimeComputeDriver extends ComputeDriver {
  calls: RuntimeComputeCall[];
  provisionAgentRuntimeCredentials: ProvisionRuntimeCredentials;
  deleteAgentRuntimeCredentials: NonNullable<ComputeDriver["deleteAgentRuntimeCredentials"]>;
  getAgentRuntimeCredentialStatus: NonNullable<ComputeDriver["getAgentRuntimeCredentialStatus"]>;
}

interface RuntimeComputeDriverOptions extends Pick<
  NonNullable<Parameters<typeof createTestKubernetesComputeDriver>[1]>,
  "sandboxDriver" | "credentialDeliveryRegistration"
> {
  prepareRevision?: ComputeDriver["prepareRevision"] | undefined;
}

export function createRuntimeComputeDriver(
  options: RuntimeComputeDriverOptions = {},
): RuntimeComputeDriver {
  // OCC and Kubernetes Compute validate real model bindings. These PostgreSQL tests
  // control external workload effects so they can pause or fail the provisioning job.
  const compute = createTestKubernetesComputeDriver("compute-local-development", {
    sandboxDriver: options.sandboxDriver,
    credentialDeliveryRegistration: options.credentialDeliveryRegistration,
    gatewayRuntime: true,
    privateStatus: true,
  });
  return withProvisioningLifecycle(compute, options);
}

// Keep the selected driver's admission and the fixture's controlled lifecycle separate.
export function withProvisioningLifecycle(
  compute: ComputeDriver,
  options: RuntimeComputeDriverOptions = {},
): RuntimeComputeDriver {
  const base = createReadyComputeDriver(compute.id);
  const calls: RuntimeComputeCall[] = [];
  const runtimeStatus = new Map<string, RuntimeCredentialStatus>();
  const keyOf = ({ namespace, agent }: RuntimeCredentialBinding) => `${namespace.id}:${agent.id}`;
  return Object.assign(compute, {
    calls,
    ensureNamespace: base.ensureNamespace,
    async resolveSandboxNamespaceContext(namespace, signal) {
      return {
        namespace: { ...namespace, name: kubernetesNamespaceName(namespace.id) },
        kubernetes: openShellNamespaceObjects(),
        signal,
      };
    },
    checkNamespaceDeletion: base.checkNamespaceDeletion,
    deleteNamespace: base.deleteNamespace,
    stopRevision: base.stopRevision,
    retireRevision: base.retireRevision,
    async preflight() {
      return { warnings: [] };
    },
    async activateRevision() {},
    async deactivateRevision() {},
    async prepareRevision(revision) {
      calls.push({
        operation: "prepareRevision",
        revisionId: revision.id,
        agentId: revision.agentId,
      });
      return base.prepareRevision(revision);
    },
    async provisionAgentRuntimeCredentials(binding, input) {
      calls.push({
        operation: "provisionAgentRuntimeCredentials",
        agentId: binding.agent.id,
        input,
      });
      runtimeStatus.set(keyOf(binding), { transportConfigured: true });
      return { transportConfigured: true };
    },
    async deleteAgentRuntimeCredentials(binding) {
      calls.push({ operation: "deleteAgentRuntimeCredentials", agentId: binding.agent.id });
      runtimeStatus.delete(keyOf(binding));
    },
    async getAgentRuntimeCredentialStatus(binding) {
      calls.push({ operation: "getAgentRuntimeCredentialStatus", agentId: binding.agent.id });
      return runtimeStatus.get(keyOf(binding)) ?? { transportConfigured: false };
    },
    ...(options.prepareRevision === undefined ? {} : { prepareRevision: options.prepareRevision }),
  } satisfies Partial<RuntimeComputeDriver>);
}

export function failingTransportDriver(
  reportStoredCredentials: () => boolean = () => false,
): RuntimeComputeDriver {
  const computeDriver = createRuntimeComputeDriver();
  const provisionRuntimeCredentials = computeDriver.provisionAgentRuntimeCredentials;
  const getRuntimeCredentialStatus = computeDriver.getAgentRuntimeCredentialStatus;
  computeDriver.provisionAgentRuntimeCredentials = async (...args) => {
    await provisionRuntimeCredentials(...args);
    throw new Error("synthetic pre-handoff transport failure");
  };
  computeDriver.getAgentRuntimeCredentialStatus = async (...args) =>
    reportStoredCredentials()
      ? getRuntimeCredentialStatus(...args)
      : { transportConfigured: false };
  return computeDriver;
}

// Holds the worker inside its first runtime-credential write until `hold` returns (the write then
// stores the credentials) or throws (it ends without storing them). Later calls, such as deploy
// admission creating missing credentials, run at once.
export function heldTransportDriver(hold: () => unknown): RuntimeComputeDriver {
  const computeDriver = createRuntimeComputeDriver();
  const provisionRuntimeCredentials = computeDriver.provisionAgentRuntimeCredentials;
  let first = true;
  computeDriver.provisionAgentRuntimeCredentials = async (...args) => {
    if (first) {
      first = false;
      await hold();
    }
    return provisionRuntimeCredentials(...args);
  };
  return computeDriver;
}

type ProvisioningEffectRow = {
  status: AgentProvisioningRecord["status"];
  revision_id: string | null;
  completed_phase: AgentProvisioningRecord["completedPhase"];
  receipt: ProvisioningEffectReceipt | null;
};

export async function provisioningEffectState(pool: Pool, workId: string) {
  const result = await pool.query<ProvisioningEffectRow>(
    `SELECT status, revision_id, completed_phase, progress -> 'effectReceipt' AS receipt
     FROM occ.agent_provisioning_work WHERE work_id = $1`,
    [workId],
  );
  assert.equal(result.rowCount, 1);
  return result.rows[0];
}
