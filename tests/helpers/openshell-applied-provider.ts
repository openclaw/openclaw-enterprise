import assert from "node:assert/strict";
import type {
  OpenShellGatewayClient,
  OpenShellProviderResponse,
  OpenShellSandboxResponse,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { CredentialDeliveryFailedError } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { waitUntil } from "./wait-for.ts";

const pushCalls = new Set([
  "listProviders",
  "listSandboxes",
  "getWorkspace",
  "getProvider",
  "getProviderProfile",
  "prepareProviderCredentialUpdate",
  "updateProviderCredentialsConditionally",
  "getSandbox",
  "getSandboxProviderStatus",
]);
// Gateway fields are strings. Only publish known gateway.proto enum values.
const readinessStates = [
  "UNSPECIFIED",
  "PERSISTED",
  "PENDING",
  "READY",
  "WITHHELD",
  "REVOKED",
  "FAILED",
  "SUPERSEDED",
];
const readinessReasons = [
  "UNSPECIFIED",
  "WAITING_FOR_SUPERVISOR",
  "WAITING_FOR_CREDENTIALS",
  "WAITING_FOR_POLICY",
  "WAITING_FOR_PROCESS",
  "UNSUPPORTED_SUPERVISOR",
  "CREDENTIALS_WITHHELD",
  "CREDENTIAL_INSTALL_FAILED",
  "POLICY_ACTIVATION_FAILED",
  "PROCESS_INSTALL_FAILED",
  "SUPERVISOR_DISCONNECTED",
  "SUPERVISOR_LEASE_EXPIRED",
  "DESIRED_STATE_CHANGED",
  "CREDENTIAL_EXPIRED",
  "LOCAL_POLICY",
  "SNAPSHOT_MISMATCH",
];

// Observe the Proxy's receipt poll. A new Provider-only read would create a separate OBSERVE receipt.
export function observeCredentialPush(workspace: string, sandbox: string, provider: string) {
  let lastCall = "No Gateway call observed";
  let readiness = "No receipt observed for the primary Sandbox";
  return {
    async call<T>(method: string, invoke: () => Promise<T>, args: readonly unknown[] = []) {
      const name = pushCalls.has(method) ? method : "other";
      let result: T;
      try {
        result = await invoke();
      } catch (error) {
        const failure = asRecord(error);
        const code = failure?.grpcStatus ?? failure?.code;
        const grpc = typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 16;
        lastCall = `Gateway ${name} failed (gRPC ${grpc ? code : "unknown"})`;
        throw error;
      }
      lastCall = `Gateway ${name} returned`;
      const [targetWorkspace, targetSandbox, targetProvider, , receiptId] = args;
      if (
        method !== "getSandboxProviderStatus" ||
        targetWorkspace !== workspace ||
        targetSandbox !== sandbox ||
        targetProvider !== provider ||
        typeof receiptId !== "string" ||
        !receiptId
      ) {
        return result;
      }
      const status = asRecord(result);
      const receipt = asRecord(status?.receipt);
      const state = readinessStates.find((s) => status?.state === `PROVIDER_READINESS_STATE_${s}`);
      const reason = readinessReasons.find(
        (r) => status?.reason === `PROVIDER_READINESS_REASON_${r}`,
      );
      const update =
        receipt?.kind === "PROVIDER_MUTATION_KIND_UPDATE" && receipt.receiptId === receiptId;
      const completed = status?.completedOperationId === receiptId;
      readiness = `Primary Sandbox Provider state=${state ?? "unknown"} reason=${reason ?? "unknown"} update=${update} completed=${completed}`;
      return result;
    },
    detail(patch?: { status: number; error?: unknown }) {
      const gateway = `${lastCall}. ${readiness}.`;
      if (patch === undefined) {
        return gateway;
      }
      const error = asRecord(patch.error);
      const outcome =
        patch.status === 503 &&
        error?.code === "DEPENDENCY_UNAVAILABLE" &&
        error.message === new CredentialDeliveryFailedError().message
          ? "Source updated but delivery failed"
          : "Source update unconfirmed";
      return `${outcome}. ${gateway}`;
    },
  };
}

/** Follow one receipt so a later update cannot satisfy an earlier version's check. */
export async function waitForAppliedProvider(
  gateway: OpenShellGatewayClient,
  workspace: string,
  sandbox: OpenShellSandboxResponse,
  provider: OpenShellProviderResponse,
) {
  assert.ok(provider.id && sandbox.id);
  const status = (receiptId?: string) =>
    gateway.getSandboxProviderStatus(
      workspace,
      sandbox.name,
      provider.name,
      AbortSignal.timeout(20_000),
      receiptId,
    );
  const initial = await status();
  const receiptId = initial.receipt?.receiptId;
  assert.ok(receiptId);
  assert.equal(initial.receipt?.desired?.providerResourceVersion, provider.resourceVersion);
  await waitUntil(
    "the exact Provider version to reach the running Sandbox",
    async () => {
      const { state, receipt, observed } = await status(receiptId);
      assert.equal(receipt?.receiptId, receiptId);
      if (state !== "PROVIDER_READINESS_STATE_READY") {
        return false;
      }
      const desired = receipt?.desired;
      assert.ok(desired);
      assert.equal(desired.providerResourceVersion, provider.resourceVersion);
      assert.equal(receipt.provider, provider.name);
      assert.equal(receipt.workspace, workspace);
      assert.equal(desired.providerId, provider.id);
      assert.equal(desired.sandboxId, sandbox.id);
      assert.ok(
        observed?.credentialsInstalled &&
          observed.policyActive &&
          observed.launchEnvironmentInstalled,
      );
      assert.equal(observed.providerEnvRevision, desired.providerEnvRevision);
      assert.equal(observed.configRevision, desired.configRevision);
      assert.equal(observed.attachmentEpoch, desired.attachmentEpoch);
      assert.equal(observed.policyHash, desired.policyHash);
      return true;
    },
    { intervalMs: 1_000, timeoutMs: 120_000 },
  );
}
